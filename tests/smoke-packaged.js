'use strict';
/**
 * Packaged macOS app smoke test — drives the real built CineVault.app over the Chrome DevTools Protocol.
 *   node tests/smoke-packaged.js [path/to/CineVault.app]
 * Verifies: preload contextBridge, sandboxed renderer, CSP, all core UI flows (add folder via IPC, scan button,
 * live Douban scrape + poster cache, cinevault:// cover & Range video streaming, detail modal, subtitle align
 * 🟢/🟡 with manual shift & restore, WebVTT track in HTML5 preview, live rematch modal, filters/search,
 * batch align, settings key save without echo, queue dock) and that the packaged app finds its bundled ffmpeg.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const ROOT = path.join(__dirname, '..');
const OUT = path.join(__dirname, 'output');
const { parseSubtitle } = require('../src/core/subtitle-codec');

const APP = process.argv[2] ? path.resolve(process.argv[2]) : path.join(ROOT, 'dist', 'mac-arm64', 'CineVault.app');
const APP_BIN = path.join(APP, 'Contents', 'MacOS', 'CineVault');
const FAKE_TMDB_KEY = 'fake-tmdb-key-smoke-only-123456';
const FAKE_ASSRT_TOKEN = 'fake-assrt-token-smoke-only-654321';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rows = [];
const consoleErrors = [];
const screenshots = [];
function check(cond, label, detail) {
  const pass = Boolean(cond);
  const d = detail === undefined ? '' : String(detail);
  rows.push({ pass, label, detail: d });
  console.log(`${pass ? '  PASS' : '  FAIL'}  ${label}${d ? `  [${d}]` : ''}`);
  return pass;
}
function pad(n, w = 2) { return String(n).padStart(w, '0'); }
function srtTime(ms) {
  const s = Math.max(0, Math.round(ms));
  return `${pad(Math.floor(s / 3600000))}:${pad(Math.floor((s % 3600000) / 60000))}:${pad(Math.floor((s % 60000) / 1000))},${pad(s % 1000, 3)}`;
}
function cuesToSrt(cues) {
  return cues.map((c, i) => `${i + 1}\n${srtTime(c.startMs)} --> ${srtTime(c.endMs)}\n${c.text}\n`).join('\n') + '\n';
}
function maxCueErr(cues, expected) {
  let m = 0;
  for (let i = 0; i < expected.length; i += 1) m = Math.max(m, Math.abs(cues[i].startMs - expected[i].startMs), Math.abs(cues[i].endMs - expected[i].endMs));
  return m;
}
function snapshotDir(root) {
  const out = {};
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true }).sort((x, y) => x.name.localeCompare(y.name))) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile()) out[path.relative(root, p)] = Buffer.from(fs.readFileSync(p));
    }
  };
  walk(root);
  return out;
}
function diffSnapshot(before, after) {
  const ka = Object.keys(before).sort(); const kb = Object.keys(after).sort();
  if (ka.join('|') !== kb.join('|')) return { equal: false, added: kb.filter((k) => !before[k]), removed: ka.filter((k) => !after[k]), changed: [] };
  const changed = ka.filter((k) => !before[k].equals(after[k]));
  return { equal: changed.length === 0, added: [], removed: [], changed };
}
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
function httpJson(url, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
  });
}

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl; this.id = 0; this.pending = new Map(); this.onEvent = () => {};
  }
  open() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', (e) => reject(new Error(`CDP websocket error: ${e && e.message ? e.message : 'error'}`)));
      this.ws.addEventListener('message', (ev) => {
        let msg; try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')); } catch (_) { return; }
        if (msg.id !== undefined) {
          const p = this.pending.get(msg.id); if (!p) return; this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(`${msg.error.message}${msg.error.data ? ` (${msg.error.data})` : ''}`)); else p.resolve(msg.result);
        } else if (msg.method) { try { this.onEvent(msg); } catch (_) { /* ignore */ } }
      });
    });
  }
  send(method, params = {}, timeoutMs = 60000) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, timeoutMs);
      this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch (_) { /* ignore */ } }
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  if (!fs.existsSync(APP_BIN)) throw new Error(`未找到打包后的应用：${APP_BIN}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-smoke-'));
  const dataDir = path.join(tmp, 'data');
  const mediaDir = path.join(tmp, 'media');
  fs.mkdirSync(mediaDir, { recursive: true });
  const SYNTH = path.join(__dirname, 'fixtures', 'media', 'synth.mp4');
  const CUE_TIMES = [
    [1.30, 3.95], [5.60, 6.85], [8.20, 11.60], [12.90, 14.20], [16.75, 19.90],
    [21.35, 22.60], [24.90, 28.30], [30.10, 32.50], [34.40, 35.55], [37.85, 41.60],
    [43.05, 43.95], [45.70, 48.90], [50.35, 52.10], [54.65, 58.20], [60.15, 62.90],
  ];
  const baseCues = CUE_TIMES.map(([s, e], i) => ({ startMs: Math.round(s * 1000), endMs: Math.round(e * 1000), text: `对白第${i + 1}句` }));
  const shift = (cues, ms) => cues.map((c) => ({ ...c, startMs: c.startMs + ms, endMs: c.endMs + ms }));
  const movieDir = path.join(mediaDir, '电影');
  const camDir = path.join(mediaDir, 'DCIM');
  fs.mkdirSync(movieDir, { recursive: true }); fs.mkdirSync(camDir, { recursive: true });
  const A_NAME = '盗梦空间.Inception.2010.1080p.BluRay.x264.mp4';
  const B_NAME = '流浪地球.2019.1080p.mp4';
  const A_PATH = path.join(movieDir, A_NAME); const B_PATH = path.join(movieDir, B_NAME);
  fs.copyFileSync(SYNTH, A_PATH); fs.copyFileSync(SYNTH, B_PATH);
  const CAM_PATH = path.join(camDir, 'IMG_0001.MOV');
  fs.copyFileSync(SYNTH, CAM_PATH);
  const A_SUB = A_PATH.replace(/\.mp4$/, '.zh.srt'); const B_SUB = B_PATH.replace(/\.mp4$/, '.srt');
  const accurateBuf = Buffer.from(cuesToSrt(baseCues), 'utf8');
  const shiftedBuf = Buffer.from(cuesToSrt(shift(baseCues, 4500)), 'utf8');
  fs.writeFileSync(A_SUB, accurateBuf); fs.writeFileSync(B_SUB, shiftedBuf);
  const FAKE_AI_KEY = 'fake-ai-cloud-key-smoke-only-777888';

  // Local mock OpenAI-compatible endpoint so the packaged app's cloud AI mode can be exercised end-to-end.
  const aiPort = await freePort();
  const aiRequests = [];
  const aiIds = {};
  const aiServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let parsed = {};
      try { parsed = JSON.parse(body || '{}'); } catch (_) { parsed = {}; }
      const msgs = Array.isArray(parsed.messages) ? parsed.messages : [];
      const sys = String((msgs.find((m) => m.role === 'system') || {}).content || '');
      aiRequests.push({ url: req.url, method: req.method, model: parsed.model || '', hasAuth: /^Bearer\s+\S+/.test(String(req.headers.authorization || '')) });
      let content = '可用';
      if (sys.includes('找片助手')) content = JSON.stringify({ ids: [aiIds.A], reason: '画面温暖、口碑很高的治愈佳作' });
      else if (sys.includes('字幕质检员')) content = JSON.stringify({ verdict: 'ok', summary: '翻译自然，时间轴与对白匹配', issues: [] });
      else if (sys.includes('文件名解析专家')) content = JSON.stringify({ title: '盗梦空间', originalTitle: 'Inception', year: 2010 });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model: parsed.model || 'mock', choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } }));
    });
  });
  await new Promise((resolve) => aiServer.listen(aiPort, '127.0.0.1', resolve));
  const AI_BASE = `http://127.0.0.1:${aiPort}/v1`;

  // Local mock GitHub Releases server to exercise startup silent auto-check, badge/toast push, and in-app download + SHA-256 verification.
  const updatePort = await freePort();
  const mockUpdatePayload = Buffer.concat([Buffer.from('PK\x03\x04CINEVAULT-SMOKE-UPDATE-1.5.0'), crypto.randomBytes(64 * 1024)]);
  const mockUpdateSha = crypto.createHash('sha256').update(mockUpdatePayload).digest('hex');
  const updateRequests = [];
  const updateServer = http.createServer((req, res) => {
    updateRequests.push({ url: req.url, ua: req.headers['user-agent'] || '', accept: req.headers.accept || '' });
    if (req.url === '/repos/Mollys819/CineVault/releases/latest') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        tag_name: 'v1.5.0',
        name: 'CineVault v1.5.0',
        body: '## v1.5.0 更新亮点\n- 应用内推送提醒与一键直连更新\n- SHA-256 完整性校验与签名保护',
        html_url: 'https://github.com/Mollys819/CineVault/releases/tag/v1.5.0',
        published_at: '2026-12-30T00:00:00Z',
        assets: [
          {
            name: 'CineVault-1.5.0-mac-arm64.zip',
            size: mockUpdatePayload.length,
            browser_download_url: `http://127.0.0.1:${updatePort}/download/CineVault-1.5.0-mac-arm64.zip`,
          },
          {
            name: 'SHA256SUMS.txt',
            size: 128,
            browser_download_url: `http://127.0.0.1:${updatePort}/download/SHA256SUMS.txt`,
          },
        ],
      }));
      return;
    }
    if (req.url === '/download/SHA256SUMS.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`${mockUpdateSha}  CineVault-1.5.0-mac-arm64.zip\n`);
      return;
    }
    if (req.url === '/download/CineVault-1.5.0-mac-arm64.zip') {
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': String(mockUpdatePayload.length) });
      res.end(mockUpdatePayload);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });
  await new Promise((resolve) => updateServer.listen(updatePort, '127.0.0.1', resolve));
  const UPDATE_URL = `http://127.0.0.1:${updatePort}/repos/Mollys819/CineVault/releases/latest`;

  const port = await freePort();
  const env = { ...process.env };
  for (const k of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'NODE_USE_ENV_PROXY', 'ELECTRON_RUN_AS_NODE']) delete env[k];
  env.CINEVAULT_DATA_DIR = dataDir;
  env.CINEVAULT_MIN_SIZE_MB = '0';
  env.CINEVAULT_UPDATE_URL = UPDATE_URL;
  env.CINEVAULT_UPDATE_CHECK_DELAY_MS = '600';
  env.CINEVAULT_SMOKE_STUB_PLAYER = '1'; // 外部播放 IPC 只记录参数，不真正拉起桌面播放器
  env.CINEVAULT_SMOKE_NO_THROTTLE = '1'; // 关闭窗口后台节流，保证 rAF 驱动的 3D 流光墙动画在冒烟时可推进
  let appLog = '';
  console.log(`launching ${APP_BIN} (CDP port ${port}, data ${dataDir})`);
  const child = spawn(APP_BIN, [`--remote-debugging-port=${port}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => { appLog += d.toString(); });
  child.stderr.on('data', (d) => { appLog += d.toString(); });
  let exited = false; let exitInfo = null;
  child.on('exit', (code, signal) => { exited = true; exitInfo = { code, signal }; });

  const evidence = {};
  let cdp = null;
  const q = (sel) => `document.querySelector(${JSON.stringify(sel)})`;
  const evaluate = async (expression, timeoutMs = 60000) => {
    const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, timeoutMs);
    if (r.exceptionDetails) throw new Error(`page eval failed: ${(r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text}`);
    return r.result ? r.result.value : undefined;
  };
  const waitFor = async (expression, label, timeoutMs = 15000, intervalMs = 150) => {
    const t0 = Date.now(); let lastErr = null;
    while (Date.now() - t0 < timeoutMs) {
      try { const v = await evaluate(expression, 8000); if (v) return v; } catch (e) { lastErr = e; }
      await sleep(intervalMs);
    }
    throw new Error(`waitFor 超时：${label}${lastErr ? ` (${lastErr.message})` : ''}`);
  };
  const click = async (sel) => evaluate(`(() => { const el = ${q(sel)}; if (!el) throw new Error('元素不存在：' + ${JSON.stringify(sel)}); el.click(); return true; })()`);
  const screenshot = async (name) => {
    const r = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(OUT, name);
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    screenshots.push({ name, file, bytes: fs.statSync(file).size });
    console.log(`  screenshot → ${name} (${fs.statSync(file).size} bytes)`);
  };
  const step = async (label, fn) => {
    try { await fn(); } catch (err) { check(false, label, err.message); }
  };

  try {
    // ---- wait for CDP page target
    let target = null;
    for (let i = 0; i < 80 && !target; i += 1) {
      if (exited) throw new Error(`应用提前退出：${JSON.stringify(exitInfo)}，日志：${appLog.slice(-500)}`);
      try {
        const list = await httpJson(`http://127.0.0.1:${port}/json/list`);
        target = (Array.isArray(list) ? list : []).find((t) => t.type === 'page' && /index\.html/.test(t.url || ''));
      } catch (_) { /* not ready */ }
      if (!target) await sleep(250);
    }
    if (!target) throw new Error('未发现 Electron 页面调试目标');
    evidence.targetUrl = target.url;
    cdp = new CDP(target.webSocketDebuggerUrl);
    await cdp.open();
    cdp.onEvent = (msg) => {
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        consoleErrors.push({ type: 'exception', text: (d.exception && d.exception.description) || d.text || 'exception' });
      } else if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'assert'].includes(msg.params.type)) {
        consoleErrors.push({ type: `console.${msg.params.type}`, text: msg.params.args.map((a) => (a.value !== undefined ? String(a.value) : (a.description || ''))).join(' ') });
      } else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
        consoleErrors.push({ type: 'log', text: `${msg.params.entry.text} ${msg.params.entry.url || ''}`.trim() });
      }
    };
    await cdp.send('Runtime.enable'); await cdp.send('Log.enable'); await cdp.send('Page.enable');
    await cdp.send('Page.reload', { ignoreCache: true });
    await waitFor(`Boolean(window.cv && document.querySelector('#poster-grid') && document.querySelector('#version-label') && /1\\.4\\.0/.test(document.querySelector('#version-label').textContent))`, '页面初始化完成', 20000);

    // ============================================================ 1. boot / preload / packaged info
    console.log('\n── 1. 打包应用启动、preload 桥、打包信息');
    const boot = await evaluate(`({ cvType: typeof window.cv, invokeType: typeof (window.cv && window.cv.invoke), platform: window.cv && window.cv.platform, exposeRequire: typeof window.require, exposeProcess: typeof window.process })`);
    check(boot.cvType === 'object' && boot.invokeType === 'function', 'contextBridge 注入 window.cv.invoke', JSON.stringify(boot));
    check(boot.platform === 'darwin', 'preload 平台标识 darwin', boot.platform);
    check(boot.exposeRequire === 'undefined' && boot.exposeProcess === 'undefined', '渲染进程无 Node require/process（沙箱隔离生效）');
    let blocked = null; try { await evaluate(`window.cv.invoke('evil:channel')`); } catch (e) { blocked = e.message; }
    check(Boolean(blocked && /不支持的操作/.test(blocked) || (blocked && /not allowed|No handler/i.test(blocked))), 'preload 白名单拒绝未知频道', blocked);
    const info = await evaluate(`window.cv.invoke('app:info')`);
    evidence.info = info;
    check(info.packaged === true, 'app.isPackaged = true（运行的是打包后的应用）');
    check(info.name === '影库管家 CineVault' && String(info.version) === '1.4.0', '应用名与版本', `${info.name} ${info.version}`);
    check(info.arch === 'arm64' && info.electron === '45.8.2', 'Electron 45.8.2 / arm64', `electron=${info.electron} chrome=${info.chrome} node=${info.node} arch=${info.arch}`);
    check(typeof info.ffmpegPath === 'string' && info.ffmpegPath === path.join(APP, 'Contents', 'Resources', 'bin', 'mac-arm64', 'ffmpeg'), '打包后从 resources/bin/mac-arm64/ffmpeg 定位 ffmpeg', info.ffmpegPath);
    check(info.ffmpegPath.startsWith(APP), 'ffmpeg 路径位于 .app 包内（非系统/仓库路径）');
    check(fs.existsSync(info.ffmpegPath) && (fs.statSync(info.ffmpegPath).mode & 0o111) !== 0, '包内 ffmpeg 可执行');
    check(String(info.dataDir).startsWith(dataDir), '数据目录受 CINEVAULT_DATA_DIR 隔离', info.dataDir);
    const initUi = await evaluate(`({ cards: document.querySelectorAll('#poster-grid .movie-card').length, emptyHidden: document.querySelector('#empty-state').classList.contains('hidden'), emptyText: document.querySelector('#empty-state').innerText, tabs: Array.from(document.querySelectorAll('#status-tabs .tab')).map(t => t.innerText.replace(/\\s+/g, ' ').trim()), navCount: document.querySelector('#nav-count').innerText, dockHidden: document.querySelector('#queue-dock').classList.contains('hidden'), title: document.title, csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]').content })`);
    check(initUi.cards === 0 && !initUi.emptyHidden && initUi.emptyText.includes('影库还是空的'), '空片库显示中文空态引导', initUi.emptyText.split('\n')[0]);
    const v2Toolbar = await evaluate(`({ pipelineTip: (document.querySelector('#btn-pipeline').getAttribute('aria-label') || '') + '|' + (document.querySelector('#btn-pipeline').dataset.tip || ''), scrapeTip: (document.querySelector('#btn-scrape').getAttribute('aria-label') || '') + '|' + (document.querySelector('#btn-scrape').dataset.tip || ''), alignTip: (document.querySelector('#btn-top-align').getAttribute('aria-label') || '') + '|' + (document.querySelector('#btn-top-align').dataset.tip || ''), filterTip: (document.querySelector('#btn-toggle-filters').getAttribute('aria-label') || '') + '|' + (document.querySelector('#btn-toggle-filters').dataset.tip || ''), clearTip: (document.querySelector('#btn-top-clear').getAttribute('aria-label') || '') + '|' + (document.querySelector('#btn-top-clear').dataset.tip || ''), hasFab: !!document.querySelector('#btn-fab'), navAi: document.querySelector('#nav-ai').innerText.replace(/\\s+/g, ' ').trim(), hasAiPanel: !!document.querySelector('#ai-panel') })`);
    check(v2Toolbar.pipelineTip.includes('一键整理') && v2Toolbar.scrapeTip.includes('补全海报') && v2Toolbar.alignTip.includes('校准字幕') && v2Toolbar.filterTip.includes('筛选') && v2Toolbar.clearTip.includes('清空') && v2Toolbar.hasFab, '极简图标顶栏与右下角 + FAB 就位：调色盘(补全海报) / CC(配校字幕) / 魔法棒(一键整理) / 漏斗(筛选) / 垃圾桶(清空)', `${v2Toolbar.pipelineTip} | ${v2Toolbar.scrapeTip} | ${v2Toolbar.alignTip}`);
    check(v2Toolbar.navAi.includes('AI 智能助手') && v2Toolbar.hasAiPanel, '侧边栏「AI 智能助手」导航与面板容器存在', `${v2Toolbar.navAi} | panel=${v2Toolbar.hasAiPanel}`);
    const initAlignMode = await evaluate(`({ select: (document.querySelector('#pipeline-mode-select') || {}).value, opts: Array.from(document.querySelectorAll('#pipeline-mode-select option')).map(o => o.value) })`);
    check(initAlignMode.select === 'standard' && initAlignMode.opts.join(',') === 'standard,subtitle-only', '筛选抽屉内字幕处理模式选择器存在且默认 standard', JSON.stringify(initAlignMode));
    check(initUi.title.includes('影库管家') && initUi.tabs.length === 1 && initUi.tabs[0] === '全部 0', '空片库自动隐藏零计数状态标签（仅显示「全部 0」）', initUi.tabs.join(' | '));
    check(initUi.navCount === '0' && initUi.dockHidden === true, '侧边栏计数 0、队列浮窗默认隐藏');
    check(/script-src 'self'/.test(initUi.csp) && /default-src 'self'/.test(initUi.csp), 'CSP 生效（无内联脚本、默认 self）');
    await screenshot('ui-smoke-01-empty.png');

    // ============================================================ 1b. v1.4.0 What's New startup modal & version footer entry
    console.log('\n── 1b. 启动自动弹出「更新内容说明（What\'s New）」弹窗与侧边栏版本重开入口');
    const wnAuto = await waitFor(`(() => { const m = document.querySelector('#modal-root .whatsnew-modal, #btn-whatsnew-ack'); if (!m) return null; const root = document.querySelector('#modal-root'); const histDetails = root.querySelector('details'); if (histDetails && !histDetails.open) histDetails.open = true; return { text: root.innerText.replace(/\\s+/g, ' '), hasDetails: !!histDetails, hasAck: !!document.querySelector('#btn-whatsnew-ack'), hasChk: !!document.querySelector('#wn-always-show'), hasOnline: !!document.querySelector('#btn-whatsnew-check-online'), versionBtn: (document.querySelector('#version-label') || {}).innerText || '' }; })()`, '首次启动自动弹出 v1.4.0 更新说明弹窗', 10000);
    evidence.whatsNewStartup = { hasAck: wnAuto.hasAck, hasChk: wnAuto.hasChk, hasOnline: wnAuto.hasOnline, hasDetails: wnAuto.hasDetails, versionBtn: wnAuto.versionBtn.trim(), preview: wnAuto.text.slice(0, 160) };
    check(wnAuto.hasAck && wnAuto.hasChk && wnAuto.hasOnline && wnAuto.hasDetails && wnAuto.text.includes('1.4.0') && wnAuto.text.includes('1.3.0') && wnAuto.text.includes('1.2.0') && wnAuto.text.includes('1.1.0') && wnAuto.text.includes('1.0.0'), '首次启动自动弹出 v1.4.0 更新说明（含本次更新卡片、历史版本折叠、每次启动开关、主确认按钮）', wnAuto.versionBtn.trim());
    check(wnAuto.versionBtn.includes('CineVault v1.4.0') && wnAuto.versionBtn.includes('查看更新内容'), '侧边栏底部常驻版本入口显示「CineVault v1.4.0 — 查看更新内容…」', wnAuto.versionBtn.trim());
    await screenshot('ui-smoke-01b-whats-new.png');
    await click('#btn-whatsnew-ack');
    await waitFor(`!document.querySelector('#btn-whatsnew-ack')`, '点击「知道了，开始使用」关闭更新说明弹窗', 8000);
    const wnAfterAck = await evaluate(`window.cv.invoke('whatsNew:state', 'zh-CN')`);
    check(wnAfterAck.lastSeenWhatsNewVersion === '1.4.0' && wnAfterAck.shouldShow === false, '点击确认后持久化 lastSeenWhatsNewVersion=1.4.0，下次不再自动弹出', JSON.stringify({ lastSeen: wnAfterAck.lastSeenWhatsNewVersion, shouldShow: wnAfterAck.shouldShow }));
    await click('#version-label');
    await waitFor(`!!document.querySelector('#btn-whatsnew-ack')`, '点击侧边栏底部版本号可随时重新打开更新说明弹窗', 8000);
    await click('#btn-whatsnew-close');
    await waitFor(`!document.querySelector('#btn-whatsnew-ack')`, '关闭重新打开的更新说明弹窗', 8000);
    check(true, '侧边栏版本按钮重开与关闭更新说明弹窗正常');

    // ============================================================ 2. settings / in-app updater / add folder
    console.log('\n── 2. 应用内自动检查更新推送、下载校验、设置页添加目录');
    const autoBadge = await waitFor(`(() => { const el = document.querySelector('#nav-update-badge'); return (el && !el.classList.contains('hidden') && /1\\.5\\.0/.test(el.textContent)) ? el.textContent.trim() : null; })()`, '启动自动静默检查推送新版红点/角标', 12000);
    const updaterInitState = await evaluate(`window.cv.invoke('updater:getState')`);
    evidence.updaterAutoCheck = { badge: autoBadge, status: updaterInitState.status, latestVersion: updaterInitState.latestVersion, expectedSha256: updaterInitState.expectedSha256, requests: updateRequests.slice() };
    check(autoBadge.includes('1.5.0') && updaterInitState.status === 'available' && updaterInitState.latestVersion === '1.5.0', '启动后自动静默检查更新并推送侧边栏新版角标', `badge=${autoBadge} status=${updaterInitState.status}`);
    check(updateRequests.some((r) => r.url === '/repos/Mollys819/CineVault/releases/latest' && r.ua === 'CineVault-Updater'), '向 CINEVAULT_UPDATE_URL 发起合规请求（User-Agent: CineVault-Updater）', JSON.stringify(updateRequests[0]));

    await click('#nav-update-badge');
    await waitFor(`!document.querySelector('#view-settings').classList.contains('hidden') && !!document.querySelector('#settings-update-card')`, '点击新版角标跳转到设置页软件更新卡片');
    const updateCard0 = await evaluate(`({ cardText: document.querySelector('#settings-update-card').innerText.replace(/\\s+/g, ' '), notes: (document.querySelector('#updater-release-notes') || {}).innerText || '', autoChk: Boolean((document.querySelector('#updater-auto-check') || {}).checked), hasMirror: !!document.querySelector('#updater-mirror-input'), hasDownload: !!document.querySelector('#btn-updater-download') })`);
    check(updateCard0.cardText.includes('v1.4.0') && updateCard0.cardText.includes('v1.5.0') && updateCard0.notes.includes('应用内推送提醒与一键直连更新') && updateCard0.autoChk === true && updateCard0.hasMirror && updateCard0.hasDownload, '设置页「软件更新」卡片展示当前版本 v1.4.0、新版 v1.5.0、更新日志、自动检查开关、镜像输入与下载按钮', updateCard0.notes.slice(0, 80));

    // Mirror save + clear
    await evaluate(`(() => { const inp = document.querySelector('#updater-mirror-input'); inp.value = 'https://gh-proxy.com'; return true; })()`);
    await click('[data-settings-action="save-update-mirror"]');
    const mirrorSaved = await waitFor(`(async () => { const c = await window.cv.invoke('config:get'); return c.updateMirror === 'https://gh-proxy.com/' ? c.updateMirror : null; })()`, '保存更新镜像前缀并规范化', 8000);
    check(mirrorSaved === 'https://gh-proxy.com/', '保存并规范化 GitHub 加速镜像前缀', mirrorSaved);
    await click('[data-settings-action="clear-update-mirror"]');
    await waitFor(`(async () => { const c = await window.cv.invoke('config:get'); return c.updateMirror === '' ? true : null; })()`, '清除更新镜像前缀', 8000);

    // Download update + SHA-256 verification inside packaged app (without triggering install overwrite)
    await click('#btn-updater-download');
    const dlState = await waitFor(`(async () => { const s = await window.cv.invoke('updater:getState'); const installBtn = document.querySelector('#btn-updater-install'); const badge = document.querySelector('#nav-update-badge'); return (s.status === 'downloaded' && installBtn && badge && badge.classList.contains('ready')) ? { state: s, badgeText: badge.textContent.trim(), progressText: (document.querySelector('#updater-progress-text') || {}).innerText || '' } : null; })()`, '应用内流式下载更新包并通过 SHA-256 校验', 15000);
    evidence.updaterDownloaded = { status: dlState.state.status, checksumVerified: dlState.state.checksumVerified, actualSha256: dlState.state.actualSha256, downloadedPath: dlState.state.downloadedPath, badgeText: dlState.badgeText, progressText: dlState.progressText };
    check(dlState.state.checksumVerified === true && dlState.state.actualSha256 === mockUpdateSha && dlState.state.downloadedPath && fs.existsSync(dlState.state.downloadedPath) && !fs.existsSync(`${dlState.state.downloadedPath}.part`), '应用内流式下载 + SHA-256 校验通过，原子落盘无 .part 残留，展示「立即重启并完成更新」按钮', `${dlState.badgeText} | ${dlState.progressText}`);

    const settings0 = await evaluate(`({ text: document.querySelector('#settings-root').innerText, tmdbType: (document.querySelector('#tmdb-key-input') || {}).type, assrtType: (document.querySelector('#assrt-token-input') || {}).type, alignMode: (document.querySelector('#settings-align-mode') || {}).value })`);
    check(settings0.text.includes('TMDB') && settings0.text.includes('ASSRT') && settings0.text.includes('ffmpeg'), '设置页展示数据源与环境信息');
    check(settings0.alignMode === 'standard' && settings0.text.includes('三段 Fast-Seek') && settings0.text.includes('极速模式'), '设置页展示字幕处理模式下拉（默认 standard）及三段 Fast-Seek 说明', `alignMode=${settings0.alignMode}`);
    check(settings0.tmdbType === 'password' && settings0.assrtType === 'password', '密钥输入框为 password 类型');
    const cfg1 = await evaluate(`window.cv.invoke('folder:add', ${JSON.stringify(mediaDir)})`);
    evidence.addedFolder = cfg1.folders[0];
    check(cfg1.folders.length === 1 && cfg1.folders[0].path === mediaDir, 'folder:add 返回公开配置（1 个目录）');
    await waitFor(`document.querySelector('#settings-root').innerText.includes(${JSON.stringify(mediaDir)})`, '设置页通过 config:updated 事件刷新目录列表');
    check(true, '设置页实时显示新添加的目录');
    await click('#nav-library');
    await waitFor(`!document.querySelector('#view-library').classList.contains('hidden')`, '切回海报墙');

    // ============================================================ 3. scan via bottom-right + FAB menu & sidebar collapse
    console.log('\n── 3. 侧栏一键折叠 + 右下角「+」悬浮按钮触发扫描：ffmpeg 探测、本地字幕发现、零计数标签隐藏');
    // Verify sidebar collapse to 64px rail + localStorage persistence, then expand back
    await click('#btn-sidebar-collapse');
    // 宽度走 CSS 过渡动画（约 240ms），用轮询等待折叠到位，避免慢机测到旧宽度
    const collapsedSidebar = await waitFor(`(() => { const sb = document.querySelector('#sidebar'); const w = Math.round(sb.getBoundingClientRect().width); const stored = localStorage.getItem('cv.sidebarCollapsed'); if (!(sb.classList.contains('collapsed') && w >= 60 && w <= 68 && stored === '1')) return null; return { cls: true, w, stored, ver: document.querySelector('#version-label').innerText.trim() }; })()`, '侧边栏折叠宽度动画到位（64px）', 3000);
    check(collapsedSidebar.cls && collapsedSidebar.w >= 60 && collapsedSidebar.w <= 68 && collapsedSidebar.stored === '1', '侧边栏一键折叠为 64px 窄栏并持久化 localStorage', JSON.stringify(collapsedSidebar));
    await click('#btn-sidebar-collapse');
    const expandedSidebar = await waitFor(`(() => { const sb = document.querySelector('#sidebar'); const w = Math.round(sb.getBoundingClientRect().width); const stored = localStorage.getItem('cv.sidebarCollapsed'); if (!(!sb.classList.contains('collapsed') && w >= 196 && w <= 206 && stored === '0')) return null; return { cls: false, w, stored }; })()`, '侧边栏展开宽度动画到位（200px）', 3000);
    check(!expandedSidebar.cls && expandedSidebar.w >= 196 && expandedSidebar.w <= 206 && expandedSidebar.stored === '0', '侧边栏可再次展开回 200px 宽栏', JSON.stringify(expandedSidebar));
    await sleep(260); // 展开过渡收尾后再点 FAB

    await click('#btn-fab');
    await waitFor(`!document.querySelector('#fab-menu').classList.contains('hidden')`, '点击右下角「+」悬浮按钮展开三项菜单');
    const fabMenuInfo = await evaluate(`Array.from(document.querySelectorAll('#fab-menu .fab-menu-item')).map(b => b.innerText.replace(/\\s+/g, ' ').trim())`);
    check(fabMenuInfo.length === 3 && fabMenuInfo[0].includes('添加文件夹') && fabMenuInfo[1].includes('仅扫描新增') && fabMenuInfo[2].includes('全盘重扫'), '右下角「+」悬浮菜单包含 3 项（添加文件夹 / 仅扫描新增 / 全盘重扫）', fabMenuInfo.join(' | '));
    await click('#btn-scan');
    await waitFor(`(async () => { const s = (await window.cv.invoke('jobs:getStatus')).scan; return s.status === 'done' ? s : null; })()`, '扫描任务完成', 40000);
    // 3a. 默认海报墙 = 新「3D 流光墙」视图（shelf）：先验证 3D 展板 / 键盘 / 滚轮，再切到网格跑既有断言
    const shelf3 = await waitFor(`(() => {
      const stage = document.querySelector('#shelf-stage');
      if (!stage || stage.classList.contains('hidden')) return null;
      const boards = Array.from(document.querySelectorAll('#shelf-stage .shelf-board'));
      if (boards.length !== 2) return null;
      const titles = boards.map(b => b.querySelector('.shelf-title').innerText.trim());
      if (!titles.some((t) => t.includes('盗梦空间')) || !titles.some((t) => t.includes('流浪地球'))) return null;
      const track = boards[0].parentElement;
      const tb = document.querySelector('#btn-view-toggle');
      return {
        bodyCls: document.body.classList.contains('shelf-mode'),
        boards: boards.length, titles,
        trackPerspective: getComputedStyle(track).perspective,
        transforms: boards.map(b => b.style.transform),
        opacities: boards.map(b => Number(b.style.opacity).toFixed(2)),
        matrix3d: boards.map(b => /matrix3d\\(/.test(getComputedStyle(b).transform)),
        stagePos: getComputedStyle(stage).position,
        boardPos: boards.map(b => getComputedStyle(b).position),
        spines: boards.map(b => ({ rating: b.querySelector('.shelf-rating').innerText.trim(), dot: (b.querySelector('.shelf-status') || {}).className || '', dotLabel: (b.querySelector('.shelf-status') || {}).title || '', focus: b.classList.contains('is-focus'), aria: b.getAttribute('aria-label') || '', hasCover: !!b.querySelector('.shelf-cover'), hasPlaceholder: !!b.querySelector('.shelf-cover .poster-ph') })),
        toggle: tb ? { exists: true, tip: tb.getAttribute('data-tip'), pressed: tb.getAttribute('aria-pressed'), gridIcoHidden: tb.querySelector('.vt-ico-grid').classList.contains('hidden'), shelfIcoHidden: tb.querySelector('.vt-ico-shelf').classList.contains('hidden'), hasSvg: !!tb.querySelector('svg') } : { exists: false },
        stage: { w: stage.clientWidth, h: stage.clientHeight },
        gridCards: document.querySelectorAll('#poster-grid .movie-card').length,
        gridDisplay: getComputedStyle(document.querySelector('#poster-grid')).display,
      };
    })()`, '默认进入「3D 流光墙」：2 块 3D 展板就位', 10000);
    evidence.shelfDefault = shelf3;
    check(shelf3.bodyCls && shelf3.boards === 2 && shelf3.titles.some((t) => t.includes('盗梦空间')) && shelf3.titles.some((t) => t.includes('流浪地球')) && shelf3.gridCards === 0 && shelf3.stagePos === 'relative' && shelf3.boardPos.every((p) => p === 'absolute'), '海报墙默认使用「3D 流光墙」视图：2 块 3D 展板书脊显示 盗梦空间 / 流浪地球，传统网格卡片不渲染', JSON.stringify({ titles: shelf3.titles, stage: shelf3.stage, stagePos: shelf3.stagePos }));
    check(shelf3.trackPerspective === '1400px' && shelf3.matrix3d.every(Boolean) && shelf3.transforms.every((t) => /rotateX\(-\d/.test(t)) && shelf3.opacities[0] === '1.00', '3D 舞台启用 CSS perspective(1400px) 与 matrix3d 变换：焦点展板不透明置前、远处展板倾斜淡出', `${shelf3.trackPerspective} | ${shelf3.transforms.join(' || ').slice(0, 150)}`);
    check(shelf3.spines.every((s) => s.dot.includes('st-unchecked') && s.aria && s.hasCover && s.hasPlaceholder) && shelf3.spines[0].focus && shelf3.toggle.exists && shelf3.toggle.hasSvg && shelf3.toggle.tip && shelf3.toggle.pressed === 'true' && shelf3.toggle.gridIcoHidden && !shelf3.toggle.shelfIcoHidden, '展板含书脊状态点（⏳ 待检查）、封面占位兜底与 aria-label；顶栏视图切换按钮高亮 3D 层叠图标（aria-pressed=true，提示切到海报网格）', JSON.stringify({ toggle: shelf3.toggle, spine0: shelf3.spines[0] }));
    await sleep(420);
    await screenshot('ui-smoke-02a-shelf-3d.png');
    const shelfKeys = await evaluate(`(async () => {
      const stage = document.querySelector('#shelf-stage');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const focusIdx = () => { const f = stage.querySelector('.shelf-board.is-focus'); return f ? Number(f.dataset.idx) : -1; };
      const waitFocus = async (n, ms = 4000) => { const t0 = performance.now(); while (focusIdx() !== n && performance.now() - t0 < ms) await wait(50); return focusIdx(); };
      const fire = (key) => { stage.focus(); stage.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); };
      const out = { start: focusIdx() };
      fire('ArrowDown'); out.afterArrowDown = await waitFocus(1);
      fire('ArrowUp'); out.afterArrowUp = await waitFocus(0);
      fire('End'); out.afterEnd = await waitFocus(1);
      fire('Home'); out.afterHome = await waitFocus(0);
      await wait(180);
      out.focusClsCount = stage.querySelectorAll('.shelf-board.is-focus').length;
      out.selectedCount = stage.querySelectorAll('.shelf-board[aria-selected="true"]').length;
      out.activeIsStage = document.activeElement === stage;
      return out;
    })()`);
    evidence.shelfKeyboard = shelfKeys;
    check(shelfKeys.start === 0 && shelfKeys.afterArrowDown === 1 && shelfKeys.afterArrowUp === 0 && shelfKeys.afterEnd === 1 && shelfKeys.afterHome === 0 && shelfKeys.focusClsCount === 1 && shelfKeys.selectedCount === 1, '3D 流光墙键盘导航：↑/↓ 切换焦点展板、Home/End 直达首尾，焦点样式与 aria-selected 唯一', JSON.stringify(shelfKeys));
    const shelfWheel = await evaluate(`(async () => {
      const stage = document.querySelector('#shelf-stage');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const focusIdx = () => { const f = stage.querySelector('.shelf-board.is-focus'); return f ? Number(f.dataset.idx) : -1; };
      const waitFocus = async (n, ms = 4000) => { const t0 = performance.now(); while (focusIdx() !== n && performance.now() - t0 < ms) await wait(50); return focusIdx(); };
      const waitSettle = async (target, ms = 6000) => { const t0 = performance.now(); while (b1 && b1.style.transform !== target && performance.now() - t0 < ms) await wait(50); return b1 ? b1.style.transform : ''; };
      const b1 = stage.querySelector('.shelf-board[data-idx="1"]');
      // 先等上一段键盘动画完全收敛后再取基准变换
      let stableW = 0; let prevW = b1 ? b1.style.transform : ''; const tw0 = performance.now();
      while (stableW < 250 && performance.now() - tw0 < 6000) { await wait(50); const curW = b1 ? b1.style.transform : ''; if (curW === prevW) stableW += 50; else { stableW = 0; prevW = curW; } }
      const before1 = b1 ? b1.style.transform : '';
      const ev = new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true });
      stage.dispatchEvent(ev);
      const prevented = ev.defaultPrevented;
      const down = await waitFocus(1);
      await wait(80); // 让阻尼动画推进一小段，确认展板 1 的变换已变化
      const t1 = b1 ? b1.style.transform : '';
      stage.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
      const up = await waitFocus(0);
      const settled1 = await waitSettle(before1);
      return { prevented, down, up, before1, t1, settled1 };
    })()`);
    evidence.shelfWheel = shelfWheel;
    check(shelfWheel.prevented === true && shelfWheel.down === 1 && shelfWheel.up === 0 && shelfWheel.before1 !== shelfWheel.t1 && shelfWheel.settled1 === shelfWheel.before1, '3D 流光墙滚轮惯性滚动：wheel 被接管（preventDefault），rAF 阻尼滑动把相邻展板推到焦点位并反向回滚', `down=${shelfWheel.down} up=${shelfWheel.up} ${String(shelfWheel.t1).slice(0, 90)}`);

    // 切到网格视图继续既有断言（选择持久化到 config.libraryViewMode）
    await click('#btn-view-toggle');
    await waitFor(`document.querySelectorAll('#poster-grid .movie-card').length === 2 && !document.body.classList.contains('shelf-mode')`, '点击顶栏视图切换按钮切回网格并渲染 2 张卡片', 10000);
    const toggledGrid = await waitFor(`(async () => {
      const c = await window.cv.invoke('config:get');
      const btn = document.querySelector('#btn-view-toggle');
      const stage = document.querySelector('#shelf-stage');
      if (c.libraryViewMode !== 'grid') return null;
      return { mode: c.libraryViewMode, tip: btn.getAttribute('data-tip'), pressed: btn.getAttribute('aria-pressed'), gridIcoHidden: btn.querySelector('.vt-ico-grid').classList.contains('hidden'), shelfIcoHidden: btn.querySelector('.vt-ico-shelf').classList.contains('hidden'), shelfHidden: stage.classList.contains('hidden'), boardCount: stage.querySelectorAll('.shelf-board').length, gridCards: document.querySelectorAll('#poster-grid .movie-card').length };
    })()`, '视图模式持久化 libraryViewMode=grid', 8000);
    evidence.viewToggleToGrid = toggledGrid;
    check(toggledGrid.mode === 'grid' && toggledGrid.shelfHidden && toggledGrid.boardCount === 0 && toggledGrid.gridCards === 2 && toggledGrid.pressed === 'false' && !toggledGrid.gridIcoHidden && toggledGrid.shelfIcoHidden && toggledGrid.tip === '切换到 3D 流光墙', '视图切换：config.libraryViewMode=grid 持久化、3D 舞台清空隐藏、网格恢复 2 张卡片，按钮图标切回网格（提示切到 3D 流光墙）', JSON.stringify(toggledGrid));
    await sleep(180);
    await screenshot('ui-smoke-02b-grid-after-toggle.png');
    const scanState = await evaluate(`(async () => { const movs = await window.cv.invoke('library:list'); const s = (await window.cv.invoke('jobs:getStatus')).scan; return { movies: movs, scan: s, cards: Array.from(document.querySelectorAll('#poster-grid .movie-card')).map(c => ({ id: c.dataset.id, title: c.querySelector('.card-title').innerText, status: c.querySelector('.poster-status').innerText, img: (c.querySelector('.poster img') || {}).src || '' })), navCount: document.querySelector('#nav-count').innerText, hasSideStats: !!document.querySelector('#side-stats'), hasStatRow: !!document.querySelector('#stat-row'), dupBtns: ['#btn-scan-side', '#btn-scrape-side', '#btn-align-all', '#btn-clear-library', '#btn-top-pipeline'].filter(sel => !!document.querySelector(sel)), iconBtns: ['#btn-scrape', '#btn-top-align', '#btn-pipeline', '#btn-toggle-filters', '#btn-top-clear'].every(sel => !!document.querySelector(sel + ' svg')), hasFab: !!document.querySelector('#btn-fab'), filterDrawerHidden: document.querySelector('#filter-drawer').classList.contains('hidden'), tabs: Array.from(document.querySelectorAll('#status-tabs .tab')).map(t => t.innerText.replace(/\\s+/g, ' ').trim()) } })()`);
    evidence.afterScan = { scan: scanState.scan, cards: scanState.cards, movies: scanState.movies.map((m) => ({ id: m.id, filename: m.filename, cleanTitle: m.parsed.cleanTitle, year: m.parsed.year, durationSec: m.durationSec, subStatus: m.sub.status, subSource: m.sub.source, activePath: m.sub.activePath })) };
    check(scanState.scan.status === 'done' && scanState.scan.total === 2 && scanState.scan.processed === 2 && scanState.scan.added === 2, '扫描完成 2/2（added=2）', `total=${scanState.scan.total} added=${scanState.scan.added} skipped=${scanState.scan.skipped}`);
    check(scanState.movies.length === 2 && scanState.movies.every((m) => m.durationSec > 67.8 && m.durationSec < 68.2 && m.width === 320 && m.height === 180), '包内 ffmpeg 探测时长≈68s、320×180', scanState.movies.map((m) => `${m.durationSec}s/${m.width}x${m.height}/${m.videoCodec}`).join(', '));
    check(scanState.movies.every((m) => m.sub.status === 'unchecked' && m.sub.source === 'local'), '发现本地外挂字幕（⏳ 待检查）');
    check(scanState.cards.length === 2 && scanState.navCount === '2', '海报墙渲染 2 张卡片、侧边栏计数 2', scanState.cards.map((c) => c.title).join(' / '));
    check(scanState.cards.every((c) => c.status.includes('待检查')), '卡片状态角标 ⏳ 待检查', scanState.cards.map((c) => c.status).join(' / '));
    check(scanState.tabs.length === 3 && /^全部 2$/.test(scanState.tabs[0]) && /^⏳ 待检查 2$/.test(scanState.tabs[1]) && /^🎨 待刮削 2$/.test(scanState.tabs[2]), '零计数状态标签自动隐藏（仅展示非零项：全部 2 / ⏳ 待检查 2 / 🎨 待刮削 2）', scanState.tabs.join(' | '));
    check(!scanState.hasStatRow && !scanState.hasSideStats && scanState.dupBtns.length === 0 && scanState.iconBtns && scanState.hasFab && scanState.filterDrawerHidden, '极简图标化界面生效：侧栏无冗余统计、顶栏 5 枚线性 SVG 图标、右下角固定 + FAB 与折叠筛选抽屉', `dupBtns=${scanState.dupBtns.length} drawerHidden=${scanState.filterDrawerHidden}`);
    const scanNotice = await evaluate(`({ hidden: document.querySelector('#scan-notice').classList.contains('hidden'), text: document.querySelector('#scan-notice').innerText.replace(/\\s+/g, ' ').trim(), hasFullBtn: !!document.querySelector('#scan-notice [data-notice-action="full-scan"]') })`);
    evidence.scanNotice = scanNotice;
    check(scanState.scan.mode === 'smart' && scanState.scan.scanLevel === 1 && Array.isArray(scanState.scan.detectedMovieDirs) && scanState.scan.detectedMovieDirs.length === 1 && /电影$/.test(scanState.scan.detectedMovieDirs[0]), '多级智能扫描第 1 级：浅层命中「电影」目录（不扫 DCIM 相机目录）', `mode=${scanState.scan.mode} level=${scanState.scan.scanLevel} dirs=${JSON.stringify(scanState.scan.detectedMovieDirs)}`);
    check(!scanNotice.hidden && scanNotice.text.includes('检测到「电影」目录，本次仅扫描该目录（共 2 部）') && scanNotice.hasFullBtn, '提示条告知仅扫描「电影」目录，并提供「全盘扫描」切换按钮', scanNotice.text);
    check(scanState.movies.every((m) => path.dirname(m.path || '') === movieDir), '片库仅收录「电影」目录内 2 部，电影目录之外的 DCIM/IMG_0001.MOV 未入库');
    const scanMovies = scanState.movies;
    const idA = scanMovies.find((m) => m.filename === A_NAME).id;
    const idB = scanMovies.find((m) => m.filename === B_NAME).id;
    evidence.ids = { A: idA, B: idB };
    aiIds.A = idA; aiIds.B = idB;

    // ============================================================ 4. live scrape via button (chains into subtitle align)
    console.log('\n── 4. 点击「补全海报资料」（真实豆瓣接口）→ 自动续跑缺字幕/待检查影片对轴 → 封面协议');
    await click('#btn-scrape');
    let dockSeen = false; let dockText = '';
    try {
      await waitFor(`!document.querySelector('#queue-dock').classList.contains('hidden')`, '队列进度浮窗出现', 5000, 80);
      dockSeen = true; dockText = await evaluate(`document.querySelector('#queue-dock').innerText.replace(/\\s+/g, ' ').trim()`);
    } catch (e) { dockText = e.message; }
    check(dockSeen, '队列进度浮窗在刮削期间显示', dockText.slice(0, 90));
    const scrapeJob = await waitFor(`(async () => { const s = (await window.cv.invoke('jobs:getStatus')).scrape; return s.status === 'done' ? s : null; })()`, '刮削任务完成', 120000, 400);
    evidence.scrape = scrapeJob;
    check(scrapeJob.total === 2 && scrapeJob.processed === 2, '刮削进度 2/2', `total=${scrapeJob.total} succeeded=${scrapeJob.succeeded} failed=${scrapeJob.failed}`);
    check(scrapeJob.succeeded === 2 && scrapeJob.failed === 0, '两部影片均通过真实豆瓣接口刮削成功', `succeeded=${scrapeJob.succeeded} failed=${scrapeJob.failed}`);
    // 「补全海报资料」按钮按设计链式触发缺字幕/待检查影片的自动字幕检索与对轴
    await sleep(350);
    const alignAfterScrape = await waitFor(`(async () => { const s = (await window.cv.invoke('jobs:getStatus')).align; return s.status === 'done' ? s : null; })()`, '刮削后自动字幕对轴完成', 90000, 300);
    evidence.alignAfterScrape = { total: alignAfterScrape.total, aligned: alignAfterScrape.aligned, calibrated: alignAfterScrape.calibrated, mismatch: alignAfterScrape.mismatch, none: alignAfterScrape.none, failed: alignAfterScrape.failed };
    check(alignAfterScrape.total === 2 && alignAfterScrape.aligned === 1 && alignAfterScrape.calibrated === 1 && alignAfterScrape.failed === 0 && alignAfterScrape.none === 0, '「补全海报资料」自动续跑对轴：🟢 1 部准确 + 🟡 1 部 +4.5s 校准', JSON.stringify(evidence.alignAfterScrape));
    const bAfterAuto = await evaluate(`(async () => { const m = await window.cv.invoke('library:get', ${JSON.stringify(idB)}); return { status: m.sub.status, offsetSec: m.sub.offsetSec, origBackupPath: m.sub.origBackupPath, summary: m.sub.summary }; })()`);
    const bCuesAuto = parseSubtitle(fs.readFileSync(B_SUB, 'utf8'), 'srt').cues;
    const bErrAuto = maxCueErr(bCuesAuto, baseCues);
    evidence.bAfterAutoAlign = { status: bAfterAuto.status, offsetSec: bAfterAuto.offsetSec, maxErrMs: bErrAuto, origBackup: bAfterAuto.origBackupPath ? path.basename(bAfterAuto.origBackupPath) : null };
    check(bAfterAuto.status === 'calibrated' && Math.abs(bAfterAuto.offsetSec + 4.5) <= 0.35 && bErrAuto < 350 && fs.readFileSync(`${B_SUB}.orig.bak`).equals(shiftedBuf), 'B（字幕滞后 +4.5s）自动判为 🟡 已校准：重写时间轴并保留 .orig.bak 原始字节', `offset=${bAfterAuto.offsetSec}s maxErr=${bErrAuto}ms`);
    const tabTextsAfterAuto = await waitFor(`(() => { const t = Array.from(document.querySelectorAll('#status-tabs .tab')).map(x => x.innerText.replace(/\\s+/g, ' ').trim()); return (t[1] === '🟢 已对齐 1' && t[2] === '🟡 已校准 1') ? t : null; })()`, '自动对轴后筛选标签刷新', 8000);
    check(tabTextsAfterAuto[0] === '全部 2', '自动对轴后海报墙标签：全部 2 · 🟢 已对齐 1 · 🟡 已校准 1', tabTextsAfterAuto.join(' | '));
    await waitFor(`(async () => { const movs = await window.cv.invoke('library:list'); return movs.every(m => m.meta && m.meta.posterFile && document.querySelectorAll('#poster-grid .movie-card').length === 2 && Array.from(document.querySelectorAll('#poster-grid .poster img')).filter(i => i.complete && i.naturalWidth > 0).length === 2); })()`, '海报墙展示 2 张缓存海报', 15000);
    const wall = await evaluate(`(async () => { const movs = await window.cv.invoke('library:list'); const imgs = Array.from(document.querySelectorAll('#poster-grid .poster img')).map(i => ({ src: i.src, w: i.naturalWidth, h: i.naturalHeight, complete: i.complete, cls: i.className })); return { imgs, metas: movs.map(m => ({ id: m.id, title: m.meta.title, originalTitle: m.meta.originalTitle, year: m.meta.year, rating: m.meta.rating, ratingCount: m.meta.ratingCount, genres: m.meta.genres, posterFile: m.meta.posterFile, matchedBy: m.meta.matchedBy, confidence: m.meta.confidence })) } })()`);
    evidence.wall = wall;
    check(wall.imgs.length === 2 && wall.imgs.every((i) => i.complete && i.w > 100 && i.h > 100 && /^cinevault:\/\/asset\/cover\//.test(i.src)), '封面通过 cinevault://asset/cover 加载成功', wall.imgs.map((i) => `${i.w}x${i.h}`).join(', '));
    check(wall.metas.some((m) => m.title === '盗梦空间' && m.originalTitle === 'Inception' && m.year === '2010' && m.rating >= 9), '盗梦空间元数据（豆瓣实时）', JSON.stringify(wall.metas.find((m) => m.title === '盗梦空间')));
    check(wall.metas.some((m) => m.title === '流浪地球' && m.year === '2019'), '流浪地球元数据（豆瓣实时）', JSON.stringify(wall.metas.find((m) => m.title === '流浪地球')));
    const coverFiles = fs.readdirSync(path.join(dataDir, 'covers')).filter((f) => /^[a-f0-9]+\.jpg$/.test(f));
    check(coverFiles.length === 2 && coverFiles.every((f) => fs.statSync(path.join(dataDir, 'covers', f)).size > 5000), '海报已缓存到本地 covers/ 目录', coverFiles.map((f) => `${f}:${fs.statSync(path.join(dataDir, 'covers', f)).size}`).join(', '));
    const coverFetch = await evaluate(`(async () => { const src = document.querySelector('#poster-grid .poster img').src; const r = await fetch(src); const buf = await r.arrayBuffer(); return { status: r.status, ct: r.headers.get('content-type'), len: buf.byteLength, src }; })()`);
    check(coverFetch.status === 200 && coverFetch.ct === 'image/jpeg' && coverFetch.len > 5000, '页面内 fetch(cinevault://asset/cover) 返回 200 image/jpeg', `${coverFetch.status} ${coverFetch.ct} ${coverFetch.len}B`);
    await screenshot('ui-smoke-02-library.png');

    // ============================================================ 4b. back to 3D shelf with real posters: covers / hover lift / search / keyboard Enter / click open
    console.log('\n── 4b. 3D 流光墙（真实海报版）：封面加载、悬停抬升、搜索过滤、Enter/点击打开详情、切回网格');
    await click('#btn-view-toggle');
    const shelf4 = await waitFor(`(() => {
      const stage = document.querySelector('#shelf-stage');
      if (!stage || stage.classList.contains('hidden') || !document.body.classList.contains('shelf-mode')) return null;
      const boards = Array.from(document.querySelectorAll('#shelf-stage .shelf-board'));
      if (boards.length !== 2) return null;
      const imgs = boards.map(b => { const i = b.querySelector('.shelf-cover img'); return i ? { src: i.src, complete: i.complete, nw: i.naturalWidth, cls: i.className } : null; });
      if (!imgs.every(i => i && i.complete && i.nw > 100 && i.cls.includes('loaded'))) return null;
      return { boards: boards.length, imgs, titles: boards.map(b => b.querySelector('.shelf-title').innerText.trim()), ratings: boards.map(b => b.querySelector('.shelf-rating').innerText.trim()), dots: boards.map(b => b.querySelector('.shelf-status').className), coversFit: boards.map(b => getComputedStyle(b.querySelector('.shelf-cover img')).objectFit), sheen: boards.every(b => !!b.querySelector('.shelf-sheen')), edge: boards.every(b => !!b.querySelector('.shelf-edge')), focusIdx: boards.findIndex(b => b.classList.contains('is-focus')) };
    })()`, '切回 3D 流光墙：2 块展板加载真实缓存海报封面', 12000);
    evidence.shelfWithPosters = shelf4;
    check(shelf4.boards === 2 && shelf4.imgs.every((i) => /^cinevault:\/\/asset\/cover\//.test(i.src) && i.cls.includes('loaded')) && shelf4.coversFit.every((f) => f === 'cover') && shelf4.sheen && shelf4.edge, '3D 展板封面使用 cinevault://asset/cover 海报（object-fit: cover）并加载完成，附带流光扫光与板边厚度层', shelf4.imgs.map((i) => `${i.nw}px`).join(', '));
    check(shelf4.ratings.every((r) => /^★ \d\.\d$/.test(r)) && shelf4.dots.some((d) => d.includes('st-aligned')) && shelf4.dots.some((d) => d.includes('st-calibrated')), '展板书脊左侧显示 ★ 评分、中间白字片名、右侧状态点（🟢 已对齐 1 / 🟡 已校准 1）', `${shelf4.titles.join(' / ')} | ${shelf4.ratings.join(' / ')} | ${shelf4.dots.join(' / ')}`);
    await sleep(350);
    await screenshot('ui-smoke-02c-shelf-posters.png');
    // hover 弹性抬升：mouseover 后 translateZ 前移、倾角变平；mouseout 后回落
    const shelfHover = await evaluate(`(async () => {
      const stage = document.querySelector('#shelf-stage');
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const b = stage.querySelector('.shelf-board.is-focus');
      const parse = (t) => { const m = /translate3d\\(-50%,\\s*(-?[\\d.]+)px,\\s*(-?[\\d.]+)px\\)\\s*rotateX\\((-?[\\d.]+)deg\\)\\s*scale\\(([\\d.]+)\\)/.exec(t || ''); return m ? { ty: Number(m[1]), tz: Number(m[2]), rx: Number(m[3]), sc: Number(m[4]) } : null; };
      const before = parse(b.style.transform);
      // 真实鼠标指针若恰好停在展板位置，重渲染后浏览器会自动派发 mouseover；先清掉悬停态并等回落到位再取基准
      b.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: stage }));
      let stableH = 0; let prevH = b.style.transform; const th0 = performance.now();
      while (stableH < 250 && performance.now() - th0 < 4000) { await wait(50); if (b.style.transform === prevH) stableH += 50; else { stableH = 0; prevH = b.style.transform; } }
      const beforeBase = parse(b.style.transform);
      b.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      let lifted = beforeBase; const t0 = performance.now();
      while (performance.now() - t0 < 1800) { await wait(60); lifted = parse(b.style.transform); if (beforeBase && lifted && lifted.tz - beforeBase.tz > 40) break; }
      b.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: stage }));
      let settled = lifted; const t1 = performance.now();
      while (performance.now() - t1 < 1800) { await wait(60); settled = parse(b.style.transform); if (beforeBase && settled && Math.abs(settled.tz - beforeBase.tz) < 2) break; }
      return { before: beforeBase, lifted, settled };
    })()`);
    evidence.shelfHover = shelfHover;
    check(Boolean(shelfHover.before && shelfHover.lifted && shelfHover.settled) && shelfHover.lifted.tz > shelfHover.before.tz + 30 && shelfHover.lifted.rx > shelfHover.before.rx && shelfHover.lifted.sc > shelfHover.before.sc && Math.abs(shelfHover.settled.tz - shelfHover.before.tz) < 4, '悬停展板弹性抬升：translateZ 前移、rotateX 变平、scale 放大，移出后回落原位', JSON.stringify(shelfHover));

    // 搜索过滤：3D 流光墙同步重排为匹配展板
    await evaluate(`(() => { const s = document.querySelector('#search-input'); s.value = 'Inception'; s.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    const shelfFiltered = await waitFor(`(() => {
      const stage = document.querySelector('#shelf-stage');
      if (!stage || stage.classList.contains('hidden')) return null;
      const boards = Array.from(stage.querySelectorAll('.shelf-board'));
      if (boards.length !== 1) return null;
      const titles = boards.map(b => b.querySelector('.shelf-title').innerText.trim());
      if (!titles[0] || !titles[0].includes('盗梦空间')) return null;
      if (!boards[0].classList.contains('is-focus') || !/rotateX\\(-\\d/.test(boards[0].style.transform || '')) return null;
      return { boards: 1, titles, transform: boards[0].style.transform, gridCards: document.querySelectorAll('#poster-grid .movie-card').length };
    })()`, '3D 流光墙搜索 Inception → 仅保留盗梦空间展板', 8000);
    evidence.shelfFiltered = shelfFiltered;
    check(shelfFiltered.boards === 1 && shelfFiltered.titles[0].includes('盗梦空间') && shelfFiltered.gridCards === 0, '在 3D 流光墙中输入搜索词：列表变化触发重排，仅保留匹配展板并自动聚焦', JSON.stringify({ titles: shelfFiltered.titles, transform: shelfFiltered.transform }));
    await sleep(420);
    await screenshot('ui-smoke-02d-shelf-filtered.png');
    await click('#search-clear');
    const shelfRestored = await waitFor(`(() => { const stage = document.querySelector('#shelf-stage'); const boards = Array.from(stage.querySelectorAll('.shelf-board')); const titles = boards.map(b => b.querySelector('.shelf-title').innerText.trim()); return (boards.length === 2 && titles.some((t) => t.includes('盗梦空间')) && titles.some((t) => t.includes('流浪地球'))) ? { boards: 2, titles } : null; })()`, '清空搜索后 3D 流光墙恢复 2 块展板', 8000);
    check(shelfRestored.boards === 2, '清空搜索后 3D 流光墙恢复 2 块展板', shelfRestored.titles.join(' / '));
    await sleep(320);

    // 键盘 Enter 打开焦点展板详情 → 关闭；点击另一块展板打开对应详情 → 关闭
    const shelfOrder = await evaluate(`Array.from(document.querySelectorAll('#shelf-stage .shelf-board')).map(b => ({ idx: Number(b.dataset.idx), id: b.dataset.id || '', seriesKey: b.dataset.seriesKey || '', aria: b.getAttribute('aria-label') || '', focus: b.classList.contains('is-focus') }))`);
    const focusBoard = shelfOrder.find((b) => b.focus) || shelfOrder[0];
    await evaluate(`(() => { const st = document.querySelector('#shelf-stage'); st.focus(); st.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); return true; })()`);
    const enterDetail = await waitFor(`(() => { const m = document.querySelector('[data-modal="detail"] .modal'); return m ? { aria: m.getAttribute('aria-label'), title: m.querySelector('.detail-title').textContent } : null; })()`, '按 Enter 打开焦点展板对应详情页', 8000);
    check(enterDetail.aria === `${focusBoard.aria} 详情` && enterDetail.title === focusBoard.aria, '键盘 Enter 打开当前焦点展板的详情页', enterDetail.aria);
    await click('[data-action="close-detail"]');
    await waitFor(`!document.querySelector('#detail-scroll')`, '关闭展板打开的详情页');
    await sleep(150);
    const otherBoard = shelfOrder.find((b) => !b.focus) || shelfOrder[1];
    await click(`#shelf-stage .shelf-board[data-idx="${otherBoard.idx}"]`);
    const clickDetail = await waitFor(`(() => { const m = document.querySelector('[data-modal="detail"] .modal'); return m ? { aria: m.getAttribute('aria-label'), title: m.querySelector('.detail-title').textContent, hasExternal: !!m.querySelector('.btn-play-hero[data-action="play-external"]'), hasPoster: !!m.querySelector('.detail-poster img') } : null; })()`, '点击另一块 3D 展板打开对应详情页', 8000);
    check(clickDetail.aria === `${otherBoard.aria} 详情` && clickDetail.title === otherBoard.aria && clickDetail.hasExternal && clickDetail.hasPoster, '点击 3D 展板打开对应影片详情页（openDetail 路由正确）', JSON.stringify(clickDetail));
    await click('[data-action="close-detail"]');
    await waitFor(`!document.querySelector('#detail-scroll')`, '关闭详情页回到 3D 流光墙');
    await sleep(160);
    evidence.shelfOrder = shelfOrder;
    // 切回网格视图继续既有详情页断言
    await click('#btn-view-toggle');
    await waitFor(`document.querySelectorAll('#poster-grid .movie-card').length === 2 && !document.body.classList.contains('shelf-mode')`, '3D 流光墙验证完毕，切回网格继续详情页断言', 8000);
    await waitFor(`(async () => (await window.cv.invoke('config:get')).libraryViewMode === 'grid')()`, '视图模式 grid 持久化', 8000);

    // ============================================================ 5. detail A: align + preview + video Range + rematch
    console.log('\n── 5. 详情页 A：重新检查对齐🟢 → 内置预览/WebVTT/Range → 重新匹配弹窗');
    await click(`.movie-card[data-id="${idA}"]`);
    await waitFor(`(() => { const s = document.querySelector('#detail-scroll'); const i = document.querySelector('[data-modal="detail"] .detail-poster img'); return !!(s && s.innerText.includes('盗梦空间') && i && i.complete && i.naturalWidth > 0); })()`, '打开 A 详情页并加载详情海报', 10000);
    await sleep(300); // 等入场 popIn 动画结束再测量与截图
    const detailA = await evaluate(`(() => {
      const modal = document.querySelector('[data-modal="detail"] .modal');
      const scroll = document.querySelector('#detail-scroll');
      const h1 = modal.querySelector('.detail-title');
      const metaRow = modal.querySelector('.detail-meta-row');
      const actions = modal.querySelector('.detail-info > .detail-actions');
      const actBtns = actions ? Array.from(actions.querySelectorAll('button')) : [];
      const sub = document.querySelector('#sub-panel');
      const subBtns = sub ? Array.from(sub.querySelectorAll('button')) : [];
      const summary = modal.querySelector('details.detail-advanced > summary');
      const pill = modal.querySelector('#sub-panel .status-pill');
      return {
        label: modal.getAttribute('aria-label'),
        text: scroll.innerText,
        subText: sub ? sub.innerText : '',
        heroTitle: h1 ? { text: h1.textContent.trim(), title: h1.getAttribute('title') || '' } : null,
        metaText: metaRow ? metaRow.innerText.replace(/\\s+/g, ' ').trim() : '',
        ratingTip: (modal.querySelector('.detail-rating') || {}).title || '',
        hasInfoBlock: !!document.querySelector('#detail-info-block'),
        actionsInnerText: actions ? actions.innerText.replace(/\\s+/g, ' ').trim() : '',
        actionBtns: actBtns.map(b => ({ action: b.dataset.action || '', text: (b.textContent || '').trim(), hasSvg: !!b.querySelector('svg'), tip: b.getAttribute('data-tip') || '', title: b.getAttribute('title') || '', aria: b.getAttribute('aria-label') || '' })),
        subBtns: subBtns.map(b => ({ action: b.dataset.action || '', text: (b.textContent || '').trim(), hasSvg: !!b.querySelector('svg'), tip: b.getAttribute('data-tip') || '', title: b.getAttribute('title') || '', aria: b.getAttribute('aria-label') || '' })),
        pill: pill ? { text: pill.innerText.replace(/\\s+/g, ' ').trim(), tip: pill.getAttribute('data-tip') || '', hasDot: !!pill.querySelector('.sp-dot'), hasInlineIcon: pill.classList.contains('has-inline-icon'), dotDisplay: (() => { const d = pill.querySelector('.sp-dot'); return d ? getComputedStyle(d).display : null; })() } : null,
        summary: summary ? { text: summary.innerText.replace(/\\s+/g, ' ').trim(), title: summary.getAttribute('title') || '', hasSvg: !!summary.querySelector('svg') } : null,
        advOpen: Boolean(modal.querySelector('details.detail-advanced') && modal.querySelector('details.detail-advanced').open),
        hasAlign: !!modal.querySelector('[data-action="subtitle-align"]'),
        hasPreview: !!modal.querySelector('[data-action="open-preview"]'),
        hasRematch: !!modal.querySelector('[data-action="rematch-open"]'),
        hasExternal: !!modal.querySelector('[data-action="play-external"]'),
        hasCaret: !!modal.querySelector('[data-action="player-picker"]'),
        hasInfoBtn: !!modal.querySelector('[data-action="toggle-info"]'),
        hasSearchBtns: !!modal.querySelector('[data-action="subtitle-search"]') && !!modal.querySelector('[data-action="subtitle-search-top"]'),
        hasPoster: (() => { const i = modal.querySelector('.detail-poster img'); return !!i && i.complete && i.naturalWidth > 0; })(),
        heroWidthGap: Math.round(scroll.clientWidth - modal.querySelector('.detail-hero').getBoundingClientRect().width),
      };
    })()`);
    evidence.detailACompact = { heroTitle: detailA.heroTitle, metaText: detailA.metaText, ratingTip: detailA.ratingTip, actionsInnerText: detailA.actionsInnerText, subText: detailA.subText.trim(), subBtns: detailA.subBtns.map((b) => b.action), actionBtns: detailA.actionBtns.map((b) => b.action), summary: detailA.summary, pill: detailA.pill };
    check(detailA.heroTitle.text === '盗梦空间' && detailA.heroTitle.title.includes('Inception') && detailA.hasPoster, '详情页仅保留标题（原始片名 Inception 收入 title 悬停属性）与海报', JSON.stringify(detailA.heroTitle));
    const ratingVotes = await evaluate(`(async () => { const m = await window.cv.invoke('library:get', ${JSON.stringify(idA)}); return Number(m.meta && m.meta.ratingCount) || 0; })()`);
    check(detailA.metaText.includes('2010') && /★ \d\.\d/.test(detailA.metaText) && /(?:4K|1080p|720p|\d+p)$/.test(detailA.metaText) && detailA.metaText.split('·').length === 4 && !detailA.metaText.includes('人评价') && detailA.ratingTip.includes('/ 10') && (ratingVotes > 0 ? detailA.ratingTip.includes('人评价') : true), '标题下信息行精简为「年份 · 时长 · ★ 评分 · 清晰度」，(N 人评价) 仅保留在评分悬停提示中', `${detailA.metaText} | tip=${detailA.ratingTip} | votes=${ratingVotes}`);
    check(Math.abs(detailA.heroWidthGap) <= 2, '详情页模糊背景头图 100% 铺满弹窗宽度（无右侧 46px 裁切）', `widthGap=${detailA.heroWidthGap}px`);
    check(!detailA.text.includes('当前字幕状态与快速处理') && !detailA.text.includes('展开全部简介') && !detailA.text.includes('重新检查对齐') && !detailA.text.includes('人评价') && !detailA.hasInfoBlock && !detailA.advOpen, '详情页默认视图不再出现「当前字幕状态与快速处理」「展开全部简介」「重新检查对齐」等长文案，类型/导演/简介信息区默认收起', detailA.text.replace(/\s+/g, ' ').slice(0, 90));
    const actionMap = detailA.actionBtns.map((b) => b.action).sort().join(',');
    check(detailA.actionBtns.length === 6 && detailA.actionsInnerText === '' && detailA.actionBtns.every((b) => b.text === '' && b.hasSvg && b.tip && b.title && b.aria) && actionMap === 'open-folder,open-preview,play-external,player-picker,rematch-open,toggle-info', '主操作行纯图标化：▶ 外部播放（分段按钮）+ 预览 / 文件夹 / 重新匹配 / ⓘ 共 6 枚图标按钮，无可见文字且各有 data-tip/title/aria-label', actionMap);
    const subActionMap = detailA.subBtns.map((b) => b.action).sort().join(',');
    check(detailA.subText.includes('已对齐') && detailA.subText.includes('🟢') && detailA.subText.replace(/\s+/g, ' ').trim().length <= 16 && detailA.subBtns.length === 3 && detailA.subBtns.every((b) => b.text === '' && b.hasSvg && b.tip && b.title && b.aria) && subActionMap === 'subtitle-align,subtitle-search,subtitle-search-top', '字幕面板瘦身为「状态胶囊 + 3 枚纯图标按钮」（重新检查对齐/搜索候选/换下一条），提示文案收入 data-tip 与 title', JSON.stringify({ subText: detailA.subText.trim(), subActionMap }));
    check(detailA.pill && detailA.pill.text.includes('已对齐') && detailA.pill.hasDot && detailA.pill.tip.length > 0, '状态胶囊保留 🟢 已对齐 innerText，摘要与原因收入悬停提示', JSON.stringify(detailA.pill));
    check(detailA.pill && detailA.pill.hasInlineIcon && detailA.pill.dotDisplay === 'none' && /^🟢 已对齐/.test(detailA.pill.text), '状态胶囊视觉去重：文案自带 🟢 时隐藏 CSS 圆点（.sp-dot display:none），只保留一个绿色指示，不再出现「● 🟢 已对齐」双点', JSON.stringify(detailA.pill));
    check(detailA.summary && detailA.summary.text.includes('更多') && detailA.summary.text.length <= 6 && detailA.summary.hasSvg && detailA.summary.title.includes('音轨覆盖列表'), '高级区折叠为滑块图标 + 「更多」小字，长提示收入 summary title；原因/候选/日志默认隐藏', JSON.stringify(detailA.summary));
    check(detailA.hasAlign && detailA.hasPreview && detailA.hasRematch && detailA.hasExternal && detailA.hasCaret && detailA.hasInfoBtn && detailA.hasSearchBtns, '详情页操作按钮齐全（重新检查对齐/内置预览/重新匹配/外部播放器/播放器选择/ⓘ 更多信息）');
    await screenshot('ui-smoke-03-detail.png');

    // ---- A. ⓘ info toggle: hidden by default, expands synopsis / chips / people
    await click('[data-action="toggle-info"]');
    const infoOpen = await waitFor(`(() => {
      const b = document.querySelector('#detail-info-block');
      if (!b) return null;
      const intro = b.querySelector('.info-intro');
      if (!intro || !intro.textContent.trim()) return null;
      const btn = document.querySelector('[data-action="toggle-info"]');
      return { intro: intro.textContent.trim().replace(/\\s+/g, ' ').slice(0, 60), chips: Array.from(b.querySelectorAll('.info-chips .chip-static')).map(x => x.textContent.trim()), kicker: Array.from(b.querySelectorAll('.info-kicker .kicker-chip')).map(x => x.textContent.trim()), people: Array.from(b.querySelectorAll('.people-line')).map(x => x.textContent.replace(/\\s+/g, ' ').trim()), btnActive: btn.classList.contains('is-active'), btnExpanded: btn.getAttribute('aria-expanded'), scrollStillDetail: !!document.querySelector('#detail-scroll'), text: b.innerText.replace(/\\s+/g, ' ').slice(0, 160) };
    })()`, '点击 ⓘ 展开影片信息区（类型/地区/导演/主演/简介）', 8000);
    evidence.detailInfoOpen = infoOpen;
    const infoAllChips = infoOpen.chips.concat(infoOpen.kicker);
    const infoDupChips = infoAllChips.filter((v, i) => infoAllChips.indexOf(v) !== i);
    check(infoOpen.chips.includes('科幻') && !infoOpen.chips.includes('美国') && !infoOpen.chips.includes('148分钟') && infoOpen.kicker.includes('豆瓣资料') && infoOpen.kicker.includes('2010') && infoOpen.kicker.includes('美国') && infoOpen.kicker.includes('148分钟') && infoDupChips.length === 0 && infoOpen.people.some((l) => l.startsWith('导演')) && infoOpen.intro.length >= 10 && infoOpen.btnActive && infoOpen.btnExpanded === 'true' && infoOpen.scrollStillDetail, '点击 ⓘ 图标按钮展开 #detail-info-block：第一行仅类型 chips，第二行来源/年份/地区/时长不重复，显示导演主演与完整简介，按钮高亮为激活态', `row1=${infoOpen.chips.join(',')} | row2=${infoOpen.kicker.join(',')} | dup=${infoDupChips.join(',') || 'none'} | ${infoOpen.intro}`);
    await sleep(220);
    await screenshot('ui-smoke-03b-detail-info.png');
    await click('[data-action="toggle-info"]');
    await waitFor(`!document.querySelector('#detail-info-block') && document.querySelector('[data-action="toggle-info"]').getAttribute('aria-expanded') === 'false'`, '再次点击 ⓘ 收起信息区', 8000);
    check(true, '再次点击 ⓘ 收起信息区，恢复精简头部');

    // ---- B. play split button ▾ → player menu (auto + detected + system default) → persist config.externalPlayerId & pass playerId to play:external
    await click('[data-action="player-picker"]');
    await waitFor(`!!document.querySelector('#player-menu') && document.querySelector('[data-action="player-picker"]').getAttribute('aria-expanded') === 'true'`, '点击播放按钮 ▾ 打开播放器选择菜单', 8000);
    await sleep(180);
    const pickerMenu = await evaluate(`(async () => {
      const el = document.querySelector('#player-menu');
      const cfg = await window.cv.invoke('config:get');
      const items = Array.from(el.querySelectorAll('.player-menu-item')).map(b => ({ id: b.dataset.playerId === undefined ? '__undef' : b.dataset.playerId, label: (b.querySelector('.pm-label') || {}).textContent || '', subCount: b.querySelectorAll('.pm-sub').length, title: b.getAttribute('title') || '', selected: b.classList.contains('selected'), checked: b.getAttribute('aria-checked'), mark: ((b.querySelector('.pm-check') || {}).textContent || '').trim(), action: b.dataset.action || '' }));
      const r = el.getBoundingClientRect();
      return { items, detected: (cfg.detectedPlayers || []).map(p => p.id), mode: cfg.externalPlayerId, parentIsBackdrop: !!(el.parentElement && el.parentElement.classList.contains('modal-backdrop')), inViewport: r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight, rect: { l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } };
    })()`);
    evidence.playerMenuOpen = pickerMenu;
    const firstPick = pickerMenu.items[0] || {};
    const qtPick = pickerMenu.items.find((i) => i.id === 'quicktime') || {};
    check(firstPick.id === '' && firstPick.label === '自动' && firstPick.title === '按优先顺序自动选择' && firstPick.selected && firstPick.mark === '✓' && firstPick.action === 'player-pick' && pickerMenu.items.every((i) => i.subCount === 0) && pickerMenu.items.some((i) => i.id === 'default' && i.label === '系统默认') && pickerMenu.detected.every((id) => pickerMenu.items.some((i) => i.id === id)) && (!qtPick.id || (qtPick.title.length > 0 && qtPick.label === 'QuickTime Player')) && pickerMenu.items.filter((i) => i.selected).length === 1, '点击 ▾ 弹出播放器菜单（自动 + 已探测播放器 + 系统默认）：只显示播放器名称、无灰色 id 副标题，「自动」说明与已探测项启动命令收入 title 悬停提示，当前项带 ✓ 且仅一项选中', JSON.stringify({ ids: pickerMenu.items.map((i) => i.id), labels: pickerMenu.items.map((i) => i.label), titles: pickerMenu.items.map((i) => i.title), subCounts: pickerMenu.items.map((i) => i.subCount), detected: pickerMenu.detected }));
    check(pickerMenu.parentIsBackdrop && pickerMenu.inViewport && pickerMenu.rect.w >= 200 && pickerMenu.rect.h >= 100, '播放器菜单以 fixed 定位渲染在弹窗容器内并完整落在视口范围内', JSON.stringify(pickerMenu.rect));
    await screenshot('ui-smoke-03c-player-menu.png');
    // Esc only closes the menu, detail stays open
    await evaluate(`(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true; })()`);
    const escClosed = await waitFor(`(() => { const pk = document.querySelector('[data-action="player-picker"]'); return (!document.querySelector('#player-menu') && pk && pk.getAttribute('aria-expanded') === 'false' && !!document.querySelector('#detail-scroll')) ? { menuClosed: true, detailStillOpen: true, expanded: pk.getAttribute('aria-expanded') } : null; })()`, 'Esc 仅关闭播放器菜单、详情页保持打开', 8000);
    check(escClosed.menuClosed && escClosed.detailStillOpen, '按 Esc 仅关闭播放器菜单，详情页保持打开', JSON.stringify(escClosed));
    // pick 系统默认 → config.externalPlayerId=default + play:external receives playerId=default
    await click('[data-action="player-picker"]');
    await waitFor(`!!document.querySelector('#player-menu')`, '再次打开播放器菜单', 8000);
    const playsBefore = (await evaluate(`window.cv.invoke('smoke:externalPlays')`)).length;
    await click('#player-menu [data-action="player-pick"][data-player-id="default"]');
    const pickDefault = await waitFor(`(async () => {
      const c = await window.cv.invoke('config:get');
      const calls = await window.cv.invoke('smoke:externalPlays');
      const last = calls[calls.length - 1];
      const btn = document.querySelector('.btn-play-hero[data-action="play-external"]');
      if (c.externalPlayerId !== 'default' || !last || last.playerId !== 'default' || last.movieId !== ${JSON.stringify(idA)} || last.configuredPlayerId !== 'default') return null;
      if (document.querySelector('#player-menu') || !btn) return null;
      const tip = (btn.getAttribute('title') || '') + '|' + (btn.getAttribute('data-tip') || '');
      if (!tip.includes('系统默认')) return null;
      return { externalPlayerId: c.externalPlayerId, lastCall: { movieId: last.movieId, playerId: last.playerId, configuredPlayerId: last.configuredPlayerId, hasPath: last.hasPath }, callCount: calls.length, playTip: tip, caretExpanded: document.querySelector('[data-action="player-picker"]').getAttribute('aria-expanded') };
    })()`, '点击「系统默认」：持久化 externalPlayerId=default 且 play:external 收到 playerId=default', 10000);
    evidence.playerPickDefault = { ...pickDefault, playsBefore };
    check(pickDefault.externalPlayerId === 'default' && pickDefault.lastCall.playerId === 'default' && pickDefault.lastCall.configuredPlayerId === 'default' && pickDefault.lastCall.hasPath === true && pickDefault.callCount === playsBefore + 1 && pickDefault.caretExpanded === 'false' && pickDefault.playTip.includes('系统默认'), '点击菜单项「系统默认」：config.externalPlayerId=default 已持久化，play:external 收到 playerId="default"，菜单关闭且 ▶ 按钮提示变为「用 系统默认 打开」', JSON.stringify(pickDefault.lastCall));
    // reopen → ✓ on 系统默认 → pick 自动 → reset to auto & play:external receives ''
    await click('[data-action="player-picker"]');
    const reopened = await waitFor(`(() => { const sel = document.querySelector('#player-menu .player-menu-item.selected'); return (sel && sel.dataset.playerId === 'default') ? { selectedId: sel.dataset.playerId, label: (sel.querySelector('.pm-label') || {}).textContent || '' } : null; })()`, '重新打开菜单：✓ 位于当前选中的「系统默认」', 8000);
    check(reopened.selectedId === 'default', '重新打开菜单时 ✓ 标记落在当前选中的「系统默认」', JSON.stringify(reopened));
    await click('#player-menu [data-action="player-pick"][data-player-id=""]');
    const pickAuto = await waitFor(`(async () => {
      const c = await window.cv.invoke('config:get');
      const calls = await window.cv.invoke('smoke:externalPlays');
      const last = calls[calls.length - 1];
      const btn = document.querySelector('.btn-play-hero[data-action="play-external"]');
      if (c.externalPlayerId !== '' || !last || last.playerId !== '' || last.movieId !== ${JSON.stringify(idA)} || last.configuredPlayerId !== '') return null;
      if (document.querySelector('#player-menu') || !btn) return null;
      const tip = (btn.getAttribute('title') || '') + '|' + (btn.getAttribute('data-tip') || '');
      if (!tip.includes('自动选择播放器')) return null;
      return { externalPlayerId: c.externalPlayerId, lastCall: { movieId: last.movieId, playerId: last.playerId, configuredPlayerId: last.configuredPlayerId }, callCount: calls.length, playTip: tip };
    })()`, '点击「自动」：externalPlayerId 复位为空且 play:external 收到 playerId=""', 10000);
    evidence.playerPickAuto = { ...pickAuto, playsBefore: pickDefault.callCount };
    check(pickAuto.externalPlayerId === '' && pickAuto.lastCall.playerId === '' && pickAuto.lastCall.configuredPlayerId === '' && pickAuto.callCount === pickDefault.callCount + 1 && pickAuto.playTip.includes('自动选择播放器'), '点击菜单项「自动」：externalPlayerId 复位为空，play:external 收到空 playerId（按自动顺序选择），▶ 提示恢复「自动选择播放器打开」', JSON.stringify(pickAuto.lastCall));
    await click('#sub-panel [data-action="subtitle-align"]');
    const subA = await waitFor(`(async () => { const m = await window.cv.invoke('library:get', ${JSON.stringify(idA)}); const t = document.querySelector('#sub-panel') ? document.querySelector('#sub-panel').innerText : ''; return (m.sub.status === 'aligned' && t.includes('已对齐') && t.includes('🟢')) ? { status: m.sub.status, offsetSec: m.sub.offsetSec, score: m.sub.score, driftDetected: m.sub.driftDetected, summary: m.sub.summary, origBackupPath: m.sub.origBackupPath, panel: t.slice(0, 200) } : null; })()`, 'A 对齐完成且面板刷新为 🟢', 20000);
    evidence.subA = subA;
    check(subA.status === 'aligned' && Math.abs(subA.offsetSec) <= 0.35 && subA.score >= 0.18 && subA.driftDetected === false, 'A 准确字幕判为 🟢 已对齐（|offset|≤0.35s）', `offset=${subA.offsetSec}s score=${subA.score} summary=${subA.summary}`);
    check(fs.readFileSync(A_SUB).equals(accurateBuf) && !fs.existsSync(`${A_SUB}.orig.bak`), 'A 已对齐字幕文件未被改写、无 .orig.bak');
    const noAnim = await evaluate(`({ backdrop: document.querySelector('[data-modal="detail"]').classList.contains('no-anim'), modal: document.querySelector('[data-modal="detail"] .modal').classList.contains('no-anim'), anim: getComputedStyle(document.querySelector('[data-modal="detail"] .modal')).animationName })`);
    check(noAnim.backdrop && noAnim.anim === 'none', '详情页数据刷新时不重播入场动画（无闪烁）', JSON.stringify(noAnim));
    await sleep(120);
    await screenshot('ui-smoke-04-detail-aligned.png');

    console.log('\n── 5b. 内置 HTML5 预览：cinevault://asset/video Range 206 + WebVTT 字幕轨');
    await click('[data-action="open-preview"]');
    await waitFor(`document.querySelector('#preview-video') && document.querySelector('#preview-video').readyState >= 1`, '预览视频加载元数据', 20000);
    const preview = await evaluate(`(() => { const v = document.querySelector('#preview-video'); return { src: v.src, readyState: v.readyState, videoWidth: v.videoWidth, videoHeight: v.videoHeight, duration: v.duration, error: v.error ? v.error.message || v.error.code : null, tracks: v.textTracks ? v.textTracks.length : -1, trackMode: v.textTracks && v.textTracks[0] ? v.textTracks[0].mode : '', trackLabel: v.textTracks && v.textTracks[0] ? v.textTracks[0].label : '', head: document.querySelector('.preview-head').innerText.replace(/\\s+/g, ' ').trim(), note: (document.querySelector('#preview-note') || {}).innerText || '', hasToolbar: !!document.querySelector('#preview-toolbar'), errHidden: document.querySelector('#preview-error').classList.contains('hidden') }; })()`);
    evidence.preview = preview;
    check(preview.src === `cinevault://asset/video/${idA}` && preview.error === null, '预览 <video> 使用 cinevault://asset/video/<id> 且无解码错误', `${preview.src}`);
    check(preview.videoWidth === 320 && preview.videoHeight === 180 && preview.duration > 67 && preview.duration < 69, '内置内核解码 MP4/H.264 成功（320×180，≈68s）', `${preview.videoWidth}x${preview.videoHeight} dur=${preview.duration} readyState=${preview.readyState}`);
    check(preview.tracks >= 1 && (preview.trackLabel === 'CineVault Target' || preview.trackLabel === '中文字幕') && preview.trackMode === 'showing' && preview.errHidden === true, 'WebVTT 字幕轨已挂载且仅启用 CineVault 目标语言轨', `tracks=${preview.tracks} label=${preview.trackLabel} mode=${preview.trackMode}`);
    check(preview.hasToolbar && (preview.head.includes('字幕') || preview.note.includes('单轨') || preview.note.includes('字幕')), '预览工具栏与零泄露单轨提示就绪', preview.head.slice(0, 80));
    // V1.3: Test preview subtitle off / top-avoid / mask / tall-mask toggles
    await click('[data-action="preview-sub-mode"][data-mode="off"]');
    await sleep(250);
    const previewOff = await evaluate(`(() => { const v = document.querySelector('#preview-video'); const modes = Array.from(v.textTracks || []).map(t => t.mode); return { modes, offActive: document.querySelector('[data-action="preview-sub-mode"][data-mode="off"]').classList.contains('active'), note: (document.querySelector('#preview-note') || {}).innerText || '' }; })()`);
    check(previewOff.offActive && previewOff.modes.every((m) => m === 'disabled'), 'V1.3 内置预览点击「关闭字幕」彻底禁用所有 textTracks 且不回弹', JSON.stringify(previewOff.modes));
    await click('[data-action="preview-sub-mode"][data-mode="external"]');
    await sleep(150);
    await click('[data-action="preview-style"][data-style="top"]');
    await sleep(120);
    const previewTop = await evaluate(`({ topCls: document.querySelector('#preview-mask-band').classList.contains('top-avoid'), topBtnActive: document.querySelector('[data-action="preview-style"][data-style="top"]').classList.contains('active'), hideNative: document.querySelector('#preview-video').classList.contains('preview-hide-native-cue') })`);
    check(previewTop.topCls && previewTop.topBtnActive && previewTop.hideNative, 'V1.3 内置预览支持切换「顶部避让显示」避开底部硬字幕', JSON.stringify(previewTop));
    await click('[data-action="preview-style"][data-style="mask"]');
    await sleep(120);
    await click('[data-action="preview-mask-tall"]');
    await sleep(120);
    const previewMask = await evaluate(`({ maskCls: document.querySelector('#preview-video').classList.contains('preview-opaque-mask'), tallCls: document.querySelector('#preview-mask-band').classList.contains('tall'), maskBtnActive: document.querySelector('[data-action="preview-style"][data-style="mask"]').classList.contains('active') })`);
    check(previewMask.maskCls && previewMask.tallCls && previewMask.maskBtnActive, 'V1.3 内置预览支持「底部黑底遮挡」与「加高遮罩」防重叠', JSON.stringify(previewMask));
    const rangeRes = await evaluate(`(async () => { const r = await fetch('cinevault://asset/video/${idA}', { headers: { Range: 'bytes=0-1023' } }); const b = await r.arrayBuffer(); const out = { status: r.status, len: b.byteLength, cr: r.headers.get('content-range'), ar: r.headers.get('accept-ranges'), ct: r.headers.get('content-type') }; const r2 = await fetch('cinevault://asset/video/${idA}', { headers: { Range: 'bytes=99000000-' } }); out.badStatus = r2.status; out.badCr = r2.headers.get('content-range'); return out; })()`);
    evidence.videoRange = rangeRes;
    const totalBytes = fs.statSync(A_PATH).size;
    check(rangeRes.status === 206 && rangeRes.len === 1024 && rangeRes.ar === 'bytes' && rangeRes.cr === `bytes 0-1023/${totalBytes}` && rangeRes.ct === 'video/mp4', '视频流 Range 请求返回 206 Partial Content', JSON.stringify(rangeRes));
    check(rangeRes.badStatus === 416 && rangeRes.badCr === `bytes */${totalBytes}`, '越界 Range 返回 416', `${rangeRes.badStatus} ${rangeRes.badCr}`);
    const vttCheck = await evaluate(`(async () => { const vtt = await window.cv.invoke('subtitle:vtt', ${JSON.stringify(idA)}); return { head: vtt.slice(0, 60), hasText: vtt.includes('对白第1句'), hasTime: /00:00:01\\.3/.test(vtt) }; })()`);
    check(vttCheck.head.startsWith('WEBVTT') && vttCheck.hasText && vttCheck.hasTime, 'subtitle:vtt 输出 WEBVTT（含校准后的时间轴与中文对白）', vttCheck.head.replace(/\n/g, ' '));
    await screenshot('ui-smoke-05-preview.png');
    await click('[data-action="close-preview"]');
    await waitFor(`!document.querySelector('#preview-video') && !!document.querySelector('#detail-scroll')`, '关闭预览回到详情页');

    console.log('\n── 5c. 重新匹配弹窗（真实豆瓣检索 + 应用候选）');
    await click('[data-action="rematch-open"]');
    await waitFor(`!!document.querySelector('#rematch-input')`, '打开重新匹配弹窗');
    await evaluate(`(() => { const i = document.querySelector('#rematch-input'); i.value = '盗梦空间'; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await sleep(700); // 等输入防抖（480ms）触发的搜索把加载态替换为最终结果
    await waitFor(`!!document.querySelector('#rematch-list') && !document.querySelector('[data-modal="rematch"] .rematch-state') && document.querySelectorAll('#rematch-list .rematch-row').length >= 1 && document.querySelector('#rematch-list').innerText.includes('盗梦空间')`, '重新匹配候选项出现（搜索已结束）', 30000);
    const rem = await evaluate(`({ rows: Array.from(document.querySelectorAll('#rematch-list .rematch-row')).map(r => r.innerText.replace(/\\s+/g, ' ').trim()).slice(0, 4), modalText: document.querySelector('[data-modal="rematch"]').innerText.slice(0, 120) })`);
    evidence.rematchSearch = rem;
    check(rem.rows.length >= 1 && rem.rows[0].includes('盗梦空间'), '输入关键词实时检索到豆瓣候选', `${rem.rows.length} 条，Top1：${rem.rows[0].slice(0, 60)}`);
    await screenshot('ui-smoke-06-rematch.png');
    await click('#rematch-list .rematch-row [data-action="rematch-apply"]');
    const remApplied = await waitFor(`(async () => { const m = await window.cv.invoke('library:get', ${JSON.stringify(idA)}); return (m.meta && m.meta.manual === true && !document.querySelector('#rematch-input') && document.querySelector('#detail-scroll')) ? { title: m.meta.title, year: m.meta.year, manual: m.meta.manual, posterFile: m.meta.posterFile, detailHasTitle: document.querySelector('#detail-scroll').innerText.includes(m.meta.title) } : null; })()`, '重新匹配应用成功', 30000);
    evidence.rematchApplied = remApplied;
    check(remApplied.manual === true && remApplied.title === '盗梦空间' && remApplied.detailHasTitle, '选用候选后更新详情（manual=true）', JSON.stringify(remApplied));
    await screenshot('ui-smoke-06b-detail-rematched.png');
    await click('[data-action="close-detail"]');
    await waitFor(`!document.querySelector('#detail-scroll')`, '关闭详情页');

    // ============================================================ 6. detail B: (already auto-calibrated) → realign → manual shift → restore → recalibrate
    console.log('\n── 6. 详情页 B：自动校准后重查 🟢 → 手动 ± → 还原到原始滞后字幕 → 再对齐重新判 🟡 已校准');
    await click(`.movie-card[data-id="${idB}"]`);
    await waitFor(`document.querySelector('#detail-scroll') && document.querySelector('#detail-scroll').innerText.includes('流浪地球')`, '打开 B 详情页');
    const detailB0 = await evaluate(`({ subText: document.querySelector('#sub-panel').innerText, hasBackdrop: !!document.querySelector('[data-modal="detail"] .detail-backdrop-img'), hasHeroPlay: !!document.querySelector('[data-modal="detail"] .btn-play-hero[data-action="play-external"]'), advCollapsed: Boolean(document.querySelector('details.detail-advanced') && !document.querySelector('details.detail-advanced').open) })`);
    check(detailB0.subText.includes('已校准') && detailB0.subText.includes('🟡') && detailB0.hasBackdrop && detailB0.hasHeroPlay && detailB0.advCollapsed, 'B 详情面板显示已自动校准 🟡、40px 模糊海报背景与琥珀主播放按钮，高级区默认收起', detailB0.subText.split('\n').find((l) => l.includes('已校准')) || '');
    await click('#sub-panel [data-action="subtitle-align"]');
    const subB = await waitFor(`(async () => { const m = await window.cv.invoke('library:get', ${JSON.stringify(idB)}); const t = document.querySelector('#sub-panel') ? document.querySelector('#sub-panel').innerText : ''; return (m.sub.status === 'aligned' && t.includes('已对齐') && t.includes('🟢')) ? { status: m.sub.status, offsetSec: m.sub.offsetSec, score: m.sub.score, driftDetected: m.sub.driftDetected, summary: m.sub.summary, activePath: m.sub.activePath, encoding: m.sub.encoding } : null; })()`, 'B 已校准字幕重查判为 🟢 已对齐', 20000);
    evidence.subB = subB;
    check(subB.status === 'aligned' && Math.abs(subB.offsetSec) <= 0.35 && subB.driftDetected === false, '已校准字幕再次对轴：🟢 已对齐（|offset|≤0.35s）', `offset=${subB.offsetSec}s score=${subB.score} summary=${subB.summary}`);
    check(fs.existsSync(`${B_SUB}.orig.bak`) && fs.readFileSync(`${B_SUB}.orig.bak`).equals(shiftedBuf), '.orig.bak 保留最初下载的滞后字幕原始字节', path.basename(`${B_SUB}.orig.bak`));
    await screenshot('ui-smoke-07-calibrated.png');
    await click('details.detail-advanced > summary');
    await waitFor(`Boolean(document.querySelector('details.detail-advanced') && document.querySelector('details.detail-advanced').open)`, '展开详情页高级信息区');
    const advTools = await evaluate(`({ hasShift: !!document.querySelector('details.detail-advanced [data-action="manual-shift"]'), hasRestore: !!document.querySelector('details.detail-advanced [data-action="subtitle-restore"]'), hasCopyPath: !!document.querySelector('details.detail-advanced [data-action="copy-path"]') })`);
    check(advTools.hasShift && advTools.hasRestore && advTools.hasCopyPath, '详情页高级区包含手动微调、一键还原与文件路径复制按钮');
    await click('details.detail-advanced [data-action="manual-shift"][data-delta="0.5"]');
    const m1 = await waitFor(`(async () => { const m = await window.cv.invoke('library:get', ${JSON.stringify(idB)}); const t = document.querySelector('#detail-scroll') ? document.querySelector('#detail-scroll').innerText : ''; return (m.sub.manualOffsetSec === 0.5 && t.includes('手动微调')) ? { manualOffsetSec: m.sub.manualOffsetSec, status: m.sub.status, text: t.match(/手动微调[^\\n]*/)?.[0] || '' } : null; })()`, '手动 +0.5s 生效', 10000);
    const p1 = parseSubtitle(fs.readFileSync(B_SUB, 'utf8'), 'srt').cues;
    const e1 = maxCueErr(p1, shift(baseCues, 500));
    check(m1.manualOffsetSec === 0.5 && e1 <= 20, '点击 +0.5s：时间戳后移 500ms 且标记为手动微调', `maxErr=${e1}ms ${m1.text}`);
    await click('details.detail-advanced [data-action="manual-shift"][data-delta="-0.1"]');
    const m2 = await waitFor(`(async () => { const m = await window.cv.invoke('library:get', ${JSON.stringify(idB)}); return m.sub.manualOffsetSec === 0.4 ? { manualOffsetSec: m.sub.manualOffsetSec } : null; })()`, '再点 -0.1s 生效', 10000);
    const e2 = maxCueErr(parseSubtitle(fs.readFileSync(B_SUB, 'utf8'), 'srt').cues, shift(baseCues, 400));
    check(m2.manualOffsetSec === 0.4 && e2 <= 20, '点击 -0.1s：累计 +0.4s，时间戳相对基准 +400ms', `maxErr=${e2}ms`);
    await click('details.detail-advanced [data-action="subtitle-restore"]');
    const rest = await waitFor(`(async () => { const m = await window.cv.invoke('library:get', ${JSON.stringify(idB)}); const t = document.querySelector('#sub-panel') ? document.querySelector('#sub-panel').innerText : ''; return (m.sub.status === 'unchecked' && t.includes('已还原')) ? { status: m.sub.status, manualOffsetSec: m.sub.manualOffsetSec, summary: m.sub.summary } : null; })()`, '一键还原完成', 10000);
    check(rest.status === 'unchecked' && rest.manualOffsetSec === 0 && fs.readFileSync(B_SUB).equals(shiftedBuf), '一键还原：字幕字节回到原始 .orig.bak、面板 ⏳ 已还原', rest.summary);
    await click('#sub-panel [data-action="subtitle-align"]');
    const subB2 = await waitFor(`(async () => { const m = await window.cv.invoke('library:get', ${JSON.stringify(idB)}); const t = document.querySelector('#sub-panel') ? document.querySelector('#sub-panel').innerText : ''; return (m.sub.status === 'calibrated' && t.includes('已校准') && t.includes('🟡')) ? { status: m.sub.status, offsetSec: m.sub.offsetSec, summary: m.sub.summary } : null; })()`, 'B 再次校准', 20000);
    check(subB2.status === 'calibrated' && Math.abs(subB2.offsetSec + 4.5) <= 0.35 && fs.existsSync(`${B_SUB}.orig.bak`) && fs.readFileSync(`${B_SUB}.orig.bak`).equals(shiftedBuf), '还原后再次校准：🟡 已校准（offset≈-4.5s）且仍保留最初 .orig.bak', `offset=${subB2.offsetSec}s summary=${subB2.summary}`);
    await click('[data-action="close-detail"]');
    await waitFor(`!document.querySelector('#detail-scroll')`, '关闭详情页');

    // ============================================================ 7. filters / search
    console.log('\n── 7. 字幕状态筛选、类型/年份筛选、中英文实时搜索');
    const tabCounts = await evaluate(`Array.from(document.querySelectorAll('#status-tabs .tab')).map(t => t.innerText.replace(/\\s+/g, ' ').trim())`);
    evidence.tabCounts = tabCounts;
    check(tabCounts.some((t) => t.includes('已对齐') && /1/.test(t)) && tabCounts.some((t) => t.includes('已校准') && /1/.test(t)), '筛选标签显示 🟢1 / 🟡1 计数', tabCounts.join(' | '));
    await click('#status-tabs [data-status="calibrated"]');
    await sleep(120);
    let cards = await evaluate(`Array.from(document.querySelectorAll('#poster-grid .movie-card')).map(c => c.querySelector('.card-title').innerText + '|' + c.querySelector('.poster-status').innerText)`);
    check(cards.length === 1 && cards[0].includes('流浪地球') && cards[0].includes('已校准'), '筛选「🟡 已校准」仅显示流浪地球', cards.join(' / '));
    await click('#status-tabs [data-status="aligned"]');
    await sleep(120);
    cards = await evaluate(`Array.from(document.querySelectorAll('#poster-grid .movie-card')).map(c => c.querySelector('.card-title').innerText + '|' + c.querySelector('.poster-status').innerText)`);
    check(cards.length === 1 && cards[0].includes('盗梦空间') && cards[0].includes('已对齐'), '筛选「🟢 已对齐」仅显示盗梦空间', cards.join(' / '));
    await click('#status-tabs [data-status="all"]');
    await sleep(120);
    await click('#btn-toggle-filters');
    await sleep(120);
    const drawerOpen = await evaluate(`!document.querySelector('#filter-drawer').classList.contains('hidden')`);
    check(drawerOpen === true, '点击「筛选 ▾」展开折叠筛选抽屉');
    await evaluate(`(() => { const s = document.querySelector('#filter-year'); const opt = Array.from(s.options).find(o => o.value === '2019'); if (!opt) return false; s.value = '2019'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await sleep(120);
    cards = await evaluate(`Array.from(document.querySelectorAll('#poster-grid .movie-card')).map(c => c.querySelector('.card-title').innerText)`);
    const yearOpts = await evaluate(`Array.from(document.querySelector('#filter-year').options).map(o => o.value).filter(Boolean)`);
    const genreOpts = await evaluate(`Array.from(document.querySelector('#filter-genre').options).map(o => o.value).filter(Boolean)`);
    const filterBadge = await evaluate(`({ hidden: document.querySelector('#filter-active-badge').classList.contains('hidden'), text: document.querySelector('#filter-active-badge').textContent.trim() })`);
    check(cards.length === 1 && cards[0] === '流浪地球' && yearOpts.includes('2010') && yearOpts.includes('2019') && !filterBadge.hidden && filterBadge.text === '1', '年份筛选 2019 → 仅流浪地球（徽章计数=1，选项含 2010/2019）', `years=${yearOpts.join(',')} cards=${cards.join(',')}`);
    check(genreOpts.includes('科幻') && genreOpts.includes('剧情'), '类型筛选选项来自已刮削元数据', genreOpts.join(', '));
    await evaluate(`(() => { const s = document.querySelector('#filter-year'); s.value = ''; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await click('#btn-toggle-filters');
    await sleep(100);
    const searchAndCount = async (q) => {
      await evaluate(`(() => { const s = document.querySelector('#search-input'); s.value = ${JSON.stringify(q)}; s.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      await sleep(120);
      return evaluate(`Array.from(document.querySelectorAll('#poster-grid .movie-card')).map(c => c.querySelector('.card-title').innerText)`);
    };
    const s1 = await searchAndCount('Inception');
    check(s1.length === 1 && s1[0] === '盗梦空间', '英文搜索 Inception → 仅盗梦空间', s1.join(','));
    const s2 = await searchAndCount('流浪');
    check(s2.length === 1 && s2[0] === '流浪地球', '中文搜索 流浪 → 仅流浪地球', s2.join(','));
    const s3 = await searchAndCount('黑暗骑士');
    check(s3.length === 0, '无匹配关键词显示空态而非残留卡片', `cards=${s3.length}`);
    await click('#search-clear');
    await sleep(150);
    cards = await evaluate(`document.querySelectorAll('#poster-grid .movie-card').length`);
    check(cards === 2, '清空搜索恢复 2 张卡片', cards);

    // ============================================================ 8. batch align via button
    console.log('\n── 8. 一键校准全部字幕（批量任务 + 队列浮窗 + 统计）');
    await click('#btn-top-align');
    const alignDone = await waitFor(`(async () => { const s = (await window.cv.invoke('jobs:getStatus')).align; return s.status === 'done' ? s : null; })()`, '批量对轴完成', 60000, 300);
    evidence.batchAlign = alignDone;
    // B 的 .srt 在上一轮已被校准重写为准确时间轴，因此批量对轴重查时 A、B 都直接判为 🟢 已对齐（不重复改写）。
    const tabTextsAfter = await waitFor(`(() => { const t = Array.from(document.querySelectorAll('#status-tabs .tab')).map(x => x.innerText.replace(/\\s+/g, ' ').trim()); return (t.length === 2 && t[0] === '全部 2' && t[1] === '🟢 已对齐 2') ? t : null; })()`, '批量对轴后标签计数刷新且零计数标签隐藏', 8000);
    evidence.tabCountsAfterBatch = tabTextsAfter;
    check(alignDone.total === 2 && alignDone.processed === 2 && alignDone.aligned === 2 && alignDone.calibrated === 0 && alignDone.mismatch === 0 && alignDone.none === 0 && alignDone.failed === 0, '批量统计：重查 2 部均 🟢 已对齐（不重复改写已校准字幕）🔴0 ⚪0', JSON.stringify({ total: alignDone.total, aligned: alignDone.aligned, calibrated: alignDone.calibrated, mismatch: alignDone.mismatch, none: alignDone.none, failed: alignDone.failed }));
    check(tabTextsAfter.join(' | ') === '全部 2 | 🟢 已对齐 2', '海报墙筛选标签计数与批量结果一致（零计数状态全部隐藏）', tabTextsAfter.join(' | '));
    const afterBatch = await evaluate(`(async () => { const m = await window.cv.invoke('library:get', ${JSON.stringify(idB)}); return { status: m.sub.status, offsetSec: m.sub.offsetSec, origOk: true }; })()`);
    check(afterBatch.status === 'aligned' && Math.abs(afterBatch.offsetSec) <= 0.35 && fs.readFileSync(`${B_SUB}.orig.bak`).equals(shiftedBuf), 'B 校准后的字幕在批量重查后保持 🟢，.orig.bak 仍为最初原稿', `status=${afterBatch.status} offset=${afterBatch.offsetSec}s`);
    await screenshot('ui-smoke-08-library-after-align.png');

    // ============================================================ 9. settings key flows (no echo)
    console.log('\n── 9. 设置页保存/清除密钥：顶栏隐藏、危险操作区独立、界面不回显明文');
    await click('#nav-settings');
    await waitFor(`!document.querySelector('#view-settings').classList.contains('hidden')`, '切到设置页');
    const settingsLayout = await evaluate(`(() => {
      const sbRect = document.querySelector('#sidebar').getBoundingClientRect();
      const pop = document.querySelector('#settings-root .info-tip-pop');
      const popRect = pop ? pop.getBoundingClientRect() : null;
      return {
        topbarHidden: document.querySelector('#library-topbar').classList.contains('hidden'),
        fabHidden: document.querySelector('#btn-fab').classList.contains('hidden'),
        fabWrapHidden: document.querySelector('#fab-wrap').classList.contains('hidden'),
        dockHidden: document.querySelector('#queue-dock').classList.contains('hidden'),
        badgeHidden: document.querySelector('#fab-task-badge').classList.contains('hidden'),
        hasDangerCard: !!document.querySelector('#settings-danger-card.card-danger'),
        infoTips: document.querySelectorAll('#settings-root .info-tip').length,
        tipInsideMain: Boolean(popRect && popRect.left >= sbRect.right && popRect.right <= window.innerWidth),
        tipBounds: popRect ? { left: Math.round(popRect.left), right: Math.round(popRect.right), sidebarRight: Math.round(sbRect.right), winW: window.innerWidth } : null,
      };
    })()`);
    check(settingsLayout.topbarHidden && settingsLayout.fabHidden && settingsLayout.fabWrapHidden && settingsLayout.dockHidden && settingsLayout.badgeHidden && settingsLayout.hasDangerCard && settingsLayout.infoTips >= 3 && settingsLayout.tipInsideMain, '设置页自动隐藏片库顶栏、+ FAB 及已结束任务队列/角标，配备独立「危险操作」卡片且 ⓘ 浮层不左越界', JSON.stringify(settingsLayout));
    await evaluate(`(() => { const i = document.querySelector('#tmdb-key-input'); i.value = ${JSON.stringify(FAKE_TMDB_KEY)}; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await click('[data-settings-action="save-tmdb"]');
    const cfgSaved = await waitFor(`(async () => { const c = await window.cv.invoke('config:get'); return c.tmdbKeySet ? c : null; })()`, 'TMDB Key 已保存', 8000);
    const settingsAfterSave = await evaluate(`({ text: document.querySelector('#settings-root').innerText, placeholder: document.querySelector('#tmdb-key-input').placeholder, value: document.querySelector('#tmdb-key-input').value, bodyHasKey: document.body.innerText.includes(${JSON.stringify(FAKE_TMDB_KEY)}), htmlHasKey: document.documentElement.innerHTML.includes(${JSON.stringify(FAKE_TMDB_KEY)}) })`);
    evidence.configAfterTmdbSave = { tmdbKeySet: cfgSaved.tmdbKeySet, assrtTokenSet: cfgSaved.assrtTokenSet, keyLeakInUi: settingsAfterSave.bodyHasKey || settingsAfterSave.htmlHasKey };
    check(cfgSaved.tmdbKeySet === true && Object.prototype.hasOwnProperty.call(cfgSaved, 'tmdbKey') === false, 'config:get 仅返回 tmdbKeySet=true，无 tmdbKey 字段');
    check(!settingsAfterSave.bodyHasKey && !settingsAfterSave.htmlHasKey && settingsAfterSave.value === '' && settingsAfterSave.placeholder.includes('已保存'), '保存后界面/DOM 不回显 Key 明文，输入框清空并提示已保存', settingsAfterSave.placeholder);
    const cfgDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
    check(cfgDisk.tmdbKey === FAKE_TMDB_KEY, 'Key 仅落在本机数据目录 config.json');
    await click('[data-settings-action="clear-tmdb"]');
    const cfgCleared = await waitFor(`(async () => { const c = await window.cv.invoke('config:get'); return c.tmdbKeySet === false ? c : null; })()`, 'TMDB Key 已清除', 8000);
    check(cfgCleared.tmdbKeySet === false && JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')).tmdbKey === '', '清除后 tmdbKeySet=false 且磁盘不再含 Key');
    await evaluate(`(() => { const i = document.querySelector('#assrt-token-input'); i.value = ${JSON.stringify(FAKE_ASSRT_TOKEN)}; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await click('[data-settings-action="save-assrt"]');
    const cfgAssrt = await waitFor(`(async () => { const c = await window.cv.invoke('config:get'); return c.assrtTokenSet ? c : null; })()`, 'ASSRT Token 已保存', 8000);
    const assrtLeak = await evaluate(`document.body.innerText.includes(${JSON.stringify(FAKE_ASSRT_TOKEN)}) || document.documentElement.innerHTML.includes(${JSON.stringify(FAKE_ASSRT_TOKEN)})`);
    check(cfgAssrt.assrtTokenSet === true && assrtLeak === false && !Object.prototype.hasOwnProperty.call(cfgAssrt, 'assrtToken'), 'ASSRT Token 保存后仅回显 assrtTokenSet=true、不回显明文');
    await click('[data-settings-action="clear-assrt"]');
    await waitFor(`(async () => (await window.cv.invoke('config:get')).assrtTokenSet === false)()`, 'ASSRT Token 已清除', 8000);
    check(true, 'ASSRT Token 清除成功');
    const settingsInfo = await evaluate(`({ text: document.querySelector('#settings-root').innerText, pw: document.querySelector('#tmdb-key-input').type, hasWhatsNewBtn: !!document.querySelector('#btn-settings-whats-new'), hasUiLang: !!document.querySelector('#settings-ui-lang'), hasPresetGlobal: !!document.querySelector('#btn-preset-global'), hasPlayerCard: !!document.querySelector('#settings-player-card'), hasPlayerInput: !!document.querySelector('#external-player-input'), hasPlayerPick: !!document.querySelector('[data-settings-action="pick-player"]') })`);
    check(settingsInfo.text.includes('45.8.2') || settingsInfo.text.includes('ffmpeg'), '设置页显示运行环境信息', settingsInfo.text.split('\n').filter((l) => /Electron|ffmpeg/i.test(l)).slice(0, 2).join(' / '));
    check(settingsInfo.hasWhatsNewBtn && settingsInfo.hasUiLang && settingsInfo.hasPresetGlobal && settingsInfo.text.includes('CC BY-NC 4.0') && settingsInfo.text.includes('CC BY-SA'), '设置页展示 v1.2.0 语言配置、地区预设、合规声明（TMDB / OMDb CC BY-NC 4.0 / TVmaze CC BY-SA）与查看更新说明入口');
    check(settingsInfo.hasPlayerCard && settingsInfo.hasPlayerInput && settingsInfo.hasPlayerPick, 'V1.3 设置页展示「外部视频播放器」配置卡片（路径输入、选择按钮与已探测播放器列表）');

    // ---- B. settings player radio list: detected players clickable, badge + config.externalPlayerId sync, custom path still works
    const playerCard0 = await evaluate(`(async () => {
      const cfg = await window.cv.invoke('config:get');
      const opts = Array.from(document.querySelectorAll('#settings-player-card .player-option')).map(b => ({ id: b.dataset.playerId === undefined ? '__undef' : b.dataset.playerId, label: (b.querySelector('.po-label') || {}).textContent || '', subCount: b.querySelectorAll('.po-sub').length, title: b.getAttribute('title') || '', selected: b.classList.contains('selected'), checked: b.getAttribute('aria-checked'), mark: ((b.querySelector('.po-radio') || {}).textContent || '').trim(), action: b.dataset.settingsAction || '' }));
      const list = document.querySelector('#settings-player-card .player-option-list');
      return { options: opts, badge: ((document.querySelector('#settings-player-card .key-badge') || {}).textContent || '').trim(), role: list ? list.getAttribute('role') : '', detected: (cfg.detectedPlayers || []).map(p => p.id), externalPlayerId: cfg.externalPlayerId };
    })()`);
    evidence.settingsPlayerOptions = playerCard0;
    const pOpts = playerCard0.options;
    const pAuto = pOpts.find((o) => o.id === '') || {};
    const pQt = pOpts.find((o) => o.id === 'quicktime') || {};
    check(pOpts.length >= 2 && pAuto.id === '' && pAuto.label === '自动选择' && pAuto.title === '按优先顺序自动选择可用播放器' && pOpts.every((o) => o.subCount === 0) && (!pQt.id || (pQt.title.length > 0 && pQt.label === 'QuickTime Player')) && pAuto.selected && pAuto.mark === '✓' && pAuto.action === 'pick-player-option' && pOpts.some((o) => o.id === 'default' && o.label === '系统默认') && playerCard0.detected.every((id) => pOpts.some((o) => o.id === id)) && pOpts.filter((o) => o.selected).length === 1 && playerCard0.role === 'radiogroup' && playerCard0.badge === '自动选择' && playerCard0.externalPlayerId === '', '设置页「外部视频播放器」卡片：自动选择 + 已探测播放器 + 系统默认 以可点击单选列表呈现，只显示播放器名称、无灰色 id 副标题（说明与命令路径在 title 悬停提示），默认 ✓ 在「自动选择」、徽标显示 自动选择', JSON.stringify({ ids: pOpts.map((o) => o.id), labels: pOpts.map((o) => o.label), titles: pOpts.map((o) => o.title), subCounts: pOpts.map((o) => o.subCount), detected: playerCard0.detected }));
    await click('#settings-player-card [data-settings-action="pick-player-option"][data-player-id="default"]');
    const pickedDefault = await waitFor(`(async () => {
      const c = await window.cv.invoke('config:get');
      const sel = document.querySelector('#settings-player-card .player-option.selected');
      const badge = ((document.querySelector('#settings-player-card .key-badge') || {}).textContent || '').trim();
      if (c.externalPlayerId !== 'default' || !sel || sel.dataset.playerId !== 'default' || badge !== '系统默认') return null;
      return { externalPlayerId: c.externalPlayerId, selectedId: sel.dataset.playerId, checked: sel.getAttribute('aria-checked'), mark: ((sel.querySelector('.po-radio') || {}).textContent || '').trim(), badge, selectedCount: document.querySelectorAll('#settings-player-card .player-option.selected').length, pickers: document.querySelectorAll('#settings-player-card [data-settings-action="pick-player-option"]').length };
    })()`, '点击设置页播放器单选「系统默认」：externalPlayerId=default 生效', 8000);
    evidence.settingsPickDefault = { ...pickedDefault, diskId: JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')).externalPlayerId };
    check(pickedDefault.externalPlayerId === 'default' && pickedDefault.selectedId === 'default' && pickedDefault.checked === 'true' && pickedDefault.mark === '✓' && pickedDefault.badge === '系统默认' && pickedDefault.selectedCount === 1 && pickedDefault.pickers === pOpts.length && evidence.settingsPickDefault.diskId === 'default', '设置页点击播放器单选项「系统默认」：✓ 与选中态迁移、徽标变为「系统默认」、config.externalPlayerId=default 落盘', JSON.stringify(pickedDefault));
    await sleep(200);
    await screenshot('ui-smoke-09a-settings-player-selected.png');
    await click('#settings-player-card [data-settings-action="pick-player-option"][data-player-id=""]');
    const pickedAuto = await waitFor(`(async () => {
      const c = await window.cv.invoke('config:get');
      const sel = document.querySelector('#settings-player-card .player-option.selected');
      const badge = ((document.querySelector('#settings-player-card .key-badge') || {}).textContent || '').trim();
      if (c.externalPlayerId !== '' || !sel || sel.dataset.playerId !== '' || badge !== '自动选择') return null;
      return { externalPlayerId: c.externalPlayerId, selectedId: sel.dataset.playerId, badge, selectedCount: document.querySelectorAll('#settings-player-card .player-option.selected').length };
    })()`, '点击设置页播放器单选「自动选择」：externalPlayerId 复位为空', 8000);
    check(pickedAuto.externalPlayerId === '' && pickedAuto.selectedId === '' && pickedAuto.selectedCount === 1 && JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')).externalPlayerId === '', '设置页点回「自动选择」：✓ 迁回第一项、徽标恢复「自动选择」、config.externalPlayerId 清空落盘', JSON.stringify(pickedAuto));
    // custom path flow still intact
    await evaluate(`(() => { const i = document.querySelector('#external-player-input'); i.value = '/Applications/ExamplePlayer.app/Contents/MacOS/example-player'; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await click('[data-settings-action="save-player"]');
    const customSaved = await waitFor(`(async () => {
      const c = await window.cv.invoke('config:get');
      const badge = ((document.querySelector('#settings-player-card .key-badge') || {}).textContent || '').trim();
      const input = document.querySelector('#external-player-input');
      const resetBtn = document.querySelector('[data-settings-action="reset-player"]');
      if (c.externalPlayerPath !== '/Applications/ExamplePlayer.app/Contents/MacOS/example-player' || c.externalPlayerId !== 'custom' || badge !== '自定义路径' || !input || input.value !== c.externalPlayerPath || !resetBtn || resetBtn.disabled) return null;
      return { externalPlayerPath: c.externalPlayerPath, externalPlayerId: c.externalPlayerId, badge, resetDisabled: resetBtn.disabled };
    })()`, '保存自定义播放器路径仍可用并切换为「自定义路径」', 8000);
    check(customSaved.externalPlayerId === 'custom' && customSaved.badge === '自定义路径' && customSaved.resetDisabled === false, '设置页自定义路径保存仍可用：externalPlayerId 自动切为 custom、徽标显示「自定义路径」、重置按钮可用', JSON.stringify(customSaved));
    await click('[data-settings-action="reset-player"]');
    const customReset = await waitFor(`(async () => {
      const c = await window.cv.invoke('config:get');
      const sel = document.querySelector('#settings-player-card .player-option.selected');
      const resetBtn = document.querySelector('[data-settings-action="reset-player"]');
      return (c.externalPlayerPath === '' && c.externalPlayerId === '' && sel && sel.dataset.playerId === '' && resetBtn && resetBtn.disabled === true) ? { externalPlayerPath: c.externalPlayerPath, externalPlayerId: c.externalPlayerId, selectedId: sel.dataset.playerId } : null;
    })()`, '重置自定义播放器路径后回到自动选择', 8000);
    check(customReset.externalPlayerPath === '' && customReset.externalPlayerId === '' && customReset.selectedId === '', '重置自定义播放器路径：路径清空、externalPlayerId 回到自动（空）、单选与徽标恢复「自动选择」', JSON.stringify(customReset));

    // v1.2.0 live i18n switch (zh-CN -> en -> zh-CN) + region preset switch (cn -> global -> cn)
    await evaluate(`(() => { const s = document.querySelector('#settings-ui-lang'); s.value = 'en'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    const enCheck = await waitFor(`(() => document.documentElement.lang === 'en' ? { lang: document.documentElement.lang, navLib: document.querySelector('#nav-library').innerText.trim() } : null)()`, '界面语言实时切换为 English', 8000);
    check(enCheck.lang === 'en', 'i18n 实时切换 English 生效并同步 <html lang="en">', JSON.stringify(enCheck));
    await evaluate(`(() => { const s = document.querySelector('#settings-ui-lang'); s.value = 'zh-CN'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await waitFor(`document.documentElement.lang === 'zh-CN'`, '界面语言切回简体中文', 8000);

    await click('#btn-preset-global');
    const globalCfg = await waitFor(`(async () => { const c = await window.cv.invoke('config:get'); return (c.providers && c.providers.regionPreset === 'global' && c.providers.metadataOrder[0] === 'tmdb') ? c.providers : null; })()`, '地区预设切换为海外推荐（Global）', 8000);
    check(globalCfg.regionPreset === 'global' && globalCfg.metadataOrder[0] === 'tmdb' && globalCfg.subtitleOrder[0] === 'opensubtitles', '可插拔数据源：一键切换海外推荐预设（TMDB / OpenSubtitles 优先）');
    await click('#btn-preset-cn');
    await waitFor(`(async () => { const c = await window.cv.invoke('config:get'); return (c.providers && c.providers.regionPreset === 'cn' && c.providers.metadataOrder[0] === 'douban') ? true : null; })()`, '地区预设切回中国大陆推荐（CN）', 8000);
    check(true, '可插拔数据源：切回中国大陆推荐预设（豆瓣 / 迅雷字幕优先）');

    await screenshot('ui-smoke-09-settings.png');
    await click('#nav-library');
    await waitFor(`!document.querySelector('#view-library').classList.contains('hidden')`, '返回海报墙');
    await sleep(300);
    await screenshot('ui-smoke-10-final.png');

    // ============================================================ 10. AI assistant panel (cloud against local mock + local/off switches + 4 capabilities)
    console.log('\n── 10. AI 智能助手：区别对比卡、档位推荐/本机检测、云端/本地/关闭切换、云端 Key 不回显 + 能力实测');
    await click('#nav-ai');
    await waitFor(`!document.querySelector('#view-ai').classList.contains('hidden') && !!document.querySelector('#ai-compare-card') && !!document.querySelector('#ai-cloud-card')`, '切到 AI 智能助手面板');
    const aiTopbarHidden = await evaluate(`document.querySelector('#library-topbar').classList.contains('hidden')`);
    check(aiTopbarHidden === true, 'AI 智能助手页面自动隐藏片库搜索与图标顶栏');
    await waitFor(`(async () => { const s = await window.cv.invoke('ai:getState'); return !!(s && s.hardware && s.recommendation); })()`, 'AI 状态加载完成', 10000);
    const aiUi0 = await evaluate(`({
      compareOff: document.querySelector('#ai-compare-off').innerText,
      compareOn: document.querySelector('#ai-compare-on').innerText,
      badge: document.querySelector('#ai-nav-badge').innerText.trim(),
      offActive: document.querySelector('#ai-mode-off').classList.contains('active'),
      ready: document.querySelector('#ai-ready-chip').innerText,
      cards: ['#ai-compare-card', '#ai-tier-card', '#ai-local-card', '#ai-cloud-card', '#ai-caps-card'].every((s) => !!document.querySelector(s)),
      caps: Array.from(document.querySelectorAll('#ai-caps-card li')).map((x) => x.innerText.replace(/\\s+/g, ' ').trim()),
      tierSubLow: document.querySelector('[data-ai-action="tier"][data-tier="low"]').innerText.replace(/\\s+/g, ' '),
    })`);
    evidence.aiInitialUi = { cards: aiUi0.cards, offActive: aiUi0.offActive, badge: aiUi0.badge, ready: aiUi0.ready, caps: aiUi0.caps };
    check(aiUi0.cards && aiUi0.offActive && aiUi0.ready.includes('未开启') && aiUi0.badge === '关', 'AI 面板默认「暂不开启（经典模式）」，导航徽标为「关」', `${aiUi0.ready} / badge=${aiUi0.badge}`);
    check(aiUi0.compareOff.includes('暂不开启（经典模式）') && aiUi0.compareOff.includes('多级智能扫盘') && aiUi0.compareOff.includes('豆瓣刮削 + IMDb 免代理兜底') && aiUi0.compareOff.includes('迅雷配字幕与音轨对轴') && aiUi0.compareOff.includes('零额外下载、零额外内存占用'), '对比卡片「暂不开启」列明：多级扫盘 / 豆瓣+IMDb / 迅雷配字幕与对轴 / 零额外下载与内存');
    check(['① 疑难文件名猜片名', '② 英文资料汉化', '③ 海报墙自然语言找片', '④ 字幕质量抽检'].every((t) => aiUi0.compareOn.includes(t)) && aiUi0.caps.length === 4, '对比卡片「开启 AI」列明 4 项新增能力（与能力入口一致）', aiUi0.caps.join(' / '));

    // ---- tier selection → automatic routing recommendation
    const clickAiTier = async (tier, expectMode, expectModel, expectText) => {
      await click(`[data-ai-action="tier"][data-tier="${tier}"]`);
      return waitFor(`(async () => { const s = await window.cv.invoke('ai:getState'); const ui = document.querySelector('#ai-reco-box') ? document.querySelector('#ai-reco-box').innerText.replace(/\\s+/g, ' ') : ''; return (s.tierSetting === '${tier}' && s.recommendation && s.recommendation.mode === '${expectMode}' && (${JSON.stringify(expectModel)} ? s.recommendation.modelId === ${JSON.stringify(expectModel)} : true) && ui.includes(${JSON.stringify(expectText)})) ? { tier: s.tier, tierSetting: s.tierSetting, mode: s.recommendation.mode, modelId: s.recommendation.modelId || null, title: s.recommendation.title, reason: s.recommendation.reason, reco: ui } : null; })()`, `档位 ${tier} 推荐与提示条生效`, 10000);
    };
    const recLow = await clickAiTier('low', 'cloud', null, '云端 API');
    evidence.aiTierLow = recLow;
    check(recLow.mode === 'cloud' && recLow.modelId === null && recLow.title.includes('云端 API') && recLow.reason.includes('卡顿') && aiUi0.tierSubLow.includes('卡顿发热'), '档位「8GB 及以下轻薄本」→ 明确提示本地跑模型会卡顿发热，直接主推云端 API', `${recLow.title}：${recLow.reason.slice(0, 60)}`);
    const recMid = await clickAiTier('mid', 'local', 'qwen2.5-1.5b', 'Qwen2.5-1.5B');
    evidence.aiTierMid = { tier: recMid.tier, mode: recMid.mode, modelId: recMid.modelId, title: recMid.title };
    check(recMid.mode === 'local' && recMid.modelId === 'qwen2.5-1.5b' && recMid.title.includes('Qwen2.5-1.5B'), '档位「16GB 主流电脑 / M 系 Mac」→ 推荐本地小模型 Qwen2.5-1.5B', `${recMid.title}`);
    const recHigh = await clickAiTier('high', 'local', 'qwen2.5-3b', 'Qwen2.5-3B');
    evidence.aiTierHigh = { tier: recHigh.tier, mode: recHigh.mode, modelId: recHigh.modelId, title: recHigh.title };
    check(recHigh.mode === 'local' && recHigh.modelId === 'qwen2.5-3b' && recHigh.title.includes('Qwen2.5-3B'), '档位「32GB+ 高配主机」→ 推荐本地小模型 Qwen2.5-3B', `${recHigh.title}`);
    await click('#ai-detect-hw-btn');
    const hw = await waitFor(`(async () => { const s = await window.cv.invoke('ai:getState'); const infoEl = document.querySelector('#ai-hw-info'); const info = infoEl ? infoEl.innerText.replace(/\\s+/g, ' ') : ''; const toast = document.querySelector('#toast-root').innerText; return (s.tierSetting === 'auto' && info.includes('内存') && info.includes('核') && info.includes('档位按本机配置自动判定') && toast.includes('本机配置')) ? { hardware: s.hardware, tier: s.tier, recommendation: s.recommendation, info } : null; })()`, '一键检测本机配置并自动判定档位', 10000);
    evidence.aiHardware = { ramGB: hw.hardware.ramGB, cores: hw.hardware.cores, arch: hw.hardware.arch, platform: hw.hardware.platform, tier: hw.tier, recKey: hw.recommendation.key, recMode: hw.recommendation.mode, recModelId: hw.recommendation.modelId || null, info: hw.info.slice(0, 140) };
    check(hw.hardware.ramGB > 0 && hw.hardware.cores > 0 && hw.tier === hw.recommendation.key && ((hw.tier === 'low' && hw.recommendation.mode === 'cloud') || (hw.tier !== 'low' && hw.recommendation.mode === 'local')), '一键检测本机配置：仅读取内存/CPU/架构并自动分流推荐（不扫描硬盘）', `RAM ${hw.hardware.ramGB}GB · ${hw.hardware.cores} 核 · ${hw.hardware.platform}/${hw.hardware.arch} → ${hw.tier} → ${hw.recommendation.mode}${hw.recommendation.modelId ? ' ' + hw.recommendation.modelId : ''}`);

    // ---- cloud provider templates + save key (never echoed)
    await click('[data-ai-action="provider"][data-provider="dashscope"]');
    const ds = await waitFor(`(async () => { const s = await window.cv.invoke('ai:getState'); return (s.cloud.provider === 'dashscope' && s.cloud.effectiveBaseUrl === 'https://dashscope.aliyuncs.com/compatible-mode/v1' && s.cloud.effectiveModel === 'qwen-plus' && s.cloud.apiKeySet === false) ? { baseUrl: s.cloud.effectiveBaseUrl, model: s.cloud.effectiveModel } : null; })()`, '切换阿里云百炼模板');
    check(ds.baseUrl === 'https://dashscope.aliyuncs.com/compatible-mode/v1' && ds.model === 'qwen-plus', '云端模板：阿里云百炼 DashScope · qwen-plus（仅模板，不内置密钥）', `${ds.baseUrl} · ${ds.model}`);
    await click('[data-ai-action="provider"][data-provider="deepseek"]');
    const dsk = await waitFor(`(async () => { const s = await window.cv.invoke('ai:getState'); return (s.cloud.provider === 'deepseek' && s.cloud.effectiveBaseUrl === 'https://api.deepseek.com/v1' && s.cloud.effectiveModel === 'deepseek-chat' && s.cloud.apiKeySet === false) ? { baseUrl: s.cloud.effectiveBaseUrl, model: s.cloud.effectiveModel } : null; })()`, '切换 DeepSeek 模板');
    check(dsk.baseUrl === 'https://api.deepseek.com/v1' && dsk.model === 'deepseek-chat', '云端模板：DeepSeek · deepseek-chat', `${dsk.baseUrl} · ${dsk.model}`);
    await click('[data-ai-action="provider"][data-provider="custom"]');
    await waitFor(`(async () => (await window.cv.invoke('ai:getState')).cloud.provider === 'custom' && !!document.querySelector('#ai-cloud-baseurl'))()`, '切换自定义 OpenAI 兼容地址');
    await evaluate(`(() => {
      const set = (sel, v) => { const el = document.querySelector(sel); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
      set('#ai-cloud-baseurl', ${JSON.stringify(AI_BASE)});
      set('#ai-cloud-model', 'mock-qwen');
      set('#ai-cloud-key', ${JSON.stringify(FAKE_AI_KEY)});
      return true;
    })()`);
    await click('#ai-cloud-box [data-ai-action="save-cloud"]');
    const savedCloud = await waitFor(`(async () => { const s = await window.cv.invoke('ai:getState'); return (s.cloud.apiKeySet && s.cloud.baseUrl === ${JSON.stringify(AI_BASE)} && s.cloud.model === 'mock-qwen') ? s : null; })()`, '云端配置保存完成', 10000);
    const aiKeyUi = await evaluate(`({ keyValue: document.querySelector('#ai-cloud-key').value, keyType: document.querySelector('#ai-cloud-key').type, keyPlaceholder: document.querySelector('#ai-cloud-key').placeholder, badge: document.querySelector('#ai-key-badge').innerText, bodyHasKey: document.body.innerText.includes(${JSON.stringify(FAKE_AI_KEY)}), htmlHasKey: document.documentElement.innerHTML.includes(${JSON.stringify(FAKE_AI_KEY)}) })`);
    evidence.aiCloudSave = { apiKeySet: savedCloud.cloud.apiKeySet, model: savedCloud.cloud.model, baseUrl: savedCloud.cloud.baseUrl, keyInputEmpty: aiKeyUi.keyValue === '', keyInputType: aiKeyUi.keyType, keyPlaceholderSaved: aiKeyUi.keyPlaceholder.includes('已保存'), uiKeyLeak: aiKeyUi.bodyHasKey || aiKeyUi.htmlHasKey, badge: aiKeyUi.badge };
    check(aiKeyUi.keyValue === '' && aiKeyUi.keyType === 'password' && aiKeyUi.badge.includes('已保存') && aiKeyUi.keyPlaceholder.includes('已保存') && !aiKeyUi.bodyHasKey && !aiKeyUi.htmlHasKey, '保存云端 API Key 后：输入框清空且为 password、仅显示「已保存」，页面文本/DOM 均不回显明文', aiKeyUi.badge);
    const aiCfgPublic = await evaluate(`window.cv.invoke('config:get')`);
    const aiStateJson = JSON.stringify(savedCloud);
    check(!!(aiCfgPublic.ai && aiCfgPublic.ai.cloud && aiCfgPublic.ai.cloud.apiKeySet === true) && !('apiKey' in aiCfgPublic.ai.cloud) && !('apiKey' in aiCfgPublic.ai) && !aiStateJson.includes(FAKE_AI_KEY) && !aiStateJson.includes('"apiKey"'), 'config:get / ai:getState 仅暴露 apiKeySet=true，返回值不含任何 Key 字段或明文');
    const cfgDiskAi = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
    check(!!(cfgDiskAi.ai && cfgDiskAi.ai.cloud && cfgDiskAi.ai.cloud.apiKey === FAKE_AI_KEY && cfgDiskAi.ai.cloud.baseUrl === AI_BASE && cfgDiskAi.ai.cloud.model === 'mock-qwen'), '云端 Key 仅写入本机数据目录 config.json（Base URL 与模型名同时保存）');

    // ---- enable cloud mode against the local mock OpenAI-compatible server
    await click('#ai-mode-cloud');
    const cloudOn = await waitFor(`(async () => { const s = await window.cv.invoke('ai:getState'); const badge = document.querySelector('#ai-nav-badge').innerText.trim(); const chip = document.querySelector('#ai-cur-mode-chip').innerText; const ready = document.querySelector('#ai-ready-chip').innerText; return (s.enabled === true && s.mode === 'cloud' && s.ready === true && badge === '开' && chip.includes('云端 API') && ready.includes('已就绪')) ? { enabled: s.enabled, mode: s.mode, ready: s.ready, badge, chip, readyText: ready } : null; })()`, '切换到云端 API 模式并就绪', 10000);
    evidence.aiCloudOn = cloudOn;
    check(cloudOn.enabled && cloudOn.mode === 'cloud' && cloudOn.ready && cloudOn.badge === '开', '启用云端 API 模式：导航徽标「开」、状态「已就绪」', `${cloudOn.chip} / ${cloudOn.readyText}`);
    const reqBeforeTest = aiRequests.length;
    await click('#ai-cloud-box [data-ai-action="test"]');
    const testRes = await waitFor(`(() => { const el = document.querySelector('#ai-test-result'); const t = el ? el.innerText.replace(/\\s+/g, ' ') : ''; return (t.includes('连通成功') && t.includes('可用')) ? t : null; })()`, '云端 API 测试连通成功', 15000);
    evidence.aiTest = testRes;
    const testReq = aiRequests.slice(reqBeforeTest).find((r) => r.url === '/v1/chat/completions');
    check(!!testReq && testReq.model === 'mock-qwen' && testReq.hasAuth === true, '测试连通：向 OpenAI 兼容 /v1/chat/completions 发起 Bearer 鉴权请求（模型 mock-qwen）并收到回复「可用」', `url=${testReq && testReq.url} model=${testReq && testReq.model} hasAuth=${testReq && testReq.hasAuth}`);

    // ---- capability 3: poster-wall natural language search
    await click('[data-ai-action="goto-library"]');
    await waitFor(`!document.querySelector('#view-library').classList.contains('hidden')`, '从 AI 面板返回海报墙');
    await sleep(200);
    await evaluate(`(() => { const s = document.querySelector('#search-input'); s.value = '找几部轻松治愈的高分电影'; s.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    const reqBeforeSem = aiRequests.length;
    await click('#btn-ai-search');
    const semBanner = await waitFor(`(() => { const b = document.querySelector('#ai-search-banner'); const t = b && !b.classList.contains('hidden') ? b.innerText.replace(/\\s+/g, ' ') : ''; const cards = Array.from(document.querySelectorAll('#poster-grid .movie-card .card-title')).map((x) => x.innerText); return (t.includes('AI 语义找片') && t.includes('推荐 1 部') && t.includes('画面温暖') && cards.length === 1 && cards[0] === '盗梦空间') ? { text: t, cards } : null; })()`, 'AI 语义找片返回 1 部并过滤海报墙', 15000);
    evidence.aiSemantic = semBanner;
    const semReq = aiRequests.slice(reqBeforeSem).some((r) => r.url === '/v1/chat/completions' && r.model === 'mock-qwen');
    check(semBanner.cards.length === 1 && semReq, '海报墙「✦ AI 语义搜片」：自然语言 → AI 返回匹配影片与理由 → 海报墙仅显示推荐影片', semBanner.text);
    await screenshot('ui-smoke-11-ai-search.png');
    await click('#ai-search-banner [data-ai-clear]');
    await waitFor(`document.querySelector('#ai-search-banner').classList.contains('hidden') && document.querySelectorAll('#poster-grid .movie-card').length === 2`, '退出 AI 找片恢复全部 2 部');

    // ---- capability 4: subtitle quality check in detail page (inside detail-advanced)
    await click(`.movie-card[data-id="${idA}"]`);
    await waitFor(`!!document.querySelector('#detail-scroll') && !!document.querySelector('details.detail-advanced > summary')`, '打开 A 详情页');
    await click('details.detail-advanced > summary');
    await waitFor(`!!document.querySelector('#ai-check-card [data-action="ai-subtitle-check"]') && !document.querySelector('#ai-check-card [data-action="ai-subtitle-check"]').disabled`, '展开高级区后 AI 字幕抽检按钮可用');
    const aiCard0 = await evaluate(`(() => { const el = document.querySelector('#ai-check-card'); return { text: el.innerText.replace(/\\s+/g, ' ').trim(), title: el.getAttribute('title') || '', compact: el.classList.contains('compact'), rows: el.children.length }; })()`);
    check(aiCard0.text.includes('AI 字幕抽检') && aiCard0.title.includes('前 25 条对白') && aiCard0.compact && aiCard0.rows === 1 && !aiCard0.text.includes('前 25 条对白'), '详情页高级区出现紧凑单行的「🤖 AI 字幕抽检」入口（读取前 25 条对白判断机翻/错语言/错片，长说明收入悬停提示）', aiCard0.text.slice(0, 90));
    await click('#ai-check-card [data-action="ai-subtitle-check"]');
    const chkUi = await waitFor(`(() => { const el = document.querySelector('#ai-check-card'); if (!el) return null; const t = el.innerText.replace(/\\s+/g, ' ').trim(); const tip = el.getAttribute('title') || ''; return (t.includes('🟢 质量良好') && tip.includes('翻译自然') && tip.includes('抽检对白 15 条')) ? { text: t, tip } : null; })()`, 'AI 字幕抽检结果展示', 15000);
    evidence.aiSubtitleCheck = chkUi;
    check(chkUi.text.includes('AI 字幕抽检') && chkUi.text.includes('重新抽检') && !chkUi.text.includes('抽检对白') && chkUi.tip.includes('翻译自然') && chkUi.tip.includes('抽检对白 15 条'), 'AI 字幕抽检返回 🟢 质量良好（翻译自然）：紧凑行只显示结论与「重新抽检」按钮，摘要与抽检对白条数收入悬停提示', `${chkUi.text} | ${chkUi.tip.slice(0, 110)}`);
    await screenshot('ui-smoke-12-ai-subtitle-check.png');
    const detailAiBtns = await evaluate(`({ guess: !!document.querySelector('[data-action="ai-guess"]'), translate: !!document.querySelector('[data-action="ai-translate"]') })`);
    check(detailAiBtns.guess === true, '详情页显示「🤖 AI 猜片名重搜」入口（已有中文资料时不显示翻译按钮）', JSON.stringify(detailAiBtns));
    await click('[data-action="close-detail"]');
    await waitFor(`!document.querySelector('#detail-scroll')`, '关闭详情页');

    // ---- local mode panel (no real download during smoke) then switch off
    await click('#nav-ai');
    await waitFor(`!document.querySelector('#view-ai').classList.contains('hidden') && !!document.querySelector('#ai-mode-local')`, '再次切到 AI 面板');
    await click('#ai-mode-local');
    const localOn = await waitFor(`(async () => { const s = await window.cv.invoke('ai:getState'); const localText = document.querySelector('#ai-local-card') ? document.querySelector('#ai-local-card').innerText.replace(/\\s+/g, ' ') : ''; return (s.enabled === true && s.mode === 'local' && s.ready === false && localText.includes('Qwen2.5-1.5B-Instruct Q4_K_M') && localText.includes('Qwen2.5-3B-Instruct Q4_K_M')) ? { enabled: s.enabled, mode: s.mode, ready: s.ready, presets: s.local.presets.map((p) => ({ id: p.id, name: p.name, sizeText: p.sizeText, installed: p.installed, url: p.url })), engine: s.local.engine, runtimeInstalled: s.local.runtime.installed, modelReady: s.local.modelReady, localText, dlBtns: document.querySelectorAll('#ai-local-card [data-ai-action="download-model"]').length, runtimeBtn: !!document.querySelector('#ai-local-card [data-ai-action="install-runtime"]'), mirrorInput: !!document.querySelector('#ai-mirror-input'), ollamaBox: !!document.querySelector('#ai-ollama-box'), navBadge: document.querySelector('#ai-nav-badge').innerText.trim() } : null; })()`, '切换到本地小模型模式（未下载模型）', 10000);
    evidence.aiLocalUi = { enabled: localOn.enabled, mode: localOn.mode, ready: localOn.ready, engine: localOn.engine, runtimeInstalled: localOn.runtimeInstalled, modelReady: localOn.modelReady, presets: localOn.presets.map((p) => ({ id: p.id, name: p.name, sizeText: p.sizeText, installed: p.installed, modelscope: /^https:\/\/www\.modelscope\.cn\//.test(p.url) })), dlBtns: localOn.dlBtns, runtimeBtn: localOn.runtimeBtn, mirrorInput: localOn.mirrorInput, ollamaBox: localOn.ollamaBox, navBadge: localOn.navBadge };
    const lp = localOn.presets;
    check(localOn.enabled && localOn.mode === 'local' && localOn.ready === false && localOn.navBadge === '待配置', '启用本地小模型模式：尚未下载模型/运行时 → ready=false，导航徽标「待配置」', `ready=${localOn.ready} engine=${localOn.engine} badge=${localOn.navBadge}`);
    check(lp.length === 2 && lp[0].id === 'qwen2.5-1.5b' && lp[0].name === 'Qwen2.5-1.5B-Instruct Q4_K_M' && lp[0].sizeText.includes('1.04 GiB') && /^https:\/\/www\.modelscope\.cn\/api\/v1\/models\/Qwen\/Qwen2\.5-1\.5B-Instruct-GGUF\/repo\?Revision=master&FilePath=qwen2\.5-1\.5b-instruct-q4_k_m\.gguf$/.test(lp[0].url) && lp[1].id === 'qwen2.5-3b' && lp[1].name === 'Qwen2.5-3B-Instruct Q4_K_M' && lp[1].sizeText.includes('1.96 GiB') && /Qwen2\.5-3B-Instruct-GGUF\/repo\?Revision=master&FilePath=qwen2\.5-3b-instruct-q4_k_m\.gguf$/.test(lp[1].url) && lp.every((p) => p.installed === false), '模型商店预设：Qwen2.5-1.5B（约 1.04 GiB）与 Qwen2.5-3B（约 1.96 GiB），ModelScope 免代理直连 GGUF 地址', JSON.stringify(lp.map((p) => ({ id: p.id, size: p.sizeText }))));
    check(localOn.localText.includes('ModelScope') && localOn.localText.includes('断点续传') && localOn.localText.includes('.part') && localOn.localText.includes('llama.cpp') && localOn.localText.includes('零原生 npm 模块') && localOn.localText.includes('闲置 3 分钟自动休眠') && localOn.localText.includes('Ollama') && localOn.dlBtns === 2 && localOn.runtimeBtn && localOn.mirrorInput && localOn.ollamaBox, '本地卡片展示 ModelScope 直连 / .part 断点续传 / llama.cpp 运行时（含镜像前缀）与 Ollama 复用区；2 个下载按钮就绪（冒烟不触发真实大文件下载）', `dlBtns=${localOn.dlBtns} runtimeBtn=${localOn.runtimeBtn} ollamaBox=${localOn.ollamaBox}`);
    await screenshot('ui-smoke-13-ai-local.png');
    await click('#ai-mode-off');
    const offAgain = await waitFor(`(async () => { const s = await window.cv.invoke('ai:getState'); const badge = document.querySelector('#ai-nav-badge').innerText.trim(); const ready = document.querySelector('#ai-ready-chip').innerText; const offActive = document.querySelector('#ai-mode-off').classList.contains('active'); return (s.enabled === false && badge === '关' && ready.includes('未开启') && offActive) ? { enabled: s.enabled, badge, readyText: ready, offActive, apiKeySet: s.cloud.apiKeySet } : null; })()`, '切回关闭（经典模式）', 10000);
    evidence.aiOffAgain = offAgain;
    check(offAgain.enabled === false && offAgain.offActive === true && offAgain.badge === '关' && offAgain.apiKeySet === true, '切回「暂不开启（经典模式）」：徽标恢复「关」、经典模式卡片高亮，已保存的云端 Key 配置保留', `${offAgain.readyText} · apiKeySet=${offAgain.apiKeySet}`);

    // ---- settings page: AI entry, folder scan mode selector, clear button
    await click('#nav-settings');
    await waitFor(`!document.querySelector('#view-settings').classList.contains('hidden') && !!document.querySelector('[data-settings-action="clear-library"]')`, '切到设置页检查 AI / 目录扫描模式 / 清空入口');
    const setCheck = await evaluate(`({ aiEntry: !!document.querySelector('[data-settings-action="open-ai"]') && document.querySelector('#settings-root').innerText.includes('AI 智能助手'), folderSelect: (() => { const s = document.querySelector('select[data-settings-action="folder-scan-mode"]'); return s ? { value: s.value, opts: Array.from(s.options).map((o) => o.value) } : null; })(), clearBtnText: document.querySelector('[data-settings-action="clear-library"]').innerText.trim(), keyLeak: document.body.innerText.includes(${JSON.stringify(FAKE_AI_KEY)}) || document.documentElement.innerHTML.includes(${JSON.stringify(FAKE_AI_KEY)}) })`);
    check(setCheck.aiEntry && setCheck.folderSelect && setCheck.folderSelect.value === 'smart' && setCheck.folderSelect.opts.join(',') === 'smart,full' && setCheck.clearBtnText.includes('一键清空片库') && !setCheck.keyLeak, '设置页：AI 面板入口、每个目录的「智能优先/全盘扫描」下拉（默认 smart）、清空片库按钮；仍无任何 Key 明文', `scanMode=${setCheck.folderSelect && setCheck.folderSelect.value} opts=${setCheck.folderSelect && setCheck.folderSelect.opts.join('/')}`);
    await click('#nav-library');
    await waitFor(`!document.querySelector('#view-library').classList.contains('hidden')`, '返回海报墙');
    await sleep(150);

    // ============================================================ 11. clear library (never touches disk)
    console.log('\n── 11. 一键清空片库：二次确认、暂停中的队列不再回写、磁盘原始视频/字幕字节 100% 原封不动');
    const coversDir = path.join(dataDir, 'covers');
    const jobFiles = ['scan-job.json', 'scrape-job.json', 'align-job.json', 'pipeline-job.json'].map((f) => path.join(dataDir, f));
    const diskBeforeClear = snapshotDir(mediaDir);
    const diskBeforeKeys = Object.keys(diskBeforeClear).sort();
    check(diskBeforeKeys.includes(path.join('电影', A_NAME)) && diskBeforeKeys.includes(path.join('电影', B_NAME)) && diskBeforeKeys.includes(path.join('电影', path.basename(A_SUB))) && diskBeforeKeys.includes(path.join('电影', path.basename(B_SUB))) && diskBeforeKeys.includes(path.join('电影', `${path.basename(B_SUB)}.orig.bak`)) && diskBeforeKeys.includes(path.join('DCIM', 'IMG_0001.MOV')), '清空前磁盘快照：2 部原视频 + 2 份本地字幕 + .orig.bak 备份 + DCIM 相机文件', diskBeforeKeys.join(', '));
    // paused queues right before clearing
    const pauseRace = await evaluate(`(async () => { const a = await window.cv.invoke('scrape:start', { force: true, autoAlign: false }); const b = await window.cv.invoke('scrape:pause'); return { start: a && a.status, paused: b && b.status }; })()`);
    const alignRace = await evaluate(`(async () => { const a = await window.cv.invoke('align:startAll', {}); const b = await window.cv.invoke('align:pauseAll'); return { start: a && a.status, paused: b && b.status }; })()`);
    await sleep(350);
    const pausedJobs = await evaluate(`window.cv.invoke('jobs:getStatus')`);
    const coversBeforeClear = fs.readdirSync(coversDir).filter((f) => /^[a-f0-9]+\.jpg$/.test(f)).length;
    const alignStillPaused = pausedJobs.align.status === 'paused';
    evidence.pausedBeforeClear = { scrape: pausedJobs.scrape.status, scrapeTotal: pausedJobs.scrape.total || 0, scrapePause: pauseRace, align: pausedJobs.align.status, alignTotal: pausedJobs.align.total || 0, alignPause: alignRace, scrapeJobFile: fs.existsSync(jobFiles[1]), alignJobFile: fs.existsSync(jobFiles[2]), covers: coversBeforeClear };
    check(pausedJobs.scrape.status === 'paused' && fs.existsSync(jobFiles[1]) && coversBeforeClear === 2 && (!alignStillPaused || fs.existsSync(jobFiles[2])), '清空前构造取消中的队列：刮削处于暂停状态（job 文件存在），对轴任务暂停/已结束均记录，2 张缓存海报在 covers/', `scrape=${pausedJobs.scrape.status} align=${pausedJobs.align.status} ${JSON.stringify(pauseRace)} ${JSON.stringify(alignRace)}`);
    await click('#btn-top-clear');
    await waitFor(`!!document.querySelector('[data-modal="clear"]')`, '点击顶栏最右侧垃圾桶图标弹出清空片库二次确认弹窗');
    const clearModal = await evaluate(`({ text: document.querySelector('[data-modal="clear"]').innerText.replace(/\\s+/g, ' '), hasSafe: document.querySelector('[data-modal="clear"] .confirm-safe').innerText, checked: document.querySelector('#clear-folders-check').checked, hasCheckbox: !!document.querySelector('#clear-folders-check'), confirmText: document.querySelector('[data-modal="clear"] [data-action="clear-confirm"]').innerText.trim(), stats: document.querySelector('[data-modal="clear"] .confirm-stats').innerText.replace(/\\s+/g, ' ') })`);
    evidence.clearModal = { hasSafe: clearModal.hasSafe, checkboxChecked: clearModal.checked, confirmText: clearModal.confirmText, stats: clearModal.stats.slice(0, 120) };
    check(clearModal.hasSafe.includes('仅清空软件内的影片索引与缓存海报，绝不会删除你硬盘里的任何电影或字幕文件') && clearModal.hasCheckbox && clearModal.checked === false && clearModal.text.includes('同时移除已添加的扫描目录') && (alignStillPaused ? clearModal.text.includes('进行中/暂停的任务') : (clearModal.text.includes('已添加的扫描目录、密钥与 AI 配置默认保留') || clearModal.text.includes('进行中/暂停的任务'))), '二次确认弹窗明确「仅清空软件内的影片索引与缓存海报，绝不会删除你硬盘里的任何电影或字幕文件」；「同时移除已添加的扫描目录」默认不勾选', clearModal.hasSafe);
    await sleep(220);
    await screenshot('ui-smoke-14-clear-confirm.png');
    const reqBeforeClear = aiRequests.length;
    await click('[data-modal="clear"] [data-action="clear-confirm"]');
    const clearedState = await waitFor(`(async () => { const list = await window.cv.invoke('library:list'); const jobs = await window.cv.invoke('jobs:getStatus'); const ok = list.length === 0 && document.querySelector('#nav-count').innerText === '0' && document.querySelectorAll('#poster-grid .movie-card').length === 0 && !document.querySelector('[data-modal="clear"]') && jobs.scan.status === 'idle' && jobs.scrape.status === 'idle' && jobs.align.status === 'idle' && jobs.pipeline.status === 'idle'; return ok ? { movies: list.length } : null; })()`, '清空完成：片库计数归零、弹窗关闭、四类队列 idle', 15000);
    check(clearedState.movies === 0 && fs.readdirSync(coversDir).length === 0 && jobFiles.every((f) => !fs.existsSync(f)), '清空后：片库 0 部、covers/ 清空、scan/scrape/align/pipeline 4 个 job 文件全部删除', `covers=${fs.readdirSync(coversDir).length}`);
    const libDiskAfterClear = JSON.parse(fs.readFileSync(path.join(dataDir, 'library.json'), 'utf8'));
    check(libDiskAfterClear && libDiskAfterClear.movies && Object.keys(libDiskAfterClear.movies).length === 0, 'library.json 已原子写为空片库');
    await sleep(900);
    const afterWait = await evaluate(`(async () => { const list = await window.cv.invoke('library:list'); const a = await window.cv.invoke('scrape:resume'); const b = await window.cv.invoke('align:resumeAll'); const lib = await window.cv.invoke('library:list'); const ui = { navCount: document.querySelector('#nav-count').innerText, cards: document.querySelectorAll('#poster-grid .movie-card').length }; return { listLen: list.length, afterResumeLen: lib.length, scrapeResumeStatus: a && a.status, alignResumeStatus: b && b.status, ui }; })()`);
    const coversAfterWait = fs.readdirSync(coversDir).length;
    const jobsAfterWait = jobFiles.filter((f) => fs.existsSync(f)).length;
    evidence.afterClearSettle = { listLen: afterWait.listLen, afterResumeLen: afterWait.afterResumeLen, scrapeResumeStatus: afterWait.scrapeResumeStatus, alignResumeStatus: afterWait.alignResumeStatus, coversAfterWait, jobsAfterWait, ui: afterWait.ui };
    check(afterWait.listLen === 0 && afterWait.afterResumeLen === 0 && afterWait.ui.cards === 0 && afterWait.scrapeResumeStatus === 'idle' && afterWait.alignResumeStatus === 'idle' && coversAfterWait === 0 && jobsAfterWait === 0, '等待 900ms 后：取消中的刮削/对轴队列不再回写（片库仍 0、无 job 文件重现、covers/ 仍空、resume 返回 idle）', JSON.stringify(evidence.afterClearSettle));
    const diskAfterClear = snapshotDir(mediaDir);
    const snapDiff = diffSnapshot(diskBeforeClear, diskAfterClear);
    const diskTotalBytes = Object.values(diskBeforeClear).reduce((n, b) => n + b.length, 0);
    evidence.diskIntegrity = { files: Object.keys(diskBeforeClear).length, totalBytes: diskTotalBytes, equal: snapDiff.equal, changed: snapDiff.changed, added: snapDiff.added, removed: snapDiff.removed };
    check(snapDiff.equal && diskAfterClear[B_SUB.slice(mediaDir.length + 1)] && diskAfterClear[`${B_SUB}.orig.bak`.slice(mediaDir.length + 1)] && diskAfterClear[`${B_SUB}.orig.bak`.slice(mediaDir.length + 1)].equals(shiftedBuf), '磁盘上的原始视频、本地字幕与 .orig.bak 字节数 100% 原封不动（逐文件 Buffer 比对）', `${Object.keys(diskBeforeClear).length} 个文件 / ${diskTotalBytes} 字节完全一致`);
    const cfgAfterClear = await evaluate(`window.cv.invoke('config:get')`);
    const leakAfterClear = await evaluate(`document.body.innerText.includes(${JSON.stringify(FAKE_AI_KEY)}) || document.documentElement.innerHTML.includes(${JSON.stringify(FAKE_AI_KEY)}) || document.body.innerText.includes(${JSON.stringify(FAKE_TMDB_KEY)})`);
    check(cfgAfterClear.folders.length === 1 && cfgAfterClear.folders[0].path === mediaDir && cfgAfterClear.folders[0].scanMode === 'smart' && cfgAfterClear.ai && cfgAfterClear.ai.cloud && cfgAfterClear.ai.cloud.apiKeySet === true && !('apiKey' in cfgAfterClear.ai.cloud) && leakAfterClear === false, '清空默认保留已添加目录（scanMode=smart）与 AI/密钥配置，界面不出现任何 Key 明文', `folders=${cfgAfterClear.folders.length} aiKeySet=${cfgAfterClear.ai.cloud.apiKeySet} aiEnabled=${cfgAfterClear.ai.enabled}`);
    await screenshot('ui-smoke-15-cleared.png');

    // ============================================================ 12. mode switch + one-click pipeline (subtitle-only → standard) with AI OFF + pause/resume
    console.log('\n── 12. 模式切换（极速仅配字幕 vs 标准三段对轴）与关闭 AI 后「⟳ 一键扫描并匹配海报字幕」全流程');
    const aiOffNow = await evaluate(`window.cv.invoke('ai:getState')`);
    check(aiOffNow.enabled === false, '进入一键流程前确认 AI 已关闭（经典模式，不依赖任何 AI 服务）');
    const btnTexts = await evaluate(`({ pipeline: (document.querySelector('#btn-pipeline').getAttribute('aria-label') || '') + '|' + (document.querySelector('#btn-pipeline').dataset.tip || ''), scrape: (document.querySelector('#btn-scrape').getAttribute('aria-label') || '') + '|' + (document.querySelector('#btn-scrape').dataset.tip || ''), align: (document.querySelector('#btn-top-align').getAttribute('aria-label') || '') + '|' + (document.querySelector('#btn-top-align').dataset.tip || ''), scrapeDisabled: document.querySelector('#btn-scrape').disabled, alignDisabled: document.querySelector('#btn-top-align').disabled, pipelineDisabled: document.querySelector('#btn-pipeline').disabled })`);
    check(btnTexts.pipeline.includes('一键整理') && btnTexts.scrape.includes('补全海报') && btnTexts.align.includes('校准字幕') && btnTexts.scrapeDisabled && btnTexts.alignDisabled && !btnTexts.pipelineDisabled, '顶栏线性图标按钮与空库置灰逻辑正确（补全海报/配校字幕空库置灰，一键整理魔法棒始终可点击）', JSON.stringify(btnTexts));

    // 12a. Switch to subtitle-only mode from collapsible filter drawer & verify sync with settings page
    await click('#btn-toggle-filters');
    await waitFor(`!document.querySelector('#filter-drawer').classList.contains('hidden')`, '展开筛选抽屉切换字幕模式');
    await evaluate(`(() => { const s = document.querySelector('#pipeline-mode-select'); s.value = 'subtitle-only'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    const fastModeUi = await waitFor(`(async () => { const c = await window.cv.invoke('config:get'); const topBtn = (document.querySelector('#btn-top-align').getAttribute('aria-label') || '') + ' ' + (document.querySelector('#btn-top-align').dataset.tip || ''); return (c.alignMode === 'subtitle-only' && topBtn.includes('极速配字幕')) ? { alignMode: c.alignMode, topBtn } : null; })()`, '切换极速模式并刷新按钮提示文案', 8000);
    await click('#btn-toggle-filters');
    check(fastModeUi.alignMode === 'subtitle-only', '筛选抽屉切换极速模式：config.alignMode=subtitle-only，字幕图标提示切换为「极速配字幕」', fastModeUi.topBtn);
    await click('#nav-settings');
    await waitFor(`!document.querySelector('#view-settings').classList.contains('hidden') && document.querySelector('#settings-align-mode').value === 'subtitle-only'`, '设置页字幕模式同步为 subtitle-only', 8000);
    check(true, '侧栏与设置页字幕处理模式双向同步（subtitle-only）');
    await click('#nav-library');
    await waitFor(`!document.querySelector('#view-library').classList.contains('hidden')`, '返回海报墙');

    // Run one-click pipeline in subtitle-only mode (from empty library)
    await click('#btn-pipeline');
    await waitFor(`(() => { const dock = document.querySelector('#queue-dock'); if (!dock || dock.classList.contains('hidden')) return false; const st = Array.from(dock.querySelectorAll('.qd-stage')).map((x) => x.innerText); return st.length === 3 && st.join('|').includes('1/3 扫描目录') && st.join('|').includes('2/3 刮削海报') && st.join('|').includes('3/3 配字幕与对轴'); })()`, '队列浮窗显示 3 个阶段：1/3 扫描目录 → 2/3 刮削海报 → 3/3 配字幕与对轴', 15000, 60);
    const fastPipelineJob = await waitFor(`(async () => { const s = (await window.cv.invoke('jobs:getStatus')).pipeline; return (s && s.status === 'done') ? s : (s && s.status === 'error' ? { __error: s.error || 'pipeline error' } : null); })()`, '极速模式一键流程完成', 150000, 400);
    if (fastPipelineJob.__error) check(false, '极速模式一键流程执行出错', fastPipelineJob.__error);
    evidence.fastPipeline = { status: fastPipelineJob.status, alignMode: fastPipelineJob.alignMode, scanned: fastPipelineJob.scanned, scraped: fastPipelineJob.scraped, subtitlePending: fastPipelineJob.subtitlePending, align: fastPipelineJob.align && { mode: fastPipelineJob.align.mode, total: fastPipelineJob.align.total, matched: fastPipelineJob.align.matched, aligned: fastPipelineJob.align.aligned, calibrated: fastPipelineJob.align.calibrated, mismatch: fastPipelineJob.align.mismatch, failed: fastPipelineJob.align.failed, message: fastPipelineJob.align.message }, message: fastPipelineJob.message };
    check(fastPipelineJob.status === 'done' && fastPipelineJob.alignMode === 'subtitle-only' && (fastPipelineJob.stages || []).every((s) => s.status === 'done'), '极速模式一键流程 3 阶段全部完成', fastPipelineJob.message);
    check(fastPipelineJob.scanned === 2 && fastPipelineJob.scraped === 2 && fastPipelineJob.scan && fastPipelineJob.scan.scanLevel === 1 && fastPipelineJob.scan.mode === 'smart' && String(fastPipelineJob.scan.movieDirNotice || '').includes('检测到「电影」目录，本次仅扫描该目录（共 2 部）') && fastPipelineJob.scrape && fastPipelineJob.scrape.succeeded === 2 && fastPipelineJob.scrape.failed === 0, '第 1 阶段多级智能扫描再次命中「电影」目录（2 部，DCIM 未入库）；第 2 阶段真实豆瓣刮削 2/2 成功', `scanned=${fastPipelineJob.scanned} scraped=${fastPipelineJob.scraped} level=${fastPipelineJob.scan && fastPipelineJob.scan.scanLevel}`);
    check(fastPipelineJob.align && fastPipelineJob.align.mode === 'subtitle-only' && fastPipelineJob.align.matched === 2 && fastPipelineJob.align.aligned === 0 && fastPipelineJob.align.failed === 0 && fastPipelineJob.align.mismatch === 0, '极速模式第 3 阶段仅做时长比对（不对轴）：2 部均标记为 🔵 已配字幕 (matched=2)', JSON.stringify(evidence.fastPipeline.align));
    const fastPipeUi = await waitFor(`(async () => { const list = await window.cv.invoke('library:list'); const tabs = Array.from(document.querySelectorAll('#status-tabs .tab')).map((x) => x.innerText.replace(/\\s+/g, ' ').trim()); const ok = list.length === 2 && list.every((m) => m.meta && m.meta.posterFile && m.sub.status === 'matched' && m.sub.matchMode === 'subtitle-only' && m.sub.sampling && m.sub.sampling.mode === 'subtitle-only') && tabs.some((t) => t === '🔵 已配字幕 2'); return ok ? { tabs, subs: list.map((m) => ({ status: m.sub.status, matchMode: m.sub.matchMode, sampling: m.sub.sampling && m.sub.sampling.mode })) } : null; })()`, '极速模式完成后海报墙显示 🔵 已配字幕 2', 20000);
    check(fastPipeUi.subs.length === 2, '海报墙与数据状态均为 🔵 已配字幕（matchMode=subtitle-only）', fastPipeUi.tabs.join(' | '));
    await click('#status-tabs [data-status="matched"]');
    await sleep(120);
    const matchedCards = await evaluate(`document.querySelectorAll('#poster-grid .movie-card').length`);
    check(matchedCards === 2, '筛选「🔵 已配字幕」显示 2 部影片', matchedCards);
    await click('#status-tabs [data-status="all"]');
    await sleep(100);

    // 12b. Switch back to standard mode from settings page & run pipeline to upgrade matched -> aligned
    await click('#nav-settings');
    await waitFor(`!document.querySelector('#view-settings').classList.contains('hidden') && !!document.querySelector('#settings-align-mode')`, '切到设置页切回标准模式');
    await evaluate(`(() => { const s = document.querySelector('#settings-align-mode'); s.value = 'standard'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    const stdModeUi = await waitFor(`(async () => { const c = await window.cv.invoke('config:get'); const modeSel = document.querySelector('#pipeline-mode-select').value; const topBtn = (document.querySelector('#btn-top-align').getAttribute('aria-label') || '') + ' ' + (document.querySelector('#btn-top-align').dataset.tip || ''); return (c.alignMode === 'standard' && modeSel === 'standard' && topBtn.includes('校准字幕')) ? { alignMode: c.alignMode, modeSel, topBtn } : null; })()`, '设置页切回标准模式并反向同步顶栏', 8000);
    check(stdModeUi.alignMode === 'standard' && stdModeUi.modeSel === 'standard', '设置页切回标准模式：下拉与顶栏图标提示同步恢复为 standard / 校准字幕', stdModeUi.topBtn);
    await click('#nav-library');
    await waitFor(`!document.querySelector('#view-library').classList.contains('hidden')`, '返回海报墙');

    await click('#btn-pipeline');
    const pipelineJob = await waitFor(`(async () => { const s = (await window.cv.invoke('jobs:getStatus')).pipeline; return (s && s.status === 'done' && s.alignMode === 'standard') ? s : (s && s.status === 'error' ? { __error: s.error || 'pipeline error' } : null); })()`, '标准模式一键流程完成', 150000, 400);
    await screenshot('ui-smoke-16-pipeline-done.png');
    if (pipelineJob.__error) check(false, '一键流程执行出错', pipelineJob.__error);
    evidence.pipeline = { status: pipelineJob.status, alignMode: pipelineJob.alignMode, stages: (pipelineJob.stages || []).map((s) => ({ label: s.label, status: s.status })), scanned: pipelineJob.scanned, scraped: pipelineJob.scraped, subtitlePending: pipelineJob.subtitlePending, scanLevel: pipelineJob.scan && pipelineJob.scan.scanLevel, scanMode: pipelineJob.scan && pipelineJob.scan.mode, scanNotice: pipelineJob.scan && pipelineJob.scan.movieDirNotice, skipCamera: pipelineJob.scan && { skippedMediaDirs: pipelineJob.scan.skippedMediaDirs, skippedCameraFiles: pipelineJob.scan.skippedCameraFiles }, scrape: pipelineJob.scrape && { total: pipelineJob.scrape.total, succeeded: pipelineJob.scrape.succeeded, failed: pipelineJob.scrape.failed }, align: pipelineJob.align && { mode: pipelineJob.align.mode, total: pipelineJob.align.total, aligned: pipelineJob.align.aligned, calibrated: pipelineJob.align.calibrated, matched: pipelineJob.align.matched, mismatch: pipelineJob.align.mismatch, none: pipelineJob.align.none, failed: pipelineJob.align.failed, message: pipelineJob.align.message }, message: pipelineJob.message };
    check(pipelineJob.status === 'done' && (pipelineJob.stages || []).every((s) => s.status === 'done'), '标准模式一键流程 3 阶段全部完成：扫描目录 → 刮削海报 → 配字幕与对轴', evidence.pipeline.message);
    check(pipelineJob.subtitlePending === 2 && pipelineJob.align && pipelineJob.align.mode === 'standard' && pipelineJob.align.failed === 0 && pipelineJob.align.mismatch === 0 && pipelineJob.align.none === 0 && (pipelineJob.align.aligned + pipelineJob.align.calibrated === 2) && String(pipelineJob.align.message || pipelineJob.message || '').length > 0, '切回标准模式自动把 2 部 🔵 已配字幕纳入对轴并全部升级为 🟢/🟡', JSON.stringify(evidence.pipeline.align));
    const pipeUi = await waitFor(`(async () => { const list = await window.cv.invoke('library:list'); const cards = Array.from(document.querySelectorAll('#poster-grid .movie-card')); const imgs = Array.from(document.querySelectorAll('#poster-grid .movie-card .poster img')).map((i) => i.complete && i.naturalWidth > 0); const dock = document.querySelector('#queue-dock'); const dockText = dock ? dock.innerText.replace(/\\s+/g, ' ') : ''; const badge = document.querySelector('#fab-task-badge'); const badgeText = badge ? badge.innerText.replace(/\\s+/g, ' ') : ''; const notice = document.querySelector('#scan-notice'); const noticeText = notice ? notice.innerText.replace(/\\s+/g, ' ') : ''; const tabs = Array.from(document.querySelectorAll('#status-tabs .tab')).map((x) => x.innerText.replace(/\\s+/g, ' ').trim()); const dockOrBadgeDone = (!dock.classList.contains('hidden') && dockText.includes('已完成') && dockText.includes('3/3 配字幕与对轴 · 已完成')) || (!badge.classList.contains('hidden') && badgeText.includes('已完成')); const ok = list.length === 2 && cards.length === 2 && imgs.length === 2 && imgs.every(Boolean) && list.every((m) => m.meta && m.meta.posterFile && ['aligned', 'calibrated'].includes(m.sub.status) && m.sub.matchMode === 'audio-align') && dockOrBadgeDone && !notice.classList.contains('hidden') && noticeText.includes('检测到「电影」目录，本次仅扫描该目录（共 2 部）') && document.querySelector('#nav-count').innerText === '2' && !tabs.some((t) => t.includes('已配字幕')); return ok ? { dockText: dockText.slice(0, 240), badgeText, noticeText: noticeText.slice(0, 100), tabs, subs: list.map((m) => ({ status: m.sub.status, poster: !!m.meta.posterFile })) } : null; })()`, '一键流程完成后海报墙/浮窗/提示条刷新', 20000);
    evidence.pipelineUi = pipeUi;
    check(pipeUi.subs.every((s) => s.poster && ['aligned', 'calibrated'].includes(s.status)), '海报墙：2 部影片均有缓存海报且字幕状态全部升级为 🟢/🟡（零计数 🔵 标签自动隐藏），任务浮窗/角标显示「已完成」', `tabs=${pipeUi.tabs.join(' | ')}`);

    // pause & resume via dock button (force restart for determinism)
    const pr = await evaluate(`(async () => { const a = await window.cv.invoke('pipeline:start', { force: true }); const b = await window.cv.invoke('pipeline:pause'); return { start: a && a.status, paused: b && b.status }; })()`);
    await waitFor(`(async () => { const s = (await window.cv.invoke('jobs:getStatus')).pipeline; return s && s.status === 'paused'; })()`, '一键流程暂停中', 8000);
    const pausedPipeUi = await waitFor(`(() => { const dock = document.querySelector('#queue-dock'); const t = dock && !dock.classList.contains('hidden') ? dock.innerText.replace(/\\s+/g, ' ') : ''; const btn = document.querySelector('[data-q-action="resume"][data-job="pipeline"]'); return (t.includes('已暂停') && btn) ? { dockText: t.slice(0, 260) } : null; })()`, '队列浮窗显示「已暂停」与「继续」按钮', 8000);
    evidence.pipelinePause = { ...pr, pipelineJobFile: fs.existsSync(jobFiles[3]), dockText: pausedPipeUi.dockText };
    check(pr.paused === 'paused' && fs.existsSync(jobFiles[3]) && pausedPipeUi.dockText.includes('已暂停'), '一键流程支持暂停：pipeline-job.json 保留断点、浮窗显示「已暂停 / 继续」', `start=${pr.start} paused=${pr.paused}`);
    await click('[data-q-action="resume"][data-job="pipeline"]');
    const resumed = await waitFor(`(async () => { const s = (await window.cv.invoke('jobs:getStatus')).pipeline; return (s && s.status === 'done') ? s : (s && s.status === 'error' ? { __error: s.error } : null); })()`, '一键流程继续后完成', 150000, 400);
    evidence.pipelineResume = { status: resumed.status, stages: (resumed.stages || []).map((s) => ({ label: s.label, status: s.status })), scanned: resumed.scanned, scraped: resumed.scraped, subtitlePending: resumed.subtitlePending, align: resumed.align && { total: resumed.align.total, aligned: resumed.align.aligned, calibrated: resumed.align.calibrated, failed: resumed.align.failed, none: resumed.align.none, mismatch: resumed.align.mismatch, message: resumed.align.message }, message: resumed.message };
    check(!resumed.__error && resumed.status === 'done' && (resumed.stages || []).every((s) => s.status === 'done'), '点击「继续」后断点续跑直至 3 阶段全部完成', resumed.__error || resumed.message);
    const libAfterResume = await evaluate(`(async () => { const list = await window.cv.invoke('library:list'); const dockText = document.querySelector('#queue-dock').innerText.replace(/\\s+/g, ' '); return { n: list.length, subs: list.map((m) => m.sub.status), posters: list.every((m) => m.meta && m.meta.posterFile), dockText: dockText.slice(0, 200) }; })()`);
    check(libAfterResume.n === 2 && libAfterResume.posters && libAfterResume.subs.every((s) => ['aligned', 'calibrated'].includes(s)) && !fs.existsSync(jobFiles[3]), '续跑完成后片库仍为 2 部（海报齐全、字幕 🟢/🟡），pipeline-job.json 已清理', JSON.stringify(libAfterResume.subs));
    // Verify 3s auto-collapse from queue-dock to FAB task badge, and clean dismiss + bottom-center toast geometry
    await waitFor(`document.querySelector('#queue-dock').classList.contains('hidden') && !document.querySelector('#fab-task-badge').classList.contains('hidden')`, '完成后约 3 秒队列面板自动收起为右下角进度角标', 6500);
    check(true, '任务全部完成后约 3 秒，#queue-dock 自动收起为 #fab-task-badge 进度角标');
    const toastStyle = await evaluate(`(() => { const cs = getComputedStyle(document.querySelector('#toast-root')); return { bottom: cs.bottom, top: cs.top, zIndex: cs.zIndex }; })()`);
    check(toastStyle.bottom === '24px' && Number(toastStyle.zIndex) === 400, 'Toast 固定底部居中（bottom: 24px, z-index: 400），不遮挡顶栏与模态弹窗', JSON.stringify(toastStyle));

    // ---- 12b-bis. align-only job (NOT pipeline): FAB task badge must show localized qdAlign label, never the raw key
    // Expand the collapsed dock and dismiss every finished entry (pipeline + its scan/scrape/align sub-jobs) so the
    // next align-only job is the only active entry and therefore the primary source of the FAB task badge.
    await click('#fab-task-badge');
    await waitFor(`!document.querySelector('#queue-dock').classList.contains('hidden') && !!document.querySelector('#queue-dock [data-q-action="dismiss"]')`, '点击 FAB 角标展开队列浮窗并定位已完成项的关闭按钮', 6000);
    for (let guard = 0; guard < 8; guard += 1) {
      const dismissed = await evaluate(`(() => { const b = document.querySelector('#queue-dock [data-q-action="dismiss"]'); if (!b) return false; b.click(); return true; })()`);
      if (!dismissed) break;
      await sleep(80);
    }
    await waitFor(`document.querySelector('#fab-task-badge').classList.contains('hidden') && document.querySelector('#queue-dock').classList.contains('hidden')`, '关闭队列中全部已完成项后角标与浮窗隐藏', 6000);
    const alignBadge = await evaluate(`(async () => {
      const badge = document.querySelector('#fab-task-badge');
      const norm = () => (badge.innerText || badge.textContent || '').replace(/\\s+/g, ' ').trim();
      const seen = [];
      const snap = () => { const t = norm(); if (t && seen[seen.length - 1] !== t) seen.push(t); };
      const mo = new MutationObserver(snap);
      mo.observe(badge, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class'] });
      const btn = document.querySelector('#btn-top-align');
      if (!btn || btn.disabled) return { error: 'align button missing or disabled' };
      btn.click();
      const t0 = Date.now();
      let job = null;
      while (Date.now() - t0 < 20000) {
        job = (await window.cv.invoke('jobs:getStatus')).align;
        snap();
        if (job && (job.status === 'done' || job.status === 'error')) {
          if (job.status === 'error' || /已完成/.test(norm())) break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      snap();
      await new Promise((r) => setTimeout(r, 80));
      snap();
      mo.disconnect();
      return { seen, finalText: norm(), job: job ? { status: job.status, type: job.type, mode: job.mode, total: job.total, aligned: job.aligned, calibrated: job.calibrated, none: job.none, failed: job.failed } : null, badgeHidden: badge.classList.contains('hidden') };
    })()`);
    evidence.alignOnlyBadge = alignBadge;
    const alignRunningSeen = (alignBadge.seen || []).filter((t) => /^字幕校准 · \d+%$/.test(t));
    check(!alignBadge.error && alignBadge.job && alignBadge.job.type === 'align' && alignBadge.job.status === 'done' && alignRunningSeen.length >= 1 && alignBadge.finalText.includes('已完成') && !(alignBadge.seen || []).some((t) => /qdAlign/.test(t)), '独立对齐任务（align-only，非 pipeline）运行期间 FAB 角标显示本地化标签「字幕校准 · N%」，结束后显示「✓ 已完成」，不泄漏原始键名 qdAlign', JSON.stringify(alignBadge));
    // Dismiss the align-only entry so later steps start from an empty queue dock
    await click('[data-q-action="dismiss"][data-job="align"]');
    await waitFor(`document.querySelector('#fab-task-badge').classList.contains('hidden') && document.querySelector('#queue-dock').classList.contains('hidden')`, '关闭对齐任务项，队列浮窗与角标恢复隐藏', 6000);

    // ============================================================ 12c. V1.3 features: TV series collection card + episode modal + embedded und Chinese MKV detection & preview switch
    console.log('\n── 12c. V1.3 专项：剧集合集卡片 + 选集弹窗 + 无语言标签内嵌中字 MKV 识别与预览切换');
    const v13Dir = path.join(tmp, 'v13-media');
    fs.mkdirSync(v13Dir, { recursive: true });
    fs.copyFileSync(SYNTH, path.join(v13Dir, 'Breaking.Bad.S01E01.1080p.mp4'));
    fs.copyFileSync(SYNTH, path.join(v13Dir, 'Breaking.Bad.S01E02.1080p.mp4'));
    const undSrtPath = path.join(tmp, 'und-zh.srt');
    fs.writeFileSync(undSrtPath, '1\n00:00:01,000 --> 00:00:04,000\n欢迎来到这个精彩的电影世界。\n\n2\n00:00:05,000 --> 00:00:08,000\n这是一条没有语言标签的内嵌中文字幕。\n', 'utf8');
    const undMkvPath = path.join(v13Dir, '测试内嵌中字.2022.1080p.mkv');
    const muxRes = spawnSync(info.ffmpegPath, [
      '-y', '-i', SYNTH, '-i', undSrtPath,
      '-map', '0:v:0', '-map', '0:a:0', '-map', '1:0',
      '-c:v', 'copy', '-c:a', 'copy', '-c:s', 'srt',
      '-metadata:s:s:0', 'language=und',
      undMkvPath,
    ], { stdio: 'pipe', timeout: 20000 });
    check(muxRes.status === 0 && fs.existsSync(undMkvPath), '使用包内 ffmpeg 封装无语言标签（language=und）内嵌中字 MKV 样本');
    const cfgV13 = await evaluate(`window.cv.invoke('folder:add', ${JSON.stringify(v13Dir)}, { scanMode: 'full' })`);
    const v13Folder = cfgV13.folders.find((f) => f.path === v13Dir);
    check(Boolean(v13Folder), '添加 V1.3 专项测试目录');
    await evaluate(`window.cv.invoke('scan:start', { folderId: ${JSON.stringify(v13Folder.id)}, force: true })`);
    await waitFor(`(async () => { const s = (await window.cv.invoke('jobs:getStatus')).scan; return s.status === 'done' ? s : null; })()`, 'V1.3 测试目录扫描完成', 40000);
    await waitFor(`document.querySelectorAll('#poster-grid .movie-card[data-series-key]').length === 1`, '海报墙将 2 集剧集折叠为 1 张合集卡片', 10000);
    const v13Wall = await evaluate(`(async () => {
      const list = await window.cv.invoke('library:list');
      const cards = Array.from(document.querySelectorAll('#poster-grid .movie-card')).map(c => ({ id: c.dataset.id || '', seriesKey: c.dataset.seriesKey || '', text: c.innerText.replace(/\\s+/g, ' ').trim() }));
      const undMov = list.find(m => m.filename === '测试内嵌中字.2022.1080p.mkv');
      return { totalMovies: list.length, cards, undMov: undMov ? { id: undMov.id, sub: undMov.sub, streams: undMov.subtitleStreams } : null };
    })()`);
    evidence.v13Wall = v13Wall;
    const seriesCard = v13Wall.cards.find((c) => c.seriesKey);
    check(v13Wall.totalMovies === 5 && v13Wall.cards.length === 4 && Boolean(seriesCard) && seriesCard.text.includes('共 2 集'), '剧集合集折叠生效：片库 5 个条目在海报墙折叠为 4 张卡片（2 部电影 + 1 张「共 2 集」剧集合集 + 1 部内嵌中字 MKV）', JSON.stringify({ total: v13Wall.totalMovies, cards: v13Wall.cards.length, seriesCard: seriesCard && seriesCard.text.slice(0, 60) }));
    check(Boolean(v13Wall.undMov && v13Wall.undMov.streams && v13Wall.undMov.streams[0] && v13Wall.undMov.streams[0].langCode === 'zh-CN' && v13Wall.undMov.sub && v13Wall.undMov.sub.status === 'matched' && v13Wall.undMov.sub.source === 'embedded'), '无语言标签（language=und）内嵌中字 MKV 经文本抽样识别为 zh-CN，自动标记 matched（内嵌匹配）而非误报不匹配', JSON.stringify(v13Wall.undMov));

    // ---- C. 3D shelf: series collection board (data-series-key) + prefers-reduced-motion static flat fallback
    await click('#btn-view-toggle');
    const shelfV13 = await waitFor(`(() => {
      const stage = document.querySelector('#shelf-stage');
      if (!stage || stage.classList.contains('hidden') || !document.body.classList.contains('shelf-mode')) return null;
      const boards = Array.from(stage.querySelectorAll('.shelf-board'));
      if (boards.length !== 4) return null;
      const series = boards.filter(b => b.dataset.seriesKey);
      return { boards: boards.length, seriesBoards: series.length, seriesKey: series[0] ? series[0].dataset.seriesKey : '', seriesAria: series[0] ? series[0].getAttribute('aria-label') : '', seriesTitle: series[0] ? series[0].querySelector('.shelf-title').innerText.trim() : '', seriesDot: series[0] ? series[0].querySelector('.shelf-status').className : '', withImg: boards.filter(b => b.querySelector('.shelf-cover img')).length };
    })()`, '3D 流光墙：5 个条目折叠为 4 块展板（含 1 块剧集合集）', 10000);
    evidence.shelfV13 = shelfV13;
    check(shelfV13.boards === 4 && shelfV13.seriesBoards === 1 && shelfV13.seriesKey && shelfV13.seriesTitle.length > 0 && shelfV13.withImg >= 1, '3D 流光墙复用海报折叠逻辑：5 个条目渲染为 4 块展板，其中 1 块为剧集合集展板（data-series-key）', JSON.stringify(shelfV13));
    await click('#shelf-stage .shelf-board[data-series-key]');
    await waitFor(`!!document.querySelector('[data-modal="series"]') && document.querySelectorAll('[data-modal="series"] .episode-row').length === 2`, '点击 3D 流光墙上的剧集合集展板打开选集列表弹窗', 10000);
    const shelfSeriesModal = await evaluate(`({ rows: document.querySelectorAll('[data-modal="series"] .episode-row').length, rowTexts: Array.from(document.querySelectorAll('[data-modal="series"] .episode-row')).map(r => r.innerText.replace(/\\s+/g, ' ').trim().slice(0, 60)), text: document.querySelector('[data-modal="series"]').innerText.replace(/\\s+/g, ' ').trim().slice(0, 600) })`);
    check(shelfSeriesModal.rows === 2 && shelfSeriesModal.text.includes('S01E01') && shelfSeriesModal.text.includes('S01E02'), '点击 3D 剧集合集展板 → openSeriesModal 打开选集弹窗（S01E01 / S01E02）', shelfSeriesModal.rowTexts.join(' | '));
    await click('[data-action="close-series"]');
    await waitFor(`!document.querySelector('[data-modal="series"]')`, '关闭剧集选集弹窗');
    // prefers-reduced-motion → static flat list (no perspective / no inline 3D transform)
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    const reducedShelf = await waitFor(`(() => {
      const stage = document.querySelector('#shelf-stage');
      if (!stage || !stage.classList.contains('shelf-reduced')) return null;
      const boards = Array.from(stage.querySelectorAll('.shelf-board'));
      if (boards.length !== 4) return null;
      const track = stage.querySelector('.shelf-track');
      return { boards: boards.length, trackPerspective: getComputedStyle(track).perspective, trackDisplay: getComputedStyle(track).display, boardPos: boards.map(b => getComputedStyle(b).position), transforms: boards.map(b => b.style.transform || ''), opacity: boards.map(b => getComputedStyle(b).opacity) };
    })()`, 'prefers-reduced-motion: reduce → 3D 流光墙切换为静态平铺列表', 6000);
    evidence.shelfReducedMotion = reducedShelf;
    check(reducedShelf.boards === 4 && reducedShelf.boardPos.every((p) => p === 'relative') && reducedShelf.transforms.every((t) => t === '') && reducedShelf.trackPerspective === 'none' && reducedShelf.opacity.every((o) => o === '1'), '系统开启「减弱动态效果」时自动回退为静态平铺列表：全部展板按普通文档流纵向排列，不写入 3D transform，静态不透明', JSON.stringify(reducedShelf));
    await sleep(260);
    await screenshot('ui-smoke-17a-shelf-reduced-motion.png');
    await cdp.send('Emulation.setEmulatedMedia', { features: [] });
    const motionBack = await waitFor(`(() => { const stage = document.querySelector('#shelf-stage'); if (!stage || stage.classList.contains('shelf-reduced')) return null; const boards = Array.from(stage.querySelectorAll('.shelf-board')); return (boards.length === 4 && boards.every(b => /rotateX\\(-\\d/.test(b.style.transform || '')) && getComputedStyle(stage.querySelector('.shelf-track')).perspective === '1400px') ? { boards: boards.length, t0: boards[0].style.transform } : null; })()`, '恢复动态效果 → 回到 3D 透视排列', 8000);
    check(motionBack.boards === 4, '关闭「减弱动态效果」后自动恢复 3D 流光墙透视排列（perspective 1400px）', String(motionBack.t0).slice(0, 80));
    // 切回网格继续既有 12c 断言
    await click('#btn-view-toggle');
    await waitFor(`document.querySelectorAll('#poster-grid .movie-card').length === 4 && !document.body.classList.contains('shelf-mode')`, '切回网格视图（4 张卡片）继续 12c 断言', 8000);
    await waitFor(`(async () => { const c = await window.cv.invoke('config:get'); return c.libraryViewMode === 'grid'; })()`, '视图模式 grid 持久化', 8000);

    // Open Series Episode List Modal
    await click('.movie-card[data-series-key]');
    await waitFor(`!!document.querySelector('[data-modal="series"]') && document.querySelectorAll('[data-modal="series"] .episode-row').length === 2`, '点击剧集合集卡片打开选集列表弹窗（2 集）', 10000);
    await sleep(300); // 等入场 popIn 动画结束再测量与截图
    const seriesModalInfo = await evaluate(`({ text: document.querySelector('[data-modal="series"]').innerText.replace(/\\s+/g, ' ').trim(), rows: document.querySelectorAll('[data-modal="series"] .episode-row').length, hasPlay: !!document.querySelector('[data-action="series-ep-play"]'), hasPreview: !!document.querySelector('[data-action="series-ep-preview"]'), hasDetail: !!document.querySelector('[data-action="series-ep-detail"]'), headWidthGap: Math.round(document.querySelector('#series-scroll').clientWidth - document.querySelector('[data-modal="series"] .series-head').getBoundingClientRect().width) })`);
    check(seriesModalInfo.rows === 2 && seriesModalInfo.text.includes('S01E01') && seriesModalInfo.text.includes('S01E02') && seriesModalInfo.hasPlay && seriesModalInfo.hasPreview && seriesModalInfo.hasDetail && Math.abs(seriesModalInfo.headWidthGap) <= 2, '剧集选集弹窗正确展示 S01E01 / S01E02 及单集入口，且 .series-head 分割线 100% 铺满宽度', `widthGap=${seriesModalInfo.headWidthGap}px ${seriesModalInfo.text.slice(0, 80)}`);
    await screenshot('ui-smoke-17-series-modal.png');
    await click('[data-action="close-series"]');
    await waitFor(`!document.querySelector('[data-modal="series"]')`, '关闭剧集选集弹窗');

    // Open embedded-Chinese MKV detail & built-in preview (embedded VTT extraction + off toggle)
    await click(`.movie-card[data-id="${v13Wall.undMov.id}"]`);
    await waitFor(`!!document.querySelector('#detail-scroll')`, '打开内嵌中字 MKV 详情页');
    const detailAdvCollapsed = await evaluate(`({ hasAdv: !!document.querySelector('.detail-advanced'), isOpen: Boolean(document.querySelector('.detail-advanced') && document.querySelector('.detail-advanced').open) })`);
    check(detailAdvCollapsed.hasAdv && !detailAdvCollapsed.isOpen, '详情页高级诊断区（<details class="detail-advanced">）默认折叠收起');
    await click('[data-action="open-preview"]');
    await waitFor(`document.querySelector('#preview-video') && document.querySelector('#preview-emb-select')`, '内嵌中字 MKV 打开内置预览并自动切换至内嵌字幕轨模式', 15000);
    const embPreview = await waitFor(`(() => { const v = document.querySelector('#preview-video'); const embBtn = document.querySelector('[data-action="preview-sub-mode"][data-mode="embedded"]'); const tracks = Array.from(v.textTracks || []); return (embBtn && embBtn.classList.contains('active') && tracks.some(t => t.mode === 'showing')) ? { tracks: tracks.map(t => ({ label: t.label, mode: t.mode })), embOpts: Array.from(document.querySelector('#preview-emb-select').options).map(o => o.text) } : null; })()`, '内嵌字幕轨通过 subtitle:embeddedVtt 提取并挂载到预览播放器', 15000);
    check(Boolean(embPreview), '内置预览成功提取并显示内嵌中文字幕轨', JSON.stringify(embPreview));
    await sleep(250);
    await screenshot('ui-smoke-18-embedded-preview.png');
    await click('[data-action="preview-sub-mode"][data-mode="off"]');
    await sleep(200);
    const embOff = await evaluate(`Array.from(document.querySelector('#preview-video').textTracks || []).every(t => t.mode === 'disabled')`);
    check(embOff === true, '内嵌字幕预览切换「关闭字幕」后所有字幕轨彻底关闭');
    await click('[data-action="close-preview"]');
    await waitFor(`!document.querySelector('#preview-video')`, '关闭内嵌字幕预览');
    await click('[data-action="close-detail"]');
    await waitFor(`!document.querySelector('#detail-scroll')`, '关闭内嵌中字 MKV 详情');

    // Clean up v13 test folder so library returns to the 2 original movies
    await evaluate(`window.cv.invoke('folder:remove', ${JSON.stringify(v13Folder.id)})`);
    await waitFor(`document.querySelectorAll('#poster-grid .movie-card').length === 2`, '移除 V1.3 专项测试目录后片库恢复 2 部影片', 10000);
    const dismissBtn2 = await evaluate(`!!document.querySelector('[data-q-action="dismiss"][data-job="scan"]')`);
    if (dismissBtn2) await click('[data-q-action="dismiss"][data-job="scan"]');
    await waitFor(`document.querySelector('#queue-dock').classList.contains('hidden')`, '收起扫描浮窗', 10000);

    // ============================================================ 13. console errors / protocol hygiene
    console.log('\n── 13. 渲染进程错误与页面状态');
    const pageState = await evaluate(`({ cards: document.querySelectorAll('#poster-grid .movie-card').length, navCount: document.querySelector('#nav-count').innerText, dockHidden: document.querySelector('#queue-dock').classList.contains('hidden'), toastCount: document.querySelectorAll('#toast-root .toast').length, aiBadge: document.querySelector('#ai-nav-badge').innerText.trim() })`);
    evidence.finalPageState = pageState;
    check(pageState.cards === 2 && pageState.navCount === '2' && pageState.dockHidden === true && pageState.aiBadge === '关', '回到海报墙：2 张卡片、浮窗已隐藏、AI 仍为关闭状态', JSON.stringify(pageState));
    const realErrors = consoleErrors.filter((e) => !/status of 416/.test(e.text));
    evidence.consoleErrors = realErrors;
    evidence.ignoredConsoleEntries = consoleErrors.filter((e) => /status of 416/.test(e.text));
    check(realErrors.length === 0, '整个冒烟流程无渲染进程 JS 异常 / console.error / CSP 违规', realErrors.map((e) => `${e.type}: ${e.text}`).join(' | ') || '0 errors');
  } catch (err) {
    check(false, '冒烟流程异常中断', err && err.message ? err.message : String(err));
    console.error(err && err.stack ? err.stack : err);
    // 失败现场诊断：截图 + DOM/状态快照 + 渲染进程错误，便于定位
    try {
      const diag = await evaluate(`(() => {
        const stage = document.querySelector('#shelf-stage');
        const grid = document.querySelector('#poster-grid');
        const view = document.querySelector('#view-library');
        const cs = stage ? getComputedStyle(stage) : null;
        const vcs = view ? getComputedStyle(view) : null;
        return {
          bodyCls: document.body.className,
          viewCls: view ? view.className : null, viewDisplay: vcs && vcs.display, viewH: view ? view.clientHeight : 0,
          stageCls: stage ? stage.className : null, stageDisplay: cs && cs.display, stageRect: stage ? stage.getBoundingClientRect().toJSON() : null,
          trackHtml: stage && stage.firstElementChild ? stage.firstElementChild.outerHTML.slice(0, 400) : null,
          boards: stage ? stage.querySelectorAll('.shelf-board').length : 0,
          boardTitles: stage ? Array.from(stage.querySelectorAll('.shelf-title')).map((x) => x.textContent) : [],
          gridCards: grid ? grid.querySelectorAll('.movie-card').length : 0,
          gridDisplay: grid ? getComputedStyle(grid).display : null,
          emptyCls: (document.querySelector('#empty-state') || {}).className || '',
          emptyText: ((document.querySelector('#empty-state') || {}).innerText || '').slice(0, 120),
          toggle: (() => { const t = document.querySelector('#btn-view-toggle'); return t ? { pressed: t.getAttribute('aria-pressed'), cls: t.className } : null; })(),
          toast: ((document.querySelector('#toast-root') || {}).innerText || '').slice(0, 200),
        };
      })()`, 8000);
      evidence.failureDiagnostics = diag;
      console.error('DIAG ' + JSON.stringify(diag));
    } catch (e2) { console.error('DIAG eval failed: ' + e2.message); }
    try { await screenshot('ui-smoke-failure.png'); } catch (_) { /* ignore */ }
    console.error('CONSOLE_ERRORS ' + JSON.stringify(consoleErrors.slice(-10)));
  } finally {
    try { fs.writeFileSync(path.join(OUT, 'ui-smoke-app.log'), appLog); } catch (_) { /* ignore */ }
    if (cdp) {
      try { await cdp.send('Runtime.evaluate', { expression: 'window.close()' }, 2000); } catch (_) { /* ignore */ }
      cdp.close();
    }
    await sleep(400);
    if (!exited) { try { child.kill('SIGTERM'); } catch (_) { /* ignore */ } await sleep(1200); }
    if (!exited) { try { child.kill('SIGKILL'); } catch (_) { /* ignore */ } await sleep(300); }
    try { await new Promise((resolve) => aiServer.close(resolve)); } catch (_) { /* ignore */ }
    try { await new Promise((resolve) => updateServer.close(resolve)); } catch (_) { /* ignore */ }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }

  const passed = rows.filter((r) => r.pass).length; const failed = rows.filter((r) => !r.pass).length;
  const summary = { suite: 'ui-smoke', app: APP, ok: failed === 0 && passed > 0, passed, failed, total: rows.length, at: new Date().toISOString(), exitInfo, screenshots, evidence, rows };
  fs.writeFileSync(path.join(OUT, 'ui-smoke.json'), JSON.stringify(summary, null, 2));
  console.log(`\n== ui-smoke: ${passed}/${rows.length} passed, ${failed} failed ==`);
  if (failed > 0) process.exitCode = 1;
})().catch((err) => { console.error(err); process.exitCode = 1; });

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
  const mockUpdatePayload = Buffer.concat([Buffer.from('PK\x03\x04CINEVAULT-SMOKE-UPDATE-1.4.0'), crypto.randomBytes(64 * 1024)]);
  const mockUpdateSha = crypto.createHash('sha256').update(mockUpdatePayload).digest('hex');
  const updateRequests = [];
  const updateServer = http.createServer((req, res) => {
    updateRequests.push({ url: req.url, ua: req.headers['user-agent'] || '', accept: req.headers.accept || '' });
    if (req.url === '/repos/Mollys819/CineVault/releases/latest') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        tag_name: 'v1.4.0',
        name: 'CineVault v1.4.0',
        body: '## v1.4.0 更新亮点\n- 应用内推送提醒与一键直连更新\n- SHA-256 完整性校验与签名保护',
        html_url: 'https://github.com/Mollys819/CineVault/releases/tag/v1.4.0',
        published_at: '2026-12-30T00:00:00Z',
        assets: [
          {
            name: 'CineVault-1.4.0-mac-arm64.zip',
            size: mockUpdatePayload.length,
            browser_download_url: `http://127.0.0.1:${updatePort}/download/CineVault-1.4.0-mac-arm64.zip`,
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
      res.end(`${mockUpdateSha}  CineVault-1.4.0-mac-arm64.zip\n`);
      return;
    }
    if (req.url === '/download/CineVault-1.4.0-mac-arm64.zip') {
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
    await waitFor(`Boolean(window.cv && document.querySelector('#poster-grid') && document.querySelector('#version-label') && /1\\.3\\.0/.test(document.querySelector('#version-label').textContent))`, '页面初始化完成', 20000);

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
    check(info.name === '影库管家 CineVault' && String(info.version) === '1.3.0', '应用名与版本', `${info.name} ${info.version}`);
    check(info.arch === 'arm64' && info.electron === '45.8.2', 'Electron 45.8.2 / arm64', `electron=${info.electron} chrome=${info.chrome} node=${info.node} arch=${info.arch}`);
    check(typeof info.ffmpegPath === 'string' && info.ffmpegPath === path.join(APP, 'Contents', 'Resources', 'bin', 'mac-arm64', 'ffmpeg'), '打包后从 resources/bin/mac-arm64/ffmpeg 定位 ffmpeg', info.ffmpegPath);
    check(info.ffmpegPath.startsWith(APP), 'ffmpeg 路径位于 .app 包内（非系统/仓库路径）');
    check(fs.existsSync(info.ffmpegPath) && (fs.statSync(info.ffmpegPath).mode & 0o111) !== 0, '包内 ffmpeg 可执行');
    check(String(info.dataDir).startsWith(dataDir), '数据目录受 CINEVAULT_DATA_DIR 隔离', info.dataDir);
    const initUi = await evaluate(`({ cards: document.querySelectorAll('#poster-grid .movie-card').length, emptyHidden: document.querySelector('#empty-state').classList.contains('hidden'), emptyText: document.querySelector('#empty-state').innerText, tabs: Array.from(document.querySelectorAll('#status-tabs .tab')).map(t => t.innerText.replace(/\\s+/g, ' ').trim()), navCount: document.querySelector('#nav-count').innerText, dockHidden: document.querySelector('#queue-dock').classList.contains('hidden'), title: document.title, csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]').content })`);
    check(initUi.cards === 0 && !initUi.emptyHidden && initUi.emptyText.includes('影库还是空的'), '空片库显示中文空态引导', initUi.emptyText.split('\n')[0]);
    const v2Toolbar = await evaluate(`({ pipelineBtn: document.querySelector('#btn-pipeline').innerText.trim(), scrapeBtn: document.querySelector('#btn-scrape').innerText.trim(), alignBtn: document.querySelector('#btn-top-align').innerText.trim(), moreBtn: document.querySelector('#btn-top-more').innerText.trim(), clearInMore: document.querySelector('#btn-top-clear').textContent.trim(), navAi: document.querySelector('#nav-ai').innerText.replace(/\\s+/g, ' ').trim(), hasAiPanel: !!document.querySelector('#ai-panel') })`);
    check(v2Toolbar.pipelineBtn.includes('一键整理片库') && v2Toolbar.scrapeBtn.includes('补全海报资料') && v2Toolbar.alignBtn.includes('一键校准字幕') && v2Toolbar.moreBtn.includes('更多') && v2Toolbar.clearInMore.includes('清空片库'), 'V1.3 去重后工具栏按钮：一键整理片库 / 补全海报资料 / 一键校准字幕 / 更多（含清空片库）', `${v2Toolbar.pipelineBtn} | ${v2Toolbar.scrapeBtn} | ${v2Toolbar.alignBtn} | ${v2Toolbar.moreBtn}`);
    check(v2Toolbar.navAi.includes('AI 智能助手') && v2Toolbar.hasAiPanel, '侧边栏「🤖 AI 智能助手」导航与面板容器存在', `${v2Toolbar.navAi} | panel=${v2Toolbar.hasAiPanel}`);
    const initAlignMode = await evaluate(`({ select: (document.querySelector('#pipeline-mode-select') || {}).value, opts: Array.from(document.querySelectorAll('#pipeline-mode-select option')).map(o => o.value) })`);
    check(initAlignMode.select === 'standard' && initAlignMode.opts.join(',') === 'standard,subtitle-only', '「更多 ▾」菜单内字幕处理模式选择器存在且默认 standard', JSON.stringify(initAlignMode));
    check(initUi.title.includes('影库管家') && initUi.tabs.length === 8, '标题与 8 个筛选标签渲染（含 🔵 已配字幕）', initUi.tabs.join(' | '));
    check(initUi.navCount === '0' && initUi.dockHidden === true, '侧边栏计数 0、队列浮窗默认隐藏');
    check(/script-src 'self'/.test(initUi.csp) && /default-src 'self'/.test(initUi.csp), 'CSP 生效（无内联脚本、默认 self）');
    await screenshot('ui-smoke-01-empty.png');

    // ============================================================ 1b. v1.3.0 What's New startup modal & version footer entry
    console.log('\n── 1b. 启动自动弹出「更新内容说明（What\'s New）」弹窗与侧边栏版本重开入口');
    const wnAuto = await waitFor(`(() => { const m = document.querySelector('#modal-root .whatsnew-modal, #btn-whatsnew-ack'); if (!m) return null; const root = document.querySelector('#modal-root'); const histDetails = root.querySelector('details'); if (histDetails && !histDetails.open) histDetails.open = true; return { text: root.innerText.replace(/\\s+/g, ' '), hasDetails: !!histDetails, hasAck: !!document.querySelector('#btn-whatsnew-ack'), hasChk: !!document.querySelector('#wn-always-show'), hasOnline: !!document.querySelector('#btn-whatsnew-check-online'), versionBtn: (document.querySelector('#version-label') || {}).innerText || '' }; })()`, '首次启动自动弹出 v1.3.0 更新说明弹窗', 10000);
    evidence.whatsNewStartup = { hasAck: wnAuto.hasAck, hasChk: wnAuto.hasChk, hasOnline: wnAuto.hasOnline, hasDetails: wnAuto.hasDetails, versionBtn: wnAuto.versionBtn.trim(), preview: wnAuto.text.slice(0, 160) };
    check(wnAuto.hasAck && wnAuto.hasChk && wnAuto.hasOnline && wnAuto.hasDetails && wnAuto.text.includes('1.3.0') && wnAuto.text.includes('1.2.0') && wnAuto.text.includes('1.1.0') && wnAuto.text.includes('1.0.0'), '首次启动自动弹出 v1.3.0 更新说明（含本次更新卡片、历史版本折叠、每次启动开关、主确认按钮）', wnAuto.versionBtn.trim());
    check(wnAuto.versionBtn.includes('CineVault v1.3.0') && wnAuto.versionBtn.includes('查看更新内容'), '侧边栏底部常驻版本入口显示「CineVault v1.3.0 — 查看更新内容…」', wnAuto.versionBtn.trim());
    await screenshot('ui-smoke-01b-whats-new.png');
    await click('#btn-whatsnew-ack');
    await waitFor(`!document.querySelector('#btn-whatsnew-ack')`, '点击「知道了，开始使用」关闭更新说明弹窗', 8000);
    const wnAfterAck = await evaluate(`window.cv.invoke('whatsNew:state', 'zh-CN')`);
    check(wnAfterAck.lastSeenWhatsNewVersion === '1.3.0' && wnAfterAck.shouldShow === false, '点击确认后持久化 lastSeenWhatsNewVersion=1.3.0，下次不再自动弹出', JSON.stringify({ lastSeen: wnAfterAck.lastSeenWhatsNewVersion, shouldShow: wnAfterAck.shouldShow }));
    await click('#version-label');
    await waitFor(`!!document.querySelector('#btn-whatsnew-ack')`, '点击侧边栏底部版本号可随时重新打开更新说明弹窗', 8000);
    await click('#btn-whatsnew-close');
    await waitFor(`!document.querySelector('#btn-whatsnew-ack')`, '关闭重新打开的更新说明弹窗', 8000);
    check(true, '侧边栏版本按钮重开与关闭更新说明弹窗正常');

    // ============================================================ 2. settings / in-app updater / add folder
    console.log('\n── 2. 应用内自动检查更新推送、下载校验、设置页添加目录');
    const autoBadge = await waitFor(`(() => { const el = document.querySelector('#nav-update-badge'); return (el && !el.classList.contains('hidden') && /1\\.4\\.0/.test(el.textContent)) ? el.textContent.trim() : null; })()`, '启动自动静默检查推送新版红点/角标', 12000);
    const updaterInitState = await evaluate(`window.cv.invoke('updater:getState')`);
    evidence.updaterAutoCheck = { badge: autoBadge, status: updaterInitState.status, latestVersion: updaterInitState.latestVersion, expectedSha256: updaterInitState.expectedSha256, requests: updateRequests.slice() };
    check(autoBadge.includes('1.4.0') && updaterInitState.status === 'available' && updaterInitState.latestVersion === '1.4.0', '启动后自动静默检查更新并推送侧边栏新版角标', `badge=${autoBadge} status=${updaterInitState.status}`);
    check(updateRequests.some((r) => r.url === '/repos/Mollys819/CineVault/releases/latest' && r.ua === 'CineVault-Updater'), '向 CINEVAULT_UPDATE_URL 发起合规请求（User-Agent: CineVault-Updater）', JSON.stringify(updateRequests[0]));

    await click('#nav-update-badge');
    await waitFor(`!document.querySelector('#view-settings').classList.contains('hidden') && !!document.querySelector('#settings-update-card')`, '点击新版角标跳转到设置页软件更新卡片');
    const updateCard0 = await evaluate(`({ cardText: document.querySelector('#settings-update-card').innerText.replace(/\\s+/g, ' '), notes: (document.querySelector('#updater-release-notes') || {}).innerText || '', autoChk: Boolean((document.querySelector('#updater-auto-check') || {}).checked), hasMirror: !!document.querySelector('#updater-mirror-input'), hasDownload: !!document.querySelector('#btn-updater-download') })`);
    check(updateCard0.cardText.includes('v1.3.0') && updateCard0.cardText.includes('v1.4.0') && updateCard0.notes.includes('应用内推送提醒与一键直连更新') && updateCard0.autoChk === true && updateCard0.hasMirror && updateCard0.hasDownload, '设置页「软件更新」卡片展示当前版本 v1.3.0、新版 v1.4.0、更新日志、自动检查开关、镜像输入与下载按钮', updateCard0.notes.slice(0, 80));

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

    // ============================================================ 3. scan via button
    console.log('\n── 3. 点击「扫描影片库」：ffmpeg 探测、本地字幕发现、UI 刷新');
    await click('#btn-scan');
    await waitFor(`(async () => { const s = (await window.cv.invoke('jobs:getStatus')).scan; return s.status === 'done' ? s : null; })()`, '扫描任务完成', 40000);
    await waitFor(`document.querySelectorAll('#poster-grid .movie-card').length === 2`, '海报墙出现 2 张卡片', 10000);
    const scanState = await evaluate(`(async () => { const movs = await window.cv.invoke('library:list'); const s = (await window.cv.invoke('jobs:getStatus')).scan; return { movies: movs, scan: s, cards: Array.from(document.querySelectorAll('#poster-grid .movie-card')).map(c => ({ id: c.dataset.id, title: c.querySelector('.card-title').innerText, status: c.querySelector('.poster-status').innerText, img: (c.querySelector('.poster img') || {}).src || '' })), navCount: document.querySelector('#nav-count').innerText, stats: document.querySelector('#side-stats').innerText.replace(/\\s+/g, ' ').trim(), hasStatRow: !!document.querySelector('#stat-row'), dupBtns: ['#btn-scan-side', '#btn-scrape-side', '#btn-align-all', '#btn-clear-library', '#btn-top-pipeline'].filter(sel => !!document.querySelector(sel)), hasMoreBtn: !!document.querySelector('#btn-top-more'), hasFilterBtn: !!document.querySelector('#btn-toggle-filters'), filterDrawerHidden: document.querySelector('#filter-drawer').classList.contains('hidden'), tabs: Array.from(document.querySelectorAll('#status-tabs .tab')).map(t => t.innerText.replace(/\\s+/g, ' ').trim()) } })()`);
    evidence.afterScan = { scan: scanState.scan, cards: scanState.cards, movies: scanState.movies.map((m) => ({ id: m.id, filename: m.filename, cleanTitle: m.parsed.cleanTitle, year: m.parsed.year, durationSec: m.durationSec, subStatus: m.sub.status, subSource: m.sub.source, activePath: m.sub.activePath })) };
    check(scanState.scan.status === 'done' && scanState.scan.total === 2 && scanState.scan.processed === 2 && scanState.scan.added === 2, '扫描完成 2/2（added=2）', `total=${scanState.scan.total} added=${scanState.scan.added} skipped=${scanState.scan.skipped}`);
    check(scanState.movies.length === 2 && scanState.movies.every((m) => m.durationSec > 67.8 && m.durationSec < 68.2 && m.width === 320 && m.height === 180), '包内 ffmpeg 探测时长≈68s、320×180', scanState.movies.map((m) => `${m.durationSec}s/${m.width}x${m.height}/${m.videoCodec}`).join(', '));
    check(scanState.movies.every((m) => m.sub.status === 'unchecked' && m.sub.source === 'local'), '发现本地外挂字幕（⏳ 待检查）');
    check(scanState.cards.length === 2 && scanState.navCount === '2', '海报墙渲染 2 张卡片、侧边栏计数 2', scanState.cards.map((c) => c.title).join(' / '));
    check(scanState.cards.every((c) => c.status.includes('待检查')), '卡片状态角标 ⏳ 待检查', scanState.cards.map((c) => c.status).join(' / '));
    check(scanState.stats.includes('2') && scanState.tabs.length === 8 && /^全部 2$/.test(scanState.tabs[0]), '侧栏概览与筛选标签更新（「全部」计数=2）', scanState.stats.slice(0, 60) + ' | tabs: ' + scanState.tabs[0]);
    check(!scanState.hasStatRow && scanState.dupBtns.length === 0 && scanState.hasMoreBtn && scanState.hasFilterBtn && scanState.filterDrawerHidden, 'V1.3 界面去重生效：移除冗余 KPI 条与 5 组重复按钮，启用「更多 ▾」与折叠筛选抽屉', `dupBtns=${scanState.dupBtns.length} drawerHidden=${scanState.filterDrawerHidden}`);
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

    // ============================================================ 5. detail A: align + preview + video Range + rematch
    console.log('\n── 5. 详情页 A：重新检查对齐🟢 → 内置预览/WebVTT/Range → 重新匹配弹窗');
    await click(`.movie-card[data-id="${idA}"]`);
    await waitFor(`(() => { const s = document.querySelector('#detail-scroll'); const i = document.querySelector('[data-modal="detail"] .detail-poster img'); return !!(s && s.innerText.includes('盗梦空间') && i && i.complete && i.naturalWidth > 0); })()`, '打开 A 详情页并加载详情海报', 10000);
    const detailA = await evaluate(`({ label: document.querySelector('[data-modal="detail"] .modal').getAttribute('aria-label'), text: document.querySelector('#detail-scroll').innerText, subText: document.querySelector('#sub-panel').innerText, hasAlign: !!document.querySelector('#sub-panel [data-action="subtitle-align"]'), hasPreview: !!document.querySelector('[data-action="open-preview"]'), hasRematch: !!document.querySelector('[data-action="rematch-open"]'), hasExternal: !!document.querySelector('[data-action="play-external"]'), hasPoster: (() => { const i = document.querySelector('[data-modal="detail"] .detail-poster img'); return !!i && i.complete && i.naturalWidth > 0; })() })`);
    check(detailA.text.includes('Inception') && detailA.text.includes('2010') && detailA.hasPoster, '详情页显示标题/原始片名/年份/海报', `hasPoster=${detailA.hasPoster}`);
    check(detailA.hasAlign && detailA.hasPreview && detailA.hasRematch && detailA.hasExternal, '详情页操作按钮齐全（重新检查对齐/内置预览/重新匹配/外部播放器）');
    check(detailA.subText.includes('已对齐') && detailA.subText.includes('🟢'), '字幕面板显示自动对轴结果 🟢 已对齐（刮削后已自动续跑对轴）', detailA.subText.split('\n').find((l) => l.includes('已对齐')) || '');
    await sleep(300); // 等入场动画结束再截图
    await screenshot('ui-smoke-03-detail.png');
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
    const detailB0 = await evaluate(`({ subText: document.querySelector('#sub-panel').innerText, aiCheckBtn: !!document.querySelector('#ai-check-card [data-action="ai-subtitle-check"]') })`);
    check(detailB0.subText.includes('已校准') && detailB0.subText.includes('🟡'), 'B 详情面板显示已自动校准 🟡（来自「补全海报资料」后的自动对轴）', detailB0.subText.split('\n').find((l) => l.includes('已校准')) || '');
    await click('#sub-panel [data-action="subtitle-align"]');
    const subB = await waitFor(`(async () => { const m = await window.cv.invoke('library:get', ${JSON.stringify(idB)}); const t = document.querySelector('#sub-panel') ? document.querySelector('#sub-panel').innerText : ''; return (m.sub.status === 'aligned' && t.includes('已对齐') && t.includes('🟢')) ? { status: m.sub.status, offsetSec: m.sub.offsetSec, score: m.sub.score, driftDetected: m.sub.driftDetected, summary: m.sub.summary, activePath: m.sub.activePath, encoding: m.sub.encoding } : null; })()`, 'B 已校准字幕重查判为 🟢 已对齐', 20000);
    evidence.subB = subB;
    check(subB.status === 'aligned' && Math.abs(subB.offsetSec) <= 0.35 && subB.driftDetected === false, '已校准字幕再次对轴：🟢 已对齐（|offset|≤0.35s）', `offset=${subB.offsetSec}s score=${subB.score} summary=${subB.summary}`);
    check(fs.existsSync(`${B_SUB}.orig.bak`) && fs.readFileSync(`${B_SUB}.orig.bak`).equals(shiftedBuf), '.orig.bak 保留最初下载的滞后字幕原始字节', path.basename(`${B_SUB}.orig.bak`));
    await screenshot('ui-smoke-07-calibrated.png');
    await click('#sub-panel [data-action="manual-shift"][data-delta="0.5"]');
    const m1 = await waitFor(`(async () => { const m = await window.cv.invoke('library:get', ${JSON.stringify(idB)}); const t = document.querySelector('#sub-panel') ? document.querySelector('#sub-panel').innerText : ''; return (m.sub.manualOffsetSec === 0.5 && t.includes('手动微调')) ? { manualOffsetSec: m.sub.manualOffsetSec, status: m.sub.status, text: t.match(/手动微调[^\\n]*/)?.[0] || '' } : null; })()`, '手动 +0.5s 生效', 10000);
    const p1 = parseSubtitle(fs.readFileSync(B_SUB, 'utf8'), 'srt').cues;
    const e1 = maxCueErr(p1, shift(baseCues, 500));
    check(m1.manualOffsetSec === 0.5 && e1 <= 20, '点击 +0.5s：时间戳后移 500ms 且标记为手动微调', `maxErr=${e1}ms ${m1.text}`);
    await click('#sub-panel [data-action="manual-shift"][data-delta="-0.1"]');
    const m2 = await waitFor(`(async () => { const m = await window.cv.invoke('library:get', ${JSON.stringify(idB)}); return m.sub.manualOffsetSec === 0.4 ? { manualOffsetSec: m.sub.manualOffsetSec } : null; })()`, '再点 -0.1s 生效', 10000);
    const e2 = maxCueErr(parseSubtitle(fs.readFileSync(B_SUB, 'utf8'), 'srt').cues, shift(baseCues, 400));
    check(m2.manualOffsetSec === 0.4 && e2 <= 20, '点击 -0.1s：累计 +0.4s，时间戳相对基准 +400ms', `maxErr=${e2}ms`);
    await click('#sub-panel [data-action="subtitle-restore"]');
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
    const tabTextsAfter = await waitFor(`(() => { const t = Array.from(document.querySelectorAll('#status-tabs .tab')).map(x => x.innerText.replace(/\\s+/g, ' ').trim()); return (t[0] === '全部 2' && t[1] === '🟢 已对齐 2' && t[2] === '🟡 已校准 0' && t[4] === '⚪ 缺字幕 0') ? t : null; })()`, '批量对轴后标签计数刷新', 8000);
    evidence.tabCountsAfterBatch = tabTextsAfter;
    check(alignDone.total === 2 && alignDone.processed === 2 && alignDone.aligned === 2 && alignDone.calibrated === 0 && alignDone.mismatch === 0 && alignDone.none === 0 && alignDone.failed === 0, '批量统计：重查 2 部均 🟢 已对齐（不重复改写已校准字幕）🔴0 ⚪0', JSON.stringify({ total: alignDone.total, aligned: alignDone.aligned, calibrated: alignDone.calibrated, mismatch: alignDone.mismatch, none: alignDone.none, failed: alignDone.failed }));
    check(tabTextsAfter.join(' | ') === '全部 2 | 🟢 已对齐 2 | 🟡 已校准 0 | 🔴 需换源 0 | ⚪ 缺字幕 0 | ⏳ 待检查 0 | 🎨 待刮削 0 | 🔵 已配字幕 0', '海报墙筛选标签计数与批量结果一致', tabTextsAfter.join(' | '));
    const afterBatch = await evaluate(`(async () => { const m = await window.cv.invoke('library:get', ${JSON.stringify(idB)}); return { status: m.sub.status, offsetSec: m.sub.offsetSec, origOk: true }; })()`);
    check(afterBatch.status === 'aligned' && Math.abs(afterBatch.offsetSec) <= 0.35 && fs.readFileSync(`${B_SUB}.orig.bak`).equals(shiftedBuf), 'B 校准后的字幕在批量重查后保持 🟢，.orig.bak 仍为最初原稿', `status=${afterBatch.status} offset=${afterBatch.offsetSec}s`);
    await screenshot('ui-smoke-08-library-after-align.png');

    // ============================================================ 9. settings key flows (no echo)
    console.log('\n── 9. 设置页保存/清除密钥：界面不回显明文');
    await click('#nav-settings');
    await waitFor(`!document.querySelector('#view-settings').classList.contains('hidden')`, '切到设置页');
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

    // ---- capability 4: subtitle quality check in detail page
    await click(`.movie-card[data-id="${idA}"]`);
    await waitFor(`!!document.querySelector('#detail-scroll') && !!document.querySelector('#ai-check-card [data-action="ai-subtitle-check"]') && !document.querySelector('#ai-check-card [data-action="ai-subtitle-check"]').disabled`, '打开 A 详情页且 AI 字幕抽检按钮可用');
    const aiCard0 = await evaluate(`document.querySelector('#ai-check-card').innerText.replace(/\\s+/g, ' ')`);
    check(aiCard0.includes('AI 字幕抽检') && aiCard0.includes('前 25 条对白'), '详情页出现「🤖 AI 字幕抽检」入口（读取前 25 条对白判断机翻/错语言/错片）', aiCard0.slice(0, 90));
    await click('#ai-check-card [data-action="ai-subtitle-check"]');
    const chkUi = await waitFor(`(() => { const el = document.querySelector('#ai-check-card'); const t = el ? el.innerText.replace(/\\s+/g, ' ') : ''; return (t.includes('🟢 质量良好') && t.includes('翻译自然') && t.includes('抽检对白 15 条')) ? t : null; })()`, 'AI 字幕抽检结果展示', 15000);
    evidence.aiSubtitleCheck = chkUi;
    check(true, 'AI 字幕抽检返回 🟢 质量良好（翻译自然）并显示抽检对白条数', chkUi.slice(0, 110));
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
    await click('#btn-top-more');
    await waitFor(`!document.querySelector('#top-more-menu').classList.contains('hidden')`, '展开顶栏「更多 ▾」菜单');
    await click('#btn-top-clear');
    await waitFor(`!!document.querySelector('[data-modal="clear"]')`, '弹出清空片库二次确认弹窗');
    const clearModal = await evaluate(`({ text: document.querySelector('[data-modal="clear"]').innerText.replace(/\\s+/g, ' '), hasSafe: document.querySelector('[data-modal="clear"] .confirm-safe').innerText, checked: document.querySelector('#clear-folders-check').checked, hasCheckbox: !!document.querySelector('#clear-folders-check'), confirmText: document.querySelector('[data-modal="clear"] [data-action="clear-confirm"]').innerText.trim(), stats: document.querySelector('[data-modal="clear"] .confirm-stats').innerText.replace(/\\s+/g, ' ') })`);
    evidence.clearModal = { hasSafe: clearModal.hasSafe, checkboxChecked: clearModal.checked, confirmText: clearModal.confirmText, stats: clearModal.stats.slice(0, 120) };
    check(clearModal.hasSafe.includes('仅清空软件内的影片索引与缓存海报，绝不会删除你硬盘里的任何电影或字幕文件') && clearModal.hasCheckbox && clearModal.checked === false && clearModal.text.includes('同时移除已添加的扫描目录') && (alignStillPaused ? clearModal.text.includes('进行中/暂停的任务') : (clearModal.text.includes('已添加的扫描目录、密钥与 AI 配置默认保留') || clearModal.text.includes('进行中/暂停的任务'))), '二次确认弹窗明确「仅清空软件内的影片索引与缓存海报，绝不会删除你硬盘里的任何电影或字幕文件」；「同时移除已添加的扫描目录」默认不勾选', clearModal.hasSafe);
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
    const btnTexts = await evaluate(`({ pipeline: document.querySelector('#btn-pipeline').innerText.trim(), scrape: document.querySelector('#btn-scrape').innerText.trim(), align: document.querySelector('#btn-top-align').innerText.trim() })`);
    check(btnTexts.pipeline.includes('一键整理片库') && btnTexts.scrape.includes('补全海报资料') && btnTexts.align.includes('一键校准字幕'), '侧栏唯一主按钮「⟳ 一键整理片库」及顶栏「补全海报资料」「一键校准字幕」就位', `${btnTexts.pipeline} | ${btnTexts.scrape} | ${btnTexts.align}`);

    // 12a. Switch to subtitle-only mode from topbar More menu & verify sync with settings page
    await click('#btn-top-more');
    await waitFor(`!document.querySelector('#top-more-menu').classList.contains('hidden')`, '展开「更多 ▾」切换模式');
    await evaluate(`(() => { const s = document.querySelector('#pipeline-mode-select'); s.value = 'subtitle-only'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    const fastModeUi = await waitFor(`(async () => { const c = await window.cv.invoke('config:get'); const topBtn = document.querySelector('#btn-top-align').innerText.trim(); return (c.alignMode === 'subtitle-only' && topBtn.includes('极速配字幕')) ? { alignMode: c.alignMode, topBtn } : null; })()`, '切换极速模式并刷新按钮文案', 8000);
    await click('#btn-top-more');
    check(fastModeUi.alignMode === 'subtitle-only', '「更多 ▾」菜单切换极速模式：config.alignMode=subtitle-only，按钮文案切换为「极速配字幕」', fastModeUi.topBtn);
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
    const stdModeUi = await waitFor(`(async () => { const c = await window.cv.invoke('config:get'); const modeSel = document.querySelector('#pipeline-mode-select').value; const topBtn = document.querySelector('#btn-top-align').innerText.trim(); return (c.alignMode === 'standard' && modeSel === 'standard' && topBtn.includes('一键校准字幕')) ? { alignMode: c.alignMode, modeSel, topBtn } : null; })()`, '设置页切回标准模式并反向同步顶栏', 8000);
    check(stdModeUi.alignMode === 'standard' && stdModeUi.modeSel === 'standard', '设置页切回标准模式：下拉与顶栏按钮同步恢复为 standard / 一键校准字幕', stdModeUi.topBtn);
    await click('#nav-library');
    await waitFor(`!document.querySelector('#view-library').classList.contains('hidden')`, '返回海报墙');

    await click('#btn-pipeline');
    const pipelineJob = await waitFor(`(async () => { const s = (await window.cv.invoke('jobs:getStatus')).pipeline; return (s && s.status === 'done' && s.alignMode === 'standard') ? s : (s && s.status === 'error' ? { __error: s.error || 'pipeline error' } : null); })()`, '标准模式一键流程完成', 150000, 400);
    await screenshot('ui-smoke-16-pipeline-done.png');
    if (pipelineJob.__error) check(false, '一键流程执行出错', pipelineJob.__error);
    evidence.pipeline = { status: pipelineJob.status, alignMode: pipelineJob.alignMode, stages: (pipelineJob.stages || []).map((s) => ({ label: s.label, status: s.status })), scanned: pipelineJob.scanned, scraped: pipelineJob.scraped, subtitlePending: pipelineJob.subtitlePending, scanLevel: pipelineJob.scan && pipelineJob.scan.scanLevel, scanMode: pipelineJob.scan && pipelineJob.scan.mode, scanNotice: pipelineJob.scan && pipelineJob.scan.movieDirNotice, skipCamera: pipelineJob.scan && { skippedMediaDirs: pipelineJob.scan.skippedMediaDirs, skippedCameraFiles: pipelineJob.scan.skippedCameraFiles }, scrape: pipelineJob.scrape && { total: pipelineJob.scrape.total, succeeded: pipelineJob.scrape.succeeded, failed: pipelineJob.scrape.failed }, align: pipelineJob.align && { mode: pipelineJob.align.mode, total: pipelineJob.align.total, aligned: pipelineJob.align.aligned, calibrated: pipelineJob.align.calibrated, matched: pipelineJob.align.matched, mismatch: pipelineJob.align.mismatch, none: pipelineJob.align.none, failed: pipelineJob.align.failed, message: pipelineJob.align.message }, message: pipelineJob.message };
    check(pipelineJob.status === 'done' && (pipelineJob.stages || []).every((s) => s.status === 'done'), '标准模式一键流程 3 阶段全部完成：扫描目录 → 刮削海报 → 配字幕与对轴', evidence.pipeline.message);
    check(pipelineJob.subtitlePending === 2 && pipelineJob.align && pipelineJob.align.mode === 'standard' && pipelineJob.align.failed === 0 && pipelineJob.align.mismatch === 0 && pipelineJob.align.none === 0 && (pipelineJob.align.aligned + pipelineJob.align.calibrated === 2) && String(pipelineJob.align.message || pipelineJob.message || '').length > 0, '切回标准模式自动把 2 部 🔵 已配字幕纳入对轴并全部升级为 🟢/🟡', JSON.stringify(evidence.pipeline.align));
    const pipeUi = await waitFor(`(async () => { const list = await window.cv.invoke('library:list'); const cards = Array.from(document.querySelectorAll('#poster-grid .movie-card')); const imgs = Array.from(document.querySelectorAll('#poster-grid .movie-card .poster img')).map((i) => i.complete && i.naturalWidth > 0); const dock = document.querySelector('#queue-dock'); const dockText = dock ? dock.innerText.replace(/\\s+/g, ' ') : ''; const notice = document.querySelector('#scan-notice'); const noticeText = notice ? notice.innerText.replace(/\\s+/g, ' ') : ''; const tabs = Array.from(document.querySelectorAll('#status-tabs .tab')).map((x) => x.innerText.replace(/\\s+/g, ' ').trim()); const ok = list.length === 2 && cards.length === 2 && imgs.length === 2 && imgs.every(Boolean) && list.every((m) => m.meta && m.meta.posterFile && ['aligned', 'calibrated'].includes(m.sub.status) && m.sub.matchMode === 'audio-align') && !dock.classList.contains('hidden') && dockText.includes('已完成') && dockText.includes('3/3 配字幕与对轴 · 已完成') && dockText.includes('扫描 2 部') && !notice.classList.contains('hidden') && noticeText.includes('检测到「电影」目录，本次仅扫描该目录（共 2 部）') && document.querySelector('#nav-count').innerText === '2' && tabs.some((t) => t === '🔵 已配字幕 0'); return ok ? { dockText: dockText.slice(0, 240), noticeText: noticeText.slice(0, 100), tabs, subs: list.map((m) => ({ status: m.sub.status, poster: !!m.meta.posterFile })) } : null; })()`, '一键流程完成后海报墙/浮窗/提示条刷新', 20000);
    evidence.pipelineUi = pipeUi;
    check(pipeUi.subs.every((s) => s.poster && ['aligned', 'calibrated'].includes(s.status)), '海报墙：2 部影片均有缓存海报且字幕状态全部升级为 🟢/🟡（🔵 归零），队列浮窗显示「已完成」', `tabs=${pipeUi.tabs.join(' | ')}`);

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
    await sleep(200);
    const dismissBtn = await evaluate(`!!document.querySelector('[data-q-action="dismiss"][data-job="pipeline"]')`);
    if (dismissBtn) await click('[data-q-action="dismiss"][data-job="pipeline"]');
    await waitFor(`document.querySelector('#queue-dock').classList.contains('hidden')`, '关闭浮窗后队列浮窗隐藏', 12000);
    check(true, '一键流程浮窗可关闭/完成约 9 秒后自动收起');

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

    // Open Series Episode List Modal
    await click('.movie-card[data-series-key]');
    await waitFor(`!!document.querySelector('[data-modal="series"]') && document.querySelectorAll('[data-modal="series"] .episode-row').length === 2`, '点击剧集合集卡片打开选集列表弹窗（2 集）', 10000);
    const seriesModalInfo = await evaluate(`({ text: document.querySelector('[data-modal="series"]').innerText.replace(/\\s+/g, ' ').trim(), rows: document.querySelectorAll('[data-modal="series"] .episode-row').length, hasPlay: !!document.querySelector('[data-action="series-ep-play"]'), hasPreview: !!document.querySelector('[data-action="series-ep-preview"]'), hasDetail: !!document.querySelector('[data-action="series-ep-detail"]') })`);
    check(seriesModalInfo.rows === 2 && seriesModalInfo.text.includes('S01E01') && seriesModalInfo.text.includes('S01E02') && seriesModalInfo.hasPlay && seriesModalInfo.hasPreview && seriesModalInfo.hasDetail, '剧集选集弹窗正确展示 S01E01 / S01E02 及单集播放/预览/详情入口', seriesModalInfo.text.slice(0, 100));
    await sleep(250);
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

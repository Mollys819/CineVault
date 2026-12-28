'use strict';
/**
 * AI assistant suite (offline by default; --live / CINEVAULT_LIVE=1 adds real ModelScope HEAD checks):
 *   - hardware tier recommendation (no disk scan)
 *   - ModelDownloader resumable Range/.part download (local HTTP server)
 *   - llama.cpp release resolution, archive extraction command, runtime install (mocked download/extract)
 *   - Ollama detect + pull (NDJSON mock)
 *   - LlamaServerManager lifecycle: on-demand spawn, reuse, idle-sleep after 3 minutes, stop
 *   - AiService config + API key never echoed; OpenAI-compatible client; 4 capabilities (mocked chat server)
 */
for (const k of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'NODE_USE_ENV_PROXY']) delete process.env[k];

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { suite, OUT_DIR } = require('./helpers');
const {
  MODEL_PRESETS, findPreset, tierFromRam, recommendForTier, detectHardware, ModelDownloader,
  llamaAssetPattern, archiveTypeFor, findLlamaServer, findInstalledRuntime, resolveLlamaRelease,
  extractArchive, installLlamaRuntime, detectOllama, pullOllamaModel, LlamaServerManager,
} = require('../src/core/ai-runtime');
const {
  AiService, AI_PROVIDERS, defaultAiConfig, normalizeAiConfig, publicAiConfig, extractJson, extractDialogueLines,
} = require('../src/core/ai-service');

const t = suite('ai');
const LIVE = process.argv.includes('--live') || process.env.CINEVAULT_LIVE === '1';
const FAKE_KEY = 'sk-fake-ai-smoke-key-do-not-print-0123456789';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makePayload(n) {
  const b = Buffer.allocUnsafe(n);
  for (let i = 0; i < n; i += 1) b[i] = (i * 31 + 7) & 0xff;
  return b;
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-ai-'));
  const evidence = {};
  const requests = { chat: [], model: [], pull: [], tags: [] };
  let lastChat = null;

  // ---------------------------------------------------------------- mock local HTTP server
  const MODEL_SIZE = 4096; const BIG_SIZE = 8192; const SHORT_SIZE = 2000;
  const modelBuf = makePayload(MODEL_SIZE); const bigBuf = makePayload(BIG_SIZE); const shortBuf = makePayload(SHORT_SIZE);
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const sendSlow = (buf, start, res2) => {
      let off = start;
      const step = () => {
        if (res2.destroyed || res2.writableEnded) return;
        if (off >= buf.length) { res2.end(); return; }
        const end = Math.min(buf.length, off + 512);
        res2.write(buf.subarray(off, end));
        off = end;
        setTimeout(step, 18);
      };
      step();
    };
    if (req.method === 'GET' && (u.pathname === '/model.bin' || u.pathname === '/big.bin')) {
      const buf = u.pathname === '/model.bin' ? modelBuf : bigBuf;
      const range = req.headers.range || '';
      const m = /^bytes=(\d+)-$/.exec(range);
      requests.model.push({ path: u.pathname, range });
      if (m) {
        const start = Number(m[1]);
        if (start >= buf.length) { res.writeHead(416, { 'Content-Range': `bytes */${buf.length}` }); res.end(); return; }
        res.writeHead(206, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(buf.length - start), 'Content-Range': `bytes ${start}-${buf.length - 1}/${buf.length}`, 'Accept-Ranges': 'bytes' });
        sendSlow(buf, start, res);
      } else {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(buf.length), 'Accept-Ranges': 'bytes' });
        sendSlow(buf, 0, res);
      }
      return;
    }
    if (req.method === 'GET' && u.pathname === '/short.bin') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(shortBuf.length) });
      res.end(shortBuf);
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/tags') {
      requests.tags.push(req.url);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen2.5:3b', size: 1900000000, modified_at: '2026-12-01T00:00:00Z' }, { name: 'llama3.2:1b', size: 1300000000 }] }));
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/pull') {
      let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => {
        requests.pull.push(body ? JSON.parse(body) : null);
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write(`${JSON.stringify({ status: 'pulling manifest' })}\n`);
        res.write(`${JSON.stringify({ status: 'downloading', total: 1000, completed: 400 })}\n`);
        res.write(`${JSON.stringify({ status: 'downloading', total: 1000, completed: 1000 })}\n`);
        res.write(`${JSON.stringify({ status: 'success' })}\n`);
        res.end();
      });
      return;
    }
    if (req.method === 'POST' && (u.pathname === '/v1/chat/completions' || u.pathname === '/bad/v1/chat/completions')) {
      let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => {
        let parsed = null; try { parsed = JSON.parse(body || '{}'); } catch (_) { parsed = {}; }
        const rec = { path: u.pathname, authOk: req.headers.authorization === `Bearer ${FAKE_KEY}`, model: parsed.model, temperature: parsed.temperature, stream: parsed.stream, system: (parsed.messages && parsed.messages[0] && parsed.messages[0].content) || '', user: (parsed.messages && parsed.messages[parsed.messages.length - 1] && parsed.messages[parsed.messages.length - 1].content) || '' };
        requests.chat.push(rec); lastChat = rec;
        if (u.pathname === '/bad/v1/chat/completions') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: `无效的 API Key：${FAKE_KEY}，请检查` } }));
          return;
        }
        let content = '可用';
        if (/电影文件名解析专家/.test(rec.system)) content = '好的，结果如下：\n```json\n{"title":"花束般的恋爱","originalTitle":"We Made a Beautiful Bouquet","year":"2021"}\n```';
        else if (/专业电影资料翻译/.test(rec.system)) content = JSON.stringify({ titleZh: '花束般的恋爱', introZh: '山音麦与八谷绢因错过末班车而相遇，在共同度过的五年里相爱又渐行渐远。' });
        else if (/找片助手/.test(rec.system)) content = JSON.stringify({ ids: ['mv-b', 'not-exist-id', 'mv-a', 'mv-b'], reason: '两部都是高分治愈系日本电影' });
        else if (/字幕质检员/.test(rec.system)) content = JSON.stringify({ verdict: 'machine', summary: '部分台词语序生硬，疑似机翻。', issues: ['语序生硬', '用词不自然'] });
        else if (/只回复两个字/.test(rec.user)) content = '可用';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'chatcmpl-test', model: parsed.model || 'mock-model', choices: [{ index: 0, message: { role: 'assistant', content } }], usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 } }));
      });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const localFetch = (...a) => globalThis.fetch(...a);

  try {
    // ================================================================ 1. hardware / tier
    t.section('配置分级评估：硬件档位推荐（只读 os 信息，不扫描硬盘）');
    t.eq(tierFromRam(8), 'low', '8GB → 低配档 low');
    t.eq(tierFromRam(15.9), 'low', '<16GB → low');
    t.eq(tierFromRam(16), 'mid', '16GB → 中配档 mid');
    t.eq(tierFromRam(24), 'mid', '24GB → mid');
    t.eq(tierFromRam(32), 'high', '32GB → 高配档 high');
    const r8 = recommendForTier('low'); const r16 = recommendForTier('mid'); const r32 = recommendForTier('high');
    t.eq(r8.mode, 'cloud', '8GB 档推荐模式 = cloud（云端 API）');
    t.ok(/云端 API/.test(r8.title) && /卡顿|发热/.test(r8.reason), '8GB 明确提示本地跑模型会卡顿发热、主推云端 API', r8.title);
    t.eq(r16.mode, 'local', '16GB 档推荐模式 = local');
    t.eq(r16.modelId, 'qwen2.5-1.5b', '16GB 推荐本地 1.5B 小模型');
    t.eq(r32.mode, 'local', '32GB 档推荐模式 = local');
    t.eq(r32.modelId, 'qwen2.5-3b', '32GB 推荐本地 3B 模型');
    const hw8 = detectHardware({ totalmem: 8 * 1024 ** 3, cpus: [{ model: 'Intel Core i5-8250U' }, { model: 'Intel Core i5-8250U' }], arch: 'x64', platform: 'win32' });
    t.eq(hw8.tier, 'low', 'detectHardware 8GB → low');
    t.eq(hw8.cores, 2, 'detectHardware 读取 CPU 核心数');
    t.eq(hw8.cpuModel, 'Intel Core i5-8250U', 'detectHardware 读取 CPU 型号');
    t.eq(hw8.recommendation.mode, 'cloud', 'detectHardware 8GB 推荐云端');
    const hw16 = detectHardware({ totalmem: 16 * 1024 ** 3, cpus: [{ model: 'Apple M2' }], arch: 'arm64', platform: 'darwin' });
    t.eq(hw16.tier, 'mid', 'detectHardware 16GB → mid');
    t.eq(hw16.recommendation.modelId, 'qwen2.5-1.5b', 'detectHardware 16GB 推荐 1.5B');
    const hw32 = detectHardware({ totalmem: 32 * 1024 ** 3, cpus: [{ model: 'AMD Ryzen 9' }], arch: 'x64', platform: 'win32' });
    t.eq(hw32.tier, 'high', 'detectHardware 32GB → high');
    t.eq(hw32.recommendation.modelId, 'qwen2.5-3b', 'detectHardware 32GB 推荐 3B');

    // ================================================================ 2. presets / downloader
    t.section('本地模型预设与断点续传（ModelScope .part + Range）');
    t.eq(MODEL_PRESETS.length, 2, '预设 2 个本地小模型');
    const p15 = findPreset('qwen2.5-1.5b'); const p3 = findPreset('qwen2.5-3b');
    t.eq(p15.sizeBytes, 1117320736, '1.5B 预设大小 1117320736 B');
    t.eq(p3.sizeBytes, 2104932768, '3B 预设大小 2104932768 B');
    t.ok(/^https:\/\/www\.modelscope\.cn\/api\/v1\/models\/Qwen\/Qwen2\.5-1\.5B-Instruct-GGUF\/repo\?Revision=master&FilePath=qwen2\.5-1\.5b-instruct-q4_k_m\.gguf$/.test(p15.url), '1.5B URL 指向 ModelScope 免代理直连');
    t.ok(/^https:\/\/www\.modelscope\.cn\/api\/v1\/models\/Qwen\/Qwen2\.5-3B-Instruct-GGUF\/repo\?Revision=master&FilePath=qwen2\.5-3b-instruct-q4_k_m\.gguf$/.test(p3.url), '3B URL 指向 ModelScope 免代理直连');
    t.ok(/modelscope\.cn\/Qwen\/Qwen2\.5-3B-Instruct-GGUF:Q4_K_M/.test(p3.ollamaTag), '3B 提供 Ollama 拉取标签');
    const dlDir = path.join(tmp, 'models');
    const dlEvents = [];
    const testPreset = { id: 'unit-4k', fileName: 'unit.bin', sizeBytes: MODEL_SIZE, url: `${base}/model.bin` };
    const dl = new ModelDownloader({ dir: dlDir, fetchImpl: localFetch, minEmitMs: 0, onProgress: (p) => { dlEvents.push(p); if (p.status === 'downloading' && p.receivedBytes >= 1024 && p.receivedBytes < MODEL_SIZE) dl.pause(); } });
    const st0 = dl.start(testPreset);
    t.eq(st0.status, 'downloading', 'start 同步返回 downloading 状态');
    const afterPause = await dl.wait();
    t.eq(afterPause.status, 'paused', '进度超过 1KB 时暂停 → status=paused');
    const partPath = `${path.join(dlDir, 'unit.bin')}.part`;
    const partSize = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
    t.ok(partSize >= 1024 && partSize < MODEL_SIZE, '.part 保留已下载字节', `${partSize}/${MODEL_SIZE}`);
    t.ok(!fs.existsSync(path.join(dlDir, 'unit.bin')), '暂停时不生成最终模型文件');
    t.ok(dlEvents.some((p) => p.status === 'downloading' && p.kind === 'model' && typeof p.percent === 'number' && typeof p.speedBps === 'number'), '进度回调携带 kind=model / percent / speedBps');
    dlEvents.length = 0;
    // resume
    const dl2 = new ModelDownloader({ dir: dlDir, fetchImpl: localFetch, minEmitMs: 0 });
    dl2.start(testPreset);
    const done = await dl2.wait();
    t.eq(done.status, 'done', '再次 start 断点续传完成');
    t.eq(done.percent, 100, '完成后 percent=100');
    t.ok(requests.model.some((r) => r.path === '/model.bin' && r.range === `bytes=${partSize}-`), '续传请求携带 Range: bytes=<partSize>-', JSON.stringify(requests.model));
    const finalBuf = fs.readFileSync(path.join(dlDir, 'unit.bin'));
    t.ok(finalBuf.length === MODEL_SIZE && finalBuf.equals(modelBuf), '续传拼接后的文件与源文件逐字节一致', `${finalBuf.length}B`);
    t.ok(!fs.existsSync(partPath), '完成后 .part 已重命名清理');
    t.eq(dl2.isInstalled(testPreset), true, 'isInstalled 判定已完成');
    t.eq(dl2.installedInfo(testPreset).installed, true, 'installedInfo 返回 installed=true');
    // cancel
    const bigPreset = { id: 'unit-big', fileName: 'big.bin', sizeBytes: BIG_SIZE, url: `${base}/big.bin` };
    let dlBig = null;
    let cancelledFired = false;
    dlBig = new ModelDownloader({ dir: dlDir, fetchImpl: localFetch, minEmitMs: 0, onProgress: (p) => { if (p.status === 'downloading' && p.receivedBytes >= 512 && !cancelledFired) { cancelledFired = true; dlBig.cancel(); } } });
    dlBig.start(bigPreset);
    const cancelled = await dlBig.wait();
    t.eq(cancelled.status, 'cancelled', '下载中取消 → status=cancelled');
    t.ok(!fs.existsSync(path.join(dlDir, 'big.bin.part')) && !fs.existsSync(path.join(dlDir, 'big.bin')), '取消后删除 .part 且不产生最终文件');
    // incomplete (<98%)
    const shortPreset = { id: 'unit-short', fileName: 'short.bin', sizeBytes: MODEL_SIZE, url: `${base}/short.bin` };
    const dlShort = new ModelDownloader({ dir: dlDir, fetchImpl: localFetch, minEmitMs: 0 });
    dlShort.start(shortPreset);
    const shortRes = await dlShort.wait();
    t.eq(shortRes.status, 'error', '文件不完整 (<98%) → status=error');
    t.ok(/不完整/.test(shortRes.error || ''), '报错提示模型文件不完整、可断点续传', shortRes.error);
    t.ok(!fs.existsSync(path.join(dlDir, 'short.bin')), '不完整文件不会落为正式模型文件');
    evidence.download = { partSizeBeforeResume: partSize, resumedBytes: finalBuf.length, requests: requests.model.slice() };

    // ================================================================ 3. runtime resolve/install
    t.section('llama.cpp 预编译运行时：版本解析、解压命令、安装（mock 下载与解压）');
    t.ok(llamaAssetPattern('darwin', 'arm64').test('llama-b6234-bin-macos-arm64.tar.gz'), 'mac arm64 选 llama-b*-bin-macos-arm64.tar.gz');
    t.ok(llamaAssetPattern('win32', 'x64').test('llama-b6234-bin-win-cpu-x64.zip'), 'win x64 选 llama-b*-bin-win-cpu-x64.zip');
    t.ok(!llamaAssetPattern('win32', 'x64').test('llama-b6234-bin-win-cuda-cu12.4-x64.zip'), 'win x64 不误选 CUDA 包');
    t.eq(archiveTypeFor('x.zip'), 'zip', 'zip 归档类型'); t.eq(archiveTypeFor('x.tar.gz'), 'tar.gz', 'tar.gz 归档类型');
    const relJson = [
      { tag_name: 'b6000', name: 'old', assets: [{ name: 'llama-b6000-bin-macos-arm64.tar.gz', browser_download_url: 'https://github.com/ggml-org/llama.cpp/releases/download/b6000/llama-b6000-bin-macos-arm64.tar.gz', size: 10 }] },
      { tag_name: 'b6234', name: 'new', assets: [{ name: 'llama-b6234-bin-win-cpu-x64.zip', browser_download_url: 'https://github.com/ggml-org/llama.cpp/releases/download/b6234/llama-b6234-bin-win-cpu-x64.zip', size: 20 }, { name: 'llama-b6234-bin-macos-arm64.tar.gz', browser_download_url: 'https://github.com/ggml-org/llama.cpp/releases/download/b6234/llama-b6234-bin-macos-arm64.tar.gz', size: 30 }] },
      { tag_name: 'master-abc', name: 'tag', assets: [{ name: 'llama-master-abc-bin-macos-arm64.tar.gz', browser_download_url: 'https://x/b.tar.gz', size: 1 }] },
    ];
    const relFetch = async (url) => { if (/api\.github\.com/.test(url)) return { ok: true, status: 200, json: async () => relJson }; return { ok: true, status: 200, text: async () => 'x' }; };
    const relMac = await resolveLlamaRelease({ fetchImpl: relFetch, platform: 'darwin', arch: 'arm64' });
    t.eq(relMac.tag, 'b6234', '选取最新 b* 版本（忽略非 b 版本与旧版）');
    t.eq(relMac.assetName, 'llama-b6234-bin-macos-arm64.tar.gz', 'mac arm64 选包正确');
    const relWinM = await resolveLlamaRelease({ fetchImpl: relFetch, platform: 'win32', arch: 'x64', mirrorPrefix: 'https://mirror.example.com/gh/' });
    t.eq(relWinM.assetName, 'llama-b6234-bin-win-cpu-x64.zip', 'win x64 选包正确');
    t.eq(relWinM.originalUrl, 'https://github.com/ggml-org/llama.cpp/releases/download/b6234/llama-b6234-bin-win-cpu-x64.zip', '保留原始下载地址');
    t.eq(relWinM.releaseName, 'new', '返回版本名');
    // mirror prefix is prepended to the download url
    const relWinMirror = await resolveLlamaRelease({ fetchImpl: relFetch, platform: 'win32', arch: 'x64', mirrorPrefix: 'https://mirror.example.com/gh' });
    t.ok(relWinMirror.url.startsWith('https://mirror.example.com/gh/https://github.com/'), '自定义镜像前缀拼接到下载地址', relWinMirror.url.slice(0, 60));
    const exCalls = [];
    extractArchive({ archivePath: '/tmp/a.tar.gz', destDir: path.join(tmp, 'ex1'), assetName: 'llama-b1-bin-macos-arm64.tar.gz', platform: 'darwin', execFileSyncImpl: (cmd, args) => { exCalls.push({ cmd, args }); } });
    t.ok(exCalls[0].cmd === 'tar' && exCalls[0].args[0] === '-xzf' && exCalls[0].args[1] === '/tmp/a.tar.gz' && exCalls[0].args[2] === '-C', 'mac 使用 tar -xzf 解压');
    extractArchive({ archivePath: '/tmp/a.zip', destDir: path.join(tmp, 'ex2'), assetName: 'llama-b1-bin-win-cpu-x64.zip', platform: 'win32', execFileSyncImpl: (cmd, args) => { exCalls.push({ cmd, args }); } });
    t.ok(exCalls[1].cmd === 'powershell' && /Expand-Archive -Force -LiteralPath/.test(exCalls[1].args.join(' ')), 'Windows 使用 powershell Expand-Archive 解压');
    t.eq(findLlamaServer(path.join(tmp, 'no-such-dir'), 'darwin'), null, '不存在的目录返回 null');
    const rtDir = path.join(tmp, 'runtime-install');
    const rtEvents = [];
    const fakeArchiveFetch = async (url) => {
      if (/api\.github\.com/.test(url)) return { ok: true, status: 200, json: async () => [{ tag_name: 'b7001', name: 'b7001', assets: [{ name: 'llama-b7001-bin-macos-arm64.tar.gz', browser_download_url: 'https://github.com/ggml-org/llama.cpp/releases/download/b7001/llama-b7001-bin-macos-arm64.tar.gz', size: 4 }] }] };
      if (/llama-b7001-bin-macos-arm64\.tar\.gz$/.test(url)) return new Response(Buffer.from('fake'), { status: 200, headers: { 'Content-Length': '4' } });
      return new Response('nope', { status: 404 });
    };
    const rtRes = await installLlamaRuntime({
      runtimeDir: rtDir, platform: 'darwin', arch: 'arm64', fetchImpl: fakeArchiveFetch, onProgress: (p) => rtEvents.push(p),
      execFileSyncImpl: (cmd, args) => {
        // emulate tar extraction creating build/bin/llama-server inside -C destDir
        const dest = args[args.indexOf('-C') + 1];
        fs.mkdirSync(path.join(dest, 'build', 'bin'), { recursive: true });
        fs.writeFileSync(path.join(dest, 'build', 'bin', 'llama-server'), '#!/bin/sh\n');
      },
    });
    t.eq(rtRes.ok, true, 'installLlamaRuntime 成功');
    t.eq(rtRes.alreadyInstalled, false, '首次安装 alreadyInstalled=false');
    t.eq(rtRes.tag, 'b7001', '记录版本 tag');
    t.ok(rtRes.binaryPath && fs.existsSync(rtRes.binaryPath) && rtRes.binaryPath.endsWith(path.join('build', 'bin', 'llama-server')), '定位解压后的 llama-server 可执行文件', rtRes.binaryPath);
    t.ok(fs.existsSync(path.join(rtDir, 'runtime.json')), '写入 runtime.json 记录');
    t.ok(rtEvents.some((p) => p.kind === 'runtime' && p.status === 'downloading') && rtEvents.some((p) => p.kind === 'runtime' && p.status === 'done'), '运行时安装推送 downloading / done 进度');
    t.eq(findInstalledRuntime(rtDir, 'darwin'), rtRes.binaryPath, 'findInstalledRuntime 找到已安装运行时');
    const rtAgain = await installLlamaRuntime({ runtimeDir: rtDir, platform: 'darwin', arch: 'arm64', fetchImpl: fakeArchiveFetch, execFileSyncImpl: () => { throw new Error('should not run'); } });
    t.eq(rtAgain.alreadyInstalled, true, '已安装时直接复用（alreadyInstalled=true）');
    evidence.runtime = { tag: rtRes.tag, binary: path.relative(rtDir, rtRes.binaryPath), macCmd: exCalls[0].cmd, winCmd: exCalls[1].cmd };

    // ================================================================ 4. Ollama
    t.section('本机 Ollama 探测与拉取（mock）');
    const ob = await detectOllama({ fetchImpl: localFetch, baseUrl: base });
    t.eq(ob.available, true, 'detectOllama 探测到可用 Ollama');
    t.eq(ob.models.length, 2, '返回模型列表 2 个');
    t.eq(ob.models[0].name, 'qwen2.5:3b', '模型名解析正确');
    const obDown = await detectOllama({ fetchImpl: async () => { throw new Error('ECONNREFUSED'); }, baseUrl: base });
    t.eq(obDown.available, false, 'Ollama 未运行 → available=false（不抛错）');
    const pullEvents = [];
    const pullRes = await pullOllamaModel({ name: 'qwen2.5:3b', fetchImpl: localFetch, baseUrl: base, onProgress: (p) => pullEvents.push(p) });
    t.eq(pullRes.ok, true, 'pullOllamaModel 成功');
    t.eq(requests.pull[0] && requests.pull[0].name, 'qwen2.5:3b', 'POST /api/pull 传递模型名');
    t.ok(pullEvents.some((p) => p.kind === 'ollama' && p.total === 1000 && p.completed === 400 && p.percent === 40), 'NDJSON 进度解析（400/1000 → 40%）', JSON.stringify(pullEvents.map((p) => p.percent)));

    // ================================================================ 5. LlamaServerManager
    t.section('llama-server 生命周期：按需拉起、复用、闲置 3 分钟自动休眠');
    const binDir = path.join(tmp, 'fakebin'); fs.mkdirSync(binDir, { recursive: true });
    const fakeBin = path.join(binDir, 'llama-server'); fs.writeFileSync(fakeBin, '#!/bin/sh\n');
    const fakeModel = path.join(binDir, 'model.gguf'); fs.writeFileSync(fakeModel, 'GGUF');
    let nowMs = 1_000_000;
    const spawns = []; const killCalls = []; const healthCalls = [];
    const fakeSpawn = (cmd, args, opts) => {
      const ch = new EventEmitter();
      ch.pid = 50000 + spawns.length; ch.exitCode = null; ch.killed = false;
      ch.stdout = new EventEmitter(); ch.stderr = new EventEmitter();
      ch.kill = (sig = 'SIGTERM') => { killCalls.push({ pid: ch.pid, sig }); ch.killed = true; ch.exitCode = 0; ch.emit('exit', 0, sig); return true; };
      spawns.push({ cmd, args, opts, child: ch });
      return ch;
    };
    const mgr = new LlamaServerManager({
      spawnImpl: fakeSpawn, idleMs: 180000, readyTimeoutMs: 5000, nowFn: () => nowMs, sleepFn: async () => {},
      fetchImpl: async (url) => { healthCalls.push(url); return { ok: true, status: 200 }; }, getPortFn: async () => 51234,
    });
    t.eq(mgr.status().running, false, '初始未运行');
    let errNoBin = null; try { await mgr.ensureRunning({ binaryPath: path.join(binDir, 'nope'), modelPath: fakeModel }); } catch (e) { errNoBin = e.message; }
    t.ok(errNoBin && /运行时尚未安装/.test(errNoBin), '缺少运行时二进制给出中文提示', errNoBin);
    let errNoModel = null; try { await mgr.ensureRunning({ binaryPath: fakeBin, modelPath: path.join(binDir, 'nope.gguf') }); } catch (e) { errNoModel = e.message; }
    t.ok(errNoModel && /模型尚未下载完成/.test(errNoModel), '缺少模型文件给出中文提示', errNoModel);
    const rs = await mgr.ensureRunning({ binaryPath: fakeBin, modelPath: fakeModel });
    t.eq(spawns.length, 1, 'ensureRunning 拉起 1 个 llama-server 子进程');
    t.eq(spawns[0].cmd, fakeBin, 'spawn 可执行文件为运行时二进制');
    t.eq(spawns[0].args.join(' '), `--host 127.0.0.1 --port 51234 -m ${fakeModel} -c 4096`, '启动参数：--host 127.0.0.1 --port <空闲端口> -m <gguf> -c 4096', spawns[0].args.join(' '));
    t.ok(healthCalls.some((u) => u === 'http://127.0.0.1:51234/health'), '轮询 /health 就绪检查');
    t.eq(rs.running, true, '就绪后 running=true');
    t.eq(rs.port, 51234, '记录随机端口 51234');
    t.eq(rs.baseUrl, 'http://127.0.0.1:51234', 'baseUrl 指向本地 llama-server');
    t.eq(rs.modelPath, fakeModel, '记录当前加载的模型路径');
    const rs2 = await mgr.ensureRunning({ binaryPath: fakeBin, modelPath: fakeModel });
    t.eq(spawns.length, 1, '同一模型重复调用复用现有进程（不重复拉起）');
    t.eq(rs2.lastRequestAt, nowMs, '重复调用刷新 lastRequestAt（保活）');
    nowMs += 120000;
    t.eq(await mgr.checkIdle(), false, '闲置 2 分钟未达阈值 → 不休眠');
    mgr.touch();
    nowMs += 120000;
    t.eq(await mgr.checkIdle(), false, 'touch() 保活后 2 分钟仍不休眠');
    nowMs += 60001;
    const stopped = await mgr.checkIdle();
    t.eq(stopped, true, '闲置满 3 分钟 → checkIdle 返回 true 并停止进程');
    t.eq(mgr.running, false, '休眠后 running=false（内存已释放）');
    t.ok(killCalls.some((k) => k.pid === spawns[0].child.pid && k.sig === 'SIGTERM'), '向 llama-server 子进程发送 SIGTERM', JSON.stringify(killCalls));
    nowMs += 1000;
    const rs3 = await mgr.ensureRunning({ binaryPath: fakeBin, modelPath: fakeModel });
    t.eq(spawns.length, 2, '休眠后再次调用重新拉起进程');
    t.eq(rs3.running, true, '重新拉起后就绪');
    t.eq(await mgr.stop('shutdown'), true, 'stop() 停止运行中的进程（退出应用清理）');
    t.eq(mgr.running, false, 'stop 后 running=false');
    t.eq(await mgr.stop('again'), false, '未运行时 stop 返回 false');
    evidence.llamaServer = { args: spawns[0].args, spawnCount: spawns.length, killSignals: killCalls.map((k) => k.sig), idleMs: 180000 };

    // ================================================================ 6. AiService config / secret
    t.section('AiService 配置：三模式切换、Key 永不回显、上下文状态');
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    let cfgObj = defaultAiConfig();
    const emitted = [];
    const ai = new AiService({
      dataDir, fetchImpl: localFetch, getConfig: () => cfgObj, saveConfig: (c) => { cfgObj = c; }, emit: (type, payload) => emitted.push({ type, payload }),
      hardwareDeps: { totalmem: 16 * 1024 ** 3, cpus: [{ model: 'Mock CPU' }], arch: 'arm64', platform: 'darwin' }, platform: 'darwin', arch: 'arm64',
    });
    t.eq(ai.isEnabled(), false, '默认未开启（经典模式）');
    const aiState0 = await ai.getState({ deep: true });
    t.eq(aiState0.enabled, false, 'getState.enabled=false');
    t.eq(aiState0.tier, 'mid', '16GB 硬件自动识别 mid 档');
    t.eq(aiState0.recommendation.modelId, 'qwen2.5-1.5b', '状态里推荐 1.5B');
    t.eq(aiState0.capabilities.length, 4, '列出 4 项 AI 能力');
    t.eq(aiState0.cloud.providers.length, 3, '云端预设 3 个（百炼 / DeepSeek / 自定义）');
    t.ok(aiState0.cloud.providers.some((p) => p.id === 'dashscope' && p.baseUrl === 'https://dashscope.aliyuncs.com/compatible-mode/v1' && p.models.includes('qwen-plus')), 'DashScope 模板地址与模型名');
    t.ok(aiState0.cloud.providers.some((p) => p.id === 'deepseek' && p.baseUrl === 'https://api.deepseek.com/v1' && p.models.includes('deepseek-chat')), 'DeepSeek 模板地址与模型名');
    t.ok(aiState0.note.includes('经典模式'), 'state.note 说明关闭 AI 时经典模式不受影响');
    const hwDet = ai.detectHardwareAndRecommend();
    t.eq(hwDet.tier, 'mid', 'detectHardwareAndRecommend 返回 mid');
    t.eq(hwDet.recommendation.mode, 'local', '本机 16GB 推荐本地模式');
    t.eq(cfgObj.tier, 'auto', '检测后档位保存为 auto');
    const lowAi = new AiService({ dataDir: path.join(tmp, 'data-low'), fetchImpl: localFetch, getConfig: () => ({ ...defaultAiConfig() }), saveConfig: () => {}, hardwareDeps: { totalmem: 8 * 1024 ** 3, cpus: [{}], arch: 'x64', platform: 'win32' } });
    const lowState = await lowAi.getState();
    t.eq(lowState.recommendation.mode, 'cloud', '8GB 机器状态里主推云端 API');
    t.eq(lowState.tier, 'low', '8GB 档位 low');
    const stTier = await ai.setTier('high');
    t.eq(stTier.tier, 'high', 'setTier(high) 生效');
    t.eq(stTier.recommendation.modelId, 'qwen2.5-3b', '手动切高配档推荐 3B');
    let errTier = null; try { ai.setTier('ultra'); } catch (e) { errTier = e.message; }
    t.ok(errTier && /不支持的配置档位/.test(errTier), '非法档位报错', errTier);
    const stCloud = await ai.updateCloud({ provider: 'deepseek', apiKey: FAKE_KEY, model: 'deepseek-chat' });
    t.eq(stCloud.cloud.apiKeySet, true, 'updateCloud 保存 Key 后 apiKeySet=true');
    t.eq(stCloud.cloud.effectiveBaseUrl, 'https://api.deepseek.com/v1', 'DeepSeek 使用模板 Base URL');
    t.eq(stCloud.cloud.effectiveModel, 'deepseek-chat', '模型名生效');
    const stateJson = JSON.stringify(await ai.getState({ deep: true }));
    t.eq(stateJson.includes(FAKE_KEY), false, 'getState 序列化不含 API Key 明文');
    t.eq(JSON.stringify(publicAiConfig(cfgObj)).includes(FAKE_KEY), false, 'publicAiConfig 不含 API Key 明文');
    t.eq(JSON.stringify(emitted).includes(FAKE_KEY), false, 'ai:state 事件载荷不含 API Key 明文');
    t.eq(cfgObj.cloud.apiKey, FAKE_KEY, 'Key 仅保存在本地配置对象（将写入 config.json）');
    t.eq(cfgObj.mode, 'local', 'updateCloud 不改动当前模式');
    const stCloudOn = await ai.setMode('cloud');
    t.eq(stCloudOn.enabled, true, 'setMode(cloud) 开启 AI');
    t.eq(stCloudOn.mode, 'cloud', 'mode=cloud');
    t.eq(stCloudOn.ready, true, '云端配置完整 → ready=true');
    const stOff = await ai.setMode('off');
    t.eq(stOff.enabled, false, 'setMode(off) 关闭 AI');
    let errOff = null; try { await ai.complete([{ role: 'user', content: 'hi' }]); } catch (e) { errOff = e.message; }
    t.ok(errOff && /未开启/.test(errOff), '未开启时调用 AI 给出中文提示', errOff);
    t.eq(stOff.enabled, false, '关闭 AI 后状态保持未开启（经典流程不受影响）');
    await ai.setMode('cloud');
    // installRuntime injected mock
    const rtMgr = new AiService({
      dataDir: path.join(tmp, 'data-rt'), fetchImpl: localFetch, getConfig: () => { const c = defaultAiConfig(); c.enabled = true; return c; }, saveConfig: () => {},
      installRuntimeFn: async ({ onProgress }) => { if (onProgress) onProgress({ kind: 'runtime', status: 'downloading', percent: 50, receivedBytes: 5, totalBytes: 10 }); return { ok: true, binaryPath: '/fake/llama-server', tag: 'b7001' }; },
    });
    const rtEv = [];
    rtMgr._emit = (type, payload) => rtEv.push({ type, payload });
    const rtIns = await rtMgr.installRuntime({});
    t.eq(rtIns.ok, true, 'AiService.installRuntime 调用安装器成功');
    t.ok(rtEv.some((e) => e.type === 'ai:download' && e.payload.kind === 'runtime' && e.payload.status === 'downloading' && e.payload.percent === 50) && rtEv.some((e) => e.type === 'ai:download' && e.payload.kind === 'runtime' && e.payload.status === 'done'), '安装过程推送 runtime 进度事件');

    // ================================================================ 7. OpenAI-compatible client + 4 capabilities
    t.section('OpenAI 兼容客户端 + 4 项 AI 能力（本地 mock /chat/completions）');
    await ai.updateCloud({ provider: 'custom', baseUrl: `${base}/v1`, model: 'mock-qwen' });
    t.eq(requests.chat.length, 0, '此前未发出任何 chat 请求');
    const comp = await ai.complete([{ role: 'system', content: 'sys' }, { role: 'user', content: '只回复两个字：可用' }], { maxTokens: 24 });
    t.ok(comp && comp.content.includes('可用') && comp.engine === 'cloud' && comp.model === 'mock-qwen', 'complete 返回 content/model/engine', `${comp.engine}/${comp.model}`);
    t.eq(lastChat.path, '/v1/chat/completions', '请求 OpenAI 兼容 /chat/completions 路径');
    t.eq(lastChat.authOk, true, '请求头携带 Authorization: Bearer <key>（仅校验不打印）');
    t.eq(lastChat.model, 'mock-qwen', '请求体 model 为配置模型名');
    t.eq(lastChat.stream, false, 'stream=false 非流式返回');
    const tcOk = await ai.testConnection();
    t.eq(tcOk.ok, true, 'testConnection 成功 → ok=true');
    t.eq(tcOk.reply, '可用', 'testConnection 返回模型回复');
    t.ok(typeof tcOk.latencyMs === 'number' && tcOk.latencyMs >= 0, 'testConnection 返回耗时');
    // failure path: HTTP 401 message echoing key must be redacted
    await ai.updateCloud({ provider: 'custom', baseUrl: `${base}/bad/v1`, model: 'mock-qwen' });
    const tcFail = await ai.testConnection();
    t.eq(tcFail.ok, false, 'testConnection 失败 → ok=false');
    t.ok(/HTTP 401/.test(tcFail.error || '') && !String(tcFail.error).includes(FAKE_KEY), '失败信息包含 HTTP 401 且不含 API Key 明文', tcFail.error);
    t.ok(String(tcFail.error).includes('***'), '失败信息中的 Key 被替换为 ***');
    const emittedAfterFail = JSON.stringify(emitted).includes(FAKE_KEY);
    t.eq(emittedAfterFail, false, '事件流中从未出现 API Key 明文');
    await ai.updateCloud({ provider: 'custom', baseUrl: `${base}/v1`, model: 'mock-qwen' });
    // 1) guessFilename
    const g = await ai.guessFilename({ fileName: 'www.ygdy8.com.花束般的恋爱.2021.BD中字.mkv', folderName: '电影' });
    t.eq(g.title, '花束般的恋爱', '能力①：AI 猜片名 title');
    t.eq(g.originalTitle, 'We Made a Beautiful Bouquet', '能力①：AI 猜原始片名 originalTitle');
    t.eq(g.year, 2021, '能力①：AI 猜年份为数字 2021');
    t.ok(lastChat.system.includes('电影文件名解析专家') && lastChat.user.includes('www.ygdy8.com.花束般的恋爱.2021.BD中字.mkv') && lastChat.user.includes('电影'), '猜片名提示词包含文件名与父文件夹名');
    // 2) translateMovieMeta
    const tr = await ai.translateMovieMeta({ title: 'We Made a Beautiful Bouquet', originalTitle: 'We Made a Beautiful Bouquet', intro: 'A story about two young people who fall in love.' });
    t.eq(tr.title, '花束般的恋爱', '能力②：英文片名译为中文');
    t.ok(/山音麦/.test(tr.intro) && tr.intro.length > 10, '能力②：英文简介译为流畅中文', tr.intro);
    const trEn = await ai.translateMovieMeta({ title: 'We Made a Beautiful Bouquet', originalTitle: 'We Made a Beautiful Bouquet', intro: 'A story about two young people who fall in love.' });
    t.ok(/[㐀-鿿]/.test(trEn.title) && /[㐀-鿿]/.test(trEn.intro), '能力②：返回字段为中文');
    // 3) semanticSearch
    const movies = [
      { id: 'mv-a', filename: 'a.mkv', meta: { title: '小偷家族', originalTitle: 'Shoplifters', year: '2018', genres: ['剧情', '家庭'], rating: 8.7, countries: ['日本'], intro: '一个靠偷窃维持生计的家庭' } },
      { id: 'mv-b', filename: 'b.mkv', meta: { title: '海街日记', originalTitle: 'Our Little Sister', year: '2015', genres: ['剧情'], rating: 8.8, countries: ['日本'], intro: '三姐妹与同父异母的妹妹一起生活' } },
      { id: 'mv-c', filename: 'c.mkv', meta: null, parsed: { cleanTitle: 'Dune', year: '2021' } },
    ];
    const sem = await ai.semanticSearch('找几部轻松治愈的日本高分电影', movies);
    t.eq(sem.ids.join(','), 'mv-b,mv-a', '能力③：返回 AI 排序后的有效影片 ID（过滤不存在 ID、去重）');
    t.ok(/治愈/.test(sem.reason), '能力③：返回推荐理由', sem.reason);
    t.eq(sem.total, 3, '能力③：total 为候选影片数');
    t.ok(lastChat.user.includes('"title":"小偷家族"') && lastChat.user.includes('"rating":8.8') && !lastChat.user.includes('"intro":"一个靠偷窃维持生计的家庭完整'), '能力③：本地片库摘要（片名/年份/类型/评分/简介前 80 字）传入提示词');
    // 4) inspectSubtitle
    const srtLines = [];
    for (let i = 1; i <= 30; i += 1) srtLines.push(`${i}\n00:00:${String(i % 60).padStart(2, '0')},000 --> 00:00:${String(i % 60).padStart(2, '0')},800\n<i>对白第${i}句</i> {\\an8}\n`);
    const srtPath = path.join(tmp, 'sample.srt');
    fs.writeFileSync(srtPath, srtLines.join('\n'), 'utf8');
    const ins = await ai.inspectSubtitle({ title: '花束般的恋爱', year: '2021', genres: ['爱情', '剧情'], intro: '相识五年的恋人', subtitlePath: srtPath });
    t.eq(ins.verdict, 'machine', '能力④：verdict=machine 疑似机翻');
    t.eq(ins.verdictLabel, '疑似机翻', '能力④：verdictLabel 映射为中文「疑似机翻」');
    t.eq(ins.linesChecked, 25, '能力④：只抽检前 25 条对白');
    t.ok(Array.isArray(ins.issues) && ins.issues.length === 2 && /机翻/.test(ins.summary), '能力④：返回 summary 与 issues 列表', ins.summary);
    t.ok(lastChat.user.includes('1. 对白第1句') && lastChat.user.includes('25. 对白第25句') && !lastChat.user.includes('26. 对白第26句'), '能力④：提示词仅含前 25 条对白（去标签）');
    t.ok(typeof ins.checkedAt === 'string' && ins.checkedAt.length > 10, '能力④：带 checkedAt 时间戳');
    // pure helper checks
    t.eq(extractJson('前言 {"a":1} 后缀').a, 1, 'extractJson 从夹杂文本中提取对象');
    t.ok(extractJson('```json\n{"ids":["x"]}\n```').ids[0] === 'x', 'extractJson 去掉代码块围栏');
    let ejErr = null; try { extractJson('没有 JSON'); } catch (e) { ejErr = e.message; }
    t.ok(ejErr && /无法解析/.test(ejErr), 'extractJson 非法输入抛出中文错误', ejErr);
    const lines = extractDialogueLines(srtLines.join('\n'), '.srt', 25);
    t.ok(lines.length === 25 && lines[0] === '对白第1句', 'extractDialogueLines 提取前 25 条并剥离 HTML/{\\an8} 标记', `${lines.length} 条，首条：${lines[0]}`);
    let badGuess = null;
    const origFetch = ai._fetch;
    ai._fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: '这不是 JSON' } }] }), { status: 200 });
    try { await ai.guessFilename({ fileName: 'x.mkv' }); } catch (e) { badGuess = e.message; }
    ai._fetch = origFetch;
    t.ok(badGuess && /未能从文件名解析出有效片名/.test(badGuess), 'AI 返回非 JSON 时猜片名给出中文错误', badGuess);
    evidence.chatRequests = requests.chat.length;
    evidence.capabilities = { guess: g, translateTitle: tr.title, semantic: { ids: sem.ids, reason: sem.reason }, inspect: { verdict: ins.verdict, label: ins.verdictLabel, linesChecked: ins.linesChecked } };

    // ================================================================ 8. live ModelScope HEAD check
    if (LIVE) {
      t.section('真实无代理实测：ModelScope GGUF 直连（HEAD 200 + Accept-Ranges: bytes）');
      for (const p of MODEL_PRESETS) {
        let status = 0; let ar = ''; let len = ''; let err = null;
        try {
          const res = await globalThis.fetch(p.url, { method: 'HEAD', redirect: 'follow', headers: { 'User-Agent': 'CineVault/1.0' } });
          status = res.status; ar = res.headers.get('accept-ranges') || ''; len = res.headers.get('content-length') || '';
        } catch (e) { err = e.message; }
        console.log(`  HEAD ${p.id} → HTTP ${status} accept-ranges=${ar} content-length=${len}${err ? ` (${err})` : ''}`);
        t.ok(!err && status === 200, `ModelScope ${p.name}：HEAD 返回 200（免代理直连）`, `HTTP ${status}${err ? ` ${err}` : ''}`);
        t.ok(/bytes/i.test(ar), `ModelScope ${p.name}：支持 Accept-Ranges: bytes 断点续传`, ar);
        t.ok(!len || Number(len) === p.sizeBytes, `ModelScope ${p.name}：Content-Length 与预设大小一致`, `${len} vs ${p.sizeBytes}`);
        evidence[`liveHead_${p.id}`] = { status, acceptRanges: ar, contentLength: len };
      }
    }
  } finally {
    await new Promise((r) => { try { server.close(() => r()); } catch (_) { r(); } });
    await sleep(50);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }

  evidence.live = LIVE;
  evidence.at = new Date().toISOString();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'ai-evidence.json'), JSON.stringify(evidence, null, 2));
  t.finish({ evidence: 'tests/output/ai-evidence.json' });
})().catch((err) => {
  console.error(err);
  t.ok(false, 'AI 测试执行异常', err && err.stack ? err.stack.split('\n').slice(0, 4).join(' | ') : String(err));
  t.finish();
  process.exitCode = 1;
});

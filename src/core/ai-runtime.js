'use strict';

/**
 * AI runtime helpers for CineVault:
 *   - hardware detection & tier recommendation (never scans the disk)
 *   - ModelScope GGUF model presets + resumable downloader (.part + Range)
 *   - llama.cpp prebuilt runtime resolver / downloader / extractor (tar / Expand-Archive, no native npm deps)
 *   - LlamaServerManager: spawn llama-server on demand, idle-sleep after 3 minutes, clean shutdown
 *   - Ollama probe + pull
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { spawn, execFileSync } = require('node:child_process');
const { ensureDirSync, ensureDir, sleep, nowIso, atomicWriteJsonSync, readJsonSync } = require('./util');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// ------------------------------------------------------------------ model presets
// Sizes measured 2026-12-28 from ModelScope CDN (HTTP 200, Accept-Ranges: bytes, direct, no proxy).
const MODEL_PRESETS = [
  {
    id: 'qwen2.5-1.5b',
    name: 'Qwen2.5-1.5B-Instruct Q4_K_M',
    shortName: '千问 2.5 · 1.5B',
    label: '轻量极速档',
    recommendedFor: '8–16GB 内存',
    sizeBytes: 1117320736,
    sizeText: '约 1.04 GiB',
    fileName: 'qwen2.5-1.5b-instruct-q4_k_m.gguf',
    url: 'https://www.modelscope.cn/api/v1/models/Qwen/Qwen2.5-1.5B-Instruct-GGUF/repo?Revision=master&FilePath=qwen2.5-1.5b-instruct-q4_k_m.gguf',
    ollamaTag: 'modelscope.cn/Qwen/Qwen2.5-1.5B-Instruct-GGUF:Q4_K_M',
  },
  {
    id: 'qwen2.5-3b',
    name: 'Qwen2.5-3B-Instruct Q4_K_M',
    shortName: '千问 2.5 · 3B（均衡推荐）',
    label: '均衡推荐档',
    recommendedFor: '16GB 及以上',
    sizeBytes: 2104932768,
    sizeText: '约 1.96 GiB',
    fileName: 'qwen2.5-3b-instruct-q4_k_m.gguf',
    url: 'https://www.modelscope.cn/api/v1/models/Qwen/Qwen2.5-3B-Instruct-GGUF/repo?Revision=master&FilePath=qwen2.5-3b-instruct-q4_k_m.gguf',
    ollamaTag: 'modelscope.cn/Qwen/Qwen2.5-3B-Instruct-GGUF:Q4_K_M',
  },
];

function findPreset(idOrPreset) {
  const id = String(idOrPreset && idOrPreset.id ? idOrPreset.id : (idOrPreset || '')).trim();
  const p = MODEL_PRESETS.find((m) => m.id === id);
  if (!p) throw new Error(`未知的本地模型：${id || '(空)'}`);
  return p;
}

// ------------------------------------------------------------------ hardware & tiers
const TIER_INFO = {
  low: {
    tier: 'low',
    key: 'low',
    label: '8GB 及以下轻薄本',
    ramGB: 8,
    mode: 'cloud',
    modelId: null,
    title: '建议使用「云端 API」',
    reason: '内存小于 16GB，本地跑大模型会卡顿、发热并挤占系统内存；直接接入云端 API（阿里云百炼 / DeepSeek）即可获得全部 4 项 AI 能力，零下载、零占用。',
  },
  mid: {
    tier: 'mid',
    key: 'mid',
    label: '16GB 主流电脑 / M 系 Mac',
    ramGB: 16,
    mode: 'local',
    modelId: 'qwen2.5-1.5b',
    title: '推荐「本地小模型」Qwen2.5-1.5B',
    reason: '16GB 内存可以流畅运行 1.5B 量化小模型（约 1.04 GiB，闲置 3 分钟自动释放内存），完全离线可用；也可以改用云端 API 或暂不开启。',
  },
  high: {
    tier: 'high',
    key: 'high',
    label: '32GB+ 高配主机',
    ramGB: 32,
    mode: 'local',
    modelId: 'qwen2.5-3b',
    title: '推荐「本地小模型」Qwen2.5-3B',
    reason: '32GB 及以上内存推荐 3B 量化模型（约 1.96 GiB），中文理解与翻译更稳；同样支持切换云端 API 或暂不开启。',
  },
};

const TIER_ALIASES = {
  low: 'low', '8': 'low', '8gb': 'low',
  mid: 'mid', '16': 'mid', '16gb': 'mid',
  high: 'high', '32': 'high', '32gb': 'high', '32+': 'high',
};

/** Map a RAM size in GB to a tier: <16 → low (cloud), 16–31 → mid, ≥32 → high. */
function tierFromRam(ramGB) {
  const gb = Number(ramGB) || 0;
  if (gb < 16) return 'low';
  if (gb < 32) return 'mid';
  return 'high';
}

function recommendForTier(tier) {
  const key = TIER_ALIASES[String(tier || '').toLowerCase()] || 'low';
  const info = TIER_INFO[key];
  return { ...info };
}

/** Read-only OS info (os.totalmem / os.cpus / process.arch / platform). Never touches the disk. */
function detectHardware({ totalmem = os.totalmem(), cpus = os.cpus(), arch = process.arch, platform = process.platform } = {}) {
  const totalMemGB = Math.round((Number(totalmem) / (1024 ** 3)) * 10) / 10;
  const cpuList = Array.isArray(cpus) ? cpus : [];
  const cpuModel = (cpuList[0] && cpuList[0].model ? String(cpuList[0].model) : '').replace(/\s+/g, ' ').trim();
  const tier = tierFromRam(totalMemGB);
  const rec = recommendForTier(tier);
  return {
    totalMemGB,
    ramGB: Math.max(1, Math.round(totalMemGB)),
    cores: cpuList.length || os.cpus().length,
    cpuModel,
    arch,
    platform,
    tier,
    recommendation: rec,
  };
}

// ------------------------------------------------------------------ download helpers
function formatNetError(err) {
  if (!err) return '下载失败';
  if (err.name === 'AbortError') return '下载已中止';
  const msg = String(err.message || err);
  if (/fetch failed|ENOTFOUND|ECONNRESET|ETIMEDOUT|socket/i.test(msg)) return `网络连接失败（${msg}）`;
  return msg;
}

function fileSizeOf(p) {
  try { return fs.statSync(p).size; } catch (_) { return 0; }
}

function unlinkQuiet(p) {
  try { fs.unlinkSync(p); } catch (_) { /* ignore */ }
}

/**
 * Resumable GGUF model downloader backed by a `.part` file and HTTP Range requests.
 * start() returns immediately; progress goes to onProgress(state); await wait() to finish.
 */
class ModelDownloader {
  constructor({ dir, fetchImpl = null, onProgress = null, nowFn = () => Date.now(), minEmitMs = 250 } = {}) {
    this.dir = dir;
    this._fetch = fetchImpl || ((...a) => globalThis.fetch(...a));
    this._onProgress = typeof onProgress === 'function' ? onProgress : () => {};
    this._now = nowFn;
    this.minEmitMs = Math.max(0, Number(minEmitMs) || 0);
    this.state = {
      active: false, modelId: null, status: 'idle', receivedBytes: 0, totalBytes: 0, percent: 0,
      speedBps: 0, etaSec: null, error: null, filePath: null,
    };
    this._abort = null;
    this._pausedFlag = false;
    this._cancelFlag = false;
    this._running = null;
    this._lastEmit = 0;
    this._lastBytes = 0;
    this._lastAt = 0;
  }

  modelPath(presetOrId) {
    const preset = typeof presetOrId === 'string' ? findPreset(presetOrId) : presetOrId;
    return path.join(this.dir, preset.fileName);
  }

  partPath(presetOrId) {
    return `${this.modelPath(presetOrId)}.part`;
  }

  isInstalled(presetOrId) {
    const preset = typeof presetOrId === 'string' ? findPreset(presetOrId) : presetOrId;
    try {
      const st = fs.statSync(this.modelPath(preset));
      return st.isFile() && st.size >= Math.floor(preset.sizeBytes * 0.98);
    } catch (_) { return false; }
  }

  installedInfo(presetOrId) {
    const preset = typeof presetOrId === 'string' ? findPreset(presetOrId) : presetOrId;
    if (this.isInstalled(preset)) return { installed: true, filePath: this.modelPath(preset), bytes: fileSizeOf(this.modelPath(preset)) };
    const partBytes = fileSizeOf(this.partPath(preset));
    return { installed: false, filePath: this.modelPath(preset), partBytes, percent: partBytes ? Math.round((partBytes / preset.sizeBytes) * 1000) / 10 : 0 };
  }

  _emit(extra = {}) {
    this.state = { ...this.state, ...extra };
    this._lastEmit = this._now();
    try { this._onProgress({ ...this.state, kind: 'model' }); } catch (_) { /* listener errors never break downloads */ }
  }

  /** Start (or resume) downloading a preset. Returns the initial state synchronously. */
  start(presetOrId) {
    const preset = typeof presetOrId === 'string' ? findPreset(presetOrId) : presetOrId;
    if (this._running) return { ...this.state };
    if (this.isInstalled(preset)) {
      this._emit({ active: false, modelId: preset.id, status: 'done', receivedBytes: preset.sizeBytes, totalBytes: preset.sizeBytes, percent: 100, speedBps: 0, etaSec: 0, error: null, filePath: this.modelPath(preset) });
      return { ...this.state };
    }
    this._pausedFlag = false;
    this._cancelFlag = false;
    this._abort = new AbortController();
    const offset = fileSizeOf(this.partPath(preset));
    this._emit({ active: true, modelId: preset.id, status: 'downloading', receivedBytes: offset, totalBytes: preset.sizeBytes, percent: Math.round((offset / preset.sizeBytes) * 1000) / 10, speedBps: 0, etaSec: null, error: null, filePath: this.modelPath(preset) });
    this._running = this._run(preset, offset).catch(() => this.state).finally(() => { this._running = null; this._abort = null; });
    return { ...this.state };
  }

  async _run(preset, initialOffset) {
    const finalPath = this.modelPath(preset);
    const partPath = this.partPath(preset);
    ensureDirSync(this.dir);
    let offset = initialOffset;
    let out = null;
    try {
      const headers = { 'User-Agent': UA, Accept: '*/*' };
      if (offset > 0) headers.Range = `bytes=${offset}-`;
      const res = await this._fetch(preset.url, { headers, redirect: 'follow', signal: this._abort.signal });
      if (res.status === 416 && offset > 0) {
        // .part already contains the whole file (or is corrupt); treat as complete and finalize.
        out = fs.createWriteStream(partPath, { flags: 'a' });
        await new Promise((resolve, reject) => { out.end(() => resolve()); out.on('error', reject); });
        out = null;
        return await this._finalize(preset, finalPath, partPath, offset);
      }
      if (res.status !== 200 && res.status !== 206) {
        const err = new Error(`模型下载失败：HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      const contentRange = res.headers.get('content-range') || '';
      let total = Number(preset.sizeBytes) || 0;
      const crMatch = /\/(\d+)\s*$/.exec(contentRange);
      if (crMatch) total = Number(crMatch[1]) || total;
      const cl = Number(res.headers.get('content-length') || 0);
      if (!total && cl) total = cl + (res.status === 206 ? offset : 0);
      if (res.status === 200) offset = 0; // server ignored Range → restart from byte 0
      out = fs.createWriteStream(partPath, { flags: offset > 0 ? 'a' : 'w' });
      let received = offset;
      let lastAt = this._now();
      let lastBytes = received;
      const countExisting = offset;
      this._emit({ totalBytes: total, receivedBytes: countExisting, percent: total ? Math.round((countExisting / total) * 1000) / 10 : 0 });
      const reader = res.body.getReader();
      for (;;) {
        if (this._cancelFlag || this._pausedFlag) break;
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.length) continue;
        const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        if (!out.write(buf)) await new Promise((resolve) => out.once('drain', resolve));
        received += buf.length;
        const now = this._now();
        const dt = (now - lastAt) / 1000;
        const shouldEmit = this.minEmitMs === 0 || (now - this._lastEmit) >= this.minEmitMs || received === total;
        if (shouldEmit) {
          const speedBps = dt > 0 ? Math.max(0, (received - lastBytes) / dt) : 0;
          const etaSec = speedBps > 0 && total > received ? Math.round((total - received) / speedBps) : null;
          if (dt > 0) { lastAt = now; lastBytes = received; }
          this._emit({
            receivedBytes: received, totalBytes: total,
            percent: total ? Math.min(100, Math.round((received / total) * 1000) / 10) : 0,
            speedBps: Math.round(speedBps), etaSec,
          });
        }
      }
      await new Promise((resolve, reject) => { out.end(() => resolve()); out.on('error', reject); });
      out = null;
      if (this._cancelFlag) {
        unlinkQuiet(partPath);
        this._emit({ active: false, status: 'cancelled', speedBps: 0, etaSec: null });
        return this.state;
      }
      if (this._pausedFlag) {
        this._emit({ active: false, status: 'paused', receivedBytes: received, speedBps: 0, etaSec: null });
        return this.state;
      }
      return await this._finalize(preset, finalPath, partPath, received);
    } catch (err) {
      try { if (out) out.destroy(); } catch (_) { /* ignore */ }
      if (this._cancelFlag) {
        unlinkQuiet(partPath);
        this._emit({ active: false, status: 'cancelled', speedBps: 0, etaSec: null, error: null });
        return this.state;
      }
      if (this._pausedFlag || (err && err.name === 'AbortError')) {
        this._emit({ active: false, status: 'paused', speedBps: 0, etaSec: null, error: null });
        return this.state;
      }
      this._emit({ active: false, status: 'error', speedBps: 0, etaSec: null, error: formatNetError(err) });
      return this.state;
    }
  }

  async _finalize(preset, finalPath, partPath, received) {
    const size = fileSizeOf(partPath);
    if (preset.sizeBytes && size < Math.floor(preset.sizeBytes * 0.98)) {
      this._emit({ active: false, status: 'error', receivedBytes: size, percent: Math.round((size / preset.sizeBytes) * 1000) / 10, error: `模型文件不完整（${size} / ${preset.sizeBytes} 字节），可重新点下载断点续传` });
      return this.state;
    }
    fs.renameSync(partPath, finalPath);
    this._emit({ active: false, status: 'done', receivedBytes: size, totalBytes: preset.sizeBytes, percent: 100, speedBps: 0, etaSec: 0, error: null, filePath: finalPath });
    return this.state;
  }

  pause() {
    if (!this._running) return { ...this.state };
    this._pausedFlag = true;
    try { this._abort.abort(); } catch (_) { /* ignore */ }
    return { ...this.state, status: 'paused' };
  }

  cancel() {
    if (!this._running) return { ...this.state };
    this._cancelFlag = true;
    try { this._abort.abort(); } catch (_) { /* ignore */ }
    return { ...this.state, status: 'cancelled' };
  }

  wait() {
    return this._running ? this._running.then(() => ({ ...this.state })) : Promise.resolve({ ...this.state });
  }
}

// ------------------------------------------------------------------ llama.cpp runtime
/** Pick the prebuilt llama.cpp asset regex for a platform/arch. */
function llamaAssetPattern(platform = process.platform, arch = process.arch) {
  if (platform === 'darwin' && arch === 'arm64') return /-bin-macos-arm64\.tar\.gz$/i;
  if (platform === 'darwin') return /-bin-macos-x64\.tar\.gz$/i;
  if (platform === 'win32') return /-bin-win-cpu-x64\.zip$/i;
  return /-bin-ubuntu-x64\.zip$/i;
}

function archiveTypeFor(assetName) {
  return /\.zip$/i.test(assetName) ? 'zip' : 'tar.gz';
}

function findLlamaServer(rootDir, platform = process.platform, maxDepth = 4) {
  const binName = platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  if (!rootDir || !fs.existsSync(rootDir)) return null;
  const queue = [{ dir: rootDir, depth: 0 }];
  while (queue.length) {
    const { dir, depth } = queue.shift();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isFile() && ent.name === binName) return full;
    }
    if (depth < maxDepth) {
      for (const ent of entries) {
        if (ent.isDirectory() && !ent.isSymbolicLink() && ent.name !== '__MACOSX') queue.push({ dir: path.join(dir, ent.name), depth: depth + 1 });
      }
    }
  }
  return null;
}

/** Query GitHub releases for the newest b* llama.cpp build and pick the asset for this machine. */
async function resolveLlamaRelease({
  fetchImpl = null, platform = process.platform, arch = process.arch, mirrorPrefix = '',
  apiUrl = 'https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=10',
} = {}) {
  const f = fetchImpl || ((...a) => globalThis.fetch(...a));
  const res = await f(apiUrl, { headers: { 'User-Agent': UA, Accept: 'application/vnd.github+json' }, redirect: 'follow' });
  if (!res.ok) throw new Error(`查询 llama.cpp 预编译版本失败：HTTP ${res.status}`);
  const list = await res.json();
  const pattern = llamaAssetPattern(platform, arch);
  const releases = (Array.isArray(list) ? list : [])
    .filter((r) => r && /^b\d+$/i.test(String(r.tag_name || '')))
    .sort((a, b) => Number(String(b.tag_name).slice(1)) - Number(String(a.tag_name).slice(1)));
  for (const rel of releases) {
    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    const asset = assets.find((a) => pattern.test(String(a.name || '')) && a.browser_download_url);
    if (!asset) continue;
    const prefix = String(mirrorPrefix || '').replace(/\/+$/, '');
    return {
      tag: String(rel.tag_name),
      assetName: String(asset.name),
      size: Number(asset.size) || 0,
      originalUrl: String(asset.browser_download_url),
      url: prefix ? `${prefix}/${asset.browser_download_url}` : String(asset.browser_download_url),
      releaseName: rel.name || '',
    };
  }
  throw new Error(`llama.cpp 最新版本中没有找到适用于 ${platform}/${arch} 的预编译包`);
}

async function downloadToFile({ url, destPath, headers = {}, fetchImpl = null, onProgress = null, nowFn = () => Date.now(), minEmitMs = 250 }) {
  const f = fetchImpl || ((...a) => globalThis.fetch(...a));
  ensureDirSync(path.dirname(destPath));
  const res = await f(url, { headers: { 'User-Agent': UA, ...headers }, redirect: 'follow' });
  if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}（${url}）`);
  const totalBytes = Number(res.headers.get('content-length') || 0);
  const tmp = `${destPath}.part`;
  const out = fs.createWriteStream(tmp, { flags: 'w' });
  let received = 0;
  let lastAt = nowFn();
  let lastBytes = 0;
  let lastEmit = 0;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.length) continue;
      const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      if (!out.write(buf)) await new Promise((resolve) => out.once('drain', resolve));
      received += buf.length;
      const now = nowFn();
      if (typeof onProgress === 'function' && (minEmitMs === 0 || now - lastEmit >= minEmitMs || received === totalBytes)) {
        lastEmit = now;
        const dt = (now - lastAt) / 1000;
        const speedBps = dt > 0 ? Math.round(Math.max(0, (received - lastBytes) / dt)) : 0;
        if (dt > 0) { lastAt = now; lastBytes = received; }
        onProgress({ receivedBytes: received, totalBytes, percent: totalBytes ? Math.min(100, Math.round((received / totalBytes) * 1000) / 10) : 0, speedBps });
      }
    }
    await new Promise((resolve, reject) => { out.end(() => resolve()); out.on('error', reject); });
  } catch (err) {
    try { out.destroy(); } catch (_) { /* ignore */ }
    throw err;
  }
  fs.renameSync(tmp, destPath);
  return { filePath: destPath, bytes: received };
}

function extractArchive({ archivePath, destDir, assetName, platform = process.platform, execFileSyncImpl = execFileSync }) {
  ensureDirSync(destDir);
  const type = archiveTypeFor(assetName || archivePath);
  if (type === 'zip' || platform === 'win32') {
    const script = `Expand-Archive -Force -LiteralPath '${String(archivePath).replace(/'/g, "''")}' -DestinationPath '${String(destDir).replace(/'/g, "''")}'`;
    execFileSyncImpl('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'ignore' });
  } else {
    execFileSyncImpl('tar', ['-xzf', archivePath, '-C', destDir], { stdio: 'ignore' });
  }
}

/** Find an already installed llama-server binary in the runtime dir (or explicit path). */
function findInstalledRuntime(runtimeDir, platform = process.platform, explicitPath = '') {
  if (explicitPath && fs.existsSync(explicitPath)) {
    try { if (fs.statSync(explicitPath).isFile()) return explicitPath; } catch (_) { /* ignore */ }
  }
  return findLlamaServer(runtimeDir, platform);
}

/** Download + extract the llama.cpp prebuilt runtime for this machine into runtimeDir. */
async function installLlamaRuntime({
  runtimeDir, platform = process.platform, arch = process.arch, fetchImpl = null, mirrorPrefix = '',
  onProgress = null, execFileSyncImpl = execFileSync, nowFn = () => Date.now(),
} = {}) {
  const existing = findInstalledRuntime(runtimeDir, platform);
  const info = readJsonSync(path.join(runtimeDir, 'runtime.json'), null);
  if (existing) return { ok: true, alreadyInstalled: true, binaryPath: existing, tag: info && info.tag ? info.tag : '', assetName: info && info.assetName ? info.assetName : '' };
  ensureDirSync(runtimeDir);
  const rel = await resolveLlamaRelease({ fetchImpl, platform, arch, mirrorPrefix });
  const archivePath = path.join(runtimeDir, rel.assetName);
  if (!fs.existsSync(archivePath) || fileSizeOf(archivePath) < rel.size * 0.98) {
    await downloadToFile({
      url: rel.url, destPath: archivePath, fetchImpl, nowFn,
      headers: { Accept: 'application/octet-stream' },
      onProgress: (p) => { if (typeof onProgress === 'function') onProgress({ kind: 'runtime', status: 'downloading', ...p, tag: rel.tag, assetName: rel.assetName }); },
    });
  }
  const destDir = path.join(runtimeDir, rel.tag);
  extractArchive({ archivePath, destDir, assetName: rel.assetName, platform, execFileSyncImpl });
  const binaryPath = findLlamaServer(destDir, platform) || findLlamaServer(runtimeDir, platform);
  if (!binaryPath) throw new Error('llama.cpp 运行时解压完成，但没有找到 llama-server 可执行文件');
  try { if (platform !== 'win32') fs.chmodSync(binaryPath, 0o755); } catch (_) { /* ignore */ }
  const record = { tag: rel.tag, assetName: rel.assetName, sourceUrl: rel.originalUrl, binaryPath, installedAt: nowIso() };
  atomicWriteJsonSync(path.join(runtimeDir, 'runtime.json'), record);
  if (typeof onProgress === 'function') onProgress({ kind: 'runtime', status: 'done', percent: 100, tag: rel.tag, assetName: rel.assetName });
  return { ok: true, alreadyInstalled: false, ...record };
}

// ------------------------------------------------------------------ Ollama
async function detectOllama({ fetchImpl = null, baseUrl = 'http://127.0.0.1:11434', timeoutMs = 1500 } = {}) {
  const f = fetchImpl || ((...a) => globalThis.fetch(...a));
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(100, timeoutMs));
  try {
    const res = await f(`${baseUrl}/api/tags`, { headers: { Accept: 'application/json' }, signal: ctrl.signal });
    if (!res.ok) return { available: false, baseUrl, models: [] };
    const data = await res.json();
    const models = (Array.isArray(data && data.models) ? data.models : []).map((m) => ({ name: m.name || m.model || '', size: Number(m.size) || 0, modifiedAt: m.modified_at || '' }));
    return { available: true, baseUrl, models };
  } catch (_) {
    return { available: false, baseUrl, models: [] };
  } finally {
    clearTimeout(timer);
  }
}

async function pullOllamaModel({ name, fetchImpl = null, baseUrl = 'http://127.0.0.1:11434', onProgress = null } = {}) {
  const f = fetchImpl || ((...a) => globalThis.fetch(...a));
  const model = String(name || '').trim();
  if (!model) throw new Error('请填写 Ollama 模型名');
  const res = await f(`${baseUrl}/api/pull`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' }, body: JSON.stringify({ name: model, stream: true }) });
  if (!res.ok) throw new Error(`Ollama 拉取失败：HTTP ${res.status}`);
  let last = null;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          last = JSON.parse(line);
          if (typeof onProgress === 'function') {
            const total = Number(last.total) || 0; const completed = Number(last.completed) || 0;
            onProgress({ kind: 'ollama', status: last.status || 'pulling', percent: total ? Math.round((completed / total) * 1000) / 10 : 0, completed, total, model });
          }
        } catch (_) { /* ignore non-JSON line */ }
      }
    }
  } else {
    try { last = await res.json(); } catch (_) { last = null; }
  }
  if (last && last.error) throw new Error(`Ollama 拉取失败：${last.error}`);
  return { ok: true, model };
}

// ------------------------------------------------------------------ llama-server lifecycle
function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

class LlamaServerManager {
  constructor({
    spawnImpl = spawn, fetchImpl = null, idleMs = 180000, readyTimeoutMs = 60000,
    nowFn = () => Date.now(), sleepFn = sleep, getPortFn = getFreePort, onState = null,
  } = {}) {
    this._spawn = spawnImpl;
    this._fetch = fetchImpl || ((...a) => globalThis.fetch(...a));
    this.idleMs = Math.max(0, Number(idleMs) || 0);
    this.readyTimeoutMs = Math.max(200, Number(readyTimeoutMs) || 60000);
    this._now = nowFn;
    this._sleep = sleepFn;
    this._getPort = getPortFn;
    this._onState = typeof onState === 'function' ? onState : () => {};
    this._child = null;
    this._binary = '';
    this._modelPath = '';
    this._port = 0;
    this._lastRequestAt = 0;
    this._idleTimer = null;
    this._stderr = '';
    this._exited = null;
  }

  get running() { return Boolean(this._child && this._child.exitCode === null && !this._child.killed); }

  status() {
    return {
      running: this.running, pid: this._child && this._child.pid ? this._child.pid : null,
      port: this.running ? this._port : null, baseUrl: this.running ? `http://127.0.0.1:${this._port}` : '',
      modelPath: this.running ? this._modelPath : '', lastRequestAt: this._lastRequestAt || null,
      idleMs: this.idleMs,
    };
  }

  touch() {
    this._lastRequestAt = this._now();
    this._scheduleIdle();
  }

  _scheduleIdle() {
    if (this._idleTimer) { clearTimeout(this._idleTimer); this._idleTimer = null; }
    if (!this.running || !this.idleMs) return;
    const elapsed = this._now() - this._lastRequestAt;
    const wait = Math.max(10, this.idleMs - Math.max(0, elapsed));
    this._idleTimer = setTimeout(() => {
      this._idleTimer = null;
      const idle = this._now() - this._lastRequestAt;
      if (this.running && idle >= this.idleMs) {
        Promise.resolve(this.stop('idle')).catch(() => {});
      } else {
        this._scheduleIdle();
      }
    }, wait);
    if (this._idleTimer.unref) this._idleTimer.unref();
  }

  /** Deterministic idle check (used by timer and tests). Returns true when the server was stopped for idling. */
  async checkIdle() {
    if (!this.running) return false;
    if (this._lastRequestAt && this._now() - this._lastRequestAt < this.idleMs) return false;
    await this.stop('idle');
    return true;
  }

  async ensureRunning({ binaryPath, modelPath }) {
    if (!binaryPath || !fs.existsSync(binaryPath)) throw new Error('本地推理运行时尚未安装，请先点击「一键下载运行时并启用」');
    if (!modelPath || !fs.existsSync(modelPath)) throw new Error('本地模型尚未下载完成，请先下载 GGUF 模型');
    if (this.running && this._modelPath === modelPath && this._binary === binaryPath) {
      this.touch();
      return this.status();
    }
    if (this.running) await this.stop('switch-model');
    const port = await this._getPort();
    this._port = port;
    this._binary = binaryPath;
    this._modelPath = modelPath;
    this._stderr = '';
    this._lastRequestAt = this._now();
    const args = ['--host', '127.0.0.1', '--port', String(port), '-m', modelPath, '-c', '4096'];
    let child;
    try {
      child = this._spawn(binaryPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      throw new Error(`无法启动 llama-server：${err.message}`);
    }
    this._child = child;
    let spawnError = null;
    let exitInfo = null;
    child.once('error', (err) => { spawnError = err; });
    child.once('exit', (code, signal) => { exitInfo = { code, signal }; if (this._child === child) { this._child = null; this._cancelIdle(); } });
    if (child.stdout && typeof child.stdout.on === 'function') child.stdout.on('data', () => {});
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (d) => { this._stderr = (this._stderr + String(d)).slice(-4000); });
    }
    this._emitState('starting');
    const deadline = this._now() + this.readyTimeoutMs;
    for (;;) {
      if (spawnError) { this._child = null; throw new Error(`无法启动 llama-server：${spawnError.message}`); }
      if (exitInfo || (child.exitCode !== null && child.exitCode !== undefined)) {
        this._child = null;
        throw new Error(`llama-server 启动失败（退出码 ${exitInfo ? exitInfo.code : child.exitCode}）${this._stderr ? `：${this._stderr.trim().split('\n').slice(-3).join(' ')}` : ''}`);
      }
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 800);
        try {
          const res = await this._fetch(`http://127.0.0.1:${port}/health`, { signal: ctrl.signal });
          if (res && res.ok) { clearTimeout(t); break; }
        } finally { clearTimeout(t); }
      } catch (_) { /* not ready yet */ }
      if (this._now() >= deadline) {
        await this.stop('timeout');
        throw new Error('llama-server 启动超时，请检查模型文件是否完整');
      }
      await this._sleep(150);
    }
    this._lastRequestAt = this._now();
    this._scheduleIdle();
    this._emitState('running');
    return this.status();
  }

  _cancelIdle() {
    if (this._idleTimer) { clearTimeout(this._idleTimer); this._idleTimer = null; }
  }

  _emitState(status) {
    try { this._onState({ ...this.status(), status }); } catch (_) { /* ignore */ }
  }

  async stop(reason = 'manual') {
    this._cancelIdle();
    const child = this._child;
    if (!child) { this._child = null; return false; }
    this._child = null;
    const pid = child.pid;
    try {
      if (child.exitCode === null && !child.killed) child.kill('SIGTERM');
    } catch (_) { /* ignore */ }
    if (child.exitCode === null) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1500);
        if (timer.unref) timer.unref();
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    if (child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
      if (process.platform === 'win32' && pid) {
        try { spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch (_) { /* ignore */ }
      }
    }
    this._emitState(`stopped:${reason}`);
    return true;
  }

  async kill() {
    return this.stop('kill');
  }
}

module.exports = {
  MODEL_PRESETS,
  findPreset,
  TIER_INFO,
  TIER_ALIASES,
  tierFromRam,
  recommendForTier,
  detectHardware,
  ModelDownloader,
  downloadToFile,
  llamaAssetPattern,
  archiveTypeFor,
  findLlamaServer,
  resolveLlamaRelease,
  extractArchive,
  findInstalledRuntime,
  installLlamaRuntime,
  detectOllama,
  pullOllamaModel,
  LlamaServerManager,
  getFreePort,
  formatNetError,
  UA,
};

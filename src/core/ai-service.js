'use strict';

/**
 * CineVault AI assistant service (dual mode):
 *   - local:  llama.cpp llama-server (GGUF from ModelScope) or an already running Ollama
 *   - cloud:  OpenAI-compatible chat/completions (DashScope / DeepSeek / custom)
 *
 * Capabilities: filename guessing, English metadata translation, semantic library search,
 * subtitle quality inspection. The API key is stored only in the local config and never returned.
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  MODEL_PRESETS, findPreset, detectHardware, recommendForTier, ModelDownloader,
  installLlamaRuntime, findInstalledRuntime, detectOllama, pullOllamaModel, LlamaServerManager,
  formatNetError, UA,
} = require('./ai-runtime');
const { detectAndDecode, parseSubtitle, stripMarkup } = require('./subtitle-codec');
const { ensureDirSync, nowIso } = require('./util');

const AI_PROVIDERS = [
  {
    id: 'dashscope',
    name: '阿里云百炼 DashScope',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    models: ['qwen-plus', 'qwen-turbo'],
    defaultModel: 'qwen-plus',
    hint: '新用户有免费额度；国内直连，OpenAI 兼容协议。',
  },
  {
    id: 'deepseek',
    name: 'DeepSeek 开放平台',
    baseUrl: 'https://api.deepseek.com/v1',
    models: ['deepseek-chat'],
    defaultModel: 'deepseek-chat',
    hint: '性价比高，国内直连；使用 OpenAI 兼容的 /chat/completions 接口。',
  },
  {
    id: 'custom',
    name: '自定义 OpenAI 兼容地址',
    baseUrl: '',
    models: [],
    defaultModel: '',
    hint: '任何兼容 /v1/chat/completions 的服务（如本地网关、硅基流动、Kimi、通义等）。',
  },
];

function findProvider(id) {
  return AI_PROVIDERS.find((p) => p.id === id) || AI_PROVIDERS[0];
}

function defaultAiConfig() {
  return {
    enabled: false,
    mode: 'local',
    tier: 'auto',
    local: {
      engine: 'llama', presetId: 'qwen2.5-1.5b', modelPath: '', runtimePath: '', ollamaModel: 'qwen2.5:3b', mirrorPrefix: '',
    },
    cloud: { provider: 'dashscope', baseUrl: '', model: '', apiKey: '' },
  };
}

function normalizeAiConfig(raw) {
  const def = defaultAiConfig();
  const src = raw && typeof raw === 'object' ? raw : {};
  const local = src.local && typeof src.local === 'object' ? src.local : {};
  const cloud = src.cloud && typeof src.cloud === 'object' ? src.cloud : {};
  const presetOk = MODEL_PRESETS.some((p) => p.id === local.presetId);
  const provider = AI_PROVIDERS.some((p) => p.id === cloud.provider) ? cloud.provider : def.cloud.provider;
  return {
    enabled: Boolean(src.enabled),
    mode: src.mode === 'cloud' ? 'cloud' : 'local',
    tier: ['auto', 'low', 'mid', 'high'].includes(src.tier) ? src.tier : 'auto',
    local: {
      engine: local.engine === 'ollama' ? 'ollama' : 'llama',
      presetId: presetOk ? local.presetId : def.local.presetId,
      modelPath: typeof local.modelPath === 'string' ? local.modelPath : '',
      runtimePath: typeof local.runtimePath === 'string' ? local.runtimePath : '',
      ollamaModel: typeof local.ollamaModel === 'string' && local.ollamaModel.trim() ? local.ollamaModel.trim() : def.local.ollamaModel,
      mirrorPrefix: typeof local.mirrorPrefix === 'string' ? local.mirrorPrefix.trim() : '',
    },
    cloud: {
      provider,
      baseUrl: typeof cloud.baseUrl === 'string' ? cloud.baseUrl.trim() : '',
      model: typeof cloud.model === 'string' ? cloud.model.trim() : '',
      apiKey: typeof cloud.apiKey === 'string' ? cloud.apiKey.trim() : '',
    },
  };
}

/** Public (safe) copy of the AI config — the API key is replaced with a boolean. */
function publicAiConfig(ai) {
  const c = normalizeAiConfig(ai);
  return {
    enabled: c.enabled,
    mode: c.mode,
    tier: c.tier,
    local: { ...c.local },
    cloud: { provider: c.cloud.provider, baseUrl: c.cloud.baseUrl, model: c.cloud.model, apiKeySet: Boolean(c.cloud.apiKey) },
  };
}

// ------------------------------------------------------------------ JSON helpers
function extractJson(text) {
  if (text === null || text === undefined) throw new Error('AI 返回为空');
  let t = String(text).trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(t);
  if (fence) t = fence[1].trim();
  try { return JSON.parse(t); } catch (_) { /* fall through to balanced extraction */ }
  const objStart = t.indexOf('{');
  const arrStart = t.indexOf('[');
  let start = -1;
  if (objStart >= 0 && arrStart >= 0) start = Math.min(objStart, arrStart);
  else start = Math.max(objStart, arrStart);
  if (start < 0) throw new Error('AI 返回格式无法解析为 JSON');
  const open = t[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0; let inStr = false; let esc = false;
  for (let i = start; i < t.length; i += 1) {
    const ch = t[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) {
        const slice = t.slice(start, i + 1);
        try { return JSON.parse(slice); } catch (_) { throw new Error('AI 返回格式无法解析为 JSON'); }
      }
    }
  }
  throw new Error('AI 返回格式无法解析为 JSON');
}

/** Pull the first N dialogue cues out of an SRT/ASS subtitle buffer (handles GBK / UTF-16). */
function extractDialogueLines(input, ext = '.srt', limit = 25) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input || ''), 'utf8');
  const dec = detectAndDecode(buf);
  const text = (dec && dec.text) || '';
  let cues = [];
  try {
    const parsed = parseSubtitle(text, ext);
    cues = Array.isArray(parsed && parsed.cues) ? parsed.cues : [];
  } catch (_) { cues = []; }
  const lines = [];
  for (const cue of cues) {
    const raw = cue && (cue.text !== undefined ? cue.text : cue.plain);
    const clean = String(raw || '').replace(/\{[^}]*\}/g, ' ').replace(/<[^>]+>/g, ' ');
    let plain = clean;
    try { plain = stripMarkup(clean) || clean; } catch (_) { plain = clean; }
    const t = String(plain || '').replace(/\s+/g, ' ').trim();
    if (t && !/^(♪|♫|\[.*\]|\(.*\)|-)$/.test(t)) lines.push(t);
    if (lines.length >= limit) break;
  }
  return lines;
}

// ------------------------------------------------------------------ AiService
class AiService {
  constructor({
    dataDir, fetchImpl = null, spawnImpl = undefined, getConfig = null, saveConfig = null, emit = null,
    nowFn = () => Date.now(), sleepFn = undefined, llamaManager = null, downloader = null,
    installRuntimeFn = installLlamaRuntime, detectOllamaFn = detectOllama, pullOllamaFn = pullOllamaModel,
    hardwareDeps = null, idleMs = 180000, readyTimeoutMs = 60000, platform = process.platform, arch = process.arch,
    getPortFn = undefined,
  } = {}) {
    this.dataDir = dataDir;
    this.aiDir = path.join(dataDir, 'ai');
    this.modelsDir = path.join(this.aiDir, 'models');
    this.runtimeDir = path.join(this.aiDir, 'runtime');
    this._fetch = fetchImpl || ((...a) => globalThis.fetch(...a));
    this._getConfig = typeof getConfig === 'function' ? getConfig : () => this._config || (this._config = defaultAiConfig());
    this._saveConfig = typeof saveConfig === 'function' ? saveConfig : (cfg) => { this._config = cfg; };
    this._emit = typeof emit === 'function' ? emit : () => {};
    this._now = nowFn;
    this._installRuntimeFn = installRuntimeFn;
    this._detectOllamaFn = detectOllamaFn;
    this._pullOllamaFn = pullOllamaFn;
    this._hardwareDeps = hardwareDeps;
    this.platform = platform;
    this.arch = arch;
    this._fetchImpl = fetchImpl;
    this._downloader = downloader || new ModelDownloader({
      dir: this.modelsDir, fetchImpl: fetchImpl || undefined, nowFn,
      onProgress: (p) => {
        this._emit('ai:download', p);
        if (p.status !== 'downloading') { this._emitState(); }
      },
    });
    this.llama = llamaManager || new LlamaServerManager({
      spawnImpl: spawnImpl || undefined, fetchImpl: fetchImpl || undefined, idleMs, readyTimeoutMs, nowFn,
      sleepFn: sleepFn || undefined, getPortFn: getPortFn || undefined,
      onState: (st) => this._emitState(),
    });
    this._runtimeInstalling = null;
    this._lastDownload = null;
    ensureDirSync(this.aiDir);
  }

  get cfg() {
    const c = normalizeAiConfig(this._getConfig());
    return c;
  }

  _persist(patch) {
    const cur = this.cfg;
    const next = normalizeAiConfig({
      ...cur,
      ...patch,
      local: { ...cur.local, ...(patch.local || {}) },
      cloud: { ...cur.cloud, ...(patch.cloud || {}) },
    });
    this._saveConfig(next);
    this._emitState();
    return next;
  }

  _emitState() {
    let state = null;
    try { state = this.getState(); } catch (_) { state = null; }
    if (state) this._emit('ai:state', state);
  }

  isEnabled() { return Boolean(this.cfg.enabled); }

  _hardware() {
    try { return detectHardware(this._hardwareDeps || undefined); } catch (_) {
      return { totalMemGB: 16, ramGB: 16, cores: 8, cpuModel: '', arch: this.arch, platform: this.platform, tier: 'mid', recommendation: recommendForTier('mid') };
    }
  }

  async _ollamaInfo() {
    try { return await this._detectOllamaFn({ fetchImpl: this._fetchImpl || undefined }); } catch (_) { return { available: false, baseUrl: 'http://127.0.0.1:11434', models: [] }; }
  }

  _modelPathFor(cfg) {
    if (cfg.local.modelPath) return cfg.local.modelPath;
    return this._downloader.modelPath(cfg.local.presetId);
  }

  _runtimeInfo(cfg) {
    const presetPath = cfg.local.runtimePath || '';
    const binary = findInstalledRuntime(this.runtimeDir, this.platform, presetPath);
    return { installed: Boolean(binary), binaryPath: binary || '', tag: '', dir: this.runtimeDir };
  }

  async getState({ deep = false } = {}) {
    const cfg = this.cfg;
    const hw = this._hardware();
    const effTier = cfg.tier === 'auto' ? hw.tier : cfg.tier;
    const rec = recommendForTier(effTier);
    const preset = findPreset(cfg.local.presetId);
    const modelPath = this._modelPathFor(cfg);
    const modelReady = Boolean(modelPath && fs.existsSync(modelPath) && fs.statSync(modelPath).size >= Math.floor(preset.sizeBytes * 0.98));
    const runtime = this._runtimeInfo(cfg);
    const dl = this._downloader ? this._downloader.state : { status: 'idle' };
    const presets = MODEL_PRESETS.map((p) => {
      const info = this._downloader.installedInfo(p);
      return {
        id: p.id, name: p.name, shortName: p.shortName, label: p.label, recommendedFor: p.recommendedFor,
        sizeBytes: p.sizeBytes, sizeText: p.sizeText, url: p.url, ollamaTag: p.ollamaTag, fileName: p.fileName,
        installed: info.installed, installedBytes: info.installed ? info.bytes : 0, partBytes: info.installed ? 0 : info.partBytes,
        recommended: rec.mode === 'local' && rec.modelId === p.id,
      };
    });
    const ollama = (deep || cfg.local.engine === 'ollama' || cfg.mode === 'local') ? await this._ollamaInfo() : { available: false, baseUrl: 'http://127.0.0.1:11434', models: [] };
    const provider = findProvider(cfg.cloud.provider);
    const cloudBaseUrl = cfg.cloud.baseUrl || provider.baseUrl;
    const cloudModel = cfg.cloud.model || provider.defaultModel;
    let ready = false;
    let statusText = '未开启';
    if (cfg.enabled) {
      if (cfg.mode === 'cloud') {
        ready = Boolean(cloudBaseUrl && cloudModel && cfg.cloud.apiKey);
        statusText = ready ? `云端 API 已就绪 · ${cloudModel}` : '云端 API 尚未配置完整（需 API Key 与模型名）';
      } else if (cfg.local.engine === 'ollama') {
        ready = Boolean(ollama.available && cfg.local.ollamaModel);
        statusText = ready ? `本机 Ollama 已就绪 · ${cfg.local.ollamaModel}` : '未检测到本机 Ollama（http://127.0.0.1:11434）';
      } else {
        ready = Boolean(modelReady && runtime.installed);
        statusText = ready ? `本地小模型已就绪 · ${preset.name}` : `本地模型未就绪：${modelReady ? '' : '需下载模型文件 '}${runtime.installed ? '' : '需下载推理运行时'}`.trim();
      }
    }
    return {
      enabled: cfg.enabled,
      mode: cfg.mode,
      tier: effTier,
      tierSetting: cfg.tier,
      hardware: {
        totalMemGB: hw.totalMemGB, ramGB: hw.ramGB, cores: hw.cores, cpuModel: hw.cpuModel, arch: hw.arch, platform: hw.platform,
      },
      recommendation: rec,
      ready,
      statusText,
      local: {
        engine: cfg.local.engine,
        presetId: cfg.local.presetId,
        presetName: preset.name,
        modelPath,
        modelReady,
        runtimePath: cfg.local.runtimePath,
        ollamaModel: cfg.local.ollamaModel,
        mirrorPrefix: cfg.local.mirrorPrefix,
        presets,
        runtime,
        server: this.llama ? this.llama.status() : { running: false },
        ollama,
      },
      cloud: {
        provider: cfg.cloud.provider,
        baseUrl: cfg.cloud.baseUrl,
        effectiveBaseUrl: cloudBaseUrl,
        model: cfg.cloud.model,
        effectiveModel: cloudModel,
        apiKeySet: Boolean(cfg.cloud.apiKey),
        providers: AI_PROVIDERS.map((p) => ({ id: p.id, name: p.name, baseUrl: p.baseUrl, models: p.models, defaultModel: p.defaultModel, hint: p.hint })),
      },
      download: this._downloader ? this._downloader.state : null,
      runtimeInstalling: Boolean(this._runtimeInstalling),
      modelDir: this.modelsDir,
      runtimeDir: this.runtimeDir,
      capabilities: [
        { id: 'filename', title: '疑难文件名猜片名', desc: '怪异 / 拼音 / 无规则文件名，AI 推断片名与年份后再查豆瓣/IMDb' },
        { id: 'translate', title: '英文简介汉化', desc: 'IMDb 兜底的英文内容自动或一键译成流畅中文' },
        { id: 'search', title: '自然语言找片', desc: '例如「找几部轻松治愈的日本高分电影」，AI 从片库筛选排序' },
        { id: 'inspect', title: '字幕质量抽检', desc: '读取前 25 条对白，判断机翻、错语言或错片' },
      ],
      note: '关闭 AI 时为经典模式：多级扫盘、豆瓣/IMDb 刮削、迅雷配字幕与音轨对轴全部照常可用，零额外下载与内存占用。',
    };
  }

  // ---------------------------------------------------------------- config actions
  detectHardwareAndRecommend() {
    const hw = this._hardware();
    this._persist({ tier: 'auto' });
    return { hardware: hw, tier: hw.tier, recommendation: hw.recommendation };
  }

  setTier(tier) {
    const t = String(tier || 'auto').toLowerCase();
    if (!['auto', 'low', 'mid', 'high'].includes(t)) throw new Error(`不支持的配置档位：${tier}`);
    this._persist({ tier: t });
    return this.getState();
  }

  setEnabled(enabled) {
    this._persist({ enabled: Boolean(enabled) });
    if (!enabled && this.llama && this.llama.running) this.llama.stop('disabled').catch(() => {});
    return this.getState();
  }

  async setMode(mode) {
    const m = String(mode || '').toLowerCase();
    if (!['local', 'cloud', 'off'].includes(m)) throw new Error(`不支持的 AI 模式：${mode}`);
    if (m === 'off') {
      this._persist({ enabled: false });
      if (this.llama && this.llama.running) await this.llama.stop('disabled').catch(() => {});
    } else {
      this._persist({ enabled: true, mode: m });
    }
    return this.getState();
  }

  updateLocal(patch = {}) {
    const p = {};
    if (patch.engine !== undefined) p.engine = patch.engine === 'ollama' ? 'ollama' : 'llama';
    if (patch.presetId !== undefined) { findPreset(patch.presetId); p.presetId = patch.presetId; }
    for (const k of ['modelPath', 'runtimePath', 'ollamaModel', 'mirrorPrefix']) if (typeof patch[k] === 'string') p[k] = patch[k].trim();
    this._persist({ local: p });
    return this.getState();
  }

  updateCloud({ provider, baseUrl, model, apiKey, clearApiKey = false } = {}) {
    const cur = this.cfg;
    const nextProvider = provider !== undefined ? String(provider) : cur.cloud.provider;
    if (!AI_PROVIDERS.some((p) => p.id === nextProvider)) throw new Error(`不支持的云端服务商：${provider}`);
    const cloud = { provider: nextProvider };
    if (baseUrl !== undefined) cloud.baseUrl = String(baseUrl || '').trim();
    if (model !== undefined) cloud.model = String(model || '').trim();
    if (clearApiKey) cloud.apiKey = '';
    else if (typeof apiKey === 'string' && apiKey.trim()) cloud.apiKey = apiKey.trim();
    if (nextProvider !== cur.cloud.provider && baseUrl === undefined) cloud.baseUrl = '';
    if (nextProvider !== cur.cloud.provider && model === undefined) cloud.model = '';
    this._persist({ cloud });
    return this.getState();
  }

  // ---------------------------------------------------------------- downloads / runtime
  startModelDownload(presetId) {
    const preset = findPreset(presetId || this.cfg.local.presetId);
    const st = this._downloader.start(preset);
    this._emit('ai:download', { ...st, kind: 'model' });
    this._emitState();
    return st;
  }

  pauseModelDownload() {
    const st = this._downloader.pause();
    this._emit('ai:download', { ...st, kind: 'model' });
    return st;
  }

  cancelModelDownload() {
    const st = this._downloader.cancel();
    this._emit('ai:download', { ...st, kind: 'model' });
    return st;
  }

  async waitModelDownload() { return this._downloader.wait(); }

  async installRuntime({ mirrorPrefix } = {}) {
    if (this._runtimeInstalling) return this._runtimeInstalling;
    const cfg = this.cfg;
    const existing = findInstalledRuntime(this.runtimeDir, this.platform, cfg.local.runtimePath);
    if (existing) {
      this._emitState();
      return { ok: true, alreadyInstalled: true, binaryPath: existing };
    }
    const prefix = mirrorPrefix !== undefined ? String(mirrorPrefix || '').trim() : cfg.local.mirrorPrefix;
    this._runtimeInstalling = (async () => {
      try {
        const res = await this._installRuntimeFn({
          runtimeDir: this.runtimeDir, platform: this.platform, arch: this.arch, fetchImpl: this._fetchImpl || undefined,
          mirrorPrefix: prefix, nowFn: this._now,
          onProgress: (p) => this._emit('ai:download', p),
        });
        this._emit('ai:download', { kind: 'runtime', status: 'done', percent: 100, ...res });
        this._emitState();
        return res;
      } catch (err) {
        const e = new Error(`推理运行时安装失败：${formatNetError(err)}`);
        this._emit('ai:download', { kind: 'runtime', status: 'error', error: e.message });
        this._emitState();
        throw e;
      } finally {
        this._runtimeInstalling = null;
      }
    })();
    return this._runtimeInstalling;
  }

  async useOllama({ model } = {}) {
    const info = await this._ollamaInfo();
    if (!info.available) throw new Error('本机没有检测到正在运行的 Ollama（http://127.0.0.1:11434）');
    const name = String(model || '').trim() || (info.models[0] && info.models[0].name) || this.cfg.local.ollamaModel || 'qwen2.5:3b';
    this._persist({ enabled: true, mode: 'local', local: { engine: 'ollama', ollamaModel: name } });
    return this.getState();
  }

  async pullOllama({ name } = {}) {
    const model = String(name || this.cfg.local.ollamaModel || '').trim();
    const res = await this._pullOllamaFn({
      name: model, fetchImpl: this._fetchImpl || undefined,
      onProgress: (p) => this._emit('ai:download', p),
    });
    this._emitState();
    return res;
  }

  // ---------------------------------------------------------------- backend / completion
  async _resolveBackend() {
    const cfg = this.cfg;
    if (!cfg.enabled) throw new Error('AI 智能助手未开启，请先在「AI 智能助手」面板开启并选择本地小模型或云端 API');
    if (cfg.mode === 'cloud') {
      const provider = findProvider(cfg.cloud.provider);
      const baseUrl = cfg.cloud.baseUrl || provider.baseUrl;
      const model = cfg.cloud.model || provider.defaultModel;
      if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) throw new Error('云端 API 地址无效，请在 AI 面板填写 Base URL');
      if (!model) throw new Error('尚未填写云端模型名');
      if (!cfg.cloud.apiKey) throw new Error('尚未填写云端 API Key');
      return { kind: 'cloud', engine: 'cloud', baseUrl, apiKey: cfg.cloud.apiKey, model };
    }
    const local = cfg.local;
    if (local.engine === 'ollama') {
      const info = await this._ollamaInfo();
      if (!info.available) throw new Error('本机没有检测到正在运行的 Ollama（http://127.0.0.1:11434）');
      if (!local.ollamaModel) throw new Error('尚未选择 Ollama 模型');
      return { kind: 'ollama', engine: 'ollama', baseUrl: `${info.baseUrl}/v1`, apiKey: 'ollama', model: local.ollamaModel };
    }
    const preset = findPreset(local.presetId);
    const modelPath = this._modelPathFor(cfg);
    let modelOk = false;
    try { modelOk = fs.statSync(modelPath).size >= Math.floor(preset.sizeBytes * 0.98); } catch (_) { modelOk = false; }
    if (!modelOk) throw new Error(`本地模型 ${preset.name} 尚未下载完成，请先在 AI 面板下载（约 ${preset.sizeText}）`);
    const rt = this._runtimeInfo(cfg);
    if (!rt.installed) throw new Error('本地推理运行时尚未安装，请先点击「一键下载运行时并启用」');
    const st = await this.llama.ensureRunning({ binaryPath: rt.binaryPath, modelPath });
    return { kind: 'llama', engine: 'local', baseUrl: `${st.baseUrl}/v1`, apiKey: 'local', model: preset.id };
  }

  async complete(messages, { temperature = 0.2, maxTokens = 512, timeoutMs = 90000 } = {}) {
    const backend = await this._resolveBackend();
    const url = `${backend.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.max(1000, timeoutMs));
    let res;
    try {
      res = await this._fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${backend.apiKey}`, 'User-Agent': UA },
        body: JSON.stringify({ model: backend.model, messages, temperature, max_tokens: maxTokens, stream: false }),
        signal: ctrl.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (err && err.name === 'AbortError') throw new Error('AI 请求超时，请检查网络或模型是否过慢');
      const msg = formatNetError(err).split(backend.apiKey || '\u0000').join('***');
      throw new Error(`AI 服务连接失败：${msg}`);
    }
    try {
      const rawText = await res.text();
      let data = null;
      try { data = rawText ? JSON.parse(rawText) : null; } catch (_) { data = null; }
      if (!res.ok) {
        const apiMsg = (data && data.error && (data.error.message || data.error.msg || data.error)) || rawText.slice(0, 200) || '';
        const safe = String(typeof apiMsg === 'string' ? apiMsg : JSON.stringify(apiMsg)).split(backend.apiKey || '\u0000').join('***').slice(0, 240);
        const err = new Error(`AI 服务返回 HTTP ${res.status}${safe ? `：${safe}` : ''}`);
        err.status = res.status;
        throw err;
      }
      const content = data && data.choices && data.choices[0] && data.choices[0].message ? data.choices[0].message.content : '';
      if (!content) throw new Error('AI 返回内容为空');
      if (backend.kind === 'llama' && this.llama && this.llama.touch) this.llama.touch();
      return { content: String(content), model: (data && data.model) || backend.model, engine: backend.engine, usage: (data && data.usage) || null };
    } finally {
      clearTimeout(timer);
    }
  }

  async testConnection() {
    const started = this._now();
    try {
      const backend = await this._resolveBackend();
      const r = await this.complete([{ role: 'user', content: '请只回复两个字：可用' }], { maxTokens: 24, timeoutMs: 60000 });
      return { ok: true, latencyMs: this._now() - started, reply: r.content.trim().slice(0, 40), engine: backend.engine, model: backend.model };
    } catch (err) {
      return { ok: false, error: String(err.message || err).slice(0, 300), latencyMs: this._now() - started };
    }
  }

  // ---------------------------------------------------------------- 4 capabilities
  /** 1) Guess {title, originalTitle, year} for an odd filename. */
  async guessFilename({ fileName, folderName = '' } = {}) {
    const file = String(fileName || '').trim();
    if (!file) throw new Error('缺少文件名');
    const sys = '你是电影文件名解析专家。根据文件名和所在文件夹名，推断最可能的电影片名（中文译名 title、原始/英文片名 originalTitle）与上映年份 year。只输出 JSON：{"title":"...","originalTitle":"...","year":2020}。若无法确定某字段用空字符串或 null，不要输出解释。';
    const user = `文件名：${file}\n父文件夹：${folderName || '（无）'}`;
    const r = await this.complete([{ role: 'system', content: sys }, { role: 'user', content: user }], { temperature: 0, maxTokens: 200, timeoutMs: 90000 });
    let obj;
    try { obj = extractJson(r.content); } catch (_) { throw new Error('AI 未能从文件名解析出有效片名'); }
    if (Array.isArray(obj)) obj = obj[0] || {};
    const title = String(obj.title || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 120);
    const originalTitle = String(obj.originalTitle || obj.original_title || obj.englishTitle || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 160);
    let year = null;
    const yn = Number(String(obj.year || '').replace(/[^\d]/g, '').slice(0, 4));
    if (yn >= 1900 && yn <= 2035) year = yn;
    if (!title && !originalTitle) throw new Error('AI 未能从文件名解析出有效片名');
    return { title, originalTitle, year };
  }

  /** 2) Translate English IMDb title/intro into natural Chinese (Simplified or Traditional). */
  async translateMovieMeta({ title = '', originalTitle = '', intro = '', targetLang = 'zh-CN' } = {}) {
    const srcTitle = String(originalTitle || title || '').trim();
    const srcIntro = String(intro || '').trim();
    if (!srcTitle && !srcIntro) throw new Error('没有可翻译的英文资料');
    const langLower = String(targetLang || 'zh-CN').toLowerCase();
    const isTrad = langLower === 'zh-tw' || langLower === 'zh-hk' || langLower === 'zh-hant';
    const sys = isTrad
      ? '你是專業電影資料翻譯。把給定的英文片名譯為常見的繁體中文譯名（titleZh），把英文簡介譯為流暢自然的繁體中文（introZh）。只輸出 JSON：{"titleZh":"...","introZh":"..."}，不要輸出解釋。若某項為空則回傳空字串。'
      : '你是专业电影资料翻译。把给定的英文片名译为常见的中文译名（titleZh），把英文简介译为流畅自然的中文（introZh）。只输出 JSON：{"titleZh":"...","introZh":"..."}，不要输出解释。若某项为空则返回空字符串。';
    const user = `英文片名：${srcTitle || '（无）'}\n英文简介：${srcIntro ? srcIntro.slice(0, 1800) : '（无）'}`;
    const r = await this.complete([{ role: 'system', content: sys }, { role: 'user', content: user }], { temperature: 0.2, maxTokens: 900, timeoutMs: 120000 });
    let obj;
    try { obj = extractJson(r.content); } catch (_) { throw new Error('AI 翻译结果无法解析'); }
    const hasCjk = (s) => /[㐀-鿿]/.test(s);
    const titleZh = String(obj.titleZh || obj.title || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 120);
    const introZh = String(obj.introZh || obj.intro || '').trim().slice(0, 2000);
    if (!titleZh && !introZh) throw new Error('AI 未返回翻译结果');
    return {
      title: hasCjk(titleZh) ? titleZh : '',
      intro: hasCjk(introZh) ? introZh : '',
    };
  }

  /** 3) Natural-language search over the local library summaries. */
  async semanticSearch(query, movies = []) {
    const q = String(query || '').trim();
    if (!q) throw new Error('请输入想找的影片描述，例如「轻松治愈的日本高分电影」');
    const list = Array.isArray(movies) ? movies : [];
    if (!list.length) throw new Error('影片库为空，请先扫描影片后再使用 AI 找片');
    const summaries = list.slice(0, 200).map((m) => {
      const meta = m.meta || {};
      const title = meta.title || (m.parsed && (m.parsed.cleanTitle || m.parsed.rawStem)) || m.filename || '';
      const ratio = Number(meta.rating) || 0;
      return {
        id: m.id,
        title: String(title).slice(0, 80),
        original: String(meta.originalTitle || '').slice(0, 80),
        year: String(meta.year || (m.parsed && m.parsed.year) || ''),
        genres: Array.isArray(meta.genres) ? meta.genres.slice(0, 4) : [],
        rating: ratio ? Number(ratio.toFixed(1)) : 0,
        countries: Array.isArray(meta.countries) ? meta.countries.slice(0, 2) : [],
        intro: String(meta.intro || '').replace(/\s+/g, ' ').slice(0, 80),
      };
    });
    const sys = '你是私人影库的找片助手。根据用户的自然语言需求，从候选影片列表中挑选最匹配的影片并排序（最匹配的在前，最多 12 部）。只能使用候选列表里出现过的 id。只输出 JSON：{"ids":["..."],"reason":"一句话说明推荐理由"}。';
    const user = `用户需求：${q}\n候选影片（JSON）：\n${JSON.stringify(summaries)}`;
    const r = await this.complete([{ role: 'system', content: sys }, { role: 'user', content: user }], { temperature: 0.1, maxTokens: 500, timeoutMs: 120000 });
    let obj;
    try { obj = extractJson(r.content); } catch (_) { throw new Error('AI 找片结果无法解析'); }
    const rawIds = Array.isArray(obj) ? obj : (Array.isArray(obj.ids) ? obj.ids : []);
    const valid = new Set(summaries.map((s) => s.id));
    const ids = [];
    for (const id of rawIds) {
      const s = String(id || '');
      if (valid.has(s) && !ids.includes(s)) ids.push(s);
      if (ids.length >= 12) break;
    }
    return { ids, reason: String((obj && !Array.isArray(obj) && obj.reason) || '').slice(0, 240), query: q, total: summaries.length };
  }

  /** 4) Inspect the first 25 dialogue lines of a subtitle for machine translation / wrong language / wrong film. */
  async inspectSubtitle({ title = '', year = '', genres = [], intro = '', subtitlePath = '', subtitleText = '', subtitleExt = '.srt' } = {}) {
    let buf = null;
    let ext = subtitleExt || '.srt';
    if (subtitlePath) {
      ext = path.extname(subtitlePath) || ext;
      buf = await fs.promises.readFile(subtitlePath);
    } else if (subtitleText) {
      buf = Buffer.from(String(subtitleText), 'utf8');
    }
    if (!buf) throw new Error('当前影片没有外挂字幕文件可供抽检');
    const lines = extractDialogueLines(buf, ext, 25);
    if (!lines.length) throw new Error('字幕文件中没有读到对白内容');
    const sys = '你是字幕质检员。根据影片信息和字幕的前 25 条对白，判断字幕质量：verdict 取 "ok"（自然准确）、"machine"（明显机翻/生硬）、"wrong_language"（语言与影片/台词明显不符，例如中文片配纯英文字幕且用户需要中文）、"mismatch"（内容与本片无关或错片）。只输出 JSON：{"verdict":"ok|machine|wrong_language|mismatch","summary":"简明中文结论（60字内）","issues":["具体问题"]}。';
    const user = `影片：${title || '未知'}${year ? `（${year}）` : ''}\n类型：${Array.isArray(genres) && genres.length ? genres.join('、') : '未知'}\n简介：${String(intro || '').slice(0, 300) || '（无）'}\n字幕前 ${lines.length} 条对白：\n${lines.map((l, i) => `${i + 1}. ${l}`).join('\n')}`;
    const r = await this.complete([{ role: 'system', content: sys }, { role: 'user', content: user }], { temperature: 0.1, maxTokens: 400, timeoutMs: 120000 });
    let obj;
    try { obj = extractJson(r.content); } catch (_) { throw new Error('AI 字幕抽检结果无法解析'); }
    const verdicts = ['ok', 'machine', 'wrong_language', 'mismatch'];
    const verdict = verdicts.includes(obj.verdict) ? obj.verdict : 'ok';
    const issues = Array.isArray(obj.issues) ? obj.issues.map((x) => String(x).slice(0, 120)).slice(0, 6) : [];
    return {
      verdict,
      verdictLabel: ({ ok: '质量良好', machine: '疑似机翻', wrong_language: '语言存疑', mismatch: '疑似错片' })[verdict],
      summary: String(obj.summary || '').replace(/\s+/g, ' ').trim().slice(0, 200) || 'AI 已完成抽检',
      issues,
      linesChecked: lines.length,
      checkedAt: nowIso(),
    };
  }

  /**
   * 5) Timeline-preserving batch AI subtitle translation for obscure/foreign films.
   *    - Batches 20~30 cues with 3~5 prior translated lines + film title/intro as context.
   *    - Explicitly numbers every cue index (`1..N`) and strictly verifies completeness.
   *    - Automatically splits/retries failing batches down to single cues, guaranteeing 100% cue count
   *      and zero startMs/endMs drift.
   *    - Modes: 'target-only' (default, pure target language) or 'bilingual' (translated + original).
   */
  async translateSubtitleCues({
    cues = [],
    targetLang = 'zh-CN',
    sourceLang = 'auto',
    mode = 'target-only',
    title = '',
    intro = '',
    batchSize = 25,
    onProgress = null,
    signal = null,
  } = {}) {
    if (!Array.isArray(cues) || !cues.length) {
      throw new Error('字幕条目为空，无法翻译');
    }
    const targetNames = {
      'zh-CN': '简体中文',
      'zh-TW': '繁體中文',
      en: 'English',
      ja: '日本語',
      ko: '한국어',
    };
    const targetName = targetNames[targetLang] || '简体中文';
    const cleanBatchSize = Math.max(1, Math.min(30, Number(batchSize) || 25));
    const bilingual = mode === 'bilingual';

    const parseBatchTranslations = (rawContent, expectedCount) => {
      let obj;
      try { obj = extractJson(rawContent); } catch (_) { return null; }
      const map = new Map();
      const arr = Array.isArray(obj) ? obj : (Array.isArray(obj?.items) ? obj.items : (Array.isArray(obj?.translations) ? obj.translations : null));
      if (arr) {
        for (let k = 0; k < arr.length; k += 1) {
          const item = arr[k];
          if (typeof item === 'string') {
            map.set(k + 1, item.trim());
          } else if (item && typeof item === 'object') {
            const idx = Number(item.i ?? item.index ?? item.id ?? (k + 1));
            const txt = String(item.t ?? item.text ?? item.translation ?? '').trim();
            if (Number.isInteger(idx) && idx >= 1 && idx <= expectedCount && txt) {
              map.set(idx, txt);
            }
          }
        }
      } else if (obj && typeof obj === 'object') {
        for (const [k, v] of Object.entries(obj)) {
          const idx = Number(k);
          if (Number.isInteger(idx) && idx >= 1 && idx <= expectedCount && typeof v === 'string' && v.trim()) {
            map.set(idx, v.trim());
          }
        }
      }
      if (map.size !== expectedCount) return null;
      const ordered = [];
      for (let i = 1; i <= expectedCount; i += 1) {
        const val = map.get(i);
        if (!val) return null;
        ordered.push(val);
      }
      return ordered;
    };

    const translateSlice = async (slice, prevContext, attempt = 0) => {
      if (signal && signal.aborted) throw new Error('用户已取消翻译');
      const sys = [
        `你是专业影视字幕翻译。请把下面带编号的 ${slice.length} 条影视对白准确、自然地翻译为${targetName}。`,
        '硬性要求：',
        `1. 必须严格返回恰好 ${slice.length} 条，编号从 1 到 ${slice.length} 一一对应，绝不能合并、拆分、漏翻或串行。`,
        '2. 只输出纯 JSON 对象：{"items":[{"i":1,"t":"译文"},...]}，不要输出解释或多余文字。',
        '3. 译文保留原意和口语风格，多行对白可用 \\n 分隔，不要包含时间戳。',
      ].join('\n');
      const ctxLines = prevContext.slice(-5).map((line, i) => `前文${i + 1}: ${line}`).join('\n');
      const numbered = slice.map((c, idx) => `${idx + 1}. ${stripMarkup(c.text).replace(/\r?\n/g, ' \\n ')}`).join('\n');
      const user = [
        title ? `影片：${title}` : '',
        intro ? `简介：${String(intro).slice(0, 260)}` : '',
        sourceLang && sourceLang !== 'auto' ? `源语言：${sourceLang}` : '',
        ctxLines ? `上文参考（仅供衔接，无需翻译）：\n${ctxLines}` : '',
        `待翻译对白（共 ${slice.length} 条）：\n${numbered}`,
      ].filter(Boolean).join('\n\n');

      try {
        const r = await this.complete(
          [{ role: 'system', content: sys }, { role: 'user', content: user }],
          { temperature: 0.15, maxTokens: Math.min(4096, Math.max(600, slice.length * 110)), timeoutMs: 120000 },
        );
        const parsed = parseBatchTranslations(r.content, slice.length);
        if (parsed && parsed.length === slice.length) return parsed;
      } catch (err) {
        if (signal && signal.aborted) throw err;
        // Fall through to retry / split logic
      }

      // Retry once at same size, then divide-and-conquer down to single cue so no cue is ever dropped
      if (attempt < 1) {
        return translateSlice(slice, prevContext, attempt + 1);
      }
      if (slice.length > 1) {
        const mid = Math.ceil(slice.length / 2);
        const left = await translateSlice(slice.slice(0, mid), prevContext, 0);
        const right = await translateSlice(slice.slice(mid), [...prevContext, ...left].slice(-5), 0);
        return [...left, ...right];
      }
      // Single-cue last fallback: preserve original text so cue count & timestamps never drift
      fallbackCount += 1;
      return [stripMarkup(slice[0].text) || String(slice[0].text || '')];
    };

    const totalBatches = Math.ceil(cues.length / cleanBatchSize);
    const translatedCues = [];
    const rollingContext = [];
    let fallbackCount = 0;

    for (let b = 0; b < totalBatches; b += 1) {
      const start = b * cleanBatchSize;
      const slice = cues.slice(start, start + cleanBatchSize);
      const texts = await translateSlice(slice, rollingContext, 0);
      for (let k = 0; k < slice.length; k += 1) {
        const orig = slice[k];
        const cleanOrig = stripMarkup(orig.text).trim();
        const tr = String(texts[k] || '').replace(/\\n/g, '\n').trim() || cleanOrig;
        const finalText = bilingual && cleanOrig && tr !== cleanOrig ? `${tr}\n${cleanOrig}` : tr;
        translatedCues.push({
          startMs: orig.startMs,
          endMs: orig.endMs,
          text: finalText,
        });
        rollingContext.push(tr.replace(/\n/g, ' '));
        if (rollingContext.length > 5) rollingContext.shift();
      }
      if (typeof onProgress === 'function') {
        try {
          onProgress({ done: translatedCues.length, total: cues.length, batch: b + 1, totalBatches });
        } catch (_) { /* ignore */ }
      }
    }

    return {
      cues: translatedCues,
      total: translatedCues.length,
      fallbackCount,
      targetLang,
      mode: bilingual ? 'bilingual' : 'target-only',
    };
  }
}

module.exports = {
  AiService,
  AI_PROVIDERS,
  defaultAiConfig,
  normalizeAiConfig,
  publicAiConfig,
  findProvider,
  extractJson,
  extractDialogueLines,
};

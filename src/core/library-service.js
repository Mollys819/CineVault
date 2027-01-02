'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const {
  sleep, ensureDirSync, ensureDir, atomicWriteFile, atomicWriteJsonSync, readJsonSync,
  sha1Hex, round, nowIso, formatDuration, isImageBuffer, safeKey,
} = require('./util');
const { parseFilename, isVideoFile, isSampleOrTrailer, isNonMovieMediaName } = require('./filename-parser');
const { DoubanClient, scoreDoubanCandidate } = require('./douban');
const { ImdbClient, toImdbMeta } = require('./imdb');
const { ThunderClient } = require('./thunder-subtitle');
const { TmdbClient, normalizeTmdbLang } = require('./tmdb');
const { AssrtClient } = require('./assrt-client');
const { OmdbClient } = require('./omdb');
const { TvmazeClient } = require('./tvmaze');
const { OpenSubtitlesClient, computeOpenSubtitlesHash } = require('./opensubtitles');
const { SubdlClient } = require('./subdl');
const { SubSourceClient } = require('./subsource');
const { computeCid } = require('./subtitle-hash');
const {
  detectAndDecode, parseSubtitle, rewriteSubtitle, toVtt, mediaEndMs, serializeSrt, generateOpaqueMaskAss,
} = require('./subtitle-codec');
const {
  detectSubtitleFileLang, detectLangFromText, normalizeTargetLang, matchTargetLang,
  subtitleFileLangTag, langLabel, iso639_2FromLang,
} = require('./subtitle-lang');
const { convertSubtitleTraditionalToSimplified } = require('./chinese-convert');
const { isZipBuffer, pickBestSubtitleFromZip } = require('./zip-safe');
const {
  REGION_PRESETS, METADATA_PROVIDERS_CATALOG, SUBTITLE_PROVIDERS_CATALOG, COMPLIANCE_ATTRIBUTIONS,
  normalizeProviderSettings, applyRegionPreset, ProviderCircuitBreaker,
} = require('./provider-manager');
const { getReleaseNotes, shouldShowWhatsNew } = require('./release-notes');
const {
  extractAudioEnvelope, computeAlignmentFromEnvelope, alignCuesToVideo, FAST_SEEK_MIN_DURATION_SEC,
} = require('./audio-align');
const {
  SUB_PROBE_VERSION, probeMedia, detectPlayers, launchPlayer, extractEmbeddedSubtitle,
  checkRemuxSafety, backupVideoPathFor, remuxVideoSubtitles, restoreOriginalVideo,
} = require('./media');
const { HttpClient } = require('./http-client');
const { AiService, normalizeAiConfig, publicAiConfig } = require('./ai-service');
const { normalizeUpdateMirror } = require('./updater');

const SUB_EXTS = ['srt', 'ass', 'ssa'];
const ALL_LOCAL_SUB_EXTS = ['srt', 'ass', 'ssa', 'vtt'];
const UI_LANGS = ['auto', 'zh-CN', 'zh-TW', 'en'];
const META_LANGS = ['zh-CN', 'zh-TW', 'en', 'ja', 'auto'];
const SUBTITLE_LANGS = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko', 'any'];
const DOWNLOAD_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const AUTO_ACCEPT_SCORE = 0.42;
const AUTO_ACCEPT_TITLE_SIM = 0.40;

function normUiLang(v) { return UI_LANGS.includes(v) ? v : 'auto'; }
function normMetaLang(v) { return META_LANGS.includes(v) ? v : 'zh-CN'; }
function normSubtitleLang(v) { return SUBTITLE_LANGS.includes(v) ? v : normalizeTargetLang(v || 'zh-CN'); }
function isLangMatch(langCode, targetLang, opts = undefined) {
  return Boolean(matchTargetLang(langCode, targetLang, opts).matches);
}
function isCircuitOutageError(err) {
  if (!err) return false;
  if (err.doubanBlocked || err.code === 'DOUBAN_BLOCKED') return true;
  const status = Number(err.status || err.statusCode || (err.cause && (err.cause.status || err.cause.statusCode)) || 0);
  if (status === 401 || status === 403 || status === 429 || status >= 500) return true;
  const code = String(err.code || (err.cause && err.cause.code) || '').toUpperCase();
  if ([
    'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH',
    'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'ABORT_ERR',
  ].includes(code) || err.name === 'AbortError') {
    return true;
  }
  const msg = String(err.message || '');
  return /DOUBAN_BLOCKED|HTTP\s*(?:401|403|429|5\d\d)|请求超时|连接超时|超时（|timeout|timed out|风控|限流|rate\s*limit|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up/i.test(msg);
}

// ---- multi-level smart scanning ----
// Level 1: look for these (exact-name, case-insensitive) shallow directories; "电影" wins.
const MOVIE_DIR_NAMES = ['电影', 'movies', 'movie', 'films', 'film', '影视', '影片'];
const SHALLOW_IGNORE_DIRS = /^(?:System Volume Information|\$RECYCLE\.BIN|Windows|Program Files(?: \(x86\))?|Library|Applications|node_modules|\$Windows\.~BT|Recovery|PerfLogs|ProgramData)$/i;
// Level 2 (full fallback): camera / phone media directories that never hold movies.
const MEDIA_SKIP_DIRS = /^(?:DCIM|Blackmagic cam|Camera|Cameras|Screenshots?|Screen ?Recordings?|ScreenRecorder|Recordings?|Voice ?Memos?|vivo(?:\s.*)?|HUAWEI(?:\s.*)?|Xiaomi|Redmi|OPPO|Samsung|HONOR|OnePlus|iPhone|iPad|Pixel|realme|MEIZU|魅族|华为|小米|荣耀|录像|录音|手机相册|照片|相册)$/i;
const SCAN_MODES = ['smart', 'full'];
const ALIGN_MODES = ['standard', 'subtitle-only'];
const PIPELINE_STAGES = [
  { key: 'scan', index: 1, label: '1/3 扫描目录' },
  { key: 'scrape', index: 2, label: '2/3 刮削海报' },
  { key: 'align', index: 3, label: '3/3 配字幕与对轴' },
];

function normScanMode(mode) {
  return mode === 'full' ? 'full' : 'smart';
}

function normAlignMode(mode) {
  return mode === 'subtitle-only' || mode === 'subtitleOnly' || mode === 'fast' || mode === 'subtitle'
    ? 'subtitle-only'
    : 'standard';
}

const LIBRARY_VIEW_MODES = ['shelf', 'grid'];
function normLibraryViewMode(mode) {
  return mode === 'grid' ? 'grid' : 'shelf';
}

// Only safe player ids (e.g. iina, vlc, mpv, potplayer, mpc-hc, movist-pro, default, custom) are persisted.
function normExternalPlayerId(v) {
  if (typeof v !== 'string') return '';
  const s = v.trim().toLowerCase();
  if (!s || s.length > 40) return '';
  return /^[a-z0-9][a-z0-9_-]*$/.test(s) ? s : '';
}

function pathUnder(p, rootDir) {
  const norm = (x) => (process.platform === 'win32' ? String(x).toLowerCase() : String(x));
  const pn = norm(p);
  const rn = norm(rootDir);
  if (pn === rn) return true;
  const prefix = rn.endsWith(path.sep) ? rn : rn + path.sep;
  return pn.startsWith(prefix);
}

function isCameraClipMovie(movie) {
  if (!movie) return false;
  return Boolean(movie.isLikelyCameraClip) || isNonMovieMediaName(movie.filename || path.basename(movie.path || ''));
}

function fmtSigned(sec, digits = 2) {
  const v = Math.abs(sec) < 0.5 * 10 ** (-digits) ? 0 : sec;
  return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}`;
}

function fmtBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '未知';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n; let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(i >= 3 ? 2 : v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function backupFileName(filePath, suffix = '.bak') {
  const base = `${filePath}${suffix}`;
  if (!fs.existsSync(base)) return base;
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
  let candidate = `${base}.${stamp}`;
  let i = 1;
  while (fs.existsSync(candidate)) { candidate = `${base}.${stamp}-${i}`; i += 1; }
  return candidate;
}

class LibraryService {
  constructor(options = {}) {
    if (!options.dataDir) throw new Error('LibraryService 需要 dataDir');
    this.dataDir = path.resolve(options.dataDir);
    this.ffmpegPath = options.ffmpegPath || null;
    this.emit = typeof options.emit === 'function' ? options.emit : () => {};
    this.platform = options.platform || process.platform;
    this.minSizeBytes = Number.isFinite(options.minSizeBytes) ? options.minSizeBytes : 50 * 1024 * 1024;
    this.alignOptions = options.alignOptions || {};
    this._options = options;
    this.libraryPath = path.join(this.dataDir, 'library.json');
    this.configPath = path.join(this.dataDir, 'config.json');
    this.scanJobPath = path.join(this.dataDir, 'scan-job.json');
    this.scrapeJobPath = path.join(this.dataDir, 'scrape-job.json');
    this.alignJobPath = path.join(this.dataDir, 'align-job.json');
    this.pipelineJobPath = path.join(this.dataDir, 'pipeline-job.json');
    this.coverDir = path.join(this.dataDir, 'covers');
    this.cacheDir = path.join(this.dataDir, 'cache');
    this.subtitleFallbackDir = path.join(this.dataDir, 'subtitles');
    this.library = { version: 1, movies: {} };
    this.config = {
      folders: [],
      tmdbKey: '',
      assrtToken: '',
      omdbKey: '',
      openSubtitlesKey: '',
      openSubtitlesUser: '',
      openSubtitlesPass: '',
      subdlKey: '',
      subsourceKey: '',
      alignMode: 'standard',
      autoCheckUpdates: true,
      updateMirror: '',
      uiLang: 'auto',
      metaLang: 'zh-CN',
      subtitleLang: 'zh-CN',
      regionPreset: 'cn',
      providers: normalizeProviderSettings({}, 'cn'),
      opaqueMaskMode: false,
      autoAiTranslateFallback: false,
      externalPlayerPath: '',
      externalPlayerId: '',
      libraryViewMode: 'shelf',
      lastSeenWhatsNewVersion: '',
      alwaysShowWhatsNew: false,
      ai: normalizeAiConfig(null),
    };
    this.ai = null;
    this.circuitBreaker = new ProviderCircuitBreaker();
    this.scanJob = null;
    this.scrapeJob = null;
    this.alignJob = null;
    this.pipelineJob = null;
    this.lastScan = null;
    this.lastScrape = null;
    this.lastAlign = null;
    this.lastPipeline = null;
    this._scanPromise = null;
    this._scrapePromise = null;
    this._alignPromise = null;
    this._pipelinePromise = null;
    this._envCache = new Map();
    this._initialized = false;
    // Generation counter: bumped by clearLibrary() so in-flight async loops abort and never re-write old records.
    this._gen = 0;
    this._cleared = false;
    this.doubanBlockedUntil = 0;
  }

  init() {
    if (this._initialized) return this;
    ensureDirSync(this.dataDir);
    ensureDirSync(this.coverDir);
    ensureDirSync(this.cacheDir);
    ensureDirSync(this.subtitleFallbackDir);

    const cfg = readJsonSync(this.configPath, null);
    if (cfg && typeof cfg === 'object') {
      let safeMirror = '';
      try { safeMirror = normalizeUpdateMirror(cfg.updateMirror); } catch (_) { safeMirror = ''; }
      const regionPreset = ['cn', 'global', 'custom'].includes(cfg.regionPreset) ? cfg.regionPreset : 'cn';
      this.config = {
        folders: Array.isArray(cfg.folders) ? cfg.folders.filter((f) => f && f.path) : [],
        tmdbKey: typeof cfg.tmdbKey === 'string' ? cfg.tmdbKey : '',
        assrtToken: typeof cfg.assrtToken === 'string' ? cfg.assrtToken : '',
        omdbKey: typeof cfg.omdbKey === 'string' ? cfg.omdbKey : '',
        openSubtitlesKey: typeof cfg.openSubtitlesKey === 'string' ? cfg.openSubtitlesKey : '',
        openSubtitlesUser: typeof cfg.openSubtitlesUser === 'string' ? cfg.openSubtitlesUser : '',
        openSubtitlesPass: typeof cfg.openSubtitlesPass === 'string' ? cfg.openSubtitlesPass : '',
        subdlKey: typeof cfg.subdlKey === 'string' ? cfg.subdlKey : '',
        subsourceKey: typeof cfg.subsourceKey === 'string' ? cfg.subsourceKey : '',
        alignMode: normAlignMode(cfg.alignMode),
        autoCheckUpdates: cfg.autoCheckUpdates === undefined ? true : Boolean(cfg.autoCheckUpdates),
        updateMirror: safeMirror,
        uiLang: normUiLang(cfg.uiLang),
        metaLang: normMetaLang(cfg.metaLang),
        subtitleLang: normSubtitleLang(cfg.subtitleLang),
        regionPreset,
        providers: normalizeProviderSettings(cfg.providers || {}, regionPreset),
        opaqueMaskMode: Boolean(cfg.opaqueMaskMode),
        autoAiTranslateFallback: Boolean(cfg.autoAiTranslateFallback),
        externalPlayerPath: typeof cfg.externalPlayerPath === 'string' ? cfg.externalPlayerPath.trim() : '',
        externalPlayerId: normExternalPlayerId(cfg.externalPlayerId),
        libraryViewMode: normLibraryViewMode(cfg.libraryViewMode),
        lastSeenWhatsNewVersion: typeof cfg.lastSeenWhatsNewVersion === 'string' ? cfg.lastSeenWhatsNewVersion.trim() : '',
        alwaysShowWhatsNew: Boolean(cfg.alwaysShowWhatsNew),
        ai: normalizeAiConfig(cfg.ai),
      };
    }
    const lib = readJsonSync(this.libraryPath, null);
    if (lib && typeof lib === 'object' && lib.movies && typeof lib.movies === 'object') {
      this.library = { version: 1, movies: lib.movies };
    }
    // Jobs interrupted by quitting become resumable paused jobs.
    for (const movie of Object.values(this.library.movies)) {
      if (movie.status === 'scraping') { movie.status = movie.meta ? 'ready' : 'scanned'; }
    }

    const opts = this._options;
    this.httpClient = opts.httpClient || new HttpClient({ fetchImpl: opts.fetchImpl || undefined });
    const doubanMinInterval = opts.doubanMinIntervalMs ?? 2200;
    this.douban = opts.douban || new DoubanClient({
      cacheDir: this.cacheDir,
      minIntervalMs: doubanMinInterval,
      jitterMs: opts.doubanJitterMs !== undefined ? opts.doubanJitterMs : (doubanMinInterval > 0 ? 1000 : 0),
      fetchImpl: opts.fetchImpl || undefined,
    });
    this.imdb = opts.imdb || new ImdbClient({ fetchImpl: opts.fetchImpl || undefined });
    this.omdb = opts.omdb || new OmdbClient({
      apiKey: this.config.omdbKey,
      timeoutMs: this.config.providers.timeoutMs,
      fetchImpl: opts.fetchImpl || undefined,
    });
    this.tvmaze = opts.tvmaze || new TvmazeClient({
      timeoutMs: this.config.providers.timeoutMs,
      fetchImpl: opts.fetchImpl || undefined,
    });
    this.ai = opts.aiService || new AiService({
      dataDir: this.dataDir,
      fetchImpl: opts.fetchImpl || undefined,
      emit: (type, payload) => this.emit(type, payload),
      getConfig: () => this.config.ai,
      saveConfig: (aiCfg) => { this.config.ai = aiCfg; this._saveConfig(); this.emit('config:updated', this._publicConfig()); },
      idleMs: opts.aiIdleMs,
      readyTimeoutMs: opts.aiReadyTimeoutMs,
      llamaManager: opts.llamaManager || null,
      downloader: opts.aiDownloader || null,
      installRuntimeFn: opts.aiInstallRuntimeFn || undefined,
      detectOllamaFn: opts.aiDetectOllamaFn || undefined,
      pullOllamaFn: opts.aiPullOllamaFn || undefined,
      hardwareDeps: opts.aiHardwareDeps || null,
      spawnImpl: opts.spawnImpl || undefined,
      platform: this.platform,
    });
    this.thunder = opts.thunder || new ThunderClient({ fetchImpl: opts.fetchImpl || undefined, minDelayMs: opts.thunderMinDelayMs ?? 120 });
    this.tmdb = opts.tmdb || new TmdbClient({
      apiKey: this.config.tmdbKey,
      language: normalizeTmdbLang(this.config.metaLang),
      timeoutMs: this.config.providers.timeoutMs,
      fetchImpl: opts.fetchImpl || undefined,
    });
    this.assrt = opts.assrt || new AssrtClient({ token: this.config.assrtToken, fetchImpl: opts.fetchImpl || undefined });
    this.opensubtitles = opts.opensubtitles || new OpenSubtitlesClient({
      apiKey: this.config.openSubtitlesKey,
      username: this.config.openSubtitlesUser,
      password: this.config.openSubtitlesPass,
      timeoutMs: this.config.providers.timeoutMs,
      fetchImpl: opts.fetchImpl || undefined,
    });
    this.subdl = opts.subdl || new SubdlClient({
      apiKey: this.config.subdlKey,
      timeoutMs: this.config.providers.timeoutMs,
      fetchImpl: opts.fetchImpl || undefined,
    });
    this.subsource = opts.subsource || new SubSourceClient({
      apiKey: this.config.subsourceKey,
      timeoutMs: this.config.providers.timeoutMs,
      fetchImpl: opts.fetchImpl || undefined,
    });
    this._probe = opts.probeFn || ((ffmpeg, file) => probeMedia(ffmpeg, file));
    this._playerSpawn = opts.spawnImpl || undefined;

    this._restoreJobs();
    this._initialized = true;
    return this;
  }

  _restoreJobs() {
    const restore = (filePath, type) => {
      const job = readJsonSync(filePath, null);
      if (!job || !Array.isArray(job[type === 'scan' ? 'files' : 'queue'])) return null;
      if (job.status === 'running') {
        job.status = 'paused';
        job.paused = true;
        job.interrupted = true;
        job.updatedAt = nowIso();
        atomicWriteJsonSync(filePath, job);
      }
      if (job.status !== 'paused') return null;
      job.paused = true;
      // The in-flight item was already counted in `processed` and saved before pausing;
      // resume from there so a restarted app never redoes (or double-counts) that item.
      const items = job[type === 'scan' ? 'files' : 'queue'];
      if (Array.isArray(items)) {
        job.index = Math.min(Math.max(Number(job.index) || 0, Number(job.processed) || 0), items.length);
      }
      return job;
    };
    this.scanJob = restore(this.scanJobPath, 'scan');
    this.scrapeJob = restore(this.scrapeJobPath, 'scrape');
    this.alignJob = restore(this.alignJobPath, 'align');
    if (this.alignJob) {
      this.alignJob.mode = normAlignMode(this.alignJob.mode || this.config.alignMode);
      if (!this.alignJob.phase) this.alignJob.phase = 'align';
      if (!Number.isFinite(this.alignJob.downloadIndex)) this.alignJob.downloadIndex = 0;
      if (!Number.isFinite(this.alignJob.downloadTotal)) this.alignJob.downloadTotal = 0;
      if (!Number.isFinite(this.alignJob.downloaded)) this.alignJob.downloaded = 0;
      if (!Number.isFinite(this.alignJob.matched)) this.alignJob.matched = 0;
      if (!Array.isArray(this.alignJob.noneIds)) this.alignJob.noneIds = [];
      if (!Array.isArray(this.alignJob.failedIds)) this.alignJob.failedIds = [];
    }
    // One-click pipeline job (resumable after restart): queue/files live inside its stage snapshots.
    let pj = readJsonSync(this.pipelineJobPath, null);
    if (pj && typeof pj === 'object' && pj.type === 'pipeline') {
      if (pj.status === 'running') {
        pj.status = 'paused';
        pj.paused = true;
        pj.interrupted = true;
        pj.updatedAt = nowIso();
        atomicWriteJsonSync(this.pipelineJobPath, pj);
      }
      if (pj.status === 'paused') {
        pj.paused = true;
        pj.alignMode = normAlignMode(pj.alignMode || this.config.alignMode);
        this.pipelineJob = pj;
      }
    }
  }

  // ---------------------------------------------------------------- config / library

  /** Stop paused job loops promptly (call before discarding an instance, e.g. on app quit / in tests). */
  shutdown() {
    this._shutdown = true;
    this._envCache.clear();
    try { if (this.ai && this.ai.llama && this.ai.llama.running) this.ai.llama.stop('shutdown').catch(() => {}); } catch (_) { /* ignore */ }
  }

  _saveConfig() { atomicWriteJsonSync(this.configPath, this.config); }
  _saveLibrary() { atomicWriteJsonSync(this.libraryPath, this.library); }
  _saveScanJob() { if (this.scanJob) atomicWriteJsonSync(this.scanJobPath, this.scanJob); }
  _saveScrapeJob() { if (this.scrapeJob) atomicWriteJsonSync(this.scrapeJobPath, this.scrapeJob); }
  _saveAlignJob() { if (this.alignJob) atomicWriteJsonSync(this.alignJobPath, this.alignJob); }
  _savePipelineJob() { if (this.pipelineJob) atomicWriteJsonSync(this.pipelineJobPath, this.pipelineJob); }

  _publicJob(job) {
    if (!job) return null;
    if (job.type === 'pipeline') return JSON.parse(JSON.stringify(job));
    const { files, queue, roots, noneIds, failedIds, ...rest } = job;
    return JSON.parse(JSON.stringify(rest));
  }

  _publicConfig() {
    let version = '1.4.0';
    try { version = require('../../package.json').version; } catch (_) { /* ignore */ }
    const sanitizeCatalog = (list) => list.map(({ id, name, requiresKey, regions, attribution }) => ({
      id, name, requiresKey: Boolean(requiresKey), regions: regions || [], attribution: attribution || null,
    }));
    return {
      folders: this.config.folders.map((f) => ({ id: f.id, path: f.path, name: f.name, addedAt: f.addedAt, scanMode: normScanMode(f.scanMode) })),
      tmdbKeySet: Boolean(this.config.tmdbKey),
      assrtTokenSet: Boolean(this.config.assrtToken),
      omdbKeySet: Boolean(this.config.omdbKey),
      openSubtitlesKeySet: Boolean(this.config.openSubtitlesKey),
      openSubtitlesUserSet: Boolean(this.config.openSubtitlesUser),
      openSubtitlesPassSet: Boolean(this.config.openSubtitlesPass),
      subdlKeySet: Boolean(this.config.subdlKey),
      subsourceKeySet: Boolean(this.config.subsourceKey),
      alignMode: normAlignMode(this.config.alignMode),
      autoCheckUpdates: this.config.autoCheckUpdates !== false,
      updateMirror: this.config.updateMirror || '',
      uiLang: normUiLang(this.config.uiLang),
      metaLang: normMetaLang(this.config.metaLang),
      subtitleLang: normSubtitleLang(this.config.subtitleLang),
      regionPreset: this.config.regionPreset || 'cn',
      providers: normalizeProviderSettings(this.config.providers || {}, this.config.regionPreset || 'cn'),
      providerCatalog: {
        metadata: sanitizeCatalog(METADATA_PROVIDERS_CATALOG),
        subtitle: sanitizeCatalog(SUBTITLE_PROVIDERS_CATALOG),
        presets: REGION_PRESETS,
        attributions: COMPLIANCE_ATTRIBUTIONS,
      },
      providerCircuit: this.circuitBreaker ? this.circuitBreaker.snapshot() : {},
      opaqueMaskMode: Boolean(this.config.opaqueMaskMode),
      autoAiTranslateFallback: Boolean(this.config.autoAiTranslateFallback),
      externalPlayerPath: this.config.externalPlayerPath || '',
      externalPlayerId: normExternalPlayerId(this.config.externalPlayerId),
      libraryViewMode: normLibraryViewMode(this.config.libraryViewMode),
      detectedPlayers: detectPlayers(this.platform, {
        env: this._options.env || process.env,
        home: this._options.home,
        customPlayerPath: this.config.externalPlayerPath || '',
      }).map((p) => ({
        id: p.id,
        label: p.label,
        command: p.command,
        supportsSubCli: p.supportsSubCli !== false,
      })),
      lastSeenWhatsNewVersion: this.config.lastSeenWhatsNewVersion || '',
      alwaysShowWhatsNew: Boolean(this.config.alwaysShowWhatsNew),
      imdbFallback: true,
      doubanBlockedUntil: this._doubanBlockedUntil(),
      ai: publicAiConfig(this.config.ai),
      dataDir: this.dataDir,
      coverDir: this.coverDir,
      ffmpegPath: this.ffmpegPath,
      ffmpegFound: Boolean(this.ffmpegPath && fs.existsSync(this.ffmpegPath)),
      minSizeBytes: this.minSizeBytes,
      version,
      platform: this.platform,
    };
  }

  _doubanBlockedUntil() {
    const until = (this.douban && Number(this.douban.blockedUntil)) || 0;
    return until > Date.now() ? until : 0;
  }

  getConfig() { return this._publicConfig(); }

  getReleaseNotes(locale = null) {
    const loc = locale || (this.config.uiLang && this.config.uiLang !== 'auto' ? this.config.uiLang : 'zh-CN');
    return getReleaseNotes(loc);
  }

  getWhatsNewState(locale = null) {
    const pub = this._publicConfig();
    const notes = this.getReleaseNotes(locale);
    const shouldShow = shouldShowWhatsNew({
      currentVersion: pub.version,
      lastSeenWhatsNewVersion: pub.lastSeenWhatsNewVersion,
      alwaysShowWhatsNew: pub.alwaysShowWhatsNew,
    });
    return {
      version: pub.version,
      shouldShow,
      lastSeenWhatsNewVersion: pub.lastSeenWhatsNewVersion,
      alwaysShowWhatsNew: pub.alwaysShowWhatsNew,
      notes,
    };
  }

  getJobsStatus() {
    const pick = (job, last) => (job ? this._publicJob(job) : (last ? { ...last } : { status: 'idle' }));
    return {
      scan: pick(this.scanJob, this.lastScan),
      scrape: pick(this.scrapeJob, this.lastScrape),
      align: pick(this.alignJob, this.lastAlign),
      pipeline: pick(this.pipelineJob, this.lastPipeline),
      doubanBlockedUntil: this._doubanBlockedUntil(),
    };
  }

  updateSettings({
    tmdbKey, assrtToken, clearTmdbKey = false, clearAssrtToken = false,
    omdbKey, clearOmdbKey = false,
    openSubtitlesKey, clearOpenSubtitlesKey = false,
    openSubtitlesUser, clearOpenSubtitlesUser = false,
    openSubtitlesPass, clearOpenSubtitlesPass = false,
    subdlKey, clearSubdlKey = false,
    subsourceKey, clearSubsourceKey = false,
    alignMode = undefined, autoCheckUpdates = undefined, updateMirror = undefined,
    uiLang = undefined, metaLang = undefined, subtitleLang = undefined,
    regionPreset = undefined, providers = undefined,
    opaqueMaskMode = undefined, autoAiTranslateFallback = undefined,
    externalPlayerPath = undefined, clearExternalPlayerPath = false, externalPlayerId = undefined,
    libraryViewMode = undefined,
    lastSeenWhatsNewVersion = undefined, alwaysShowWhatsNew = undefined,
  } = {}) {
    if (!clearExternalPlayerPath && typeof externalPlayerPath === 'string') {
      const trimmedPlayer = externalPlayerPath.trim();
      if (trimmedPlayer && /\.(bat|cmd)$/i.test(trimmedPlayer)) {
        throw new Error('不支持选择 .bat / .cmd 批处理脚本作为外部播放器，请直接选择播放器本体 .exe 可执行文件');
      }
    }
    if (clearTmdbKey) this.config.tmdbKey = '';
    else if (typeof tmdbKey === 'string' && tmdbKey.trim()) this.config.tmdbKey = tmdbKey.trim();
    if (clearAssrtToken) this.config.assrtToken = '';
    else if (typeof assrtToken === 'string' && assrtToken.trim()) this.config.assrtToken = assrtToken.trim();
    if (clearOmdbKey) this.config.omdbKey = '';
    else if (typeof omdbKey === 'string' && omdbKey.trim()) this.config.omdbKey = omdbKey.trim();
    if (clearOpenSubtitlesKey) this.config.openSubtitlesKey = '';
    else if (typeof openSubtitlesKey === 'string' && openSubtitlesKey.trim()) this.config.openSubtitlesKey = openSubtitlesKey.trim();
    if (clearOpenSubtitlesUser) this.config.openSubtitlesUser = '';
    else if (typeof openSubtitlesUser === 'string' && openSubtitlesUser.trim()) this.config.openSubtitlesUser = openSubtitlesUser.trim();
    if (clearOpenSubtitlesPass) this.config.openSubtitlesPass = '';
    else if (typeof openSubtitlesPass === 'string' && openSubtitlesPass.trim()) this.config.openSubtitlesPass = openSubtitlesPass.trim();
    if (clearSubdlKey) this.config.subdlKey = '';
    else if (typeof subdlKey === 'string' && subdlKey.trim()) this.config.subdlKey = subdlKey.trim();
    if (clearSubsourceKey) this.config.subsourceKey = '';
    else if (typeof subsourceKey === 'string' && subsourceKey.trim()) this.config.subsourceKey = subsourceKey.trim();

    if (alignMode !== undefined && alignMode !== null && alignMode !== '') {
      this.config.alignMode = normAlignMode(alignMode);
    }
    if (autoCheckUpdates !== undefined && autoCheckUpdates !== null) {
      this.config.autoCheckUpdates = Boolean(autoCheckUpdates);
    }
    if (updateMirror !== undefined && updateMirror !== null) {
      this.config.updateMirror = normalizeUpdateMirror(updateMirror);
    }
    if (uiLang !== undefined && uiLang !== null && uiLang !== '') {
      this.config.uiLang = normUiLang(uiLang);
    }
    if (metaLang !== undefined && metaLang !== null && metaLang !== '') {
      this.config.metaLang = normMetaLang(metaLang);
    }
    const prevSubtitleLang = this.config.subtitleLang;
    if (subtitleLang !== undefined && subtitleLang !== null && subtitleLang !== '') {
      this.config.subtitleLang = normSubtitleLang(subtitleLang);
    }
    if (regionPreset !== undefined && regionPreset !== null && ['cn', 'global', 'custom'].includes(regionPreset)) {
      this.config.regionPreset = regionPreset;
      if ((regionPreset === 'cn' || regionPreset === 'global') && !providers) {
        this.config.providers = applyRegionPreset(regionPreset, this.config.providers || {});
      }
    }
    if (providers && typeof providers === 'object') {
      const targetPreset = regionPreset && ['cn', 'global', 'custom'].includes(regionPreset)
        ? regionPreset
        : (providers.regionPreset && ['cn', 'global', 'custom'].includes(providers.regionPreset) ? providers.regionPreset : 'custom');
      this.config.regionPreset = targetPreset;
      this.config.providers = normalizeProviderSettings({ ...(this.config.providers || {}), ...providers }, targetPreset);
    }
    if (opaqueMaskMode !== undefined && opaqueMaskMode !== null) {
      this.config.opaqueMaskMode = Boolean(opaqueMaskMode);
    }
    if (autoAiTranslateFallback !== undefined && autoAiTranslateFallback !== null) {
      this.config.autoAiTranslateFallback = Boolean(autoAiTranslateFallback);
    }
    if (clearExternalPlayerPath) {
      this.config.externalPlayerPath = '';
    } else if (typeof externalPlayerPath === 'string') {
      this.config.externalPlayerPath = externalPlayerPath.trim();
    }
    if (externalPlayerId !== undefined && externalPlayerId !== null) {
      this.config.externalPlayerId = normExternalPlayerId(externalPlayerId);
    }
    // A 'custom' preference is meaningless without a custom path — fall back to auto order.
    if (this.config.externalPlayerId === 'custom' && !this.config.externalPlayerPath) {
      this.config.externalPlayerId = '';
    }
    if (libraryViewMode !== undefined && libraryViewMode !== null && libraryViewMode !== '') {
      this.config.libraryViewMode = normLibraryViewMode(libraryViewMode);
    }
    if (typeof lastSeenWhatsNewVersion === 'string') {
      this.config.lastSeenWhatsNewVersion = lastSeenWhatsNewVersion.trim();
    }
    if (alwaysShowWhatsNew !== undefined && alwaysShowWhatsNew !== null) {
      this.config.alwaysShowWhatsNew = Boolean(alwaysShowWhatsNew);
    }

    this._saveConfig();
    if (this.tmdb) {
      this.tmdb.apiKey = this.config.tmdbKey;
      this.tmdb.language = normalizeTmdbLang(this.config.metaLang);
      this.tmdb.timeoutMs = this.config.providers.timeoutMs;
    }
    if (this.assrt) this.assrt.token = this.config.assrtToken;
    if (this.omdb) {
      this.omdb.apiKey = this.config.omdbKey;
      this.omdb.timeoutMs = this.config.providers.timeoutMs;
    }
    if (this.tvmaze) this.tvmaze.timeoutMs = this.config.providers.timeoutMs;
    if (this.opensubtitles) {
      this.opensubtitles.apiKey = this.config.openSubtitlesKey;
      this.opensubtitles.username = this.config.openSubtitlesUser;
      this.opensubtitles.password = this.config.openSubtitlesPass;
      this.opensubtitles.jwtToken = '';
      this.opensubtitles.timeoutMs = this.config.providers.timeoutMs;
    }
    if (this.subdl) {
      this.subdl.apiKey = this.config.subdlKey;
      this.subdl.timeoutMs = this.config.providers.timeoutMs;
    }
    if (this.subsource) {
      this.subsource.apiKey = this.config.subsourceKey;
      this.subsource.timeoutMs = this.config.providers.timeoutMs;
    }
    if (prevSubtitleLang !== this.config.subtitleLang) {
      let moviesChanged = false;
      for (const m of this.listMovies()) {
        if (!m || !m.sub) continue;
        const sub = m.sub;
        const newMatch = sub.activeLang ? isLangMatch(sub.activeLang, this.config.subtitleLang) : false;
        if (sub.langMatchesTarget !== newMatch) {
          sub.langMatchesTarget = newMatch;
          moviesChanged = true;
        }
        if ((!sub.activePath || !sub.langMatchesTarget) && m.path && fs.existsSync(m.path)) {
          const detected = this._detectLocalSubtitles(m.path);
          sub.externalSubtitles = detected;
          const matchingExt = detected.find((e) => e && e.langCode && isLangMatch(e.langCode, this.config.subtitleLang));
          if (matchingExt && matchingExt.path !== sub.activePath) {
            sub.activePath = matchingExt.path;
            sub.ext = matchingExt.ext || path.extname(matchingExt.path).slice(1).toLowerCase() || 'srt';
            sub.activeLang = matchingExt.langCode;
            sub.activeLangLabel = langLabel(matchingExt.langCode);
            sub.langMatchesTarget = true;
            sub.isOpaqueMask = Boolean(matchingExt.isOpaqueMask);
            sub.embeddedMatch = false;
            moviesChanged = true;
          }
        }
        if (!sub.activePath || !fs.existsSync(sub.activePath)) {
          const embSub = this._newSubFromEmbedded(m.subtitleStreams || [], sub.logs || [], this.config.subtitleLang);
          if (embSub) {
            m.sub = embSub;
            moviesChanged = true;
          } else if (sub.source === 'embedded' || sub.embeddedMatch) {
            m.sub = {
              ...sub,
              status: 'none',
              source: null,
              embeddedMatch: false,
              embeddedSubIndex: null,
              activePath: null,
              activeLang: 'und',
              activeLangLabel: langLabel('und'),
              langMatchesTarget: false,
              summary: '⚪ 缺字幕',
            };
            moviesChanged = true;
          }
        }
      }
      if (moviesChanged) {
        this._saveLibrary();
        this.emit('library:updated', { reason: 'subtitle-lang-changed' });
      }
    }
    const pub = this._publicConfig();
    this.emit('config:updated', pub);
    return pub;
  }

  async testProviderConnection(kind, providerId) {
    const id = String(providerId || '').trim().toLowerCase();
    const cbKey = `${kind === 'metadata' ? 'meta' : 'sub'}:${id}`;
    const t0 = Date.now();
    try {
      let out = null;
      if (kind === 'metadata') {
        if (id === 'douban') {
          const res = await this.douban.rematchSearch('Inception');
          out = { ok: true, providerId: id, latencyMs: Date.now() - t0, sample: `${(res || []).length} results` };
        } else if (id === 'imdb') {
          const res = await this.imdb.searchCandidates({ englishTitle: 'Inception', cleanTitle: 'Inception', queries: ['Inception'], year: '2010' });
          out = { ok: true, providerId: id, latencyMs: Date.now() - t0, sample: `${((res && res.candidates) || []).length} results` };
        } else if (id === 'tmdb') {
          out = { providerId: id, ...(await this.tmdb.testConnection()) };
        } else if (id === 'omdb') {
          out = { providerId: id, ...(await this.omdb.testConnection()) };
        } else if (id === 'tvmaze') {
          out = { providerId: id, ...(await this.tvmaze.testConnection()) };
        }
      } else if (kind === 'subtitle') {
        if (id === 'thunder') out = { providerId: id, ...(await this.thunder.testConnection()) };
        else if (id === 'assrt') out = { providerId: id, ...(await this.assrt.testConnection()) };
        else if (id === 'opensubtitles') out = { providerId: id, ...(await this.opensubtitles.testConnection()) };
        else if (id === 'subdl') out = { providerId: id, ...(await this.subdl.testConnection()) };
        else if (id === 'subsource') out = { providerId: id, ...(await this.subsource.testConnection()) };
      }
      if (!out) {
        return { ok: false, providerId: id, latencyMs: Date.now() - t0, error: `未知源：${kind}/${id}` };
      }
      if (out.ok && this.circuitBreaker) {
        this.circuitBreaker.recordSuccess(cbKey);
      }
      return out;
    } catch (err) {
      return { ok: false, providerId: id, latencyMs: Date.now() - t0, error: err.message };
    }
  }

  addFolder(dirPath, { scanMode = 'smart' } = {}) {
    const raw = String(dirPath || '').trim();
    if (!raw) throw new Error('目录路径为空');
    const abs = path.resolve(raw);
    let st;
    try { st = fs.statSync(abs); } catch (_) { throw new Error(`目录不存在或硬盘未连接：${abs}`); }
    if (!st.isDirectory()) throw new Error(`不是文件夹：${abs}`);
    const norm = (p) => (this.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
    if (this.config.folders.some((f) => norm(f.path) === norm(abs))) throw new Error('该目录已在影片库中');
    const folder = { id: safeKey(norm(abs), 10), path: abs, name: path.basename(abs) || abs, addedAt: nowIso(), scanMode: normScanMode(scanMode) };
    this.config.folders.push(folder);
    this._saveConfig();
    const pub = this._publicConfig();
    this.emit('config:updated', pub);
    return pub;
  }

  /** Toggle a folder's scan mode between 'smart' (prefer shallow 电影/Movies dir) and 'full'. */
  setFolderScanMode(folderId, scanMode) {
    if (!SCAN_MODES.includes(scanMode)) throw new Error(`不支持的扫描模式：${scanMode}`);
    if (folderId) {
      const folder = this.config.folders.find((f) => f.id === folderId);
      if (!folder) throw new Error('目录不存在');
      folder.scanMode = normScanMode(scanMode);
    } else {
      for (const f of this.config.folders) f.scanMode = normScanMode(scanMode);
    }
    this._saveConfig();
    const pub = this._publicConfig();
    this.emit('config:updated', pub);
    return pub;
  }

  removeFolder(folderId) {
    const idx = this.config.folders.findIndex((f) => f.id === folderId);
    if (idx < 0) throw new Error('目录不存在');
    const folder = this.config.folders[idx];
    this.config.folders.splice(idx, 1);
    this._saveConfig();
    let removed = 0;
    const rootPrefix = folder.path.endsWith(path.sep) ? folder.path : folder.path + path.sep;
    for (const movie of Object.values(this.library.movies)) {
      if (movie.folderId === folderId || movie.path === folder.path || movie.path.startsWith(rootPrefix)) {
        delete this.library.movies[movie.id];
        removed += 1;
      }
    }
    if (removed) { this._saveLibrary(); this.emit('library:updated', { reason: 'folder-removed' }); }
    const pub = this._publicConfig();
    this.emit('config:updated', pub);
    return { config: pub, removedMovies: removed };
  }

  listMovies() {
    return Object.values(this.library.movies).sort((a, b) => String(b.addedAt || '').localeCompare(String(a.addedAt || '')) || String(a.parsed?.cleanTitle || '').localeCompare(String(b.parsed?.cleanTitle || '')));
  }

  getMovie(id) {
    const m = this.library.movies[id];
    if (!m) throw new Error('影片不存在或已从影片库移除');
    return m;
  }

  // ---------------------------------------------------------------- scanning

  /**
   * Level 1: shallow lookup (root itself + 1~2 child levels, ignoring hidden / OS / dev dirs) for a
   * folder named 电影 / Movies / Movie / Films / 影视 (exact name, case-insensitive; "电影" wins).
   */
  async _findMovieDirs(root) {
    const rank = (name) => {
      const n = String(name || '').trim().toLowerCase();
      const i = MOVIE_DIR_NAMES.indexOf(n);
      return i < 0 ? 99 : i;
    };
    const hits = [];
    if (rank(path.basename(root)) < 99) {
      return [{ path: root, name: path.basename(root), depth: 0, rank: rank(path.basename(root)) }];
    }
    let visited = 0;
    const MAX_DIRS = 5000;
    const walk = async (dir, depth) => {
      if (visited > MAX_DIRS) return;
      visited += 1;
      let entries;
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (_) { return; }
      for (const ent of entries) {
        if (!ent.name || ent.name.startsWith('.') || ent.isSymbolicLink() || !ent.isDirectory()) continue;
        if (SHALLOW_IGNORE_DIRS.test(ent.name)) continue;
        const full = path.join(dir, ent.name);
        if (rank(ent.name) < 99) {
          hits.push({ path: full, name: ent.name, depth: depth + 1, rank: rank(ent.name) });
          continue; // do not descend into a movie dir to look for nested movie dirs
        }
        if (depth + 1 < 2) await walk(full, depth + 1);
      }
    };
    await walk(root, 0);
    hits.sort((a, b) => a.depth - b.depth || a.rank - b.rank || a.path.localeCompare(b.path));
    return hits;
  }

  /**
   * Multi-level enumeration:
   *  - smart: level 1 shallow lookup for 电影/Movies/... → scan ONLY those dirs (+ all their subdirs);
   *           level 2 fallback = full recursive walk that skips camera/phone media dirs & serial filenames.
   *  - full : forced full recursive walk (same camera/phone skip to protect the metadata quota).
   */
  async _enumerateFolder(root, { mode = 'smart' } = {}) {
    const wantMode = normScanMode(mode);
    const files = [];
    const errors = [];
    const skippedMediaDirs = [];
    const skippedCameraFiles = [];
    let markedCameraFiles = 0;
    const skipDirs = /^(sample|samples|trailers?|featurettes?|extras|behind the scenes|@eaDir|#recycle|\$RECYCLE\.BIN|System Volume Information|node_modules)$/i;
    const walk = async (dir, { skipMedia = false } = {}) => {
      let entries;
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (err) {
        errors.push(`${dir}: ${err.message}`);
        return;
      }
      for (const ent of entries) {
        if (!ent.name || ent.name.startsWith('.')) continue;
        const full = path.join(dir, ent.name);
        if (ent.isSymbolicLink()) continue;
        if (ent.isDirectory()) {
          if (skipDirs.test(ent.name)) continue;
          if (skipMedia && MEDIA_SKIP_DIRS.test(ent.name)) { skippedMediaDirs.push(full); continue; }
          await walk(full, { skipMedia });
        } else if (ent.isFile()) {
          if (!isVideoFile(ent.name) || isSampleOrTrailer(ent.name)) continue;
          const cameraName = isNonMovieMediaName(ent.name);
          if (skipMedia && cameraName) { skippedCameraFiles.push(full); continue; }
          try {
            const st = await fsp.stat(full);
            if (st.size < this.minSizeBytes) continue;
            const item = { path: full, size: st.size, mtimeMs: Math.round(st.mtimeMs) };
            if (cameraName) { item.isLikelyCameraClip = true; markedCameraFiles += 1; }
            files.push(item);
          } catch (_) { /* unreadable file: skip */ }
        }
      }
    };

    let scanLevel = 2;
    let detectedMovieDirs = [];
    let scannedRoots = [root];
    if (wantMode === 'smart') {
      const hits = await this._findMovieDirs(root);
      if (hits.length) {
        scanLevel = 1;
        detectedMovieDirs = hits.map((h) => h.path);
        scannedRoots = detectedMovieDirs.slice();
        for (const d of detectedMovieDirs) await walk(d, { skipMedia: false });
      } else {
        await walk(root, { skipMedia: true });
      }
    } else {
      await walk(root, { skipMedia: true });
    }
    files.sort((a, b) => a.path.localeCompare(b.path));
    return {
      files,
      errors,
      mode: wantMode,
      scanLevel,
      detectedMovieDirs,
      scannedRoots,
      skippedMediaDirs,
      skippedCameraFiles,
      markedCameraFiles,
    };
  }

  _detectLocalSubtitles(videoPath, targetLang = null) {
    const wantLang = normSubtitleLang(targetLang || this.config.subtitleLang || 'zh-CN');
    const dir = path.dirname(videoPath);
    const base = path.basename(videoPath, path.extname(videoPath));
    let entries;
    try { entries = fs.readdirSync(dir); } catch (_) { return []; }
    const esc = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Match `<base>.<optional-tags>.(srt|ass|ssa|vtt)` while ignoring `.bak` / `.disabled`
    const re = new RegExp(`^${esc}(?:\\.(.+))?\\.(srt|ass|ssa|vtt)$`, 'i');
    const cands = [];
    for (const name of entries) {
      if (/\.(bak|disabled|orig\.bak)$/i.test(name)) continue;
      const m = name.match(re);
      if (!m) continue;
      if (name === path.basename(videoPath)) continue;
      const fullPath = path.join(dir, name);
      const tag = String(m[1] || '').toLowerCase();
      const ext = m[2].toLowerCase();
      const detected = detectSubtitleFileLang(fullPath, tag);
      const langCode = detected.langCode || 'und';
      const matchesTarget = isLangMatch(langCode, wantLang);
      const isDefaultTag = /(?:^|\.)default(?:\.|$)/i.test(tag);
      let prio = 3;
      if (matchesTarget && isDefaultTag) prio = 0;
      else if (matchesTarget) prio = 1;
      else if (!tag && langCode === 'und') prio = 2;
      cands.push({
        path: fullPath,
        name,
        tag,
        ext,
        langCode,
        langLabel: langLabel(langCode),
        langSource: detected.source,
        matchesTarget,
        isDefaultTag,
        prio,
      });
    }
    cands.sort((a, b) => a.prio - b.prio || a.name.localeCompare(b.name));
    return cands;
  }

  _detectLocalSubtitle(videoPath, targetLang = null) {
    const all = this._detectLocalSubtitles(videoPath, targetLang);
    return all[0] || null;
  }

  _newSubFromLocal(local, existingLogs = [], allExternals = []) {
    const now = nowIso();
    const langCode = local.langCode || 'und';
    const lLabel = local.langLabel || langLabel(langCode);
    const targetLang = normSubtitleLang(this.config.subtitleLang || 'zh-CN');
    const matchesTarget = isLangMatch(langCode, targetLang);
    const langHint = langCode !== 'und' ? `（${lLabel}）` : '';
    const summary = matchesTarget || langCode === 'und'
      ? `⏳ 发现本地字幕${langHint}，等待检查对齐`
      : `⚠️ 本地字幕为${lLabel}，非目标语言（${langLabel(targetLang)}）`;
    return {
      status: 'unchecked',
      activePath: local.path,
      ext: local.ext,
      storage: 'video-dir',
      source: 'local',
      candidateKey: null,
      candidateLabel: `本地字幕 ${local.name}`,
      candidateName: local.name,
      languageText: langCode !== 'und' ? lLabel : '',
      activeLang: langCode,
      activeLangLabel: lLabel,
      langMatchesTarget: matchesTarget,
      externalSubtitles: Array.isArray(allExternals) ? allExternals : [local],
      hashMatch: false,
      encoding: null,
      downloadedAt: null,
      backupPath: null,
      origBackupPath: null,
      manualOffsetSec: 0,
      candidates: [],
      searchInfo: null,
      summary,
      logs: [{ at: now, action: 'scan', message: `发现本地外挂字幕：${local.name}${langHint}` }, ...existingLogs].slice(0, 40),
    };
  }

  _isEmbeddedStreamTargetMatch(stream, targetLang = null) {
    if (!stream) return false;
    const want = normSubtitleLang(targetLang || this.config.subtitleLang || 'zh-CN');
    return isLangMatch(stream.langCode, want, { acceptUnspecifiedChinese: true });
  }

  _findMatchingEmbeddedStream(streams, targetLang = null) {
    const list = Array.isArray(streams) ? streams : [];
    const matched = list.filter((s) => this._isEmbeddedStreamTargetMatch(s, targetLang));
    if (!matched.length) return null;
    // Prefer text tracks over bitmap tracks, and default tracks first within same kind.
    return matched.sort((a, b) => {
      const aText = (a.isText && !a.isBitmap) ? 1 : 0;
      const bText = (b.isText && !b.isBitmap) ? 1 : 0;
      if (bText !== aText) return bText - aText;
      return (b.isDefault ? 1 : 0) - (a.isDefault ? 1 : 0);
    })[0];
  }

  _hasMatchingEmbeddedSubtitle(movie, targetLang = null) {
    return Boolean(this._findMatchingEmbeddedStream(movie && movie.subtitleStreams, targetLang));
  }

  _newSubFromEmbedded(streams, existingLogs = [], targetLang = null) {
    const match = this._findMatchingEmbeddedStream(streams, targetLang);
    if (!match) return null;
    const now = nowIso();
    const label = match.langLabel || langLabel(match.langCode || 'und');
    return {
      status: 'matched',
      source: 'embedded',
      embeddedMatch: true,
      embeddedSubIndex: match.subIndex,
      activePath: null,
      activeLang: match.langCode || 'und',
      activeLangLabel: label,
      langMatchesTarget: true,
      externalSubtitles: [],
      summary: `🔵 内置轨道已匹配（#${match.subIndex} · ${label}）`,
      logs: [{ at: now, action: 'scan', message: `检测到匹配的内置字幕轨 #${match.subIndex}（${label}）` }, ...(existingLogs || [])].slice(0, 40),
    };
  }

  _computeSubtitleCoverage(movie) {
    const targetLang = normSubtitleLang(this.config.subtitleLang || 'zh-CN');
    const streams = Array.isArray(movie && movie.subtitleStreams) ? movie.subtitleStreams : [];
    const sub = (movie && movie.sub) || {};
    const matchedEmbeddedStreams = streams.filter((s) => this._isEmbeddedStreamTargetMatch(s, targetLang));
    const hasEmbeddedTargetLang = matchedEmbeddedStreams.length > 0;
    const wrongLangEmbedded = streams.filter((s) => !this._isEmbeddedStreamTargetMatch(s, targetLang));
    const hasWrongLangEmbedded = wrongLangEmbedded.length > 0;
    const hasDefaultWrongLangEmbedded = wrongLangEmbedded.some((s) => s.isDefault);
    const hasActiveSub = Boolean(sub.activePath && fs.existsSync(sub.activePath));
    let activeLang = sub.activeLang || 'und';
    if (hasActiveSub && (!activeLang || activeLang === 'und')) {
      activeLang = detectSubtitleFileLang(sub.activePath).langCode || 'und';
    }
    const hasActiveTargetSub = hasActiveSub && (targetLang === 'any' || isLangMatch(activeLang, targetLang));
    const allExternals = movie && movie.path ? this._detectLocalSubtitles(movie.path, targetLang) : [];
    const wrongLangExternalSubs = allExternals.filter((e) => !isLangMatch(e.langCode, targetLang));
    const hasOriginalVideoBackup = Boolean(movie && movie.path && fs.existsSync(backupVideoPathFor(movie.path)));
    return {
      targetLang,
      targetLangLabel: langLabel(targetLang),
      hasEmbeddedSub: streams.length > 0,
      hasEmbeddedTargetLang,
      matchedEmbeddedStreams,
      hasWrongLangEmbedded,
      hasDefaultWrongLangEmbedded,
      wrongLangEmbeddedCount: wrongLangEmbedded.length,
      hasActiveSub,
      activeLang,
      activeLangLabel: langLabel(activeLang),
      hasActiveTargetSub,
      externalSubtitles: allExternals,
      wrongLangExternalSubs,
      hasOriginalVideoBackup,
    };
  }

  async _runScanJob(job, gen = this._gen) {
    const now = nowIso();
    const ffmpeg = this.ffmpegPath;
    try {
      for (; job.index < job.files.length; job.index += 1) {
        while (job.paused) { if (this._shutdown || gen !== this._gen) return; await sleep(120); }
        if (gen !== this._gen) return;
        const file = job.files[job.index];
        if (!(this.config.folders || []).some((f) => f.id === file.folderId)) { job.processed = job.index + 1; job.skipped += 1; continue; }
        job.current = path.basename(file.path);
        let st;
        try { st = await fsp.stat(file.path); } catch (_) { job.processed = job.index + 1; job.failed += 1; continue; }
        if (gen !== this._gen) return;
        if (st.size < this.minSizeBytes || !isVideoFile(file.path)) { job.processed = job.index + 1; job.skipped += 1; continue; }
        const existing = Object.values(this.library.movies).find((m) => m.path === file.path);
        const mtimeMs = Math.round(st.mtimeMs);
        const fileUnchanged = Boolean(existing && existing.size === st.size && existing.mtimeMs === mtimeMs && existing.folderId === file.folderId);
        const probeUpToDate = Boolean(existing && Number(existing.subProbeVersion || 0) >= SUB_PROBE_VERSION);
        if (fileUnchanged && probeUpToDate) {
          job.skipped += 1;
          job.processed = job.index + 1;
          job.updatedAt = nowIso();
          continue;
        }
        const parsed = parseFilename(file.path);
        let mediaInfo = null;
        let probeError = null;
        try {
          if (!ffmpeg) throw new Error('未找到 ffmpeg');
          mediaInfo = await this._probe(ffmpeg, file.path);
        } catch (err) { probeError = err.message; }
        if (gen !== this._gen) return;
        const allExternals = this._detectLocalSubtitles(file.path);
        const localSub = allExternals[0] || null;
        const targetLocalSub = allExternals.find((x) => x.matchesTarget || x.langCode === 'und') || null;
        const subtitleStreams = mediaInfo && Array.isArray(mediaInfo.subtitleStreams)
          ? mediaInfo.subtitleStreams
          : (existing && Array.isArray(existing.subtitleStreams) ? existing.subtitleStreams : []);
        const subProbeVersion = mediaInfo ? (mediaInfo.subProbeVersion || SUB_PROBE_VERSION) : (existing ? (existing.subProbeVersion || 0) : 0);
        const hasDolbyVision = Boolean(mediaInfo ? mediaInfo.hasDolbyVision : (existing && existing.hasDolbyVision));
        if (existing) {
          const titleChanged = existing.parsed?.cleanTitle !== parsed.cleanTitle || (existing.parsed?.year || null) !== (parsed.year || null);
          const oldSub = existing.sub || { status: 'none', logs: [] };
          const prevLogs = titleChanged ? [] : (oldSub.logs || []);
          let sub;
          if (oldSub.activePath && fs.existsSync(oldSub.activePath) && !titleChanged) {
            const det = detectSubtitleFileLang(oldSub.activePath);
            const activeLang = det.langCode || oldSub.activeLang || 'und';
            const langMatchesTarget = isLangMatch(activeLang, this.config.subtitleLang);
            const isMismatchOrWrongLang = oldSub.status === 'mismatch' || (!langMatchesTarget && activeLang !== 'und');
            const embeddedSub = isMismatchOrWrongLang ? this._newSubFromEmbedded(subtitleStreams, prevLogs) : null;
            if (embeddedSub) {
              let disabledPath = null;
              if (oldSub.source && oldSub.source !== 'local') {
                disabledPath = this._disableSupersededActiveSubtitle(oldSub.activePath);
              }
              const remainingExternals = disabledPath ? this._detectLocalSubtitles(file.path) : allExternals;
              const extraLog = disabledPath
                ? { at: nowIso(), action: 'disable-superseded', message: `扫描升级检测到匹配内置字幕轨，已自动停用旧失效外挂字幕：${path.basename(oldSub.activePath)} → ${path.basename(disabledPath)}` }
                : { at: nowIso(), action: 'scan', message: `已切换至匹配的内置字幕轨，忽略失效/非目标外挂字幕：${path.basename(oldSub.activePath)}` };
              sub = {
                ...embeddedSub,
                externalSubtitles: remainingExternals,
                logs: [extraLog, ...(embeddedSub.logs || [])].slice(0, 50),
              };
            } else {
              sub = {
                ...oldSub,
                activeLang,
                activeLangLabel: langLabel(activeLang),
                langMatchesTarget,
                externalSubtitles: allExternals,
                status: fileUnchanged ? oldSub.status : 'unchecked',
                summary: fileUnchanged ? oldSub.summary : '影片文件有更新，字幕等待重新检查',
              };
            }
          } else if (targetLocalSub) {
            sub = this._newSubFromLocal(targetLocalSub, prevLogs, allExternals);
          } else {
            const embeddedSub = this._newSubFromEmbedded(subtitleStreams, prevLogs);
            if (embeddedSub) {
              sub = { ...embeddedSub, externalSubtitles: allExternals };
            } else if (localSub) {
              sub = this._newSubFromLocal(localSub, prevLogs, allExternals);
            } else {
              sub = titleChanged
                ? { status: 'none', activePath: null, externalSubtitles: [], logs: [] }
                : { ...oldSub, status: 'none', source: null, embeddedMatch: false, activePath: null, externalSubtitles: [], summary: '⚪ 缺字幕' };
            }
          }
          Object.assign(existing, {
            folderId: file.folderId, size: st.size, mtimeMs, parsed,
            durationSec: mediaInfo ? mediaInfo.durationSec : (existing.durationSec || 0),
            width: mediaInfo ? mediaInfo.width : (existing.width || 0),
            height: mediaInfo ? mediaInfo.height : (existing.height || 0),
            videoCodec: mediaInfo ? mediaInfo.videoCodec : (existing.videoCodec || ''),
            audioCodec: mediaInfo ? mediaInfo.audioCodec : (existing.audioCodec || ''),
            subtitleStreams,
            embeddedSubCount: subtitleStreams.length,
            hasEmbeddedSub: subtitleStreams.length > 0,
            hasDolbyVision,
            subProbeVersion,
            updatedAt: nowIso(), scanError: probeError || null,
            isLikelyCameraClip: Boolean(file.isLikelyCameraClip || isNonMovieMediaName(path.basename(file.path))),
            status: titleChanged ? 'scanned' : existing.status,
            meta: titleChanged ? null : existing.meta,
            error: titleChanged ? null : existing.error,
            sub,
          });
          job.updated += 1;
        } else {
          const id = sha1Hex(file.path).slice(0, 16);
          let sub;
          if (targetLocalSub) {
            sub = this._newSubFromLocal(targetLocalSub, [], allExternals);
          } else {
            const embeddedSub = this._newSubFromEmbedded(subtitleStreams, []);
            if (embeddedSub) {
              sub = { ...embeddedSub, externalSubtitles: allExternals };
            } else if (localSub) {
              sub = this._newSubFromLocal(localSub, [], allExternals);
            } else {
              sub = { status: 'none', activePath: null, externalSubtitles: [], logs: [] };
            }
          }
          this.library.movies[id] = {
            id,
            path: file.path,
            dir: path.dirname(file.path),
            filename: path.basename(file.path),
            folderId: file.folderId,
            size: st.size,
            mtimeMs,
            parsed,
            durationSec: mediaInfo ? mediaInfo.durationSec : 0,
            width: mediaInfo ? mediaInfo.width : 0,
            height: mediaInfo ? mediaInfo.height : 0,
            videoCodec: mediaInfo ? mediaInfo.videoCodec : '',
            audioCodec: mediaInfo ? mediaInfo.audioCodec : '',
            subtitleStreams,
            embeddedSubCount: subtitleStreams.length,
            hasEmbeddedSub: subtitleStreams.length > 0,
            hasDolbyVision,
            subProbeVersion,
            addedAt: nowIso(),
            updatedAt: nowIso(),
            status: 'scanned',
            meta: null,
            error: null,
            scanError: probeError || null,
            isLikelyCameraClip: Boolean(file.isLikelyCameraClip || isNonMovieMediaName(path.basename(file.path))),
            sub,
            lastPlayedAt: null,
          };
          job.added += 1;
        }
        if (gen !== this._gen) return;
        job.processed = job.index + 1;
        job.updatedAt = nowIso();
        this._saveLibrary();
        this._saveScanJob();
        this.emit('scan:progress', this._publicJob(job));
        this.emit('library:updated', { reason: 'scan' });
        if (probeError) job.lastWarning = `${path.basename(file.path)}：${probeError}`;
      }

      if (gen !== this._gen) return;
      // Prune library records whose files vanished. Conservative: in smart mode only records under the
      // actually-scanned roots (the 电影 dirs) can be pruned; files elsewhere in the folder are untouched.
      const seen = new Set(job.files.map((f) => f.path));
      const okRoots = (job.roots || []).filter((r) => r.ok);
      const covered = (movie) => okRoots.some((r) => r.folderId === movie.folderId
        && (Array.isArray(r.scannedRoots) && r.scannedRoots.length ? r.scannedRoots : [r.path]).some((sr) => pathUnder(movie.path, sr)));
      let removed = 0;
      for (const movie of Object.values(this.library.movies)) {
        if (!seen.has(movie.path) && covered(movie)) {
          delete this.library.movies[movie.id];
          removed += 1;
        }
      }
      job.removed = removed;
      job.status = 'done';
      job.paused = false;
      job.current = null;
      job.finishedAt = nowIso();
      job.updatedAt = job.finishedAt;
      this.lastScan = this._publicJob(job);
      this.scanJob = null;
      try { fs.unlinkSync(this.scanJobPath); } catch (_) { /* already gone */ }
      this._saveLibrary();
      this.emit('scan:progress', this.lastScan);
      this.emit('library:updated', { reason: 'scan-done' });
    } catch (err) {
      if (gen !== this._gen) return;
      job.status = 'error';
      job.paused = false;
      job.error = err.message;
      job.finishedAt = nowIso();
      this.lastScan = this._publicJob(job);
      this.scanJob = null;
      try { fs.unlinkSync(this.scanJobPath); } catch (_) { /* ignore */ }
      this.emit('scan:progress', this.lastScan);
    }
  }

  async scanStart({ folderId = null, scanMode = null, force = false } = {}) {
    if (this._scanPromise) return this.getJobsStatus().scan;
    const overrideMode = SCAN_MODES.includes(scanMode) ? scanMode : null;
    if (this.scanJob && this.scanJob.status === 'paused' && !force && !overrideMode) return this.scanResume();
    const folders = folderId ? this.config.folders.filter((f) => f.id === folderId) : this.config.folders;
    if (!folders.length) throw new Error('还没有添加片子目录，请先在设置中添加硬盘或文件夹');
    const files = [];
    const roots = [];
    const errors = [];
    const dirNotices = [];
    let anySmartLevel1 = false;
    let skippedDirs = 0;
    let skippedFiles = 0;
    let markedCameraFiles = 0;
    const detectedMovieDirs = [];
    for (const folder of folders) {
      let st;
      try { st = fs.statSync(folder.path); } catch (err) {
        roots.push({ folderId: folder.id, path: folder.path, ok: false, mode: normScanMode(overrideMode || folder.scanMode) });
        errors.push(`${folder.name}：${err.message}`);
        continue;
      }
      if (!st.isDirectory()) { roots.push({ folderId: folder.id, path: folder.path, ok: false, mode: normScanMode(overrideMode || folder.scanMode) }); errors.push(`${folder.name}：不是文件夹`); continue; }
      const effectiveMode = overrideMode || normScanMode(folder.scanMode);
      const res = await this._enumerateFolder(folder.path, { mode: effectiveMode });
      const ok = res.errors.length === 0;
      roots.push({
        folderId: folder.id,
        path: folder.path,
        ok,
        mode: res.mode,
        scanLevel: res.scanLevel,
        requestedMode: normScanMode(folder.scanMode),
        detectedMovieDirs: res.detectedMovieDirs,
        scannedRoots: res.scannedRoots,
      });
      for (const f of res.files) files.push({ ...f, folderId: folder.id });
      if (res.errors.length) errors.push(...res.errors.slice(0, 5));
      skippedDirs += res.skippedMediaDirs.length;
      skippedFiles += res.skippedCameraFiles.length;
      markedCameraFiles += res.markedCameraFiles || 0;
      if (res.scanLevel === 1 && res.detectedMovieDirs.length) {
        anySmartLevel1 = true;
        for (const d of res.detectedMovieDirs) if (!detectedMovieDirs.includes(d)) detectedMovieDirs.push(d);
        dirNotices.push({ folderId: folder.id, folderName: folder.name, level: 1, mode: res.mode, dirs: res.detectedMovieDirs });
      } else {
        dirNotices.push({ folderId: folder.id, folderName: folder.name, level: 2, mode: res.mode, skippedDirs: res.skippedMediaDirs.length, skippedFiles: res.skippedCameraFiles.length });
      }
    }
    if (!files.length && errors.length === folders.length) throw new Error(`无法读取任何目录：${errors[0]}`);
    const noticeParts = [];
    if (anySmartLevel1) {
      const names = Array.from(new Set(detectedMovieDirs.map((d) => path.basename(d))));
      const label = names.length === 1 ? `「${names[0]}」` : names.map((n) => `「${n}」`).join('');
      noticeParts.push(`检测到${label}目录，本次仅扫描该目录（共 ${files.length} 部）；如需扫全盘可在旁切换「全盘扫描」`);
    } else if (overrideMode === 'full' || folders.every((f) => normScanMode(overrideMode || f.scanMode) === 'full')) {
      noticeParts.push(`全盘扫描模式（共 ${files.length} 部）`);
    } else {
      noticeParts.push(`未发现「电影」文件夹，已回退全盘扫描（共 ${files.length} 部）`);
    }
    if (!anySmartLevel1 && (skippedDirs || skippedFiles)) {
      noticeParts.push(`已跳过 ${skippedDirs} 个相机/手机媒体目录、${skippedFiles} 个相机流水号文件`);
    }
    if (markedCameraFiles) noticeParts.push(`另有 ${markedCameraFiles} 个疑似相机素材已标注，刮削时自动跳过`);
    const movieDirNotice = noticeParts.join('；');
    const job = {
      type: 'scan', status: 'running', paused: false, index: 0, total: files.length, processed: 0,
      added: 0, updated: 0, skipped: 0, removed: 0, failed: 0, current: null,
      mode: overrideMode || (folders.some((f) => normScanMode(f.scanMode) === 'full') ? 'full' : 'smart'),
      scanLevel: anySmartLevel1 ? 1 : 2,
      detectedMovieDirs,
      dirNotices,
      movieDirNotice,
      skippedMediaDirs: skippedDirs,
      skippedCameraFiles: skippedFiles,
      markedCameraFiles,
      files, roots, errors, startedAt: nowIso(), updatedAt: nowIso(),
    };
    this.scanJob = job;
    this._saveScanJob();
    this.emit('scan:progress', this._publicJob(job));
    const wrapped = this._runScanJob(job, this._gen).finally(() => { if (this._scanPromise === wrapped) this._scanPromise = null; });
    this._scanPromise = wrapped;
    return this._publicJob(job);
  }

  scanPause() {
    const job = this.scanJob;
    if (!job || job.status !== 'running') return this.getJobsStatus().scan;
    job.paused = true; job.status = 'paused'; job.updatedAt = nowIso();
    this._saveScanJob();
    const pub = this._publicJob(job);
    this.emit('scan:progress', pub);
    return pub;
  }

  scanResume() {
    const job = this.scanJob;
    if (!job || job.status !== 'paused') return this.getJobsStatus().scan;
    job.paused = false; job.status = 'running'; job.updatedAt = nowIso();
    this._saveScanJob();
    this.emit('scan:progress', this._publicJob(job));
    if (!this._scanPromise) { const wrapped = this._runScanJob(job, this._gen).finally(() => { if (this._scanPromise === wrapped) this._scanPromise = null; }); this._scanPromise = wrapped; }
    return this._publicJob(job);
  }

  async waitScanDone() {
    while (this._scanPromise) await this._scanPromise;
    return this.lastScan;
  }

  // ---------------------------------------------------------------- metadata scraping

  async _fetchPoster(movieId, meta, oldMeta, gen = null) {
    // `gen` is the generation counter captured when the owning job started. clearLibrary() bumps this._gen, so an
    // in-flight scrape that finishes downloading after the library was cleared must NOT write into covers/.
    if (gen !== null && gen !== this._gen) return null;
    const dest = path.join(this.coverDir, `${movieId}.jpg`);
    const oldKey = oldMeta ? `${oldMeta.source || ''}:${oldMeta.doubanId || oldMeta.tmdbId || oldMeta.imdbId || oldMeta.tvmazeId || ''}` : '';
    const newKey = `${meta.source || ''}:${meta.doubanId || meta.tmdbId || meta.imdbId || meta.tvmazeId || ''}`;
    const haveOld = fs.existsSync(dest) && fs.statSync(dest).size > 1000;
    if (oldMeta && oldMeta.posterUrl === meta.posterUrl && oldKey === newKey && haveOld) return `covers/${movieId}.jpg`;
    const tmp = path.join(this.coverDir, `.${movieId}.${Date.now()}.poster.tmp`);
    try {
      if (!meta.posterUrl) throw new Error('影片没有海报地址');
      if (meta.source === 'douban') await this.douban.downloadPoster(meta.posterUrl, tmp);
      else if (meta.source === 'tmdb') await this.tmdb.downloadPoster(meta.posterUrl, tmp);
      else if (meta.source === 'imdb') await this.imdb.downloadPoster(meta.posterUrl, tmp);
      else if (meta.source === 'omdb' && this.omdb) await this.omdb.downloadPoster(meta.posterUrl, tmp);
      else if (meta.source === 'tvmaze' && this.tvmaze) await this.tvmaze.downloadPoster(meta.posterUrl, tmp);
      else {
        // generic downloader
        const buf = await this.httpClient.request(meta.posterUrl, { headers: { 'User-Agent': DOWNLOAD_UA, Referer: 'https://movie.douban.com/' }, responseType: 'buffer', timeoutMs: 25000 });
        if (!isImageBuffer(buf) || buf.length < 1000) throw new Error('海报下载失败：返回内容不是有效图片');
        await atomicWriteFile(tmp, buf);
      }
      if (gen !== null && gen !== this._gen) { try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ } return null; }
      const size = fs.statSync(tmp).size;
      if (size < 1000) throw new Error('海报下载失败：图片过小');
      try { fs.renameSync(tmp, dest); } catch (err) {
        if (process.platform === 'win32' || err.code === 'EPERM' || err.code === 'EEXIST') { try { fs.unlinkSync(dest); } catch (_) { /* ignore */ } fs.renameSync(tmp, dest); } else throw err;
      }
      meta.posterError = null;
      return `covers/${movieId}.jpg`;
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
      if (oldKey && oldKey !== newKey) { try { fs.unlinkSync(dest); } catch (_) { /* ignore */ } }
      meta.posterError = err.message;
      return null;
    }
  }

  async _scrapeMovie(movie, { extraQueries = [], gen = null } = {}) {
    const parsed = movie.parsed || parseFilename(movie.path || movie.filename);
    if (isCameraClipMovie(movie)) throw new Error('疑似相机/手机素材（流水号文件名），已跳过在线刮削');
    // For TV series episodes, reuse already-scraped series metadata & poster from sibling episodes to avoid redundant requests.
    if (parsed && parsed.isSeries && parsed.seriesKey && !extraQueries.length) {
      const sibling = Object.values(this.library.movies).find((m) => (
        m && m.id !== movie.id && m.status === 'ready' && m.meta && m.parsed && m.parsed.isSeries && m.parsed.seriesKey === parsed.seriesKey
      ));
      if (sibling && sibling.meta) {
        const cloned = { ...sibling.meta, sharedFromSeries: true, matchedAt: nowIso() };
        if (sibling.meta.posterFile) {
          const srcCover = path.join(this.dataDir, sibling.meta.posterFile);
          const dstCover = path.join(this.coverDir, `${movie.id}.jpg`);
          try {
            if (fs.existsSync(srcCover) && (gen === null || gen === this._gen)) {
              fs.copyFileSync(srcCover, dstCover);
              cloned.posterFile = `covers/${movie.id}.jpg`;
            }
          } catch (_) {
            cloned.posterFile = sibling.meta.posterFile;
          }
        }
        return cloned;
      }
    }
    let meta = null;
    let lastErr = null;
    let doubanBlocked = false;
    let doubanBlockedUntil = 0;
    let doubanError = null;
    let imdbMissed = false;
    const errors = [];

    const provCfg = normalizeProviderSettings(this.config.providers || {}, this.config.regionPreset || 'cn');
    const order = provCfg.metadataOrder;
    const enabled = provCfg.metadataEnabled;

    for (const pid of order) {
      if (meta) break;
      if (enabled[pid] === false) continue;
      if (this.circuitBreaker && this.circuitBreaker.isOpen(`meta:${pid}`)) continue;

      if (pid === 'douban' && this.douban) {
        try {
          const res = await this.douban.searchCandidates(parsed, { extraQueries });
          if (res && res.blocked) {
            doubanBlocked = true;
            doubanBlockedUntil = Number(res.blockedUntil) || Number(this.douban && this.douban.blockedUntil) || 0;
            doubanError = res.blockMessage || '豆瓣接口触发风控/限流';
            throw this._doubanBlockedErr(doubanError, doubanBlockedUntil);
          }
          const cands = (res && res.candidates) || [];
          if (!cands.length) throw new Error('豆瓣未找到候选影片');
          const best = cands[0];
          if (best.score < AUTO_ACCEPT_SCORE || best.titleSim < AUTO_ACCEPT_TITLE_SIM) {
            throw new Error(`豆瓣最佳候选匹配度过低（${best.title || '未知'}，${best.score}），请手动重新匹配`);
          }
          const detail = await this.douban.getDetail(best.id, { useCache: true });
          meta = {
            ...detail,
            matchedBy: 'douban',
            matchedQuery: best.query || res.queries[0] || parsed.primaryQuery,
            confidence: best.score,
            titleSim: best.titleSim,
            matchedAt: nowIso(),
          };
          if (this.circuitBreaker) this.circuitBreaker.recordSuccess('meta:douban');
        } catch (err) {
          if (this.circuitBreaker && isCircuitOutageError(err)) this.circuitBreaker.recordFailure('meta:douban', err);
          lastErr = err;
          errors.push(`豆瓣：${err.message}`);
          if (err && (err.doubanBlocked || err.code === 'DOUBAN_BLOCKED' || err.status === 403 || err.status === 429)) {
            doubanBlocked = true;
            doubanBlockedUntil = Number(err.blockedUntil) || doubanBlockedUntil || Number(this.douban && this.douban.blockedUntil) || 0;
            doubanError = err.message;
          }
        }
        if (doubanBlocked) {
          this.doubanBlockedUntil = Math.max(this.doubanBlockedUntil || 0, doubanBlockedUntil);
          this.emit('douban:blocked', {
            blockedUntil: doubanBlockedUntil || this.doubanBlockedUntil,
            message: doubanError,
            movieId: movie.id,
            fallback: 'imdb',
          });
        }
      } else if (pid === 'tmdb' && this.tmdb && this.tmdb.configured) {
        try {
          const res = await this.tmdb.findMetadata(parsed, { extraQueries });
          meta = { ...res.meta, matchedBy: 'tmdb', matchedQuery: res.query, confidence: res.confidence, titleSim: res.candidate.titleSim, matchedAt: nowIso() };
          if (this.circuitBreaker) this.circuitBreaker.recordSuccess('meta:tmdb');
        } catch (err) {
          if (this.circuitBreaker && isCircuitOutageError(err)) this.circuitBreaker.recordFailure('meta:tmdb', err);
          errors.push(`TMDB：${err.message}`);
          lastErr = new Error(errors.join('；'));
        }
      } else if (pid === 'imdb' && this.imdb) {
        try {
          const res = await this.imdb.findMetadata(parsed, { extraQueries });
          if (res && res.meta) {
            const imdbMeta = toImdbMeta(res.candidate || {}, parsed);
            meta = {
              ...imdbMeta,
              ...res.meta,
              source: 'imdb',
              matchedBy: 'imdb',
              matchedQuery: res.query || res.candidate?.query || parsed.englishTitle || '',
              confidence: res.confidence,
              titleSim: res.candidate?.titleSim ?? 0.9,
              matchedAt: nowIso(),
            };
            if (doubanBlocked) meta.doubanBlocked = true;
            if (this.circuitBreaker) this.circuitBreaker.recordSuccess('meta:imdb');
          } else {
            imdbMissed = true;
          }
        } catch (err) {
          if (this.circuitBreaker && isCircuitOutageError(err)) this.circuitBreaker.recordFailure('meta:imdb', err);
          errors.push(`IMDb：${err.message}`);
          lastErr = new Error(errors.join('；'));
        }
      } else if (pid === 'omdb' && this.omdb && this.omdb.configured) {
        try {
          const res = await this.omdb.findMetadata(parsed, { extraQueries });
          if (res && res.meta) {
            meta = { ...res.meta, matchedBy: 'omdb', matchedQuery: res.query, confidence: res.confidence, titleSim: res.candidate?.titleSim ?? 0.85, matchedAt: nowIso() };
            if (this.circuitBreaker) this.circuitBreaker.recordSuccess('meta:omdb');
          }
        } catch (err) {
          if (this.circuitBreaker && isCircuitOutageError(err)) this.circuitBreaker.recordFailure('meta:omdb', err);
          errors.push(`OMDb：${err.message}`);
          lastErr = new Error(errors.join('；'));
        }
      } else if (pid === 'tvmaze' && this.tvmaze) {
        // TVmaze works on Latin/show titles; skip pure-CJK-only filenames with no Latin title unless TVmaze is primary
        const hasLatinTitle = /[A-Za-z]{2,}/.test(`${parsed.englishTitle || ''} ${parsed.cleanTitle || ''} ${(extraQueries || []).join(' ')}`);
        if (hasLatinTitle) {
          try {
            const res = await this.tvmaze.findMetadata(parsed, { extraQueries });
            if (res && res.meta) {
              meta = { ...res.meta, matchedBy: 'tvmaze', matchedQuery: res.query, confidence: res.confidence, titleSim: res.candidate?.titleSim ?? 0.85, matchedAt: nowIso() };
              if (this.circuitBreaker) this.circuitBreaker.recordSuccess('meta:tvmaze');
            }
          } catch (err) {
            if (this.circuitBreaker && isCircuitOutageError(err)) this.circuitBreaker.recordFailure('meta:tvmaze', err);
            // Only record TVmaze error if no other error was recorded yet, so Douban/IMDb error messages stay clean
            if (!errors.length) {
              errors.push(`TVmaze：${err.message}`);
              lastErr = new Error(errors.join('；'));
            }
          }
        }
      }
    }

    // AI filename guess fallback (only when enabled): ask the local/cloud model for {title, originalTitle, year}, then retry Douban / IMDb / TMDB.
    if (!meta && this.ai && this.ai.isEnabled()) {
      try {
        const guess = await this.ai.guessFilename({ fileName: movie.filename, folderName: path.basename(path.dirname(movie.path || '')) });
        const gq = [];
        const pushQ = (v) => { const t = String(v || '').trim(); if (t && !gq.includes(t)) gq.push(t); };
        pushQ(guess.title); pushQ(guess.originalTitle);
        if (guess.title && guess.year) pushQ(`${guess.title} ${guess.year}`);
        if (guess.originalTitle && guess.year) pushQ(`${guess.originalTitle} ${guess.year}`);
        const gParsed = {
          ...parsed,
          cleanTitle: guess.title || parsed.cleanTitle,
          englishTitle: guess.originalTitle || parsed.englishTitle,
          year: guess.year ? String(guess.year) : parsed.year,
          queries: gq,
          primaryQuery: gq[0] || parsed.primaryQuery,
        };
        let dres = null;
        try { dres = await this.douban.searchCandidates(gParsed, { extraQueries: gq }); } catch (_) { dres = null; }
        if (dres && dres.blocked) {
          doubanBlocked = true;
          doubanBlockedUntil = Number(dres.blockedUntil) || doubanBlockedUntil;
        }
        const gc = (dres && !dres.blocked && Array.isArray(dres.candidates)) ? dres.candidates : [];
        if (gc.length && gc[0].score >= AUTO_ACCEPT_SCORE && gc[0].titleSim >= AUTO_ACCEPT_TITLE_SIM) {
          const detail = await this.douban.getDetail(gc[0].id, { useCache: true });
          meta = { ...detail, matchedBy: 'douban', matchedQuery: gc[0].query || gq[0] || '', confidence: gc[0].score, titleSim: gc[0].titleSim, matchedAt: nowIso(), aiGuessed: true, aiGuess: guess };
        } else if (this.imdb) {
          const ires = await this.imdb.findMetadata(gParsed, { extraQueries: gq });
          if (ires && ires.meta) {
            meta = {
              ...toImdbMeta(ires.candidate || {}, gParsed), ...ires.meta, source: 'imdb', matchedBy: 'imdb',
              matchedQuery: ires.query || ires.candidate?.query || gq[0] || '', confidence: ires.confidence,
              titleSim: ires.candidate?.titleSim ?? 0.9, matchedAt: nowIso(), aiGuessed: true, aiGuess: guess,
            };
            if (doubanBlocked) meta.doubanBlocked = true;
          } else {
            imdbMissed = true;
          }
        }
      } catch (err) {
        lastErr = new Error(`${lastErr ? lastErr.message : '未匹配'}；AI 猜片名：${err.message}`);
      }
    }
    if (!meta) {
      if (doubanBlocked && (imdbMissed || (lastErr && /；IMDb：/.test(lastErr.message)))) {
        throw new Error(`${lastErr ? lastErr.message : doubanError}；IMDb 兜底未命中（片名不含可用英文名或 IMDb 未收录）`);
      }
      throw new Error(lastErr ? lastErr.message : '未找到匹配影片，请手动重新匹配');
    }
    // English IMDb/OMDb/TVmaze metadata → auto-translate to Chinese when metaLang is Chinese & AI is enabled.
    const wantChineseMeta = !this.config.metaLang || this.config.metaLang === 'auto' || this.config.metaLang.startsWith('zh');
    if (wantChineseMeta && ['imdb', 'omdb', 'tvmaze'].includes(meta.source || meta.matchedBy)) meta = await this._aiTranslateMeta(meta);
    // Poster is mandatory for a satisfying poster wall but is kept non-fatal so metadata is not lost.
    meta.posterFile = await this._fetchPoster(movie.id, meta, movie.meta || null, gen);
    if (!meta.posterFile) {
      try {
        if ((meta.source === 'douban' || meta.source === 'imdb') && meta.posterSmall && meta.posterSmall !== meta.posterUrl) {
          const tmpMeta = { ...meta, posterUrl: meta.posterSmall };
          const small = await this._fetchPoster(movie.id, tmpMeta, null, gen);
          if (small) { meta.posterFile = small; meta.posterUrl = meta.posterSmall; meta.posterError = null; }
        }
      } catch (_) { /* keep original poster error */ }
    }
    return meta;
  }

  _doubanBlockedErr(message, blockedUntil) {
    const err = new Error(message || '豆瓣接口触发风控/限流');
    err.name = 'DoubanBlockedError';
    err.code = 'DOUBAN_BLOCKED';
    err.status = 403;
    err.doubanBlocked = true;
    err.blockedUntil = blockedUntil || 0;
    return err;
  }

  // ---------------------------------------------------------------- AI assistant integration
  async _aiTranslateMeta(meta) {
    if (!meta || !this.ai || !this.ai.isEnabled()) return meta;
    const latin = (s) => Boolean(s) && /[A-Za-z]{3,}/.test(String(s)) && !/[\u3400-\u9fff]/.test(String(s));
    const srcTitle = String(meta.title || meta.originalTitle || '');
    const srcIntro = String(meta.intro || '');
    if (!latin(srcIntro) && !latin(srcTitle)) return meta;
    try {
      const tr = await this.ai.translateMovieMeta({ title: srcTitle, originalTitle: meta.originalTitle || srcTitle, intro: srcIntro, targetLang: this.config.metaLang });
      if (tr.intro) { meta.introOriginal = srcIntro; meta.intro = tr.intro; }
      if (tr.title) {
        meta.titleOriginal = meta.titleOriginal || srcTitle;
        meta.title = tr.title;
        if (!meta.originalTitle) meta.originalTitle = srcTitle;
      }
      meta.translatedByAi = true;
      meta.translatedAt = nowIso();
      delete meta.translateError;
    } catch (err) {
      meta.translateError = err.message;
    }
    return meta;
  }

  /** Detail-page action: ask AI to translate an English IMDb title/intro into Chinese and save it. */
  async aiTranslateMovie(movieId) {
    if (!this.ai || !this.ai.isEnabled()) throw new Error('AI 智能助手未开启，请先在设置页的「AI 智能助手」开启');
    const movie = this.getMovie(movieId);
    if (!movie.meta) throw new Error('这部影片还没有可翻译的资料，请先刮削');
    const srcTitle = movie.meta.titleOriginal || movie.meta.title || '';
    const srcIntro = movie.meta.introOriginal || movie.meta.intro || '';
    const tr = await this.ai.translateMovieMeta({ title: movie.meta.title || '', originalTitle: movie.meta.originalTitle || srcTitle, intro: srcIntro, targetLang: this.config.metaLang });
    if (tr.title) {
      movie.meta.titleOriginal = movie.meta.titleOriginal || movie.meta.title;
      movie.meta.title = tr.title;
      if (!movie.meta.originalTitle) movie.meta.originalTitle = srcTitle;
    }
    if (tr.intro) {
      movie.meta.introOriginal = srcIntro;
      movie.meta.intro = tr.intro;
    }
    movie.meta.translatedByAi = true;
    movie.meta.translatedAt = nowIso();
    delete movie.meta.translateError;
    movie.updatedAt = nowIso();
    this._saveLibrary();
    this.emit('library:updated', { reason: 'ai-translate', movieId });
    return movie;
  }

  /** Detail-page action: AI guesses the film name from filename + parent folder, then searches Douban/IMDb and applies the best hit. */
  async aiGuessMovie(movieId) {
    if (!this.ai || !this.ai.isEnabled()) throw new Error('AI 智能助手未开启，请先在设置页的「AI 智能助手」开启');
    const movie = this.getMovie(movieId);
    const guess = await this.ai.guessFilename({ fileName: movie.filename, folderName: path.basename(path.dirname(movie.path || '')) });
    const queries = [];
    const pushQ = (v) => { const t = String(v || '').trim(); if (t && !queries.includes(t)) queries.push(t); };
    pushQ(guess.title); pushQ(guess.originalTitle);
    if (guess.title && guess.year) pushQ(`${guess.title} ${guess.year}`);
    if (guess.originalTitle && guess.year) pushQ(`${guess.originalTitle} ${guess.year}`);
    if (!queries.length) throw new Error('AI 未能从文件名中识别出片名');
    const oldParsed = movie.parsed || parseFilename(movie.filename);
    const gParsed = {
      ...oldParsed,
      cleanTitle: guess.title || oldParsed.cleanTitle,
      englishTitle: guess.originalTitle || oldParsed.englishTitle,
      year: guess.year ? String(guess.year) : oldParsed.year,
      queries,
      primaryQuery: queries[0],
    };
    let picked = null;
    const errors = [];
    // Douban direct search with the guessed titles
    try {
      const res = await this.douban.searchCandidates(gParsed, { extraQueries: queries });
      const cands = (res && res.candidates) || [];
      const best = cands.find((c) => c.score >= AUTO_ACCEPT_SCORE && c.titleSim >= AUTO_ACCEPT_TITLE_SIM);
      if (best) picked = { source: 'douban', id: best.id, title: best.title, year: best.year, score: best.score, titleSim: best.titleSim };
      else if (res && res.blocked) errors.push(res.blockMessage || '豆瓣接口触发风控/限流');
      else if (cands.length) errors.push(`豆瓣最佳候选匹配度过低（${cands[0].title || '未知'}，${cands[0].score}）`);
      else errors.push('豆瓣未找到候选影片');
    } catch (err) { errors.push(`豆瓣：${err.message}`); }
    if (!picked && this.imdb) {
      try {
        const ires = await this.imdb.findMetadata(gParsed, { extraQueries: queries });
        if (ires && ires.meta) picked = { ...ires.meta, ...toImdbMeta(ires.candidate || {}, gParsed), source: 'imdb', id: ires.candidate.id, title: ires.meta.title, score: ires.confidence };
        else errors.push('IMDb 未找到匹配影片');
      } catch (err) { errors.push(`IMDb：${err.message}`); }
    }
    if (!picked) throw new Error(`AI 猜为「${queries[0]}」${guess.year ? `（${guess.year}）` : ''}，但没有找到匹配影片：${errors.join('；')}`);
    const updated = await this.rematchApply(movieId, picked);
    updated.parsed = { ...gParsed, aiGuess: guess };
    updated.meta = { ...(updated.meta || {}), aiGuessed: true, aiGuess: guess };
    if (updated.meta.source === 'imdb' || updated.meta.matchedBy === 'imdb') {
      updated.meta = await this._aiTranslateMeta(updated.meta);
    }
    updated.updatedAt = nowIso();
    this._saveLibrary();
    this.emit('library:updated', { reason: 'ai-guess', movieId });
    return updated;
  }

  /** Detail-page action: AI inspects the first 25 dialogue lines of the current subtitle. */
  async aiSubtitleCheck(movieId) {
    if (!this.ai || !this.ai.isEnabled()) throw new Error('AI 智能助手未开启，请先在设置页的「AI 智能助手」开启');
    const movie = this.getMovie(movieId);
    const sub = movie.sub || {};
    if (!sub.activePath) throw new Error('当前影片没有外挂字幕可供抽检，请先点「换下一条并自动校准」自动配字幕');
    const meta = movie.meta || {};
    const res = await this.ai.inspectSubtitle({
      title: meta.title || (movie.parsed && movie.parsed.cleanTitle) || movie.filename,
      year: meta.year || (movie.parsed && movie.parsed.year) || '',
      genres: meta.genres || [],
      intro: meta.intro || '',
      subtitlePath: sub.activePath,
    });
    this._ensureSub(movie);
    movie.sub.aiCheck = res;
    movie.sub.logs.push({ at: nowIso(), message: `AI 字幕抽检：${res.verdictLabel} — ${res.summary}` });
    if (movie.sub.logs.length > 60) movie.sub.logs = movie.sub.logs.slice(-60);
    movie.updatedAt = nowIso();
    this._saveLibrary();
    this.emit('library:updated', { reason: 'ai-subtitle-check', movieId });
    return movie;
  }

  /** Poster wall: natural-language semantic search over the local library. */
  async aiSemanticSearch(query) {
    if (!this.ai || !this.ai.isEnabled()) throw new Error('AI 智能助手未开启，请先到「设置与数据源 → 🤖 AI 智能助手」开启');
    return this.ai.semanticSearch(query, this.listMovies());
  }

  scrapeStart({ ids = null, force = false, autoAlign = false } = {}) {
    if (this._scrapePromise) return this.getJobsStatus().scrape;
    const explicitIds = Array.isArray(ids) && ids.length > 0;
    if (this.scrapeJob && this.scrapeJob.status === 'paused' && !explicitIds && !force) return this.scrapeResume();
    const notCamera = (m) => m && !isCameraClipMovie(m);
    let queue;
    if (explicitIds) queue = ids.filter((id) => notCamera(this.library.movies[id]));
    else if (force) queue = Object.keys(this.library.movies).filter((id) => notCamera(this.library.movies[id]));
    else queue = Object.values(this.library.movies).filter((m) => notCamera(m) && (!m.meta || m.status === 'failed' || m.status === 'needs_review')).map((m) => m.id);
    if (!queue.length) {
      const done = { type: 'scrape', status: 'done', paused: false, total: 0, processed: 0, succeeded: 0, failed: 0, skipped: 0, current: null, message: '所有影片均已有海报与资料', startedAt: nowIso(), updatedAt: nowIso() };
      this.lastScrape = done;
      this.emit('scrape:progress', done);
      return done;
    }
    const job = {
      type: 'scrape', status: 'running', paused: false, index: 0, queue, total: queue.length, processed: 0,
      succeeded: 0, failed: 0, skipped: 0, current: null, force: Boolean(force), autoAlign: Boolean(autoAlign), startedAt: nowIso(), updatedAt: nowIso(),
    };
    this.scrapeJob = job;
    this._saveScrapeJob();
    this.emit('scrape:progress', this._publicJob(job));
    const wrapped = this._runScrapeJob(job, this._gen).finally(() => { if (this._scrapePromise === wrapped) this._scrapePromise = null; });
    this._scrapePromise = wrapped;
    return this._publicJob(job);
  }

  async _runScrapeJob(job, gen = this._gen) {
    try {
      for (; job.index < job.queue.length; job.index += 1) {
        while (job.paused) { if (this._shutdown || gen !== this._gen) return; await sleep(120); }
        if (gen !== this._gen) return;
        const id = job.queue[job.index];
        const movie = this.library.movies[id];
        if (!movie) { job.processed = job.index + 1; job.skipped += 1; continue; }
        if (!job.force && movie.meta && movie.status === 'ready') {
          job.skipped += 1; job.processed = job.index + 1; continue;
        }
        if (isCameraClipMovie(movie)) {
          job.skipped += 1; job.processed = job.index + 1; continue;
        }
        job.current = movie.parsed?.cleanTitle || movie.parsed?.rawStem || movie.filename;
        movie.status = 'scraping';
        this.emit('scrape:progress', this._publicJob(job));
        try {
          const meta = await this._scrapeMovie(movie, { gen });
          if (gen !== this._gen) return;
          movie.meta = meta;
          movie.status = 'ready';
          movie.error = null;
          job.succeeded += 1;
        } catch (err) {
          if (gen !== this._gen) return;
          movie.status = movie.meta ? 'ready' : 'needs_review';
          movie.error = err.message;
          job.failed += 1;
        }
        movie.updatedAt = nowIso();
        job.processed = job.index + 1;
        job.updatedAt = nowIso();
        if (gen !== this._gen) return;
        this._saveLibrary();
        this._saveScrapeJob();
        this.emit('scrape:progress', this._publicJob(job));
        this.emit('library:updated', { reason: 'scrape' });
      }
      if (gen !== this._gen) return;
      job.status = 'done'; job.paused = false; job.current = null; job.finishedAt = nowIso(); job.updatedAt = job.finishedAt;
      job.doubanBlockedUntil = this._doubanBlockedUntil();
      this.lastScrape = this._publicJob(job);
      this.scrapeJob = null;
      try { fs.unlinkSync(this.scrapeJobPath); } catch (_) { /* ignore */ }
      this.emit('scrape:progress', this.lastScrape);
      this.emit('library:updated', { reason: 'scrape-done' });
      // Optional chained subtitle search + alignment for movies with missing/unchecked subtitles only.
      if (job.autoAlign && gen === this._gen && !this._alignPromise && !(this.alignJob && this.alignJob.status === 'paused')) {
        const alignMode = normAlignMode(this.config.alignMode);
        const pendingIds = this._pendingSubtitleIds(alignMode);
        if (pendingIds.length) this.alignAllStart({ ids: pendingIds, auto: true, mode: alignMode });
      }
    } catch (err) {
      if (gen !== this._gen) return;
      job.status = 'error'; job.paused = false; job.error = err.message; job.finishedAt = nowIso();
      this.lastScrape = this._publicJob(job);
      this.scrapeJob = null;
      try { fs.unlinkSync(this.scrapeJobPath); } catch (_) { /* ignore */ }
      this.emit('scrape:progress', this.lastScrape);
    }
  }

  scrapePause() {
    const job = this.scrapeJob;
    if (!job || job.status !== 'running') return this.getJobsStatus().scrape;
    job.paused = true; job.status = 'paused'; job.updatedAt = nowIso();
    this._saveScrapeJob();
    const pub = this._publicJob(job);
    this.emit('scrape:progress', pub);
    return pub;
  }

  scrapeResume() {
    const job = this.scrapeJob;
    if (!job || job.status !== 'paused') return this.getJobsStatus().scrape;
    job.paused = false; job.status = 'running'; job.updatedAt = nowIso();
    this._saveScrapeJob();
    this.emit('scrape:progress', this._publicJob(job));
    if (!this._scrapePromise) { const wrapped = this._runScrapeJob(job, this._gen).finally(() => { if (this._scrapePromise === wrapped) this._scrapePromise = null; }); this._scrapePromise = wrapped; }
    return this._publicJob(job);
  }

  async waitScrapeDone() {
    while (this._scrapePromise) await this._scrapePromise;
    return this.lastScrape;
  }

  async rematchSearch(movieId, query = '') {
    const movie = this.getMovie(movieId);
    const q = String(query || '').trim() || movie.meta?.title || movie.parsed?.cleanTitle || movie.parsed?.rawStem || '';
    if (!q) return [];
    const errors = [];
    const out = [];
    const provCfg = normalizeProviderSettings(this.config.providers || {}, this.config.regionPreset || 'cn');
    for (const pid of provCfg.metadataOrder) {
      if (provCfg.metadataEnabled[pid] === false) continue;
      if (pid === 'douban' && this.douban) {
        try {
          const d = await this.douban.rematchSearch(q);
          for (const c of d) out.push({ ...c, sourceLabel: '豆瓣' });
        } catch (err) { errors.push(`豆瓣：${err.message}`); }
      } else if (pid === 'tmdb' && this.tmdb && this.tmdb.configured) {
        if (movie.parsed && movie.parsed.isSeries) {
          const tmdbErrs = [];
          try {
            const tv = await this.tmdb.search(q, { mediaType: 'tv' });
            for (const c of tv) out.push({ ...c, mediaType: c.mediaType || 'tv', sourceLabel: 'TMDB' });
          } catch (err) { tmdbErrs.push(err.message); }
          try {
            const mv = await this.tmdb.search(q, { mediaType: 'movie' });
            for (const c of mv) out.push({ ...c, mediaType: c.mediaType || 'movie', sourceLabel: 'TMDB' });
          } catch (err) { tmdbErrs.push(err.message); }
          if (tmdbErrs.length === 2) errors.push(`TMDB：${tmdbErrs[0]}`);
        } else {
          try {
            const t = await this.tmdb.search(q, { mediaType: 'movie' });
            for (const c of t) out.push({ ...c, mediaType: c.mediaType || 'movie', sourceLabel: 'TMDB' });
          } catch (err) { errors.push(`TMDB：${err.message}`); }
        }
      } else if (pid === 'omdb' && this.omdb && this.omdb.configured) {
        try {
          const o = await this.omdb.search(q);
          for (const c of o) out.push({ ...c, source: 'omdb', sourceLabel: 'OMDb' });
        } catch (err) { errors.push(`OMDb：${err.message}`); }
      } else if (pid === 'imdb' && this.imdb && /[A-Za-z]{2,}/.test(q)) {
        try {
          const parsedForImdb = { englishTitle: q, cleanTitle: q, queries: [q], year: movie.parsed?.year || null };
          const ir = await this.imdb.searchCandidates(parsedForImdb, { extraQueries: [] });
          for (const c of (ir && ir.candidates) || []) {
            if (c.score >= AUTO_ACCEPT_SCORE) out.push({ ...c, source: 'imdb', sourceLabel: 'IMDb', rating: null, ratingCount: 0 });
          }
        } catch (err) { errors.push(`IMDb：${err.message}`); }
      } else if (pid === 'tvmaze' && this.tvmaze && /[A-Za-z]{2,}/.test(q)) {
        try {
          const tv = await this.tvmaze.search(q);
          for (const c of tv) out.push({ ...c, source: 'tvmaze', sourceLabel: 'TVmaze' });
        } catch (err) { /* best-effort TVmaze search */ }
      }
    }
    if (!out.length && errors.length) throw new Error(errors.join('；'));
    const seen = new Set();
    const unique = [];
    for (const c of out) {
      const k = `${c.source}:${c.mediaType || ''}:${c.id}`;
      if (seen.has(k)) continue;
      seen.add(k);
      unique.push(c);
    }
    return unique.slice(0, 24);
  }

  async rematchApply(movieId, candidate) {
    const movie = this.getMovie(movieId);
    if (!candidate || !candidate.source || candidate.id === undefined || candidate.id === null) throw new Error('无效的候选影片');
    const oldMeta = movie.meta || null;
    const now = nowIso();
    let meta;
    if (candidate.source === 'douban') {
      const detail = await this.douban.getDetail(String(candidate.id), { useCache: false });
      meta = { ...detail, matchedBy: 'douban', matchedQuery: candidate.title || String(candidate.id), confidence: 1, titleSim: 1, manual: true, matchedAt: now };
    } else if (candidate.source === 'tmdb') {
      if (!this.tmdb || !this.tmdb.configured) throw new Error('未配置 TMDB API Key');
      const mediaType = candidate.mediaType || (movie.parsed?.isSeries ? 'tv' : 'movie');
      const detail = await this.tmdb.getDetail(String(candidate.id), { mediaType });
      meta = { ...detail, matchedBy: 'tmdb', matchedQuery: candidate.title || String(candidate.id), confidence: 1, titleSim: 1, manual: true, matchedAt: now };
    } else if (candidate.source === 'omdb') {
      if (!this.omdb || !this.omdb.configured) throw new Error('未配置 OMDb API Key');
      const detail = await this.omdb.getDetail(String(candidate.id));
      meta = { ...detail, matchedBy: 'omdb', matchedQuery: candidate.title || String(candidate.id), confidence: 1, titleSim: 1, manual: true, matchedAt: now };
    } else if (candidate.source === 'tvmaze') {
      const detail = await this.tvmaze.getDetail(String(candidate.id));
      meta = { ...detail, matchedBy: 'tvmaze', matchedQuery: candidate.title || String(candidate.id), confidence: 1, titleSim: 1, manual: true, matchedAt: now };
    } else if (candidate.source === 'imdb') {
      const baseMeta = toImdbMeta(candidate, movie.parsed || {});
      meta = { ...baseMeta, matchedBy: 'imdb', matchedQuery: candidate.title || String(candidate.id), confidence: 1, titleSim: 1, manual: true, matchedAt: now };
    } else {
      throw new Error(`不支持的元数据源：${candidate.source}`);
    }
    meta.posterFile = await this._fetchPoster(movie.id, meta, oldMeta);
    movie.meta = meta;
    movie.status = 'ready';
    movie.error = null;
    movie.updatedAt = now;
    if (movie.parsed && movie.parsed.isSeries && movie.parsed.seriesKey) {
      const srcCover = meta.posterFile ? path.join(this.dataDir, meta.posterFile) : null;
      const hasSrcCover = Boolean(srcCover && fs.existsSync(srcCover));
      for (const sib of Object.values(this.library.movies)) {
        if (!sib || sib.id === movie.id) continue;
        if (!sib.parsed || !sib.parsed.isSeries || sib.parsed.seriesKey !== movie.parsed.seriesKey) continue;
        const sibMeta = { ...meta, sharedFromSeries: true, matchedAt: now };
        const dstCover = path.join(this.coverDir, `${sib.id}.jpg`);
        if (hasSrcCover) {
          try {
            fs.copyFileSync(srcCover, dstCover);
            sibMeta.posterFile = `covers/${sib.id}.jpg`;
          } catch (_) {
            sibMeta.posterFile = meta.posterFile;
          }
        } else {
          sibMeta.posterFile = null;
          try { if (fs.existsSync(dstCover)) fs.unlinkSync(dstCover); } catch (_) { /* ignore */ }
        }
        sib.meta = sibMeta;
        sib.status = 'ready';
        sib.error = null;
        sib.updatedAt = now;
      }
    }
    this._saveLibrary();
    this.emit('library:updated', { reason: 'rematch' });
    return movie;
  }

  // ---------------------------------------------------------------- subtitles

  _ensureSub(movie) {
    if (!movie.sub || typeof movie.sub !== 'object') {
      movie.sub = { status: 'none', activePath: null, logs: [] };
    }
    if (!Array.isArray(movie.sub.logs)) movie.sub.logs = [];
    return movie.sub;
  }

  _thunderQueries(movie) {
    const p = movie.parsed || parseFilename(movie.filename);
    const list = [];
    const push = (q) => {
      const v = String(q || '').trim();
      if (v && !list.includes(v)) list.push(v);
    };
    push(p.rawStem);
    for (const q of p.queries || []) push(q);
    if (movie.meta?.title) push(movie.meta.title);
    if (movie.meta?.originalTitle) push(movie.meta.originalTitle);
    if (p.cleanTitle && p.year) push(`${p.cleanTitle} ${p.year}`);
    return list;
  }

  async _searchSubtitleCandidates(movie, { extraQueries = [], targetLang = null, allowForeignFallback = false } = {}) {
    const wantLang = normSubtitleLang(targetLang || this.config.subtitleLang || 'zh-CN');
    let localCid = '';
    let cidError = null;
    try { localCid = await computeCid(movie.path); } catch (err) { cidError = err.message; }
    const queries = [];
    for (const q of [...this._thunderQueries(movie), ...(extraQueries || [])]) {
      const v = String(q || '').trim();
      if (v && !queries.includes(v)) queries.push(v);
    }

    const provCfg = normalizeProviderSettings(this.config.providers || {}, this.config.regionPreset || 'cn');
    const order = provCfg.subtitleOrder;
    const enabled = provCfg.subtitleEnabled;
    const errors = [];
    const merged = [];
    const seenKeys = new Set();
    let tried = [];
    const providersUsed = [];
    let attempted = 0;
    let osHash = null;

    const addCandidates = (list, provName) => {
      let added = 0;
      for (const c of list || []) {
        if (!c || !c.key) continue;
        if (seenKeys.has(c.key)) continue;
        seenKeys.add(c.key);
        merged.push({ ...c, provider: c.provider || provName });
        added += 1;
      }
      if (added > 0 && !providersUsed.includes(provName)) providersUsed.push(provName);
    };

    const runSearchPass = async (passLang, markForeign = false) => {
      for (const pid of order) {
        if (enabled[pid] === false) continue;
        if (this.circuitBreaker && this.circuitBreaker.isOpen(`sub:${pid}`)) continue;

        if (pid === 'thunder' && this.thunder) {
          attempted += 1;
          try {
            const res = await this.thunder.search({
              queries,
              localCid,
              durationSec: movie.durationSec || 0,
              maxQueries: 5,
              fileName: movie.filename || path.basename(movie.path || ''),
              targetLang: passLang,
            });
            const list = (res.candidates || []).map((c) => (markForeign ? { ...c, isForeignFallback: true } : c));
            addCandidates(list, 'thunder');
            tried = Array.from(new Set([...tried, ...(res.queries || [])]));
            if (this.circuitBreaker) this.circuitBreaker.recordSuccess('sub:thunder');
            if (merged.length >= 12) break;
          } catch (err) {
            if (this.circuitBreaker && isCircuitOutageError(err)) this.circuitBreaker.recordFailure('sub:thunder', err);
            errors.push(`迅雷字幕：${err.message}`);
          }
        } else if (pid === 'assrt' && this.assrt && this.assrt.configured) {
          attempted += 1;
          try {
            const res = await this.assrt.search({ queries, localCid, durationSec: movie.durationSec || 0, targetLang: passLang });
            const list = (res.candidates || []).map((c) => (markForeign ? { ...c, isForeignFallback: true } : c));
            addCandidates(list, 'assrt');
            tried = Array.from(new Set([...tried, ...(res.queries || [])]));
            if (this.circuitBreaker) this.circuitBreaker.recordSuccess('sub:assrt');
            if (merged.length >= 12) break;
          } catch (err) {
            if (this.circuitBreaker && isCircuitOutageError(err)) this.circuitBreaker.recordFailure('sub:assrt', err);
            errors.push(`ASSRT：${err.message}`);
          }
        } else if (pid === 'opensubtitles' && this.opensubtitles && this.opensubtitles.configured) {
          attempted += 1;
          try {
            if (osHash === null && movie.path && fs.existsSync(movie.path)) {
              try { osHash = (await computeOpenSubtitlesHash(movie.path)).hash; } catch (_) { osHash = ''; }
            }
            const res = await this.opensubtitles.search({
              queries,
              moviehash: osHash || '',
              imdbId: movie.meta?.imdbId || '',
              tmdbId: movie.meta?.tmdbId || '',
              year: movie.meta?.year || movie.parsed?.year || '',
              targetLang: passLang,
            });
            const list = (res.candidates || []).map((c) => (markForeign ? { ...c, isForeignFallback: true } : c));
            addCandidates(list, 'opensubtitles');
            tried = Array.from(new Set([...tried, ...(res.queries || [])]));
            if (this.circuitBreaker) this.circuitBreaker.recordSuccess('sub:opensubtitles');
            if (merged.length >= 12) break;
          } catch (err) {
            if (this.circuitBreaker && isCircuitOutageError(err)) this.circuitBreaker.recordFailure('sub:opensubtitles', err);
            errors.push(`OpenSubtitles：${err.message}`);
          }
        } else if (pid === 'subdl' && this.subdl && this.subdl.configured) {
          attempted += 1;
          try {
            const res = await this.subdl.search({
              queries,
              imdbId: movie.meta?.imdbId || '',
              tmdbId: movie.meta?.tmdbId || '',
              year: movie.meta?.year || movie.parsed?.year || '',
              targetLang: passLang,
            });
            const list = (res.candidates || []).map((c) => (markForeign ? { ...c, isForeignFallback: true } : c));
            addCandidates(list, 'subdl');
            tried = Array.from(new Set([...tried, ...(res.queries || [])]));
            if (this.circuitBreaker) this.circuitBreaker.recordSuccess('sub:subdl');
            if (merged.length >= 12) break;
          } catch (err) {
            if (this.circuitBreaker && isCircuitOutageError(err)) this.circuitBreaker.recordFailure('sub:subdl', err);
            errors.push(`Subdl：${err.message}`);
          }
        } else if (pid === 'subsource' && this.subsource && this.subsource.configured) {
          attempted += 1;
          try {
            const res = await this.subsource.search({
              queries,
              imdbId: movie.meta?.imdbId || '',
              year: movie.meta?.year || movie.parsed?.year || '',
              targetLang: passLang,
            });
            const list = (res.candidates || []).map((c) => (markForeign ? { ...c, isForeignFallback: true } : c));
            addCandidates(list, 'subsource');
            tried = Array.from(new Set([...tried, ...(res.queries || [])]));
            if (this.circuitBreaker) this.circuitBreaker.recordSuccess('sub:subsource');
            if (merged.length >= 12) break;
          } catch (err) {
            if (this.circuitBreaker && isCircuitOutageError(err)) this.circuitBreaker.recordFailure('sub:subsource', err);
            errors.push(`SubSource：${err.message}`);
          }
        }
      }
    };

    await runSearchPass(wantLang, false);
    if (!merged.length && allowForeignFallback && wantLang !== 'any') {
      await runSearchPass('en', true);
    }

    merged.sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0));
    if (!merged.length && attempted > 0 && errors.length >= attempted) throw new Error(errors.join('；'));
    return {
      candidates: merged.slice(0, 60),
      info: {
        searchedAt: nowIso(),
        localCid,
        cidError,
        queries: tried,
        provider: providersUsed[0] || 'none',
        providersUsed,
        targetLang: wantLang,
        totalFound: merged.length,
        errors,
      },
    };
  }

  async searchSubtitles(movieId, { extraQueries = [], targetLang = null, allowForeignFallback = false } = {}) {
    const movie = this.getMovie(movieId);
    const sub = this._ensureSub(movie);
    const res = await this._searchSubtitleCandidates(movie, { extraQueries, targetLang, allowForeignFallback });
    sub.candidates = res.candidates;
    sub.searchInfo = res.info;
    movie.updatedAt = nowIso();
    this._saveLibrary();
    this.emit('library:updated', { reason: 'subtitle-search' });
    return res;
  }

  _backupFileOnce(filePath, suffix) {
    const bak = `${filePath}${suffix}`;
    if (fs.existsSync(bak)) return bak;
    fs.copyFileSync(filePath, bak);
    return bak;
  }

  _backupFile(filePath, suffix = '.bak') {
    const bak = backupFileName(filePath, suffix);
    fs.copyFileSync(filePath, bak);
    return bak;
  }

  async _writeManagedSubtitle(movie, ext, buffer, { backupExisting = true, targetLang = null, preferDefaultTag = null } = {}) {
    const safeExt = SUB_EXTS.includes(ext) ? ext : 'srt';
    const wantLang = normSubtitleLang(targetLang || this.config.subtitleLang || 'zh-CN');
    const langTag = subtitleFileLangTag(wantLang);
    const streams = Array.isArray(movie && movie.subtitleStreams) ? movie.subtitleStreams : [];
    const hasDefaultWrongEmbedded = streams.some((s) => s.isDefault && !isLangMatch(s.langCode, wantLang));
    const useDefaultSuffix = preferDefaultTag === null ? hasDefaultWrongEmbedded : Boolean(preferDefaultTag);
    const suffixPart = useDefaultSuffix ? `${langTag}.default` : langTag;

    const videoBase = path.basename(movie.path, path.extname(movie.path));
    const dir = path.dirname(movie.path);
    const target = path.join(dir, `${videoBase}.${suffixPart}.${safeExt}`);
    let backupPath = null;
    let storage = 'video-dir';
    let finalPath = target;
    try {
      if (backupExisting && fs.existsSync(target)) backupPath = this._backupFile(target, '.bak');
      await atomicWriteFile(target, buffer);
    } catch (err) {
      const fallbackable = ['EACCES', 'EPERM', 'EROFS', 'ENOTDIR', 'EISDIR', 'EXDEV', 'ENOENT'];
      if (!fallbackable.includes(err.code)) throw new Error(`写入字幕失败：${err.message}`);
      const fbDir = path.join(this.subtitleFallbackDir, movie.id);
      await ensureDir(fbDir);
      finalPath = path.join(fbDir, `${movie.id}.${suffixPart}.${safeExt}`);
      if (backupExisting && fs.existsSync(finalPath)) backupPath = this._backupFile(finalPath, '.bak');
      await atomicWriteFile(finalPath, buffer);
      storage = 'app-data';
    }
    return { finalPath, backupPath, storage, ext: safeExt, usedDefaultTag: useDefaultSuffix };
  }

  async subtitleApply(movieId, candidateKey, { alignAfter = true, opaqueMask = null } = {}) {
    const gen = this._gen;
    const movie = this.getMovie(movieId);
    const sub = this._ensureSub(movie);
    const cands = Array.isArray(sub.candidates) ? sub.candidates : [];
    let cand = null;
    if (typeof candidateKey === 'number') cand = cands[candidateKey] || null;
    else cand = cands.find((c) => c.key === candidateKey) || null;
    if (!cand) throw new Error('候选字幕不存在，请先重新搜索字幕');
    let url = cand.url;
    let ext = cand.ext || 'srt';
    let filename = cand.name || '';
    let buf = null;

    if (cand.provider === 'opensubtitles' && this.opensubtitles) {
      const dl = await this.opensubtitles.download(cand);
      buf = dl.buffer;
      ext = dl.ext || ext;
      filename = dl.filename || filename;
    } else if (cand.provider === 'subdl' && this.subdl) {
      const dl = await this.subdl.download(cand);
      buf = dl.buffer;
      ext = dl.ext || ext;
      filename = dl.filename || filename;
    } else if (cand.provider === 'subsource' && this.subsource) {
      const dl = await this.subsource.download(cand);
      buf = dl.buffer;
      ext = dl.ext || ext;
      filename = dl.filename || filename;
    } else {
      if (cand.provider === 'assrt') {
        const resolved = await this.assrt.resolveCandidate(cand);
        url = resolved.url;
        ext = resolved.ext || ext;
        filename = resolved.filename || filename;
      }
      if (!url) throw new Error('该候选字幕没有可用的下载地址');
      buf = await this.httpClient.request(url, {
        headers: { 'User-Agent': DOWNLOAD_UA, Accept: '*/*' }, responseType: 'buffer', timeoutMs: 30000,
      });
    }

    if (this._gen !== gen) throw new Error('片库已清空，字幕任务已取消');
    if (!buf || buf.length < 40) throw new Error('字幕下载失败：文件为空或过小');
    if (isZipBuffer(buf)) {
      const picked = pickBestSubtitleFromZip(buf, { targetLang: this.config.subtitleLang });
      if (!picked) throw new Error('压缩包内未找到可用字幕文件（.srt/.ass/.ssa/.vtt）');
      buf = picked.buffer;
      filename = picked.name || filename;
      ext = picked.ext || ext;
    }
    if (!buf || buf.length < 80) throw new Error('字幕下载失败：文件为空或过小');
    const head = buf.subarray(0, 200).toString('utf8').trim().toLowerCase();
    if (head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('<?xml')) throw new Error('字幕下载失败：返回的是网页而不是字幕文件');
    const decoded = detectAndDecode(buf);
    if (!decoded.text || !decoded.text.trim()) throw new Error('字幕下载失败：内容为空');
    let normalizedExt = SUB_EXTS.includes(ext) ? ext : (SUB_EXTS.includes((filename.match(/\.([a-z0-9]+)$/i) || [])[1] || '').toLowerCase() ? (filename.match(/\.([a-z0-9]+)$/i) || [])[1].toLowerCase() : 'srt');
    const parsed = parseSubtitle(decoded.text, normalizedExt);
    if (!parsed.cues.length) throw new Error('下载的字幕无法解析出有效对白，已放弃写入');

    const useOpaqueMask = opaqueMask === null ? Boolean(this.config.opaqueMaskMode) : Boolean(opaqueMask);
    let outText = decoded.text.replace(/^﻿/, '');
    if (useOpaqueMask) {
      outText = generateOpaqueMaskAss(parsed.cues, { title: movie.meta?.title || movie.parsed?.cleanTitle || movie.filename });
      normalizedExt = 'ass';
    }
    const detectedLang = detectLangFromText(decoded.text);
    const activeLang = detectedLang.langCode !== 'und' ? detectedLang.langCode : normSubtitleLang(this.config.subtitleLang || 'zh-CN');
    const utf8 = Buffer.from(outText, 'utf8');
    const written = await this._writeManagedSubtitle(movie, normalizedExt, utf8, {
      backupExisting: true,
      targetLang: cand.isForeignFallback ? activeLang : this.config.subtitleLang,
    });

    // Remove our previous managed file if the new candidate uses a different path (backed up first).
    const oldActive = sub.activePath;
    let oldBackup = null;
    if (oldActive && fs.existsSync(oldActive) && path.resolve(oldActive) !== path.resolve(written.finalPath)
        && sub.source && sub.source !== 'local' && path.dirname(path.resolve(oldActive)) === path.dirname(path.resolve(movie.path))
        && /\.(?:zh|zh-TW|en|ja|ko)(?:\.default)?\.(srt|ass|ssa)$/i.test(oldActive)) {
      try {
        oldBackup = this._backupFile(oldActive, '.bak');
        fs.unlinkSync(oldActive);
      } catch (_) { /* keep old file if removal fails */ }
    }
    const now = nowIso();
    const logs = [{
      at: now, action: 'apply',
      message: `已下载字幕「${cand.label || cand.simpleName || filename}」：${decoded.encoding} → UTF-8，${parsed.cues.length} 条对白${useOpaqueMask ? '（已启用硬字幕全黑底遮罩）' : ''}`,
      provider: cand.provider || 'thunder', path: written.finalPath,
    }];
    if (written.usedDefaultTag) logs.push({ at: now, action: 'apply', message: `检测到非目标语言的默认内置字幕轨，已使用优先命名 ${path.basename(written.finalPath)} 提升外挂权重` });
    if (written.backupPath) logs.push({ at: now, action: 'apply', message: `已备份原同名外挂字幕：${path.basename(written.backupPath)}` });
    if (oldBackup) logs.push({ at: now, action: 'apply', message: `上一条字幕已备份：${path.basename(oldBackup)}` });
    if (written.storage === 'app-data') logs.push({ at: now, action: 'apply', message: '视频所在磁盘不可写，字幕已改存到应用数据目录（播放时会显式加载）' });
    if (cand.hashMatch) logs.push({ at: now, action: 'apply', message: '本地 CID 与字幕 CID 精确匹配（同一文件）' });
    const allExternals = this._detectLocalSubtitles(movie.path);
    const newSub = {
      status: 'unchecked',
      activePath: written.finalPath,
      ext: written.ext,
      storage: written.storage,
      source: cand.provider || 'thunder',
      candidateKey: cand.key,
      candidateLabel: cand.label || cand.simpleName || filename,
      candidateName: filename,
      candidateDurationSec: cand.durationSec || 0,
      languageText: cand.languageText || langLabel(activeLang),
      activeLang,
      activeLangLabel: langLabel(activeLang),
      langMatchesTarget: isLangMatch(activeLang, this.config.subtitleLang),
      isOpaqueMask: useOpaqueMask,
      usedDefaultTag: Boolean(written.usedDefaultTag),
      externalSubtitles: allExternals,
      hashMatch: Boolean(cand.hashMatch),
      downloadedEncoding: decoded.encoding,
      downloadedAt: now,
      backupPath: written.backupPath || null,
      origBackupPath: null,
      manualOffsetSec: 0,
      cuesCount: parsed.cues.length,
      candidates: cands,
      searchInfo: sub.searchInfo || null,
      logs: [...logs, ...(sub.logs || [])].slice(0, 50),
    };
    movie.sub = newSub;
    movie.updatedAt = now;
    this._saveLibrary();
    this.emit('library:updated', { reason: 'subtitle-apply' });
    if (alignAfter) return this._alignCurrentSubtitle(movie);
    return movie;
  }

  _envKey(filePath) {
    try {
      const st = fs.statSync(filePath);
      return `${filePath}|${st.size}|${Math.round(st.mtimeMs)}`;
    } catch (_) { return filePath; }
  }

  _cacheEnvelope(key, env) {
    this._envCache.set(key, env);
    while (this._envCache.size > 6) {
      const oldest = this._envCache.keys().next().value;
      this._envCache.delete(oldest);
    }
  }

  _mismatchFallback(movie, sub, message, extra = {}) {
    const now = nowIso();
    const prevLogs = Array.isArray(sub.logs) ? sub.logs : [];
    movie.sub = {
      ...sub,
      status: 'mismatch',
      summary: `🔴 疑似不匹配 · 建议换源：${message}`,
      reasons: [message],
      score: 0,
      scale: 1,
      driftDetected: false,
      segments: [],
      torn: false,
      alignedAt: now,
      manualOffsetSec: 0,
      ...extra,
      logs: [{ at: now, action: 'align', status: 'mismatch', message: `🔴 ${message}` }, ...prevLogs].slice(0, 50),
    };
    movie.updatedAt = now;
    this._saveLibrary();
    this.emit('library:updated', { reason: 'align' });
    return movie;
  }

  async _alignCurrentSubtitle(movie) {
    const gen = this._gen;
    const sub = this._ensureSub(movie);
    if (!sub.activePath || !fs.existsSync(sub.activePath)) {
      sub.status = 'none';
      sub.summary = '⚪ 缺字幕：当前没有可用的外挂字幕文件';
      return movie;
    }
    let decoded;
    let parsed;
    try {
      const buf = fs.readFileSync(sub.activePath);
      decoded = detectAndDecode(buf);
      parsed = parseSubtitle(decoded.text, sub.ext || path.extname(sub.activePath));
    } catch (err) {
      return this._mismatchFallback(movie, sub, `字幕文件读取或解析失败：${err.message}`);
    }
    if (!parsed.cues.length) {
      return this._mismatchFallback(movie, sub, '字幕文件无法解析出有效对白，建议换源', { subEndSec: 0 });
    }

    let result;
    try {
      if (!movie.durationSec && this.ffmpegPath && this._probe) {
        try {
          const probed = await this._probe(this.ffmpegPath, movie.path);
          if (probed && probed.durationSec > 0) movie.durationSec = probed.durationSec;
        } catch (_) { /* ignore probe failure */ }
      }
      const dur = Number(movie.durationSec) || 0;
      const minFastSec = Number.isFinite(this.alignOptions && this.alignOptions.fastSeekMinDurationSec)
        ? this.alignOptions.fastSeekMinDurationSec
        : FAST_SEEK_MIN_DURATION_SEC;
      if (dur >= minFastSec && this.ffmpegPath) {
        result = await alignCuesToVideo({
          videoPath: movie.path,
          ffmpegPath: this.ffmpegPath,
          cues: parsed.cues,
          durationSec: dur,
          options: this.alignOptions,
        });
      } else {
        const key = this._envKey(movie.path);
        let env = this._envCache.get(key) || null;
        if (!env) {
          env = await extractAudioEnvelope(movie.path, this.ffmpegPath, { durationSec: dur });
          this._cacheEnvelope(key, env);
        }
        if (!movie.durationSec && env && env.length) movie.durationSec = round(env.length * 0.05, 2);
        result = computeAlignmentFromEnvelope({
          envelope: env, cues: parsed.cues, durationSec: movie.durationSec || 0, options: this.alignOptions,
        });
        if (!result.sampling) {
          result.sampling = {
            mode: 'full',
            videoSec: round(movie.durationSec || (env ? env.length * 0.05 : 0), 2),
            extractedSec: round(env ? env.length * 0.05 : 0, 2),
            fallback: false,
          };
        }
      }
    } catch (err) {
      result = {
        engine: 'cinevault-audio-align@2.0-fastseek', status: 'mismatch', score: 0, scale: 1, scaleLabel: '原速', offsetSec: 0,
        driftDetected: false, torn: false, spreadSec: 0, medianDeviationSec: 0, segments: [], durationSec: movie.durationSec || 0,
        subEndSec: round(mediaEndMs(parsed.cues) / 1000, 2), reasons: [`对轴分析失败：${err.message}`], scaleResults: [],
        summary: `🔴 疑似不匹配 · 建议换源：${err.message}`, analysedAt: nowIso(),
      };
    }

    if (gen !== this._gen) return movie; // library cleared mid-flight: never rewrite subtitle files
    const now = nowIso();
    const prevLogs = Array.isArray(sub.logs) ? sub.logs : [];
    const logEntry = {
      at: now, action: 'align', status: result.status, score: result.score,
      offsetSec: result.offsetSec, scale: result.scale, message: result.summary,
    };
    const ext = sub.ext || path.extname(sub.activePath).slice(1).toLowerCase();
    let origBackupPath = sub.origBackupPath || null;
    let encoding = decoded.encoding;

    if (result.status === 'calibrated') {
      try {
        if (!origBackupPath || !fs.existsSync(origBackupPath)) {
          origBackupPath = this._backupFileOnce(sub.activePath, '.orig.bak');
        }
        const rewritten = rewriteSubtitle(decoded.text, ext, {
          scale: result.scale, offsetMs: Math.round(result.offsetSec * 1000),
        });
        await atomicWriteFile(sub.activePath, Buffer.from(rewritten.replace(/^﻿/, ''), 'utf8'));
        encoding = 'utf-8';
        const notes = [];
        if (decoded.encoding !== 'utf-8' && decoded.encoding !== 'utf-8-bom') notes.push(`编码 ${decoded.encoding} → UTF-8`);
        notes.push(`已重写时间轴（原字幕备份 ${path.basename(origBackupPath)}）`);
        logEntry.message += `；${notes.join('，')}`;
      } catch (err) {
        logEntry.message += `；时间轴重写失败：${err.message}（未损坏原文件）`;
        result.status = 'mismatch';
        result.reasons = [`时间轴重写失败：${err.message}`];
        result.summary = `🔴 疑似不匹配 · 建议换源：${result.reasons[0]}`;
        logEntry.status = 'mismatch';
        logEntry.message = result.summary;
      }
    } else if (result.status === 'aligned' && decoded.encoding !== 'utf-8' && decoded.encoding !== 'utf-8-bom') {
      try {
        if (!origBackupPath || !fs.existsSync(origBackupPath)) origBackupPath = this._backupFileOnce(sub.activePath, '.orig.bak');
        await atomicWriteFile(sub.activePath, Buffer.from(decoded.text.replace(/^﻿/, ''), 'utf8'));
        encoding = 'utf-8';
        logEntry.message += `；编码 ${decoded.encoding} → UTF-8（原字幕备份 ${path.basename(origBackupPath)}）`;
      } catch (err) {
        logEntry.message += `；编码转 UTF-8 失败：${err.message}`;
      }
    }

    const isCalibrated = result.status === 'calibrated';
    movie.sub = {
      ...sub,
      ...result,
      matchMode: 'audio-align',
      durationCheck: null,
      summary: result.summary,
      encoding,
      origBackupPath,
      cuesCount: parsed.cues.length,
      alignedAt: now,
      manualOffsetSec: isCalibrated ? 0 : (sub.manualOffsetSec || 0),
      logs: [logEntry, ...prevLogs].slice(0, 50),
    };
    movie.updatedAt = now;
    this._saveLibrary();
    this.emit('library:updated', { reason: 'align' });
    return movie;
  }

  /** Fast-mode subtitle verification: parse subtitle & compare duration only, zero audio extraction. */
  async _quickMatchSubtitle(movie) {
    const gen = this._gen;
    const sub = this._ensureSub(movie);
    if (!sub.activePath || !fs.existsSync(sub.activePath)) {
      sub.status = 'none';
      sub.summary = '⚪ 缺字幕：当前没有可用的外挂字幕文件';
      return movie;
    }
    let decoded;
    let parsed;
    try {
      const buf = fs.readFileSync(sub.activePath);
      decoded = detectAndDecode(buf);
      parsed = parseSubtitle(decoded.text, sub.ext || path.extname(sub.activePath));
    } catch (err) {
      return this._mismatchFallback(movie, sub, `字幕文件读取或解析失败：${err.message}`, { matchMode: 'subtitle-only' });
    }
    if (!parsed.cues.length) {
      return this._mismatchFallback(movie, sub, '字幕文件无法解析出有效对白，建议换源', { subEndSec: 0, matchMode: 'subtitle-only' });
    }
    if (!movie.durationSec && this.ffmpegPath && this._probe) {
      try {
        const probed = await this._probe(this.ffmpegPath, movie.path);
        if (probed && probed.durationSec > 0) movie.durationSec = probed.durationSec;
      } catch (_) { /* ignore */ }
    }
    if (gen !== this._gen) return movie;
    const dur = Number(movie.durationSec) || 0;
    const subEndSec = round(mediaEndMs(parsed.cues) / 1000, 2);
    const shorterTol = Math.max(120, dur * 0.15);
    const longerTol = Math.max(60, dur * 0.10);
    const diffSec = dur > 0 ? round(subEndSec - dur, 2) : 0;
    if (dur > 180 && subEndSec > 0 && ((dur - subEndSec > shorterTol) || (subEndSec - dur > longerTol))) {
      return this._mismatchFallback(
        movie,
        sub,
        `极速时长比对发现字幕与影片时长差异过大（字幕 ${formatDuration(subEndSec)} vs 影片 ${formatDuration(dur)}），疑似错片或分盘字幕，建议换源`,
        {
          matchMode: 'subtitle-only',
          durationSec: round(dur, 2),
          subEndSec,
          durationCheck: { ok: false, videoSec: round(dur, 2), subEndSec, diffSec },
          sampling: { mode: 'subtitle-only', videoSec: round(dur, 2), extractedSec: 0, fallback: false },
          cuesCount: parsed.cues.length,
        },
      );
    }
    const now = nowIso();
    const prevLogs = Array.isArray(sub.logs) ? sub.logs : [];
    const summary = dur > 0
      ? `🔵 已配字幕（极速模式 · 时长吻合：字幕 ${formatDuration(subEndSec)} / 影片 ${formatDuration(dur)}，未做音轨对轴）`
      : `🔵 已配字幕（极速模式 · 共 ${parsed.cues.length} 条对白，未做音轨对轴）`;
    const logEntry = { at: now, action: 'quick-match', status: 'matched', message: summary };
    movie.sub = {
      ...sub,
      status: 'matched',
      matchMode: 'subtitle-only',
      score: 0,
      scale: 1,
      scaleLabel: '未对轴（极速模式）',
      offsetSec: 0,
      driftDetected: false,
      torn: false,
      spreadSec: 0,
      medianDeviationSec: 0,
      segments: [],
      reasons: [],
      sampling: { mode: 'subtitle-only', videoSec: round(dur, 2), extractedSec: 0, fallback: false },
      durationSec: round(dur, 2),
      subEndSec,
      durationCheck: { ok: true, videoSec: round(dur, 2), subEndSec, diffSec },
      encoding: decoded.encoding,
      cuesCount: parsed.cues.length,
      alignedAt: now,
      summary,
      logs: [logEntry, ...prevLogs].slice(0, 50),
    };
    movie.updatedAt = now;
    this._saveLibrary();
    this.emit('library:updated', { reason: 'quick-match' });
    return movie;
  }

  _hasTargetActiveSubtitle(movie) {
    if (!movie || !movie.sub || !movie.sub.activePath || !fs.existsSync(movie.sub.activePath)) return false;
    if (movie.sub.status === 'mismatch') return false;
    const wantLang = normSubtitleLang(this.config.subtitleLang || 'zh-CN');
    if (wantLang === 'any') return true;
    const activeLang = movie.sub.activeLang;
    if (!activeLang || activeLang === 'und') return true;
    return isLangMatch(activeLang, wantLang);
  }

  async _searchAndApplyTop(movieId, { alignAfter = true } = {}) {
    const search = await this.searchSubtitles(movieId);
    const movie = this.getMovie(movieId);
    if (!search.candidates.length) {
      // Optional Pillar 4 auto AI translate fallback when enabled and AI is configured
      if (this.config.autoAiTranslateFallback && this.ai && this.ai.isEnabled()) {
        try {
          const textStream = (movie.subtitleStreams || []).find((s) => s.isText && !s.isBitmap);
          if (textStream && this.ffmpegPath) {
            await this.extractEmbeddedSubtitleTrack(movieId, textStream.subIndex, { convertToSimplified: false, applyAsActive: true });
            return await this.aiTranslateSubtitle(movieId, { targetLang: this.config.subtitleLang, mode: 'target-only', alignAfter });
          }
          const foreign = await this.searchSubtitles(movieId, { allowForeignFallback: true });
          if (foreign.candidates.length) {
            await this.subtitleApply(movieId, foreign.candidates[0].key, { alignAfter: false });
            return await this.aiTranslateSubtitle(movieId, { targetLang: this.config.subtitleLang, mode: 'target-only', alignAfter });
          }
        } catch (_) { /* fall through to normal none status */ }
      }
      const sub = this._ensureSub(movie);
      const hasActive = Boolean(sub.activePath && fs.existsSync(sub.activePath));
      if (!hasActive) {
        sub.status = 'none';
        sub.summary = '⚪ 缺字幕：未找到目标语言字幕，可切换字幕源、用 AI 翻译外语字幕，或到 SubHD 手动查找';
        sub.candidates = [];
      }
      const now = nowIso();
      sub.logs = [{ at: now, action: 'search', message: `自动检索未找到可用字幕（尝试词：${(search.info.queries || []).join('、') || '无'}）` }, ...(sub.logs || [])].slice(0, 50);
      movie.updatedAt = now;
      this._saveLibrary();
      this.emit('library:updated', { reason: 'subtitle-search' });
      return movie;
    }
    return this.subtitleApply(movieId, search.candidates[0].key, { alignAfter });
  }

  /** Align current subtitle; if missing or wrong language, search and apply the best target-language candidate automatically. */
  async alignMovie(movieId, { mode = 'standard' } = {}) {
    const alignMode = normAlignMode(mode);
    const movie = this.getMovie(movieId);
    const sub = this._ensureSub(movie);
    const hasTargetActive = this._hasTargetActiveSubtitle(movie);
    if (!hasTargetActive && this._hasMatchingEmbeddedSubtitle(movie)) {
      const embSub = this._newSubFromEmbedded(movie.subtitleStreams || [], sub.logs || []);
      if (embSub) {
        const oldActivePath = sub.activePath || null;
        const hadSupersededExternal = Boolean(oldActivePath && fs.existsSync(oldActivePath));
        let disabledPath = null;
        if (hadSupersededExternal && sub.source && sub.source !== 'local') {
          disabledPath = this._disableSupersededActiveSubtitle(oldActivePath);
        }
        const remainingExternals = movie.path ? this._detectLocalSubtitles(movie.path) : (sub.externalSubtitles || []);
        const extraLogs = [];
        if (disabledPath) {
          extraLogs.push({
            at: nowIso(),
            action: 'disable-superseded',
            message: `检测到匹配的内置字幕轨，已自动停用旧失效外挂字幕：${path.basename(oldActivePath)} → ${path.basename(disabledPath)}`,
          });
        } else if (hadSupersededExternal) {
          extraLogs.push({
            at: nowIso(),
            action: 'embedded-switch',
            message: `已切换至匹配的内置字幕轨，忽略失效/非目标外挂字幕：${path.basename(oldActivePath)}`,
          });
        }
        movie.sub = {
          ...embSub,
          externalSubtitles: remainingExternals,
          logs: [...extraLogs, ...(embSub.logs || [])].slice(0, 50),
        };
        movie.updatedAt = nowIso();
        this._saveLibrary();
        this.emit('library:updated', { reason: 'subtitle-embedded-match', movieId });
        return movie;
      }
    }
    const wantLang = normSubtitleLang(this.config.subtitleLang || 'zh-CN');
    const hasTargetLangFile = Boolean(sub.activePath && fs.existsSync(sub.activePath) && (
      wantLang === 'any' || !sub.activeLang || sub.activeLang === 'und' || isLangMatch(sub.activeLang, wantLang)
    ));
    if (alignMode === 'subtitle-only') {
      if (hasTargetActive || hasTargetLangFile) {
        if (sub.status === 'aligned' || sub.status === 'calibrated') return movie;
        return this._quickMatchSubtitle(movie);
      }
      const updated = await this._searchAndApplyTop(movieId, { alignAfter: false });
      if (updated && updated.sub && updated.sub.activePath && fs.existsSync(updated.sub.activePath)) {
        return this._quickMatchSubtitle(updated);
      }
      return updated;
    }
    if (hasTargetActive || hasTargetLangFile) return this._alignCurrentSubtitle(movie);
    return this._searchAndApplyTop(movieId, { alignAfter: true });
  }

  async subtitleSearchAndApplyTop(movieId) {
    const movie = this.getMovie(movieId);
    const sub = this._ensureSub(movie);
    if (sub.activePath && fs.existsSync(sub.activePath) && sub.status === 'unchecked') {
      // Replacing an existing subtitle is fine; candidate apply backs up old files.
    }
    return this._searchAndApplyTop(movieId);
  }

  async subtitleManualShift(movieId, deltaSec) {
    const movie = this.getMovie(movieId);
    const sub = this._ensureSub(movie);
    const delta = Number(deltaSec);
    if (!Number.isFinite(delta) || delta === 0) throw new Error('微调秒数无效');
    if (Math.abs(delta) > 60) throw new Error('单次微调不能超过 60 秒');
    if (!sub.activePath || !fs.existsSync(sub.activePath)) throw new Error('当前没有可调整的字幕文件');
    const buf = fs.readFileSync(sub.activePath);
    const decoded = detectAndDecode(buf);
    const ext = sub.ext || path.extname(sub.activePath).slice(1).toLowerCase();
    if (!parseSubtitle(decoded.text, ext).cues.length) throw new Error('字幕文件无法解析，无法微调');
    let origBackupPath = sub.origBackupPath || null;
    if (!origBackupPath || !fs.existsSync(origBackupPath)) origBackupPath = this._backupFileOnce(sub.activePath, '.orig.bak');
    const rewritten = rewriteSubtitle(decoded.text, ext, { scale: 1, offsetMs: Math.round(delta * 1000) });
    await atomicWriteFile(sub.activePath, Buffer.from(rewritten.replace(/^﻿/, ''), 'utf8'));
    const manual = round((Number(sub.manualOffsetSec) || 0) + delta, 3);
    const now = nowIso();
    const driftNote = sub.driftDetected ? `，引擎帧率校正 ×${Number(sub.scale).toFixed(5)}` : '';
    const scoreNote = sub.score ? `，引擎相关度 ${Number(sub.score).toFixed(2)}` : '';
    sub.status = 'calibrated';
    sub.manualOffsetSec = manual;
    sub.encoding = 'utf-8';
    sub.origBackupPath = origBackupPath;
    sub.alignedAt = sub.alignedAt || now;
    sub.summary = `🟡 已自动校准：手动微调累计 ${fmtSigned(manual)}s${driftNote}${scoreNote}`;
    sub.reasons = [];
    sub.logs = [{ at: now, action: 'manual', status: 'calibrated', message: `手动微调 ${fmtSigned(delta)}s（累计 ${fmtSigned(manual)}s），状态标记为已校准`, offsetSec: delta }, ...(sub.logs || [])].slice(0, 50);
    movie.updatedAt = now;
    this._saveLibrary();
    this.emit('library:updated', { reason: 'manual-shift' });
    return movie;
  }

  async subtitleRestore(movieId) {
    const movie = this.getMovie(movieId);
    const sub = this._ensureSub(movie);
    if (!sub.origBackupPath || !fs.existsSync(sub.origBackupPath)) throw new Error('没有可还原的原始字幕备份（.orig.bak）');
    if (!sub.activePath) throw new Error('当前字幕路径不存在');
    await atomicWriteFile(sub.activePath, fs.readFileSync(sub.origBackupPath));
    const now = nowIso();
    sub.status = 'unchecked';
    sub.manualOffsetSec = 0;
    sub.score = 0;
    sub.scale = 1;
    sub.scaleLabel = '原速';
    sub.offsetSec = 0;
    sub.driftDetected = false;
    sub.torn = false;
    sub.segments = [];
    sub.reasons = [];
    sub.encoding = null;
    sub.summary = '⏳ 已还原原字幕，等待重新检查';
    sub.logs = [{ at: now, action: 'restore', status: 'unchecked', message: `已还原原始字幕（${path.basename(sub.origBackupPath)}），请重新检查/校准` }, ...(sub.logs || [])].slice(0, 50);
    movie.updatedAt = now;
    this._saveLibrary();
    this.emit('library:updated', { reason: 'subtitle-restore' });
    return movie;
  }

  async getVtt(movieId) {
    const movie = this.getMovie(movieId);
    const sub = this._ensureSub(movie);
    if (!sub.activePath || !fs.existsSync(sub.activePath)) return 'WEBVTT\n\n';
    const decoded = detectAndDecode(fs.readFileSync(sub.activePath));
    const parsed = parseSubtitle(decoded.text, sub.ext || path.extname(sub.activePath));
    return toVtt(parsed.cues);
  }

  async getEmbeddedVtt(movieId, subIndex = null) {
    const movie = this.getMovie(movieId);
    const streams = Array.isArray(movie.subtitleStreams) ? movie.subtitleStreams : [];
    const textStreams = streams.filter((s) => s && s.isText && !s.isBitmap);
    if (!textStreams.length) throw new Error('该影片没有可预览的内置文本字幕轨');
    let stream = null;
    if (subIndex !== null && subIndex !== undefined && subIndex !== '') {
      const idx = Number(subIndex);
      stream = textStreams.find((s) => s.subIndex === idx) || null;
    }
    if (!stream) {
      stream = textStreams.find((s) => this._isEmbeddedStreamTargetMatch(s)) || textStreams[0];
    }
    if (!this.ffmpegPath) throw new Error('未找到 ffmpeg，无法读取内置字幕轨');
    const extracted = await extractEmbeddedSubtitle(this.ffmpegPath, movie.path, stream.subIndex, { codec: stream.codec });
    const parsed = parseSubtitle(extracted.text, extracted.ext.slice(1));
    return {
      vtt: toVtt(parsed.cues),
      subIndex: stream.subIndex,
      langCode: stream.langCode || 'und',
      langLabel: stream.langLabel || langLabel(stream.langCode || 'und'),
      title: stream.title || '',
    };
  }

  alignAllStart({ ids = null, auto = false, mode = null } = {}) {
    if (this._alignPromise) return this.getJobsStatus().align;
    const explicit = Array.isArray(ids);
    if (this.alignJob && this.alignJob.status === 'paused' && !explicit) return this.alignAllResume();
    if (explicit && this.alignJob && this.alignJob.status === 'paused' && this._alignPromise) return this.getJobsStatus().align;
    const alignMode = normAlignMode(mode || this.config.alignMode);
    const queue = explicit ? ids.filter((id) => this.library.movies[id]) : this.listMovies().map((m) => m.id);
    const missingCount = queue.filter((id) => {
      const m = this.library.movies[id];
      return m && !isCameraClipMovie(m) && !this._hasTargetActiveSubtitle(m) && !this._hasMatchingEmbeddedSubtitle(m);
    }).length;
    const job = {
      type: 'align',
      status: 'running',
      paused: false,
      mode: alignMode,
      phase: missingCount > 0 ? 'download' : 'align',
      phaseLabel: missingCount > 0
        ? '1/2 极速批量配字幕'
        : (alignMode === 'subtitle-only' ? '快速时长比对' : '三段快速对轴'),
      downloadIndex: 0,
      downloadTotal: missingCount,
      downloaded: 0,
      noneIds: [],
      failedIds: [],
      index: 0,
      queue,
      total: queue.length,
      processed: 0,
      aligned: 0,
      calibrated: 0,
      matched: 0,
      mismatch: 0,
      none: 0,
      failed: 0,
      current: null,
      auto: Boolean(auto),
      startedAt: nowIso(),
      updatedAt: nowIso(),
    };
    this.alignJob = job;
    this._saveAlignJob();
    this.emit('align:progress', this._publicJob(job));
    const wrapped = this._runAlignJob(job, this._gen).finally(() => { if (this._alignPromise === wrapped) this._alignPromise = null; });
    this._alignPromise = wrapped;
    return this._publicJob(job);
  }

  async _runAlignJob(job, gen = this._gen) {
    try {
      const alignMode = normAlignMode(job.mode || this.config.alignMode);
      job.mode = alignMode;
      if (!Array.isArray(job.noneIds)) job.noneIds = [];
      if (!Array.isArray(job.failedIds)) job.failedIds = [];

      // Phase 1 (decoupled): batch-search and download missing subtitles for the entire queue FIRST
      // so all movies get subtitles within seconds instead of being blocked behind audio extraction.
      if (job.phase === 'download') {
        job.phaseLabel = '1/2 极速批量配字幕';
        for (; job.downloadIndex < job.queue.length; job.downloadIndex += 1) {
          while (job.paused) { if (this._shutdown || gen !== this._gen) return; await sleep(120); }
          if (gen !== this._gen) return;
          const id = job.queue[job.downloadIndex];
          const movie = this.library.movies[id];
          if (!movie || isCameraClipMovie(movie)) continue;
          if (this._hasTargetActiveSubtitle(movie) || this._hasMatchingEmbeddedSubtitle(movie)) continue;
          const title = movie.parsed?.cleanTitle || movie.parsed?.rawStem || movie.filename;
          job.current = `配字幕 · ${title}`;
          job.updatedAt = nowIso();
          this.emit('align:progress', this._publicJob(job));
          try {
            const updated = await this._searchAndApplyTop(id, { alignAfter: false });
            if (gen !== this._gen) return;
            if (updated && updated.sub && updated.sub.activePath && fs.existsSync(updated.sub.activePath)) {
              job.downloaded = (job.downloaded || 0) + 1;
            } else if (!job.noneIds.includes(id)) {
              job.noneIds.push(id);
            }
          } catch (err) {
            if (gen !== this._gen) return;
            job.failed += 1;
            if (!job.failedIds.includes(id)) job.failedIds.push(id);
            const sub = this._ensureSub(movie);
            sub.logs = [{ at: nowIso(), action: 'error', message: `批量检索字幕失败：${err.message}` }, ...(sub.logs || [])].slice(0, 50);
            movie.updatedAt = nowIso();
            this._saveLibrary();
            this.emit('library:updated', { reason: 'align-error' });
          }
          if (gen !== this._gen) return;
          job.updatedAt = nowIso();
          this._saveAlignJob();
          this.emit('align:progress', this._publicJob(job));
        }
        if (gen !== this._gen) return;
        job.phase = 'align';
        job.phaseLabel = alignMode === 'subtitle-only' ? '2/2 快速时长比对' : '2/2 三段快速对轴';
        job.updatedAt = nowIso();
        this._saveAlignJob();
        this.emit('align:progress', this._publicJob(job));
      }

      // Phase 2: fast duration verification (subtitle-only) or 3-segment Fast-Seek audio alignment (standard).
      if (!job.phaseLabel) {
        job.phaseLabel = alignMode === 'subtitle-only' ? '快速时长比对' : '三段快速对轴';
      }
      for (; job.index < job.queue.length; job.index += 1) {
        while (job.paused) { if (this._shutdown || gen !== this._gen) return; await sleep(120); }
        if (gen !== this._gen) return;
        const id = job.queue[job.index];
        const movie = this.library.movies[id];
        if (!movie) { job.processed = job.index + 1; continue; }
        if (job.failedIds.includes(id)) {
          job.processed = job.index + 1;
          job.updatedAt = nowIso();
          this._saveAlignJob();
          this.emit('align:progress', this._publicJob(job));
          continue;
        }
        if (job.noneIds.includes(id)) {
          job.none += 1;
          job.processed = job.index + 1;
          job.updatedAt = nowIso();
          this._saveAlignJob();
          this.emit('align:progress', this._publicJob(job));
          continue;
        }
        job.current = movie.parsed?.cleanTitle || movie.parsed?.rawStem || movie.filename;
        try {
          const updated = await this.alignMovie(id, { mode: alignMode });
          if (gen !== this._gen) return;
          const st = updated.sub?.status;
          if (st === 'aligned') job.aligned += 1;
          else if (st === 'calibrated') job.calibrated += 1;
          else if (st === 'matched') job.matched = (job.matched || 0) + 1;
          else if (st === 'mismatch') job.mismatch += 1;
          else job.none += 1;
        } catch (err) {
          if (gen !== this._gen) return;
          job.failed += 1;
          const sub = this._ensureSub(movie);
          sub.logs = [{ at: nowIso(), action: 'error', message: `批量字幕检查失败：${err.message}` }, ...(sub.logs || [])].slice(0, 50);
          movie.updatedAt = nowIso();
          this._saveLibrary();
          this.emit('library:updated', { reason: 'align-error' });
        }
        if (gen !== this._gen) return;
        job.processed = job.index + 1;
        job.updatedAt = nowIso();
        this._saveAlignJob();
        this.emit('align:progress', this._publicJob(job));
      }
      if (gen !== this._gen) return;
      job.status = 'done'; job.paused = false; job.current = null; job.finishedAt = nowIso(); job.updatedAt = job.finishedAt;
      job.message = alignMode === 'subtitle-only'
        ? `极速配字幕完成：🔵 已配字幕 ${job.matched || 0} 部${job.aligned || job.calibrated ? `（已有 🟢${job.aligned || 0} 🟡${job.calibrated || 0}）` : ''}${job.mismatch ? `，🔴 时长异常 ${job.mismatch} 部` : ''}${job.none ? `，⚪ 缺字幕 ${job.none} 部` : ''}`
        : `字幕完成：🟢 已对齐 ${job.aligned || 0} 部，🟡 已校准 ${job.calibrated || 0} 部${job.matched ? `，🔵 内置已匹配 ${job.matched} 部` : ''}${job.mismatch ? `，🔴 疑似不匹配 ${job.mismatch} 部` : ''}${job.none ? `，⚪ 缺字幕 ${job.none} 部` : ''}`;
      this.lastAlign = this._publicJob(job);
      this.alignJob = null;
      try { fs.unlinkSync(this.alignJobPath); } catch (_) { /* ignore */ }
      this.emit('align:progress', this.lastAlign);
      this.emit('library:updated', { reason: 'align-done' });
    } catch (err) {
      if (gen !== this._gen) return;
      job.status = 'error'; job.paused = false; job.error = err.message; job.finishedAt = nowIso();
      this.lastAlign = this._publicJob(job);
      this.alignJob = null;
      try { fs.unlinkSync(this.alignJobPath); } catch (_) { /* ignore */ }
      this.emit('align:progress', this.lastAlign);
    }
  }

  alignAllPause() {
    const job = this.alignJob;
    if (!job || job.status !== 'running') return this.getJobsStatus().align;
    job.paused = true; job.status = 'paused'; job.updatedAt = nowIso();
    this._saveAlignJob();
    const pub = this._publicJob(job);
    this.emit('align:progress', pub);
    return pub;
  }

  alignAllResume() {
    const job = this.alignJob;
    if (!job || job.status !== 'paused') return this.getJobsStatus().align;
    job.paused = false; job.status = 'running'; job.updatedAt = nowIso();
    this._saveAlignJob();
    this.emit('align:progress', this._publicJob(job));
    if (!this._alignPromise) {
      const wrapped = this._runAlignJob(job, this._gen).finally(() => { if (this._alignPromise === wrapped) this._alignPromise = null; });
      this._alignPromise = wrapped;
    }
    return this._publicJob(job);
  }

  async waitAlignDone() {
    while (this._alignPromise) await this._alignPromise;
    return this.lastAlign;
  }

  // ---------------------------------------------------------------- clear library (index only, never disk files)

  /**
   * One-click clear the in-app library. ONLY touches the app's own data directory:
   *  - aborts any running / paused scan, scrape, align, pipeline jobs (generation counter prevents stale write-backs)
   *  - clears library.movies, atomic-writes library.json, removes cached posters in covers/ and job files
   *  - keeps config.folders + API keys unless clearFolders=true
   * NEVER deletes or modifies any original video, subtitle, or .bak file on disk / external drives.
   */
  clearLibrary({ clearFolders = false } = {}) {
    // 1) Invalidate all in-flight loops: they check this._gen after every await and bail out silently.
    this._gen += 1;
    this.lastScan = null;
    this.lastScrape = null;
    this.lastAlign = null;
    this.lastPipeline = null;
    this.scanJob = null;
    this.scrapeJob = null;
    this.alignJob = null;
    this.pipelineJob = null;
    this._scanPromise = null;
    this._scrapePromise = null;
    this._alignPromise = null;
    this._pipelinePromise = null;
    this._envCache.clear();
    for (const p of [this.scanJobPath, this.scrapeJobPath, this.alignJobPath, this.pipelineJobPath]) {
      try { fs.unlinkSync(p); } catch (_) { /* already gone */ }
    }
    // 2) Clear movie index
    const removedMovies = Object.keys(this.library.movies).length;
    this.library = { version: 1, movies: {} };
    this._saveLibrary();
    // 3) Clear cached posters (only regular files directly inside dataDir/covers — never follows symlinks)
    let removedCovers = 0;
    try {
      for (const name of fs.readdirSync(this.coverDir)) {
        const p = path.join(this.coverDir, name);
        try {
          const lst = fs.lstatSync(p);
          if (lst.isFile() || lst.isSymbolicLink()) { fs.unlinkSync(p); removedCovers += 1; }
        } catch (_) { /* ignore */ }
      }
    } catch (_) { /* covers dir missing is fine */ }
    // 4) Optionally clear folder list; keys are always preserved by default
    let removedFolders = 0;
    if (clearFolders) {
      removedFolders = this.config.folders.length;
      this.config.folders = [];
      this._saveConfig();
    }
    const clearedAt = nowIso();
    const pub = this._publicConfig();
    const result = {
      ok: true,
      clearedAt,
      removedMovies,
      removedCovers,
      removedFolders,
      folders: pub.folders.length,
      config: pub,
      diskFilesTouched: false,
      note: '仅清空软件内的影片索引与缓存海报，绝不会删除硬盘里的任何电影或字幕文件',
    };
    // 5) Tell the UI every job is idle now
    for (const type of ['scan', 'scrape', 'align', 'pipeline']) {
      this.emit(`${type}:progress`, { type, status: 'idle', cleared: true, at: clearedAt });
    }
    this.emit('library:updated', { reason: 'cleared', at: clearedAt });
    this.emit('config:updated', pub);
    return result;
  }

  // ---------------------------------------------------------------- one-click pipeline (scan → scrape → subtitles/align)

  _pipelineStages() {
    return PIPELINE_STAGES.map((st) => ({ key: st.key, index: st.index, label: st.label, status: 'pending' }));
  }

  _setPipelineStage(job, key, status, extra = {}) {
    const st = (job.stages || []).find((x) => x.key === key);
    if (st) st.status = status;
    const def = PIPELINE_STAGES.find((x) => x.key === key);
    if (def && status === 'running') {
      job.stage = key;
      job.stageIndex = def.index;
      job.stageLabel = def.label;
    }
    Object.assign(job, extra);
    job.updatedAt = nowIso();
    this._savePipelineJob();
    this.emit('pipeline:progress', this._publicJob(job));
  }

  pipelineStart({ folderId = null, scanMode = null, alignMode = null, force = false } = {}) {
    if (this._pipelinePromise && !force) return this.getJobsStatus().pipeline;
    if (this.pipelineJob && this.pipelineJob.status === 'paused' && !force) return this.pipelineResume();
    if (force) {
      // Force restart (e.g. 「全盘扫描」 from the smart-scan notice): abort any running/paused pipeline or sub-job
      // by bumping the generation counter, so old async loops bail out and never overwrite the new job.
      this._gen += 1;
      this._pipelinePromise = null;
      this.lastPipeline = null;
      for (const p of [this.scanJobPath, this.scrapeJobPath, this.alignJobPath, this.pipelineJobPath]) { try { fs.unlinkSync(p); } catch (_) { /* ignore */ } }
      this.scanJob = null; this.scrapeJob = null; this.alignJob = null; this.pipelineJob = null;
    } else if (this._scanPromise || this._scrapePromise || this._alignPromise) {
      throw new Error('已有任务正在运行，请等待完成、暂停或清空片库后再启动一键流程');
    }
    if (!(this.config.folders || []).length) throw new Error('还没有添加片子目录，请先在设置中添加硬盘或文件夹');
    const resolvedAlignMode = normAlignMode(alignMode || this.config.alignMode);
    const job = {
      type: 'pipeline',
      status: 'running',
      paused: false,
      stage: 'scan',
      stageIndex: 1,
      stageLabel: PIPELINE_STAGES[0].label,
      stages: this._pipelineStages(),
      folderId: folderId || null,
      scanMode: SCAN_MODES.includes(scanMode) ? scanMode : null,
      alignMode: resolvedAlignMode,
      force: Boolean(force),
      scan: null,
      scrape: null,
      align: null,
      current: null,
      scanned: 0,
      scraped: 0,
      subtitlePending: 0,
      message: resolvedAlignMode === 'subtitle-only'
        ? '准备开始：扫描目录 → 刮削海报 → 极速配字幕（仅时长比对）'
        : '准备开始：扫描目录 → 刮削海报 → 配字幕与三段快速对轴',
      startedAt: nowIso(),
      updatedAt: nowIso(),
    };
    this.pipelineJob = job;
    this._savePipelineJob();
    this.emit('pipeline:progress', this._publicJob(job));
    const wrapped = this._runPipeline(job, this._gen).finally(() => { if (this._pipelinePromise === wrapped) this._pipelinePromise = null; });
    this._pipelinePromise = wrapped;
    return this._publicJob(job);
  }

  async _awaitSubJob(kind, gen) {
    const prop = kind === 'scan' ? '_scanPromise' : kind === 'scrape' ? '_scrapePromise' : '_alignPromise';
    const lastProp = kind === 'scan' ? 'lastScan' : kind === 'scrape' ? 'lastScrape' : 'lastAlign';
    while (gen === this._gen) {
      const p = this[prop];
      if (p) await p.catch(() => undefined);
      if (gen !== this._gen) return null;
      if (!this[prop]) break;
    }
    return this[lastProp];
  }

  _pendingSubtitleIds(mode = this.config.alignMode) {
    const m = normAlignMode(mode);
    const wanted = m === 'subtitle-only' ? ['none', 'unchecked'] : ['none', 'unchecked', 'matched'];
    return this.listMovies()
      .filter((movie) => {
        if (isCameraClipMovie(movie)) return false;
        const st = (movie.sub && movie.sub.status) || 'none';
        const hasEmb = this._hasMatchingEmbeddedSubtitle(movie);
        if (st === 'matched' && movie.sub && movie.sub.source === 'embedded') return false;
        if (st === 'mismatch') {
          return hasEmb || Boolean(movie.sub && movie.sub.langMatchesTarget === false);
        }
        return wanted.includes(st) || (!this._hasTargetActiveSubtitle(movie) && !hasEmb);
      })
      .map((movie) => movie.id);
  }

  async _runPipeline(job, gen) {
    try {
      while (job.paused) { if (this._shutdown || gen !== this._gen) return; await sleep(120); }
      if (gen !== this._gen) return;

      // ---- Stage 1: multi-level scan
      if (job.stage === 'scan') {
        this._setPipelineStage(job, 'scan', 'running');
        const scanRes = await this.scanStart({ folderId: job.folderId, scanMode: job.scanMode, force: job.force });
        if (gen !== this._gen) return;
        job.scan = this._publicJob(scanRes);
        job.message = scanRes.movieDirNotice || '正在扫描目录…';
        job.updatedAt = nowIso(); this._savePipelineJob(); this.emit('pipeline:progress', this._publicJob(job));
        const scanDone = await this._awaitSubJob('scan', gen);
        if (gen !== this._gen) return;
        job.scan = scanDone || this.lastScan;
        if (!scanDone || scanDone.status !== 'done') throw new Error(`扫描阶段失败：${(scanDone && scanDone.error) || '未知错误'}`);
        job.scanned = scanDone.total || 0;
        job.message = scanDone.movieDirNotice || `扫描完成：共 ${job.scanned} 部`;
        job.stage = 'scrape';
        this._setPipelineStage(job, 'scan', 'done');
        this._savePipelineJob();
      } else if (job.stages && job.stages[0]) {
        job.stages[0].status = 'done';
      }

      while (job.paused) { if (this._shutdown || gen !== this._gen) return; await sleep(120); }
      if (gen !== this._gen) return;

      // ---- Stage 2: scrape metadata + posters
      if (job.stage === 'scrape') {
        this._setPipelineStage(job, 'scrape', 'running');
        const scrapeRes = this.scrapeStart({ autoAlign: false });
        job.scrape = this._publicJob(scrapeRes);
        job.message = scrapeRes.total ? `正在刮削海报与资料（共 ${scrapeRes.total} 部）…` : (scrapeRes.message || '所有影片均已有海报与资料');
        job.updatedAt = nowIso(); this._savePipelineJob(); this.emit('pipeline:progress', this._publicJob(job));
        const scrapeDone = await this._awaitSubJob('scrape', gen);
        if (gen !== this._gen) return;
        job.scrape = scrapeDone || this.lastScrape;
        if (!scrapeDone || scrapeDone.status !== 'done') throw new Error(`刮削阶段失败：${(scrapeDone && scrapeDone.error) || '未知错误'}`);
        job.scraped = scrapeDone.succeeded || 0;
        job.message = `刮削完成：成功 ${scrapeDone.succeeded || 0} 部${scrapeDone.failed ? `，待人工确认 ${scrapeDone.failed} 部` : ''}`;
        job.stage = 'align';
        this._setPipelineStage(job, 'scrape', 'done');
        this._savePipelineJob();
      } else if (job.stages && job.stages[1]) {
        job.stages[1].status = 'done';
      }

      while (job.paused) { if (this._shutdown || gen !== this._gen) return; await sleep(120); }
      if (gen !== this._gen) return;

      // ---- Stage 3: subtitles — search + download + audio alignment for missing / unchecked only
      if (job.stage === 'align') {
        this._setPipelineStage(job, 'align', 'running');
        const alignMode = normAlignMode(job.alignMode || this.config.alignMode);
        const pendingIds = this._pendingSubtitleIds(alignMode);
        job.subtitlePending = pendingIds.length;
        if (!pendingIds.length) {
          const done = {
            type: 'align', status: 'done', paused: false, mode: alignMode, total: 0, processed: 0,
            aligned: 0, calibrated: 0, matched: 0, mismatch: 0, none: 0, failed: 0, current: null,
            message: alignMode === 'subtitle-only' ? '所有影片均已有字幕，无需重复匹配' : '所有影片字幕均已对齐或已校准，无需重复处理',
            startedAt: nowIso(), updatedAt: nowIso(),
          };
          this.lastAlign = done;
          this.alignJob = null;
          try { fs.unlinkSync(this.alignJobPath); } catch (_) { /* ignore */ }
          this.emit('align:progress', done);
          job.align = done;
          job.message = done.message;
        } else {
          const alignRes = this.alignAllStart({ ids: pendingIds, auto: true, mode: alignMode });
          job.align = this._publicJob(alignRes);
          job.message = alignMode === 'subtitle-only'
            ? `极速模式：正在先批量为 ${alignRes.total} 部影片配字幕并做时长比对…`
            : `标准模式：先批量为 ${alignRes.total} 部影片配字幕，再执行三段 Fast-Seek 快速对轴…`;
          job.updatedAt = nowIso(); this._savePipelineJob(); this.emit('pipeline:progress', this._publicJob(job));
          const alignDone = await this._awaitSubJob('align', gen);
          if (gen !== this._gen) return;
          job.align = alignDone || this.lastAlign;
          if (!alignDone || alignDone.status !== 'done') throw new Error(`字幕对轴阶段失败：${(alignDone && alignDone.error) || '未知错误'}`);
          job.message = alignMode === 'subtitle-only'
            ? `极速配字幕完成：🔵 已配字幕 ${alignDone.matched || 0} 部${alignDone.mismatch ? `，🔴 时长异常 ${alignDone.mismatch} 部` : ''}${alignDone.none ? `，⚪ 缺字幕 ${alignDone.none} 部` : ''}`
            : `字幕完成：🟢 已对齐 ${alignDone.aligned || 0} 部，🟡 已校准 ${alignDone.calibrated || 0} 部${alignDone.matched ? `，🔵 内置已匹配 ${alignDone.matched} 部` : ''}${alignDone.mismatch ? `，🔴 疑似不匹配 ${alignDone.mismatch} 部` : ''}${alignDone.none ? `，⚪ 缺字幕 ${alignDone.none} 部` : ''}`;
        }
        this._setPipelineStage(job, 'align', 'done');
      } else if (job.stages && job.stages[2]) {
        job.stages[2].status = 'done';
      }

      if (gen !== this._gen) return;
      job.stage = 'done';
      job.status = 'done';
      job.paused = false;
      job.stageIndex = 3;
      job.stageLabel = '全部完成';
      job.current = null;
      job.finishedAt = nowIso();
      job.updatedAt = job.finishedAt;
      this.lastPipeline = this._publicJob(job);
      this.pipelineJob = null;
      try { fs.unlinkSync(this.pipelineJobPath); } catch (_) { /* ignore */ }
      this.emit('pipeline:progress', this.lastPipeline);
      this.emit('library:updated', { reason: 'pipeline-done' });
    } catch (err) {
      if (gen !== this._gen) return;
      const key = job.stage;
      const st = (job.stages || []).find((x) => x.key === key);
      if (st) st.status = 'error';
      job.status = 'error';
      job.paused = false;
      job.error = err.message;
      job.message = err.message;
      job.finishedAt = nowIso();
      job.updatedAt = job.finishedAt;
      this.lastPipeline = this._publicJob(job);
      this.pipelineJob = null;
      try { fs.unlinkSync(this.pipelineJobPath); } catch (_) { /* ignore */ }
      this.emit('pipeline:progress', this.lastPipeline);
    }
  }

  pipelinePause() {
    const job = this.pipelineJob;
    if (!job || job.status !== 'running') return this.getJobsStatus().pipeline;
    job.paused = true; job.status = 'paused'; job.updatedAt = nowIso();
    this._savePipelineJob();
    if (this.scanJob && this.scanJob.status === 'running') this.scanPause();
    if (this.scrapeJob && this.scrapeJob.status === 'running') this.scrapePause();
    if (this.alignJob && this.alignJob.status === 'running') this.alignAllPause();
    const pub = this._publicJob(job);
    this.emit('pipeline:progress', pub);
    return pub;
  }

  pipelineResume() {
    const job = this.pipelineJob;
    if (!job || job.status !== 'paused') return this.getJobsStatus().pipeline;
    job.paused = false; job.status = 'running'; job.updatedAt = nowIso();
    this._savePipelineJob();
    if (job.stage === 'scan' && this.scanJob && this.scanJob.status === 'paused') this.scanResume();
    if (job.stage === 'scrape' && this.scrapeJob && this.scrapeJob.status === 'paused') this.scrapeResume();
    if (job.stage === 'align' && this.alignJob && this.alignJob.status === 'paused') this.alignAllResume();
    this.emit('pipeline:progress', this._publicJob(job));
    if (!this._pipelinePromise) {
      const wrapped = this._runPipeline(job, this._gen).finally(() => { if (this._pipelinePromise === wrapped) this._pipelinePromise = null; });
      this._pipelinePromise = wrapped;
    }
    return this._publicJob(job);
  }

  async waitPipelineDone() {
    while (this._pipelinePromise) await this._pipelinePromise.catch(() => undefined);
    return this.lastPipeline;
  }

  // ---------------------------------------------------------------- Pillar 1 & Pillar 4: zero-leak coverage, T->S, extract, opaque mask, lossless remux, AI cue translation

  getSubtitleCoverage(movieId) {
    const movie = this.getMovie(movieId);
    const cov = this._computeSubtitleCoverage(movie);
    const bakPath = backupVideoPathFor(movie.path);
    return {
      ...cov,
      isOpaqueMask: Boolean(movie.sub && movie.sub.isOpaqueMask),
      usedDefaultTag: Boolean(movie.sub && movie.sub.usedDefaultTag),
      hasRemuxBackup: Boolean(movie.path && fs.existsSync(bakPath)),
      remuxBackupPath: movie.path && fs.existsSync(bakPath) ? bakPath : null,
      hasDolbyVision: Boolean(movie.hasDolbyVision),
    };
  }

  /** Backup-and-disable all non-target-language external subtitle files next to the video (never deletes user files). */
  async disableWrongLangExternalSubtitles(movieId) {
    const movie = this.getMovie(movieId);
    const sub = this._ensureSub(movie);
    const wantLang = normSubtitleLang(this.config.subtitleLang || 'zh-CN');
    const allExternals = this._detectLocalSubtitles(movie.path);
    const activeResolved = sub.activePath ? path.resolve(sub.activePath) : '';
    const disabled = [];
    const kept = [];
    const errors = [];

    let activeDisabled = false;
    for (const item of allExternals) {
      const resolved = path.resolve(item.path);
      if (isLangMatch(item.langCode, wantLang)) {
        kept.push(item);
        continue;
      }
      try {
        const dest = backupFileName(item.path, '.disabled.bak');
        fs.renameSync(item.path, dest);
        disabled.push({ originalPath: item.path, backupPath: dest, langCode: item.langCode, langLabel: item.langLabel });
        if (resolved === activeResolved) activeDisabled = true;
      } catch (err) {
        errors.push(`${path.basename(item.path)}：${err.message}`);
      }
    }

    const remaining = this._detectLocalSubtitles(movie.path);
    sub.externalSubtitles = remaining;
    if (activeDisabled) {
      const replacement = remaining.find((r) => isLangMatch(r.langCode, wantLang)) || null;
      if (replacement) {
        sub.activePath = replacement.path;
        sub.activeLang = replacement.langCode;
        sub.activeLangLabel = replacement.langLabel;
        sub.langMatchesTarget = true;
      } else {
        sub.activePath = null;
        sub.activeLang = null;
        sub.activeLangLabel = null;
        sub.langMatchesTarget = false;
        sub.status = 'none';
        sub.summary = '已停用非目标语言外挂字幕';
      }
    }
    const now = nowIso();
    if (disabled.length) {
      sub.logs = [{
        at: now,
        action: 'disable-wrong-ext',
        message: `已一键备份停用 ${disabled.length} 个非目标语言外挂字幕（.disabled.bak，未删除原文件）：${disabled.map((d) => path.basename(d.originalPath)).join('、')}`,
      }, ...(sub.logs || [])].slice(0, 50);
    }
    movie.updatedAt = now;
    this._saveLibrary();
    this.emit('library:updated', { reason: 'subtitle-disable-wrong-ext' });
    return { disabled, kept, remaining, errors, movie };
  }

  /** Safely disable a superseded active subtitle by renaming it to `.disabled.bak` (never deleting user data). */
  _disableSupersededActiveSubtitle(oldActivePath, newFinalPath = null) {
    if (!oldActivePath) return null;
    try {
      if (newFinalPath && path.resolve(oldActivePath) === path.resolve(newFinalPath)) return null;
      if (!fs.existsSync(oldActivePath)) return null;
      let dest = `${oldActivePath}.disabled.bak`;
      if (fs.existsSync(dest)) {
        dest = `${oldActivePath}.${Date.now()}.disabled.bak`;
      }
      fs.renameSync(oldActivePath, dest);
      return dest;
    } catch (_) {
      return null;
    }
  }

  /** Offline Traditional-to-Simplified Chinese subtitle conversion (no network or AI needed). */
  async convertSubtitleToSimplified(movieId, { sourcePath = null, opaqueMask = null } = {}) {
    const movie = this.getMovie(movieId);
    const sub = this._ensureSub(movie);
    const oldActivePath = sub.activePath || null;
    const targetFile = sourcePath || sub.activePath;
    if (!targetFile || !fs.existsSync(targetFile)) {
      throw new Error('没有找到可进行繁转简的字幕文件');
    }
    const buf = fs.readFileSync(targetFile);
    const decoded = detectAndDecode(buf);
    const rawExt = path.extname(targetFile).slice(1).toLowerCase() || sub.ext || 'srt';
    const ext = SUB_EXTS.includes(rawExt) ? rawExt : 'srt';
    const parsed = parseSubtitle(decoded.text, ext);
    if (!parsed.cues.length) throw new Error('字幕文件无法解析出有效对白，无法执行繁转简');

    const convertedText = convertSubtitleTraditionalToSimplified(decoded.text, ext);
    const useOpaqueMask = opaqueMask === null ? Boolean(sub.isOpaqueMask || this.config.opaqueMaskMode) : Boolean(opaqueMask);
    let finalText = convertedText;
    let outExt = ext;
    if (useOpaqueMask) {
      const reparsed = parseSubtitle(convertedText, ext);
      finalText = generateOpaqueMaskAss(reparsed.cues, { title: movie.meta?.title || movie.parsed?.cleanTitle || movie.filename });
      outExt = 'ass';
    }

    const written = await this._writeManagedSubtitle(movie, outExt, Buffer.from(finalText, 'utf8'), {
      backupExisting: true,
      targetLang: 'zh-CN',
    });
    this._disableSupersededActiveSubtitle(oldActivePath, written.finalPath);

    const now = nowIso();
    const allExternals = this._detectLocalSubtitles(movie.path);
    const prevLogs = Array.isArray(sub.logs) ? sub.logs : [];
    movie.sub = {
      ...sub,
      status: sub.status === 'none' ? 'unchecked' : sub.status,
      activePath: written.finalPath,
      ext: written.ext,
      storage: written.storage,
      source: sub.source || 'local',
      activeLang: 'zh-CN',
      activeLangLabel: langLabel('zh-CN'),
      languageText: '简体中文（离线繁转简）',
      langMatchesTarget: isLangMatch('zh-CN', this.config.subtitleLang),
      isOpaqueMask: useOpaqueMask,
      usedDefaultTag: Boolean(written.usedDefaultTag),
      externalSubtitles: allExternals,
      encoding: 'utf-8',
      cuesCount: parsed.cues.length,
      logs: [{
        at: now,
        action: 't2s',
        message: `已离线繁转简（${parsed.cues.length} 条对白）→ ${path.basename(written.finalPath)}${useOpaqueMask ? '（已保留硬字幕黑底遮罩）' : ''}`,
      }, ...prevLogs].slice(0, 50),
    };
    movie.updatedAt = now;
    this._saveLibrary();
    this.emit('library:updated', { reason: 'subtitle-t2s' });
    return movie;
  }

  /** Losslessly extract an embedded text subtitle track (`0:s:<subIndex>`), with optional offline T->S conversion. */
  async extractEmbeddedSubtitleTrack(movieId, subIndex = 0, { convertToSimplified = false, opaqueMask = null } = {}) {
    const movie = this.getMovie(movieId);
    if (!this.ffmpegPath) throw new Error('未检测到 ffmpeg，无法提取内置字幕轨');
    const streams = Array.isArray(movie.subtitleStreams) ? movie.subtitleStreams : [];
    const idx = Number(subIndex);
    const stream = streams.find((s) => Number(s.subIndex) === idx) || streams[idx] || null;
    if (!stream) throw new Error(`未找到序号为 ${idx} 的内置字幕轨`);
    if (stream.isBitmap) {
      throw new Error(`内置轨 #${idx}（${stream.codec}）是位图字幕（PGS/VobSub），无法直接提取为文本；请改用「搜字幕」或抓取外语文本字幕后由 AI 翻译`);
    }

    const extracted = await extractEmbeddedSubtitle(this.ffmpegPath, movie.path, idx, { codec: stream.codec });
    let text = extracted.text;
    let outExt = extracted.ext.replace(/^\./, '').toLowerCase();
    if (!SUB_EXTS.includes(outExt)) outExt = 'srt';
    if (convertToSimplified) {
      text = convertSubtitleTraditionalToSimplified(text, outExt);
    }
    const parsed = parseSubtitle(text, outExt);
    if (!parsed.cues.length) throw new Error('提取到的内置字幕轨不含有效对白');

    const useOpaqueMask = opaqueMask === null ? Boolean(this.config.opaqueMaskMode) : Boolean(opaqueMask);
    if (useOpaqueMask) {
      text = generateOpaqueMaskAss(parsed.cues, { title: movie.meta?.title || movie.parsed?.cleanTitle || movie.filename });
      outExt = 'ass';
    }

    const sub = this._ensureSub(movie);
    const oldActivePath = sub.activePath || null;
    const detected = convertToSimplified ? { langCode: 'zh-CN' } : detectLangFromText(text);
    const activeLang = convertToSimplified ? 'zh-CN' : (detected.langCode !== 'und' ? detected.langCode : (stream.langCode || 'und'));
    const written = await this._writeManagedSubtitle(movie, outExt, Buffer.from(text, 'utf8'), {
      backupExisting: true,
      targetLang: activeLang === 'und' ? this.config.subtitleLang : activeLang,
    });
    this._disableSupersededActiveSubtitle(oldActivePath, written.finalPath);

    const now = nowIso();
    const allExternals = this._detectLocalSubtitles(movie.path);
    movie.sub = {
      ...sub,
      status: 'unchecked',
      activePath: written.finalPath,
      ext: written.ext,
      storage: written.storage,
      source: 'extracted-embedded',
      extractedFromSubIndex: idx,
      activeLang,
      activeLangLabel: langLabel(activeLang),
      languageText: `${langLabel(activeLang)}${convertToSimplified ? '（内置繁转简）' : '（提取内置轨）'}`,
      langMatchesTarget: isLangMatch(activeLang, this.config.subtitleLang),
      isOpaqueMask: useOpaqueMask,
      usedDefaultTag: Boolean(written.usedDefaultTag),
      externalSubtitles: allExternals,
      encoding: 'utf-8',
      cuesCount: parsed.cues.length,
      summary: `⏳ 已提取内置轨 #${idx}（${parsed.cues.length} 条对白）`,
      logs: [{
        at: now,
        action: 'extract-embedded',
        message: `已无损提取内置字幕轨 #${idx}（${stream.langLabel || stream.rawLang}/${stream.codec}${convertToSimplified ? ' → 离线繁转简' : ''}）→ ${path.basename(written.finalPath)}`,
      }, ...(sub.logs || [])].slice(0, 50),
    };
    movie.updatedAt = now;
    this._saveLibrary();
    this.emit('library:updated', { reason: 'subtitle-extract' });
    return movie;
  }

  /** Generate a dual-layer full-width opaque black mask ASS subtitle to completely cover burned-in hardsubs. */
  async generateOpaqueMaskSubtitle(movieId, { enable = true } = {}) {
    const movie = this.getMovie(movieId);
    const sub = this._ensureSub(movie);
    const oldActivePath = sub.activePath || null;
    if (!sub.activePath || !fs.existsSync(sub.activePath)) {
      throw new Error('当前没有可用的外挂字幕文件，请先下载或提取字幕');
    }
    const buf = fs.readFileSync(sub.activePath);
    const decoded = detectAndDecode(buf);
    const curExt = sub.ext || path.extname(sub.activePath).slice(1).toLowerCase() || 'srt';
    const parsed = parseSubtitle(decoded.text, curExt);
    if (!parsed.cues.length) throw new Error('当前字幕无法解析出有效对白');

    let outText;
    let outExt;
    if (enable) {
      outText = generateOpaqueMaskAss(parsed.cues, {
        title: movie.meta?.title || movie.parsed?.cleanTitle || movie.filename,
      });
      outExt = 'ass';
    } else {
      outText = serializeSrt(parsed.cues);
      outExt = 'srt';
    }
    const activeLang = sub.activeLang || normSubtitleLang(this.config.subtitleLang || 'zh-CN');
    const written = await this._writeManagedSubtitle(movie, outExt, Buffer.from(outText, 'utf8'), {
      backupExisting: true,
      targetLang: activeLang === 'und' ? this.config.subtitleLang : activeLang,
    });
    this._disableSupersededActiveSubtitle(oldActivePath, written.finalPath);
    const now = nowIso();
    const allExternals = this._detectLocalSubtitles(movie.path);
    movie.sub = {
      ...sub,
      activePath: written.finalPath,
      ext: written.ext,
      storage: written.storage,
      isOpaqueMask: Boolean(enable),
      usedDefaultTag: Boolean(written.usedDefaultTag),
      externalSubtitles: allExternals,
      encoding: 'utf-8',
      cuesCount: parsed.cues.length,
      logs: [{
        at: now,
        action: 'opaque-mask',
        message: enable
          ? `已生成全屏宽双层纯黑无死角遮罩字幕（MaskBar 21% 全宽黑底 + MaskText）→ ${path.basename(written.finalPath)}`
          : `已关闭黑底遮罩并还原为标准 SRT（旧遮罩已备份为 .disabled.bak）→ ${path.basename(written.finalPath)}`,
      }, ...(sub.logs || [])].slice(0, 50),
    };
    movie.updatedAt = now;
    this._saveLibrary();
    this.emit('library:updated', { reason: 'subtitle-opaque-mask' });
    return movie;
  }

  /** Pre-flight safety check before lossless container-level remux. */
  checkRemuxSafetyForMovie(movieId) {
    const movie = this.getMovie(movieId);
    const safety = checkRemuxSafety(movie.path, { hasDolbyVision: Boolean(movie.hasDolbyVision) });
    const bakPath = backupVideoPathFor(movie.path);
    return {
      ...safety,
      hasBackup: Boolean(movie.path && fs.existsSync(bakPath)),
      backupPath: movie.path && fs.existsSync(bakPath) ? bakPath : null,
      hasFfmpeg: Boolean(this.ffmpegPath),
    };
  }

  /**
   * Guarded lossless container-level remux (`ffmpeg -c copy`):
   *  - mode = 'strip_embedded': removes all wrong-language embedded subtitle tracks.
   *  - mode = 'replace_with_target': removes all embedded subtitle tracks and embeds the current active target subtitle as the sole default track.
   */
  async remuxMovieSubtitles(movieId, { mode = 'strip_embedded' } = {}) {
    const movie = this.getMovie(movieId);
    if (!this.ffmpegPath) throw new Error('未检测到 ffmpeg，无法执行无损重封装');
    const sub = this._ensureSub(movie);
    const wantLang = normSubtitleLang(this.config.subtitleLang || 'zh-CN');
    const subtitlePath = mode === 'replace_with_target' ? sub.activePath : null;
    if (mode === 'replace_with_target' && (!subtitlePath || !fs.existsSync(subtitlePath))) {
      throw new Error('请先准备好目标语言外挂字幕，再执行「彻底替换为唯一默认目标语言轨」');
    }

    const origProbe = await this._probe(this.ffmpegPath, movie.path);
    const res = await remuxVideoSubtitles(this.ffmpegPath, {
      videoPath: movie.path,
      mode,
      subtitlePath,
      subtitleLang: sub.activeLang && sub.activeLang !== 'und' ? sub.activeLang : wantLang,
      subtitleTitle: langLabel(sub.activeLang && sub.activeLang !== 'und' ? sub.activeLang : wantLang),
      probeInfo: origProbe,
    });

    const newStat = fs.statSync(movie.path);
    const newStreams = Array.isArray(res.probe && res.probe.subtitleStreams) ? res.probe.subtitleStreams : [];
    movie.size = newStat.size;
    movie.mtimeMs = Math.round(newStat.mtimeMs);
    movie.subtitleStreams = newStreams;
    movie.embeddedSubCount = newStreams.length;
    movie.hasEmbeddedSub = newStreams.length > 0;
    movie.subProbeVersion = SUB_PROBE_VERSION;
    movie.remuxBackupPath = res.backupPath;
    const now = nowIso();
    sub.logs = [{
      at: now,
      action: 'remux',
      message: mode === 'replace_with_target'
        ? `已无损重封装视频：移除原内置字幕并写入唯一默认目标语言轨（原片已备份为 ${path.basename(res.backupPath)}）`
        : `已无损重封装视频：移除全部旧内置字幕轨（原片已备份为 ${path.basename(res.backupPath)}）`,
    }, ...(sub.logs || [])].slice(0, 50);
    movie.updatedAt = now;
    this._saveLibrary();
    this.emit('library:updated', { reason: 'remux' });
    return { ...res, movie };
  }

  /** Restore original video from `<videoPath>.orig_video.bak` created by remux. */
  async restoreOriginalMovieVideo(movieId) {
    const movie = this.getMovie(movieId);
    const res = restoreOriginalVideo(movie.path);
    let probed = null;
    if (this.ffmpegPath && this._probe) {
      try { probed = await this._probe(this.ffmpegPath, movie.path); } catch (_) { /* ignore */ }
    }
    const newStat = fs.statSync(movie.path);
    movie.size = newStat.size;
    movie.mtimeMs = Math.round(newStat.mtimeMs);
    if (probed) {
      movie.subtitleStreams = Array.isArray(probed.subtitleStreams) ? probed.subtitleStreams : [];
      movie.embeddedSubCount = movie.subtitleStreams.length;
      movie.hasEmbeddedSub = movie.subtitleStreams.length > 0;
      movie.subProbeVersion = SUB_PROBE_VERSION;
    }
    movie.remuxBackupPath = null;
    const sub = this._ensureSub(movie);
    const now = nowIso();
    sub.logs = [{
      at: now,
      action: 'remux-restore',
      message: `已从备份还原原始视频文件（${path.basename(res.restoredFrom || res.backupPath || backupVideoPathFor(movie.path))}）`,
    }, ...(sub.logs || [])].slice(0, 50);
    movie.updatedAt = now;
    this._saveLibrary();
    this.emit('library:updated', { reason: 'remux-restore' });
    return { ...res, movie };
  }

  /** Pillar 4: AI subtitle translation preserving 100% cue count & zero timestamp drift. */
  async aiTranslateSubtitle(movieId, { targetLang = null, mode = 'target-only', sourcePath = null, opaqueMask = null, alignAfter = false, batchSize = 25 } = {}) {
    if (!this.ai || !this.ai.isEnabled()) {
      throw new Error('AI 智能助手未开启，请先到「设置与数据源 → AI 智能助手」开启');
    }
    const movie = this.getMovie(movieId);
    const sub = this._ensureSub(movie);
    const oldActivePath = sub.activePath || null;
    const srcFile = sourcePath || sub.activePath;
    if (!srcFile || !fs.existsSync(srcFile)) {
      throw new Error('没有找到可供翻译的字幕文件，请先提取内置文本轨或下载外语字幕');
    }
    const buf = fs.readFileSync(srcFile);
    const decoded = detectAndDecode(buf);
    const rawExt = path.extname(srcFile).slice(1).toLowerCase() || sub.ext || 'srt';
    const ext = SUB_EXTS.includes(rawExt) ? rawExt : 'srt';
    const parsed = parseSubtitle(decoded.text, ext);
    if (!parsed.cues.length) throw new Error('源字幕无法解析出有效对白，无法执行 AI 翻译');

    const wantLang = normSubtitleLang(targetLang || this.config.subtitleLang || 'zh-CN');
    const cleanMode = mode === 'bilingual' ? 'bilingual' : 'target-only';
    const tr = await this.ai.translateSubtitleCues({
      cues: parsed.cues,
      targetLang: wantLang === 'any' ? 'zh-CN' : wantLang,
      sourceLang: sub.activeLang || 'auto',
      mode: cleanMode,
      title: movie.meta?.title || movie.parsed?.cleanTitle || movie.filename,
      intro: movie.meta?.intro || '',
      batchSize,
      onProgress: (p) => {
        this.emit('subtitle:translateProgress', { movieId, ...p });
      },
    });

    const useOpaqueMask = opaqueMask === null ? Boolean(this.config.opaqueMaskMode || sub.isOpaqueMask) : Boolean(opaqueMask);
    const outExt = useOpaqueMask ? 'ass' : 'srt';
    const outText = useOpaqueMask
      ? generateOpaqueMaskAss(tr.cues, { title: movie.meta?.title || movie.parsed?.cleanTitle || movie.filename })
      : serializeSrt(tr.cues);

    const written = await this._writeManagedSubtitle(movie, outExt, Buffer.from(outText, 'utf8'), {
      backupExisting: true,
      targetLang: wantLang === 'any' ? 'zh-CN' : wantLang,
    });
    this._disableSupersededActiveSubtitle(oldActivePath, written.finalPath);

    const now = nowIso();
    const allExternals = this._detectLocalSubtitles(movie.path);
    const activeLang = wantLang === 'any' ? 'zh-CN' : wantLang;
    movie.sub = {
      ...sub,
      status: 'unchecked',
      activePath: written.finalPath,
      ext: written.ext,
      storage: written.storage,
      source: 'ai-translate',
      activeLang,
      activeLangLabel: langLabel(activeLang),
      languageText: `${langLabel(activeLang)}（AI 翻译 · ${cleanMode === 'bilingual' ? '双语' : '纯目标语'}）`,
      langMatchesTarget: isLangMatch(activeLang, this.config.subtitleLang),
      isOpaqueMask: useOpaqueMask,
      usedDefaultTag: Boolean(written.usedDefaultTag),
      externalSubtitles: allExternals,
      encoding: 'utf-8',
      cuesCount: tr.cues.length,
      translateMode: cleanMode,
      translateFallbackCount: tr.fallbackCount || 0,
      summary: `⏳ AI 翻译完成（${tr.cues.length} 条对白，时间轴 100% 保留）`,
      logs: [{
        at: now,
        action: 'ai-translate',
        message: `AI 翻译字幕完成：${tr.cues.length} 条对白（模式：${cleanMode === 'bilingual' ? '双语对照' : '仅目标语言'}${tr.fallbackCount ? `，${tr.fallbackCount} 条保留原文` : ''}）→ ${path.basename(written.finalPath)}`,
      }, ...(sub.logs || [])].slice(0, 50),
    };
    movie.updatedAt = now;
    this._saveLibrary();
    this.emit('library:updated', { reason: 'subtitle-ai-translate' });
    if (alignAfter) return this._alignCurrentSubtitle(movie);
    return movie;
  }

  // ---------------------------------------------------------------- playback

  async launchExternalPlayer(movieId, { openPathFallback = null, playerId = undefined } = {}) {
    const movie = this.getMovie(movieId);
    const sub = this._ensureSub(movie);
    const subPath = sub.activePath && fs.existsSync(sub.activePath) ? sub.activePath : null;
    const preferredPlayerId = normExternalPlayerId(playerId || this.config.externalPlayerId || '');
    const info = await launchPlayer({
      videoPath: movie.path,
      subtitlePath: subPath,
      customPlayerPath: this.config.externalPlayerPath || '',
      preferredPlayerId,
      platform: this.platform,
      env: this._options.env || process.env,
      home: this._options.home,
      spawnImpl: this._playerSpawn,
      openPathFallback,
    });
    movie.lastPlayedAt = nowIso();
    this._saveLibrary();
    return { ...info, subtitlePath: subPath };
  }

  formatFileInfo(movie) {
    return {
      sizeText: fmtBytes(movie.size),
      durationText: formatDuration(movie.durationSec),
      resolution: movie.width && movie.height ? `${movie.width}×${movie.height}` : '未知',
    };
  }
}

module.exports = { LibraryService, AUTO_ACCEPT_SCORE, AUTO_ACCEPT_TITLE_SIM, isCircuitOutageError };

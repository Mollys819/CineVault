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
const { TmdbClient } = require('./tmdb');
const { AssrtClient } = require('./assrt-client');
const { computeCid } = require('./subtitle-hash');
const {
  detectAndDecode, parseSubtitle, rewriteSubtitle, toVtt, mediaEndMs,
} = require('./subtitle-codec');
const {
  extractAudioEnvelope, computeAlignmentFromEnvelope, alignCuesToVideo, FAST_SEEK_MIN_DURATION_SEC,
} = require('./audio-align');
const { probeMedia, launchPlayer } = require('./media');
const { HttpClient } = require('./http-client');
const { AiService, normalizeAiConfig, publicAiConfig } = require('./ai-service');
const { normalizeUpdateMirror } = require('./updater');

const SUB_EXTS = ['srt', 'ass', 'ssa'];
const DOWNLOAD_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const AUTO_ACCEPT_SCORE = 0.42;
const AUTO_ACCEPT_TITLE_SIM = 0.40;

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
      alignMode: 'standard',
      autoCheckUpdates: true,
      updateMirror: '',
      ai: normalizeAiConfig(null),
    };
    this.ai = null;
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
      this.config = {
        folders: Array.isArray(cfg.folders) ? cfg.folders.filter((f) => f && f.path) : [],
        tmdbKey: typeof cfg.tmdbKey === 'string' ? cfg.tmdbKey : '',
        assrtToken: typeof cfg.assrtToken === 'string' ? cfg.assrtToken : '',
        alignMode: normAlignMode(cfg.alignMode),
        autoCheckUpdates: cfg.autoCheckUpdates === undefined ? true : Boolean(cfg.autoCheckUpdates),
        updateMirror: safeMirror,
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
    this.tmdb = opts.tmdb || new TmdbClient({ apiKey: this.config.tmdbKey, fetchImpl: opts.fetchImpl || undefined });
    this.assrt = opts.assrt || new AssrtClient({ token: this.config.assrtToken, fetchImpl: opts.fetchImpl || undefined });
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
    let version = '1.0.0';
    try { version = require('../../package.json').version; } catch (_) { /* ignore */ }
    return {
      folders: this.config.folders.map((f) => ({ id: f.id, path: f.path, name: f.name, addedAt: f.addedAt, scanMode: normScanMode(f.scanMode) })),
      tmdbKeySet: Boolean(this.config.tmdbKey),
      assrtTokenSet: Boolean(this.config.assrtToken),
      alignMode: normAlignMode(this.config.alignMode),
      autoCheckUpdates: this.config.autoCheckUpdates !== false,
      updateMirror: this.config.updateMirror || '',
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
    alignMode = undefined, autoCheckUpdates = undefined, updateMirror = undefined,
  } = {}) {
    if (clearTmdbKey) this.config.tmdbKey = '';
    else if (typeof tmdbKey === 'string' && tmdbKey.trim()) this.config.tmdbKey = tmdbKey.trim();
    if (clearAssrtToken) this.config.assrtToken = '';
    else if (typeof assrtToken === 'string' && assrtToken.trim()) this.config.assrtToken = assrtToken.trim();
    if (alignMode !== undefined && alignMode !== null && alignMode !== '') {
      this.config.alignMode = normAlignMode(alignMode);
    }
    if (autoCheckUpdates !== undefined && autoCheckUpdates !== null) {
      this.config.autoCheckUpdates = Boolean(autoCheckUpdates);
    }
    if (updateMirror !== undefined && updateMirror !== null) {
      this.config.updateMirror = normalizeUpdateMirror(updateMirror);
    }
    this._saveConfig();
    if (this.tmdb) this.tmdb.apiKey = this.config.tmdbKey;
    if (this.assrt) this.assrt.token = this.config.assrtToken;
    const pub = this._publicConfig();
    this.emit('config:updated', pub);
    return pub;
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

  _detectLocalSubtitle(videoPath) {
    const dir = path.dirname(videoPath);
    const base = path.basename(videoPath, path.extname(videoPath));
    let entries;
    try { entries = fs.readdirSync(dir); } catch (_) { return null; }
    const esc = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`^${esc}\\.(?:([^.]+)\\.)?(srt|ass|ssa)$`, 'i');
    const cands = [];
    for (const name of entries) {
      const m = name.match(re);
      if (!m) continue;
      if (name === path.basename(videoPath)) continue;
      const tag = String(m[1] || '').toLowerCase();
      let prio = 2;
      if (/^(zh|zho|chs|chi|sc|gb|zh-cn|zh-hans|简|简体|中字|中文)/.test(tag) || /简|中/.test(tag)) prio = 0;
      else if (!tag) prio = 1;
      cands.push({ path: path.join(dir, name), tag, ext: m[2].toLowerCase(), prio, name });
    }
    cands.sort((a, b) => a.prio - b.prio || a.name.localeCompare(b.name));
    return cands[0] || null;
  }

  _newSubFromLocal(local, existingLogs = []) {
    const now = nowIso();
    return {
      status: 'unchecked',
      activePath: local.path,
      ext: local.ext,
      storage: 'video-dir',
      source: 'local',
      candidateKey: null,
      candidateLabel: `本地字幕 ${local.name}`,
      candidateName: local.name,
      languageText: '',
      hashMatch: false,
      encoding: null,
      downloadedAt: null,
      backupPath: null,
      origBackupPath: null,
      manualOffsetSec: 0,
      candidates: [],
      searchInfo: null,
      summary: '⏳ 发现本地字幕，等待检查对齐',
      logs: [{ at: now, action: 'scan', message: `发现本地外挂字幕：${local.name}` }, ...existingLogs].slice(0, 40),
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
        if (existing && existing.size === st.size && existing.mtimeMs === Math.round(st.mtimeMs) && existing.folderId === file.folderId) {
          job.skipped += 1;
          job.processed = job.index + 1;
          job.updatedAt = nowIso();
          continue;
        }
        const parsed = parseFilename(path.basename(file.path));
        let mediaInfo = null;
        let probeError = null;
        try {
          if (!ffmpeg) throw new Error('未找到 ffmpeg');
          mediaInfo = await this._probe(ffmpeg, file.path);
        } catch (err) { probeError = err.message; }
        if (gen !== this._gen) return;
        const localSub = this._detectLocalSubtitle(file.path);
        const mtimeMs = Math.round(st.mtimeMs);
        if (existing) {
          const titleChanged = existing.parsed?.cleanTitle !== parsed.cleanTitle || (existing.parsed?.year || null) !== (parsed.year || null);
          const oldSub = existing.sub || { status: 'none', logs: [] };
          let sub;
          if (oldSub.activePath && fs.existsSync(oldSub.activePath) && !titleChanged) {
            sub = { ...oldSub, status: 'unchecked', summary: '影片文件有更新，字幕等待重新检查' };
          } else if (localSub) {
            sub = this._newSubFromLocal(localSub, titleChanged ? [] : (oldSub.logs || []));
          } else {
            sub = titleChanged ? { status: 'none', activePath: null, logs: [] } : { ...oldSub, status: 'none', activePath: null, summary: '⚪ 缺字幕' };
          }
          Object.assign(existing, {
            folderId: file.folderId, size: st.size, mtimeMs, parsed,
            durationSec: mediaInfo ? mediaInfo.durationSec : (existing.durationSec || 0),
            width: mediaInfo ? mediaInfo.width : (existing.width || 0),
            height: mediaInfo ? mediaInfo.height : (existing.height || 0),
            videoCodec: mediaInfo ? mediaInfo.videoCodec : (existing.videoCodec || ''),
            audioCodec: mediaInfo ? mediaInfo.audioCodec : (existing.audioCodec || ''),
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
          const sub = localSub ? this._newSubFromLocal(localSub) : { status: 'none', activePath: null, logs: [] };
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
    const oldKey = oldMeta ? `${oldMeta.source || ''}:${oldMeta.doubanId || oldMeta.tmdbId || oldMeta.imdbId || ''}` : '';
    const newKey = `${meta.source || ''}:${meta.doubanId || meta.tmdbId || meta.imdbId || ''}`;
    const haveOld = fs.existsSync(dest) && fs.statSync(dest).size > 1000;
    if (oldMeta && oldMeta.posterUrl === meta.posterUrl && oldKey === newKey && haveOld) return `covers/${movieId}.jpg`;
    const tmp = path.join(this.coverDir, `.${movieId}.${Date.now()}.poster.tmp`);
    try {
      if (!meta.posterUrl) throw new Error('影片没有海报地址');
      if (meta.source === 'douban') await this.douban.downloadPoster(meta.posterUrl, tmp);
      else if (meta.source === 'tmdb') await this.tmdb.downloadPoster(meta.posterUrl, tmp);
      else if (meta.source === 'imdb') await this.imdb.downloadPoster(meta.posterUrl, tmp);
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
    const parsed = movie.parsed || parseFilename(movie.filename);
    if (isCameraClipMovie(movie)) throw new Error('疑似相机/手机素材（流水号文件名），已跳过在线刮削');
    let meta = null;
    let lastErr = null;
    let doubanBlocked = false;
    let doubanBlockedUntil = 0;
    let doubanError = null;
    let imdbMissed = false;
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
    } catch (err) {
      lastErr = err;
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
    // Fallback chain when Douban is blocked / misses / scores too low:
    //   1) TMDB (only when an API key is configured)
    //   2) IMDb public suggestion API (no key, no proxy) when the filename carries a Latin title
    if (!meta && this.tmdb && this.tmdb.configured) {
      try {
        const res = await this.tmdb.findMetadata(parsed, { extraQueries });
        meta = { ...res.meta, matchedBy: 'tmdb', matchedQuery: res.query, confidence: res.confidence, titleSim: res.candidate.titleSim, matchedAt: nowIso() };
      } catch (err) {
        lastErr = new Error(`豆瓣：${lastErr ? lastErr.message : '失败'}；TMDB：${err.message}`);
      }
    }
    if (!meta && this.imdb) {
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
        } else {
          imdbMissed = true;
        }
      } catch (err) {
        lastErr = new Error(`${lastErr ? lastErr.message : '豆瓣未命中'}；IMDb：${err.message}`);
      }
    }
    // 3) AI filename guess (only when enabled): ask the local/cloud model for {title, originalTitle, year}, then retry Douban / IMDb.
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
    // English IMDb metadata → auto-translate to Chinese when AI is enabled (best-effort, never blocks scraping).
    if (meta.source === 'imdb' || meta.matchedBy === 'imdb') meta = await this._aiTranslateMeta(meta);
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
      const tr = await this.ai.translateMovieMeta({ title: srcTitle, originalTitle: meta.originalTitle || srcTitle, intro: srcIntro });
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
    const tr = await this.ai.translateMovieMeta({ title: movie.meta.title || '', originalTitle: movie.meta.originalTitle || srcTitle, intro: srcIntro });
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
    try {
      const d = await this.douban.rematchSearch(q);
      for (const c of d) out.push({ ...c, sourceLabel: '豆瓣' });
    } catch (err) { errors.push(`豆瓣：${err.message}`); }
    if (this.tmdb && this.tmdb.configured) {
      try {
        const t = await this.tmdb.search(q);
        for (const c of t) out.push({ ...c, sourceLabel: 'TMDB' });
      } catch (err) { errors.push(`TMDB：${err.message}`); }
    }
    // IMDb fallback candidates (Latin queries only) — useful while Douban is rate-limited.
    if (this.imdb && /[A-Za-z]{2,}/.test(q)) {
      try {
        const parsedForImdb = { englishTitle: q, cleanTitle: q, queries: [q], year: movie.parsed?.year || null };
        const ir = await this.imdb.searchCandidates(parsedForImdb, { extraQueries: [] });
        for (const c of (ir && ir.candidates) || []) {
          if (c.score >= AUTO_ACCEPT_SCORE) out.push({ ...c, source: 'imdb', sourceLabel: 'IMDb', rating: null, ratingCount: 0 });
        }
      } catch (err) { errors.push(`IMDb：${err.message}`); }
    }
    if (!out.length && errors.length) throw new Error(errors.join('；'));
    const seen = new Set();
    const unique = [];
    for (const c of out) {
      const k = `${c.source}:${c.id}`;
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
    let meta;
    if (candidate.source === 'douban') {
      const detail = await this.douban.getDetail(String(candidate.id), { useCache: false });
      meta = { ...detail, matchedBy: 'douban', matchedQuery: candidate.title || String(candidate.id), confidence: 1, titleSim: 1, manual: true, matchedAt: nowIso() };
    } else if (candidate.source === 'tmdb') {
      if (!this.tmdb || !this.tmdb.configured) throw new Error('未配置 TMDB API Key');
      const detail = await this.tmdb.getDetail(String(candidate.id));
      meta = { ...detail, matchedBy: 'tmdb', matchedQuery: candidate.title || String(candidate.id), confidence: 1, titleSim: 1, manual: true, matchedAt: nowIso() };
    } else if (candidate.source === 'imdb') {
      const baseMeta = toImdbMeta(candidate, movie.parsed || {});
      meta = { ...baseMeta, matchedBy: 'imdb', matchedQuery: candidate.title || String(candidate.id), confidence: 1, titleSim: 1, manual: true, matchedAt: nowIso() };
    } else {
      throw new Error(`不支持的元数据源：${candidate.source}`);
    }
    meta.posterFile = await this._fetchPoster(movie.id, meta, oldMeta);
    movie.meta = meta;
    movie.status = 'ready';
    movie.error = null;
    movie.updatedAt = nowIso();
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

  async _searchSubtitleCandidates(movie, { extraQueries = [] } = {}) {
    let localCid = '';
    let cidError = null;
    try { localCid = await computeCid(movie.path); } catch (err) { cidError = err.message; }
    const queries = [];
    for (const q of [...this._thunderQueries(movie), ...(extraQueries || [])]) {
      const v = String(q || '').trim();
      if (v && !queries.includes(v)) queries.push(v);
    }
    const errors = [];
    let candidates = [];
    let tried = [];
    let providerUsed = 'none';
    let attempted = 1;
    try {
      const res = await this.thunder.search({
        queries,
        localCid,
        durationSec: movie.durationSec || 0,
        maxQueries: 5,
        fileName: movie.filename || path.basename(movie.path || ''),
      });
      candidates = res.candidates || [];
      tried = res.queries || [];
      if (candidates.length) providerUsed = 'thunder';
    } catch (err) { errors.push(`迅雷字幕：${err.message}`); }
    if (!candidates.length && this.assrt && this.assrt.configured) {
      attempted += 1;
      try {
        const res = await this.assrt.search({ queries, localCid, durationSec: movie.durationSec || 0 });
        candidates = res.candidates || [];
        tried = Array.from(new Set([...tried, ...(res.queries || [])]));
        if (candidates.length) providerUsed = 'assrt';
      } catch (err) { errors.push(`ASSRT：${err.message}`); }
    }
    if (!candidates.length && errors.length >= attempted) throw new Error(errors.join('；'));
    return {
      candidates: candidates.slice(0, 60),
      info: { searchedAt: nowIso(), localCid, cidError, queries: tried, provider: providerUsed, totalFound: candidates.length, errors },
    };
  }

  async searchSubtitles(movieId, { extraQueries = [] } = {}) {
    const movie = this.getMovie(movieId);
    const sub = this._ensureSub(movie);
    const res = await this._searchSubtitleCandidates(movie, { extraQueries });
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

  async _writeManagedSubtitle(movie, ext, buffer, { backupExisting = true } = {}) {
    const safeExt = SUB_EXTS.includes(ext) ? ext : 'srt';
    const videoBase = path.basename(movie.path, path.extname(movie.path));
    const dir = path.dirname(movie.path);
    const target = path.join(dir, `${videoBase}.zh.${safeExt}`);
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
      finalPath = path.join(fbDir, `${movie.id}.zh.${safeExt}`);
      if (backupExisting && fs.existsSync(finalPath)) backupPath = this._backupFile(finalPath, '.bak');
      await atomicWriteFile(finalPath, buffer);
      storage = 'app-data';
    }
    return { finalPath, backupPath, storage, ext: safeExt };
  }

  async subtitleApply(movieId, candidateKey, { alignAfter = true } = {}) {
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
    if (cand.provider === 'assrt') {
      const resolved = await this.assrt.resolveCandidate(cand);
      url = resolved.url;
      ext = resolved.ext || ext;
      filename = resolved.filename || filename;
    }
    if (!url) throw new Error('该候选字幕没有可用的下载地址');
    const buf = await this.httpClient.request(url, {
      headers: { 'User-Agent': DOWNLOAD_UA, Accept: '*/*' }, responseType: 'buffer', timeoutMs: 30000,
    });
    if (this._gen !== gen) throw new Error('片库已清空，字幕任务已取消');
    if (!buf || buf.length < 80) throw new Error('字幕下载失败：文件为空或过小');
    const head = buf.subarray(0, 200).toString('utf8').trim().toLowerCase();
    if (head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('<?xml')) throw new Error('字幕下载失败：返回的是网页而不是字幕文件');
    const decoded = detectAndDecode(buf);
    if (!decoded.text || !decoded.text.trim()) throw new Error('字幕下载失败：内容为空');
    const normalizedExt = SUB_EXTS.includes(ext) ? ext : (SUB_EXTS.includes((filename.match(/\.([a-z0-9]+)$/i) || [])[1] || '').toLowerCase() ? (filename.match(/\.([a-z0-9]+)$/i) || [])[1].toLowerCase() : 'srt');
    const parsed = parseSubtitle(decoded.text, normalizedExt);
    if (!parsed.cues.length) throw new Error('下载的字幕无法解析出有效对白，已放弃写入');
    const utf8 = Buffer.from(decoded.text.replace(/^﻿/, ''), 'utf8');
    const written = await this._writeManagedSubtitle(movie, normalizedExt, utf8, { backupExisting: true });

    // Remove our previous managed file if the new candidate uses a different path (backed up first).
    const oldActive = sub.activePath;
    let oldBackup = null;
    if (oldActive && fs.existsSync(oldActive) && path.resolve(oldActive) !== path.resolve(written.finalPath)
        && sub.source && sub.source !== 'local' && path.dirname(path.resolve(oldActive)) === path.dirname(path.resolve(movie.path))
        && /\.zh\.(srt|ass|ssa)$/i.test(oldActive)) {
      try {
        oldBackup = this._backupFile(oldActive, '.bak');
        fs.unlinkSync(oldActive);
      } catch (_) { /* keep old file if removal fails */ }
    }
    const now = nowIso();
    const logs = [{
      at: now, action: 'apply',
      message: `已下载字幕「${cand.label || cand.simpleName || filename}」：${decoded.encoding} → UTF-8，${parsed.cues.length} 条对白`,
      provider: cand.provider || 'thunder', path: written.finalPath,
    }];
    if (written.backupPath) logs.push({ at: now, action: 'apply', message: `已备份原同名外挂字幕：${path.basename(written.backupPath)}` });
    if (oldBackup) logs.push({ at: now, action: 'apply', message: `上一条字幕已备份：${path.basename(oldBackup)}` });
    if (written.storage === 'app-data') logs.push({ at: now, action: 'apply', message: '视频所在磁盘不可写，字幕已改存到应用数据目录（播放时会显式加载）' });
    if (cand.hashMatch) logs.push({ at: now, action: 'apply', message: '本地 CID 与字幕 CID 精确匹配（同一文件）' });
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
      languageText: cand.languageText || '',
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

  async _searchAndApplyTop(movieId, { alignAfter = true } = {}) {
    const search = await this.searchSubtitles(movieId);
    const movie = this.getMovie(movieId);
    if (!search.candidates.length) {
      const sub = this._ensureSub(movie);
      const hasActive = Boolean(sub.activePath && fs.existsSync(sub.activePath));
      if (!hasActive) {
        sub.status = 'none';
        sub.summary = '⚪ 缺字幕：未找到可用字幕，可到 SubHD 手动查找';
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

  /** Align current subtitle; if missing, search and apply the best candidate automatically. */
  async alignMovie(movieId, { mode = 'standard' } = {}) {
    const alignMode = normAlignMode(mode);
    const movie = this.getMovie(movieId);
    const sub = this._ensureSub(movie);
    if (alignMode === 'subtitle-only') {
      if (sub.activePath && fs.existsSync(sub.activePath)) {
        if (sub.status === 'aligned' || sub.status === 'calibrated') return movie;
        return this._quickMatchSubtitle(movie);
      }
      const updated = await this._searchAndApplyTop(movieId, { alignAfter: false });
      if (updated && updated.sub && updated.sub.activePath && fs.existsSync(updated.sub.activePath)) {
        return this._quickMatchSubtitle(updated);
      }
      return updated;
    }
    if (sub.activePath && fs.existsSync(sub.activePath)) return this._alignCurrentSubtitle(movie);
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

  alignAllStart({ ids = null, auto = false, mode = null } = {}) {
    if (this._alignPromise) return this.getJobsStatus().align;
    const explicit = Array.isArray(ids);
    if (this.alignJob && this.alignJob.status === 'paused' && !explicit) return this.alignAllResume();
    if (explicit && this.alignJob && this.alignJob.status === 'paused' && this._alignPromise) return this.getJobsStatus().align;
    const alignMode = normAlignMode(mode || this.config.alignMode);
    const queue = explicit ? ids.filter((id) => this.library.movies[id]) : this.listMovies().map((m) => m.id);
    const missingCount = queue.filter((id) => {
      const m = this.library.movies[id];
      return m && !isCameraClipMovie(m) && !(m.sub && m.sub.activePath && fs.existsSync(m.sub.activePath));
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
          if (movie.sub && movie.sub.activePath && fs.existsSync(movie.sub.activePath)) continue;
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
        : `字幕完成：🟢 已对齐 ${job.aligned || 0} 部，🟡 已校准 ${job.calibrated || 0} 部${job.mismatch ? `，🔴 疑似不匹配 ${job.mismatch} 部` : ''}${job.none ? `，⚪ 缺字幕 ${job.none} 部` : ''}`;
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
      .filter((movie) => !isCameraClipMovie(movie) && wanted.includes((movie.sub && movie.sub.status) || 'none'))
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
            : `字幕完成：🟢 已对齐 ${alignDone.aligned || 0} 部，🟡 已校准 ${alignDone.calibrated || 0} 部${alignDone.mismatch ? `，🔴 疑似不匹配 ${alignDone.mismatch} 部` : ''}${alignDone.none ? `，⚪ 缺字幕 ${alignDone.none} 部` : ''}`;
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

  // ---------------------------------------------------------------- playback

  launchExternalPlayer(movieId) {
    const movie = this.getMovie(movieId);
    const sub = this._ensureSub(movie);
    const subPath = sub.activePath && fs.existsSync(sub.activePath) ? sub.activePath : null;
    const info = launchPlayer({
      videoPath: movie.path,
      subtitlePath: subPath,
      platform: this.platform,
      env: this._options.env || process.env,
      home: this._options.home,
      spawnImpl: this._playerSpawn,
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

module.exports = { LibraryService, AUTO_ACCEPT_SCORE, AUTO_ACCEPT_TITLE_SIM };

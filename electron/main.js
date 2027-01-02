'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const {
  app, BrowserWindow, ipcMain, dialog, protocol, shell, Menu, net,
} = require('electron');
const { LibraryService } = require('../src/core/library-service');
const { findFfmpeg } = require('../src/core/media');
const { AppUpdater } = require('../src/core/updater');

const isMac = process.platform === 'darwin';
const REPO_ROOT = path.join(__dirname, '..');
const MIME_BY_EXT = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo', '.wmv': 'video/x-ms-wmv', '.flv': 'video/x-flv',
  '.ts': 'video/mp2t', '.m2ts': 'video/mp2t', '.rmvb': 'application/vnd.rn-realmedia-vbr',
};

function resolveDataDir() {
  const override = process.env.CINEVAULT_DATA_DIR;
  if (override && override.trim()) return path.resolve(override.trim());
  if (process.env.PORTABLE_EXECUTABLE_DIR) return path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'CineVaultData');
  return path.join(app.getPath('userData'), 'data');
}

const DATA_DIR = resolveDataDir();
if (process.env.CINEVAULT_DATA_DIR || process.env.PORTABLE_EXECUTABLE_DIR) {
  // Keep Chromium profile/single-instance lock next to the isolated data dir (smoke tests, portable usage).
  try { app.setPath('userData', path.join(DATA_DIR, 'electron-profile')); } catch (_) { /* ignore */ }
}

protocol.registerSchemesAsPrivileged([
  { scheme: 'cinevault', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

// 仅为打包冒烟服务：设置 CINEVAULT_SMOKE_NO_THROTTLE=1 时关闭窗口后台节流（窗口被遮挡时 rAF 仍持续推进）。
const smokeNoThrottle = process.env.CINEVAULT_SMOKE_NO_THROTTLE === '1';

let mainWindow = null;
let service = null;
let updater = null;
let autoCheckTimer = null;
let autoCheckScheduled = false;
let ffmpegPath = null;

function emitEvent(type, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try { mainWindow.webContents.send('cv:event', { type, payload }); } catch (_) { /* window is going away */ }
}

function ok(data) { return { ok: true, data }; }
function fail(err) { return { ok: false, error: err && err.message ? err.message : String(err) }; }

function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      if (event.senderFrame && event.senderFrame.url && !event.senderFrame.url.startsWith('file://')) {
        // Only our own renderer may call privileged IPC.
        const u = new URL(event.senderFrame.url);
        if (u.protocol !== 'file:') throw new Error('拒绝来自未知页面的调用');
      }
      return ok(await fn(...args));
    } catch (err) {
      return fail(err);
    }
  });
}

function safeCoverFile(name) {
  if (typeof name !== 'string') return null;
  const base = path.basename(decodeURIComponent(name));
  if (!/^[a-f0-9]{6,64}\.jpg$/i.test(base)) return null;
  return path.join(DATA_DIR, 'covers', base);
}

async function handleCineVaultRequest(request) {
  try {
    const url = new URL(request.url);
    if (url.host !== 'asset') return new Response('Not found', { status: 404 });
    const parts = url.pathname.split('/').filter(Boolean).map((p) => decodeURIComponent(p));
    if (parts[0] === 'cover' && parts.length === 2) {
      const file = safeCoverFile(parts[1]);
      if (!file) return new Response('Not found', { status: 404 });
      let buf;
      try { buf = await fs.promises.readFile(file); } catch (_) { return new Response('Not found', { status: 404 }); }
      return new Response(buf, {
        status: 200,
        headers: {
          'Content-Type': 'image/jpeg',
          'Content-Length': String(buf.length),
          'Cache-Control': 'public, max-age=86400',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }
    if (parts[0] === 'video' && parts.length === 2) {
      let movie;
      try { movie = service.getMovie(parts[1]); } catch (_) { return new Response('Movie not found', { status: 404 }); }
      const filePath = movie.path;
      let stat;
      try { stat = await fs.promises.stat(filePath); } catch (_) { return new Response('File not found', { status: 404 }); }
      if (!stat.isFile()) return new Response('File not found', { status: 404 });
      const total = stat.size;
      const ext = path.extname(filePath).toLowerCase();
      const type = MIME_BY_EXT[ext] || 'application/octet-stream';
      const baseHeaders = {
        'Content-Type': type,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      };
      const range = request.headers.get('range');
      const method = (request.method || 'GET').toUpperCase();
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
        if (!m || (m[1] === '' && m[2] === '')) {
          return new Response(null, { status: 416, headers: { ...baseHeaders, 'Content-Range': `bytes */${total}` } });
        }
        let start;
        let end;
        if (m[1] === '') {
          const suffix = Number(m[2]);
          if (!Number.isFinite(suffix) || suffix <= 0) return new Response(null, { status: 416, headers: { ...baseHeaders, 'Content-Range': `bytes */${total}` } });
          start = Math.max(0, total - suffix);
          end = total - 1;
        } else {
          start = Number(m[1]);
          end = m[2] === '' ? total - 1 : Math.min(Number(m[2]), total - 1);
        }
        if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
          return new Response(null, { status: 416, headers: { ...baseHeaders, 'Content-Range': `bytes */${total}` } });
        }
        const headers = {
          ...baseHeaders,
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Content-Length': String(end - start + 1),
        };
        if (method === 'HEAD') return new Response(null, { status: 206, headers });
        const stream = Readable.toWeb(fs.createReadStream(filePath, { start, end }));
        return new Response(stream, { status: 206, headers });
      }
      const headers = { ...baseHeaders, 'Content-Length': String(total) };
      if (method === 'HEAD') return new Response(null, { status: 200, headers });
      const stream = Readable.toWeb(fs.createReadStream(filePath));
      return new Response(stream, { status: 200, headers });
    }
    return new Response('Not found', { status: 404 });
  } catch (err) {
    return new Response(`Asset error: ${err.message}`, { status: 500 });
  }
}

function registerIpc() {
  handle('config:get', () => service.getConfig());
  handle('config:update', (payload) => {
    const updated = service.updateSettings(payload || {});
    if (payload && payload.uiLang !== undefined) {
      buildAppMenu(resolveMenuLang(updated && updated.uiLang));
    }
    return updated;
  });
  handle('provider:test', (kind, providerId) => service.testProviderConnection(kind, providerId));
  handle('releaseNotes:get', (lang) => service.getReleaseNotes(lang));
  handle('whatsNew:state', (lang) => service.getWhatsNewState(lang));
  handle('folder:add', (dirPath, opts) => service.addFolder(dirPath, opts || {}));
  handle('folder:remove', (folderId) => service.removeFolder(folderId));
  handle('folder:setScanMode', (folderId, scanMode) => service.setFolderScanMode(folderId, scanMode));
  handle('dialog:pickFolder', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择影片所在文件夹或外接硬盘', buttonLabel: '添加此文件夹', properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });
  handle('dialog:pickPlayer', async () => {
    const isMac = process.platform === 'darwin';
    const isWin = process.platform === 'win32';
    const lang = resolveMenuLang(service && service.config ? service.config.uiLang : 'auto');
    const L = PICK_PLAYER_LABELS[lang] || PICK_PLAYER_LABELS['zh-CN'];
    const res = await dialog.showOpenDialog(mainWindow, {
      title: L.title,
      buttonLabel: L.buttonLabel,
      defaultPath: isMac ? '/Applications' : undefined,
      properties: ['openFile'],
      filters: isMac
        ? [{ name: L.macFilter, extensions: ['app'] }]
        : isWin
          ? [{ name: L.winFilter, extensions: ['exe'] }]
          : [{ name: L.otherFilter, extensions: ['*'] }],
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });
  handle('library:list', () => service.listMovies());
  handle('library:get', (id) => service.getMovie(id));
  handle('library:clear', (opts) => service.clearLibrary(opts || {}));
  handle('scan:start', (opts) => service.scanStart(opts || {}));
  handle('scan:pause', () => service.scanPause());
  handle('scan:resume', () => service.scanResume());
  handle('scan:status', () => service.getJobsStatus().scan);
  handle('scrape:start', (opts) => service.scrapeStart(opts || {}));
  handle('scrape:pause', () => service.scrapePause());
  handle('scrape:resume', () => service.scrapeResume());
  handle('rematch:search', (movieId, query) => service.rematchSearch(movieId, query));
  handle('rematch:apply', (movieId, candidate) => service.rematchApply(movieId, candidate));
  handle('subtitle:search', (movieId, opts) => service.searchSubtitles(movieId, opts || {}));
  handle('subtitle:apply', (movieId, candidateKey, opts) => service.subtitleApply(movieId, candidateKey, opts || {}));
  handle('subtitle:align', (movieId) => service.alignMovie(movieId));
  handle('subtitle:searchAndApplyTop', (movieId) => service.subtitleSearchAndApplyTop(movieId));
  handle('subtitle:manualShift', (movieId, deltaSec) => service.subtitleManualShift(movieId, deltaSec));
  handle('subtitle:restore', (movieId) => service.subtitleRestore(movieId));
  handle('subtitle:vtt', (movieId) => service.getVtt(movieId));
  handle('subtitle:embeddedVtt', (movieId, subIndex) => service.getEmbeddedVtt(movieId, subIndex));
  handle('subtitle:coverage', (movieId) => service.getSubtitleCoverage(movieId));
  handle('subtitle:disableWrongExternals', (movieId) => service.disableWrongLangExternalSubtitles(movieId));
  handle('subtitle:convertT2S', (movieId, opts) => service.convertSubtitleToSimplified(movieId, opts || {}));
  handle('subtitle:extractEmbedded', (movieId, subIndex, opts) => service.extractEmbeddedSubtitleTrack(movieId, subIndex, opts || {}));
  handle('subtitle:opaqueMask', (movieId, opts) => service.generateOpaqueMaskSubtitle(movieId, opts || {}));
  handle('subtitle:remuxSafety', (movieId) => service.checkRemuxSafetyForMovie(movieId));
  handle('subtitle:remux', (movieId, opts) => service.remuxMovieSubtitles(movieId, opts || {}));
  handle('subtitle:remuxRestore', (movieId) => service.restoreOriginalMovieVideo(movieId));
  handle('subtitle:aiTranslate', (movieId, opts) => service.aiTranslateSubtitle(movieId, opts || {}));
  handle('align:startAll', (opts) => service.alignAllStart(opts || {}));
  handle('align:pauseAll', () => service.alignAllPause());
  handle('align:resumeAll', () => service.alignAllResume());
  handle('pipeline:start', (opts) => service.pipelineStart(opts || {}));
  handle('pipeline:pause', () => service.pipelinePause());
  handle('pipeline:resume', () => service.pipelineResume());
  handle('pipeline:status', () => service.getJobsStatus().pipeline);
  // ---- AI assistant (dual mode: local llama-server / Ollama, cloud OpenAI-compatible) ----
  handle('ai:getState', (opts) => service.ai.getState(opts || {}));
  handle('ai:detectHardware', () => service.ai.detectHardwareAndRecommend());
  handle('ai:setEnabled', (enabled) => service.ai.setEnabled(enabled));
  handle('ai:setMode', (mode) => service.ai.setMode(mode));
  handle('ai:setTier', (tier) => service.ai.setTier(tier));
  handle('ai:updateLocal', (patch) => service.ai.updateLocal(patch || {}));
  handle('ai:updateCloud', (patch) => service.ai.updateCloud(patch || {}));
  handle('ai:modelDownloadStart', (presetId) => service.ai.startModelDownload(presetId));
  handle('ai:modelDownloadPause', () => service.ai.pauseModelDownload());
  handle('ai:modelDownloadCancel', () => service.ai.cancelModelDownload());
  handle('ai:installRuntime', (opts) => service.ai.installRuntime(opts || {}));
  handle('ai:useOllama', (opts) => service.ai.useOllama(opts || {}));
  handle('ai:pullOllama', (opts) => service.ai.pullOllama(opts || {}));
  handle('ai:testConnection', () => service.ai.testConnection());
  handle('ai:semanticSearch', (query) => service.aiSemanticSearch(query));
  handle('ai:translateMovie', (movieId) => service.aiTranslateMovie(movieId));
  handle('ai:guessMovie', (movieId) => service.aiGuessMovie(movieId));
  handle('ai:subtitleCheck', (movieId) => service.aiSubtitleCheck(movieId));
  // 仅用于打包冒烟：设置 CINEVAULT_SMOKE_STUB_PLAYER=1 时不真正拉起桌面播放器，只记录 play:external 的入参供断言。
  const smokeStubPlayer = process.env.CINEVAULT_SMOKE_STUB_PLAYER === '1';
  const externalPlayCalls = [];
  handle('play:external', (movieId, opts) => {
    const playerId = opts && typeof opts === 'object' && opts.playerId !== undefined ? opts.playerId : null;
    if (smokeStubPlayer) {
      const movie = service.getMovie(movieId);
      const configured = service.getConfig().externalPlayerId || '';
      externalPlayCalls.push({ movieId, playerId, configuredPlayerId: configured, hasPath: Boolean(movie && movie.path), at: Date.now() });
      return {
        stubbed: true, movieId, playerId, configuredPlayerId: configured,
        player: playerId || 'auto', playerLabel: playerId || 'auto',
        subtitleApplied: false, subtitlePath: null, fallbackUsed: false, warnings: [],
      };
    }
    return service.launchExternalPlayer(movieId, {
      openPathFallback: (targetPath) => shell.openPath(targetPath),
      playerId: opts && typeof opts === 'object' ? opts.playerId : undefined,
    });
  });
  // 生产环境默认不注册该通道；仅打包冒烟（CINEVAULT_SMOKE_STUB_PLAYER=1）时暴露记录只读结果。
  if (smokeStubPlayer) handle('smoke:externalPlays', () => externalPlayCalls);
  handle('jobs:getStatus', () => service.getJobsStatus());
  handle('updater:getState', () => updater.getState());
  handle('updater:check', (opts) => updater.checkForUpdates(opts || {}));
  handle('updater:download', () => updater.downloadUpdate());
  handle('updater:cancel', () => updater.cancelDownload());
  handle('updater:install', () => updater.quitAndInstall());
  handle('shell:openExternal', async (url) => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw new Error('仅支持打开 http/https 链接');
    await shell.openExternal(url);
    return true;
  });
  handle('shell:showItemInFolder', (movieId) => {
    const movie = service.getMovie(movieId);
    shell.showItemInFolder(movie.path);
    return true;
  });
  handle('data:openFolder', async () => {
    const err = await shell.openPath(DATA_DIR);
    if (err) throw new Error(`无法打开数据目录：${err}`);
    return true;
  });
  handle('app:info', () => ({
    name: '影库管家 CineVault', version: app.getVersion(), platform: process.platform,
    arch: process.arch, packaged: app.isPackaged, dataDir: DATA_DIR, ffmpegPath,
    electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node,
  }));
}

function resolveMenuLang(setting) {
  const s = String(setting || 'auto').trim();
  if (s === 'zh-CN' || s === 'zh-TW' || s === 'en') return s;
  const loc = String((app && typeof app.getLocale === 'function' ? app.getLocale() : '') || 'zh-CN').toLowerCase();
  if (loc.startsWith('zh-tw') || loc.startsWith('zh-hk') || loc.startsWith('zh-mo') || loc.includes('hant')) return 'zh-TW';
  if (loc.startsWith('en')) return 'en';
  return 'zh-CN';
}

const PICK_PLAYER_LABELS = {
  'zh-CN': { title: '选择外部视频播放器', buttonLabel: '选择此播放器', macFilter: '应用程序', winFilter: '可执行程序 (.exe)', otherFilter: '可执行文件' },
  'zh-TW': { title: '選擇外部影片播放器', buttonLabel: '選擇此播放器', macFilter: '應用程式', winFilter: '執行檔 (.exe)', otherFilter: '執行檔' },
  en: { title: 'Select External Video Player', buttonLabel: 'Select Player', macFilter: 'Applications', winFilter: 'Executable (.exe)', otherFilter: 'Executables' },
};

const MENU_LABELS = {
  'zh-CN': {
    about: (n) => `关于 ${n}`, hide: '隐藏', hideOthers: '隐藏其他', unhide: '全部显示', quit: '退出影库管家',
    edit: '编辑', undo: '撤销', redo: '重做', cut: '剪切', copy: '复制', paste: '粘贴', selectAll: '全选',
    view: '视图', reload: '重新加载', devTools: '开发者工具', fullscreen: '切换全屏',
    window: '窗口', minimize: '最小化', zoom: '缩放', close: '关闭窗口',
  },
  'zh-TW': {
    about: (n) => `關於 ${n}`, hide: '隱藏', hideOthers: '隱藏其他', unhide: '全部顯示', quit: '結束影庫管家',
    edit: '編輯', undo: '復原', redo: '重做', cut: '剪下', copy: '複製', paste: '貼上', selectAll: '全選',
    view: '檢視', reload: '重新載入', devTools: '開發者工具', fullscreen: '切換全螢幕',
    window: '視窗', minimize: '最小化', zoom: '縮放', close: '關閉視窗',
  },
  en: {
    about: (n) => `About ${n}`, hide: 'Hide', hideOthers: 'Hide Others', unhide: 'Show All', quit: 'Quit CineVault',
    edit: 'Edit', undo: 'Undo', redo: 'Redo', cut: 'Cut', copy: 'Copy', paste: 'Paste', selectAll: 'Select All',
    view: 'View', reload: 'Reload', devTools: 'Toggle Developer Tools', fullscreen: 'Toggle Full Screen',
    window: 'Window', minimize: 'Minimize', zoom: 'Zoom', close: 'Close Window',
  },
};

function buildAppMenu(lang = 'zh-CN') {
  const L = MENU_LABELS[lang] || MENU_LABELS['zh-CN'];
  const template = [
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { role: 'about', label: L.about(app.name) }, { type: 'separator' },
        { role: 'hide', label: L.hide }, { role: 'hideOthers', label: L.hideOthers }, { role: 'unhide', label: L.unhide },
        { type: 'separator' }, { role: 'quit', label: L.quit },
      ],
    }] : []),
    {
      label: L.edit,
      submenu: [
        { role: 'undo', label: L.undo }, { role: 'redo', label: L.redo }, { type: 'separator' },
        { role: 'cut', label: L.cut }, { role: 'copy', label: L.copy }, { role: 'paste', label: L.paste },
        { role: 'selectAll', label: L.selectAll },
      ],
    },
    {
      label: L.view,
      submenu: [
        ...(app.isPackaged ? [] : [{ role: 'reload', label: L.reload }, { role: 'toggleDevTools', label: L.devTools }, { type: 'separator' }]),
        { role: 'togglefullscreen', label: L.fullscreen },
      ],
    },
    {
      label: L.window,
      submenu: [
        { role: 'minimize', label: L.minimize }, { role: 'zoom', label: L.zoom }, { role: 'close', label: L.close },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1460, height: 920, minWidth: 1120, minHeight: 700,
    backgroundColor: '#0a0c11',
    title: '影库管家 CineVault',
    show: false,
    titleBarStyle: isMac ? 'hiddenInset' : 'default',
    trafficLightPosition: isMac ? { x: 18, y: 20 } : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      webSecurity: true,
      backgroundThrottling: !smokeNoThrottle,
    },
  });
  mainWindow.once('ready-to-show', () => { try { mainWindow.show(); } catch (_) { /* ignore */ } });
  mainWindow.webContents.once('did-finish-load', () => {
    if (autoCheckScheduled || !updater || !service) return;
    autoCheckScheduled = true;
    const cfg = service.getConfig();
    if (cfg && cfg.autoCheckUpdates === false) return;
    const rawDelay = Number(process.env.CINEVAULT_UPDATE_CHECK_DELAY_MS);
    const delayMs = Number.isFinite(rawDelay) && rawDelay >= 200 ? rawDelay : 4000;
    autoCheckTimer = setTimeout(() => {
      autoCheckTimer = null;
      if (!updater || !service) return;
      const curCfg = service.getConfig();
      if (curCfg && curCfg.autoCheckUpdates === false) return;
      updater.checkForUpdates({ silent: true }).catch(() => {});
    }, delayMs);
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const current = mainWindow.webContents.getURL();
    if (url !== current) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
    }
  });
  mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());
  mainWindow.loadFile(path.join(REPO_ROOT, 'renderer', 'index.html')).catch((err) => {
    console.error('[CineVault] Failed to load renderer:', err);
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    try {
      ffmpegPath = findFfmpeg({
        resourcesPath: app.isPackaged ? process.resourcesPath : null,
        repoRoot: REPO_ROOT,
        platform: process.platform,
        arch: process.arch,
      });
    } catch (err) {
      ffmpegPath = null;
      console.error('[CineVault] ffmpeg not found:', err.message);
    }
    try {
      service = new LibraryService({
        dataDir: DATA_DIR,
        ffmpegPath,
        emit: emitEvent,
        platform: process.platform,
        minSizeBytes: process.env.CINEVAULT_MIN_SIZE_MB ? Number(process.env.CINEVAULT_MIN_SIZE_MB) * 1024 * 1024 : undefined,
      }).init();
    } catch (err) {
      console.error('[CineVault] Failed to initialise library service:', err);
      dialog.showErrorBox('影库管家启动失败', `无法初始化本地影片库：${err.message}\n数据目录：${DATA_DIR}`);
      app.quit();
      return;
    }
    // Use Chromium's network stack (net.fetch) so in-app update checks and downloads
    // automatically respect macOS/Windows system proxies, PAC scripts, and VPNs.
    const updaterFetch = (net && typeof net.fetch === 'function')
      ? (url, init) => net.fetch(url, init)
      : (...args) => globalThis.fetch(...args);

    updater = new AppUpdater({
      currentVersion: app.getVersion(),
      dataDir: DATA_DIR,
      isPackaged: app.isPackaged,
      execPath: process.execPath,
      platform: process.platform,
      arch: process.arch,
      updateUrl: process.env.CINEVAULT_UPDATE_URL || undefined,
      getMirror: () => (service && service.config ? service.config.updateMirror : ''),
      fetchImpl: updaterFetch,
      emit: (st) => emitEvent('updater:state', st),
      quitAppFn: () => app.quit(),
    });
    protocol.handle('cinevault', handleCineVaultRequest);
    registerIpc();
    buildAppMenu(resolveMenuLang(service && service.getConfig ? service.getConfig().uiLang : 'auto'));
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (!isMac) app.quit();
  });

  // Make sure the on-demand llama-server child process never outlives the app.
  const stopAiRuntime = () => {
    if (autoCheckTimer) { clearTimeout(autoCheckTimer); autoCheckTimer = null; }
    try { if (service) service.shutdown(); } catch (_) { /* ignore */ }
    try {
      if (service && service.ai && service.ai.llama) {
        const st = service.ai.llama.status();
        const child = service.ai.llama._child;
        if (child && st.pid) { try { child.kill('SIGKILL'); } catch (_) { /* ignore */ } }
        Promise.resolve(service.ai.llama.kill()).catch(() => {});
      }
    } catch (_) { /* ignore */ }
  };
  app.on('before-quit', stopAiRuntime);
  process.on('exit', stopAiRuntime);
}

process.on('uncaughtException', (err) => { console.error('[CineVault] uncaughtException:', err); });
process.on('unhandledRejection', (err) => { console.error('[CineVault] unhandledRejection:', err); });

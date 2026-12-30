/* CineVault renderer — plain JS, no framework, no bundler. All dynamic text is HTML-escaped. */
(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const invoke = (channel, ...args) => window.cv.invoke(channel, ...args);

  // ------------------------------------------------------------------ helpers
  function esc(value) {
    return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }
  function fmtCount(n) {
    const v = Number(n) || 0;
    if (v >= 100000000) return tr('unitYi', { val: (v / 100000000).toFixed(1) });
    if (v >= 10000) return tr('unitWan', { val: (v / 10000).toFixed(1) });
    return String(v);
  }
  function fmtBytes(n) {
    if (!Number.isFinite(n) || n <= 0) return tr('unknown');
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let v = n; let i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
    return `${v.toFixed(i >= 3 ? 2 : (v >= 100 || i === 0 ? 0 : 1))} ${units[i]}`;
  }
  function fmtDurClock(sec) {
    const total = Math.round(Number(sec) || 0);
    if (total <= 0) return '--:--';
    const h = Math.floor(total / 3600); const m = Math.floor((total % 3600) / 60); const s = total % 60;
    const p = (x) => String(x).padStart(2, '0');
    return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${m}:${p(s)}`;
  }
  function fmtDurCn(sec) {
    const total = Math.round(Number(sec) || 0);
    if (total <= 0) return tr('durUnknown');
    const h = Math.floor(total / 3600); const m = Math.floor((total % 3600) / 60); const s = total % 60;
    if (h > 0) return tr('durHoursMin', { h, m: String(m).padStart(2, '0') });
    return tr('durMinSec', { m, s: String(s).padStart(2, '0') });
  }
  function fmtSigned(sec, digits = 2) {
    const v = Number(sec) || 0;
    const zero = Math.abs(v) < 0.5 * 10 ** (-digits);
    return `${zero ? '' : (v > 0 ? '+' : '')}${zero ? (0).toFixed(digits) : v.toFixed(digits)}`;
  }
  function timeHHMMSS(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '--:--:--';
    const p = (x) => String(x).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }
  function fmtDateTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    const p = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  function hashHue(str) {
    let h = 0;
    for (let i = 0; i < String(str).length; i += 1) h = (h * 31 + String(str).charCodeAt(i)) % 360;
    return (h % 50) + 8; // warm-leaning palette band, darker variations handled in CSS
  }
  function providerLabel(p) {
    return ({
      thunder: tr('provThunder'),
      assrt: 'ASSRT',
      opensubtitles: 'OpenSubtitles',
      subdl: 'Subdl',
      subsource: 'SubSource',
      local: tr('provLocal'),
      embedded: tr('provEmbedded'),
      'extracted-embedded': tr('provExtracted'),
      'ai-translate': tr('provAiTranslate'),
      douban: tr('provDouban'),
      imdb: 'IMDb',
      tmdb: 'TMDB',
      omdb: 'OMDb',
      tvmaze: 'TVmaze',
    })[p] || (p || '—');
  }
  function currentUiLang() {
    const raw = (state.config && state.config.uiLang) || 'auto';
    if (window.cvI18n && typeof window.cvI18n.resolveUiLang === 'function') {
      return window.cvI18n.resolveUiLang(raw, navigator.language);
    }
    return raw === 'en' || raw === 'zh-TW' ? raw : 'zh-CN';
  }
  function tr(key, params) {
    if (window.cvI18n && typeof window.cvI18n.t === 'function') {
      return window.cvI18n.t(currentUiLang(), key, params);
    }
    return key;
  }
  function applyStaticI18n() {
    const lang = currentUiLang();
    document.documentElement.lang = lang;
    document.title = tr('appTitle');
    $$('[data-i18n]').forEach((el) => {
      const k = el.dataset.i18n;
      if (k) el.textContent = tr(k);
    });
    $$('[data-i18n-title]').forEach((el) => {
      const k = el.dataset.i18nTitle;
      if (k) el.title = tr(k);
    });
    $$('[data-i18n-aria-label]').forEach((el) => {
      const k = el.dataset.i18nAriaLabel;
      if (k) el.setAttribute('aria-label', tr(k));
    });
    $$('[data-i18n-placeholder]').forEach((el) => {
      const k = el.dataset.i18nPlaceholder;
      if (k) el.placeholder = tr(k);
    });
    const search = $('#search-input');
    if (search) search.placeholder = tr('searchPlaceholder');
  }
  function targetSubLang() {
    return (state.config && state.config.subtitleLang) || 'zh-CN';
  }
  function langMatchesTarget(langCode, target, { acceptUnspecifiedChinese = false } = {}) {
    const tgt = target || targetSubLang();
    if (!tgt || tgt === 'any') return true;
    const lc = String(langCode || 'und').toLowerCase();
    if (!lc || lc === 'und') return false;
    const t = String(tgt).toLowerCase();
    if (lc === t) return true;
    if (t === 'zh-cn') return lc === 'zh-hans' || lc === 'zh-cn' || lc === 'chs' || (acceptUnspecifiedChinese && lc === 'zh');
    if (t === 'zh-tw') return lc === 'zh-hant' || lc === 'zh-tw' || lc === 'cht' || (acceptUnspecifiedChinese && lc === 'zh');
    return lc.split('-')[0] === t.split('-')[0];
  }
  function wrongEmbeddedTracksOf(m) {
    const streams = Array.isArray(m && m.subtitleStreams) ? m.subtitleStreams : [];
    const tgt = targetSubLang();
    if (!streams.length || tgt === 'any') return [];
    return streams.filter((s) => s && s.langCode && s.langCode !== 'und' && !langMatchesTarget(s.langCode, tgt, { acceptUnspecifiedChinese: true }));
  }
  function matchingEmbeddedTracksOf(m) {
    const streams = Array.isArray(m && m.subtitleStreams) ? m.subtitleStreams : [];
    const tgt = targetSubLang();
    if (!streams.length) return [];
    if (tgt === 'any') return streams.filter(Boolean);
    return streams.filter((s) => s && s.langCode && s.langCode !== 'und' && langMatchesTarget(s.langCode, tgt, { acceptUnspecifiedChinese: true }));
  }
  function isEmbeddedMatched(m) {
    return Boolean(m && m.sub && (m.sub.embeddedMatch || m.sub.source === 'embedded') && !m.sub.activePath);
  }
  function subLangDisplay(code) {
    const map = {
      'zh-CN': 'langZhCn', 'zh-Hans': 'langZhCn', 'zh-TW': 'langZhTw', 'zh-Hant': 'langZhTw',
      zh: 'langZh', en: 'langEn', ja: 'langJa', ko: 'langKo', fr: 'langFr', de: 'langDe',
      es: 'langEs', ru: 'langRu', it: 'langIt', pt: 'langPt', ar: 'langAr', th: 'langTh',
      vi: 'langVi', id: 'langId', und: 'langUnd',
    };
    if (map[code]) return tr(map[code]);
    return code || tr('langUnd');
  }
  function statusMeta(key) {
    const spec = {
      aligned: { emoji: '🟢', label: tr('statusAlignedLabel'), big: tr('statusAlignedBig'), pill: 'aligned' },
      calibrated: { emoji: '🟡', label: tr('statusCalibratedLabel'), big: tr('statusCalibratedBig'), pill: 'calibrated' },
      matched: { emoji: '🔵', label: tr('statusMatchedLabel'), big: tr('statusMatchedBig'), pill: 'matched' },
      mismatch: { emoji: '🔴', label: tr('statusMismatchLabel'), big: tr('statusMismatchBig'), pill: 'mismatch' },
      none: { emoji: '⚪', label: tr('statusNoneLabel'), big: tr('statusNoneBig'), pill: 'none' },
      unchecked: { emoji: '⏳', label: tr('statusUncheckedLabel'), big: tr('statusUncheckedBig'), pill: 'unchecked' },
    };
    return spec[key] || spec.none;
  }
  const STATUS_KEYS = new Set(['aligned', 'calibrated', 'matched', 'mismatch', 'none', 'unchecked']);
  function getTabs() {
    return [
      { key: 'all', label: tr('tabAll'), emoji: '', cls: '' },
      { key: 'aligned', label: tr('tabAligned'), emoji: '🟢', cls: 'tab-aligned' },
      { key: 'calibrated', label: tr('tabCalibrated'), emoji: '🟡', cls: 'tab-calibrated' },
      { key: 'mismatch', label: tr('tabMismatch'), emoji: '🔴', cls: 'tab-mismatch' },
      { key: 'none', label: tr('tabNone'), emoji: '⚪', cls: '' },
      { key: 'unchecked', label: tr('tabUnchecked'), emoji: '⏳', cls: '' },
      { key: 'unscraped', label: tr('tabUnscraped'), emoji: '🎨', cls: '' },
      { key: 'matched', label: tr('tabMatched'), emoji: '🔵', cls: 'tab-matched' },
    ];
  }
  function filterLabel(key) {
    const map = {
      scraped: tr('filterScraped'),
      aligned: `🟢 ${tr('tabAligned')}`,
      calibrated: `🟡 ${tr('tabCalibrated')}`,
      matched: `🔵 ${tr('tabMatched')}`,
      mismatch: `🔴 ${tr('tabMismatch')}`,
      none: `⚪ ${tr('tabNone')}`,
      unchecked: `⏳ ${tr('tabUnchecked')}`,
      unscraped: `🎨 ${tr('tabUnscraped')}`,
    };
    return map[key] || key;
  }
  function currentAlignMode() {
    return (state.config && state.config.alignMode === 'subtitle-only') ? 'subtitle-only' : 'standard';
  }
  function subStatusOf(m) {
    const s = m && m.sub && m.sub.status ? m.sub.status : 'none';
    return STATUS_KEYS.has(s) ? s : 'none';
  }
  function isScraped(m) { return Boolean(m.meta && m.meta.title); }
  function movieTitle(m) {
    return (m.meta && m.meta.title) || (m.parsed && (m.parsed.cleanTitle || m.parsed.rawStem)) || m.filename || tr('unnamedMovie');
  }
  function movieOrig(m) {
    const t = movieTitle(m);
    const orig = (m.meta && m.meta.originalTitle) || (m.parsed && m.parsed.englishTitle) || '';
    if (orig && orig !== t) return orig;
    const raw = m.parsed && m.parsed.rawStem;
    return raw && raw !== t ? raw : '';
  }
  function movieYear(m) {
    return String((m.meta && m.meta.year) || (m.parsed && m.parsed.year) || '');
  }
  function posterUrl(m) {
    if (!m.meta || !m.meta.posterFile) return '';
    const base = String(m.meta.posterFile).split('/').pop();
    const v = encodeURIComponent(m.meta.matchedAt || m.updatedAt || '1');
    return `cinevault://asset/cover/${encodeURIComponent(base)}?v=${v}`;
  }

  // ------------------------------------------------------------------ state
  const state = {
    config: null,
    info: null,
    movies: [],
    jobs: { scan: { status: 'idle' }, scrape: { status: 'idle' }, align: { status: 'idle' }, pipeline: { status: 'idle' } },
    scanNotice: null,
    doubanBlockedUntil: 0,
    ai: null,
    aiDownload: null,
    aiTest: null,
    aiSemantic: null,
    updater: null,
    updaterNotifiedVersion: '',
    updaterReadyNotifiedVersion: '',
    clearConfirm: false,
    view: 'library',
    statusFilter: 'all',
    sublangFilter: '',
    genre: '',
    year: '',
    folder: '',
    sort: 'added',
    query: '',
    filterDrawerOpen: false,
    topMoreOpen: false,
    seriesKey: null,
    seriesReturnKey: null,
    detailId: null,
    detailMovie: null,
    detailExpanded: false,
    detailRenderId: null,
    detailRemuxSafety: null,
    aiSubTranslateMode: 'target-only',
    whatsNew: null,
    whatsNewCheckedOnBoot: false,
    providerTest: {},
    rematch: null,
    preview: null,
    previewBlobUrl: null,
    _rematchToken: 0,
    _rematchTimer: null,
    _refreshTimer: null,
    _refreshing: false,
    _refreshQueued: false,
    _doneTimers: {},
  };

  // ------------------------------------------------------------------ toast
  function showToast(message, type = 'info', ms = 3600) {
    const root = $('#toast-root');
    if (!root) return;
    const icons = { info: 'ℹ', success: '✓', warn: '!', error: '✕' };
    while (root.children.length >= 4) root.removeChild(root.firstElementChild);
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.innerHTML = `<span class="t-ico">${icons[type] || 'ℹ'}</span><span class="t-msg">${esc(message)}</span>`;
    root.appendChild(el);
    const remove = () => {
      if (!el.isConnected) return;
      el.classList.add('leaving');
      setTimeout(() => { if (el.isConnected) el.remove(); }, 240);
    };
    el.addEventListener('click', remove);
    setTimeout(remove, Math.max(1800, ms));
  }

  async function withBtnBusy(btn, fn) {
    if (btn && btn.classList.contains('busy')) return undefined;
    if (btn) { btn.classList.add('busy'); btn.disabled = true; btn.dataset.wasDisabled = '0'; }
    try {
      return await fn();
    } catch (err) {
      showToast((err && err.message) || tr('opFailed'), 'error', 5600);
      return undefined;
    } finally {
      if (btn && btn.isConnected) { btn.classList.remove('busy'); btn.disabled = false; }
    }
  }

  // ------------------------------------------------------------------ data
  async function refreshLibrary() {
    if (state._refreshing) { state._refreshQueued = true; return; }
    state._refreshing = true;
    try {
      const movies = await invoke('library:list');
      state.movies = Array.isArray(movies) ? movies : [];
      renderSidebar();
      renderTabs();
      renderFilterOptions();
      renderGrid();
      if (state.detailId && state.detailMovie) {
        const fresh = state.movies.find((m) => m.id === state.detailId);
        if (fresh) {
          state.detailMovie = fresh;
          if (!state.rematch && !state.preview) renderModals({ keepScroll: true });
        }
      } else if (state.seriesKey && !state.preview && !state.rematch) {
        renderModals({ keepScroll: true });
      }
    } catch (err) {
      console.error('[CineVault] refreshLibrary failed', err);
    } finally {
      state._refreshing = false;
      if (state._refreshQueued) { state._refreshQueued = false; scheduleRefresh(); }
    }
  }
  function scheduleRefresh(delay = 260) {
    clearTimeout(state._refreshTimer);
    state._refreshTimer = setTimeout(() => { refreshLibrary(); }, delay);
  }

  function applyJob(type, job) {
    if (!job || !job.status) return;
    state.jobs[type] = job;
    clearTimeout(state._doneTimers[type]);
    if (job.status === 'done' || job.status === 'error') {
      const stamp = job.finishedAt || job.updatedAt || '';
      const wait = type === 'pipeline' ? 9000 : (job.status === 'done' ? 3000 : 9000);
      state._doneTimers[type] = setTimeout(() => {
        const cur = state.jobs[type];
        if (cur && cur.status === job.status && (cur.finishedAt || cur.updatedAt || '') === stamp) {
          state.jobs[type] = { status: 'idle' };
          renderQueueDock();
          renderActionButtons();
        }
      }, wait);
    }
    if (type === 'pipeline' && job.scan && job.scan.movieDirNotice) setScanNotice(job.scan);
    if (type === 'scan' && job.movieDirNotice) setScanNotice(job);
    renderQueueDock();
    renderActionButtons();
  }

  // ------------------------------------------------------------------ smart scan notice
  function setScanNotice(job) {
    if (!job || !job.movieDirNotice) return;
    state.scanNotice = {
      notice: job.movieDirNotice, mode: job.mode || 'smart', scanLevel: Number(job.scanLevel) || 0,
      detectedMovieDirs: job.detectedMovieDirs || [], skippedMediaDirs: job.skippedMediaDirs || [], skippedCameraFiles: Number(job.skippedCameraFiles) || 0,
    };
    renderScanNotice();
  }
  function renderScanNotice() {
    const host = $('#scan-notice');
    if (!host) return;
    const n = state.scanNotice;
    if (!n || !n.notice) { host.classList.add('hidden'); host.innerHTML = ''; return; }
    const canFull = n.mode === 'smart' && n.scanLevel === 1 && state.jobs.pipeline.status !== 'running';
    host.classList.remove('hidden');
    host.classList.toggle('full', n.mode === 'full');
    const fullBtn = canFull ? `<button class="btn btn-tiny btn-accent" data-notice-action="full-scan" title="${esc(tr('noticeFullScanTitle'))}">${esc(tr('noticeFullScan'))}</button>` : '';
    host.innerHTML = `<span class="sn-ico">${n.mode === 'full' ? '🌐' : '🎯'}</span><span class="sn-text">${esc(n.notice)}</span><span class="sn-actions">${fullBtn}<button class="btn btn-tiny btn-ghost" data-notice-action="dismiss" title="${esc(tr('noticeDismissTitle'))}">✕</button></span>`;
  }

  // ------------------------------------------------------------------ sidebar & stats
  function computeCounts() {
    const c = { total: state.movies.length, scraped: 0, unscraped: 0, aligned: 0, calibrated: 0, matched: 0, mismatch: 0, none: 0, unchecked: 0 };
    for (const m of state.movies) {
      if (isScraped(m)) c.scraped += 1; else c.unscraped += 1;
      const st = subStatusOf(m);
      c[st] += 1;
    }
    return c;
  }

  function renderSidebar() {
    const cfg = state.config;
    const c = computeCounts();
    const entriesCount = buildPosterEntries(state.movies).length;
    const navCount = $('#nav-count');
    if (navCount) navCount.textContent = String(entriesCount);
    const ver = $('#version-label');
    if (ver) {
      const verNum = (cfg && cfg.version) || (state.info && state.info.version) || '1.3.0';
      ver.textContent = tr('whatsNewLink', { version: verNum });
      ver.title = tr('whatsNewTitle');
    }
    const modeSel = $('#pipeline-mode-select');
    if (modeSel) modeSel.value = currentAlignMode();
    const host = $('#side-stats');
    if (host) {
      const ready = c.aligned + c.calibrated + c.matched;
      const pct = c.total ? Math.round((ready / c.total) * 100) : 0;
      host.innerHTML = `
        <div class="side-stats-compact">
          <div>${esc(tr('sideStatsCompact', { items: entriesCount, files: c.total, ready }))}</div>
          <div class="ss-bar"><i style="width:${pct}%"></i></div>
        </div>
      `;
    }
    renderActionButtons();
    renderAiBadge();
    renderUpdaterBadge();
  }

  function renderUpdaterBadge() {
    const badge = $('#nav-update-badge');
    if (!badge) return;
    const u = state.updater;
    const show = Boolean(u && (u.updateAvailable || u.status === 'downloaded' || u.status === 'downloading') && u.latestVersion);
    badge.classList.toggle('hidden', !show);
    if (!show) {
      badge.textContent = '';
      badge.classList.remove('ready');
      return;
    }
    const isReady = u.status === 'downloaded';
    badge.classList.toggle('ready', isReady);
    badge.textContent = `⬆ v${u.latestVersion}`;
    badge.title = isReady
      ? tr('updaterReadyToast', { ver: u.latestVersion })
      : tr('updaterAvailToast', { ver: u.latestVersion });
  }

  function renderAiBadge() {
    const badge = $('#ai-nav-badge');
    if (!badge) return;
    const ai = state.ai;
    if (!ai) { badge.textContent = tr('navAiOff'); badge.style.color = ''; return; }
    if (!ai.enabled) { badge.textContent = tr('navAiOff'); badge.style.color = 'var(--faint)'; }
    else if (ai.ready) { badge.textContent = tr('navAiOn'); badge.style.color = 'var(--green)'; }
    else { badge.textContent = tr('navAiPending'); badge.style.color = 'var(--amber)'; }
  }

  function renderActionButtons() {
    const pipe = state.jobs.pipeline || { status: 'idle' };
    const ps = $('#btn-pipeline');
    const pipeText = pipe.status === 'paused' ? tr('btnPipelineResume', { stage: pipe.stageLabel || '' }) : (pipe.status === 'running' ? tr('btnPipelineRunning', { stage: pipe.stageLabel || tr('stageInProgress') }) : tr('btnPipelineShort'));
    if (ps) { ps.textContent = pipeText; ps.disabled = false; }
    const scan = state.jobs.scan || { status: 'idle' };
    const scrape = state.jobs.scrape || { status: 'idle' };
    const align = state.jobs.align || { status: 'idle' };
    const fastOnly = currentAlignMode() === 'subtitle-only';
    const map = [
      ['#btn-scan', scan, tr('btnScanTopIdle'), tr('btnScanResume'), tr('btnScanRunning'), '⟳'],
      ['#btn-scrape', scrape, tr('btnScrapeIdle'), tr('btnScrapeResume'), tr('btnScrapeRunning'), '✦'],
      ['#btn-top-align', align, fastOnly ? tr('btnAlignFastTopIdle') : tr('btnAlignStdTopIdle'), fastOnly ? tr('btnAlignFastResume') : tr('btnAlignStdResume'), fastOnly ? tr('btnAlignFastRunning') : tr('btnAlignStdRunning'), '◎'],
    ];
    for (const [sel, job, idleText, pausedText, runningText, ico] of map) {
      const btn = $(sel);
      if (!btn) continue;
      const paused = job.status === 'paused';
      const running = job.status === 'running';
      btn.textContent = paused ? `▶ ${pausedText}` : (running ? `${runningText}` : `${ico} ${idleText}`);
      btn.disabled = false;
    }
  }

  function countForFilter(key) {
    const c = computeCounts();
    if (key === 'all') return c.total;
    return c[key] !== undefined ? c[key] : 0;
  }

  function renderTabs() {
    const host = $('#status-tabs');
    if (!host) return;
    host.innerHTML = getTabs().map((t) => `
      <button class="tab ${t.cls} ${state.statusFilter === t.key ? 'active' : ''}" data-status="${t.key}" role="tab" aria-selected="${state.statusFilter === t.key}">
        ${t.emoji ? `${t.emoji} ` : ''}${esc(t.label)} <span class="tab-count">${countForFilter(t.key)}</span>
      </button>`).join('');
  }

  function renderFilterOptions() {
    const movies = state.movies;
    const sublangSel = $('#filter-sublang');
    const genreSel = $('#filter-genre'); const yearSel = $('#filter-year'); const folderSel = $('#filter-folder'); const sortSel = $('#sort-by');
    if (!genreSel || !yearSel || !folderSel || !sortSel) return;
    if (sublangSel) {
      const wrongEmbCount = movies.filter((m) => wrongEmbeddedTracksOf(m).length > 0).length;
      const hasEmbCount = movies.filter((m) => Array.isArray(m.subtitleStreams) && m.subtitleStreams.length > 0).length;
      const maskCount = movies.filter((m) => m.sub && m.sub.isOpaqueMask).length;
      sublangSel.innerHTML = [
        `<option value="">${esc(tr('allSubFilters'))}</option>`,
        `<option value="wrong-embedded">${esc(tr('subFilterWrongEmb'))} (${wrongEmbCount})</option>`,
        `<option value="has-embedded">${esc(tr('subFilterHasEmb'))} (${hasEmbCount})</option>`,
        `<option value="ext-zh-CN">${esc(tr('subFilterZhHans'))}</option>`,
        `<option value="ext-zh-TW">${esc(tr('subFilterZhHant'))}</option>`,
        `<option value="ext-en">${esc(tr('subFilterEn'))}</option>`,
        `<option value="ext-other">${esc(tr('subFilterOtherLang'))}</option>`,
        `<option value="opaque-mask">${esc(tr('subFilterOpaqueMask'))} (${maskCount})</option>`,
      ].join('');
      sublangSel.value = state.sublangFilter || '';
    }
    const genres = new Map(); const years = new Map();
    for (const m of movies) {
      for (const g of (m.meta && m.meta.genres) || []) {
        if (!g) continue;
        genres.set(g, (genres.get(g) || 0) + 1);
      }
      const y = movieYear(m);
      if (y) years.set(y, (years.get(y) || 0) + 1);
    }
    const genreList = Array.from(genres.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], currentUiLang())).map((x) => x[0]);
    const yearList = Array.from(years.keys()).sort((a, b) => Number(b) - Number(a));
    if (state.genre && !genres.has(state.genre)) state.genre = '';
    if (state.year && !years.has(state.year)) state.year = '';
    genreSel.innerHTML = `<option value="">${esc(tr('allGenres'))}</option>${genreList.map((g) => `<option value="${esc(g)}">${esc(g)} (${genres.get(g)})</option>`).join('')}`;
    yearSel.innerHTML = `<option value="">${esc(tr('allYears'))}</option>${yearList.map((y) => `<option value="${esc(y)}">${esc(y)} (${years.get(y)})</option>`).join('')}`;
    const folders = (state.config && state.config.folders) || [];
    if (state.folder && !folders.some((f) => f.id === state.folder)) state.folder = '';
    folderSel.innerHTML = `<option value="">${esc(tr('allFolders'))}</option>${folders.map((f) => `<option value="${esc(f.id)}">${esc(f.name)}</option>`).join('')}`;
    genreSel.value = state.genre;
    yearSel.value = state.year;
    folderSel.value = state.folder;
    sortSel.value = state.sort;
    updateFilterBadge();
  }

  function updateFilterBadge() {
    const count = [state.sublangFilter, state.genre, state.year, state.folder].filter(Boolean).length;
    const badge = $('#filter-active-badge');
    if (badge) {
      badge.textContent = String(count);
      badge.classList.toggle('hidden', count === 0);
    }
    const btn = $('#btn-toggle-filters');
    if (btn) {
      btn.classList.toggle('active', Boolean(state.filterDrawerOpen || count > 0));
      btn.setAttribute('aria-expanded', state.filterDrawerOpen ? 'true' : 'false');
    }
    const drawer = $('#filter-drawer');
    if (drawer) drawer.classList.toggle('hidden', !state.filterDrawerOpen);
  }

  function renderActiveFilters() {
    updateFilterBadge();
    const host = $('#active-filters');
    if (!host) return;
    const chips = [];
    if (state.statusFilter !== 'all') chips.push({ key: 'status', label: filterLabel(state.statusFilter) });
    if (state.sublangFilter) {
      const subLabels = {
        'wrong-embedded': tr('subFilterWrongEmb'),
        'has-embedded': tr('subFilterHasEmb'),
        'ext-zh-CN': tr('subFilterZhHans'),
        'ext-zh-TW': tr('subFilterZhHant'),
        'ext-en': tr('subFilterEn'),
        'ext-other': tr('subFilterOtherLang'),
        'opaque-mask': tr('subFilterOpaqueMask'),
      };
      chips.push({ key: 'sublang', label: subLabels[state.sublangFilter] || state.sublangFilter });
    }
    if (state.genre) chips.push({ key: 'genre', label: tr('chipGenre', { v: state.genre }) });
    if (state.year) chips.push({ key: 'year', label: tr('chipYear', { v: state.year }) });
    if (state.folder) {
      const f = ((state.config && state.config.folders) || []).find((x) => x.id === state.folder);
      chips.push({ key: 'folder', label: tr('chipFolder', { v: f ? f.name : state.folder }) });
    }
    if (state.query.trim()) chips.push({ key: 'query', label: tr('chipSearch', { v: state.query.trim() }) });
    if (!chips.length) { host.innerHTML = ''; return; }
    host.innerHTML = chips.map((c) => `<span class="chip">${esc(c.label)}<button data-clear-filter="${c.key}" title="${esc(tr('chipRemoveFilter'))}">✕</button></span>`).join('');
  }

  // ------------------------------------------------------------------ filtering / grid / TV series grouping
  function seriesKeyOf(m) {
    return (m && m.parsed && m.parsed.isSeries && m.parsed.seriesKey) ? String(m.parsed.seriesKey) : '';
  }
  function sortEpisodes(list) {
    return list.slice().sort((a, b) => {
      const sa = Number(a && a.parsed && a.parsed.season) || 9999;
      const sb = Number(b && b.parsed && b.parsed.season) || 9999;
      if (sa !== sb) return sa - sb;
      const ea = Number(a && a.parsed && a.parsed.episode) || 9999;
      const eb = Number(b && b.parsed && b.parsed.episode) || 9999;
      if (ea !== eb) return ea - eb;
      return String(a && a.filename || '').localeCompare(String(b && b.filename || ''), currentUiLang(), { numeric: true });
    });
  }
  function seriesTitleOf(episodes) {
    for (const ep of episodes) {
      if (ep && ep.meta && ep.meta.title) return ep.meta.title;
    }
    for (const ep of episodes) {
      if (ep && ep.parsed && ep.parsed.seriesTitle) return ep.parsed.seriesTitle;
    }
    return episodes.length ? movieTitle(episodes[0]) : tr('unnamedMovie');
  }
  function seriesEpisodesAll(seriesKey) {
    if (!seriesKey) return [];
    return sortEpisodes(state.movies.filter((m) => seriesKeyOf(m) === seriesKey));
  }
  function buildPosterEntries(list) {
    const allCounts = new Map();
    for (const m of state.movies) {
      const sk = seriesKeyOf(m);
      if (sk) allCounts.set(sk, (allCounts.get(sk) || 0) + 1);
    }
    const entries = [];
    const seriesMap = new Map();
    for (const m of list) {
      const sk = seriesKeyOf(m);
      if (sk && (allCounts.get(sk) || 0) >= 2) {
        let bucket = seriesMap.get(sk);
        if (!bucket) {
          bucket = { kind: 'series', seriesKey: sk, episodes: [] };
          seriesMap.set(sk, bucket);
          entries.push(bucket);
        }
        bucket.episodes.push(m);
      } else {
        entries.push({ kind: 'movie', movie: m });
      }
    }
    for (const e of entries) {
      if (e.kind !== 'series') continue;
      e.episodes = sortEpisodes(e.episodes);
      e.rep = e.episodes.find((ep) => ep.meta && ep.meta.posterFile)
        || e.episodes.find((ep) => isScraped(ep))
        || e.episodes[0];
      e.title = seriesTitleOf(e.episodes);
      const seasons = new Set(e.episodes.map((ep) => Number(ep && ep.parsed && ep.parsed.season) || 0).filter((n) => n > 0));
      e.seasonCount = seasons.size;
      e.readyCount = e.episodes.filter((ep) => {
        const st = subStatusOf(ep);
        return st === 'aligned' || st === 'calibrated' || st === 'matched';
      }).length;
      e.mismatchCount = e.episodes.filter((ep) => subStatusOf(ep) === 'mismatch').length;
    }
    return entries;
  }

  function haystack(m) {
    const parts = [
      m.filename, ...((m.parsed && m.parsed.queries) || []),
      m.parsed && m.parsed.cleanTitle, m.parsed && m.parsed.rawStem,
      m.parsed && m.parsed.seriesTitle, m.parsed && m.parsed.episodeTag,
    ];
    if (m.meta) {
      parts.push(m.meta.title, m.meta.originalTitle, m.meta.year, m.meta.intro, m.meta.countries && m.meta.countries.join(' '));
      parts.push(...(m.meta.aka || []), ...(m.meta.genres || []), ...(m.meta.directors || []), ...(m.meta.actors || []));
    }
    return parts.filter(Boolean).join(' ').toLowerCase();
  }

  function filteredMovies() {
    let list = state.movies.slice();
    const semAny = Boolean(state.aiSemantic);
    const sem = state.aiSemantic && !state.aiSemantic.loading && !state.aiSemantic.error && Array.isArray(state.aiSemantic.ids) ? state.aiSemantic : null;
    let semOrder = null;
    if (sem) {
      semOrder = new Map(sem.ids.map((id, i) => [id, i]));
      list = list.filter((m) => semOrder.has(m.id));
    } else if (!semAny) {
      const q = state.query.trim().toLowerCase();
      if (q) {
        const tokens = q.split(/\s+/).filter(Boolean);
        list = list.filter((m) => {
          const hay = haystack(m);
          return tokens.every((t) => hay.includes(t));
        });
      }
    }
    switch (state.statusFilter) {
      case 'scraped': list = list.filter(isScraped); break;
      case 'unscraped': list = list.filter((m) => !isScraped(m)); break;
      case 'aligned': case 'calibrated': case 'matched': case 'mismatch': case 'none': case 'unchecked':
        list = list.filter((m) => subStatusOf(m) === state.statusFilter); break;
      default: break;
    }
    if (state.sublangFilter) {
      const sf = state.sublangFilter;
      if (sf === 'wrong-embedded') list = list.filter((m) => wrongEmbeddedTracksOf(m).length > 0);
      else if (sf === 'has-embedded') list = list.filter((m) => Array.isArray(m.subtitleStreams) && m.subtitleStreams.length > 0);
      else if (sf === 'opaque-mask') list = list.filter((m) => Boolean(m.sub && m.sub.isOpaqueMask));
      else if (sf === 'ext-zh-CN') list = list.filter((m) => m.sub && m.sub.activePath && langMatchesTarget(m.sub.activeLang, 'zh-CN'));
      else if (sf === 'ext-zh-TW') list = list.filter((m) => m.sub && m.sub.activePath && langMatchesTarget(m.sub.activeLang, 'zh-TW'));
      else if (sf === 'ext-en') list = list.filter((m) => m.sub && m.sub.activePath && langMatchesTarget(m.sub.activeLang, 'en'));
      else if (sf === 'ext-other') {
        list = list.filter((m) => m.sub && m.sub.activePath && m.sub.activeLang && !langMatchesTarget(m.sub.activeLang, 'zh-CN') && !langMatchesTarget(m.sub.activeLang, 'zh-TW') && !langMatchesTarget(m.sub.activeLang, 'en'));
      }
    }
    if (state.genre) list = list.filter((m) => (m.meta && m.meta.genres || []).includes(state.genre));
    if (state.year) list = list.filter((m) => movieYear(m) === state.year);
    if (state.folder) list = list.filter((m) => m.folderId === state.folder);
    const titleOf = (m) => movieTitle(m);
    if (state.sort === 'title') list.sort((a, b) => titleOf(a).localeCompare(titleOf(b), currentUiLang()));
    else if (state.sort === 'year') list.sort((a, b) => (Number(movieYear(b)) || 0) - (Number(movieYear(a)) || 0));
    else if (state.sort === 'rating') list.sort((a, b) => ((b.meta && b.meta.rating) || 0) - ((a.meta && a.meta.rating) || 0));
    else if (state.sort === 'status') {
      const prio = { mismatch: 0, none: 1, unchecked: 2, matched: 3, calibrated: 4, aligned: 5 };
      list.sort((a, b) => (prio[subStatusOf(a)] - prio[subStatusOf(b)]) || titleOf(a).localeCompare(titleOf(b), currentUiLang()));
    }
    if (sem && semOrder) list.sort((a, b) => semOrder.get(a.id) - semOrder.get(b.id));
    return list;
  }

  function placeholderHtml(m) {
    const title = movieTitle(m);
    const year = movieYear(m);
    return `<div class="poster-ph" style="--h:${hashHue(m.id || title)}">
      <div class="ph-ico">🎞</div>
      <div class="ph-title">${esc(title)}</div>
      ${year ? `<div class="ph-year">${esc(year)}</div>` : ''}
    </div>`;
  }

  function cardHtml(m) {
    const title = movieTitle(m);
    const year = movieYear(m);
    const st = subStatusOf(m);
    const sm = statusMeta(st);
    const url = posterUrl(m);
    const rating = m.meta && m.meta.rating ? `★ ${Number(m.meta.rating).toFixed(1)}` : '';
    const statusLabel = isEmbeddedMatched(m) ? tr('subMatchedEmbedded') : sm.label;
    const epTag = m.parsed && m.parsed.isSeries && m.parsed.episodeTag ? m.parsed.episodeTag : '';
    const metaLine = [year || tr('cardYearUnknown'), epTag, m.durationSec ? fmtDurClock(m.durationSec) : ''].filter(Boolean).join(' · ');
    return `<article class="movie-card" data-id="${esc(m.id)}" tabindex="0" role="button" aria-label="${esc(tr('cardAriaDetail', { title }))}">
      <div class="poster">
        ${placeholderHtml(m)}
        ${url ? `<img src="${esc(url)}" decoding="async" alt="">` : ''}
        ${rating ? `<div class="poster-rating">${esc(rating)}</div>` : ''}
        <div class="poster-status st-${st}">${sm.emoji} ${esc(statusLabel)}</div>
        <div class="card-hover"><span>${esc(tr('cardHoverHint'))}</span></div>
      </div>
      <div class="card-body">
        <div class="card-title" title="${esc(title)}">${esc(title)}</div>
        <div class="card-meta">${esc(metaLine)}</div>
      </div>
    </article>`;
  }

  function seriesCardHtml(entry) {
    const rep = entry.rep;
    const title = entry.title;
    const year = movieYear(rep);
    const url = posterUrl(rep);
    const rating = rep.meta && rep.meta.rating ? `★ ${Number(rep.meta.rating).toFixed(1)}` : '';
    const total = entry.episodes.length;
    const ready = entry.readyCount;
    const pillSt = ready === total && total > 0
      ? 'aligned'
      : (entry.mismatchCount > 0 ? 'mismatch' : (ready > 0 ? 'calibrated' : 'none'));
    const pillEmoji = pillSt === 'aligned' ? '🟢' : (pillSt === 'mismatch' ? '🔴' : (pillSt === 'calibrated' ? '🟡' : '⚪'));
    const metaParts = [year || tr('cardYearUnknown')];
    if (entry.seasonCount > 0) metaParts.push(tr('seriesSeasonsCount', { seasons: entry.seasonCount, episodes: total }));
    else metaParts.push(tr('seriesCountBadge', { n: total }));
    return `<article class="movie-card is-series" data-series-key="${esc(entry.seriesKey)}" tabindex="0" role="button" aria-label="${esc(tr('cardAriaDetail', { title }))}">
      <div class="poster">
        ${placeholderHtml(rep)}
        ${url ? `<img src="${esc(url)}" decoding="async" alt="">` : ''}
        <div class="poster-series-badge">📺 ${esc(tr('seriesCountBadge', { n: total }))}</div>
        ${rating ? `<div class="poster-rating">${esc(rating)}</div>` : ''}
        <div class="poster-status st-${pillSt}">${pillEmoji} ${esc(tr('seriesSubProgress', { ready, total }))}</div>
        <div class="card-hover"><span>${esc(tr('cardSeriesHoverHint'))}</span></div>
      </div>
      <div class="card-body">
        <div class="card-title" title="${esc(title)}">${esc(title)}</div>
        <div class="card-meta">${esc(metaParts.join(' · '))}</div>
      </div>
    </article>`;
  }

  function markLoadedImages(root) {
    if (!root) return;
    requestAnimationFrame(() => {
      $$('img', root).forEach((img) => {
        if (img.complete && img.naturalWidth > 0) img.classList.add('loaded');
      });
    });
  }

  function renderGrid() {
    const grid = $('#poster-grid');
    const empty = $('#empty-state');
    if (!grid || !empty) return;
    const list = filteredMovies();
    const entries = buildPosterEntries(list);
    renderActiveFilters();
    renderAiSearchBanner();
    if (!state.movies.length) {
      grid.innerHTML = '';
      const hasFolders = state.config && state.config.folders && state.config.folders.length > 0;
      empty.classList.remove('hidden');
      empty.innerHTML = `
        <div class="empty-ico">🎬</div>
        <div class="empty-title">${esc(tr('emptyLibTitle'))}</div>
        <div class="empty-desc">${esc(tr('emptyLibDesc'))}</div>
        <div class="empty-actions">
          <button class="btn btn-primary" data-empty-action="add-folder">${esc(tr('emptyAddFolder'))}</button>
          ${hasFolders ? `<button class="btn btn-ghost" data-empty-action="scan-all">${esc(tr('emptyScanAll'))}</button>` : ''}
          <button class="btn btn-ghost" data-empty-action="settings">${esc(tr('emptyOpenSettings'))}</button>
        </div>`;
      return;
    }
    if (!entries.length) {
      grid.innerHTML = '';
      empty.classList.remove('hidden');
      const semEmpty = state.aiSemantic && !state.aiSemantic.loading && !state.aiSemantic.error && Array.isArray(state.aiSemantic.ids) && !state.aiSemantic.ids.length;
      const semReason = semEmpty
        ? (state.aiSemantic.reason ? tr('emptyAiReasonJoin', { reason: state.aiSemantic.reason }) : tr('emptyAiNoReasonHint'))
        : '';
      empty.innerHTML = semEmpty
        ? `<div class="empty-ico">✦</div>
        <div class="empty-title">${esc(tr('emptyAiTitle'))}</div>
        <div class="empty-desc">${esc(tr('emptyAiDesc', { q: state.aiSemantic.query, reason: semReason }))}</div>
        <div class="empty-actions">
          <button class="btn btn-primary" data-empty-action="clear-ai-search">${esc(tr('emptyExitAi'))}</button>
          <button class="btn btn-ghost" data-empty-action="clear-filters">${esc(tr('emptyClearFilters'))}</button>
        </div>`
        : `<div class="empty-ico">🔍</div>
        <div class="empty-title">${esc(tr('emptyFilterTitle'))}</div>
        <div class="empty-desc">${esc(tr('emptyFilterDesc'))}</div>
        <div class="empty-actions">
          <button class="btn btn-primary" data-empty-action="clear-filters">${esc(tr('emptyClearFilters'))}</button>
          <button class="btn btn-ghost" data-empty-action="scan-all">${esc(tr('emptyRescan'))}</button>
        </div>`;
      return;
    }
    empty.classList.add('hidden');
    grid.innerHTML = entries.map((e) => (e.kind === 'series' ? seriesCardHtml(e) : cardHtml(e.movie))).join('');
    markLoadedImages(grid);
  }

  // ------------------------------------------------------------------ AI semantic search (natural language → local library)
  function clearAiSemantic(opts = {}) {
    state.aiSemantic = null;
    state._aiSearchToken = (state._aiSearchToken || 0) + 1;
    if (opts.clearInput) {
      state.query = '';
      const input = $('#search-input'); if (input) input.value = '';
      const clearBtn = $('#search-clear'); if (clearBtn) clearBtn.classList.add('hidden');
    }
    renderAiSearchBanner();
    renderGrid();
  }

  function renderAiSearchBanner() {
    const host = $('#ai-search-banner');
    const btn = $('#btn-ai-search');
    const s = state.aiSemantic;
    if (btn) btn.classList.toggle('active', Boolean(s));
    if (!host) return;
    if (!s) { host.classList.add('hidden'); host.innerHTML = ''; return; }
    host.classList.remove('hidden');
    host.classList.toggle('error', Boolean(s.error));
    let text;
    if (s.loading) text = tr('aiSearchLoading', { q: s.query });
    else if (s.error) text = tr('aiSearchError', { err: s.error });
    else text = tr('aiSearchResult', { q: s.query, n: s.ids.length, reason: s.reason ? ` · ${s.reason}` : '' });
    host.innerHTML = `<span class="asb-ico">✦</span><span class="asb-text">${esc(text)}</span><span class="sn-actions"><button class="btn btn-tiny btn-ghost" data-ai-clear="1">${esc(tr('aiSearchExit'))}</button></span>`;
  }

  async function runAiSemanticSearch() {
    const cur = state.aiSemantic;
    if (cur && cur.loading) return;
    const ai = state.ai;
    if (!ai || !ai.enabled) {
      showToast(tr('aiNotEnabledWarn'), 'warn', 5200);
      switchView('ai');
      return;
    }
    const input = $('#search-input');
    const q = (input ? input.value : state.query || '').trim();
    if (!q) {
      showToast(tr('aiSearchPromptEmpty'), 'info', 4200);
      if (input) input.focus();
      return;
    }
    if (!state.movies.length) { showToast(tr('aiSearchLibEmpty'), 'warn', 4200); return; }
    const token = (state._aiSearchToken = (state._aiSearchToken || 0) + 1);
    state.aiSemantic = { query: q, loading: true, ids: [], reason: '', error: '' };
    renderAiSearchBanner(); renderGrid();
    try {
      const res = await invoke('ai:semanticSearch', q);
      if (token !== state._aiSearchToken) return;
      state.aiSemantic = { query: q, loading: false, ids: Array.isArray(res && res.ids) ? res.ids : [], reason: (res && res.reason) || '', error: '' };
      renderAiSearchBanner(); renderGrid();
      const n = state.aiSemantic.ids.length;
      showToast(n ? tr('aiSearchFoundToast', { n, reason: res.reason ? tr('emptyAiReasonJoin', { reason: res.reason }) : '' }) : tr('aiSearchNoneToast'), n ? 'success' : 'info', 4800);
    } catch (err) {
      if (token !== state._aiSearchToken) return;
      state.aiSemantic = { query: q, loading: false, ids: [], reason: '', error: (err && err.message) || tr('aiSearchFailMsg') };
      renderAiSearchBanner(); renderGrid();
      showToast(state.aiSemantic.error, 'error', 5600);
    }
  }

  // ------------------------------------------------------------------ queue dock
  function qdItemHtml(type, job) {
    if (type === 'pipeline') return qdPipelineHtml(job);
    const alignTitle = job.phaseLabel
      ? tr('qdAlignPhase', { phase: job.phaseLabel })
      : (job.mode === 'subtitle-only' ? tr('qdAlignFast') : tr('qdAlignStd'));
    const titles = { scan: tr('qdScan'), scrape: tr('qdScrape'), align: alignTitle };
    const statusText = { running: tr('qdRunning'), paused: tr('qdPaused'), done: tr('qdDone'), error: tr('qdError') };
    const total = Number(job.total) || 0;
    const processed = Number(job.processed) || 0;
    let pct = total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : (job.status === 'done' ? 100 : 0);
    let stats = '';
    if (type === 'scan') {
      const extra = `${job.removed ? tr('qdPartRemoved', { n: job.removed }) : ''}${job.failed ? tr('qdPartFailed', { n: job.failed }) : ''}`;
      stats = tr('qdScanStatsLine', { processed, total, added: job.added || 0, updated: job.updated || 0, skipped: job.skipped || 0, extra });
    } else if (type === 'scrape') {
      const extra = job.skipped ? tr('qdPartSkipped', { n: job.skipped }) : '';
      stats = tr('qdScrapeStatsLine', { processed, total, ok: job.succeeded || 0, fail: job.failed || 0, extra });
    } else if (job.phase === 'download' && job.status !== 'done') {
      const dlTotal = Number(job.downloadTotal) || total || 1;
      const dlDone = Number(job.downloaded) || 0;
      const dlIdx = Number(job.downloadIndex) || 0;
      pct = Math.min(99, Math.round((Math.max(dlDone, dlIdx) / Math.max(1, total)) * 100));
      const extra = job.failed ? tr('qdPartFailed', { n: job.failed }) : '';
      stats = tr('qdAlignDownloadLine', { done: dlDone, total: dlTotal, extra });
    } else {
      const matchedPart = (job.matched || job.mode === 'subtitle-only') ? tr('qdPartMatched', { n: job.matched || 0 }) : '';
      const extra = job.failed ? tr('qdPartFailed', { n: job.failed }) : '';
      stats = tr('qdAlignStatsLine', { processed, total, aligned: job.aligned || 0, calibrated: job.calibrated || 0, matched: matchedPart, mismatch: job.mismatch || 0, none: job.none || 0, extra });
    }
    const currentText = job.status === 'error'
      ? (job.error || tr('qdFailed'))
      : job.status === 'done'
        ? (job.message || tr('qdAllDone'))
        : (job.status === 'paused' ? tr('qdPausedLine', { cur: job.current ? ` · ${job.current}` : '' }) : (job.current || tr('qdPreparing')));
    let ctl = '';
    if (job.status === 'running') ctl = `<button class="btn btn-tiny btn-ghost" data-q-action="pause" data-job="${type}">${esc(tr('qdPause'))}</button>`;
    else if (job.status === 'paused') ctl = `<button class="btn btn-tiny btn-accent" data-q-action="resume" data-job="${type}">${esc(tr('qdResume'))}</button>`;
    else ctl = `<button class="btn btn-tiny btn-ghost" data-q-action="dismiss" data-job="${type}">${esc(tr('qdDismiss'))}</button>`;
    return `<div class="qd-item">
      <div class="qd-top">
        <span class="qd-title">${esc(titles[type])}</span>
        <span class="qd-status ${esc(job.status)}">${esc(statusText[job.status] || job.status)}</span>
        <span class="qd-ctl">${ctl}</span>
      </div>
      <div class="qd-sub"><span class="qd-cur" title="${esc(currentText)}">${esc(currentText)}</span><span class="qd-stats">${esc(stats)}</span></div>
      <div class="qd-bar ${esc(job.status)}"><i style="width:${pct}%"></i></div>
    </div>`;
  }

  function qdPipelineHtml(job) {
    const statusText = { running: tr('qdRunning'), paused: tr('qdPaused'), done: tr('qdDone'), error: tr('qdError') };
    const stageKey = job.stage === 'done' || !job.stage ? '' : job.stage;
    const sub = stageKey ? (state.jobs[stageKey] || {}) : {};
    const total = Number(sub.total) || 0;
    const processed = Number(sub.processed) || 0;
    const stageIdx = Number(job.stageIndex) || 1;
    let pct = job.status === 'done' || job.status === 'error' ? 100 : Math.round((((job.status === 'running' ? stageIdx - 1 : stageIdx) + (total > 0 ? processed / total : 0)) / 3) * 100);
    pct = Math.max(0, Math.min(100, pct));
    const stageNames = { pending: tr('qdPending'), running: tr('qdRunning'), done: tr('qdDone'), error: tr('qdError'), paused: tr('qdPaused') };
    const stages = (job.stages || []).map((st) => {
      let cls = st.status || 'pending';
      if (cls === 'pending' && job.status === 'paused' && st.key === job.stage) cls = 'paused';
      const label = stageNames[cls] || cls;
      return `<span class="qd-stage ${esc(cls)}">${esc(st.label)} · ${esc(label)}</span>`;
    }).join('');
    let stats = tr('qdPipeStageCount', { idx: stageIdx });
    if (sub && total > 0) stats += ` · ${processed} / ${total}`;
    if (job.status === 'done' && job.scanned) stats += tr('qdPipeScanned', { n: job.scanned });
    const currentText = job.status === 'error' ? (job.error || tr('qdPipeFailed')) : job.status === 'done' ? (job.message || tr('qdAllDone')) : job.status === 'paused' ? tr('qdPipePausedLine', { stage: job.stageLabel || '', cur: sub.current ? ` · ${sub.current}` : '' }) : (sub.current ? `${job.message || ''} · ${sub.current}` : (job.message || job.stageLabel || tr('qdPreparing')));
    let ctl = '';
    if (job.status === 'running') ctl = `<button class="btn btn-tiny btn-ghost" data-q-action="pause" data-job="pipeline">${esc(tr('qdPause'))}</button>`;
    else if (job.status === 'paused') ctl = `<button class="btn btn-tiny btn-accent" data-q-action="resume" data-job="pipeline">${esc(tr('qdResume'))}</button>`;
    else ctl = `<button class="btn btn-tiny btn-ghost" data-q-action="dismiss" data-job="pipeline">${esc(tr('qdDismiss'))}</button>`;
    return `<div class="qd-item">
      <div class="qd-top">
        <span class="qd-title">${esc(tr('qdPipeline'))}</span>
        <span class="qd-status ${esc(job.status)}">${esc(statusText[job.status] || job.status)}</span>
        <span class="qd-ctl">${ctl}</span>
      </div>
      <div class="qd-stages">${stages}</div>
      <div class="qd-sub"><span class="qd-cur" title="${esc(currentText)}">${esc(currentText)}</span><span class="qd-stats">${esc(stats)}</span></div>
      <div class="qd-bar ${esc(job.status)}"><i style="width:${pct}%"></i></div>
    </div>`;
  }

  function renderQueueDock() {
    const dock = $('#queue-dock');
    if (!dock) return;
    const entries = [];
    const pipe = state.jobs.pipeline;
    if (pipe && ['running', 'paused', 'done', 'error'].includes(pipe.status)) {
      entries.push(['pipeline', pipe]);
    } else {
      for (const type of ['scan', 'scrape', 'align']) {
        const job = state.jobs[type];
        if (job && ['running', 'paused', 'done', 'error'].includes(job.status)) entries.push([type, job]);
      }
    }
    if (!entries.length) {
      dock.classList.add('hidden');
      dock.innerHTML = '';
      return;
    }
    dock.classList.remove('hidden');
    const anyRunning = entries.some(([, j]) => j.status === 'running');
    dock.innerHTML = `<div class="qd-head"><span class="qd-live">${esc(tr('qdLive'))}</span><span>${esc(anyRunning ? tr('qdLiveRunning') : tr('qdLiveIdle'))}</span></div>
      <div class="qd-body">${entries.map(([t, j]) => qdItemHtml(t, j)).join('')}</div>`;
  }

  async function jobAction(type, action) {
    const channels = {
      scan: { pause: 'scan:pause', resume: 'scan:resume' },
      scrape: { pause: 'scrape:pause', resume: 'scrape:resume' },
      align: { pause: 'align:pauseAll', resume: 'align:resumeAll' },
      pipeline: { pause: 'pipeline:pause', resume: 'pipeline:resume' },
    };
    if (action === 'dismiss') {
      clearTimeout(state._doneTimers[type]);
      state.jobs[type] = { status: 'idle' };
      if (type === 'pipeline') { state.jobs[type] = { status: 'idle' }; }
      renderQueueDock(); renderActionButtons();
      return;
    }
    const channel = channels[type] && channels[type][action];
    if (!channel) return;
    try {
      const job = await invoke(channel);
      applyJob(type, job);
    } catch (err) {
      showToast(err.message || tr('jobCtlFail'), 'error');
    }
  }

  // ------------------------------------------------------------------ views / rendering
  function switchView(view) {
    state.view = view;
    $$('.nav-item').forEach((el) => el.classList.toggle('active', el.dataset.view === view));
    const lib = $('#view-library'); const set = $('#view-settings'); const ai = $('#view-ai');
    if (lib) lib.classList.toggle('hidden', view !== 'library');
    if (set) set.classList.toggle('hidden', view !== 'settings');
    if (ai) ai.classList.toggle('hidden', view !== 'ai');
    if (view === 'settings') renderSettings();
    if (view === 'ai') { renderAiPanel(); refreshAiState(true); }
    const main = $('#main-scroll');
    if (main) main.scrollTop = 0;
  }

  function renderAll() {
    applyStaticI18n();
    renderSidebar();
    renderScanNotice();
    renderTabs();
    renderFilterOptions();
    renderActiveFilters();
    renderAiSearchBanner();
    renderGrid();
    renderSettings();
    renderQueueDock();
    if (state.view === 'ai') renderAiPanel();
    if (state.detailMovie || state.seriesKey || state.clearConfirm || state.whatsNew || state.rematch || state.preview) {
      renderModals({ keepScroll: true });
    }
  }

  // ------------------------------------------------------------------ actions
  async function startScan(folderId = null, opts = {}) {
    const payload = { ...(folderId ? { folderId } : {}), ...opts };
    const job = await invoke('scan:start', payload);
    applyJob('scan', job);
    if (job.movieDirNotice) setScanNotice(job);
    if (job.status === 'done') showToast(job.message || tr('toastScanNoneOver50'), 'warn', 4600);
    else if (job.total === 0) showToast(job.movieDirNotice || tr('toastScanNoPlayable'), 'warn', 5200);
    else if (job.movieDirNotice) showToast(job.movieDirNotice, 'info', 5600);
    else showToast(tr('toastScanStarted', { total: job.total }), 'info', 4200);
  }

  async function startScrape() {
    const job = await invoke('scrape:start', { autoAlign: true });
    applyJob('scrape', job);
    if (job.status === 'done' && (!job.total || job.total === 0)) showToast(job.message || tr('toastScrapeAllReady'), 'info');
    else if (job.total > 0) showToast(tr('toastScrapeStarted', { total: job.total }), 'info', 4800);
  }

  async function startAlignAll(ids = null) {
    const mode = currentAlignMode();
    const job = await invoke('align:startAll', ids ? { ids, mode } : { mode });
    applyJob('align', job);
    if (!job.total || job.total === 0) showToast(tr('toastAlignLibEmpty'), 'warn');
    else if (mode === 'subtitle-only') showToast(tr('toastAlignFastStarted', { total: job.total }), 'info', 4600);
    else showToast(tr('toastAlignStdStarted', { total: job.total }), 'info', 4600);
  }

  async function startPipeline(opts = {}) {
    const mode = opts.alignMode || currentAlignMode();
    const job = await invoke('pipeline:start', { alignMode: mode, ...opts });
    applyJob('pipeline', job);
    if (job.status === 'done') showToast(job.message || tr('toastPipeDone'), 'success', 4800);
    else if (job.status === 'paused') showToast(tr('toastPipeAlreadyPaused'), 'info', 4600);
    else if (mode === 'subtitle-only') showToast(tr('toastPipeFastStarted'), 'info', 4800);
    else showToast(tr('toastPipeStdStarted'), 'info', 4800);
    return job;
  }

  async function onPipelineButton(btn) {
    const st = state.jobs.pipeline.status;
    if (st === 'running') { showToast(tr('toastPipeRunning'), 'info'); return; }
    await withBtnBusy(btn, async () => {
      if (st === 'paused') {
        applyJob('pipeline', await invoke('pipeline:resume'));
        showToast(tr('toastPipeResumed', { stage: state.jobs.pipeline.stageLabel || '' }), 'info');
      } else {
        await startPipeline({});
      }
    });
  }

  function pipelineBusy() {
    if (state.jobs.pipeline && state.jobs.pipeline.status === 'running') {
      showToast(tr('toastPipeRunningShort'), 'info');
      return true;
    }
    return false;
  }

  async function onScanButton(btn) {
    if (pipelineBusy()) return;
    const st = state.jobs.scan.status;
    if (st === 'running') { showToast(tr('toastScanRunning'), 'info'); return; }
    await withBtnBusy(btn, async () => {
      if (st === 'paused') { applyJob('scan', await invoke('scan:resume')); showToast(tr('toastScanResumed'), 'info'); }
      else await startScan(null);
    });
  }
  async function onScrapeButton(btn) {
    if (pipelineBusy()) return;
    const st = state.jobs.scrape.status;
    if (st === 'running') { showToast(tr('toastScrapeRunning'), 'info'); return; }
    await withBtnBusy(btn, async () => {
      if (st === 'paused') { applyJob('scrape', await invoke('scrape:resume')); showToast(tr('toastScrapeResumed'), 'info'); }
      else await startScrape();
    });
  }
  async function onAlignButton(btn) {
    if (pipelineBusy()) return;
    const st = state.jobs.align.status;
    if (st === 'running') { showToast(tr('toastAlignRunning'), 'info'); return; }
    await withBtnBusy(btn, async () => {
      if (st === 'paused') { applyJob('align', await invoke('align:resumeAll')); showToast(tr('toastAlignResumed'), 'info'); }
      else await startAlignAll();
    });
  }

  async function addFolderFlow(btn) {
    await withBtnBusy(btn, async () => {
      const picked = await invoke('dialog:pickFolder');
      if (!picked) return;
      const cfg = await invoke('folder:add', picked);
      state.config = cfg;
      renderSidebar(); renderFilterOptions(); renderSettings(); renderGrid();
      const folder = cfg.folders.find((f) => f.path === picked) || cfg.folders[cfg.folders.length - 1];
      showToast(tr('toastFolderAdded', { name: folder ? folder.name : picked }), 'success');
      try {
        await startScan(folder ? folder.id : null);
      } catch (err) {
        showToast(err.message || tr('toastAutoScanFail'), 'warn', 4800);
      }
    });
  }

  async function removeFolderFlow(btn, folderId) {
    const folder = state.config && state.config.folders.find((f) => f.id === folderId);
    if (!folder) return;
    const count = state.movies.filter((m) => m.folderId === folderId).length;
    const ok = window.confirm(tr('confirmFolderRemove', { name: folder.name, count }));
    if (!ok) return;
    await withBtnBusy(btn, async () => {
      const res = await invoke('folder:remove', folderId);
      state.config = res.config;
      renderSettings(); renderSidebar(); renderFilterOptions();
      await refreshLibrary();
      showToast(tr('toastFolderRemoved', { name: folder.name }), 'success');
    });
  }

  async function saveKeyFlow(btn, which, inputSel) {
    const input = $(inputSel);
    const val = input ? input.value.trim() : '';
    const label = which === 'tmdb' ? 'TMDB API Key' : 'ASSRT Token';
    if (!val) { showToast(tr('toastKeyInputRequired', { label }), 'warn'); return; }
    await withBtnBusy(btn, async () => {
      const payload = which === 'tmdb' ? { tmdbKey: val } : { assrtToken: val };
      const cfg = await invoke('config:update', payload);
      state.config = cfg;
      renderSettings();
      showToast(tr('toastKeySavedLocal', { label }), 'success');
    });
  }
  async function clearKeyFlow(btn, which) {
    const label = which === 'tmdb' ? 'TMDB API Key' : 'ASSRT Token';
    await withBtnBusy(btn, async () => {
      const payload = which === 'tmdb' ? { clearTmdbKey: true } : { clearAssrtToken: true };
      const cfg = await invoke('config:update', payload);
      state.config = cfg;
      renderSettings();
      showToast(tr('toastKeyCleared', { label }), 'info');
    });
  }

  // ------------------------------------------------------------------ settings view
  function updaterStatusBadgeHtml(u) {
    if (!u) return `<span class="key-badge unset">${esc(tr('updaterStatusReady'))}</span>`;
    if (u.status === 'checking') return `<span class="key-badge unset">${esc(tr('updaterStatusChecking'))}</span>`;
    if (u.status === 'downloading') return `<span class="key-badge set">${esc(tr('updaterStatusDownloading', { pct: Math.max(0, Math.min(100, Number(u.percent) || 0)) }))}</span>`;
    if (u.status === 'downloaded') return `<span class="key-badge set">${esc(tr('updaterStatusDownloaded', { ver: u.latestVersion }))}</span>`;
    if (u.status === 'installing') return `<span class="key-badge set">${esc(tr('updaterStatusInstalling'))}</span>`;
    if (u.status === 'available' && u.updateAvailable) return `<span class="key-badge set">${esc(tr('updaterStatusAvailable', { ver: u.latestVersion }))}</span>`;
    if (u.status === 'up-to-date') return `<span class="key-badge set">${esc(tr('updaterStatusUpToDate'))}</span>`;
    if (u.status === 'error') return `<span class="key-badge unset" style="color:#ffc2c7;border-color:rgba(255,107,118,.4)">${esc(tr('updaterStatusError'))}</span>`;
    return `<span class="key-badge unset">${esc(tr('updaterStatusUnchecked'))}</span>`;
  }

  function updaterProgressLine(u) {
    if (!u) return '';
    if (u.status === 'downloaded') {
      const shaText = u.checksumVerified ? tr('updaterChecksumOk') : '';
      return tr('updaterDownloadedLine', { size: fmtBytes(u.receivedBytes || u.totalBytes || u.assetSize || 0), sha: shaText });
    }
    if (u.status === 'downloading') {
      const pct = Math.max(0, Math.min(100, Number(u.percent) || 0));
      const sizeStr = u.totalBytes > 0
        ? `${fmtBytes(u.receivedBytes || 0)} / ${fmtBytes(u.totalBytes)}`
        : fmtBytes(u.receivedBytes || 0);
      const speedStr = u.speedBps > 0 ? ` · ${fmtBytes(u.speedBps)}/s` : '';
      return tr('updaterDownloadingLine', { name: u.assetName || tr('updaterDefaultPkgName'), pct, size: sizeStr, speed: speedStr });
    }
    if (u.status === 'installing') return tr('updaterInstallingLine');
    return '';
  }

  function updaterCardHtml(cfg) {
    const u = state.updater || {
      status: 'idle',
      currentVersion: (cfg && cfg.version) || (state.info && state.info.version) || '1.3.0',
      updateAvailable: false,
    };
    const curVer = u.currentVersion || (cfg && cfg.version) || '—';
    const lastChecked = u.lastCheckedAt ? fmtDateTime(u.lastCheckedAt) : tr('updaterNotChecked');
    const isBusy = u.status === 'checking' || u.status === 'downloading' || u.status === 'installing';
    const hasUpdate = Boolean(u.updateAvailable && u.latestVersion);
    const pct = Math.max(0, Math.min(100, Number(u.percent) || 0));
    const notesText = String(u.releaseNotes || '').trim();
    const notesPreview = notesText.length > 1600 ? `${notesText.slice(0, 1600)}\n…` : notesText;

    const releaseBoxHtml = hasUpdate ? `
      <div class="update-release-box ${u.status === 'downloaded' ? 'ready' : ''}" id="updater-release-box">
        <div class="update-release-head">
          <span class="update-release-ver">${esc(tr('updaterNewVer', { ver: u.latestVersion }))}</span>
          ${u.publishedAt ? `<span class="update-release-meta">${esc(tr('updaterPublishedAt', { time: fmtDateTime(u.publishedAt) }))}</span>` : ''}
          ${u.assetName ? `<span class="update-release-meta">· <span class="mono">${esc(u.assetName)}</span>${u.assetSize ? ` (${fmtBytes(u.assetSize)})` : ''}</span>` : ''}
        </div>
        ${notesPreview ? `<pre class="update-notes" id="updater-release-notes">${esc(notesPreview)}</pre>` : `<div class="update-release-meta">${esc(tr('updaterNoNotes'))}</div>`}
        ${(u.status === 'downloading' || u.status === 'downloaded' || u.status === 'installing') ? `
          <div class="update-progress-wrap" id="updater-progress-wrap">
            <div class="ai-progress ${u.status === 'downloaded' ? 'done' : ''}" id="updater-progress-bar"><i style="width:${pct}%"></i></div>
            <div class="update-progress-text" id="updater-progress-text">${esc(updaterProgressLine(u))}</div>
          </div>` : ''}
      </div>` : '';

    const msgHtml = u.status === 'error' && u.error
      ? `<div class="update-msg error" id="updater-error-msg">⚠ ${esc(u.error)}</div>`
      : (u.status === 'up-to-date'
        ? `<div class="update-msg ok">✓ ${esc(tr('updaterUpToDateMsg', { ver: curVer }))}</div>`
        : '');

    const blockedHtml = hasUpdate && u.installBlockedReason
      ? `<div class="update-msg warn" id="updater-blocked-msg">ℹ ${esc(u.installBlockedReason)}</div>`
      : '';

    const actionButtons = [
      `<button class="btn btn-ghost btn-small" id="btn-updater-check" data-settings-action="updater-check" ${isBusy ? 'disabled' : ''}>${esc(u.status === 'checking' ? tr('updaterChecking') : tr('updaterCheckBtn'))}</button>`,
    ];
    if (hasUpdate && u.status !== 'downloading' && u.status !== 'downloaded' && u.status !== 'installing') {
      actionButtons.push(`<button class="btn btn-primary btn-small" id="btn-updater-download" data-settings-action="updater-download">${esc(tr('updaterDownloadBtn', { ver: u.latestVersion }))}</button>`);
    }
    if (u.status === 'downloading') {
      actionButtons.push(`<button class="btn btn-danger btn-small" id="btn-updater-cancel" data-settings-action="updater-cancel">${esc(tr('updaterCancelBtn'))}</button>`);
    }
    if (u.status === 'downloaded') {
      actionButtons.push(`<button class="btn btn-primary btn-small" id="btn-updater-install" data-settings-action="updater-install">${esc(tr('updaterInstallBtn'))}</button>`);
    }
    if (u.releaseUrl) {
      actionButtons.push(`<button class="btn btn-ghost btn-small" data-settings-action="updater-open-release">${esc(tr('updaterReleasePage'))}</button>`);
    }

    return `
      <section class="card" id="settings-update-card">
        <div class="card-head">
          <h2><span class="h-ico">⬆</span>${esc(tr('updaterTitle'))}</h2>
          <span id="updater-status-badge">${updaterStatusBadgeHtml(u)}</span>
        </div>
        <p class="hint">${tr('updaterHint')}</p>
        <div class="info-grid">
          <div class="k">${esc(tr('updaterCurrentVer'))}</div><div class="v"><b>v${esc(curVer)}</b>${u.platform ? ` · ${esc(u.platform)}/${esc(u.arch || '')}` : ''}${u.isPortable ? ` · ${esc(tr('updaterPortable'))}` : ''}</div>
          <div class="k">${esc(tr('updaterLastChecked'))}</div><div class="v" id="updater-last-checked">${esc(lastChecked)}</div>
        </div>
        ${releaseBoxHtml}
        ${msgHtml}
        ${blockedHtml}
        <div class="card-actions">${actionButtons.join('')}</div>
        <div class="update-prefs">
          <label class="update-toggle">
            <input type="checkbox" id="updater-auto-check" data-settings-action="updater-auto-check" ${cfg.autoCheckUpdates !== false ? 'checked' : ''}>
            <span>${esc(tr('updaterAutoCheck'))}</span>
          </label>
          <div class="key-row">
            <input class="input" id="updater-mirror-input" type="text" autocomplete="off" spellcheck="false" value="${esc(cfg.updateMirror || '')}" placeholder="${esc(tr('updaterMirrorPh'))}">
            <button class="btn btn-accent btn-small" data-settings-action="save-update-mirror">${esc(tr('updaterMirrorSave'))}</button>
            <button class="btn btn-ghost btn-small" data-settings-action="clear-update-mirror" ${cfg.updateMirror ? '' : 'disabled'}>${esc(tr('updaterMirrorClear'))}</button>
          </div>
        </div>
      </section>`;
  }

  function updateUpdaterProgressDom(u) {
    if (!u) return;
    const bar = $('#updater-progress-bar');
    const txt = $('#updater-progress-text');
    const badgeWrap = $('#updater-status-badge');
    if (badgeWrap) badgeWrap.innerHTML = updaterStatusBadgeHtml(u);
    if (!bar || !txt) return;
    const pct = Math.max(0, Math.min(100, Number(u.percent) || 0));
    const fill = bar.querySelector('i');
    if (fill) fill.style.width = `${pct}%`;
    bar.classList.toggle('done', u.status === 'downloaded');
    txt.textContent = updaterProgressLine(u);
  }

  function rerenderUpdaterCard() {
    const existing = $('#settings-update-card');
    if (!existing || !state.config) return;
    const tmp = document.createElement('div');
    tmp.innerHTML = updaterCardHtml(state.config).trim();
    const next = tmp.firstElementChild;
    if (next) existing.replaceWith(next);
  }

  function applyUpdaterState(next, { notify = true } = {}) {
    const prev = state.updater;
    state.updater = next || null;
    renderUpdaterBadge();
    if (state.view === 'settings') {
      const sameDownloading = prev && next && prev.status === 'downloading' && next.status === 'downloading' && $('#updater-progress-bar');
      if (sameDownloading) updateUpdaterProgressDom(next);
      else rerenderUpdaterCard();
    }
    if (!notify || !next) return;
    if (next.updateAvailable && next.latestVersion && next.status === 'available' && state.updaterNotifiedVersion !== next.latestVersion) {
      state.updaterNotifiedVersion = next.latestVersion;
      showToast(tr('updaterAvailToast', { ver: next.latestVersion }), 'info', 6000);
    } else if (next.status === 'downloaded' && next.latestVersion && state.updaterReadyNotifiedVersion !== next.latestVersion) {
      state.updaterReadyNotifiedVersion = next.latestVersion;
      showToast(tr('updaterReadyToast', { ver: next.latestVersion }), 'success', 6000);
    }
  }

  function jumpToUpdaterCard() {
    switchView('settings');
    setTimeout(() => {
      const card = $('#settings-update-card');
      if (card) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 30);
  }

  function langCardHtml(cfg) {
    const uiLang = cfg.uiLang || 'auto';
    const metaLang = cfg.metaLang || 'zh-CN';
    const subLang = cfg.subtitleLang || 'zh-CN';
    return `
      <section class="card" id="settings-lang-card">
        <div class="card-head">
          <h2><span class="h-ico">🗣️</span>${esc(tr('langCardTitle'))}</h2>
          <span class="key-badge set">${esc(currentUiLang())} · ${esc(subLang)}</span>
        </div>
        <div class="lang-grid">
          <div class="lang-field">
            <label for="settings-ui-lang">${esc(tr('langUiLabel'))}</label>
            <select id="settings-ui-lang" class="select" data-settings-action="ui-lang">
              <option value="auto" ${uiLang === 'auto' ? 'selected' : ''}>${esc(tr('langUiAuto'))}</option>
              <option value="zh-CN" ${uiLang === 'zh-CN' ? 'selected' : ''}>简体中文 (zh-CN)</option>
              <option value="zh-TW" ${uiLang === 'zh-TW' ? 'selected' : ''}>繁體中文 (zh-TW)</option>
              <option value="en" ${uiLang === 'en' ? 'selected' : ''}>English (en)</option>
            </select>
          </div>
          <div class="lang-field">
            <label for="settings-meta-lang">${esc(tr('langMetaLabel'))}</label>
            <select id="settings-meta-lang" class="select" data-settings-action="meta-lang">
              <option value="zh-CN" ${metaLang === 'zh-CN' ? 'selected' : ''}>简体中文 (zh-CN)</option>
              <option value="zh-TW" ${metaLang === 'zh-TW' ? 'selected' : ''}>繁體中文 (zh-TW)</option>
              <option value="en" ${metaLang === 'en' ? 'selected' : ''}>English (en)</option>
              <option value="ja" ${metaLang === 'ja' ? 'selected' : ''}>日本語 (ja)</option>
              <option value="auto" ${metaLang === 'auto' ? 'selected' : ''}>${esc(tr('langMetaAuto'))}</option>
            </select>
          </div>
          <div class="lang-field">
            <label for="settings-sub-lang">${esc(tr('langSubLabel'))}</label>
            <select id="settings-sub-lang" class="select" data-settings-action="subtitle-lang">
              <option value="zh-CN" ${subLang === 'zh-CN' ? 'selected' : ''}>简体中文 (zh-CN)</option>
              <option value="zh-TW" ${subLang === 'zh-TW' ? 'selected' : ''}>繁體中文 (zh-TW)</option>
              <option value="en" ${subLang === 'en' ? 'selected' : ''}>English (en)</option>
              <option value="ja" ${subLang === 'ja' ? 'selected' : ''}>日本語 (ja)</option>
              <option value="ko" ${subLang === 'ko' ? 'selected' : ''}>한국어 (ko)</option>
              <option value="any" ${subLang === 'any' ? 'selected' : ''}>${esc(tr('langSubAny'))}</option>
            </select>
          </div>
        </div>
        <div class="update-prefs" style="margin-top:10px">
          <label class="update-toggle">
            <input type="checkbox" id="settings-opaque-mask-default" data-settings-action="opaque-mask-default" ${cfg.opaqueMaskMode ? 'checked' : ''}>
            <span>${esc(tr('opaqueMaskDefaultLabel'))}</span>
          </label>
          <label class="update-toggle">
            <input type="checkbox" id="settings-auto-ai-translate" data-settings-action="auto-ai-translate" ${cfg.autoAiTranslateFallback ? 'checked' : ''}>
            <span>${esc(tr('autoAiTranslateLabel'))}</span>
          </label>
        </div>
      </section>`;
  }

  function providerKeyStatus(cfg, id) {
    if (id === 'tmdb') return cfg.tmdbKeySet;
    if (id === 'assrt') return cfg.assrtTokenSet;
    if (id === 'omdb') return cfg.omdbKeySet;
    if (id === 'opensubtitles') return cfg.openSubtitlesKeySet;
    if (id === 'subdl') return cfg.subdlKeySet;
    if (id === 'subsource') return cfg.subsourceKeySet;
    return true;
  }

  function providerKeyRowHtml(cfg, id) {
    if (id === 'omdb') {
      return `<div class="key-row" style="margin-top:6px">
        <input class="input" id="omdb-key-input" type="password" autocomplete="off" spellcheck="false" placeholder="${esc(cfg.omdbKeySet ? tr('omdbKeySavedPh') : tr('omdbKeyUnsetPh'))}">
        <button class="btn btn-accent btn-tiny" data-settings-action="save-provider-key" data-provider="omdb">${esc(tr('providerSaveKey'))}</button>
        <button class="btn btn-ghost btn-tiny" data-settings-action="clear-provider-key" data-provider="omdb" ${cfg.omdbKeySet ? '' : 'disabled'}>${esc(tr('providerClearKey'))}</button>
      </div>`;
    }
    if (id === 'opensubtitles') {
      return `<div class="key-row" style="margin-top:6px">
        <input class="input" id="opensubtitles-key-input" type="password" autocomplete="off" spellcheck="false" placeholder="${esc(cfg.openSubtitlesKeySet ? tr('osKeySavedPh') : tr('osKeyUnsetPh'))}">
        <button class="btn btn-accent btn-tiny" data-settings-action="save-provider-key" data-provider="opensubtitles">${esc(tr('providerSaveKey'))}</button>
        <button class="btn btn-ghost btn-tiny" data-settings-action="clear-provider-key" data-provider="opensubtitles" ${cfg.openSubtitlesKeySet ? '' : 'disabled'}>${esc(tr('providerClearKey'))}</button>
      </div>
      <div class="key-row" style="margin-top:5px">
        <input class="input" id="opensubtitles-user-input" type="text" autocomplete="off" spellcheck="false" placeholder="${esc(cfg.openSubtitlesUserSet ? tr('osUserSavedPh') : tr('osUserPh'))}">
        <input class="input" id="opensubtitles-pass-input" type="password" autocomplete="new-password" spellcheck="false" placeholder="${esc(cfg.openSubtitlesPassSet ? tr('osPassSavedPh') : tr('osPassUnsetPh'))}">
        <button class="btn btn-ghost btn-tiny" data-settings-action="save-opensubtitles-auth">${esc(tr('osSaveAuth'))}</button>
      </div>`;
    }
    if (id === 'subdl') {
      return `<div class="key-row" style="margin-top:6px">
        <input class="input" id="subdl-key-input" type="password" autocomplete="off" spellcheck="false" placeholder="${esc(cfg.subdlKeySet ? tr('subdlKeySavedPh') : tr('subdlKeyUnsetPh'))}">
        <button class="btn btn-accent btn-tiny" data-settings-action="save-provider-key" data-provider="subdl">${esc(tr('providerSaveKey'))}</button>
        <button class="btn btn-ghost btn-tiny" data-settings-action="clear-provider-key" data-provider="subdl" ${cfg.subdlKeySet ? '' : 'disabled'}>${esc(tr('providerClearKey'))}</button>
      </div>`;
    }
    if (id === 'subsource') {
      return `<div class="key-row" style="margin-top:6px">
        <input class="input" id="subsource-key-input" type="password" autocomplete="off" spellcheck="false" placeholder="${esc(cfg.subsourceKeySet ? tr('subsourceKeySavedPh') : tr('subsourceKeyUnsetPh'))}">
        <button class="btn btn-accent btn-tiny" data-settings-action="save-provider-key" data-provider="subsource">${esc(tr('providerSaveKey'))}</button>
        <button class="btn btn-ghost btn-tiny" data-settings-action="clear-provider-key" data-provider="subsource" ${cfg.subsourceKeySet ? '' : 'disabled'}>${esc(tr('providerClearKey'))}</button>
      </div>`;
    }
    return '';
  }

  function providersCardHtml(cfg) {
    const prov = cfg.providers || {};
    const cat = cfg.providerCatalog || { metadata: [], subtitle: [], attributions: [] };
    const preset = cfg.regionPreset || prov.regionPreset || 'cn';
    const metaCatalogMap = new Map((cat.metadata || []).map((p) => [p.id, p]));
    const subCatalogMap = new Map((cat.subtitle || []).map((p) => [p.id, p]));
    const metaOrder = Array.isArray(prov.metadataOrder) ? prov.metadataOrder : ['douban', 'imdb', 'tvmaze', 'omdb', 'tmdb'];
    const subOrder = Array.isArray(prov.subtitleOrder) ? prov.subtitleOrder : ['thunder', 'assrt', 'subdl', 'opensubtitles', 'subsource'];
    const metaEnabled = prov.metadataEnabled || {};
    const subEnabled = prov.subtitleEnabled || {};
    const circuit = cfg.providerCircuit || {};

    const renderList = (kind, order, enabledMap, catMap) => order.map((id, idx) => {
      const info = catMap.get(id) || { id, name: providerLabel(id), requiresKey: false };
      const enabled = enabledMap[id] !== false;
      const keySet = providerKeyStatus(cfg, id);
      const keyBadge = info.requiresKey
        ? (keySet ? `<span class="key-badge set">${esc(tr('providerKeySaved'))}</span>` : `<span class="key-badge unset">${esc(tr('providerKeyUnset'))}</span>`)
        : `<span class="key-badge set">${esc(tr('providerNoKey'))}</span>`;
      const cb = circuit[`${kind === 'metadata' ? 'meta' : 'sub'}:${id}`] || circuit[id];
      const circuitWarn = cb && cb.open ? `<span class="track-badge warn">${esc(tr('circuitOpenBadge'))}</span>` : '';
      const testState = state.providerTest[`${kind}:${id}`];
      const testHtml = testState
        ? `<div class="provider-test-msg ${testState.ok ? 'ok' : (testState.testing ? '' : 'err')}">${esc(testState.text)}</div>`
        : '';
      const keyRow = providerKeyRowHtml(cfg, id);
      return `<div class="provider-row ${enabled ? '' : 'is-disabled'}" style="flex-direction:column;align-items:stretch;gap:4px">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <input type="checkbox" data-settings-action="toggle-provider" data-kind="${kind}" data-provider="${esc(id)}" ${enabled ? 'checked' : ''}>
          <span class="p-name">${idx + 1}. ${esc(info.name || id)}</span>
          ${keyBadge}
          ${circuitWarn}
          <span class="spacer"></span>
          <button class="btn btn-tiny btn-ghost" data-settings-action="move-provider" data-kind="${kind}" data-provider="${esc(id)}" data-dir="-1" ${idx === 0 ? 'disabled' : ''}>↑ ${esc(tr('providerMoveUp'))}</button>
          <button class="btn btn-tiny btn-ghost" data-settings-action="move-provider" data-kind="${kind}" data-provider="${esc(id)}" data-dir="1" ${idx === order.length - 1 ? 'disabled' : ''}>↓ ${esc(tr('providerMoveDown'))}</button>
          <button class="btn btn-tiny btn-ghost" data-settings-action="test-provider" data-kind="${kind}" data-provider="${esc(id)}">${esc(tr('providerTest'))}</button>
        </div>
        ${testHtml}
        ${keyRow}
      </div>`;
    }).join('');

    const attrList = (cat.attributions || []).map((a) => `<li><b>${esc(a.name)}</b>: ${esc(a.text)}</li>`).join('');

    return `
      <section class="card" id="settings-providers-card">
        <div class="card-head">
          <h2><span class="h-ico">🔌</span>${esc(tr('providerCardTitle'))}</h2>
          <span class="key-badge set">${esc(preset === 'cn' ? tr('presetBadgeCn') : (preset === 'global' ? tr('presetBadgeGlobal') : tr('presetBadgeCustom')))}</span>
        </div>
        <div class="preset-row">
          <button class="preset-btn ${preset === 'cn' ? 'active' : ''}" id="btn-preset-cn" data-settings-action="set-preset" data-preset="cn">${esc(tr('presetCn'))}</button>
          <button class="preset-btn ${preset === 'global' ? 'active' : ''}" id="btn-preset-global" data-settings-action="set-preset" data-preset="global">${esc(tr('presetGlobal'))}</button>
          <button class="preset-btn ${preset === 'custom' ? 'active' : ''}" id="btn-preset-custom" data-settings-action="set-preset" data-preset="custom">${esc(tr('presetCustom'))}</button>
        </div>
        <p class="hint" style="margin-top:4px">${esc(preset === 'global' ? tr('presetGlobalDesc') : tr('presetCnDesc'))} · ${esc(tr('providerHintExtra'))}</p>
        <div class="coverage-section">
          <h4>${esc(tr('metaProvidersTitle'))}</h4>
          <div class="provider-list" id="meta-provider-list">${renderList('metadata', metaOrder, metaEnabled, metaCatalogMap)}</div>
        </div>
        <div class="coverage-section">
          <h4>${esc(tr('subProvidersTitle'))}</h4>
          <div class="provider-list" id="sub-provider-list">${renderList('subtitle', subOrder, subEnabled, subCatalogMap)}</div>
        </div>
        ${attrList ? `<div class="attribution-box"><b>${esc(tr('attributionTitle'))}</b><ul>${attrList}</ul></div>` : ''}
      </section>`;
  }

  function renderSettings() {
    const root = $('#settings-root');
    if (!root || !state.config) return;
    const cfg = state.config;
    const foldersHtml = cfg.folders.length
      ? cfg.folders.map((f) => {
        const count = state.movies.filter((m) => m.folderId === f.id).length;
        return `<div class="folder-row">
          <div class="folder-ico">▣</div>
          <div class="folder-info">
            <div class="folder-name">${esc(f.name)} <span style="color:var(--faint);font-weight:500">${esc(tr('folderCount', { n: count }))}</span></div>
            <div class="folder-path" title="${esc(f.path)}">${esc(f.path)}</div>
          </div>
          <div class="folder-actions">
            <select class="select" data-settings-action="folder-scan-mode" data-id="${esc(f.id)}" title="${esc(tr('folderScanModeTitle'))}" style="padding:5px 24px 5px 8px;font-size:11.5px;border-radius:8px;background-color:rgba(255,255,255,.04);color:var(--text);border:1px solid var(--line)">
              <option value="smart" ${(f.scanMode || 'smart') === 'smart' ? 'selected' : ''}>${esc(tr('folderScanSmart'))}</option>
              <option value="full" ${f.scanMode === 'full' ? 'selected' : ''}>${esc(tr('folderScanFull'))}</option>
            </select>
            <button class="btn btn-tiny btn-ghost" data-settings-action="scan-folder" data-id="${esc(f.id)}">${esc(tr('folderBtnScan'))}</button>
            <button class="btn btn-tiny btn-danger" data-settings-action="remove-folder" data-id="${esc(f.id)}">${esc(tr('folderBtnRemove'))}</button>
          </div>
        </div>`;
      }).join('')
      : `<div class="settings-empty">${tr('foldersEmpty')}</div>`;
    const tmdbBadge = cfg.tmdbKeySet ? `<span class="key-badge set">${esc(tr('keyOptSet'))}</span>` : `<span class="key-badge unset">${esc(tr('keyOptUnset'))}</span>`;
    const assrtBadge = cfg.assrtTokenSet ? `<span class="key-badge set">${esc(tr('keyOptSet'))}</span>` : `<span class="key-badge unset">${esc(tr('keyOptUnset'))}</span>`;
    const info = state.info || {};
    const aiBadgeHtml = (() => {
      const ai = state.ai;
      if (!ai) return `<span class="key-badge unset">${esc(tr('aiSummaryLoading'))}</span>`;
      if (!ai.enabled) return `<span class="key-badge unset">${esc(tr('aiSummaryOff'))}</span>`;
      return `<span class="key-badge ${ai.ready ? 'set' : 'unset'}">${esc(ai.ready ? tr('aiSummaryOn') : tr('aiSummaryOnPending'))}</span>`;
    })();
    const detectedPlayers = Array.isArray(cfg.detectedPlayers) ? cfg.detectedPlayers : [];
    const detectedPlayersHtml = detectedPlayers.length
      ? `<div class="player-detected-list"><span>${esc(tr('setPlayerDetected'))}</span>${detectedPlayers.map((p) => `<span class="player-pill" title="${esc(p.command || p.path || '')}">▶ ${esc(p.label || p.name || p.id)}</span>`).join('')}</div>`
      : `<div class="player-detected-list"><span>${esc(tr('setPlayerNoneDetected'))}</span></div>`;
    root.innerHTML = `
      <section class="card">
        <div class="card-head">
          <h2><span class="h-ico">▣</span>${esc(tr('foldersTitle'))}</h2>
          <button class="btn btn-primary btn-small" data-settings-action="add-folder">${esc(tr('foldersAddBtn'))}</button>
        </div>
        <p class="hint">${tr('foldersHint')}</p>
        ${foldersHtml}
      </section>

      <section class="card" id="settings-player-card">
        <div class="card-head">
          <h2><span class="h-ico">▶</span>${esc(tr('setPlayerTitle'))}</h2>
          ${cfg.externalPlayerPath ? `<span class="key-badge set">${esc(tr('keyOptSet'))}</span>` : `<span class="key-badge unset">${esc(tr('setPlayerAutoBadge'))}</span>`}
        </div>
        <p class="hint">${esc(tr('setPlayerDesc'))}</p>
        ${detectedPlayersHtml}
        <div class="key-row">
          <input class="input" id="external-player-input" type="text" autocomplete="off" spellcheck="false" value="${esc(cfg.externalPlayerPath || '')}" placeholder="${esc(tr('setPlayerPathPlaceholder'))}" aria-label="${esc(tr('setPlayerPathLabel'))}">
          <button class="btn btn-ghost btn-small" data-settings-action="pick-player">${esc(tr('setPlayerBrowse'))}</button>
          <button class="btn btn-accent btn-small" data-settings-action="save-player">${esc(tr('setPlayerSave'))}</button>
          <button class="btn btn-ghost btn-small" data-settings-action="reset-player" ${cfg.externalPlayerPath ? '' : 'disabled'}>${esc(tr('setPlayerReset'))}</button>
        </div>
      </section>

      ${updaterCardHtml(cfg)}

      ${langCardHtml(cfg)}

      ${providersCardHtml(cfg)}

      <section class="card">
        <div class="card-head"><h2><span class="h-ico">✦</span>${esc(tr('doubanCardTitle'))}</h2><span class="key-badge set">${esc(tr('doubanCardBadge'))}</span></div>
        <p class="hint">${tr('doubanCardHint')}</p>
      </section>

      <section class="card">
        <div class="card-head">
          <h2><span class="h-ico">🤖</span>${esc(tr('aiSummaryTitle'))}</h2>
          ${aiBadgeHtml}
        </div>
        <p class="hint">${tr('aiSummaryHint')}</p>
        <div class="card-actions">
          <button class="btn btn-accent btn-small" data-settings-action="open-ai">${esc(tr('aiSummaryBtn'))}</button>
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <h2><span class="h-ico">🎨</span>${esc(tr('tmdbCardTitle'))}</h2>
          ${tmdbBadge}
        </div>
        <p class="hint">${tr('tmdbCardHint')}</p>
        <div class="key-row">
          <input class="input" id="tmdb-key-input" type="password" autocomplete="off" spellcheck="false" placeholder="${esc(cfg.tmdbKeySet ? tr('tmdbSavedPh') : tr('tmdbUnsetPh'))}">
          <button class="btn btn-accent btn-small" data-settings-action="save-tmdb">${esc(tr('tmdbSaveBtn'))}</button>
          <button class="btn btn-ghost btn-small" data-settings-action="clear-tmdb" ${cfg.tmdbKeySet ? '' : 'disabled'}>${esc(tr('providerClearKey'))}</button>
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <h2><span class="h-ico">⌕</span>${esc(tr('assrtCardTitle'))}</h2>
          ${assrtBadge}
        </div>
        <p class="hint">${tr('assrtCardHint')}</p>
        <div class="key-row">
          <input class="input" id="assrt-token-input" type="password" autocomplete="off" spellcheck="false" placeholder="${esc(cfg.assrtTokenSet ? tr('assrtSavedPh') : tr('assrtUnsetPh'))}">
          <button class="btn btn-accent btn-small" data-settings-action="save-assrt">${esc(tr('assrtSaveBtn'))}</button>
          <button class="btn btn-ghost btn-small" data-settings-action="clear-assrt" ${cfg.assrtTokenSet ? '' : 'disabled'}>${esc(tr('providerClearKey'))}</button>
        </div>
      </section>

      <section class="card">
        <div class="card-head"><h2><span class="h-ico">◈</span>${esc(tr('envCardTitle'))}</h2></div>
        <div class="info-grid">
          <div class="k">${esc(tr('envDataDir'))}</div><div class="v"><span class="mono">${esc(cfg.dataDir)}</span></div>
          <div class="k">${esc(tr('envFfmpeg'))}</div><div class="v">${cfg.ffmpegFound ? esc(tr('envFound')) : `<span style="color:#ff9aa2">${esc(tr('envNotFound'))}</span>`} · <span class="mono">${esc(cfg.ffmpegPath || '—')}</span></div>
          <div class="k">${esc(tr('envVersion'))}</div><div class="v">${esc(tr('envVersionVal', { ver: cfg.version, electron: info.electron || '—', platform: cfg.platform, arch: info.arch || '—', mode: info.packaged ? tr('envPackaged') : tr('envDev') }))}</div>
          <div class="k">${esc(tr('envLocalFiles'))}</div><div class="v">${tr('envLocalFilesDesc')}</div>
        </div>
        <div class="card-actions">
          <button class="btn btn-accent btn-small" id="btn-settings-whats-new" data-settings-action="open-whats-new">${esc(tr('whatsNewReopenBtn', { version: cfg.version || '1.3.0' }))}</button>
          <button class="btn btn-ghost btn-small" data-settings-action="open-data">${esc(tr('envOpenData'))}</button>
          <button class="btn btn-ghost btn-small" data-settings-action="scan-all">${esc(tr('envScanAll'))}</button>
          <button class="btn btn-ghost btn-small" data-settings-action="scrape-missing">${esc(tr('envScrapeMissing'))}</button>
          <button class="btn btn-danger btn-small" data-settings-action="clear-library" title="${esc(tr('btnClearTitle'))}">${esc(tr('envClearLib'))}</button>
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <h2><span class="h-ico">◎</span>${esc(tr('alignRuleTitle'))}</h2>
          <span class="key-badge set">${esc(cfg.alignMode === 'subtitle-only' ? tr('alignRuleBadgeFast') : tr('alignRuleBadgeStd'))}</span>
        </div>
        <div class="key-row" style="margin-top:8px">
          <label for="settings-align-mode" style="font-size:12.5px;color:var(--muted);font-weight:600">${esc(tr('alignRuleModeLabel'))}</label>
          <select id="settings-align-mode" class="select" data-settings-action="align-mode" style="flex:1 1 320px;max-width:460px">
            <option value="standard" ${(cfg.alignMode || 'standard') === 'standard' ? 'selected' : ''}>${esc(tr('alignRuleOptStd'))}</option>
            <option value="subtitle-only" ${cfg.alignMode === 'subtitle-only' ? 'selected' : ''}>${esc(tr('alignRuleOptFast'))}</option>
          </select>
        </div>
        <p class="hint">${tr('alignRuleHintHtml')}</p>
        <ul class="tips">
          ${tr('alignRuleTipsHtml')}
        </ul>
      </section>
    `;
  }

  // ------------------------------------------------------------------ AI assistant panel
  function renderAiPanel() {
    const host = $('#ai-panel');
    if (!host) return;
    host.innerHTML = aiPanelHtml();
  }

  function aiDownloadText(d) {
    if (!d) return '';
    if (d.kind === 'runtime') {
      if (d.status === 'error') return tr('aiDlRuntimeErr', { err: d.error || tr('unknownErr') });
      if (d.status === 'done') return tr('aiDlRuntimeDone', { tag: d.tag ? ` (${d.tag})` : '', bin: d.binaryPath ? ` · ${d.binaryPath}` : '' });
      const pct = Number(d.percent) || 0;
      const bytes = d.receivedBytes ? ` · ${fmtBytes(d.receivedBytes)}${d.totalBytes ? ` / ${fmtBytes(d.totalBytes)}` : ''}` : '';
      return tr('aiDlRuntimeProg', { tag: d.tag ? ` ${d.tag}` : '', pct, speed: d.speedBps ? ` · ${fmtBytes(d.speedBps)}/s` : '', bytes });
    }
    if (d.kind === 'ollama') {
      return tr('aiDlOllamaProg', { model: d.model || '', status: d.status || 'pulling', pct: d.percent ? ` · ${d.percent}%` : '' });
    }
    if (d.kind === 'model') {
      if (d.status === 'done') return tr('aiDlModelDone', { file: d.filePath ? `: ${String(d.filePath).split(/[\\/]/).pop()}` : '' });
      if (d.status === 'error') return tr('aiDlModelErr', { err: d.error || tr('unknownErr') });
      if (d.status === 'paused') return tr('aiDlModelPaused', { bytes: fmtBytes(d.receivedBytes || 0) });
      if (d.status === 'cancelled' || d.status === 'idle') return tr('aiDlModelCancelled');
      const pct = Number(d.percent) || 0;
      const etaVal = d.etaSec ? (d.etaSec >= 60 ? tr('aiDlEtaMinSec', { m: Math.floor(d.etaSec / 60), s: d.etaSec % 60 }) : tr('aiDlEtaSec', { s: d.etaSec })) : '';
      const eta = etaVal ? tr('aiDlEtaPrefix', { eta: etaVal }) : '';
      return tr('aiDlModelProg', { pct, recv: fmtBytes(d.receivedBytes || 0), total: fmtBytes(d.totalBytes || 0), speed: d.speedBps ? ` · ${fmtBytes(d.speedBps)}/s` : '', eta });
    }
    return '';
  }

  function updateAiDownloadDom() {
    const d = state.aiDownload;
    if (!d) return;
    const live = $('#ai-dl-live'); const txt = $('#ai-dl-text');
    const pct = Math.max(0, Math.min(100, Number(d.percent) || 0));
    if (d.kind === 'model') {
      const bar = document.getElementById(`ai-dl-model-${d.modelId}`);
      if (bar) {
        const fill = bar.querySelector('i');
        if (fill) fill.style.width = `${pct}%`;
        bar.classList.toggle('done', d.status === 'done');
        bar.classList.toggle('error', d.status === 'error');
      }
      const line = document.getElementById(`ai-dl-model-text-${d.modelId}`);
      if (line) line.textContent = aiDownloadText(d);
      if (live && txt) {
        if (d.status === 'downloading') {
          live.style.display = 'block'; live.classList.remove('done', 'error');
          const lf = live.querySelector('i'); if (lf) lf.style.width = `${pct}%`;
          txt.textContent = aiDownloadText(d);
        } else if (d.status === 'error' || d.status === 'paused' || d.status === 'cancelled') {
          txt.textContent = aiDownloadText(d);
        }
      }
      return;
    }
    if (!live || !txt) return;
    live.style.display = 'block';
    live.classList.toggle('done', d.status === 'done');
    live.classList.toggle('error', d.status === 'error');
    const lf = live.querySelector('i'); if (lf) lf.style.width = `${pct}%`;
    txt.textContent = aiDownloadText(d);
  }

  function renderAiDownloadLive(d) {
    state.aiDownload = d || null;
    updateAiDownloadDom();
  }

  async function refreshAiState(deep = false) {
    try {
      const st = await invoke('ai:getState', deep ? { deep: true } : {});
      if (st) state.ai = st;
      renderAiBadge();
      if (state.view === 'ai') renderAiPanel();
      else if (state.view === 'settings') renderSettings();
      return st;
    } catch (err) {
      console.error('[CineVault] refreshAiState failed', err);
      return null;
    }
  }

  function aiPanelHtml() {
    const ai = state.ai;
    if (!ai) return `<div class="ai-card"><h2>🤖 ${esc(tr('aiPanelTitle'))}</h2><p class="hint">${esc(tr('aiPanelLoading'))}</p></div>`;
    const local = ai.local || {}; const cloud = ai.cloud || {}; const hw = ai.hardware || {}; const rec = ai.recommendation || {};
    const curMode = !ai.enabled ? 'off' : (ai.mode === 'cloud' ? 'cloud' : 'local');
    const curModeLabel = curMode === 'off' ? tr('aiModeOffLabel') : (curMode === 'cloud' ? tr('aiModeCloudLabel') : (local.engine === 'ollama' ? tr('aiModeOllamaLabel') : tr('aiModeLocalLabel')));
    const readyChip = ai.enabled
      ? (ai.ready ? `<span class="ai-chip on" id="ai-ready-chip">${esc(tr('aiChipReady'))}</span>` : `<span class="ai-chip warn" id="ai-ready-chip">${esc(tr('aiChipPending'))}</span>`)
      : `<span class="ai-chip off" id="ai-ready-chip">${esc(tr('aiChipOff'))}</span>`;
    const recIsCloud = rec.mode === 'cloud';
    const recTarget = recIsCloud ? tr('aiModeCloudLabel') : tr('aiRecLocalTarget', { id: rec.modelId || '' });
    const recChip = `<span class="ai-chip ${recIsCloud ? 'warn' : 'on'}">${esc(tr('aiChipRec', { target: recTarget }))}</span>`;

    // ---- model presets
    const presetId = local.presetId;
    const presetsHtml = (local.presets || []).map((p) => {
      const isSel = p.id === presetId;
      const active = Boolean(state.aiDownload && state.aiDownload.kind === 'model' && state.aiDownload.modelId === p.id && state.aiDownload.status === 'downloading');
      const pct = p.installed ? 100 : (active && state.aiDownload ? Number(state.aiDownload.percent) || 0 : Math.min(100, Math.round(((Number(p.partBytes) || 0) / (Number(p.sizeBytes) || 1)) * 100)));
      const dlLine = p.installed ? tr('aiModelInstalledLine') : (active && state.aiDownload ? aiDownloadText(state.aiDownload) : (p.partBytes ? tr('aiModelPartLine', { size: fmtBytes(p.partBytes), pct }) : tr('aiModelDefaultLine')));
      const btns = p.installed
        ? `<button class="btn btn-tiny ${isSel ? 'btn-ghost' : 'btn-accent'}" data-ai-action="select-model" data-id="${esc(p.id)}" ${isSel ? 'disabled' : ''}>${esc(isSel ? tr('aiModelSelectedBtn') : tr('aiModelSelectBtn'))}</button>`
        : (active
          ? `<button class="btn btn-tiny btn-ghost" data-ai-action="pause-model">${esc(tr('aiModelPauseBtn'))}</button><button class="btn btn-tiny btn-ghost" data-ai-action="cancel-model">${esc(tr('aiModelCancelBtn'))}</button>`
          : `<button class="btn btn-tiny btn-accent" data-ai-action="download-model" data-id="${esc(p.id)}">⬇ ${esc(p.partBytes ? tr('aiModelResumeBtn') : tr('aiModelDownloadBtn'))} ${esc(p.shortName)} (${esc(p.sizeText)})</button>`);
      return `<div class="ai-preset ${p.recommended ? 'recommended' : ''}" data-preset-id="${esc(p.id)}">
        <div class="p-name">${esc(p.shortName)} ${isSel ? `<span class="ai-chip on">${esc(tr('aiModelChipSelected'))}</span>` : ''}${p.recommended ? `<span class="ai-chip warn">${esc(tr('aiModelChipRec'))}</span>` : ''}${p.installed ? `<span class="ai-chip on">${esc(tr('aiModelChipInstalled'))}</span>` : ''}</div>
        <div class="p-meta">${esc(tr('aiModelMetaLine', { name: p.name, size: p.sizeText, recFor: p.recommendedFor }))}</div>
        <div class="ai-progress ${p.installed ? 'done' : ''}" id="ai-dl-model-${esc(p.id)}"><i style="width:${pct}%"></i></div>
        <div class="p-meta" id="ai-dl-model-text-${esc(p.id)}">${esc(dlLine)}</div>
        <div class="ai-actions">${btns}</div>
      </div>`;
    }).join('');

    // ---- runtime + ollama
    const rt = local.runtime || {};
    const server = local.server || {};
    const rtBusy = Boolean(ai.runtimeInstalling);
    const live = state.aiDownload && state.aiDownload.kind && state.aiDownload.kind !== 'model' ? state.aiDownload : null;
    const livePct = live ? Math.max(0, Math.min(100, Number(live.percent) || 0)) : 0;
    const liveText = live ? aiDownloadText(live) : tr('aiDlRuntimeNotStarted');
    const liveCls = live ? (live.status === 'done' ? ' done' : (live.status === 'error' ? ' error' : '')) : '';
    const liveShow = live && ['downloading', 'done', 'error'].includes(live.status);
    const runtimeHtml = `<div class="ai-mini" id="ai-runtime-box">
      <b>${esc(tr('aiRuntimeTitle'))}</b><br>
      ${esc(tr('aiRuntimeStatusLabel'))}${rt.installed ? `<span class="ai-chip on">${esc(tr('aiRuntimeInstalledTag'))}</span> <span class="mono">${esc(rt.binaryPath || '')}</span>` : `<span class="ai-chip warn">${esc(tr('aiRuntimeNotInstalledTag'))}</span> ${tr('aiRuntimeNotInstalledHint')}`}
      <br>${esc(tr('aiRuntimeServiceLabel'))}${server.running ? `<span class="ai-chip on">${esc(tr('aiRuntimeRunningTag'))}</span> <span class="mono">${esc(server.baseUrl || '')}</span> · PID ${esc(server.pid || '—')}${esc(tr('aiRuntimeIdleMins', { mins: Math.round((Number(server.idleMs) || 180000) / 60000) }))}` : `<span class="ai-chip off">${esc(tr('aiRuntimeStoppedTag'))}</span> ${esc(tr('aiRuntimeStoppedHint'))}`}
      <div class="ai-actions">
        <input class="input" id="ai-mirror-input" type="text" autocomplete="off" spellcheck="false" placeholder="${esc(tr('aiMirrorPh'))}" value="${esc(local.mirrorPrefix || '')}" style="max-width:250px">
        <button class="btn btn-small btn-accent" data-ai-action="install-runtime" ${rtBusy ? 'disabled' : ''}>${esc(rtBusy ? tr('aiRuntimeBusyBtn') : (rt.installed ? tr('aiRuntimeReadyBtn') : tr('aiRuntimeInstallBtn')))}</button>
        <button class="btn btn-small btn-ghost" data-ai-action="test" ${ai.ready && curMode === 'local' ? '' : 'disabled'} title="${esc(tr('aiTestLocalTitle'))}">${esc(tr('aiTestLocalBtn'))}</button>
      </div>
      <div class="ai-progress${liveCls}" id="ai-dl-live" style="display:${liveShow ? 'block' : 'none'}"><i style="width:${livePct}%"></i></div>
      <div class="hint" id="ai-dl-text" style="margin-top:4px">${esc(liveText)}</div>
    </div>`;

    const ollama = local.ollama || {};
    const ollamaModels = Array.isArray(ollama.models) ? ollama.models : [];
    const ollamaModelTags = ollamaModels.slice(0, 8).map((m) => `<span class="mono">${esc(m.name || m)}</span>`).join(', ');
    const ollamaHtml = `<div class="ai-mini" id="ai-ollama-box">
      <b>${esc(tr('aiOllamaHeading'))}</b><br>
      ${esc(tr('aiOllamaResultLabel'))}${ollama.available ? `<span class="ai-chip on">${esc(tr('aiOllamaDetectedTag'))}</span> ${ollamaModels.length ? tr('aiOllamaInstalledModels', { list: ollamaModelTags }) : esc(tr('aiOllamaNoModels'))}` : `<span class="ai-chip off">${esc(tr('aiOllamaNotDetectedTag'))}</span>${esc(tr('aiOllamaNotDetectedHint'))}`}
      <div class="ai-actions">
        <input class="input" id="ai-ollama-input" type="text" autocomplete="off" spellcheck="false" placeholder="${esc(tr('aiOllamaPh'))}" value="${esc(local.ollamaModel || '')}" style="max-width:260px">
        <button class="btn btn-small btn-accent" data-ai-action="use-ollama">${esc(tr('aiOllamaUseBtn'))}</button>
        <button class="btn btn-small btn-ghost" data-ai-action="pull-ollama">${esc(tr('aiOllamaPullBtn'))}</button>
        <button class="btn btn-small btn-ghost" data-ai-action="refresh-ollama">${esc(tr('aiOllamaRefreshBtn'))}</button>
      </div>
      <div class="hint" style="margin-top:4px">${tr('aiOllamaHint')}</div>
    </div>`;

    // ---- cloud
    const providers = cloud.providers || [];
    const provBtns = providers.map((p) => `<button class="btn btn-small ${cloud.provider === p.id ? 'btn-accent' : 'btn-ghost'}" data-ai-action="provider" data-provider="${esc(p.id)}" title="${esc(p.hint || p.baseUrl || tr('aiCustomProvider'))}">${esc(p.name)}</button>`).join('');
    const curProv = providers.find((p) => p.id === cloud.provider) || {};
    const keyBadge = cloud.apiKeySet ? `<span class="ai-key-badge set" id="ai-key-badge">${esc(tr('aiKeyBadgeSaved'))}</span>` : `<span class="ai-key-badge" id="ai-key-badge">${esc(tr('aiKeyBadgeUnset'))}</span>`;
    const t = state.aiTest;
    const testEngineLabel = t ? (t.engine === 'cloud' ? tr('aiModeCloudLabel') : (t.engine === 'ollama' ? tr('aiModeOllamaLabel') : tr('aiModeLocalLabel'))) : '';
    const testHtml = t ? `<div class="ai-test ${t.ok ? 'ok' : 'fail'}" id="ai-test-result">${esc(t.ok ? tr('aiTestOkBanner', { engine: testEngineLabel, model: t.model ? ` (${t.model})` : '', ms: Number(t.latencyMs) || 0, reply: t.reply || '' }) : tr('aiTestFailBanner', { ms: Number(t.latencyMs) || 0, err: t.error || tr('unknownErr') }))}</div>` : '';
    const cloudModelsSuffix = curProv.models && curProv.models.length ? esc(tr('aiCloudCommonModels', { list: curProv.models.join(' / ') })) : '';
    const cloudHtml = `<div class="ai-mini" id="ai-cloud-box">
      <b>${esc(tr('aiCloudBoxHead'))}</b>　${keyBadge}
      <div class="ai-provider-row">${provBtns}</div>
      <div class="hint" style="margin-top:8px">${tr('aiCloudDefaultAddr', { name: esc(curProv.name || tr('aiCustomProvider')), url: esc(cloud.effectiveBaseUrl || '—'), models: cloudModelsSuffix })}</div>
      <div class="ai-grid-2">
        <div><div class="hint" style="margin:0 0 4px">Base URL</div><input class="input" id="ai-cloud-baseurl" type="text" autocomplete="off" spellcheck="false" placeholder="${esc(cloud.effectiveBaseUrl || 'https://…/v1')}" value="${esc(cloud.baseUrl || '')}"></div>
        <div><div class="hint" style="margin:0 0 4px">${esc(tr('aiCloudModelLabel'))}</div><input class="input" id="ai-cloud-model" type="text" autocomplete="off" spellcheck="false" placeholder="${esc(cloud.effectiveModel || curProv.defaultModel || 'qwen-plus / deepseek-chat')}" value="${esc(cloud.model || '')}"></div>
      </div>
      <div class="key-row" style="margin-top:10px">
        <input class="input" id="ai-cloud-key" type="password" autocomplete="new-password" spellcheck="false" placeholder="${esc(cloud.apiKeySet ? tr('aiCloudKeySavedPh') : tr('aiCloudKeyUnsetPh'))}">
        <button class="btn btn-small btn-accent" data-ai-action="save-cloud">${esc(tr('aiCloudSaveBtn'))}</button>
        <button class="btn btn-small btn-ghost" data-ai-action="clear-cloud-key" ${cloud.apiKeySet ? '' : 'disabled'}>${esc(tr('aiCloudClearBtn'))}</button>
      </div>
      <div class="ai-actions">
        <button class="btn btn-small btn-primary" data-ai-action="test" ${ai.ready && curMode === 'cloud' ? '' : 'disabled'} title="${esc(ai.ready && curMode === 'cloud' ? tr('aiCloudTestTitleReady') : tr('aiCloudTestTitleNeed'))}">${esc(tr('aiCloudTestBtn'))}</button>
        <span class="hint" style="margin:0">${esc(ai.ready && curMode === 'cloud' ? tr('aiCloudTestHintReady') : tr('aiCloudTestHintNeed'))}</span>
      </div>
      ${testHtml}
    </div>`;

    // ---- tiers
    const tierDefs = [
      { id: 'low', name: tr('aiTierLowName'), sub: tr('aiTierLowSub') },
      { id: 'mid', name: tr('aiTierMidName'), sub: tr('aiTierMidSub') },
      { id: 'high', name: tr('aiTierHighName'), sub: tr('aiTierHighSub') },
    ];
    const tierBtns = tierDefs.map((td) => {
      const active = ai.tierSetting === td.id || (ai.tierSetting === 'auto' && ai.tier === td.id);
      return `<button class="ai-tier ${active ? 'active' : ''}" data-ai-action="tier" data-tier="${td.id}"><span class="t-name">${esc(td.name)}${ai.tierSetting === 'auto' && ai.tier === td.id ? esc(tr('aiTierThisPc')) : ''}</span><span class="t-sub">${esc(td.sub)}</span></button>`;
    }).join('');

    const capsHtml = (ai.capabilities || []).map((c, i) => `<li><b>${i + 1}. ${esc(c.title)}</b>: ${esc(c.desc)}</li>`).join('');
    const hwModeText = ai.tierSetting === 'auto' ? tr('aiHwAuto') : tr('aiHwManual', { tier: ai.tier });

    return `
      <div class="ai-card" id="ai-status-card">
        <h2>🤖 ${esc(tr('aiPanelTitle'))} <span class="ai-chip">${esc(tr('aiDualModeChip'))}</span></h2>
        <div class="ai-status-row">${readyChip}<span class="ai-chip" id="ai-cur-mode-chip">${esc(tr('aiCurModePrefix', { mode: curModeLabel }))}</span>${recChip}<span class="ai-chip">${esc(ai.statusText || '')}</span></div>
        <p class="hint">${esc(ai.note || tr('aiOffDefaultNote'))}</p>
        <div class="ai-modes">
          <button class="ai-mode-btn ${curMode === 'off' ? 'active' : ''}" data-ai-action="mode" data-mode="off" id="ai-mode-off">
            <span class="m-title">${esc(tr('aiModeBtnOffTitle'))}</span>
            <span class="m-desc">${esc(tr('aiModeBtnOffDesc'))}</span>
          </button>
          <button class="ai-mode-btn ${curMode === 'local' ? 'active' : ''}" data-ai-action="mode" data-mode="local" id="ai-mode-local">
            <span class="m-title">${esc(tr('aiModeBtnLocalTitle'))}${recIsCloud ? '' : esc(tr('aiModeBtnLocalRec'))}</span>
            <span class="m-desc">${esc(tr('aiModeBtnLocalDesc'))}</span>
          </button>
          <button class="ai-mode-btn ${curMode === 'cloud' ? 'active' : ''}" data-ai-action="mode" data-mode="cloud" id="ai-mode-cloud">
            <span class="m-title">${esc(tr('aiModeBtnCloudTitle'))}${esc(recIsCloud ? tr('aiModeBtnCloudRec') : tr('aiModeBtnCloudAlt'))}</span>
            <span class="m-desc">${esc(tr('aiModeBtnCloudDesc'))}</span>
          </button>
        </div>
      </div>

      <div class="ai-card" id="ai-compare-card">
        <h2>${esc(tr('aiCompareTitle'))}</h2>
        <div class="ai-compare">
          <div class="ai-compare-col" id="ai-compare-off">
            <h3>${esc(tr('aiCompareOffTitle'))}</h3>
            <ul>
              ${tr('aiCompareOffListHtml')}
            </ul>
          </div>
          <div class="ai-compare-col ai-on" id="ai-compare-on">
            <h3>${esc(tr('aiCompareOnTitle'))}</h3>
            <ul>
              ${tr('aiCompareOnListHtml')}
            </ul>
          </div>
        </div>
      </div>

      <div class="ai-card" id="ai-tier-card">
        <h2>${esc(tr('aiTierTitle'))}</h2>
        <p class="hint">${tr('aiTierHint')}</p>
        <div class="ai-tier-grid">${tierBtns}</div>
        <div class="ai-actions">
          <button class="btn btn-small btn-accent" data-ai-action="detect" id="ai-detect-hw-btn">${esc(tr('aiDetectBtn'))}</button>
          <span class="hint" style="margin:0" id="ai-hw-info">${esc(tr('aiHwInfo', { cpu: hw.cpuModel || tr('aiCpuUnknown'), cores: String(hw.cores || '?'), ram: String(hw.ramGB || '?'), gib: String(hw.totalMemGB || '?'), plat: hw.platform || '', arch: hw.arch || '', mode: hwModeText }))}</span>
        </div>
        <div class="ai-reco ${recIsCloud ? 'cloud' : ''}" id="ai-reco-box"><b>${esc(rec.title || tr('aiRecoFallbackTitle'))}</b>: ${esc(rec.reason || '')}</div>
      </div>

      <div class="ai-card" id="ai-local-card">
        <h2>${esc(tr('aiLocalTitle'))}</h2>
        <p class="hint">${tr('aiLocalHint')}</p>
        <div class="ai-presets">${presetsHtml}</div>
        <div class="ai-grid-2">
          ${runtimeHtml}
          ${ollamaHtml}
        </div>
      </div>

      <div class="ai-card" id="ai-cloud-card">
        <h2>${esc(tr('aiCloudTitle'))}</h2>
        ${cloudHtml}
      </div>

      <div class="ai-card" id="ai-caps-card">
        <h2>${esc(tr('aiCapsTitle'))}</h2>
        <ul class="tips">${capsHtml}</ul>
        <p class="hint">${esc(tr('aiCapsHint'))}</p>
        <div class="ai-actions">
          <button class="btn btn-small btn-primary" data-ai-action="goto-library">${esc(tr('aiBackLibrary'))}</button>
        </div>
      </div>
    `;
  }

  async function onAiAction(btn) {
    const act = btn.dataset.aiAction;
    const ai = state.ai;
    if (!act) return;
    if (act === 'goto-library') { switchView('library'); return; }
    if (act === 'detect') {
      await withBtnBusy(btn, async () => {
        const res = await invoke('ai:detectHardware');
        await refreshAiState(true);
        const hw = (res && res.hardware) || {};
        const rec = (res && res.recommendation) || {};
        showToast(tr('toastAiDetect', { ram: hw.ramGB || '?', cores: hw.cores || '?', cpu: hw.cpuModel || '', rec: rec.title || tr('toastAiDetectFallbackRec') }), 'success', 5200);
      });
      return;
    }
    if (act === 'tier') {
      const tier = btn.dataset.tier;
      await withBtnBusy(btn, async () => {
        const st = await invoke('ai:setTier', tier);
        if (st) state.ai = st;
        const rec = (state.ai && state.ai.recommendation) || {};
        renderAiPanel(); renderSettings(); renderAiBadge();
        showToast(tr('toastAiTierSelected', { rec: rec.title || tier }), 'info', 4600);
      });
      return;
    }
    if (act === 'mode') {
      const mode = btn.dataset.mode;
      await withBtnBusy(btn, async () => {
        state.aiTest = null;
        const st = await invoke('ai:setMode', mode);
        if (st) state.ai = st;
        renderAiPanel(); renderSettings(); renderAiBadge();
        if (mode === 'off') showToast(tr('toastAiModeOff'), 'info', 4800);
        else if (mode === 'cloud') {
          if (state.ai && state.ai.ready) showToast(tr('toastAiModeCloudReady'), 'success', 3600);
          else showToast(tr('toastAiModeCloudPending'), 'info', 5200);
        } else if (mode === 'local') {
          if (state.ai && state.ai.ready) showToast(tr('toastAiModeLocalReady'), 'success', 3600);
          else showToast(tr('toastAiModeLocalPending'), 'info', 5200);
        }
      });
      return;
    }
    if (act === 'download-model') {
      const id = btn.dataset.id;
      await withBtnBusy(btn, async () => {
        const st = await invoke('ai:updateLocal', { presetId: id });
        if (st) state.ai = st;
        state.aiDownload = await invoke('ai:modelDownloadStart', id);
        renderAiPanel();
        showToast(tr('toastAiDlStart'), 'info', 4600);
      });
      return;
    }
    if (act === 'select-model') {
      const id = btn.dataset.id;
      await withBtnBusy(btn, async () => {
        state.ai = (await invoke('ai:updateLocal', { presetId: id })) || state.ai;
        renderAiPanel(); renderSettings(); renderAiBadge();
        showToast(tr('toastAiModelSwitched'), 'success', 3000);
      });
      return;
    }
    if (act === 'pause-model') {
      await withBtnBusy(btn, async () => {
        state.aiDownload = await invoke('ai:modelDownloadPause');
        updateAiDownloadDom();
        showToast(tr('toastAiDlPaused'), 'info', 4200);
      });
      return;
    }
    if (act === 'cancel-model') {
      await withBtnBusy(btn, async () => {
        state.aiDownload = await invoke('ai:modelDownloadCancel');
        updateAiDownloadDom();
        showToast(tr('toastAiDlCancelled'), 'info', 3600);
        setTimeout(() => { refreshAiState(true); }, 500);
      });
      return;
    }
    if (act === 'install-runtime') {
      await withBtnBusy(btn, async () => {
        const mirrorEl = $('#ai-mirror-input');
        const mirrorPrefix = mirrorEl ? mirrorEl.value.trim() : '';
        if (ai && mirrorPrefix !== ((ai.local && ai.local.mirrorPrefix) || '')) {
          state.ai = (await invoke('ai:updateLocal', { mirrorPrefix })) || state.ai;
        }
        const res = await invoke('ai:installRuntime', { mirrorPrefix });
        if (res && res.binaryPath) {
          try { state.ai = (await invoke('ai:updateLocal', { runtimePath: res.binaryPath })) || state.ai; } catch (_) { /* auto-detect still works */ }
        }
        state.ai = (await invoke('ai:setMode', 'local')) || state.ai;
        await refreshAiState(true);
        showToast(res && res.alreadyInstalled
          ? tr('toastAiRtReady')
          : tr('toastAiRtInstalled', { tag: res && res.tag ? ` (${res.tag})` : '' }), 'success', 5200);
      });
      return;
    }
    if (act === 'use-ollama') {
      await withBtnBusy(btn, async () => {
        const el = $('#ai-ollama-input');
        const model = el ? el.value.trim() : '';
        state.ai = (await invoke('ai:useOllama', { model })) || state.ai;
        await refreshAiState(true);
        showToast(tr('toastAiOllamaEnabled', { model: (state.ai && state.ai.local && state.ai.local.ollamaModel) || model }), 'success', 4400);
      });
      return;
    }
    if (act === 'pull-ollama') {
      await withBtnBusy(btn, async () => {
        const el = $('#ai-ollama-input');
        const name = el ? el.value.trim() : '';
        if (!name) throw new Error(tr('toastAiOllamaNeedName'));
        await invoke('ai:pullOllama', { name });
        await refreshAiState(true);
        showToast(tr('toastAiOllamaPulled', { model: name }), 'success', 4200);
      });
      return;
    }
    if (act === 'refresh-ollama') {
      await withBtnBusy(btn, async () => {
        await refreshAiState(true);
        const ol = state.ai && state.ai.local && state.ai.local.ollama;
        showToast(ol && ol.available ? tr('toastAiOllamaFound', { count: (ol.models || []).length }) : tr('toastAiOllamaMissing'), ol && ol.available ? 'success' : 'info', 4000);
      });
      return;
    }
    if (act === 'provider') {
      const provider = btn.dataset.provider;
      await withBtnBusy(btn, async () => {
        state.aiTest = null;
        state.ai = (await invoke('ai:updateCloud', { provider })) || state.ai;
        renderAiPanel(); renderSettings(); renderAiBadge();
        showToast(tr('toastAiProviderTpl'), 'info', 4200);
      });
      return;
    }
    if (act === 'save-cloud') {
      await withBtnBusy(btn, async () => {
        const baseEl = $('#ai-cloud-baseurl'); const modelEl = $('#ai-cloud-model'); const keyEl = $('#ai-cloud-key');
        const patch = { baseUrl: baseEl ? baseEl.value.trim() : '', model: modelEl ? modelEl.value.trim() : '' };
        const key = keyEl ? keyEl.value.trim() : '';
        if (key) patch.apiKey = key;
        state.aiTest = null;
        state.ai = (await invoke('ai:updateCloud', patch)) || state.ai;
        if (keyEl) keyEl.value = '';
        renderAiPanel(); renderSettings(); renderAiBadge();
        showToast(tr('toastAiCloudSaved'), 'success', 4600);
      });
      return;
    }
    if (act === 'clear-cloud-key') {
      await withBtnBusy(btn, async () => {
        state.aiTest = null;
        state.ai = (await invoke('ai:updateCloud', { clearApiKey: true })) || state.ai;
        renderAiPanel(); renderSettings(); renderAiBadge();
        showToast(tr('toastAiCloudCleared'), 'info', 3000);
      });
      return;
    }
    if (act === 'test') {
      await withBtnBusy(btn, async () => {
        const baseEl = $('#ai-cloud-baseurl'); const modelEl = $('#ai-cloud-model'); const keyEl = $('#ai-cloud-key');
        const patch = {};
        const curCloud = (state.ai && state.ai.cloud) || {};
        if (baseEl && baseEl.value.trim() !== (curCloud.baseUrl || '')) patch.baseUrl = baseEl.value.trim();
        if (modelEl && modelEl.value.trim() !== (curCloud.model || '')) patch.model = modelEl.value.trim();
        if (keyEl && keyEl.value.trim()) patch.apiKey = keyEl.value.trim();
        if (Object.keys(patch).length) {
          state.ai = (await invoke('ai:updateCloud', patch)) || state.ai;
          if (keyEl) keyEl.value = '';
        }
        const res = await invoke('ai:testConnection');
        state.aiTest = res;
        renderAiPanel();
        if (res && res.ok) {
          const engLabel = res.engine === 'cloud' ? tr('aiModeCloudLabel') : (res.engine === 'ollama' ? tr('aiModeOllamaLabel') : tr('aiModeLocalLabel'));
          showToast(tr('toastAiTestOk', { engine: engLabel, model: res.model || '', ms: res.latencyMs }), 'success', 4800);
        } else {
          showToast(tr('toastAiTestFail', { err: (res && res.error) || tr('unknownErr') }), 'error', 6400);
        }
        if (state.ai && state.ai.enabled && state.ai.ready) refreshAiState(false);
      });
      return;
    }
  }

  // ------------------------------------------------------------------ detail / series / modals
  function renderModals({ keepScroll = true } = {}) {
    const root = $('#modal-root');
    if (!root) return;
    const prevDetail = $('#detail-scroll');
    const prevSeries = $('#series-scroll');
    const prevRematch = $('#rematch-list');
    const prevAdvDetails = root.querySelector('details.detail-advanced');
    const prevKinds = state._modalKinds ? state._modalKinds.split('+') : [];
    const detailTop = keepScroll && prevDetail && state.detailRenderId === state.detailId ? prevDetail.scrollTop : 0;
    const detailAdvOpen = Boolean(keepScroll && prevAdvDetails && prevAdvDetails.open && state.detailRenderId === state.detailId);
    const seriesTop = keepScroll && prevSeries ? prevSeries.scrollTop : 0;
    const rematchTop = keepScroll && prevRematch ? prevRematch.scrollTop : 0;
    const parts = [];
    if (state.preview) parts.push(previewHtml());
    else if (state.detailMovie && state.detailId) parts.push(detailHtml(state.detailMovie));
    else if (state.seriesKey) parts.push(seriesModalHtml(state.seriesKey));
    if (state.rematch) parts.push(rematchHtml());
    if (state.clearConfirm) parts.push(clearConfirmHtml());
    if (state.whatsNew) parts.push(whatsNewHtml());
    const kinds = [
      state.preview ? 'preview' : (state.detailMovie && state.detailId) ? 'detail' : (state.seriesKey ? 'series' : ''),
      state.rematch ? 'rematch' : '',
      state.clearConfirm ? 'clear' : '',
      state.whatsNew ? 'whatsnew' : '',
    ].filter(Boolean);
    // 同一弹窗内的数据刷新（对轴/微调/还原/后台更新）只重绘内容，不重播入场动画，避免闪烁。
    const animate = !(keepScroll && parts.length && kinds.every((k) => prevKinds.includes(k)));
    root.innerHTML = parts.join('');
    state._modalKinds = kinds.join('+');
    if (!animate) root.querySelectorAll('.modal-backdrop').forEach((el) => el.classList.add('no-anim'));
    state.detailRenderId = state.detailId;
    const advDetails = root.querySelector('details.detail-advanced');
    if (advDetails && detailAdvOpen) advDetails.open = true;
    const d = $('#detail-scroll');
    if (d) d.scrollTop = detailTop;
    const s = $('#series-scroll');
    if (s) s.scrollTop = seriesTop;
    const r = $('#rematch-list');
    if (r) r.scrollTop = rematchTop;
    markLoadedImages(root);
    if (state.preview) mountPreviewVideo();
    if (state.rematch) {
      const cur = r ? r.querySelector('.rematch-row') : null;
      void cur;
    }
  }

  function openSeriesModal(seriesKey) {
    if (!seriesKey) return;
    state.seriesKey = seriesKey;
    state.seriesReturnKey = null;
    state.detailId = null;
    state.detailMovie = null;
    renderModals({ keepScroll: false });
  }
  function closeSeriesModal() {
    state.seriesKey = null;
    state.seriesReturnKey = null;
    closeRematchSilent();
    renderModals();
  }

  async function openDetail(id, { returnToSeries = null } = {}) {
    try {
      const [movie, remuxSafety] = await Promise.all([
        invoke('library:get', id),
        invoke('subtitle:remuxSafety', id).catch(() => null),
      ]);
      state.seriesReturnKey = returnToSeries || null;
      if (returnToSeries) state.seriesKey = null;
      state.detailId = id; state.detailMovie = movie; state.detailExpanded = false;
      state.detailRemuxSafety = remuxSafety;
      state.detailRenderId = null;
      renderModals({ keepScroll: false });
    } catch (err) {
      showToast(err.message || tr('toastOpenDetailFail'), 'error');
    }
  }
  function closeDetail() {
    const backSeries = state.seriesReturnKey;
    state.detailId = null; state.detailMovie = null; state.detailExpanded = false;
    state.detailRemuxSafety = null;
    state.seriesReturnKey = null;
    closeRematchSilent();
    cleanupPreviewBlob(); state.preview = null;
    if (backSeries) state.seriesKey = backSeries;
    renderModals();
  }

  function seriesModalHtml(seriesKey) {
    const episodes = seriesEpisodesAll(seriesKey);
    if (!episodes.length) return '';
    const rep = episodes.find((ep) => ep.meta && ep.meta.posterFile)
      || episodes.find((ep) => isScraped(ep))
      || episodes[0];
    const title = seriesTitleOf(episodes);
    const meta = rep.meta || {};
    const year = movieYear(rep);
    const url = posterUrl(rep);
    const rating = meta.rating ? `★ ${Number(meta.rating).toFixed(1)}` : '';
    const genres = (meta.genres || []).slice(0, 3).join(' / ');
    const readyCount = episodes.filter((ep) => {
      const st = subStatusOf(ep);
      return st === 'aligned' || st === 'calibrated' || st === 'matched';
    }).length;
    // Group by season
    const seasonGroups = new Map();
    for (const ep of episodes) {
      const sNum = Number(ep && ep.parsed && ep.parsed.season) || 0;
      if (!seasonGroups.has(sNum)) seasonGroups.set(sNum, []);
      seasonGroups.get(sNum).push(ep);
    }
    const seasonKeys = Array.from(seasonGroups.keys()).sort((a, b) => {
      if (a === 0 && b !== 0) return 1;
      if (b === 0 && a !== 0) return -1;
      return a - b;
    });
    const nonZeroSeasons = seasonKeys.filter((k) => k > 0).length;
    const countText = nonZeroSeasons > 0
      ? tr('seriesSeasonsCount', { seasons: nonZeroSeasons, episodes: episodes.length })
      : tr('seriesCountBadge', { n: episodes.length });

    const seasonsHtml = seasonKeys.map((sNum) => {
      const eps = sortEpisodes(seasonGroups.get(sNum));
      const heading = sNum > 0 ? tr('seriesSeasonHeading', { n: sNum }) : tr('seriesSeasonSpecial');
      const rowsHtml = eps.map((ep) => {
        const epTag = (ep.parsed && ep.parsed.episodeTag)
          || (ep.parsed && ep.parsed.episode ? `E${String(ep.parsed.episode).padStart(2, '0')}` : 'EP');
        const epName = ep.filename || (ep.parsed && ep.parsed.episode ? tr('seriesEpisodeFallback', { n: ep.parsed.episode }) : movieTitle(ep));
        const st = subStatusOf(ep);
        const sm = statusMeta(st);
        const statusText = isEmbeddedMatched(ep) ? tr('subMatchedEmbedded') : sm.label;
        const dur = ep.durationSec ? fmtDurClock(ep.durationSec) : '';
        return `<div class="episode-row" data-episode-id="${esc(ep.id)}">
          <div class="ep-tag">${esc(epTag)}</div>
          <div class="ep-main">
            <div class="ep-title" title="${esc(epName)}">${esc(epName)}</div>
            <div class="ep-meta">
              <span class="status-pill ${sm.pill}" style="padding:2px 8px;font-size:11px"><span class="sp-dot"></span>${esc(statusText)}</span>
              ${dur ? `<span>${esc(dur)}</span>` : ''}
              ${ep.width && ep.height ? `<span>${ep.width}×${ep.height}</span>` : ''}
            </div>
          </div>
          <div class="ep-actions">
            <button class="btn btn-tiny btn-primary" data-action="series-ep-play" data-id="${esc(ep.id)}">${esc(tr('detailBtnPlayExt'))}</button>
            <button class="btn btn-tiny btn-ghost" data-action="series-ep-preview" data-id="${esc(ep.id)}">${esc(tr('detailBtnPreview'))}</button>
            <button class="btn btn-tiny btn-ghost" data-action="series-ep-detail" data-id="${esc(ep.id)}">${esc(tr('seriesBtnDetail'))}</button>
          </div>
        </div>`;
      }).join('');
      return `<section class="series-season">
        <h3 class="series-season-title">${esc(heading)} <span style="font-weight:500;color:var(--muted);font-size:11.5px">(${eps.length})</span></h3>
        <div class="episode-list">${rowsHtml}</div>
      </section>`;
    }).join('');

    return `<div class="modal-backdrop" data-modal="series">
      <div class="modal modal-series" role="dialog" aria-modal="true" aria-label="${esc(title)}">
        <div class="modal-scroll" id="series-scroll">
          <button class="modal-close" data-action="close-series" title="${esc(tr('closeEscTitle'))}" aria-label="${esc(tr('detailCloseAria'))}">✕</button>
          <div class="series-head">
            <div class="series-poster">
              ${placeholderHtml(rep)}
              ${url ? `<img src="${esc(url)}" alt="${esc(title)}">` : ''}
            </div>
            <div class="series-info">
              <h2>📺 ${esc(title)}</h2>
              <div class="series-submeta">
                ${rating ? `<span style="color:var(--amber-2);font-weight:700">${esc(rating)}</span>` : ''}
                ${year ? `<span>${esc(year)}</span>` : ''}
                <span>${esc(countText)}</span>
                <span>${esc(tr('seriesSubProgress', { ready: readyCount, total: episodes.length }))}</span>
                ${genres ? `<span>${esc(genres)}</span>` : ''}
              </div>
              ${meta.intro ? `<p class="series-intro">${esc(meta.intro)}</p>` : ''}
              <div class="series-actions">
                <button class="btn btn-small btn-ghost" data-action="series-rematch" data-series-key="${esc(seriesKey)}">${esc(tr('seriesBtnRematch'))}</button>
                <button class="btn btn-small btn-ghost" data-action="series-scrape-all" data-series-key="${esc(seriesKey)}">${esc(tr('seriesBtnScrapeAll'))}</button>
                <button class="btn btn-small btn-accent" data-action="series-align-all" data-series-key="${esc(seriesKey)}">${esc(tr('seriesBtnAlignAll'))}</button>
              </div>
            </div>
          </div>
          <div class="series-body">
            ${seasonsHtml}
          </div>
        </div>
      </div>
    </div>`;
  }

  // ---------------- What's New modal (SnapStage-style startup & persistent reopen)
  async function openWhatsNew({ fromStartup = false, stateData = null } = {}) {
    try {
      const data = stateData || await invoke('whatsNew:state', currentUiLang());
      if (!data) return;
      state.whatsNew = {
        version: data.version || (state.config && state.config.version) || '1.3.0',
        alwaysShow: Boolean(data.alwaysShowWhatsNew),
        notes: Array.isArray(data.notes) ? data.notes : [],
        fromStartup: Boolean(fromStartup),
      };
      renderModals({ keepScroll: true });
    } catch (err) {
      if (!fromStartup) showToast((err && err.message) || tr('toastWhatsNewLoadFail'), 'error');
    }
  }

  async function closeWhatsNew({ acknowledge = true } = {}) {
    const wn = state.whatsNew;
    if (!wn) return;
    const ackVersion = wn.version;
    state.whatsNew = null;
    renderModals({ keepScroll: true });
    if (acknowledge && ackVersion) {
      try {
        const cfg = await invoke('config:update', { lastSeenWhatsNewVersion: ackVersion });
        if (cfg) state.config = cfg;
      } catch (_) { /* ignore */ }
    }
  }

  function whatsNewHtml() {
    const wn = state.whatsNew;
    if (!wn) return '';
    const notes = wn.notes || [];
    const latest = notes[0] || {
      version: wn.version || '1.3.0',
      date: '',
      headline: `CineVault v${wn.version || '1.3.0'}`,
      subtitle: '',
      highlights: [],
    };
    const history = notes.slice(1);
    const cardsHtml = (latest.highlights || []).map((h) => `
      <div class="wn-card">
        <div class="wn-card-head"><span class="wn-card-ico">${esc(h.icon || '✦')}</span><span class="wn-card-title">${esc(h.title || '')}</span></div>
        <div class="wn-card-desc">${esc(h.summary || '')}</div>
      </div>`).join('');
    const historyHtml = history.length ? `
      <details class="wn-history">
        <summary>${esc(tr('whatsNewHistoryToggle', { count: history.length }))}</summary>
        ${history.map((h) => `
          <div class="wn-hist-item">
            <div class="wn-hist-head"><span>v${esc(h.version)} · ${esc(h.headline || '')}</span><span style="color:var(--faint);font-weight:400">${esc(h.date || '')}</span></div>
            <div class="wn-hist-sub">${esc(h.subtitle || '')}</div>
            ${(h.highlights || []).length ? `<ul class="wn-hist-list">${h.highlights.map((x) => `<li><b>${esc(x.title || '')}</b>: ${esc(x.summary || '')}</li>`).join('')}</ul>` : ''}
          </div>`).join('')}
      </details>` : '';
    return `<div class="modal-backdrop" data-modal="whatsnew" style="z-index:170">
      <div class="modal modal-whatsnew" id="whats-new-modal" role="dialog" aria-modal="true" aria-label="${esc(tr('whatsNewTitle'))}">
        <div class="modal-scroll">
          <button class="modal-close" id="btn-whatsnew-close" data-action="whatsnew-close" title="${esc(tr('closeEscTitle'))}" aria-label="${esc(tr('closeLabel'))}">✕</button>
          <div class="wn-wrap">
            <div class="wn-head">
              <div class="wn-ver-pill">✨ v${esc(latest.version || wn.version)} · ${esc(tr('whatsNewBadge'))}${latest.date ? ` · ${esc(latest.date)}` : ''}</div>
              <h2>${esc(latest.headline || tr('whatsNewTitle'))}</h2>
              ${latest.subtitle ? `<p>${esc(latest.subtitle)}</p>` : ''}
            </div>
            <div class="wn-cards">${cardsHtml}</div>
            ${historyHtml}
            <div class="wn-foot">
              <label class="wn-toggle">
                <input type="checkbox" id="wn-always-show" data-action="whatsnew-toggle-always" ${wn.alwaysShow ? 'checked' : ''}>
                <span>${esc(tr('whatsNewAlwaysShow'))}</span>
              </label>
              <div class="wn-actions">
                <button class="btn btn-ghost btn-small" id="btn-whatsnew-check-online" data-action="whatsnew-check-online">⟳ ${esc(tr('whatsNewCheckOnline'))}</button>
                <button class="btn btn-primary" id="btn-whatsnew-ack" data-action="whatsnew-ack">${esc(tr('whatsNewPrimaryBtn'))}</button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>`;
  }
  function setDetailMovie(movie) {
    if (!movie) return;
    state.detailId = movie.id;
    state.detailMovie = movie;
    const idx = state.movies.findIndex((m) => m.id === movie.id);
    if (idx >= 0) state.movies[idx] = movie;
    renderModals({ keepScroll: true });
    renderSidebar(); renderTabs(); renderFilterOptions();
    scheduleRefresh(350);
  }

  // ---------------- clear library (index + poster cache only — NEVER touches disk files)
  function openClearConfirm() {
    if (state.clearConfirm) return;
    state.clearConfirm = true;
    renderModals();
  }
  function closeClearConfirm() {
    state.clearConfirm = false;
    renderModals({ keepScroll: true });
  }
  function clearConfirmHtml() {
    const total = state.movies.length;
    const covers = state.movies.filter((m) => m.meta && m.meta.posterFile).length;
    const active = ['scan', 'scrape', 'align', 'pipeline'].filter((k) => {
      const j = state.jobs[k] || {};
      return j.status === 'running' || j.status === 'paused';
    }).length;
    const statsHtml = active
      ? tr('clearStatsActive', { total, covers, active })
      : tr('clearStatsIdle', { total, covers });
    return `<div class="modal-backdrop" data-modal="clear" style="z-index:160">
      <div class="modal modal-narrow" role="dialog" aria-modal="true" aria-label="${esc(tr('clearModalAria'))}">
        <div class="modal-scroll">
          <button class="modal-close" data-action="clear-cancel" title="${esc(tr('closeEscTitle'))}" aria-label="${esc(tr('closeLabel'))}">✕</button>
          <div class="confirm-card">
            <h2>${esc(tr('clearTitle'))}</h2>
            <div class="confirm-safe">${esc(tr('clearSafe'))}</div>
            <div class="confirm-stats">${statsHtml}</div>
            <label class="checkbox-row"><input type="checkbox" id="clear-folders-check" autocomplete="off"> <span>${esc(tr('clearFoldersLabel'))}</span></label>
            <p class="hint" style="margin:0 0 14px">${tr('clearSafeSub')}</p>
            <div class="confirm-actions">
              <button class="btn btn-ghost" data-action="clear-cancel">${esc(tr('clearCancel'))}</button>
              <button class="btn btn-danger" data-action="clear-confirm">${esc(tr('clearConfirm'))}</button>
            </div>
          </div>
        </div>
      </div>
    </div>`;
  }
  async function doClearLibrary(btn) {
    const chk = $('#clear-folders-check');
    const clearFolders = Boolean(chk && chk.checked);
    await withBtnBusy(btn, async () => {
      const res = await invoke('library:clear', { clearFolders });
      for (const t of Object.keys(state._doneTimers)) clearTimeout(state._doneTimers[t]);
      state._doneTimers = {};
      for (const t of Object.keys(state.jobs)) state.jobs[t] = { status: 'idle' };
      state.scanNotice = null;
      state.aiSemantic = null;
      state._aiSearchToken = (state._aiSearchToken || 0) + 1;
      state.detailId = null; state.detailMovie = null; state.detailExpanded = false;
      state.seriesKey = null; state.seriesReturnKey = null;
      closeRematchSilent();
      cleanupPreviewBlob(); state.preview = null;
      state.clearConfirm = false;
      if (res && res.config) state.config = res.config;
      renderModals();
      renderScanNotice();
      await refreshLibrary();
      renderAll();
      showToast(tr('toastClearedLib', {
        movies: (res && res.removedMovies) || 0,
        covers: (res && res.removedCovers) || 0,
        folders: clearFolders ? tr('toastClearedFoldersPart') : '',
      }), 'success', 5600);
    });
  }

  function subMetricsHtml(s) {
    const score = Number(s.score) || 0;
    const reliable = (s.segments || []).filter((x) => x.reliable);
    const samp = s.sampling || null;
    let modeLabel = '—';
    if (s.matchMode === 'subtitle-only' || (samp && samp.mode === 'subtitle-only')) modeLabel = tr('subModeFast');
    else if (samp && samp.mode === 'fast-seek') modeLabel = tr('subModeFastSeek', { sec: Math.round(samp.extractedSec || 0) });
    else if (samp && samp.fallback) modeLabel = tr('subModeFallback');
    else if (samp && samp.mode === 'full') modeLabel = tr('subModeFull');
    const items = [
      { k: tr('subMetricScore'), v: score ? score.toFixed(3) : '—', cls: score >= 0.5 ? 'good' : (score >= 0.18 ? 'warn' : (score ? 'bad' : '')) },
      { k: tr('subMetricOffset'), v: s.matchMode === 'subtitle-only' ? tr('subMetricNotAligned') : `${fmtSigned(Number(s.offsetSec) || 0, 2)}s`, cls: s.status === 'aligned' ? 'good' : (Math.abs(Number(s.offsetSec) || 0) > 0.35 ? 'warn' : '') },
      { k: tr('subMetricFps'), v: s.matchMode === 'subtitle-only' ? tr('subMetricNotAligned') : (s.driftDetected ? `× ${Number(s.scale).toFixed(5)}` : tr('subMetricFpsNone')), cls: s.driftDetected ? 'warn' : '' },
      { k: tr('subMetricManual'), v: `${fmtSigned(Number(s.manualOffsetSec) || 0, 2)}s`, cls: Math.abs(Number(s.manualOffsetSec) || 0) > 0.001 ? 'warn' : '' },
      { k: tr('subMetricSampling'), v: modeLabel, cls: samp && samp.mode === 'fast-seek' ? 'good' : '' },
      { k: tr('subMetricSeg'), v: s.matchMode === 'subtitle-only' ? (s.durationCheck && s.durationCheck.ok ? tr('subMetricDurOk') : tr('subMetricNotAligned')) : (s.torn ? tr('subMetricTorn') : (reliable.length >= 2 ? tr('subMetricSpread', { sec: Number(s.spreadSec || 0).toFixed(2) }) : tr('subMetricLowSample'))), cls: s.torn ? 'bad' : (s.matchMode === 'subtitle-only' && s.durationCheck && s.durationCheck.ok ? 'good' : '') },
      { k: tr('subMetricCues'), v: tr('subMetricCuesCount', { n: Number(s.cuesCount) || 0 }), cls: '' },
      { k: tr('subMetricMovieDur'), v: fmtDurClock(s.durationSec || 0), cls: '' },
      { k: tr('subMetricSubEnd'), v: fmtDurClock(s.subEndSec || 0), cls: '' },
      { k: tr('subMetricEncoding'), v: s.encoding ? String(s.encoding).toUpperCase() : '—', cls: '' },
      { k: tr('subMetricSource'), v: providerLabel(s.source), cls: '' },
    ];
    return `<div class="metric-grid">${items.map((it) => `<div class="metric"><div class="m-k">${esc(it.k)}</div><div class="m-v ${it.cls}">${esc(it.v)}</div></div>`).join('')}</div>`;
  }

  function segmentsHtml(s) {
    if (!Array.isArray(s.segments) || !s.segments.length) return '';
    const rows = s.segments.map((seg, idx) => {
      const cls = seg.insufficient ? 'na' : (seg.reliable ? 'ok' : 'bad');
      const txt = seg.insufficient ? tr('subMetricLowSample') : (seg.reliable ? tr('segReliable') : tr('segBad'));
      const segLbl = idx === 0 ? tr('segBegin') : (idx === 1 ? tr('segMid') : (idx === 2 ? tr('segEnd') : (seg.label || '')));
      return `<tr>
        <td>${esc(segLbl)}</td>
        <td>${Number(seg.startSec).toFixed(1)}–${Number(seg.endSec).toFixed(1)}s</td>
        <td>${fmtSigned(Number(seg.lagSec) || 0, 3)}s</td>
        <td>${Number(seg.score || 0).toFixed(3)}</td>
        <td>${Number(seg.activeTicks) || 0}</td>
        <td><span class="seg-badge ${cls}">${esc(txt)}</span></td>
      </tr>`;
    }).join('');
    return `<div class="seg-wrap"><table class="seg-table">
      <thead><tr><th>${esc(tr('segColSeg'))}</th><th>${esc(tr('segColRange'))}</th><th>${esc(tr('segColOffset'))}</th><th>${esc(tr('segColCorr'))}</th><th>${esc(tr('segColFrames'))}</th><th>${esc(tr('segColVerdict'))}</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>`;
  }

  function candidatesHtml(m, s) {
    const total = Array.isArray(s.candidates) ? s.candidates.length : 0;
    const info = s.searchInfo;
    const searchLine = info
      ? `<div class="cand-note" style="border-style:solid;background:rgba(255,255,255,.02)">${tr('candSearchLine', {
        queries: esc((info.queries || []).join(' / ') || '—'),
        cid: info.localCid ? `${esc(tr('candCidPrefix'))}<span class="mono">${esc(String(info.localCid).slice(0, 16))}…</span>` : '',
        total: info.totalFound || 0,
        errors: (info.errors || []).length ? ` · <span style="color:#ffb3b9">${esc(info.errors.join('; '))}</span>` : '',
      })}</div>`
      : '';
    if (!total) {
      return `${searchLine}<div class="cand-note">${esc(tr('candEmptyNote'))}</div>`;
    }
    const rows = s.candidates.slice(0, 24).map((c, i) => {
      const selected = s.candidateKey && c.key === s.candidateKey;
      const badges = [];
      if (c.hashMatch) badges.push(`<span class="badge hash">${esc(tr('candHashBadge'))}</span>`);
      if (c.provider === 'assrt') badges.push('<span class="badge assrt">ASSRT</span>');
      if (c.languageText && /简|中英|双语/.test(c.languageText)) badges.push(`<span class="badge simp">${esc(c.languageText)}</span>`);
      return `<div class="cand-row ${selected ? 'selected' : ''}">
        <div class="cand-rank">${i + 1}</div>
        <div class="cand-main">
          <div class="cand-title" title="${esc(c.label || c.simpleName || c.name)}">${selected ? '● ' : ''}${esc(c.label || c.simpleName || c.name || tr('candUnnamed'))}</div>
          <div class="cand-meta">
            ${badges.join('')}
            <span>${esc(c.languageText || tr('candLangUnknown'))}</span>
            <span>${esc(tr('candDurLabel', { dur: fmtDurCn(c.durationSec) }))}</span>
            <span>${esc(String(c.ext || '').toUpperCase())}</span>
            <span>${esc(providerLabel(c.provider))}</span>
            <span>${esc(tr('candScoreLabel', { score: Number(c.score || 0).toFixed(1) }))}</span>
          </div>
        </div>
        <button class="btn btn-tiny ${selected ? 'btn-ghost' : 'btn-accent'}" data-action="cand-apply" data-key="${esc(c.key)}">${esc(selected ? tr('candRealignBtn') : tr('candApplyBtn'))}</button>
      </div>`;
    }).join('');
    return `${searchLine}<div class="cand-list" id="cand-list">${rows}</div>${total > 24 ? `<div class="cand-note">${esc(tr('candMoreNote', { total }))}</div>` : ''}`;
  }

  function latinOnly(s) {
    const t = String(s || '').trim();
    return Boolean(t) && /[A-Za-z]{2,}/.test(t) && !/[\u3400-\u9fff]/.test(t);
  }

  function aiSubCheckHtml(sub, active) {
    const chk = sub && sub.aiCheck;
    const aiOn = Boolean(state.ai && state.ai.enabled);
    const labelMap = {
      ok: tr('aiChkOk'),
      machine: tr('aiChkMachine'),
      wrong_language: tr('aiChkWrongLang'),
      mismatch: tr('aiChkMismatch'),
    };
    const label = labelMap[chk && chk.verdict] || tr('aiChkDone');
    const result = chk
      ? `<div class="ai-check-head"><b>${esc(label)}</b></div>
        <div style="margin-top:4px">${esc(chk.summary || '')}</div>
        ${(chk.issues || []).length ? `<ul>${chk.issues.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
        <div class="src-note">${esc(tr('aiChkLinesAt', { n: Number(chk.linesChecked) || 0, time: fmtDateTime(chk.checkedAt) }))}</div>`
      : `<div style="margin-top:4px">${esc(aiOn ? tr('aiChkUncheckedHint') : tr('aiChkDisabledHint'))}</div>`;
    return `<div class="ai-check-card" id="ai-check-card">
      <div class="ai-check-head"><b>${esc(tr('aiChkTitle'))}</b><button class="btn btn-tiny ${active ? 'btn-accent' : 'btn-ghost'}" data-action="ai-subtitle-check" ${active ? '' : 'disabled'} title="${esc(active ? tr('aiChkBtnTitle') : tr('aiChkNoSubTitle'))}">${esc(chk ? tr('aiChkBtnRetest') : tr('aiChkBtnRun'))}</button></div>
      ${result}
    </div>`;
  }

  function coveragePanelHtml(m) {
    const sub = m.sub || {};
    const streams = Array.isArray(m.subtitleStreams) ? m.subtitleStreams : [];
    const wrongEmb = wrongEmbeddedTracksOf(m);
    const externals = Array.isArray(sub.externalSubtitles) ? sub.externalSubtitles : [];
    const wrongExtCount = externals.filter((e) => e && e.path !== sub.activePath && !langMatchesTarget(e.langCode)).length;
    const active = Boolean(sub.activePath);
    const isMask = Boolean(sub.isOpaqueMask);
    const safety = state.detailRemuxSafety;
    const hasBackup = Boolean((safety && safety.hasBackup) || m.remuxBackupPath);
    const remuxAllowed = Boolean(!safety || safety.ok);
    const remuxReason = safety && !safety.ok && safety.reasons && safety.reasons.length ? safety.reasons.join('; ') : '';
    const tgt = targetSubLang();

    const warnHtml = wrongEmb.length
      ? `<div class="coverage-warn">⚠ ${esc(tr('coverageWrongEmbWarn', {
        target: subLangDisplay(tgt),
        tracks: wrongEmb.map((s) => `#${s.subIndex} ${subLangDisplay(s.langCode)} (${s.codec || 'sub'})`).join(', '),
      }))}</div>`
      : '';

    const embHtml = streams.length
      ? `<div class="track-list">${streams.map((s) => {
        const isTarget = langMatchesTarget(s.langCode, tgt, { acceptUnspecifiedChinese: true });
        const isWrong = s.langCode && s.langCode !== 'und' && !isTarget;
        const rowCls = isWrong ? 'wrong-lang' : (isTarget ? 'target-lang' : '');
        const flags = [];
        if (s.isDefault || s.default) flags.push('<span class="track-badge">default</span>');
        if (s.isForced || s.forced) flags.push('<span class="track-badge warn">forced</span>');
        if (s.isBitmap) flags.push(`<span class="track-badge bitmap">${esc(tr('coverageTrackBitmap'))}</span>`);
        else flags.push(`<span class="track-badge">${esc(tr('coverageTrackText'))}</span>`);
        const btns = s.isBitmap
          ? `<span style="font-size:11px;color:#d6c0ff">${esc(tr('bitmapTrackHint'))}</span>`
          : `<button class="btn btn-tiny btn-ghost" data-action="extract-embedded" data-sub-index="${s.subIndex}">${esc(tr('btnExtractTrack'))}</button>
             <button class="btn btn-tiny btn-accent" data-action="extract-embedded-t2s" data-sub-index="${s.subIndex}">${esc(tr('btnExtractT2S'))}</button>`;
        return `<div class="track-row ${rowCls}">
          <span class="track-badge ${isWrong ? 'warn' : (isTarget ? 'ok' : '')}">#${s.subIndex} ${esc(subLangDisplay(s.langCode))}</span>
          <span class="t-main">${esc(s.title || s.rawLang || s.langCode || 'und')} <span class="mono" style="color:var(--faint)">(${esc(s.codec || 'sub')})</span></span>
          ${flags.join('')}
          ${btns}
        </div>`;
      }).join('')}</div>`
      : `<div style="font-size:12px;color:var(--faint)">${esc(tr('coverageNoEmbedded'))}</div>`;

    const extHtml = externals.length
      ? `<div class="track-list">${externals.map((e) => {
        const isAct = sub.activePath && e.path === sub.activePath;
        const ok = langMatchesTarget(e.langCode, tgt);
        const name = String(e.path || '').split(/[\\/]/).pop();
        return `<div class="track-row ${ok ? 'target-lang' : 'wrong-lang'}">
          <span class="track-badge ${ok ? 'ok' : 'warn'}">${esc(subLangDisplay(e.langCode))}</span>
          <span class="t-main mono" title="${esc(e.path)}">${esc(name)}</span>
          ${isAct ? `<span class="track-badge ok">${esc(tr('coverageExtActive'))}</span>` : ''}
        </div>`;
      }).join('')}</div>`
      : `<div style="font-size:12px;color:var(--faint)">${esc(tr('coverageNoExt'))}</div>`;

    const curAiMode = state.aiSubTranslateMode || 'target-only';
    return `<section class="panel" id="coverage-panel">
      <div class="panel-head">
        <div class="panel-title">${esc(tr('coverageTitle'))}</div>
        <span class="track-badge ok">${esc(tr('coverageZeroLeakBadge'))}${sub.usedDefaultTag ? esc(tr('coverageDefaultTag')) : ''}${isMask ? esc(tr('coverageMaskTag')) : ''}</span>
      </div>
      ${warnHtml}
      <div class="coverage-section">
        <h4>${esc(tr('coverageEmbeddedHeading'))} (${streams.length})</h4>
        ${embHtml}
      </div>
      <div class="coverage-section">
        <h4>${esc(tr('coverageExternalHeading'))} (${externals.length})</h4>
        ${extHtml}
      </div>
      <div class="coverage-actions">
        <button class="btn btn-tiny btn-ghost" data-action="disable-wrong-externals" ${wrongExtCount ? '' : 'disabled'} title="${esc(tr('btnDisableWrongExtTitle'))}">${esc(tr('btnDisableWrongExt'))}${wrongExtCount ? ` (${wrongExtCount})` : ''}</button>
        <button class="btn btn-tiny btn-ghost" data-action="convert-t2s" ${active ? '' : 'disabled'} title="${esc(tr('btnConvertT2S'))}">${esc(tr('btnConvertT2S'))}</button>
        <button class="btn btn-tiny ${isMask ? 'btn-accent' : 'btn-ghost'}" data-action="toggle-opaque-mask" data-enable="${isMask ? '0' : '1'}" ${active ? '' : 'disabled'} title="${esc(tr('btnOpaqueMaskOn'))}">${esc(isMask ? tr('btnOpaqueMaskDisable') : tr('btnOpaqueMaskOn'))}</button>
      </div>
      <div class="remux-box">
        <div class="remux-head">${esc(tr('remuxBoxTitle'))}</div>
        <div class="remux-hint">${esc(remuxAllowed ? tr('remuxBoxHintOk') : tr('remuxBoxHintBlocked', { reason: remuxReason }))}</div>
        <div class="coverage-actions" style="margin-top:8px">
          <button class="btn btn-tiny btn-ghost" data-action="remux-strip" ${remuxAllowed && streams.length ? '' : 'disabled'}>${esc(tr('btnRemuxStrip'))}</button>
          <button class="btn btn-tiny btn-accent" data-action="remux-replace" ${remuxAllowed && active ? '' : 'disabled'}>${esc(tr('btnRemuxReplace'))}</button>
          <button class="btn btn-tiny btn-danger" data-action="remux-restore" ${hasBackup ? '' : 'disabled'}>${esc(tr('btnRemuxRestore'))}</button>
        </div>
      </div>
      <div class="ai-sub-translate-row">
        <button class="btn btn-tiny btn-ghost" data-action="subtitle-search-foreign">${esc(tr('btnSearchForeign'))}</button>
        <select id="ai-sub-translate-mode" class="select" data-action="ai-sub-mode" style="padding:4px 26px 4px 8px;font-size:11.5px">
          <option value="target-only" ${curAiMode === 'target-only' ? 'selected' : ''}>${esc(tr('aiSubModeTargetOnly'))}</option>
          <option value="bilingual" ${curAiMode === 'bilingual' ? 'selected' : ''}>${esc(tr('aiSubModeBilingual'))}</option>
        </select>
        <button class="btn btn-tiny btn-primary" data-action="subtitle-ai-translate" ${active ? '' : 'disabled'} title="${esc(tr('btnAiTranslateSubTitle'))}">${esc(tr('btnAiTranslateSub'))}</button>
      </div>
    </section>`;
  }

  function detailHtml(m) {
    const title = movieTitle(m);
    const orig = (m.meta && m.meta.originalTitle) || '';
    const sub = m.sub || { status: 'none', logs: [] };
    const st = subStatusOf(m);
    const sm = statusMeta(st);
    const scraped = isScraped(m);
    const year = movieYear(m);
    const url = posterUrl(m);
    const meta = m.meta || {};
    const ratingHtml = meta.rating
      ? `<span class="detail-rating">★ ${Number(meta.rating).toFixed(1)}<small>${meta.ratingCount ? esc(tr('detailRatingVotes', { count: fmtCount(meta.ratingCount) })) : ' / 10'}</small></span>`
      : '';
    const chips = [];
    if (meta.manual) chips.push(`<span class="kicker-chip manual">${esc(tr('detailChipManual'))}</span>`);
    if (meta.matchedBy === 'douban' || meta.source === 'douban') chips.push(`<span class="kicker-chip src-douban">${esc(tr('detailChipDouban'))}</span>`);
    if (meta.matchedBy === 'tmdb' || meta.source === 'tmdb') chips.push(`<span class="kicker-chip src-tmdb">${esc(tr('detailChipTmdb'))}</span>`);
    if (meta.matchedBy === 'imdb' || meta.source === 'imdb') chips.push(`<span class="kicker-chip src-imdb">${esc(tr('detailChipImdb'))}${meta.translatedByAi ? esc(tr('detailChipImdbAi')) : ''}</span>`);
    if (meta.aiGuessed) chips.push(`<span class="kicker-chip">${esc(tr('detailChipAiGuessed'))}</span>`);
    if (!scraped) chips.push(`<span class="kicker-chip">${esc(tr('detailChipUnscraped'))}</span>`);
    else if (meta.confidence && Number(meta.confidence) < 0.97 && !meta.manual) chips.push(`<span class="kicker-chip">${esc(tr('detailChipConfidence', { pct: Math.round(Number(meta.confidence) * 100) }))}</span>`);
    if (year) chips.push(`<span class="kicker-chip">${esc(year)}</span>`);
    for (const c of (meta.countries || []).slice(0, 3)) chips.push(`<span class="kicker-chip">${esc(c)}</span>`);
    if (meta.durations) chips.push(`<span class="kicker-chip">${esc(meta.durations)}</span>`);
    const genreChips = (meta.genres || []).map((g) => `<span class="chip-static">${esc(g)}</span>`).join('');
    const intro = meta.intro || '';
    const introHtml = intro
      ? `<p class="detail-intro ${state.detailExpanded ? 'expanded' : ''}">${esc(intro)}</p>${intro.length > 150 ? `<button class="intro-toggle" data-action="toggle-intro">${esc(state.detailExpanded ? tr('detailIntroCollapse') : tr('detailIntroExpand'))}</button>` : ''}`
      : (scraped ? '' : `<p class="hint" style="margin-top:12px">${esc(tr('detailNoIntroHint'))}</p>`);
    const people = [];
    if (meta.directors && meta.directors.length) people.push(`<div class="people-line"><b>${esc(tr('detailDirector'))}</b>　${esc(meta.directors.slice(0, 4).join(' / '))}</div>`);
    if (meta.actors && meta.actors.length) people.push(`<div class="people-line"><b>${esc(tr('detailActors'))}</b>　${esc(meta.actors.slice(0, 8).join(' / '))}</div>`);
    if (meta.aka && meta.aka.length) people.push(`<div class="people-line"><b>${esc(tr('detailAka'))}</b>　${esc(meta.aka.slice(0, 4).join(' / '))}</div>`);
    const facts = [
      `<span class="fact">${esc(tr('detailFactSize'))} <b>${esc(fmtBytes(m.size))}</b></span>`,
      `<span class="fact">${esc(tr('detailFactDur'))} <b>${esc(fmtDurClock(m.durationSec))}</b></span>`,
      `<span class="fact">${esc(tr('detailFactRes'))} <b>${m.width && m.height ? `${m.width}×${m.height}` : esc(tr('langUnd'))}</b></span>`,
      `<span class="fact">${esc(tr('detailFactCodec'))} <b>${esc([m.videoCodec, m.audioCodec].filter(Boolean).join(' / ') || '—')}</b></span>`,
      `<span class="fact">${esc(tr('detailFactEntry'))} <b>${esc(m.parsed && m.parsed.cleanTitle ? m.parsed.cleanTitle : '—')}${m.parsed && m.parsed.year ? ` (${esc(m.parsed.year)})` : ''}</b></span>`,
    ].join('');
    const active = Boolean(sub.activePath);
    const activeName = active ? String(sub.activePath).split(/[\\/]/).pop() : '';
    const logs = Array.isArray(sub.logs) ? sub.logs : [];
    const logsHtml = logs.length
      ? logs.map((l) => `<div class="log-row"><span class="log-time">${esc(timeHHMMSS(l.at))}</span><span class="log-msg">${esc(l.message || '')}</span></div>`).join('')
      : `<div class="empty-mini">${esc(tr('detailLogsEmpty'))}</div>`;
    const reasons = Array.isArray(sub.reasons) ? sub.reasons : [];
    const reasonsHtml = st === 'mismatch'
      ? `<div class="reasons"><b>${esc(tr('detailMismatchTitle'))}</b>${reasons.length ? `<ul>${reasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}<div style="margin-top:4px">${esc(tr('detailMismatchHint'))}</div></div>`
      : '';
    const embeddedReady = isEmbeddedMatched(m);
    const subFileLine = active
      ? `${esc(tr('detailSubCurrent'))}<b style="color:#e7e9f0">${esc(activeName)}</b>　·　${esc(providerLabel(sub.source))}${sub.hashMatch ? esc(tr('detailSubCidMatch')) : ''}　·　${esc(sub.storage === 'app-data' ? tr('detailSubStorageApp') : tr('detailSubStorageDir'))}<br><span class="mono" style="font-size:10.5px">${esc(sub.activePath)}</span>${sub.origBackupPath ? `<br>${esc(tr('detailSubOrigBackup'))}<span class="mono" style="font-size:10.5px">${esc(sub.origBackupPath)}</span>` : ''}`
      : (embeddedReady ? esc(tr('subEmbeddedReadyNote')) : esc(tr('detailSubNoneDesc')));
    const statusPillBig = embeddedReady ? tr('subMatchedEmbedded') : sm.big;
    const candidateCount = Array.isArray(sub.candidates) ? sub.candidates.length : 0;
    const isImdbMeta = meta.source === 'imdb' || meta.matchedBy === 'imdb';
    const needsTranslate = latinOnly(meta.title) || latinOnly(meta.intro) || Boolean(meta.translatedByAi && isImdbMeta);
    const srcNote = meta.sourceNote
      ? `<div class="src-note">${esc(tr('detailSrcPrefix', { note: meta.sourceNote, ai: meta.translatedByAi ? tr('detailSrcAiDone') : '' }))}</div>`
      : '';

    return `<div class="modal-backdrop" data-modal="detail">
      <div class="modal" role="dialog" aria-modal="true" aria-label="${esc(tr('detailAria', { title }))}">
        <div class="modal-scroll" id="detail-scroll">
          <button class="modal-close" data-action="close-detail" title="${esc(tr('closeEscTitle'))}" aria-label="${esc(tr('detailCloseAria'))}">✕</button>
          <div class="detail-hero">
            <div class="detail-poster">
              <div class="poster">${placeholderHtml(m)}${url ? `<img src="${esc(url)}" alt="${esc(tr('detailPosterAlt', { title }))}">` : ''}</div>
            </div>
            <div class="detail-info">
              <div class="detail-kicker">${chips.join('')}</div>
              <h1 class="detail-title">${esc(title)}</h1>
              ${orig && orig !== title ? `<div class="detail-subtitle">${esc(orig)}</div>` : ''}
              <div class="detail-meta-row">
                ${ratingHtml}
                ${meta.pubdate ? `<span>${esc(meta.pubdate)}</span>` : ''}
                ${meta.languages ? `<span>${esc(Array.isArray(meta.languages) ? meta.languages.join(' / ') : meta.languages)}</span>` : ''}
              </div>
              ${genreChips ? `<div class="chips">${genreChips}</div>` : ''}
              ${introHtml}
              ${srcNote}
              ${people.join('')}
              <div class="file-facts">${facts}</div>
              <div class="detail-actions">
                <button class="btn btn-primary" data-action="play-external">${esc(tr('detailBtnPlayExt'))}</button>
                <button class="btn btn-ghost" data-action="open-preview">${esc(tr('detailBtnPreview'))}</button>
                <button class="btn btn-ghost" data-action="rematch-open">${esc(tr('detailBtnRematch'))}</button>
                <button class="btn btn-ghost" data-action="open-folder">${esc(tr('detailBtnFolder'))}</button>
              </div>
            </div>
          </div>

          <div class="detail-body">
            <section class="panel" id="sub-panel">
              <div class="panel-head">
                <div class="panel-title">${esc(tr('detailQuickSubTitle'))}</div>
                <div class="panel-actions">
                  <button class="btn btn-tiny btn-ghost" data-action="subtitle-align" title="${esc(tr('subBtnAlignTitle'))}">${esc(tr('subBtnAlign'))}</button>
                  <button class="btn btn-tiny btn-ghost" data-action="subtitle-search" title="${esc(tr('subBtnSearchTitle'))}">${esc(tr('subBtnSearch'))}</button>
                  <button class="btn btn-tiny btn-accent" data-action="subtitle-search-top" title="${esc(tr('subBtnSearchTopTitle'))}">${esc(tr('subBtnSearchTop'))}</button>
                </div>
              </div>
              <div class="sub-hero">
                <span class="status-pill ${sm.pill}"><span class="sp-dot"></span>${esc(statusPillBig)}</span>
                <div class="sub-summary">${esc(sub.summary || (st === 'none' ? tr('subNoneSummary') : ''))}</div>
              </div>
              <div class="sub-file">${subFileLine}</div>
              ${reasonsHtml}
              ${aiSubCheckHtml(sub, active)}
              ${active ? `<div class="manual-row">
                <span class="manual-label">${esc(tr('subManualLabel'))}</span>
                <button class="btn btn-tiny btn-ghost shift" data-action="manual-shift" data-delta="-0.5">−0.5s</button>
                <button class="btn btn-tiny btn-ghost shift" data-action="manual-shift" data-delta="-0.1">−0.1s</button>
                <button class="btn btn-tiny btn-ghost shift" data-action="manual-shift" data-delta="0.1">+0.1s</button>
                <button class="btn btn-tiny btn-ghost shift" data-action="manual-shift" data-delta="0.5">+0.5s</button>
                <span style="font-size:11.5px;color:var(--faint);margin-left:4px">${esc(tr('subManualHint'))}${Math.abs(Number(sub.manualOffsetSec) || 0) > 0.001 ? esc(tr('subManualCum', { val: fmtSigned(Number(sub.manualOffsetSec), 2) })) : ''}</span>
              </div>
              <div class="split-actions">
                <button class="btn btn-tiny btn-ghost" data-action="subtitle-restore" ${sub.origBackupPath ? '' : 'disabled'} title="${esc(sub.origBackupPath ? tr('subRestoreTitle') : tr('subRestoreDisabledTitle'))}">${esc(tr('subRestoreBtn'))}</button>
                <span style="font-size:11.5px;color:var(--faint)">${sub.backupPath ? esc(tr('subBackupFile', { file: String(sub.backupPath).split(/[\\/]/).pop() })) : ''}</span>
                <span class="spacer"></span>
                <span style="font-size:11.5px;color:var(--faint)">${esc(tr('subAlgoFooter'))}</span>
              </div>` : ''}
            </section>

            ${candidateCount ? `<section class="panel">
              <div class="panel-head">
                <div class="panel-title">${esc(tr('candPanelTitle'))} <span style="font-weight:500;color:var(--faint);font-size:12px">${esc(tr('candFoundCount', { n: candidateCount }))}</span></div>
                <div class="panel-actions">
                  <button class="btn btn-tiny btn-ghost" data-action="open-subhd">${esc(tr('candSearchSubhdBtn', { q: meta.title || (m.parsed && m.parsed.cleanTitle) || '' }))}</button>
                </div>
              </div>
              ${candidatesHtml(m, sub)}
            </section>` : ''}

            <details class="detail-advanced">
              <summary>
                <span>⚙ ${esc(tr('detailAdvancedTitle'))}</span>
                <span class="adv-sub">${esc(tr('detailAdvancedHint'))}</span>
                <span class="adv-caret">▾</span>
              </summary>
              <div class="detail-advanced-body">
                <div class="detail-actions" style="margin-top:0">
                  <button class="btn btn-tiny btn-ghost" data-action="subhd">${esc(tr('detailBtnSubhd'))}</button>
                  ${meta.detailUrl ? `<button class="btn btn-tiny btn-ghost" data-action="open-douban">${esc(isImdbMeta ? tr('detailBtnImdb') : tr('detailBtnDouban'))}</button>` : ''}
                  <button class="btn btn-tiny btn-ghost" data-action="ai-guess" title="${esc(tr('detailBtnAiGuessTitle'))}">${esc(tr('detailBtnAiGuess'))}</button>
                  ${needsTranslate ? `<button class="btn btn-tiny btn-ghost" data-action="ai-translate" title="${esc(tr('detailBtnAiTranslateTitle'))}">${esc(meta.translatedByAi ? tr('detailBtnAiRetranslate') : tr('detailBtnAiTranslate'))}</button>` : ''}
                </div>
                ${coveragePanelHtml(m)}
                ${(st !== 'none' || active) ? `<section class="panel">${subMetricsHtml(sub)}${segmentsHtml(sub)}</section>` : ''}
                ${!candidateCount ? `<section class="panel">
                  <div class="panel-head">
                    <div class="panel-title">${esc(tr('candPanelTitle'))}</div>
                    <div class="panel-actions">
                      <button class="btn btn-tiny btn-ghost" data-action="open-subhd">${esc(tr('candSearchSubhdBtn', { q: meta.title || (m.parsed && m.parsed.cleanTitle) || '' }))}</button>
                    </div>
                  </div>
                  ${candidatesHtml(m, sub)}
                </section>` : ''}
                <section class="panel">
                  <div class="panel-head"><div class="panel-title">${esc(tr('detailLogsTitle'))}</div><span style="font-size:11.5px;color:var(--faint)">${esc(tr('detailLogsHint', { n: Math.min(logs.length, 50) }))}</span></div>
                  <div class="logs">${logsHtml}</div>
                </section>
                <section class="panel">
                  <div class="panel-head"><div class="panel-title">${esc(tr('detailFileTitle'))}</div>
                    <div class="panel-actions"><button class="btn btn-tiny btn-ghost" data-action="open-folder">${esc(tr('detailShowInFolder'))}</button></div>
                  </div>
                  <div class="info-grid">
                    <div class="k">${esc(tr('detailKeyPath'))}</div><div class="v"><span class="mono">${esc(m.path)}</span></div>
                    <div class="k">${esc(tr('detailKeyOrigName'))}</div><div class="v">${esc(m.filename)} <span style="color:var(--faint)">${esc(tr('detailOrigNameKeep'))}</span></div>
                    <div class="k">${esc(tr('detailKeyCleanTitle'))}</div><div class="v">${esc((m.parsed && m.parsed.cleanTitle) || '—')}${m.parsed && m.parsed.year ? esc(tr('detailYearTag', { year: m.parsed.year })) : esc(tr('detailYearUnknownTag'))}${m.parsed && m.parsed.isChinese ? esc(tr('detailChineseTitleTag')) : ''}</div>
                    <div class="k">${esc(tr('detailKeyQueries'))}</div><div class="v">${esc(((m.parsed && m.parsed.queries) || []).join('  /  ') || '—')}</div>
                    <div class="k">${esc(tr('detailKeyTech'))}</div><div class="v">${m.width && m.height ? `${m.width}×${m.height}` : esc(tr('detailResUnknown'))} · ${esc(tr('detailVideoLabel'))} ${esc(m.videoCodec || '—')} · ${esc(tr('detailAudioLabel'))} ${esc(m.audioCodec || '—')} · ${esc(fmtDurClock(m.durationSec))} · ${esc(fmtBytes(m.size))}${m.scanError ? ` · <span style="color:#ffb9a8">${esc(tr('detailScanErr', { err: m.scanError }))}</span>` : ''}</div>
                    <div class="k">${esc(tr('detailKeyAddedUpdated'))}</div><div class="v">${esc(tr('detailAddedLabel'))} ${esc(fmtDateTime(m.addedAt))} · ${esc(tr('detailUpdatedLabel'))} ${esc(fmtDateTime(m.updatedAt))}${m.lastPlayedAt ? ` · ${esc(tr('detailLastPlayedLabel'))} ${esc(fmtDateTime(m.lastPlayedAt))}` : ''}</div>
                  </div>
                </section>
              </div>
            </details>
          </div>
        </div>
      </div>
    </div>`;
  }

  // ---------------- rematch modal
  function rematchHtml() {
    const rm = state.rematch;
    const movie = (state.detailMovie && state.detailMovie.id === rm.movieId ? state.detailMovie : null)
      || state.movies.find((x) => x.id === rm.movieId) || null;
    const seriesEps = rm.fromSeriesKey ? seriesEpisodesAll(rm.fromSeriesKey) : [];
    const current = seriesEps.length ? seriesTitleOf(seriesEps) : (movie ? movieTitle(movie) : '');
    const modalTitle = rm.isSeries ? tr('rematchSeriesTitle') : tr('rematchTitle');
    return `<div class="modal-backdrop" data-modal="rematch" style="z-index:140">
      <div class="modal modal-narrow" role="dialog" aria-modal="true" aria-label="${esc(tr('rematchAria'))}">
        <div class="modal-scroll">
          <button class="modal-close" data-action="close-rematch" title="${esc(tr('closeEscTitle'))}" aria-label="${esc(tr('rematchCloseAria'))}">✕</button>
          <div class="rematch-head">
            <h2>${esc(modalTitle)}</h2>
            <p>${tr('rematchCurrentDesc', { current: esc(current || '—') })}</p>
            <div class="rematch-search">
              <input class="input" id="rematch-input" type="search" autocomplete="off" spellcheck="false" value="${esc(rm.query)}" placeholder="${esc(tr('rematchPh'))}">
              <button class="btn btn-primary" data-action="rematch-retry">${esc(tr('rematchBtnSearch'))}</button>
            </div>
          </div>
          <div class="rematch-body">
            <div id="rematch-results">${rematchResultsHtml()}</div>
          </div>
        </div>
      </div>
    </div>`;
  }

  function rematchResultsHtml() {
    const rm = state.rematch;
    if (!rm) return '';
    if (rm.loading) return `<div class="rematch-state">${esc(tr('rematchLoading'))}</div>`;
    if (rm.error) return `<div class="rematch-state error">${esc(tr('rematchErrorLine', { err: rm.error }))}<br><button class="btn btn-ghost btn-small" style="margin-top:10px" data-action="rematch-retry">${esc(tr('rematchRetryBtn'))}</button></div>`;
    if (!rm.searched) return `<div class="rematch-state">${esc(tr('rematchIdle'))}</div>`;
    if (!rm.results.length) return `<div class="rematch-state">${esc(tr('rematchEmpty'))}</div>`;
    return `<div class="rematch-list" id="rematch-list">${rm.results.map((c, i) => {
      const metaBits = [];
      if (c.year) metaBits.push(`<span>${esc(c.year)}</span>`);
      if (c.rating) metaBits.push(`<span style="color:#ffd37a">★ ${Number(c.rating).toFixed(1)}${c.ratingCount ? esc(tr('rematchVotes', { count: fmtCount(c.ratingCount) })) : ''}</span>`);
      if (c.cardSubtitle) metaBits.push(`<span>${esc(c.cardSubtitle)}</span>`);
      metaBits.push(`<span>${esc(c.sourceLabel || (c.source === 'douban' ? tr('provDouban') : (c.source === 'imdb' ? 'IMDb' : (c.source === 'tmdb' ? 'TMDB' : tr('rematchUnknownSource')))))}</span>`);
      return `<div class="rematch-row">
        <div class="rematch-thumb">🎬</div>
        <div class="rematch-main">
          <div class="rematch-title">${esc(c.title || tr('rematchUntitled'))}${c.subTitle ? ` <span style="font-weight:400;color:var(--muted)">/ ${esc(c.subTitle)}</span>` : ''}</div>
          <div class="rematch-meta">${metaBits.join('')}</div>
        </div>
        <button class="btn btn-small btn-accent" data-action="rematch-apply" data-index="${i}">${esc(tr('rematchBtnApply'))}</button>
      </div>`;
    }).join('')}</div>`;
  }

  function openRematch(movieId, { fromSeriesKey = null } = {}) {
    const m = (state.detailMovie && state.detailMovie.id === movieId ? state.detailMovie : null)
      || state.movies.find((x) => x.id === movieId) || null;
    if (!m) return;
    const isSeries = Boolean(fromSeriesKey || (m.parsed && m.parsed.isSeries));
    const initQuery = (m.meta && m.meta.title)
      || (m.parsed && (m.parsed.seriesTitle || m.parsed.cleanTitle))
      || '';
    state.rematch = {
      movieId,
      fromSeriesKey: fromSeriesKey || null,
      isSeries,
      query: initQuery,
      results: [],
      loading: false,
      error: '',
      searched: false,
    };
    renderModals({ keepScroll: true });
    const input = $('#rematch-input');
    if (input) { input.focus(); input.select(); }
    doRematchSearch();
  }
  function closeRematchSilent() {
    clearTimeout(state._rematchTimer);
    state._rematchToken += 1;
    state.rematch = null;
  }
  function closeRematch() {
    closeRematchSilent();
    renderModals({ keepScroll: true });
  }
  async function doRematchSearch() {
    const rm = state.rematch;
    if (!rm) return;
    const q = rm.query.trim();
    clearTimeout(state._rematchTimer);
    rm.searched = false; rm.error = ''; rm.results = [];
    if (!q) { rm.loading = false; renderRematchResults(); return; }
    rm.loading = true;
    const token = ++state._rematchToken;
    renderRematchResults();
    try {
      const results = await invoke('rematch:search', rm.movieId, q);
      if (state.rematch !== rm || token !== state._rematchToken) return;
      rm.results = Array.isArray(results) ? results : [];
      rm.searched = true;
    } catch (err) {
      if (state.rematch !== rm || token !== state._rematchToken) return;
      rm.error = (err && err.message) || tr('rematchFailMsg');
      rm.results = [];
      rm.searched = true;
    } finally {
      if (state.rematch === rm && token === state._rematchToken) {
        rm.loading = false;
        renderRematchResults();
      }
    }
  }
  function renderRematchResults() {
    const host = $('#rematch-results');
    if (host) host.innerHTML = rematchResultsHtml();
  }

  // ---------------- preview modal
  function cleanupPreviewBlob() {
    if (state.previewBlobUrl) {
      try { URL.revokeObjectURL(state.previewBlobUrl); } catch (_) { /* ignore */ }
      state.previewBlobUrl = null;
    }
  }
  function previewActiveVtt(p) {
    if (!p || p.subMode === 'off') return '';
    if (p.subMode === 'embedded') {
      return (p.selectedEmbeddedIndex !== null && p.selectedEmbeddedIndex !== undefined)
        ? String((p.embeddedVttCache && p.embeddedVttCache[p.selectedEmbeddedIndex]) || '')
        : '';
    }
    return String(p.vtt || '');
  }
  function previewVttHasCues(vtt) {
    return Boolean(vtt && String(vtt).replace(/^WEBVTT[^\n]*\n?/, '').trim().length > 0);
  }
  function previewToolbarHtml(p) {
    const hasExt = Boolean(p.hasExternalSub);
    const embTracks = Array.isArray(p.embeddedTracks) ? p.embeddedTracks : [];
    const hasEmb = embTracks.length > 0;
    const isOff = p.subMode === 'off';
    const embSelectHtml = (p.subMode === 'embedded' && hasEmb)
      ? `<select id="preview-emb-select" class="select preview-emb-select" aria-label="${esc(tr('previewSubEmbedded'))}">
          ${embTracks.map((t) => {
            const lbl = `#${t.subIndex} ${subLangDisplay(t.langCode)}${t.title ? ` · ${t.title}` : ''}`;
            return `<option value="${t.subIndex}" ${Number(p.selectedEmbeddedIndex) === Number(t.subIndex) ? 'selected' : ''}>${esc(lbl)}</option>`;
          }).join('')}
        </select>`
      : '';
    const maskTallBtn = (!isOff && p.displayStyle === 'mask')
      ? `<button type="button" class="btn btn-tiny ${p.maskTall ? 'btn-accent' : 'btn-ghost'}" data-action="preview-mask-tall">${esc(p.maskTall ? tr('previewMaskTall') : tr('previewMaskNormal'))}</button>`
      : '';
    return `
      <div class="preview-ctrl-group">
        <span class="preview-ctrl-label">${esc(tr('previewSubModeLabel'))}</span>
        <div class="seg-group" role="group" aria-label="${esc(tr('previewSubModeLabel'))}">
          <button type="button" class="seg-btn ${p.subMode === 'off' ? 'active' : ''}" data-action="preview-sub-mode" data-mode="off">${esc(tr('previewSubOff'))}</button>
          <button type="button" class="seg-btn ${p.subMode === 'external' ? 'active' : ''}" data-action="preview-sub-mode" data-mode="external" ${hasExt ? '' : 'disabled'} title="${esc(hasExt ? tr('previewSubExternal') : tr('previewNoExternalSub'))}">${esc(tr('previewSubExternal'))}</button>
          <button type="button" class="seg-btn ${p.subMode === 'embedded' ? 'active' : ''}" data-action="preview-sub-mode" data-mode="embedded" ${hasEmb ? '' : 'disabled'} title="${esc(hasEmb ? tr('previewSubEmbedded') : tr('previewNoEmbeddedSub'))}">${esc(tr('previewSubEmbedded'))}</button>
        </div>
        ${embSelectHtml}
      </div>
      <div class="preview-ctrl-group">
        <span class="preview-ctrl-label">${esc(tr('previewStyleLabel'))}</span>
        <div class="seg-group" role="group" aria-label="${esc(tr('previewStyleLabel'))}">
          <button type="button" class="seg-btn ${!isOff && p.displayStyle === 'mask' ? 'active' : ''}" data-action="preview-style" data-style="mask" ${isOff ? 'disabled' : ''}>${esc(tr('previewStyleMask'))}</button>
          <button type="button" class="seg-btn ${!isOff && p.displayStyle === 'top' ? 'active' : ''}" data-action="preview-style" data-style="top" ${isOff ? 'disabled' : ''}>${esc(tr('previewStyleTop'))}</button>
          <button type="button" class="seg-btn ${!isOff && p.displayStyle === 'normal' ? 'active' : ''}" data-action="preview-style" data-style="normal" ${isOff ? 'disabled' : ''}>${esc(tr('previewStyleNormal'))}</button>
        </div>
        ${maskTallBtn}
      </div>`;
  }
  function previewNoteHtml(p) {
    if (p.loadingEmbedded) return esc(tr('previewEmbeddedLoading'));
    if (p.subMode === 'off') return esc(tr('previewSubOffNotice'));
    if (p.displayStyle === 'top') return esc(tr('previewTopAvoidNotice'));
    const maskExtra = p.displayStyle === 'mask' ? ` <b>${esc(tr('previewOpaqueMaskNote'))}</b>` : '';
    if (p.subMode === 'embedded') {
      return `${esc(tr('previewEmbeddedNote'))}${maskExtra}`;
    }
    return `<b>${esc(tr('previewZeroLeakPrefix'))}</b>${esc(tr('previewZeroLeakNote'))}${maskExtra} ${esc(tr('previewRealtimeNote'))}`;
  }
  function previewHtml() {
    const p = state.preview;
    const m = (state.detailMovie && state.detailMovie.id === p.movieId ? state.detailMovie : null)
      || state.movies.find((x) => x.id === p.movieId) || null;
    const title = (m && movieTitle(m)) || p.title || tr('previewTitle');
    const activeVtt = previewActiveVtt(p);
    const hasSub = previewVttHasCues(activeVtt);
    const hideNative = p.subMode !== 'off' && (p.displayStyle === 'mask' || p.displayStyle === 'top');
    const videoCls = hideNative ? 'preview-opaque-mask preview-hide-native-cue' : '';
    const bandCls = [
      'preview-mask-band',
      'hidden',
      p.displayStyle === 'top' ? 'top-avoid' : '',
      p.displayStyle === 'mask' && p.maskTall ? 'tall' : '',
    ].filter(Boolean).join(' ');
    const headDesc = p.subMode === 'off'
      ? tr('previewSubOffNotice')
      : (p.loadingEmbedded ? tr('previewEmbeddedLoading') : (p.ready ? (hasSub ? tr('previewDescSub') : tr('previewDescNoSub')) : tr('previewDescLoading')));
    return `<div class="modal-backdrop" data-modal="preview" style="z-index:150">
      <div class="modal modal-preview" role="dialog" aria-modal="true" aria-label="${esc(tr('previewTitle'))}">
        <div class="modal-scroll">
          <button class="modal-close" data-action="close-preview" title="${esc(tr('closeEscTitle'))}" aria-label="${esc(tr('previewCloseAria'))}">✕</button>
          <div class="preview-head">
            <h2>▷ ${esc(tr('previewTitle'))} · ${esc(title)}</h2>
            <p id="preview-head-desc">${esc(headDesc)}</p>
          </div>
          <div class="preview-toolbar" id="preview-toolbar">
            ${previewToolbarHtml(p)}
          </div>
          <div class="preview-stage">
            <video id="preview-video" class="${videoCls}" controls playsinline preload="metadata" src="cinevault://asset/video/${encodeURIComponent(p.movieId)}"></video>
            <div id="preview-mask-band" class="${bandCls}" aria-hidden="true"></div>
            <div id="preview-error" class="preview-error hidden">
              <div style="font-size:24px">🎞</div>
              <div><b>${esc(tr('previewErrTitle'))}</b></div>
              <div>${esc(tr('previewErrDesc'))}</div>
            </div>
          </div>
          <div class="preview-note" id="preview-note">
            ${previewNoteHtml(p)}
          </div>
        </div>
      </div>
    </div>`;
  }
  function mountPreviewVideo() {
    const p = state.preview;
    if (!p) return;
    const video = $('#preview-video');
    if (!video) return;
    const errBox = $('#preview-error');
    const maskBand = $('#preview-mask-band');
    let videoHasError = false;
    let cvTrackEl = null;
    if (p.error) { if (errBox) { errBox.classList.remove('hidden'); errBox.innerHTML = `<div>${esc(tr('previewErrRead', { err: p.error }))}</div>`; } }

    const syncMaskBand = () => {
      if (!maskBand) return;
      const cur = state.preview;
      const useBand = Boolean(cur && cur.subMode !== 'off' && (cur.displayStyle === 'mask' || cur.displayStyle === 'top'));
      const vttOk = previewVttHasCues(previewActiveVtt(cur));
      maskBand.classList.toggle('top-avoid', Boolean(cur && cur.displayStyle === 'top'));
      maskBand.classList.toggle('tall', Boolean(cur && cur.displayStyle === 'mask' && cur.maskTall));
      if (!useBand || !cur.ready || !vttOk || cur.error || videoHasError || video.error) {
        maskBand.classList.add('hidden');
        maskBand.textContent = '';
        return;
      }
      let targetTrack = cvTrackEl && cvTrackEl.track ? cvTrackEl.track : null;
      if (!targetTrack && video.textTracks) {
        for (let i = 0; i < video.textTracks.length; i += 1) {
          const tt = video.textTracks[i];
          if (tt && tt.label === 'CineVault Target') { targetTrack = tt; break; }
        }
      }
      const lines = [];
      try {
        const cues = targetTrack && targetTrack.activeCues;
        if (cues && cues.length) {
          for (let i = 0; i < cues.length; i += 1) {
            const raw = cues[i] && typeof cues[i].text === 'string' ? cues[i].text : '';
            const clean = raw.replace(/<[^>]+>/g, '').trim();
            if (clean) lines.push(clean);
          }
        }
      } catch (_) { /* ignore */ }
      if (!lines.length) {
        maskBand.classList.add('hidden');
        maskBand.textContent = '';
      } else {
        maskBand.textContent = lines.join('\n');
        maskBand.classList.remove('hidden');
      }
    };

    const enforceSingleTrack = () => {
      try {
        const cur = state.preview;
        const tracks = video.textTracks;
        if (!tracks) return;
        const subOff = !cur || cur.subMode === 'off';
        const vttOk = !subOff && previewVttHasCues(previewActiveVtt(cur));
        for (let i = 0; i < tracks.length; i += 1) {
          const tt = tracks[i];
          if (!tt) continue;
          if (subOff) {
            tt.mode = 'disabled';
          } else {
            const isOurs = Boolean(cvTrackEl && tt === cvTrackEl.track) || tt.label === 'CineVault Target';
            tt.mode = (vttOk && isOurs) ? 'showing' : 'disabled';
          }
        }
      } catch (_) { /* ignore */ }
    };

    const attachCurrentTrack = () => {
      const cur = state.preview;
      if (cvTrackEl && cvTrackEl.parentNode) {
        try { cvTrackEl.parentNode.removeChild(cvTrackEl); } catch (_) { /* ignore */ }
      }
      cvTrackEl = null;
      cleanupPreviewBlob();
      const hideNative = Boolean(cur && cur.subMode !== 'off' && (cur.displayStyle === 'mask' || cur.displayStyle === 'top'));
      video.classList.toggle('preview-opaque-mask', hideNative);
      video.classList.toggle('preview-hide-native-cue', hideNative);
      const toolbar = $('#preview-toolbar');
      if (toolbar && cur) toolbar.innerHTML = previewToolbarHtml(cur);
      const noteEl = $('#preview-note');
      if (noteEl && cur) noteEl.innerHTML = previewNoteHtml(cur);
      const activeVtt = previewActiveVtt(cur);
      const vttOk = Boolean(cur && cur.subMode !== 'off' && cur.ready && previewVttHasCues(activeVtt));
      const headDesc = $('#preview-head-desc');
      if (headDesc && cur) {
        headDesc.textContent = cur.subMode === 'off'
          ? tr('previewSubOffNotice')
          : (cur.loadingEmbedded ? tr('previewEmbeddedLoading') : (cur.ready ? (vttOk ? tr('previewDescSub') : tr('previewDescNoSub')) : tr('previewDescLoading')));
      }
      if (vttOk) {
        try {
          const blob = new Blob([activeVtt], { type: 'text/vtt' });
          state.previewBlobUrl = URL.createObjectURL(blob);
          const track = document.createElement('track');
          track.kind = 'subtitles';
          track.label = 'CineVault Target';
          track.srclang = (targetSubLang() || 'zh-CN').split('-')[0];
          track.default = true;
          track.src = state.previewBlobUrl;
          video.appendChild(track);
          cvTrackEl = track;
          track.addEventListener('load', () => { enforceSingleTrack(); syncMaskBand(); });
          track.addEventListener('cuechange', syncMaskBand);
          if (track.track && typeof track.track.addEventListener === 'function') {
            track.track.addEventListener('cuechange', syncMaskBand);
          }
        } catch (err) {
          console.error('[CineVault] failed to attach subtitle track', err);
        }
      }
      enforceSingleTrack();
      syncMaskBand();
    };

    state._previewRefresh = attachCurrentTrack;

    video.addEventListener('error', () => {
      videoHasError = true;
      if (errBox) errBox.classList.remove('hidden');
      syncMaskBand();
    });
    video.addEventListener('loadeddata', () => {
      videoHasError = false;
      if (errBox) errBox.classList.add('hidden');
      enforceSingleTrack();
      syncMaskBand();
    });
    video.addEventListener('loadedmetadata', () => { enforceSingleTrack(); syncMaskBand(); });
    video.addEventListener('canplay', () => { enforceSingleTrack(); syncMaskBand(); });
    video.addEventListener('seeked', syncMaskBand);
    video.addEventListener('timeupdate', syncMaskBand);
    video.addEventListener('emptied', syncMaskBand);
    if (video.textTracks && typeof video.textTracks.addEventListener === 'function') {
      video.textTracks.addEventListener('addtrack', () => { enforceSingleTrack(); syncMaskBand(); });
      video.textTracks.addEventListener('change', syncMaskBand);
    }
    attachCurrentTrack();
    try { const pr = video.play(); if (pr && typeof pr.catch === 'function') pr.catch(() => {}); } catch (_) { /* ignore */ }
  }

  async function loadPreviewEmbeddedTrack(subIndex) {
    const p = state.preview;
    if (!p) return;
    const idx = Number(subIndex);
    if (!Number.isFinite(idx)) return;
    p.selectedEmbeddedIndex = idx;
    if (p.embeddedVttCache && p.embeddedVttCache[idx]) {
      p.loadingEmbedded = false;
      if (typeof state._previewRefresh === 'function') state._previewRefresh();
      return;
    }
    p.loadingEmbedded = true;
    if (typeof state._previewRefresh === 'function') state._previewRefresh();
    try {
      const res = await invoke('subtitle:embeddedVtt', p.movieId, idx);
      if (!state.preview || state.preview.movieId !== p.movieId) return;
      const vtt = typeof res === 'string' ? res : (res && typeof res.vtt === 'string' ? res.vtt : '');
      state.preview.embeddedVttCache[idx] = vtt;
      state.preview.loadingEmbedded = false;
      state.preview.ready = true;
      if (typeof state._previewRefresh === 'function') state._previewRefresh();
      const trk = (state.preview.embeddedTracks || []).find((t) => Number(t.subIndex) === idx);
      const name = trk ? `#${trk.subIndex} ${subLangDisplay(trk.langCode)}` : `#${idx}`;
      showToast(tr('previewEmbeddedLoaded', { name }), 'success', 2800);
    } catch (err) {
      if (!state.preview || state.preview.movieId !== p.movieId) return;
      state.preview.loadingEmbedded = false;
      if (typeof state._previewRefresh === 'function') state._previewRefresh();
      showToast(tr('previewEmbeddedFailed', { err: (err && err.message) || tr('unknownErr') }), 'error', 5200);
    }
  }

  async function openPreview(movieId) {
    const m = (state.detailMovie && state.detailMovie.id === movieId ? state.detailMovie : null)
      || state.movies.find((x) => x.id === movieId) || null;
    if (!m) return;
    cleanupPreviewBlob();
    const embeddedTracks = (Array.isArray(m.subtitleStreams) ? m.subtitleStreams : []).filter((s) => s && !s.isBitmap);
    const matchingEmb = matchingEmbeddedTracksOf(m).filter((s) => s && !s.isBitmap);
    const defaultEmb = matchingEmb[0] || embeddedTracks[0] || null;
    const hasExternalSub = Boolean(m.sub && m.sub.activePath);
    const externalSubBad = Boolean(m.sub && (m.sub.status === 'mismatch' || m.sub.langMatchesTarget === false));
    const opaqueMaskOn = Boolean((m.sub && m.sub.isOpaqueMask) || (state.config && state.config.opaqueMaskMode));
    const initialMode = (hasExternalSub && !(externalSubBad && defaultEmb))
      ? 'external'
      : (defaultEmb ? 'embedded' : (hasExternalSub ? 'external' : 'off'));
    state.preview = {
      movieId,
      title: movieTitle(m),
      vtt: '',
      embeddedVttCache: {},
      embeddedTracks,
      selectedEmbeddedIndex: defaultEmb ? defaultEmb.subIndex : null,
      hasExternalSub,
      subMode: initialMode,
      displayStyle: opaqueMaskOn ? 'mask' : 'normal',
      maskTall: false,
      loadingEmbedded: initialMode === 'embedded',
      ready: initialMode === 'off',
      error: '',
    };
    state._previewRefresh = null;
    renderModals({ keepScroll: true });
    if (initialMode === 'external') {
      try {
        const vtt = await invoke('subtitle:vtt', movieId);
        if (!state.preview || state.preview.movieId !== movieId) return;
        state.preview.vtt = typeof vtt === 'string' ? vtt : '';
        state.preview.ready = true;
        if (typeof state._previewRefresh === 'function') state._previewRefresh();
      } catch (err) {
        if (!state.preview || state.preview.movieId !== movieId) return;
        state.preview.ready = true; state.preview.error = (err && err.message) || tr('previewReadSubFail');
        if (typeof state._previewRefresh === 'function') state._previewRefresh();
      }
    } else if (initialMode === 'embedded' && defaultEmb) {
      await loadPreviewEmbeddedTrack(defaultEmb.subIndex);
    }
  }
  function closePreview() {
    cleanupPreviewBlob();
    state.preview = null;
    state._previewRefresh = null;
    renderModals({ keepScroll: true });
  }

  // ---------------- modal actions
  function toastForAlign(movie) {
    const st = subStatusOf(movie);
    const sub = movie.sub || {};
    if (st === 'aligned') showToast(tr('toastAlignAligned', { summary: sub.summary || '' }), 'success', 4200);
    else if (st === 'calibrated') showToast(tr('toastAlignCalibrated', { summary: sub.summary || '' }), 'success', 5200);
    else if (st === 'matched') showToast(tr('toastAlignMatched', { summary: sub.summary || '' }), 'success', 4200);
    else if (st === 'mismatch') showToast(tr('toastAlignMismatch', { reason: (sub.reasons || []).join('; ') || sub.summary || '' }), 'warn', 6000);
    else if (st === 'none') showToast(tr('toastAlignNone', { summary: sub.summary || tr('toastAlignNoneFallback') }), 'warn', 5600);
    else showToast(sub.summary || tr('toastAlignDoneFallback'), 'info', 3600);
  }

  const modalActions = {
    'close-detail': () => closeDetail(),
    'close-series': () => closeSeriesModal(),
    'close-rematch': () => closeRematch(),
    'close-preview': () => closePreview(),
    'toggle-intro': () => { state.detailExpanded = !state.detailExpanded; renderModals({ keepScroll: true }); },
    'open-folder': async () => { if (!state.detailMovie) return; await invoke('shell:showItemInFolder', state.detailMovie.id); },
    'open-subhd': async () => openSubhd(),
    'subhd': async () => openSubhd(),
    'open-douban': async () => {
      const url = state.detailMovie && state.detailMovie.meta && state.detailMovie.meta.detailUrl;
      if (url) await invoke('shell:openExternal', url);
    },
    'play-external': async (btn) => {
      if (!state.detailMovie) return;
      await withBtnBusy(btn, async () => {
        try {
          const res = await invoke('play:external', state.detailMovie.id);
          if (res.subtitleApplied) showToast(tr('toastPlayApplied', { player: res.playerLabel }), 'success', 4200);
          else if (res.subtitlePath) showToast(tr('toastPlayFallback', { player: res.playerLabel }), 'warn', 6200);
          else showToast(tr('toastPlayNoSub', { player: res.playerLabel }), 'info', 3600);
          scheduleRefresh(400);
        } catch (err) {
          showToast(tr('playExternalFailedGuide', { err: (err && err.message) || tr('unknownErr') }), 'error', 7000);
        }
      });
    },
    'open-preview': async () => { if (state.detailMovie) await openPreview(state.detailMovie.id); },
    'series-rematch': async (btn) => {
      const key = (btn && btn.dataset.seriesKey) || state.seriesKey;
      const eps = seriesEpisodesAll(key);
      if (!eps.length) return;
      const rep = eps.find((ep) => ep.meta && ep.meta.posterFile)
        || eps.find((ep) => isScraped(ep))
        || eps[0];
      if (rep) openRematch(rep.id, { fromSeriesKey: key });
    },
    'series-scrape-all': async (btn) => {
      const key = (btn && btn.dataset.seriesKey) || state.seriesKey;
      const eps = seriesEpisodesAll(key);
      if (!eps.length) return;
      if (pipelineBusy()) return;
      await withBtnBusy(btn, async () => {
        showToast(tr('seriesToastScrapeStart', { title: seriesTitleOf(eps), n: eps.length }), 'info', 3600);
        const st = await invoke('scrape:start', { ids: eps.map((e) => e.id), force: true });
        applyJob('scrape', st);
      });
    },
    'series-align-all': async (btn) => {
      const key = (btn && btn.dataset.seriesKey) || state.seriesKey;
      const eps = seriesEpisodesAll(key);
      if (!eps.length) return;
      if (pipelineBusy()) return;
      await withBtnBusy(btn, async () => {
        showToast(tr('seriesToastAlignStart', { title: seriesTitleOf(eps), n: eps.length }), 'info', 3600);
        const st = await invoke('align:startAll', { ids: eps.map((e) => e.id), force: true, mode: currentAlignMode() });
        applyJob('align', st);
      });
    },
    'series-ep-play': async (btn) => {
      const id = btn && btn.dataset.id; if (!id) return;
      await withBtnBusy(btn, async () => {
        try {
          const res = await invoke('play:external', id);
          if (res.subtitleApplied) showToast(tr('toastPlayApplied', { player: res.playerLabel }), 'success', 4200);
          else if (res.subtitlePath) showToast(tr('toastPlayFallback', { player: res.playerLabel }), 'warn', 6200);
          else showToast(tr('toastPlayNoSub', { player: res.playerLabel }), 'info', 3600);
          scheduleRefresh(400);
        } catch (err) {
          showToast(tr('playExternalFailedGuide', { err: (err && err.message) || tr('unknownErr') }), 'error', 7000);
        }
      });
    },
    'series-ep-preview': async (btn) => {
      const id = btn && btn.dataset.id; if (!id) return;
      await openPreview(id);
    },
    'series-ep-detail': async (btn) => {
      const id = btn && btn.dataset.id; if (!id) return;
      await openDetail(id, { returnToSeries: state.seriesKey });
    },
    'preview-sub-mode': async (btn) => {
      const p = state.preview; if (!p) return;
      const mode = btn.dataset.mode;
      if (!mode || p.subMode === mode) return;
      if (mode === 'external' && !p.hasExternalSub) return;
      if (mode === 'embedded' && !(p.embeddedTracks && p.embeddedTracks.length)) return;
      p.subMode = mode;
      if (mode === 'off') {
        p.loadingEmbedded = false;
        if (typeof state._previewRefresh === 'function') state._previewRefresh();
        return;
      }
      if (mode === 'external') {
        p.loadingEmbedded = false;
        if (!p.vtt) {
          try {
            const vtt = await invoke('subtitle:vtt', p.movieId);
            if (!state.preview || state.preview.movieId !== p.movieId) return;
            state.preview.vtt = typeof vtt === 'string' ? vtt : '';
            state.preview.ready = true;
          } catch (err) {
            if (!state.preview || state.preview.movieId !== p.movieId) return;
            state.preview.error = (err && err.message) || tr('previewReadSubFail');
          }
        } else {
          p.ready = true;
        }
        if (typeof state._previewRefresh === 'function') state._previewRefresh();
        return;
      }
      if (mode === 'embedded') {
        const idx = p.selectedEmbeddedIndex !== null && p.selectedEmbeddedIndex !== undefined
          ? p.selectedEmbeddedIndex
          : (p.embeddedTracks[0] && p.embeddedTracks[0].subIndex);
        if (idx !== null && idx !== undefined) await loadPreviewEmbeddedTrack(idx);
      }
    },
    'preview-style': (btn) => {
      const p = state.preview; if (!p || p.subMode === 'off') return;
      const style = btn.dataset.style;
      if (!style || p.displayStyle === style) return;
      p.displayStyle = style;
      if (typeof state._previewRefresh === 'function') state._previewRefresh();
    },
    'preview-mask-tall': () => {
      const p = state.preview; if (!p || p.subMode === 'off' || p.displayStyle !== 'mask') return;
      p.maskTall = !p.maskTall;
      if (typeof state._previewRefresh === 'function') state._previewRefresh();
    },
    'rematch-open': async () => { if (state.detailMovie) openRematch(state.detailMovie.id); },
    'rematch-retry': async (btn) => {
      if (!state.rematch) return;
      if (btn && btn.id !== 'rematch-input') { /* button path */ }
      const input = $('#rematch-input');
      if (input) state.rematch.query = input.value;
      doRematchSearch();
    },
    'rematch-apply': async (btn) => {
      const rm = state.rematch;
      if (!rm) return;
      const candidate = rm.results[Number(btn.dataset.index)];
      if (!candidate) return;
      const fromSeriesKey = rm.fromSeriesKey;
      await withBtnBusy(btn, async () => {
        const updated = await invoke('rematch:apply', rm.movieId, candidate);
        closeRematchSilent();
        if (state.detailMovie && state.detailMovie.id === updated.id) {
          setDetailMovie(updated);
        } else {
          const idx = state.movies.findIndex((x) => x.id === updated.id);
          if (idx >= 0) state.movies[idx] = updated;
        }
        if (fromSeriesKey || (updated && updated.parsed && updated.parsed.isSeries)) {
          await refreshLibrary();
          renderModals({ keepScroll: true });
        }
        showToast(tr('toastRematchApplied', { title: updated.meta.title, year: updated.meta.year || tr('cardYearUnknown') }), 'success', 4200);
      });
    },
    'subtitle-align': async (btn) => {
      const m = state.detailMovie; if (!m) return;
      await withBtnBusy(btn, async () => {
        const updated = await invoke('subtitle:align', m.id);
        setDetailMovie(updated);
        toastForAlign(updated);
      });
    },
    'subtitle-search': async (btn) => {
      const m = state.detailMovie; if (!m) return;
      await withBtnBusy(btn, async () => {
        const res = await invoke('subtitle:search', m.id);
        const updated = await invoke('library:get', m.id);
        setDetailMovie(updated);
        if (res.candidates.length) showToast(tr('toastSubSearchFound', { n: res.candidates.length }), 'success', 4600);
        else showToast(tr('toastSubSearchEmpty'), 'warn', 5200);
      });
    },
    'subtitle-search-top': async (btn) => {
      const m = state.detailMovie; if (!m) return;
      await withBtnBusy(btn, async () => {
        const updated = await invoke('subtitle:searchAndApplyTop', m.id);
        setDetailMovie(updated);
        toastForAlign(updated);
      });
    },
    'cand-apply': async (btn) => {
      const m = state.detailMovie; if (!m) return;
      const key = btn.dataset.key;
      await withBtnBusy(btn, async () => {
        const updated = await invoke('subtitle:apply', m.id, key, { alignAfter: true });
        setDetailMovie(updated);
        toastForAlign(updated);
      });
    },
    'manual-shift': async (btn) => {
      const m = state.detailMovie; if (!m) return;
      const delta = Number(btn.dataset.delta);
      await withBtnBusy(btn, async () => {
        const updated = await invoke('subtitle:manualShift', m.id, delta);
        setDetailMovie(updated);
        showToast(tr('toastManualShift', {
          delta: `${delta > 0 ? '+' : ''}${delta}`,
          cum: fmtSigned(Number(updated.sub.manualOffsetSec) || 0, 2),
        }), 'success', 3600);
      });
    },
    'subtitle-restore': async (btn) => {
      const m = state.detailMovie; if (!m) return;
      await withBtnBusy(btn, async () => {
        const updated = await invoke('subtitle:restore', m.id);
        setDetailMovie(updated);
        showToast(tr('toastSubRestore'), 'success', 4400);
      });
    },
    'clear-cancel': () => closeClearConfirm(),
    'clear-confirm': async (btn) => { await doClearLibrary(btn); },
    'ai-translate': async (btn) => {
      const m = state.detailMovie; if (!m) return;
      if (!ensureAiEnabled()) return;
      await withBtnBusy(btn, async () => {
        const updated = await invoke('ai:translateMovie', m.id);
        setDetailMovie(updated);
        showToast(tr('toastAiTranslateMovie'), 'success', 4200);
      });
    },
    'ai-guess': async (btn) => {
      const m = state.detailMovie; if (!m) return;
      if (!ensureAiEnabled()) return;
      await withBtnBusy(btn, async () => {
        const updated = await invoke('ai:guessMovie', m.id);
        setDetailMovie(updated);
        showToast(tr('toastAiGuessMovie', { title: updated.meta.title, year: updated.meta.year || tr('cardYearUnknown') }), 'success', 5200);
      });
    },
    'ai-subtitle-check': async (btn) => {
      const m = state.detailMovie; if (!m) return;
      if (!ensureAiEnabled()) return;
      await withBtnBusy(btn, async () => {
        const updated = await invoke('ai:subtitleCheck', m.id);
        setDetailMovie(updated);
        const chk = (updated.sub && updated.sub.aiCheck) || {};
        showToast(tr('toastAiSubCheck', { verdict: chk.verdictLabel || tr('toastAlignDoneFallback'), summary: chk.summary || '' }), 'info', 5600);
      });
    },
    'whatsnew-ack': async () => { await closeWhatsNew({ acknowledge: true }); },
    'whatsnew-close': async () => { await closeWhatsNew({ acknowledge: true }); },
    'whatsnew-check-online': async () => {
      await closeWhatsNew({ acknowledge: true });
      jumpToUpdaterCard();
      try {
        const st = await invoke('updater:check', { silent: false });
        applyUpdaterState(st, { notify: false });
        if (st && st.status === 'available' && st.updateAvailable) {
          showToast(tr('toastUpdaterCheckAvail', { ver: st.latestVersion }), 'info', 5200);
        } else if (st && st.status === 'up-to-date') {
          showToast(tr('toastUpdaterUpToDate', { ver: st.currentVersion }), 'success', 3600);
        }
      } catch (err) {
        showToast((err && err.message) || tr('toastUpdaterCheckErr'), 'error', 5200);
      }
    },
    'disable-wrong-externals': async (btn) => {
      const m = state.detailMovie; if (!m) return;
      await withBtnBusy(btn, async () => {
        const res = await invoke('subtitle:disableWrongExternals', m.id);
        if (res && res.movie) setDetailMovie(res.movie);
        const n = (res && res.disabled && res.disabled.length) || 0;
        showToast(n ? tr('toastDisableWrongExt', { n }) : tr('toastDisableWrongExtNone'), n ? 'success' : 'info', 4600);
      });
    },
    'convert-t2s': async (btn) => {
      const m = state.detailMovie; if (!m) return;
      await withBtnBusy(btn, async () => {
        const updated = await invoke('subtitle:convertT2S', m.id, {});
        setDetailMovie(updated);
        showToast(tr('toastConvertT2S'), 'success', 4200);
      });
    },
    'extract-embedded': async (btn) => {
      const m = state.detailMovie; if (!m) return;
      const idx = Number(btn.dataset.subIndex) || 0;
      await withBtnBusy(btn, async () => {
        const updated = await invoke('subtitle:extractEmbedded', m.id, idx, { convertToSimplified: false });
        setDetailMovie(updated);
        showToast(tr('toastExtractTrack', { idx }), 'success', 4600);
      });
    },
    'extract-embedded-t2s': async (btn) => {
      const m = state.detailMovie; if (!m) return;
      const idx = Number(btn.dataset.subIndex) || 0;
      await withBtnBusy(btn, async () => {
        const updated = await invoke('subtitle:extractEmbedded', m.id, idx, { convertToSimplified: true });
        setDetailMovie(updated);
        showToast(tr('toastExtractT2S', { idx }), 'success', 4600);
      });
    },
    'toggle-opaque-mask': async (btn) => {
      const m = state.detailMovie; if (!m) return;
      const enable = btn.dataset.enable !== '0';
      await withBtnBusy(btn, async () => {
        const updated = await invoke('subtitle:opaqueMask', m.id, { enable });
        setDetailMovie(updated);
        showToast(enable ? tr('toastOpaqueMaskOn') : tr('toastOpaqueMaskOff'), 'success', 4800);
      });
    },
    'remux-strip': async (btn) => {
      const m = state.detailMovie; if (!m) return;
      const ok = window.confirm(tr('confirmRemuxStrip'));
      if (!ok) return;
      await withBtnBusy(btn, async () => {
        const res = await invoke('subtitle:remux', m.id, { mode: 'strip_embedded' });
        state.detailRemuxSafety = await invoke('subtitle:remuxSafety', m.id).catch(() => null);
        if (res && res.movie) setDetailMovie(res.movie);
        showToast(tr('toastRemuxStrip'), 'success', 5200);
      });
    },
    'remux-replace': async (btn) => {
      const m = state.detailMovie; if (!m) return;
      const ok = window.confirm(tr('confirmRemuxReplace'));
      if (!ok) return;
      await withBtnBusy(btn, async () => {
        const res = await invoke('subtitle:remux', m.id, { mode: 'replace_with_target' });
        state.detailRemuxSafety = await invoke('subtitle:remuxSafety', m.id).catch(() => null);
        if (res && res.movie) setDetailMovie(res.movie);
        showToast(tr('toastRemuxReplace'), 'success', 5200);
      });
    },
    'remux-restore': async (btn) => {
      const m = state.detailMovie; if (!m) return;
      const ok = window.confirm(tr('confirmRemuxRestore'));
      if (!ok) return;
      await withBtnBusy(btn, async () => {
        const res = await invoke('subtitle:remuxRestore', m.id);
        state.detailRemuxSafety = await invoke('subtitle:remuxSafety', m.id).catch(() => null);
        if (res && res.movie) setDetailMovie(res.movie);
        showToast(tr('toastRemuxRestore'), 'success', 4600);
      });
    },
    'subtitle-search-foreign': async (btn) => {
      const m = state.detailMovie; if (!m) return;
      await withBtnBusy(btn, async () => {
        const res = await invoke('subtitle:search', m.id, { allowForeignFallback: true });
        const updated = await invoke('library:get', m.id);
        setDetailMovie(updated);
        const n = (res && res.candidates && res.candidates.length) || 0;
        showToast(n ? tr('toastForeignFound', { n }) : tr('toastForeignEmpty'), n ? 'success' : 'warn', 5000);
      });
    },
    'subtitle-ai-translate': async (btn) => {
      const m = state.detailMovie; if (!m) return;
      if (!ensureAiEnabled()) return;
      const modeSel = $('#ai-sub-translate-mode');
      const mode = modeSel ? modeSel.value : (state.aiSubTranslateMode || 'target-only');
      state.aiSubTranslateMode = mode;
      await withBtnBusy(btn, async () => {
        showToast(tr('toastAiSubTranslating'), 'info', 4600);
        const updated = await invoke('subtitle:aiTranslate', m.id, { mode });
        setDetailMovie(updated);
        const cnt = (updated && updated.sub && updated.sub.cuesCount) || 0;
        showToast(tr('toastAiSubTranslated', { cnt }), 'success', 5200);
      });
    },
  };

  function ensureAiEnabled() {
    if (state.ai && state.ai.enabled) return true;
    showToast(tr('toastAiNotEnabledJump'), 'info', 4800);
    closeDetail();
    switchView('ai');
    return false;
  }

  async function openSubhd() {
    const m = state.detailMovie;
    const q = m ? ((m.meta && m.meta.title) || (m.parsed && (m.parsed.cleanTitle || m.parsed.primaryQuery)) || '') : '';
    const url = q ? `https://subhd.tv/search/${encodeURIComponent(q)}` : 'https://subhd.tv/';
    try {
      await invoke('shell:openExternal', url);
      showToast(tr('toastSubhdOpened', { q }), 'info', 5600);
    } catch (err) {
      showToast(err.message || tr('toastOpenBrowserFail'), 'error');
    }
  }

  // ------------------------------------------------------------------ events
  function bindEvents() {
    // Sidebar navigation
    $$('.nav-item').forEach((el) => el.addEventListener('click', (e) => {
      if (e.target && e.target.closest('#nav-update-badge')) {
        jumpToUpdaterCard();
        return;
      }
      switchView(el.dataset.view);
    }));
    const verBtn = $('#version-label');
    if (verBtn) verBtn.addEventListener('click', () => { openWhatsNew({ fromStartup: false }); });

    // Library action buttons (deduplicated: sidebar CTA + topbar actions + More menu)
    const bindBtn = (sel, fn) => { const el = $(sel); if (el) el.addEventListener('click', (e) => fn(e.currentTarget)); };
    bindBtn('#btn-scan', onScanButton);
    bindBtn('#btn-top-scan', onScanButton);
    bindBtn('#btn-scrape', onScrapeButton);
    bindBtn('#btn-top-scrape', onScrapeButton);
    bindBtn('#btn-align-all', onAlignButton);
    bindBtn('#btn-top-align', onAlignButton);
    bindBtn('#btn-pipeline', onPipelineButton);
    bindBtn('#btn-top-pipeline', onPipelineButton);

    const setTopMoreOpen = (open) => {
      state.topMoreOpen = Boolean(open);
      const menu = $('#top-more-menu');
      const btn = $('#btn-top-more');
      if (menu) menu.classList.toggle('hidden', !state.topMoreOpen);
      if (btn) btn.setAttribute('aria-expanded', state.topMoreOpen ? 'true' : 'false');
    };
    const topMoreBtn = $('#btn-top-more');
    if (topMoreBtn) {
      topMoreBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        setTopMoreOpen(!state.topMoreOpen);
      });
    }
    document.addEventListener('click', (e) => {
      if (!state.topMoreOpen) return;
      const wrap = $('#top-more-wrap');
      if (wrap && wrap.contains(e.target)) return;
      setTopMoreOpen(false);
    });

    const modeSel = $('#pipeline-mode-select');
    if (modeSel) modeSel.addEventListener('change', async () => {
      const mode = modeSel.value;
      try {
        const cfg = await invoke('config:update', { alignMode: mode });
        if (cfg) state.config = cfg;
        renderSidebar(); renderSettings();
        showToast(mode === 'subtitle-only' ? tr('toastModeFast') : tr('toastModeStd'), 'success', 4200);
      } catch (err) {
        showToast((err && err.message) || tr('toastModeFail'), 'error', 5200);
        renderSidebar();
      }
      setTopMoreOpen(false);
    });
    const clearSide = $('#btn-clear-library'); if (clearSide) clearSide.addEventListener('click', () => openClearConfirm());
    const clearTop = $('#btn-top-clear');
    if (clearTop) clearTop.addEventListener('click', () => { setTopMoreOpen(false); openClearConfirm(); });
    const aiSearchBtn = $('#btn-ai-search');
    if (aiSearchBtn) aiSearchBtn.addEventListener('click', () => { if (state.aiSemantic) clearAiSemantic({ clearInput: true }); else runAiSemanticSearch(); });

    // Smart-scan notice bar (switch to full-disk scan / dismiss)
    const noticeEl = $('#scan-notice');
    if (noticeEl) noticeEl.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-notice-action]'); if (!btn) return;
      if (btn.dataset.noticeAction === 'dismiss') { state.scanNotice = null; renderScanNotice(); return; }
      if (btn.dataset.noticeAction === 'full-scan') {
        if (state.jobs.pipeline.status === 'running') { showToast(tr('toastPipeRunningClear'), 'info', 4400); return; }
        await withBtnBusy(btn, async () => { await startPipeline({ scanMode: 'full', force: true }); });
      }
    });
    const aiBanner = $('#ai-search-banner');
    if (aiBanner) aiBanner.addEventListener('click', (e) => { if (e.target.closest('[data-ai-clear]')) clearAiSemantic({ clearInput: true }); });
    const aiPanel = $('#ai-panel');
    if (aiPanel) aiPanel.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-ai-action]'); if (!btn) return;
      try { await onAiAction(btn); } catch (err) { showToast((err && err.message) || tr('toastAiActionFail'), 'error', 6000); }
    });

    // Search
    const search = $('#search-input'); const clearBtn = $('#search-clear');
    search.addEventListener('input', () => {
      state.query = search.value;
      if (state.aiSemantic) { state.aiSemantic = null; state._aiSearchToken = (state._aiSearchToken || 0) + 1; renderAiSearchBanner(); }
      if (clearBtn) clearBtn.classList.toggle('hidden', !search.value);
      renderGrid();
    });
    search.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      if (!state.ai || !state.ai.enabled) return;
      e.preventDefault();
      runAiSemanticSearch();
    });
    clearBtn.addEventListener('click', () => {
      search.value = ''; state.query = ''; clearBtn.classList.add('hidden');
      if (state.aiSemantic) { state.aiSemantic = null; state._aiSearchToken = (state._aiSearchToken || 0) + 1; renderAiSearchBanner(); }
      renderGrid(); search.focus();
    });

    // Filters
    $('#status-tabs').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-status]'); if (!btn) return;
      state.statusFilter = btn.dataset.status; renderTabs(); renderGrid();
    });
    const toggleFiltersBtn = $('#btn-toggle-filters');
    if (toggleFiltersBtn) {
      toggleFiltersBtn.addEventListener('click', () => {
        state.filterDrawerOpen = !state.filterDrawerOpen;
        updateFilterBadge();
      });
    }
    $('#active-filters').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-clear-filter]'); if (!btn) return;
      const key = btn.dataset.clearFilter;
      if (key === 'status') state.statusFilter = 'all';
      else if (key === 'sublang') state.sublangFilter = '';
      else if (key === 'genre') state.genre = '';
      else if (key === 'year') state.year = '';
      else if (key === 'folder') state.folder = '';
      else if (key === 'query') { state.query = ''; search.value = ''; clearBtn.classList.add('hidden'); }
      renderTabs(); renderFilterOptions(); renderGrid();
    });
    const sublangSel = $('#filter-sublang');
    if (sublangSel) sublangSel.addEventListener('change', (e) => { state.sublangFilter = e.target.value; renderGrid(); });
    $('#filter-genre').addEventListener('change', (e) => { state.genre = e.target.value; renderGrid(); });
    $('#filter-year').addEventListener('change', (e) => { state.year = e.target.value; renderGrid(); });
    $('#filter-folder').addEventListener('change', (e) => { state.folder = e.target.value; renderGrid(); });
    $('#sort-by').addEventListener('change', (e) => { state.sort = e.target.value; renderGrid(); });

    // Poster grid: image load/error capture + open detail or series modal
    const grid = $('#poster-grid');
    grid.addEventListener('load', (e) => { if (e.target && e.target.tagName === 'IMG') e.target.classList.add('loaded'); }, true);
    grid.addEventListener('error', (e) => { if (e.target && e.target.tagName === 'IMG') e.target.classList.add('broken'); }, true);
    grid.addEventListener('click', (e) => {
      const card = e.target.closest('.movie-card'); if (!card) return;
      if (card.dataset.seriesKey) openSeriesModal(card.dataset.seriesKey);
      else openDetail(card.dataset.id);
    });
    grid.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const card = e.target.closest('.movie-card'); if (!card) return;
      e.preventDefault();
      if (card.dataset.seriesKey) openSeriesModal(card.dataset.seriesKey);
      else openDetail(card.dataset.id);
    });

    // Empty-state actions
    $('#empty-state').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-empty-action]'); if (!btn) return;
      const act = btn.dataset.emptyAction;
      if (act === 'add-folder') await addFolderFlow(btn);
      else if (act === 'settings') switchView('settings');
      else if (act === 'scan-all') await onScanButton(btn);
      else if (act === 'clear-ai-search') clearAiSemantic({ clearInput: true });
      else if (act === 'clear-filters') {
        state.statusFilter = 'all'; state.sublangFilter = ''; state.genre = ''; state.year = ''; state.folder = ''; state.query = '';
        search.value = ''; clearBtn.classList.add('hidden');
        renderTabs(); renderFilterOptions(); renderGrid();
      }
    });

    // Queue dock
    $('#queue-dock').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-q-action]'); if (!btn) return;
      await jobAction(btn.dataset.job, btn.dataset.qAction);
    });

    // Settings actions
    $('#settings-root').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-settings-action]'); if (!btn) return;
      const act = btn.dataset.settingsAction;
      if (act === 'add-folder') await addFolderFlow(btn);
      else if (act === 'scan-folder') {
        if (pipelineBusy()) return;
        const folderId = btn.dataset.id;
        await withBtnBusy(btn, async () => {
          if (state.jobs.scan.status === 'running') { showToast(tr('toastScanRunning'), 'info'); return; }
          if (state.jobs.scan.status === 'paused') applyJob('scan', await invoke('scan:resume'));
          else await startScan(folderId);
        });
      } else if (act === 'remove-folder') await removeFolderFlow(btn, btn.dataset.id);
      else if (act === 'open-ai') switchView('ai');
      else if (act === 'clear-library') openClearConfirm();
      else if (act === 'pick-player') {
        await withBtnBusy(btn, async () => {
          const picked = await invoke('dialog:pickPlayer');
          if (!picked) return;
          const cfg = await invoke('config:update', { externalPlayerPath: picked });
          if (cfg) state.config = cfg;
          renderSettings();
          showToast(tr('setPlayerSaved', { path: picked }), 'success', 4200);
        });
      } else if (act === 'save-player') {
        await withBtnBusy(btn, async () => {
          const input = $('#external-player-input');
          const val = input ? input.value.trim() : '';
          const cfg = await invoke('config:update', { externalPlayerPath: val });
          if (cfg) state.config = cfg;
          renderSettings();
          showToast(val ? tr('setPlayerSaved', { path: val }) : tr('setPlayerResetDone'), 'success', 4200);
        });
      } else if (act === 'reset-player') {
        await withBtnBusy(btn, async () => {
          const cfg = await invoke('config:update', { externalPlayerPath: '' });
          if (cfg) state.config = cfg;
          renderSettings();
          showToast(tr('setPlayerResetDone'), 'info', 3600);
        });
      } else if (act === 'save-tmdb') await saveKeyFlow(btn, 'tmdb', '#tmdb-key-input');
      else if (act === 'clear-tmdb') await clearKeyFlow(btn, 'tmdb');
      else if (act === 'save-assrt') await saveKeyFlow(btn, 'assrt', '#assrt-token-input');
      else if (act === 'clear-assrt') await clearKeyFlow(btn, 'assrt');
      else if (act === 'open-data') await withBtnBusy(btn, async () => { await invoke('data:openFolder'); });
      else if (act === 'scan-all') await onScanButton(btn);
      else if (act === 'scrape-missing') await onScrapeButton(btn);
      else if (act === 'updater-check') {
        await withBtnBusy(btn, async () => {
          const st = await invoke('updater:check', { silent: false });
          applyUpdaterState(st, { notify: false });
          if (st && st.status === 'available' && st.updateAvailable) {
            state.updaterNotifiedVersion = st.latestVersion || '';
            showToast(tr('toastUpdaterAvailList', { ver: st.latestVersion }), 'info', 5200);
          } else if (st && st.status === 'up-to-date') {
            showToast(tr('toastUpdaterUpToDate', { ver: st.currentVersion }), 'success', 3600);
          } else if (st && st.status === 'error') {
            showToast(tr('toastUpdaterCheckFail', { err: st.error || tr('unknownErr') }), 'error', 6000);
          }
        });
      } else if (act === 'updater-download') {
        await withBtnBusy(btn, async () => {
          const st = await invoke('updater:download');
          applyUpdaterState(st, { notify: false });
          if (st && st.status === 'downloaded') {
            state.updaterReadyNotifiedVersion = st.latestVersion || '';
            showToast(tr('toastUpdaterDownloadedList', { ver: st.latestVersion }), 'success', 5600);
          } else if (st && st.status === 'error') {
            showToast(tr('toastUpdaterDownloadFail', { err: st.error || tr('unknownErr') }), 'error', 6400);
          }
        });
      } else if (act === 'updater-cancel') {
        await withBtnBusy(btn, async () => {
          const st = await invoke('updater:cancel');
          applyUpdaterState(st, { notify: false });
          showToast(tr('toastUpdaterCancel'), 'info', 3400);
        });
      } else if (act === 'updater-install') {
        await withBtnBusy(btn, async () => {
          await invoke('updater:install');
          showToast(tr('toastUpdaterInstall'), 'info', 5000);
        });
      } else if (act === 'updater-open-release') {
        const url = state.updater && state.updater.releaseUrl;
        if (url) await withBtnBusy(btn, async () => { await invoke('shell:openExternal', url); });
      } else if (act === 'save-update-mirror') {
        await withBtnBusy(btn, async () => {
          const input = $('#updater-mirror-input');
          const val = input ? input.value.trim() : '';
          const cfg = await invoke('config:update', { updateMirror: val });
          if (cfg) state.config = cfg;
          renderSettings();
          showToast(val ? tr('toastMirrorSaved', { mirror: cfg.updateMirror }) : tr('toastMirrorCleared'), 'success', 4200);
        });
      } else if (act === 'clear-update-mirror') {
        await withBtnBusy(btn, async () => {
          const cfg = await invoke('config:update', { updateMirror: '' });
          if (cfg) state.config = cfg;
          renderSettings();
          showToast(tr('toastMirrorReset'), 'info', 3600);
        });
      } else if (act === 'open-whats-new') {
        openWhatsNew({ fromStartup: false });
      } else if (act === 'set-preset') {
        const preset = btn.dataset.preset;
        await withBtnBusy(btn, async () => {
          const cfg = await invoke('config:update', { regionPreset: preset });
          if (cfg) state.config = cfg;
          renderSettings();
          const presetLabel = preset === 'cn'
            ? tr('toastPresetLabelCn')
            : (preset === 'global' ? tr('toastPresetLabelGlobal') : tr('toastPresetLabelCustom'));
          showToast(tr('toastPresetSwitched', { label: presetLabel }), 'success', 3800);
        });
      } else if (act === 'move-provider') {
        const kind = btn.dataset.kind;
        const provider = btn.dataset.provider;
        const dir = Number(btn.dataset.dir) || 0;
        const prov = (state.config && state.config.providers) || {};
        const key = kind === 'metadata' ? 'metadataOrder' : 'subtitleOrder';
        const order = Array.isArray(prov[key]) ? prov[key].slice() : [];
        const idx = order.indexOf(provider);
        const nextIdx = idx + dir;
        if (idx >= 0 && nextIdx >= 0 && nextIdx < order.length) {
          const tmp = order[idx]; order[idx] = order[nextIdx]; order[nextIdx] = tmp;
          await withBtnBusy(btn, async () => {
            const cfg = await invoke('config:update', { providers: { regionPreset: 'custom', [key]: order } });
            if (cfg) state.config = cfg;
            renderSettings();
          });
        }
      } else if (act === 'test-provider') {
        const kind = btn.dataset.kind;
        const provider = btn.dataset.provider;
        const tkey = `${kind}:${provider}`;
        state.providerTest[tkey] = { testing: true, ok: false, text: tr('toastProviderTesting') };
        renderSettings();
        try {
          const res = await invoke('provider:test', kind, provider);
          state.providerTest[tkey] = {
            testing: false,
            ok: Boolean(res && res.ok),
            text: (res && res.ok)
              ? tr('toastProviderTestOk', {
                ms: res.latencyMs ? ` (${res.latencyMs}ms)` : '',
                msg: res.message ? ` · ${res.message}` : '',
              })
              : tr('toastProviderTestFail', { err: (res && (res.error || res.message)) || tr('toastProviderUnavailable') }),
          };
        } catch (err) {
          state.providerTest[tkey] = { testing: false, ok: false, text: tr('toastProviderTestFail', { err: (err && err.message) || err }) };
        }
        renderSettings();
      } else if (act === 'save-provider-key') {
        const provider = btn.dataset.provider;
        const map = {
          omdb: { sel: '#omdb-key-input', field: 'omdbKey', label: 'OMDb API Key' },
          opensubtitles: { sel: '#opensubtitles-key-input', field: 'openSubtitlesKey', label: 'OpenSubtitles API Key' },
          subdl: { sel: '#subdl-key-input', field: 'subdlKey', label: 'Subdl API Key' },
          subsource: { sel: '#subsource-key-input', field: 'subsourceKey', label: 'SubSource API Key' },
        };
        const spec = map[provider];
        if (spec) {
          const input = $(spec.sel);
          const val = input ? input.value.trim() : '';
          if (!val) { showToast(tr('toastPasteKey', { label: spec.label }), 'warn'); return; }
          await withBtnBusy(btn, async () => {
            const cfg = await invoke('config:update', { [spec.field]: val });
            if (cfg) state.config = cfg;
            if (input) input.value = '';
            renderSettings();
            showToast(tr('toastProviderKeySaved', { label: spec.label }), 'success', 3800);
          });
        }
      } else if (act === 'clear-provider-key') {
        const provider = btn.dataset.provider;
        const map = {
          omdb: { field: 'clearOmdbKey', label: 'OMDb API Key' },
          opensubtitles: { field: 'clearOpenSubtitlesKey', label: 'OpenSubtitles API Key' },
          subdl: { field: 'clearSubdlKey', label: 'Subdl API Key' },
          subsource: { field: 'clearSubsourceKey', label: 'SubSource API Key' },
        };
        const spec = map[provider];
        if (spec) {
          await withBtnBusy(btn, async () => {
            const cfg = await invoke('config:update', { [spec.field]: true });
            if (cfg) state.config = cfg;
            renderSettings();
            showToast(tr('toastProviderKeyCleared', { label: spec.label }), 'info', 3000);
          });
        }
      } else if (act === 'save-opensubtitles-auth') {
        const uEl = $('#opensubtitles-user-input');
        const pEl = $('#opensubtitles-pass-input');
        const u = uEl ? uEl.value.trim() : '';
        const p = pEl ? pEl.value.trim() : '';
        if (!u && !p) { showToast(tr('toastOsAuthRequired'), 'warn'); return; }
        await withBtnBusy(btn, async () => {
          const patch = {};
          if (u) patch.openSubtitlesUser = u;
          if (p) patch.openSubtitlesPass = p;
          const cfg = await invoke('config:update', patch);
          if (cfg) state.config = cfg;
          if (uEl) uEl.value = '';
          if (pEl) pEl.value = '';
          renderSettings();
          showToast(tr('toastOsAuthSaved'), 'success', 3800);
        });
      }
    });
    $('#settings-root').addEventListener('change', async (e) => {
      const uiLangSel = e.target.closest('[data-settings-action="ui-lang"]');
      if (uiLangSel) {
        try {
          const cfg = await invoke('config:update', { uiLang: uiLangSel.value });
          if (cfg) state.config = cfg;
          renderAll();
          showToast(tr('toastUiLangSwitched', { lang: currentUiLang() }), 'success', 3000);
        } catch (err) { showToast((err && err.message) || tr('toastUiLangFail'), 'error', 4800); renderSettings(); }
        return;
      }
      const metaLangSel = e.target.closest('[data-settings-action="meta-lang"]');
      if (metaLangSel) {
        try {
          const cfg = await invoke('config:update', { metaLang: metaLangSel.value });
          if (cfg) state.config = cfg;
          renderSettings();
          showToast(tr('toastMetaLangSaved', { lang: metaLangSel.value }), 'success', 3000);
        } catch (err) { showToast((err && err.message) || tr('toastSaveFail'), 'error', 4800); renderSettings(); }
        return;
      }
      const subLangSel = e.target.closest('[data-settings-action="subtitle-lang"]');
      if (subLangSel) {
        try {
          const cfg = await invoke('config:update', { subtitleLang: subLangSel.value });
          if (cfg) state.config = cfg;
          renderAll();
          showToast(tr('toastSubLangSaved', { lang: subLangDisplay(subLangSel.value) }), 'success', 3400);
        } catch (err) { showToast((err && err.message) || tr('toastSaveFail'), 'error', 4800); renderSettings(); }
        return;
      }
      const maskChk = e.target.closest('[data-settings-action="opaque-mask-default"]');
      if (maskChk) {
        try {
          const cfg = await invoke('config:update', { opaqueMaskMode: Boolean(maskChk.checked) });
          if (cfg) state.config = cfg;
          renderSettings();
          showToast(maskChk.checked ? tr('toastOpaqueMaskDefaultOn') : tr('toastOpaqueMaskDefaultOff'), 'info', 3400);
        } catch (err) { showToast((err && err.message) || tr('toastSaveFail'), 'error', 4800); renderSettings(); }
        return;
      }
      const autoAiChk = e.target.closest('[data-settings-action="auto-ai-translate"]');
      if (autoAiChk) {
        try {
          const cfg = await invoke('config:update', { autoAiTranslateFallback: Boolean(autoAiChk.checked) });
          if (cfg) state.config = cfg;
          renderSettings();
          showToast(autoAiChk.checked ? tr('toastAutoAiTranslateOn') : tr('toastAutoAiTranslateOff'), 'info', 3400);
        } catch (err) { showToast((err && err.message) || tr('toastSaveFail'), 'error', 4800); renderSettings(); }
        return;
      }
      const toggleProv = e.target.closest('[data-settings-action="toggle-provider"]');
      if (toggleProv) {
        const kind = toggleProv.dataset.kind;
        const provider = toggleProv.dataset.provider;
        const key = kind === 'metadata' ? 'metadataEnabled' : 'subtitleEnabled';
        const prov = (state.config && state.config.providers) || {};
        const map = { ...(prov[key] || {}), [provider]: Boolean(toggleProv.checked) };
        try {
          const cfg = await invoke('config:update', { providers: { regionPreset: 'custom', [key]: map } });
          if (cfg) state.config = cfg;
          renderSettings();
        } catch (err) { showToast((err && err.message) || tr('toastToggleProviderFail'), 'error', 4800); renderSettings(); }
        return;
      }
      const autoChk = e.target.closest('[data-settings-action="updater-auto-check"]');
      if (autoChk) {
        const checked = Boolean(autoChk.checked);
        try {
          const cfg = await invoke('config:update', { autoCheckUpdates: checked });
          if (cfg) state.config = cfg;
          renderSettings();
          showToast(checked ? tr('toastAutoCheckOn') : tr('toastAutoCheckOff'), 'info', 3600);
        } catch (err) {
          showToast((err && err.message) || tr('toastAutoCheckFail'), 'error', 5200);
          renderSettings();
        }
        return;
      }
      const alignSel = e.target.closest('[data-settings-action="align-mode"]');
      if (alignSel) {
        const mode = alignSel.value;
        try {
          const cfg = await invoke('config:update', { alignMode: mode });
          if (cfg) state.config = cfg;
          renderSidebar(); renderSettings();
          showToast(mode === 'subtitle-only' ? tr('toastModeFast') : tr('toastModeStd'), 'success', 4200);
        } catch (err) {
          showToast((err && err.message) || tr('toastModeFail'), 'error', 5200);
          renderSettings();
        }
        return;
      }
      const sel = e.target.closest('[data-settings-action="folder-scan-mode"]'); if (!sel) return;
      const id = sel.dataset.id; const mode = sel.value;
      try {
        const cfg = await invoke('folder:setScanMode', id, mode);
        if (cfg && cfg.folders) state.config = cfg;
        renderSettings();
        showToast(mode === 'full' ? tr('toastFolderScanFull') : tr('toastFolderScanSmart'), 'success', 4400);
      } catch (err) {
        showToast((err && err.message) || tr('toastFolderScanFail'), 'error', 5200);
        renderSettings();
      }
    });
    $('#settings-root').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      if (e.target && e.target.id === 'tmdb-key-input') { const b = $('[data-settings-action="save-tmdb"]', $('#settings-root')); if (b) b.click(); }
      if (e.target && e.target.id === 'assrt-token-input') { const b = $('[data-settings-action="save-assrt"]', $('#settings-root')); if (b) b.click(); }
      if (e.target && e.target.id === 'updater-mirror-input') { const b = $('[data-settings-action="save-update-mirror"]', $('#settings-root')); if (b) b.click(); }
      if (e.target && e.target.id === 'external-player-input') { const b = $('[data-settings-action="save-player"]', $('#settings-root')); if (b) b.click(); }
    });

    // Modal root: backdrop click, buttons, rematch input
    const modalRoot = $('#modal-root');
    modalRoot.addEventListener('mousedown', (e) => {
      if (!e.target.classList.contains('modal-backdrop')) return;
      const which = e.target.dataset.modal;
      if (which === 'whatsnew') closeWhatsNew({ acknowledge: true });
      else if (which === 'clear') closeClearConfirm();
      else if (which === 'rematch') closeRematch();
      else if (which === 'preview') closePreview();
      else if (which === 'detail') closeDetail();
      else if (which === 'series') closeSeriesModal();
    });
    modalRoot.addEventListener('change', async (e) => {
      if (e.target && e.target.id === 'preview-emb-select') {
        await loadPreviewEmbeddedTrack(e.target.value);
        return;
      }
      if (e.target && e.target.id === 'ai-sub-translate-mode') {
        state.aiSubTranslateMode = e.target.value || 'target-only';
        return;
      }
      if (e.target && e.target.id === 'wn-always-show') {
        const checked = Boolean(e.target.checked);
        try {
          const cfg = await invoke('config:update', { alwaysShowWhatsNew: checked });
          if (cfg) state.config = cfg;
          if (state.whatsNew) state.whatsNew.alwaysShow = checked;
        } catch (err) {
          showToast((err && err.message) || tr('toastWhatsNewPrefFail'), 'error', 4200);
        }
      }
    });
    modalRoot.addEventListener('input', (e) => {
      if (e.target && e.target.id === 'rematch-input') {
        const rm = state.rematch; if (!rm) return;
        rm.query = e.target.value;
        clearTimeout(state._rematchTimer);
        state._rematchTimer = setTimeout(() => { if (state.rematch === rm) doRematchSearch(); }, 480);
      }
    });
    modalRoot.addEventListener('keydown', (e) => {
      if (e.target && e.target.id === 'rematch-input' && e.key === 'Enter') {
        e.preventDefault();
        const rm = state.rematch; if (!rm) return;
        rm.query = e.target.value;
        doRematchSearch();
      }
    });
    modalRoot.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn || !modalRoot.contains(btn)) return;
      const action = btn.dataset.action;
      const handler = modalActions[action];
      if (!handler) return;
      try { await handler(btn); } catch (err) { showToast((err && err.message) || tr('opFailed'), 'error', 5600); }
    });
    // Images inside modal (poster fallback)
    modalRoot.addEventListener('error', (e) => { if (e.target && e.target.tagName === 'IMG') e.target.classList.add('broken'); }, true);
    modalRoot.addEventListener('load', (e) => { if (e.target && e.target.tagName === 'IMG') e.target.classList.add('loaded'); }, true);

    // Global keys
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (state.topMoreOpen) { setTopMoreOpen(false); return; }
        if (state.whatsNew) { closeWhatsNew({ acknowledge: true }); return; }
        if (state.clearConfirm) { closeClearConfirm(); return; }
        if (state.rematch) { closeRematch(); return; }
        if (state.preview) { closePreview(); return; }
        if (state.detailId) { closeDetail(); return; }
        if (state.seriesKey) { closeSeriesModal(); return; }
      }
      if ((e.metaKey || e.ctrlKey) && (e.key === 'f' || e.key === 'F') && !e.shiftKey) {
        if (state.view === 'library' && !state.preview && !state.rematch) {
          e.preventDefault();
          const s = $('#search-input'); if (s) { s.focus(); s.select(); }
        }
      }
    });
  }

  // ------------------------------------------------------------------ boot
  async function init() {
    const isMac = window.cv && window.cv.platform === 'darwin';
    document.body.classList.toggle('is-mac', Boolean(isMac));
    bindEvents();

    window.cv.onEvent((evt) => {
      if (!evt || !evt.type) return;
      const { type, payload } = evt;
      if (type === 'scan:progress') {
        applyJob('scan', payload);
        if (payload && payload.movieDirNotice && payload.status !== 'idle' && payload.status !== 'done') setScanNotice(payload);
      } else if (type === 'scrape:progress') applyJob('scrape', payload);
      else if (type === 'align:progress') applyJob('align', payload);
      else if (type === 'pipeline:progress') {
        applyJob('pipeline', payload);
        if (payload && payload.scan && payload.scan.movieDirNotice) setScanNotice(payload.scan);
        if (payload && payload.status === 'done') { scheduleRefresh(200); showToast(payload.message || tr('toastPipeDone'), 'success', 5600); }
        else if (payload && payload.status === 'error') { scheduleRefresh(200); showToast(tr('toastPipeErr', { err: payload.error || tr('unknownErr') }), 'error', 7000); }
      } else if (type === 'douban:blocked') {
        state.doubanBlockedUntil = (payload && payload.blockedUntil) || (Date.now() + 15000);
        showToast(tr('toastDoubanBlocked', { msg: (payload && payload.message) || '403 need_login' }), 'warn', 6000);
      } else if (type === 'ai:download') {
        state.aiDownload = payload || null;
        if (state.view === 'ai') updateAiDownloadDom();
        const st = payload && payload.status;
        if (payload && (st === 'done' || st === 'error' || st === 'cancelled' || st === 'paused')) {
          if (payload.kind === 'model' && st === 'done') showToast(tr('toastLocalModelDone', { file: payload.filePath ? `: ${String(payload.filePath).split(/[\\/]/).pop()}` : '' }), 'success', 4800);
          if (st === 'error') showToast(payload.kind === 'runtime' ? tr('toastRtDlFail', { err: payload.error || tr('unknownErr') }) : tr('toastModelDlFail', { err: payload.error || tr('unknownErr') }), 'error', 6400);
          setTimeout(() => {
            refreshAiState(true).then(() => {
              if (payload.kind === 'model' && st === 'cancelled') { state.aiDownload = null; if (state.view === 'ai') renderAiPanel(); }
            });
          }, 300);
        }
      } else if (type === 'ai:state') {
        state.ai = payload || state.ai;
        renderAiBadge();
        if (state.view === 'ai') renderAiPanel();
        if (state.view === 'settings') renderSettings();
      } else if (type === 'updater:state') {
        applyUpdaterState(payload, { notify: true });
      } else if (type === 'library:updated') scheduleRefresh(300);
      else if (type === 'config:updated') {
        state.config = payload;
        applyStaticI18n();
        renderSidebar(); renderFilterOptions(); renderSettings(); renderGrid();
      }
    });

    try {
      const [config, movies, jobs, info, updaterState] = await Promise.all([
        invoke('config:get'), invoke('library:list'), invoke('jobs:getStatus'), invoke('app:info'),
        invoke('updater:getState').catch(() => null),
      ]);
      state.config = config;
      state.movies = Array.isArray(movies) ? movies : [];
      state.info = info || null;
      state.updater = updaterState || null;
      for (const t of ['scan', 'scrape', 'align', 'pipeline']) {
        const j = jobs && jobs[t];
        state.jobs[t] = j && (j.status === 'running' || j.status === 'paused') ? j : { status: 'idle' };
      }
      state.doubanBlockedUntil = (jobs && jobs.doubanBlockedUntil) || 0;
      const liveScan = state.jobs.scan.status !== 'idle' && state.jobs.scan.movieDirNotice
        ? state.jobs.scan
        : (state.jobs.pipeline && state.jobs.pipeline.scan && state.jobs.pipeline.scan.movieDirNotice ? state.jobs.pipeline.scan : null);
      if (liveScan) setScanNotice(liveScan);
      renderAll();
      if (updaterState) applyUpdaterState(updaterState, { notify: true });
      refreshAiState(true);
      if (!state.whatsNewCheckedOnBoot) {
        state.whatsNewCheckedOnBoot = true;
        setTimeout(async () => {
          try {
            const wn = await invoke('whatsNew:state', currentUiLang());
            if (wn && wn.shouldShow && !state.whatsNew) {
              await openWhatsNew({ fromStartup: true, stateData: wn });
            }
          } catch (_) { /* ignore */ }
        }, 420);
      }
    } catch (err) {
      console.error('[CineVault] init failed', err);
      showToast(tr('toastInitFail', { err: (err && err.message) || err }), 'error', 8000);
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();

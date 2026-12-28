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
    if (v >= 100000000) return `${(v / 100000000).toFixed(1)}亿`;
    if (v >= 10000) return `${(v / 10000).toFixed(1)}万`;
    return String(v);
  }
  function fmtBytes(n) {
    if (!Number.isFinite(n) || n <= 0) return '未知';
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
    if (total <= 0) return '未知时长';
    const h = Math.floor(total / 3600); const m = Math.floor((total % 3600) / 60); const s = total % 60;
    if (h > 0) return `${h}小时${String(m).padStart(2, '0')}分`;
    return `${m}分${String(s).padStart(2, '0')}秒`;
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
    return ({ thunder: '迅雷字幕', assrt: 'ASSRT', local: '本地字幕' })[p] || (p || '—');
  }
  const STATUS_META = {
    aligned: { emoji: '🟢', label: '已对齐', big: '🟢 已对齐', pill: 'aligned' },
    calibrated: { emoji: '🟡', label: '已校准', big: '🟡 已校准', pill: 'calibrated' },
    matched: { emoji: '🔵', label: '已配字幕', big: '🔵 已配字幕（未对轴）', pill: 'matched' },
    mismatch: { emoji: '🔴', label: '需换源', big: '🔴 疑似不匹配 · 建议换源', pill: 'mismatch' },
    none: { emoji: '⚪', label: '缺字幕', big: '⚪ 缺字幕', pill: 'none' },
    unchecked: { emoji: '⏳', label: '待检查', big: '⏳ 待检查对齐', pill: 'unchecked' },
  };
  const TABS = [
    { key: 'all', label: '全部', emoji: '', cls: '' },
    { key: 'aligned', label: '已对齐', emoji: '🟢', cls: 'tab-aligned' },
    { key: 'calibrated', label: '已校准', emoji: '🟡', cls: 'tab-calibrated' },
    { key: 'mismatch', label: '需换源', emoji: '🔴', cls: 'tab-mismatch' },
    { key: 'none', label: '缺字幕', emoji: '⚪', cls: '' },
    { key: 'unchecked', label: '待检查', emoji: '⏳', cls: '' },
    { key: 'unscraped', label: '待刮削', emoji: '🎨', cls: '' },
    { key: 'matched', label: '已配字幕', emoji: '🔵', cls: 'tab-matched' },
  ];
  const FILTER_LABEL = {
    scraped: '已刮削', aligned: '🟢 已对齐', calibrated: '🟡 已校准', matched: '🔵 已配字幕', mismatch: '🔴 需换源',
    none: '⚪ 缺字幕', unchecked: '⏳ 待检查', unscraped: '🎨 待刮削',
  };
  function currentAlignMode() {
    return (state.config && state.config.alignMode === 'subtitle-only') ? 'subtitle-only' : 'standard';
  }
  function subStatusOf(m) {
    const s = m && m.sub && m.sub.status ? m.sub.status : 'none';
    return STATUS_META[s] ? s : 'none';
  }
  function isScraped(m) { return Boolean(m.meta && m.meta.title); }
  function movieTitle(m) {
    return (m.meta && m.meta.title) || (m.parsed && (m.parsed.cleanTitle || m.parsed.rawStem)) || m.filename || '未命名影片';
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
    genre: '',
    year: '',
    folder: '',
    sort: 'added',
    query: '',
    detailId: null,
    detailMovie: null,
    detailExpanded: false,
    detailRenderId: null,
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
      showToast((err && err.message) || '操作失败', 'error', 5600);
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
      renderStats();
      renderTabs();
      renderFilterOptions();
      renderGrid();
      if (state.detailId && state.detailMovie) {
        const fresh = state.movies.find((m) => m.id === state.detailId);
        if (fresh) {
          state.detailMovie = fresh;
          if (!state.rematch) renderModals({ keepScroll: true });
        }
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
    const fullBtn = canFull ? '<button class="btn btn-tiny btn-accent" data-notice-action="full-scan" title="忽略智能目录限制，强制全盘扫描并继续刮削/配字幕">全盘扫描</button>' : '';
    host.innerHTML = `<span class="sn-ico">${n.mode === 'full' ? '🌐' : '🎯'}</span><span class="sn-text">${esc(n.notice)}</span><span class="sn-actions">${fullBtn}<button class="btn btn-tiny btn-ghost" data-notice-action="dismiss" title="收起提示">✕</button></span>`;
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
    const navCount = $('#nav-count');
    if (navCount) navCount.textContent = String(c.total);
    const ver = $('#version-label');
    if (ver) ver.textContent = `CineVault${cfg && cfg.version ? ` v${cfg.version}` : ''} · 本地优先`;
    const modeSel = $('#pipeline-mode-select');
    if (modeSel) modeSel.value = currentAlignMode();
    const host = $('#side-stats');
    if (host) {
      const pct = c.total ? Math.round((c.scraped / c.total) * 100) : 0;
      host.innerHTML = `
        <div class="ss-title">资料刮削</div>
        <div class="ss-row"><span>已刮削 / 影片总数</span><b>${c.scraped} / ${c.total}</b></div>
        <div class="ss-bar"><i style="width:${pct}%"></i></div>
        <div class="ss-title" style="margin-top:5px">字幕对齐</div>
        <div class="ss-row"><span><i class="ss-dot" style="background:#3dd598"></i>🟢 已对齐</span><b>${c.aligned}</b></div>
        <div class="ss-row"><span><i class="ss-dot" style="background:#f4c552"></i>🟡 已校准</span><b>${c.calibrated}</b></div>
        ${c.matched ? `<div class="ss-row"><span><i class="ss-dot" style="background:#4ea8ff"></i>🔵 已配字幕</span><b>${c.matched}</b></div>` : ''}
        <div class="ss-row"><span><i class="ss-dot" style="background:#ff6b76"></i>🔴 需换源</span><b>${c.mismatch}</b></div>
        <div class="ss-row"><span><i class="ss-dot" style="background:#8891a5"></i>⚪ 缺字幕</span><b>${c.none}</b></div>
        ${c.unchecked ? `<div class="ss-row"><span><i class="ss-dot" style="background:#74a9ff"></i>⏳ 待检查</span><b>${c.unchecked}</b></div>` : ''}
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
      ? `新版本 v${u.latestVersion} 已下载并校验完成，点击前往重启更新`
      : `发现新版本 v${u.latestVersion}，点击前往设置页一键更新`;
  }

  function renderAiBadge() {
    const badge = $('#ai-nav-badge');
    if (!badge) return;
    const ai = state.ai;
    if (!ai) { badge.textContent = '关'; badge.style.color = ''; return; }
    if (!ai.enabled) { badge.textContent = '关'; badge.style.color = 'var(--faint)'; }
    else if (ai.ready) { badge.textContent = '开'; badge.style.color = 'var(--green)'; }
    else { badge.textContent = '待配置'; badge.style.color = 'var(--amber)'; }
  }

  function renderActionButtons() {
    const pipe = state.jobs.pipeline || { status: 'idle' };
    const ps = $('#btn-pipeline'); const pt = $('#btn-top-pipeline');
    const pipeText = pipe.status === 'paused' ? `▶ 继续一键流程 · ${pipe.stageLabel || ''}` : (pipe.status === 'running' ? `… 一键流程 · ${pipe.stageLabel || '进行中'}` : '⟳ 一键扫描并匹配海报字幕');
    const pipeTopText = pipe.status === 'paused' ? `▶ 继续 · ${pipe.stageLabel || ''}` : (pipe.status === 'running' ? `… ${pipe.stageLabel || '一键流程中'}` : '⟳ 一键扫描并匹配海报字幕');
    if (ps) { ps.textContent = pipeText; ps.disabled = false; }
    if (pt) { pt.textContent = pipeTopText; pt.disabled = false; }
    const scan = state.jobs.scan || { status: 'idle' };
    const scrape = state.jobs.scrape || { status: 'idle' };
    const align = state.jobs.align || { status: 'idle' };
    const fastOnly = currentAlignMode() === 'subtitle-only';
    const map = [
      ['#btn-scan', '#btn-top-scan', scan, '扫描影片库', '继续扫描', '扫描中…', '增量扫描'],
      ['#btn-scrape', '#btn-top-scrape', scrape, '补全海报资料', '继续刮削', '刮削中…', '补全海报资料'],
      ['#btn-align-all', '#btn-top-align', align, fastOnly ? '一键极速配字幕' : '一键校准全部字幕', fastOnly ? '继续配字幕' : '继续校准', fastOnly ? '配字幕中…' : '校准中…', fastOnly ? '极速配字幕' : '一键校准字幕'],
    ];
    for (const [sideSel, topSel, job, idleSide, pausedText, runningText, idleTop] of map) {
      const side = $(sideSel);
      const top = $(topSel);
      const paused = job.status === 'paused';
      const running = job.status === 'running';
      if (side) {
        side.textContent = paused ? `▶ ${pausedText}` : (running ? `… ${runningText}` : `${sideSel === '#btn-scan' ? '⟳' : (sideSel === '#btn-scrape' ? '✦' : '◎')} ${idleSide}`);
        side.disabled = false;
      }
      if (top) {
        top.textContent = paused ? `▶ ${pausedText}` : (running ? `${runningText}` : `${topSel === '#btn-top-scan' ? '⟳' : (topSel === '#btn-top-scrape' ? '✦' : '◎')} ${idleTop}`);
        top.disabled = false;
      }
    }
  }

  function renderStats() {
    const c = computeCounts();
    const host = $('#stat-row');
    if (!host) return;
    const cards = [
      { key: 'all', top: '🎬 影片总数', num: c.total, sub: `${state.config ? state.config.folders.length : 0} 个目录 · 已忽略样片/小文件` },
      { key: 'scraped', top: '🎨 已有海报资料', num: c.scraped, sub: `覆盖率 ${c.total ? Math.round((c.scraped / c.total) * 100) : 0}% · 豆瓣本地缓存` },
      { key: 'aligned', top: '🟢 已对齐', num: c.aligned, sub: '偏移 ≤ 0.35s，无需处理' },
      { key: 'calibrated', top: '🟡 已校准', num: c.calibrated, sub: '已自动重写时间轴（留备份）' },
      { key: 'mismatch', top: '🔴 需换源', num: c.mismatch, sub: c.mismatch ? '⚠ 点击筛选并换源处理' : '没有异常字幕' },
      { key: 'none', top: '⚪ 缺字幕', num: c.none, sub: c.matched ? `另有 ${c.matched} 部极速已配待对轴` : (c.unchecked ? `另有 ${c.unchecked} 部待检查` : '可一键自动检索并校准') },
    ];
    host.innerHTML = cards.map((k) => `
      <button class="stat-card ${state.statusFilter === k.key ? 'active' : ''}" data-status="${k.key}" title="${esc(k.sub)}">
        <span class="sc-glow"></span>
        <div class="sc-top">${esc(k.top)}</div>
        <div class="sc-num">${k.num}</div>
        <div class="sc-sub">${esc(k.sub)}</div>
      </button>`).join('');
  }

  function countForFilter(key) {
    const c = computeCounts();
    if (key === 'all') return c.total;
    return c[key] !== undefined ? c[key] : 0;
  }

  function renderTabs() {
    const host = $('#status-tabs');
    if (!host) return;
    host.innerHTML = TABS.map((t) => `
      <button class="tab ${t.cls} ${state.statusFilter === t.key ? 'active' : ''}" data-status="${t.key}" role="tab" aria-selected="${state.statusFilter === t.key}">
        ${t.emoji ? `${t.emoji} ` : ''}${esc(t.label)} <span class="tab-count">${countForFilter(t.key)}</span>
      </button>`).join('');
  }

  function renderFilterOptions() {
    const movies = state.movies;
    const genreSel = $('#filter-genre'); const yearSel = $('#filter-year'); const folderSel = $('#filter-folder'); const sortSel = $('#sort-by');
    if (!genreSel || !yearSel || !folderSel || !sortSel) return;
    const genres = new Map(); const years = new Map();
    for (const m of movies) {
      for (const g of (m.meta && m.meta.genres) || []) {
        if (!g) continue;
        genres.set(g, (genres.get(g) || 0) + 1);
      }
      const y = movieYear(m);
      if (y) years.set(y, (years.get(y) || 0) + 1);
    }
    const genreList = Array.from(genres.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN')).map((x) => x[0]);
    const yearList = Array.from(years.keys()).sort((a, b) => Number(b) - Number(a));
    if (state.genre && !genres.has(state.genre)) state.genre = '';
    if (state.year && !years.has(state.year)) state.year = '';
    genreSel.innerHTML = `<option value="">全部类型</option>${genreList.map((g) => `<option value="${esc(g)}">${esc(g)} (${genres.get(g)})</option>`).join('')}`;
    yearSel.innerHTML = `<option value="">全部年份</option>${yearList.map((y) => `<option value="${esc(y)}">${esc(y)} (${years.get(y)})</option>`).join('')}`;
    const folders = (state.config && state.config.folders) || [];
    if (state.folder && !folders.some((f) => f.id === state.folder)) state.folder = '';
    folderSel.innerHTML = `<option value="">全部目录</option>${folders.map((f) => `<option value="${esc(f.id)}">${esc(f.name)}</option>`).join('')}`;
    genreSel.value = state.genre;
    yearSel.value = state.year;
    folderSel.value = state.folder;
    sortSel.value = state.sort;
  }

  function renderActiveFilters() {
    const host = $('#active-filters');
    if (!host) return;
    const chips = [];
    if (state.statusFilter !== 'all') chips.push({ key: 'status', label: FILTER_LABEL[state.statusFilter] || state.statusFilter });
    if (state.genre) chips.push({ key: 'genre', label: `类型：${state.genre}` });
    if (state.year) chips.push({ key: 'year', label: `年份：${state.year}` });
    if (state.folder) {
      const f = ((state.config && state.config.folders) || []).find((x) => x.id === state.folder);
      chips.push({ key: 'folder', label: `目录：${f ? f.name : state.folder}` });
    }
    if (state.query.trim()) chips.push({ key: 'query', label: `搜索：${state.query.trim()}` });
    if (!chips.length) { host.innerHTML = ''; return; }
    host.innerHTML = chips.map((c) => `<span class="chip">${esc(c.label)}<button data-clear-filter="${c.key}" title="移除筛选">✕</button></span>`).join('');
  }

  // ------------------------------------------------------------------ filtering / grid
  function haystack(m) {
    const parts = [
      m.filename, ...((m.parsed && m.parsed.queries) || []), m.parsed && m.parsed.cleanTitle, m.parsed && m.parsed.rawStem,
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
    if (state.genre) list = list.filter((m) => (m.meta && m.meta.genres || []).includes(state.genre));
    if (state.year) list = list.filter((m) => movieYear(m) === state.year);
    if (state.folder) list = list.filter((m) => m.folderId === state.folder);
    const titleOf = (m) => movieTitle(m);
    if (state.sort === 'title') list.sort((a, b) => titleOf(a).localeCompare(titleOf(b), 'zh-CN'));
    else if (state.sort === 'year') list.sort((a, b) => (Number(movieYear(b)) || 0) - (Number(movieYear(a)) || 0));
    else if (state.sort === 'rating') list.sort((a, b) => ((b.meta && b.meta.rating) || 0) - ((a.meta && a.meta.rating) || 0));
    else if (state.sort === 'status') {
      const prio = { mismatch: 0, none: 1, unchecked: 2, matched: 3, calibrated: 4, aligned: 5 };
      list.sort((a, b) => (prio[subStatusOf(a)] - prio[subStatusOf(b)]) || titleOf(a).localeCompare(titleOf(b), 'zh-CN'));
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
    const orig = movieOrig(m);
    const year = movieYear(m);
    const genres = ((m.meta && m.meta.genres) || []).slice(0, 2).join(' / ');
    const st = subStatusOf(m);
    const sm = STATUS_META[st];
    const url = posterUrl(m);
    const scraped = isScraped(m);
    const rating = m.meta && m.meta.rating ? `★ ${Number(m.meta.rating).toFixed(1)}` : '';
    const alert = st === 'mismatch'
      ? '<div class="poster-alert">⚠ 建议换源</div>'
      : (!scraped ? '<div class="poster-unscraped">待刮削</div>' : '');
    const metaLine = [year || '年份未知', m.durationSec ? fmtDurClock(m.durationSec) : '', genres].filter(Boolean).join(' · ');
    const subline = orig || (m.parsed && m.parsed.rawStem && m.parsed.rawStem !== title ? m.parsed.rawStem : '') || '　';
    return `<article class="movie-card" data-id="${esc(m.id)}" tabindex="0" role="button" aria-label="${esc(title)} 详情">
      <div class="poster">
        ${placeholderHtml(m)}
        ${url ? `<img src="${esc(url)}" decoding="async" alt="">` : ''}
        ${rating ? `<div class="poster-rating">${esc(rating)}</div>` : ''}
        ${alert}
        <div class="poster-status st-${st}">${sm.emoji} ${esc(sm.label)}</div>
        <div class="card-hover"><span>查看详情</span></div>
      </div>
      <div class="card-body">
        <div class="card-title" title="${esc(title)}">${esc(title)}</div>
        <div class="card-meta">${esc(metaLine)}</div>
        <div class="card-sub">${esc(subline)}</div>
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
    renderActiveFilters();
    renderAiSearchBanner();
    if (!state.movies.length) {
      grid.innerHTML = '';
      const hasFolders = state.config && state.config.folders && state.config.folders.length > 0;
      empty.classList.remove('hidden');
      empty.innerHTML = `
        <div class="empty-ico">🎬</div>
        <div class="empty-title">影库还是空的</div>
        <div class="empty-desc">把电影所在文件夹或外接硬盘添加到影片库，CineVault 会递归扫描视频（忽略 &lt;50MB 小文件和样片/预告片）、清洗中英文片名，并从豆瓣抓取海报和简介。</div>
        <div class="empty-actions">
          <button class="btn btn-primary" data-empty-action="add-folder">＋ 添加影片目录</button>
          ${hasFolders ? '<button class="btn btn-ghost" data-empty-action="scan-all">⟳ 扫描全部目录</button>' : ''}
          <button class="btn btn-ghost" data-empty-action="settings">打开设置</button>
        </div>`;
      return;
    }
    if (!list.length) {
      grid.innerHTML = '';
      empty.classList.remove('hidden');
      const semEmpty = state.aiSemantic && !state.aiSemantic.loading && !state.aiSemantic.error && Array.isArray(state.aiSemantic.ids) && !state.aiSemantic.ids.length;
      empty.innerHTML = semEmpty
        ? `<div class="empty-ico">✦</div>
        <div class="empty-title">AI 没有找到匹配的影片</div>
        <div class="empty-desc">AI 对「${esc(state.aiSemantic.query)}」的找片结果为空${state.aiSemantic.reason ? `：${esc(state.aiSemantic.reason)}` : '。可以换个说法再试，或先补全海报资料（类型 / 简介 / 评分）让 AI 更懂你的片库'}。</div>
        <div class="empty-actions">
          <button class="btn btn-primary" data-empty-action="clear-ai-search">退出 AI 找片</button>
          <button class="btn btn-ghost" data-empty-action="clear-filters">清空全部筛选</button>
        </div>`
        : `<div class="empty-ico">🔍</div>
        <div class="empty-title">没有符合条件的影片</div>
        <div class="empty-desc">当前筛选下没有结果。可以清空搜索关键词，或切回「全部」字幕状态。</div>
        <div class="empty-actions">
          <button class="btn btn-primary" data-empty-action="clear-filters">清空全部筛选</button>
          <button class="btn btn-ghost" data-empty-action="scan-all">⟳ 增量扫描</button>
        </div>`;
      return;
    }
    empty.classList.add('hidden');
    grid.innerHTML = list.map(cardHtml).join('');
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
    if (s.loading) text = `✦ AI 正在从片库中挑选：「${s.query}」…`;
    else if (s.error) text = `AI 找片失败：${s.error}`;
    else text = `✦ AI 语义找片：「${s.query}」→ 推荐 ${s.ids.length} 部${s.reason ? ` · ${s.reason}` : ''}`;
    host.innerHTML = `<span class="asb-ico">✦</span><span class="asb-text">${esc(text)}</span><span class="sn-actions"><button class="btn btn-tiny btn-ghost" data-ai-clear="1">✕ 退出 AI 找片</button></span>`;
  }

  async function runAiSemanticSearch() {
    const cur = state.aiSemantic;
    if (cur && cur.loading) return;
    const ai = state.ai;
    if (!ai || !ai.enabled) {
      showToast('AI 智能助手未开启：请先在「AI 智能助手」面板开启本地小模型或云端 API', 'warn', 5200);
      switchView('ai');
      return;
    }
    const input = $('#search-input');
    const q = (input ? input.value : state.query || '').trim();
    if (!q) {
      showToast('请输入想找的影片描述，例如「找几部轻松治愈的日本高分电影」', 'info', 4200);
      if (input) input.focus();
      return;
    }
    if (!state.movies.length) { showToast('影片库为空，请先扫描影片后再使用 AI 找片', 'warn', 4200); return; }
    const token = (state._aiSearchToken = (state._aiSearchToken || 0) + 1);
    state.aiSemantic = { query: q, loading: true, ids: [], reason: '', error: '' };
    renderAiSearchBanner(); renderGrid();
    try {
      const res = await invoke('ai:semanticSearch', q);
      if (token !== state._aiSearchToken) return;
      state.aiSemantic = { query: q, loading: false, ids: Array.isArray(res && res.ids) ? res.ids : [], reason: (res && res.reason) || '', error: '' };
      renderAiSearchBanner(); renderGrid();
      const n = state.aiSemantic.ids.length;
      showToast(n ? `✦ AI 为你挑出 ${n} 部影片${res.reason ? `：${res.reason}` : ''}` : 'AI 没有找到特别匹配的影片，可以换个说法再试', n ? 'success' : 'info', 4800);
    } catch (err) {
      if (token !== state._aiSearchToken) return;
      state.aiSemantic = { query: q, loading: false, ids: [], reason: '', error: (err && err.message) || 'AI 找片失败' };
      renderAiSearchBanner(); renderGrid();
      showToast(state.aiSemantic.error, 'error', 5600);
    }
  }

  // ------------------------------------------------------------------ queue dock
  function qdItemHtml(type, job) {
    if (type === 'pipeline') return qdPipelineHtml(job);
    const alignTitle = job.phaseLabel
      ? `字幕处理 · ${job.phaseLabel}`
      : (job.mode === 'subtitle-only' ? '极速配字幕（仅时长比对）' : '字幕检查与校准');
    const titles = { scan: '扫描影片库', scrape: '刮削海报与资料', align: alignTitle };
    const statusText = { running: '进行中', paused: '已暂停', done: '已完成', error: '出错' };
    const total = Number(job.total) || 0;
    const processed = Number(job.processed) || 0;
    let pct = total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : (job.status === 'done' ? 100 : 0);
    let stats = '';
    if (type === 'scan') {
      stats = `${processed} / ${total} · 新增 ${job.added || 0} · 更新 ${job.updated || 0} · 跳过 ${job.skipped || 0}${job.removed ? ` · 清理 ${job.removed}` : ''}${job.failed ? ` · 失败 ${job.failed}` : ''}`;
    } else if (type === 'scrape') {
      stats = `${processed} / ${total} · 成功 ${job.succeeded || 0} · 失败 ${job.failed || 0}${job.skipped ? ` · 跳过 ${job.skipped}` : ''}`;
    } else if (job.phase === 'download' && job.status !== 'done') {
      const dlTotal = Number(job.downloadTotal) || total || 1;
      const dlDone = Number(job.downloaded) || 0;
      const dlIdx = Number(job.downloadIndex) || 0;
      pct = Math.min(99, Math.round((Math.max(dlDone, dlIdx) / Math.max(1, total)) * 100));
      stats = `阶段 1/2 极速配字幕 · 已下载 ${dlDone} / 待配 ${dlTotal}${job.failed ? ` · 失败 ${job.failed}` : ''}`;
    } else {
      const matchedPart = (job.matched || job.mode === 'subtitle-only') ? ` 🔵${job.matched || 0}` : '';
      stats = `${processed} / ${total} · 🟢${job.aligned || 0} 🟡${job.calibrated || 0}${matchedPart} 🔴${job.mismatch || 0} ⚪${job.none || 0}${job.failed ? ` · 失败 ${job.failed}` : ''}`;
    }
    const currentText = job.status === 'error'
      ? (job.error || '任务失败')
      : job.status === 'done'
        ? (job.message || '全部完成')
        : (job.status === 'paused' ? `已暂停${job.current ? ` · ${job.current}` : ''}` : (job.current || '准备中…'));
    let ctl = '';
    if (job.status === 'running') ctl = `<button class="btn btn-tiny btn-ghost" data-q-action="pause" data-job="${type}">暂停</button>`;
    else if (job.status === 'paused') ctl = `<button class="btn btn-tiny btn-accent" data-q-action="resume" data-job="${type}">继续</button>`;
    else ctl = `<button class="btn btn-tiny btn-ghost" data-q-action="dismiss" data-job="${type}">关闭</button>`;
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
    const statusText = { running: '进行中', paused: '已暂停', done: '已完成', error: '出错' };
    const stageKey = job.stage === 'done' || !job.stage ? '' : job.stage;
    const sub = stageKey ? (state.jobs[stageKey] || {}) : {};
    const total = Number(sub.total) || 0;
    const processed = Number(sub.processed) || 0;
    const stageIdx = Number(job.stageIndex) || 1;
    let pct = job.status === 'done' || job.status === 'error' ? 100 : Math.round((((job.status === 'running' ? stageIdx - 1 : stageIdx) + (total > 0 ? processed / total : 0)) / 3) * 100);
    pct = Math.max(0, Math.min(100, pct));
    const stageNames = { pending: '待开始', running: '进行中', done: '已完成', error: '出错', paused: '已暂停' };
    const stages = (job.stages || []).map((st) => {
      let cls = st.status || 'pending';
      if (cls === 'pending' && job.status === 'paused' && st.key === job.stage) cls = 'paused';
      const label = stageNames[cls] || cls;
      return `<span class="qd-stage ${esc(cls)}">${esc(st.label)} · ${esc(label)}</span>`;
    }).join('');
    let stats = `${stageIdx}/3 个阶段`;
    if (sub && total > 0) stats += ` · ${processed} / ${total}`;
    if (job.status === 'done' && job.scanned) stats += ` · 扫描 ${job.scanned} 部`;
    const currentText = job.status === 'error' ? (job.error || '一键流程失败') : job.status === 'done' ? (job.message || '全部完成') : job.status === 'paused' ? `已暂停 · ${job.stageLabel || ''}${sub.current ? ` · ${sub.current}` : ''}` : (sub.current ? `${job.message || ''} · ${sub.current}` : (job.message || job.stageLabel || '准备中…'));
    let ctl = '';
    if (job.status === 'running') ctl = '<button class="btn btn-tiny btn-ghost" data-q-action="pause" data-job="pipeline">暂停</button>';
    else if (job.status === 'paused') ctl = '<button class="btn btn-tiny btn-accent" data-q-action="resume" data-job="pipeline">继续</button>';
    else ctl = '<button class="btn btn-tiny btn-ghost" data-q-action="dismiss" data-job="pipeline">关闭</button>';
    return `<div class="qd-item">
      <div class="qd-top">
        <span class="qd-title">⟳ 一键扫描并匹配海报字幕</span>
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
    dock.innerHTML = `<div class="qd-head"><span class="qd-live">任务队列</span><span>${anyRunning ? '后台运行中，可继续浏览' : '已暂停 / 已结束'}</span></div>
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
      showToast(err.message || '任务控制失败', 'error');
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
    renderSidebar();
    renderScanNotice();
    renderStats();
    renderTabs();
    renderFilterOptions();
    renderGrid();
    renderSettings();
    renderQueueDock();
    if (state.view === 'ai') renderAiPanel();
  }

  // ------------------------------------------------------------------ actions
  async function startScan(folderId = null, opts = {}) {
    const payload = { ...(folderId ? { folderId } : {}), ...opts };
    const job = await invoke('scan:start', payload);
    applyJob('scan', job);
    if (job.movieDirNotice) setScanNotice(job);
    if (job.status === 'done') showToast(job.message || '没有发现大于 50MB 的视频文件（样片/预告片已自动忽略）', 'warn', 4600);
    else if (job.total === 0) showToast(job.movieDirNotice || '目录中没有发现可入库的视频文件', 'warn', 5200);
    else if (job.movieDirNotice) showToast(job.movieDirNotice, 'info', 5600);
    else showToast(`开始扫描：发现 ${job.total} 个视频（已忽略小于 50MB 的文件与样片/预告片）`, 'info', 4200);
  }

  async function startScrape() {
    const job = await invoke('scrape:start', { autoAlign: true });
    applyJob('scrape', job);
    if (job.status === 'done' && (!job.total || job.total === 0)) showToast(job.message || '所有影片均已有海报与资料', 'info');
    else if (job.total > 0) showToast(`开始刮削 ${job.total} 部影片：豆瓣直连（异常自动 IMDb 兜底），完成后自动为缺字幕影片配字幕并对轴`, 'info', 4800);
  }

  async function startAlignAll(ids = null) {
    const mode = currentAlignMode();
    const job = await invoke('align:startAll', ids ? { ids, mode } : { mode });
    applyJob('align', job);
    if (!job.total || job.total === 0) showToast('影片库为空，请先添加目录并扫描影片', 'warn');
    else if (mode === 'subtitle-only') showToast(`极速模式：共 ${job.total} 部；先批量极速配齐缺字幕影片，再做快速时长比对（不对轴）`, 'info', 4600);
    else showToast(`标准模式：共 ${job.total} 部；先批量配齐缺字幕影片，再用三段 Fast-Seek 快速对轴`, 'info', 4600);
  }

  async function startPipeline(opts = {}) {
    const mode = opts.alignMode || currentAlignMode();
    const job = await invoke('pipeline:start', { alignMode: mode, ...opts });
    applyJob('pipeline', job);
    if (job.status === 'done') showToast(job.message || '一键流程已完成', 'success', 4800);
    else if (job.status === 'paused') showToast('已有一键流程处于暂停状态，可点击「继续」断点续传', 'info', 4600);
    else if (mode === 'subtitle-only') showToast('开始一键流程（极速模式）：1/3 扫描目录 → 2/3 刮削海报 → 3/3 批量极速配字幕（仅时长比对）', 'info', 4800);
    else showToast('开始一键流程（标准模式）：1/3 扫描目录 → 2/3 刮削海报 → 3/3 先配字幕再三段 Fast-Seek 快速对轴', 'info', 4800);
    return job;
  }

  async function onPipelineButton(btn) {
    const st = state.jobs.pipeline.status;
    if (st === 'running') { showToast('一键流程正在进行中，可在右下角任务浮窗查看阶段、暂停或继续', 'info'); return; }
    await withBtnBusy(btn, async () => {
      if (st === 'paused') {
        applyJob('pipeline', await invoke('pipeline:resume'));
        showToast(`已继续一键流程（${state.jobs.pipeline.stageLabel || ''}，断点续传）`, 'info');
      } else {
        await startPipeline({});
      }
    });
  }

  function pipelineBusy() {
    if (state.jobs.pipeline && state.jobs.pipeline.status === 'running') {
      showToast('一键流程正在进行中，可在右下角任务浮窗暂停或继续', 'info');
      return true;
    }
    return false;
  }

  async function onScanButton(btn) {
    if (pipelineBusy()) return;
    const st = state.jobs.scan.status;
    if (st === 'running') { showToast('扫描正在进行中，可在右下角任务浮窗暂停或继续', 'info'); return; }
    await withBtnBusy(btn, async () => {
      if (st === 'paused') { applyJob('scan', await invoke('scan:resume')); showToast('已继续扫描', 'info'); }
      else await startScan(null);
    });
  }
  async function onScrapeButton(btn) {
    if (pipelineBusy()) return;
    const st = state.jobs.scrape.status;
    if (st === 'running') { showToast('刮削正在进行中，可在右下角任务浮窗暂停或继续', 'info'); return; }
    await withBtnBusy(btn, async () => {
      if (st === 'paused') { applyJob('scrape', await invoke('scrape:resume')); showToast('已继续刮削（继续自动配字幕与对轴）', 'info'); }
      else await startScrape();
    });
  }
  async function onAlignButton(btn) {
    if (pipelineBusy()) return;
    const st = state.jobs.align.status;
    if (st === 'running') { showToast('字幕批量检查正在进行中，可在右下角任务浮窗暂停或继续', 'info'); return; }
    await withBtnBusy(btn, async () => {
      if (st === 'paused') { applyJob('align', await invoke('align:resumeAll')); showToast('已继续字幕检查（断点续传）', 'info'); }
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
      showToast(`已添加目录：${folder ? folder.name : picked}，开始扫描…`, 'success');
      try {
        await startScan(folder ? folder.id : null);
      } catch (err) {
        showToast(err.message || '自动扫描失败', 'warn', 4800);
      }
    });
  }

  async function removeFolderFlow(btn, folderId) {
    const folder = state.config && state.config.folders.find((f) => f.id === folderId);
    if (!folder) return;
    const count = state.movies.filter((m) => m.folderId === folderId).length;
    const ok = window.confirm(`从影片库移除目录「${folder.name}」及其 ${count} 条影片记录？\n\n只移除影库记录与缓存，不会删除硬盘上的视频、字幕或任何文件。`);
    if (!ok) return;
    await withBtnBusy(btn, async () => {
      const res = await invoke('folder:remove', folderId);
      state.config = res.config;
      renderSettings(); renderSidebar(); renderFilterOptions();
      await refreshLibrary();
      showToast(`已移除目录「${folder.name}」（硬盘文件未改动）`, 'success');
    });
  }

  async function saveKeyFlow(btn, which, inputSel) {
    const input = $(inputSel);
    const val = input ? input.value.trim() : '';
    if (!val) { showToast(`请输入 ${which === 'tmdb' ? 'TMDB API Key' : 'ASSRT Token'}` , 'warn'); return; }
    await withBtnBusy(btn, async () => {
      const payload = which === 'tmdb' ? { tmdbKey: val } : { assrtToken: val };
      const cfg = await invoke('config:update', payload);
      state.config = cfg;
      renderSettings();
      showToast(`${which === 'tmdb' ? 'TMDB API Key' : 'ASSRT Token'} 已保存到本机（不会回显）`, 'success');
    });
  }
  async function clearKeyFlow(btn, which) {
    await withBtnBusy(btn, async () => {
      const payload = which === 'tmdb' ? { clearTmdbKey: true } : { clearAssrtToken: true };
      const cfg = await invoke('config:update', payload);
      state.config = cfg;
      renderSettings();
      showToast(`已清除 ${which === 'tmdb' ? 'TMDB API Key' : 'ASSRT Token'}`, 'info');
    });
  }

  // ------------------------------------------------------------------ settings view
  function updaterStatusBadgeHtml(u) {
    if (!u) return '<span class="key-badge unset">就绪</span>';
    if (u.status === 'checking') return '<span class="key-badge unset">检查中…</span>';
    if (u.status === 'downloading') return `<span class="key-badge set">下载中 ${Math.max(0, Math.min(100, Number(u.percent) || 0))}%</span>`;
    if (u.status === 'downloaded') return `<span class="key-badge set">v${esc(u.latestVersion)} 已就绪</span>`;
    if (u.status === 'installing') return '<span class="key-badge set">正在安装更新…</span>';
    if (u.status === 'available' && u.updateAvailable) return `<span class="key-badge set">发现新版 v${esc(u.latestVersion)}</span>`;
    if (u.status === 'up-to-date') return '<span class="key-badge set">已是最新</span>';
    if (u.status === 'error') return '<span class="key-badge unset" style="color:#ffc2c7;border-color:rgba(255,107,118,.4)">检查/下载失败</span>';
    return '<span class="key-badge unset">未检查</span>';
  }

  function updaterProgressLine(u) {
    if (!u) return '';
    if (u.status === 'downloaded') {
      const shaText = u.checksumVerified ? ' · SHA-256 校验通过' : '';
      return `下载完成（${fmtBytes(u.receivedBytes || u.totalBytes || u.assetSize || 0)}）${shaText}，可点击「立即重启并完成更新」`;
    }
    if (u.status === 'downloading') {
      const pct = Math.max(0, Math.min(100, Number(u.percent) || 0));
      const sizeStr = u.totalBytes > 0
        ? `${fmtBytes(u.receivedBytes || 0)} / ${fmtBytes(u.totalBytes)}`
        : fmtBytes(u.receivedBytes || 0);
      const speedStr = u.speedBps > 0 ? ` · ${fmtBytes(u.speedBps)}/s` : '';
      return `正在下载 ${u.assetName || '更新包'}：${pct}%（${sizeStr}）${speedStr}`;
    }
    if (u.status === 'installing') return '正在解压校验新版本，即将重启影库管家…';
    return '';
  }

  function updaterCardHtml(cfg) {
    const u = state.updater || {
      status: 'idle',
      currentVersion: (cfg && cfg.version) || (state.info && state.info.version) || '1.1.0',
      updateAvailable: false,
    };
    const curVer = u.currentVersion || (cfg && cfg.version) || '—';
    const lastChecked = u.lastCheckedAt ? fmtDateTime(u.lastCheckedAt) : '尚未检查';
    const isBusy = u.status === 'checking' || u.status === 'downloading' || u.status === 'installing';
    const hasUpdate = Boolean(u.updateAvailable && u.latestVersion);
    const pct = Math.max(0, Math.min(100, Number(u.percent) || 0));
    const notesText = String(u.releaseNotes || '').trim();
    const notesPreview = notesText.length > 1600 ? `${notesText.slice(0, 1600)}\n…` : notesText;

    const releaseBoxHtml = hasUpdate ? `
      <div class="update-release-box ${u.status === 'downloaded' ? 'ready' : ''}" id="updater-release-box">
        <div class="update-release-head">
          <span class="update-release-ver">⬆ 新版本 v${esc(u.latestVersion)}</span>
          ${u.publishedAt ? `<span class="update-release-meta">发布于 ${esc(fmtDateTime(u.publishedAt))}</span>` : ''}
          ${u.assetName ? `<span class="update-release-meta">· <span class="mono">${esc(u.assetName)}</span>${u.assetSize ? `（${fmtBytes(u.assetSize)}）` : ''}</span>` : ''}
        </div>
        ${notesPreview ? `<pre class="update-notes" id="updater-release-notes">${esc(notesPreview)}</pre>` : '<div class="update-release-meta">本次发布未附带详细更新日志。</div>'}
        ${(u.status === 'downloading' || u.status === 'downloaded' || u.status === 'installing') ? `
          <div class="update-progress-wrap" id="updater-progress-wrap">
            <div class="ai-progress ${u.status === 'downloaded' ? 'done' : ''}" id="updater-progress-bar"><i style="width:${pct}%"></i></div>
            <div class="update-progress-text" id="updater-progress-text">${esc(updaterProgressLine(u))}</div>
          </div>` : ''}
      </div>` : '';

    const msgHtml = u.status === 'error' && u.error
      ? `<div class="update-msg error" id="updater-error-msg">⚠ ${esc(u.error)}</div>`
      : (u.status === 'up-to-date'
        ? `<div class="update-msg ok">✓ 当前已是最新版本（v${esc(curVer)}）。</div>`
        : '');

    const blockedHtml = hasUpdate && u.installBlockedReason
      ? `<div class="update-msg warn" id="updater-blocked-msg">ℹ ${esc(u.installBlockedReason)}</div>`
      : '';

    const actionButtons = [
      `<button class="btn btn-ghost btn-small" id="btn-updater-check" data-settings-action="updater-check" ${isBusy ? 'disabled' : ''}>${u.status === 'checking' ? '正在检查…' : '⟳ 检查更新'}</button>`,
    ];
    if (hasUpdate && u.status !== 'downloading' && u.status !== 'downloaded' && u.status !== 'installing') {
      actionButtons.push(`<button class="btn btn-primary btn-small" id="btn-updater-download" data-settings-action="updater-download">⬇ 下载更新 v${esc(u.latestVersion)}</button>`);
    }
    if (u.status === 'downloading') {
      actionButtons.push('<button class="btn btn-danger btn-small" id="btn-updater-cancel" data-settings-action="updater-cancel">✕ 取消下载</button>');
    }
    if (u.status === 'downloaded') {
      actionButtons.push(`<button class="btn btn-primary btn-small" id="btn-updater-install" data-settings-action="updater-install">⟳ 立即重启并完成更新</button>`);
    }
    if (u.releaseUrl) {
      actionButtons.push('<button class="btn btn-ghost btn-small" data-settings-action="updater-open-release">查看发布页 ↗</button>');
    }

    return `
      <section class="card" id="settings-update-card">
        <div class="card-head">
          <h2><span class="h-ico">⬆</span>软件更新</h2>
          <span id="updater-status-badge">${updaterStatusBadgeHtml(u)}</span>
        </div>
        <p class="hint">直连 GitHub Releases 检查新版，应用内流式下载更新包并进行 <b>SHA-256 完整性校验</b> 与本地签名校验，一键重启自动替换升级，保留全部影库与配置。网络不佳时可在下方填写可选 GitHub 加速镜像前缀。</p>
        <div class="info-grid">
          <div class="k">当前版本</div><div class="v"><b>v${esc(curVer)}</b>${u.platform ? ` · ${esc(u.platform)}/${esc(u.arch || '')}` : ''}${u.isPortable ? ' · Portable 便携版' : ''}</div>
          <div class="k">最近检查</div><div class="v" id="updater-last-checked">${esc(lastChecked)}</div>
        </div>
        ${releaseBoxHtml}
        ${msgHtml}
        ${blockedHtml}
        <div class="card-actions">${actionButtons.join('')}</div>
        <div class="update-prefs">
          <label class="update-toggle">
            <input type="checkbox" id="updater-auto-check" data-settings-action="updater-auto-check" ${cfg.autoCheckUpdates !== false ? 'checked' : ''}>
            <span>启动时自动静默检查更新（离线或超时不打扰）</span>
          </label>
          <div class="key-row">
            <input class="input" id="updater-mirror-input" type="text" autocomplete="off" spellcheck="false" value="${esc(cfg.updateMirror || '')}" placeholder="可选 GitHub 下载加速镜像前缀，如 https://gh-proxy.com/（留空直连）">
            <button class="btn btn-accent btn-small" data-settings-action="save-update-mirror">保存镜像</button>
            <button class="btn btn-ghost btn-small" data-settings-action="clear-update-mirror" ${cfg.updateMirror ? '' : 'disabled'}>清除</button>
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
      showToast(`发现新版本 v${next.latestVersion}，可在「设置与数据源 → 软件更新」一键下载更新`, 'info', 6000);
    } else if (next.status === 'downloaded' && next.latestVersion && state.updaterReadyNotifiedVersion !== next.latestVersion) {
      state.updaterReadyNotifiedVersion = next.latestVersion;
      showToast(`新版本 v${next.latestVersion} 已下载并校验通过，前往设置页即可一键重启更新`, 'success', 6000);
    }
  }

  function jumpToUpdaterCard() {
    switchView('settings');
    setTimeout(() => {
      const card = $('#settings-update-card');
      if (card) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 30);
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
            <div class="folder-name">${esc(f.name)} <span style="color:var(--faint);font-weight:500">· ${count} 部</span></div>
            <div class="folder-path" title="${esc(f.path)}">${esc(f.path)}</div>
          </div>
          <div class="folder-actions">
            <select class="select" data-settings-action="folder-scan-mode" data-id="${esc(f.id)}" title="该目录的扫描模式" style="padding:5px 24px 5px 8px;font-size:11.5px;border-radius:8px;background-color:rgba(255,255,255,.04);color:var(--text);border:1px solid var(--line)">
              <option value="smart" ${(f.scanMode || 'smart') === 'smart' ? 'selected' : ''}>智能优先「电影」目录</option>
              <option value="full" ${f.scanMode === 'full' ? 'selected' : ''}>强制全盘扫描</option>
            </select>
            <button class="btn btn-tiny btn-ghost" data-settings-action="scan-folder" data-id="${esc(f.id)}">扫描</button>
            <button class="btn btn-tiny btn-danger" data-settings-action="remove-folder" data-id="${esc(f.id)}">移除</button>
          </div>
        </div>`;
      }).join('')
      : '<div class="settings-empty">还没有添加影片目录。<br>可以添加外接硬盘里的「电影」文件夹，或分散在多个盘里的多个目录；添加后会自动开始扫描。</div>';
    const tmdbBadge = cfg.tmdbKeySet ? '<span class="key-badge set">已配置</span>' : '<span class="key-badge unset">未配置（可选）</span>';
    const assrtBadge = cfg.assrtTokenSet ? '<span class="key-badge set">已配置</span>' : '<span class="key-badge unset">未配置（可选）</span>';
    const info = state.info || {};
    root.innerHTML = `
      <section class="card">
        <div class="card-head">
          <h2><span class="h-ico">▣</span>影片目录</h2>
          <button class="btn btn-primary btn-small" data-settings-action="add-folder">＋ 添加文件夹 / 外接硬盘</button>
        </div>
        <p class="hint"><b>多级智能扫描</b>：第 1 级先浅层（目录自身 + 1～2 层）寻找名为「电影 / Movies / Movie / Films / 影视 / 影片」的文件夹，找到就只扫描该电影目录（其下所有子目录都会递归）；找不到才进入第 2 级回退全盘递归，并自动跳过相机/手机媒体目录（DCIM、Blackmagic cam、Camera、Screenshots…）与流水号文件名（A001_…、DSC…、IMG_…、VID_…、lv_0_…）。每个目录可在上方切换「智能优先」或「强制全盘扫描」。支持 <span class="mono">.mp4 .mkv .avi .mov .wmv .flv .ts .m2ts .webm .rmvb</span>，忽略小于 50MB 的文件、sample / trailer 样片和隐藏目录；增量扫描只处理新增或变化的文件。同目录外挂字幕（<span class="mono">片名.srt / 片名.zh.srt / .ass</span> 等）自动识别。</p>
        ${foldersHtml}
      </section>

      ${updaterCardHtml(cfg)}

      <section class="card">
        <div class="card-head"><h2><span class="h-ico">✦</span>豆瓣刮削 + IMDb 兜底（免代理、免 Key）</h2><span class="key-badge set">已启用</span></div>
        <p class="hint">中英文片名都先走豆瓣联想接口（串行间隔 2.2～3.2 秒随机抖动，减少连续请求被风控）；遇到 403 need_login / 429 会自动退避（首次 15 秒、再次 35 秒）、更换全新 bid 重试一次；仍被限流或豆瓣未命中、英文片名时自动切换到 <b>IMDb 公共 suggestion 接口</b> 取片名/年份/主演与海报（<span class="mono">m.media-amazon.com</span> 由主进程直连下载缓存到 <span class="mono">covers/</span>），并标注「IMDb 兜底（豆瓣限流时可用补全更新中文资料）」。批量刮削不会因风控中断队列；自动匹配把握不足的影片会标成「待刮削」，可在详情页「重新匹配影片」搜索豆瓣 / IMDb 候选人工纠偏。</p>
      </section>

      <section class="card">
        <div class="card-head">
          <h2><span class="h-ico">🤖</span>AI 智能助手（可选，默认关闭）</h2>
          ${(() => { const ai = state.ai; if (!ai) return '<span class="key-badge unset">读取中…</span>'; if (!ai.enabled) return '<span class="key-badge unset">未开启 · 经典模式</span>'; return `<span class="key-badge ${ai.ready ? 'set' : 'unset'}">${ai.ready ? '已开启' : '已开启 · 待配置'}</span>`; })()}
        </div>
        <p class="hint">关闭时为经典模式：多级扫盘、豆瓣/IMDb 刮削、迅雷配字幕与音轨对轴全部照常工作，零额外下载与内存占用。开启后多出 4 项能力：① 怪异/拼音/无规则文件名 AI 猜片名；② IMDb 英文资料汉化；③ 海报墙自然语言找片；④ 详情页 AI 字幕质量/机翻/错片抽检。<b>8GB 轻薄本推荐云端 API</b>（OpenAI 兼容，填写 Key 即用）；<b>16GB 及以上推荐本地小模型</b>（一键下载 Qwen2.5 GGUF，闲置 3 分钟自动释放内存）。</p>
        <div class="card-actions">
          <button class="btn btn-accent btn-small" data-settings-action="open-ai">🤖 打开 AI 智能助手面板</button>
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <h2><span class="h-ico">🎨</span>TMDB API Key（可选增强）</h2>
          ${tmdbBadge}
        </div>
        <p class="hint">豆瓣未命中或匹配度过低时，作为备用资料源与备用海报源（<span class="mono">api.tmdb.org</span> / <span class="mono">image.tmdb.org</span>）；配置后「重新匹配」也会同时返回 TMDB 候选。Key 只保存在本机数据目录的配置文件中，界面不会回显。</p>
        <div class="key-row">
          <input class="input" id="tmdb-key-input" type="password" autocomplete="off" spellcheck="false" placeholder="${cfg.tmdbKeySet ? '已保存（输入新 Key 可替换，不会回显）' : '粘贴 TMDB API Key（v3 auth）'}">
          <button class="btn btn-accent btn-small" data-settings-action="save-tmdb">保存 Key</button>
          <button class="btn btn-ghost btn-small" data-settings-action="clear-tmdb" ${cfg.tmdbKeySet ? '' : 'disabled'}>清除</button>
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <h2><span class="h-ico">⌕</span>ASSRT Token（可选备用字幕源）</h2>
          ${assrtBadge}
        </div>
        <p class="hint">字幕默认来自迅雷字幕（本地 CID 精确匹配 + 简体/双语/时长/格式综合排序），无需 Token。配置 ASSRT Token 后，当迅雷没有结果时会自动查询 ASSRT 作为补充；仅支持直接提供 <span class="mono">.srt / .ass / .ssa</span> 的文件，压缩包需手动下载。Token 只保存在本机，不会回显。</p>
        <div class="key-row">
          <input class="input" id="assrt-token-input" type="password" autocomplete="off" spellcheck="false" placeholder="${cfg.assrtTokenSet ? '已保存（输入新 Token 可替换，不会回显）' : '粘贴 ASSRT Token'}">
          <button class="btn btn-accent btn-small" data-settings-action="save-assrt">保存 Token</button>
          <button class="btn btn-ghost btn-small" data-settings-action="clear-assrt" ${cfg.assrtTokenSet ? '' : 'disabled'}>清除</button>
        </div>
      </section>

      <section class="card">
        <div class="card-head"><h2><span class="h-ico">◈</span>数据与运行环境</h2></div>
        <div class="info-grid">
          <div class="k">数据目录</div><div class="v"><span class="mono">${esc(cfg.dataDir)}</span></div>
          <div class="k">内置 ffmpeg</div><div class="v">${cfg.ffmpegFound ? '已就绪' : '<span style="color:#ff9aa2">未找到</span>'} · <span class="mono">${esc(cfg.ffmpegPath || '—')}</span></div>
          <div class="k">版本</div><div class="v">影库管家 CineVault v${esc(cfg.version)} · Electron ${esc(info.electron || '—')} · ${esc(cfg.platform)}/${esc(info.arch || '—')}${info.packaged ? ' · 已打包' : ' · 开发模式'}</div>
          <div class="k">本地文件</div><div class="v"><span class="mono">library.json</span> 影片库 · <span class="mono">config.json</span> 设置 · <span class="mono">covers/</span> 海报缓存 · <span class="mono">cache/</span> 详情缓存（全部原子写入）</div>
        </div>
        <div class="card-actions">
          <button class="btn btn-ghost btn-small" data-settings-action="open-data">打开数据目录</button>
          <button class="btn btn-ghost btn-small" data-settings-action="scan-all">⟳ 增量扫描全部目录</button>
          <button class="btn btn-ghost btn-small" data-settings-action="scrape-missing">✦ 补全缺失资料</button>
          <button class="btn btn-danger btn-small" data-settings-action="clear-library" title="仅清空软件内的影片索引与缓存海报，绝不会删除硬盘里的任何电影或字幕文件">🗑 一键清空片库（不删硬盘文件）</button>
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <h2><span class="h-ico">◎</span>音轨对轴与字幕规则</h2>
          <span class="key-badge set">${cfg.alignMode === 'subtitle-only' ? '极速模式 · 仅配字幕' : '标准模式 · 三段 Fast-Seek'}</span>
        </div>
        <div class="key-row" style="margin-top:8px">
          <label for="settings-align-mode" style="font-size:12.5px;color:var(--muted);font-weight:600">一键流程 / 批量字幕处理模式：</label>
          <select id="settings-align-mode" class="select" data-settings-action="align-mode" style="flex:1 1 320px;max-width:460px">
            <option value="standard" ${(cfg.alignMode || 'standard') === 'standard' ? 'selected' : ''}>标准模式：配字幕 + 三段 Fast-Seek 快速对轴（默认）</option>
            <option value="subtitle-only" ${cfg.alignMode === 'subtitle-only' ? 'selected' : ''}>极速模式：仅自动配字幕（只做快速时长比对，不对轴）</option>
          </select>
        </div>
        <p class="hint">批量处理采用<b>两阶段解耦</b>：先极速为全库缺字幕影片检索并下载字幕（外接机械盘也能十几秒配齐），再按所选模式执行校验。<b>标准模式</b>对 ≥10 分钟长片启用<b>三段 Fast-Seek 音轨抽样对轴</b>（<code>ffmpeg -ss … -t … -i</code> 容器关键帧秒跳，仅抽前 10% / 中 48% / 后 82% 各约 3.5～4 分钟，免读取整部几十 GB 蓝光原盘，提速 20～50 倍；若容器无索引则自动降级全片提取），以 20Hz FFT 互相关联合验证整体偏移与 25↔23.976 / 24↔23.976 帧率漂移；10 分钟以内短片保持全片提取。</p>
        <ul class="tips">
          <li><b>🟢 已对齐</b>：无帧率漂移、偏移 |offset| ≤ 0.35 秒且相关度达标，不改字幕文件。</li>
          <li><b>🟡 已校准</b>：高相关但偏移较大或存在帧率漂移；自动重写 <span class="mono">.srt/.ass</span> 时间戳，原始字幕备份为 <span class="mono">.orig.bak</span>。详情页可继续手动 ±0.1s / ±0.5s 微调，或一键「还原原字幕」。</li>
          <li><b>🔵 已配字幕</b>：极速模式下仅完成字幕检索下载与时长比对（未做音轨对轴）；随时可切回标准模式或在详情页点「重新检查对齐」执行三段 Fast-Seek 精准对轴。</li>
          <li><b>🔴 需换源</b>：相关度低、分段撕裂或字幕与影片时长差过大；不会改动字幕文件，海报墙与详情页会醒目提示，可点「换下一条并自动校准」。</li>
          <li><b>⚪ 缺字幕</b>：没有外挂字幕；点击「一键校准全部字幕」或详情页按钮会自动检索、下载、GBK/GB18030/UTF-16 → UTF-8 转码、备份同名文件后写入 <span class="mono">片名.zh.srt</span>（整片自动对 CD1/CD2 分盘字幕降权）。</li>
          <li><b>外挂字幕与外部播放器</b>：macOS 优先调用 IINA / VLC / mpv（自动挂载字幕），否则用系统默认播放器；Windows 优先 PotPlayer / VLC / mpv，否则用文件关联默认播放器。内置预览支持 MP4 (H.264/AAC) 与 WebM，并直接显示当前校准后的字幕。</li>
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
      if (d.status === 'error') return `推理运行时安装失败：${d.error || '未知错误'}`;
      if (d.status === 'done') return `推理运行时已就绪${d.tag ? `（${d.tag}）` : ''}${d.binaryPath ? ` · ${d.binaryPath}` : ''}`;
      const pct = Number(d.percent) || 0;
      return `正在下载推理运行时${d.tag ? ` ${d.tag}` : ''}：${pct}%${d.speedBps ? ` · ${fmtBytes(d.speedBps)}/s` : ''}${d.receivedBytes ? ` · ${fmtBytes(d.receivedBytes)}${d.totalBytes ? ` / ${fmtBytes(d.totalBytes)}` : ''}` : ''}`;
    }
    if (d.kind === 'ollama') {
      return `Ollama 拉取 ${d.model || ''}：${d.status || 'pulling'}${d.percent ? ` · ${d.percent}%` : ''}`;
    }
    if (d.kind === 'model') {
      if (d.status === 'done') return `模型下载完成${d.filePath ? `：${String(d.filePath).split(/[\\/]/).pop()}` : ''}`;
      if (d.status === 'error') return `模型下载失败：${d.error || '未知错误'}`;
      if (d.status === 'paused') return `已暂停下载（已保留断点 ${fmtBytes(d.receivedBytes || 0)}，点「继续下载」断点续传）`;
      if (d.status === 'cancelled' || d.status === 'idle') return '已取消下载并清理临时文件';
      const pct = Number(d.percent) || 0;
      const eta = d.etaSec ? ` · 剩余约 ${d.etaSec >= 60 ? `${Math.floor(d.etaSec / 60)} 分 ${d.etaSec % 60} 秒` : `${d.etaSec} 秒`}` : '';
      return `正在下载：${pct}%（${fmtBytes(d.receivedBytes || 0)} / ${fmtBytes(d.totalBytes || 0)}）${d.speedBps ? ` · ${fmtBytes(d.speedBps)}/s` : ''}${eta}`;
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
    if (!ai) return '<div class="ai-card"><h2>🤖 AI 智能助手</h2><p class="hint">正在读取 AI 配置与硬件信息…</p></div>';
    const local = ai.local || {}; const cloud = ai.cloud || {}; const hw = ai.hardware || {}; const rec = ai.recommendation || {};
    const curMode = !ai.enabled ? 'off' : (ai.mode === 'cloud' ? 'cloud' : 'local');
    const curModeLabel = curMode === 'off' ? '经典模式（未开启）' : (curMode === 'cloud' ? '云端 API' : (local.engine === 'ollama' ? '本机 Ollama' : '本地小模型'));
    const readyChip = ai.enabled
      ? (ai.ready ? '<span class="ai-chip on" id="ai-ready-chip">● 已就绪</span>' : '<span class="ai-chip warn" id="ai-ready-chip">● 已开启 · 待配置</span>')
      : '<span class="ai-chip off" id="ai-ready-chip">● 未开启 · 经典模式</span>';
    const recIsCloud = rec.mode === 'cloud';
    const recChip = `<span class="ai-chip ${recIsCloud ? 'warn' : 'on'}">推荐：${recIsCloud ? '云端 API' : `本地小模型 ${esc(rec.modelId || '')}`}</span>`;

    // ---- model presets
    const presetId = local.presetId;
    const presetsHtml = (local.presets || []).map((p) => {
      const isSel = p.id === presetId;
      const active = Boolean(state.aiDownload && state.aiDownload.kind === 'model' && state.aiDownload.modelId === p.id && state.aiDownload.status === 'downloading');
      const pct = p.installed ? 100 : (active && state.aiDownload ? Number(state.aiDownload.percent) || 0 : Math.min(100, Math.round(((Number(p.partBytes) || 0) / (Number(p.sizeBytes) || 1)) * 100)));
      const dlLine = p.installed ? '已下载完成，可直接选用' : (active && state.aiDownload ? aiDownloadText(state.aiDownload) : (p.partBytes ? `已保留断点 ${fmtBytes(p.partBytes)}（${pct}%），可断点续传` : '保存到数据目录 ai/models/，支持断点续传'));
      const btns = p.installed
        ? `<button class="btn btn-tiny ${isSel ? 'btn-ghost' : 'btn-accent'}" data-ai-action="select-model" data-id="${esc(p.id)}" ${isSel ? 'disabled' : ''}>${isSel ? '✓ 当前选择' : '选用此模型'}</button>`
        : (active
          ? '<button class="btn btn-tiny btn-ghost" data-ai-action="pause-model">暂停下载</button><button class="btn btn-tiny btn-ghost" data-ai-action="cancel-model">取消下载</button>'
          : `<button class="btn btn-tiny btn-accent" data-ai-action="download-model" data-id="${esc(p.id)}">⬇ ${p.partBytes ? '继续下载' : '一键下载'} ${esc(p.shortName)}（${esc(p.sizeText)}）</button>`);
      return `<div class="ai-preset ${p.recommended ? 'recommended' : ''}" data-preset-id="${esc(p.id)}">
        <div class="p-name">${esc(p.shortName)} ${isSel ? '<span class="ai-chip on">当前选择</span>' : ''}${p.recommended ? '<span class="ai-chip warn">本机推荐</span>' : ''}${p.installed ? '<span class="ai-chip on">已下载</span>' : ''}</div>
        <div class="p-meta">${esc(p.name)} · ${esc(p.sizeText)} · 适合 ${esc(p.recommendedFor)} · 魔搭 ModelScope 免代理直连</div>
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
    const liveText = live ? aiDownloadText(live) : '尚未开始下载运行时';
    const liveCls = live ? (live.status === 'done' ? ' done' : (live.status === 'error' ? ' error' : '')) : '';
    const liveShow = live && ['downloading', 'done', 'error'].includes(live.status);
    const runtimeHtml = `<div class="ai-mini" id="ai-runtime-box">
      <b>推理运行时（llama.cpp · llama-server，零原生 npm 模块）</b><br>
      状态：${rt.installed ? `<span class="ai-chip on">已安装</span> <span class="mono">${esc(rt.binaryPath || '')}</span>` : '<span class="ai-chip warn">未安装</span> 首次启用自动下载 llama.cpp 预编译包并解压到 <span class="mono">ai/runtime/</span>'}
      <br>服务：${server.running ? `<span class="ai-chip on">运行中</span> <span class="mono">${esc(server.baseUrl || '')}</span> · PID ${esc(server.pid || '—')} · 闲置 ${Math.round((Number(server.idleMs) || 180000) / 60000)} 分钟自动休眠释放内存` : '<span class="ai-chip off">未运行</span> 调用 AI 时按需拉起 llama-server（随机空闲端口，-m 指定 GGUF，-c 4096），闲置 3 分钟自动休眠释放内存，退出软件时彻底清理子进程'}
      <div class="ai-actions">
        <input class="input" id="ai-mirror-input" type="text" autocomplete="off" spellcheck="false" placeholder="下载镜像前缀（可选，如 https://ghfast.top/）" value="${esc(local.mirrorPrefix || '')}" style="max-width:250px">
        <button class="btn btn-small btn-accent" data-ai-action="install-runtime" ${rtBusy ? 'disabled' : ''}>${rtBusy ? '正在下载并解压运行时…' : (rt.installed ? '✓ 运行时已就绪 · 启用本地模式' : '⬇ 一键下载运行时并启用')}</button>
        <button class="btn btn-small btn-ghost" data-ai-action="test" ${ai.ready && curMode === 'local' ? '' : 'disabled'} title="需要先选择本地小模型模式并下载好模型与运行时">⇄ 测试本地模型连通</button>
      </div>
      <div class="ai-progress${liveCls}" id="ai-dl-live" style="display:${liveShow ? 'block' : 'none'}"><i style="width:${livePct}%"></i></div>
      <div class="hint" id="ai-dl-text" style="margin-top:4px">${esc(liveText)}</div>
    </div>`;

    const ollama = local.ollama || {};
    const ollamaModels = Array.isArray(ollama.models) ? ollama.models : [];
    const ollamaHtml = `<div class="ai-mini" id="ai-ollama-box">
      <b>已有 Ollama？直接复用本机 Ollama（可选）</b><br>
      检测结果：${ollama.available ? `<span class="ai-chip on">已检测到 Ollama</span> ${ollamaModels.length ? `已安装模型：${ollamaModels.slice(0, 8).map((m) => `<span class="mono">${esc(m.name || m)}</span>`).join('、')}` : '暂无已安装模型，可用下方按钮拉取'}` : '<span class="ai-chip off">未检测到本机 Ollama</span>（http://127.0.0.1:11434 未运行；可改用上面的 llama.cpp 运行时）'}
      <div class="ai-actions">
        <input class="input" id="ai-ollama-input" type="text" autocomplete="off" spellcheck="false" placeholder="Ollama 模型名，如 qwen2.5:3b" value="${esc(local.ollamaModel || '')}" style="max-width:260px">
        <button class="btn btn-small btn-accent" data-ai-action="use-ollama">使用本机 Ollama 模型</button>
        <button class="btn btn-small btn-ghost" data-ai-action="pull-ollama">用 Ollama 拉取模型</button>
        <button class="btn btn-small btn-ghost" data-ai-action="refresh-ollama">重新检测</button>
      </div>
      <div class="hint" style="margin-top:4px">也可填 ModelScope 对应的 Ollama 名称，如 <span class="mono">modelscope.cn/Qwen/Qwen2.5-3B-Instruct-GGUF:Q4_K_M</span>。</div>
    </div>`;

    // ---- cloud
    const providers = cloud.providers || [];
    const provBtns = providers.map((p) => `<button class="btn btn-small ${cloud.provider === p.id ? 'btn-accent' : 'btn-ghost'}" data-ai-action="provider" data-provider="${esc(p.id)}" title="${esc(p.hint || p.baseUrl || '自定义')}">${esc(p.name)}</button>`).join('');
    const curProv = providers.find((p) => p.id === cloud.provider) || {};
    const keyBadge = cloud.apiKeySet ? '<span class="ai-key-badge set" id="ai-key-badge">API Key 已保存（界面不回显）</span>' : '<span class="ai-key-badge" id="ai-key-badge">尚未保存 API Key</span>';
    const t = state.aiTest;
    const testHtml = t ? `<div class="ai-test ${t.ok ? 'ok' : 'fail'}" id="ai-test-result">${t.ok ? `✓ 连通成功 · ${esc(t.engine === 'cloud' ? '云端 API' : (t.engine === 'ollama' ? '本机 Ollama' : '本地小模型'))}${t.model ? `（${esc(t.model)}）` : ''} · 延迟 ${Number(t.latencyMs) || 0} ms · 回复「${esc(t.reply || '')}」` : `✕ 测试失败（耗时 ${Number(t.latencyMs) || 0} ms）：${esc(t.error || '未知错误')}`}</div>` : '';
    const cloudHtml = `<div class="ai-mini" id="ai-cloud-box">
      <b>☁ 云端 API（OpenAI 兼容协议，低配首选）</b>　${keyBadge}
      <div class="ai-provider-row">${provBtns}</div>
      <div class="hint" style="margin-top:8px">${esc(curProv.name || '自定义')}：默认地址 <span class="mono">${esc(cloud.effectiveBaseUrl || '—')}</span>${curProv.models && curProv.models.length ? ` · 常见模型 ${esc(curProv.models.join(' / '))}` : ''}。只提供 Base URL 与建议模型名模板，不内置任何密钥。</div>
      <div class="ai-grid-2">
        <div><div class="hint" style="margin:0 0 4px">Base URL</div><input class="input" id="ai-cloud-baseurl" type="text" autocomplete="off" spellcheck="false" placeholder="${esc(cloud.effectiveBaseUrl || 'https://…/v1')}" value="${esc(cloud.baseUrl || '')}"></div>
        <div><div class="hint" style="margin:0 0 4px">模型名</div><input class="input" id="ai-cloud-model" type="text" autocomplete="off" spellcheck="false" placeholder="${esc(cloud.effectiveModel || curProv.defaultModel || 'qwen-plus / deepseek-chat')}" value="${esc(cloud.model || '')}"></div>
      </div>
      <div class="key-row" style="margin-top:10px">
        <input class="input" id="ai-cloud-key" type="password" autocomplete="new-password" spellcheck="false" placeholder="${cloud.apiKeySet ? '已保存（输入新 Key 可替换，不会回显）' : '粘贴云端 API Key（只写入本机 config.json，界面永不回显）'}">
        <button class="btn btn-small btn-accent" data-ai-action="save-cloud">保存配置</button>
        <button class="btn btn-small btn-ghost" data-ai-action="clear-cloud-key" ${cloud.apiKeySet ? '' : 'disabled'}>清除 Key</button>
      </div>
      <div class="ai-actions">
        <button class="btn btn-small btn-primary" data-ai-action="test" ${ai.ready && curMode === 'cloud' ? '' : 'disabled'} title="${ai.ready && curMode === 'cloud' ? '向云端发送一条最小请求测试连通' : '请先选择云端 API 模式，并保存 Base URL、模型名与 API Key'}">⇄ 测试连通</button>
        <span class="hint" style="margin:0">${ai.ready && curMode === 'cloud' ? '已就绪，可直接点击测试连通' : '保存配置后点击上方「☁ 云端 API」卡片启用，再点测试连通'}</span>
      </div>
      ${testHtml}
    </div>`;

    // ---- tiers
    const tierDefs = [
      { id: 'low', name: '8GB 及以下轻薄本', sub: '低于 16GB 内存：本地跑模型会卡顿发热，主推云端 API' },
      { id: 'mid', name: '16GB 主流电脑 / M 系 Mac', sub: '推荐本地 Qwen2.5-1.5B（约 1.04 GiB）' },
      { id: 'high', name: '32GB+ 高配主机', sub: '推荐本地 Qwen2.5-3B（约 1.96 GiB）' },
    ];
    const tierBtns = tierDefs.map((td) => {
      const active = ai.tierSetting === td.id || (ai.tierSetting === 'auto' && ai.tier === td.id);
      return `<button class="ai-tier ${active ? 'active' : ''}" data-ai-action="tier" data-tier="${td.id}"><span class="t-name">${esc(td.name)}${ai.tierSetting === 'auto' && ai.tier === td.id ? ' · 本机' : ''}</span><span class="t-sub">${esc(td.sub)}</span></button>`;
    }).join('');

    const capsHtml = (ai.capabilities || []).map((c, i) => `<li><b>${i + 1}. ${esc(c.title)}</b>：${esc(c.desc)}</li>`).join('');

    return `
      <div class="ai-card" id="ai-status-card">
        <h2>🤖 AI 智能助手 <span class="ai-chip">双模式：本地小模型 / 云端 API</span></h2>
        <div class="ai-status-row">${readyChip}<span class="ai-chip" id="ai-cur-mode-chip">当前模式：${esc(curModeLabel)}</span>${recChip}<span class="ai-chip">${esc(ai.statusText || '')}</span></div>
        <p class="hint">${esc(ai.note || '关闭 AI 时为经典模式：多级扫盘、豆瓣/IMDb 刮削、迅雷配字幕与音轨对轴全部照常可用，零额外下载与内存占用。')}</p>
        <div class="ai-modes">
          <button class="ai-mode-btn ${curMode === 'off' ? 'active' : ''}" data-ai-action="mode" data-mode="off" id="ai-mode-off">
            <span class="m-title">⏸ 暂不开启（经典模式）</span>
            <span class="m-desc">多级扫盘、豆瓣/IMDb 刮削、迅雷配字幕与音轨对轴全部照常可用；零额外下载与内存占用。</span>
          </button>
          <button class="ai-mode-btn ${curMode === 'local' ? 'active' : ''}" data-ai-action="mode" data-mode="local" id="ai-mode-local">
            <span class="m-title">💻 本地小模型 ${recIsCloud ? '' : '· 本机推荐'}</span>
            <span class="m-desc">一键下载 Qwen2.5 GGUF + llama.cpp 运行时，免代理直连魔搭；数据不出本机，闲置 3 分钟自动休眠释放内存。</span>
          </button>
          <button class="ai-mode-btn ${curMode === 'cloud' ? 'active' : ''}" data-ai-action="mode" data-mode="cloud" id="ai-mode-cloud">
            <span class="m-title">☁ 云端 API ${recIsCloud ? '· 本机推荐' : '· 可随时改用'}</span>
            <span class="m-desc">OpenAI 兼容协议：阿里云百炼 DashScope、DeepSeek 或自定义地址；只需 Base URL、模型名与 API Key，零下载零占用。</span>
          </button>
        </div>
      </div>

      <div class="ai-card" id="ai-compare-card">
        <h2>① 开与不开的区别</h2>
        <div class="ai-compare">
          <div class="ai-compare-col" id="ai-compare-off">
            <h3>⏸ 暂不开启（经典模式）</h3>
            <ul>
              <li><b>多级智能扫盘</b>：优先只扫「电影」目录，找不到再回退全盘并跳过相机目录 / 流水号文件</li>
              <li><b>豆瓣刮削 + IMDb 免代理兜底</b>：限流自动退避重试，英文片名自动取 IMDb 元数据与海报</li>
              <li><b>迅雷配字幕与音轨对轴</b>：缺字幕自动检索下载、GBK 转码、FFT 音轨对轴</li>
              <li><b>零额外下载、零额外内存占用</b>，不调用任何 AI 服务</li>
            </ul>
          </div>
          <div class="ai-compare-col ai-on" id="ai-compare-on">
            <h3>🤖 开启 AI 后多出 4 项能力</h3>
            <ul>
              <li><b>① 疑难文件名猜片名</b>：怪异 / 拼音 / 无规则文件名，AI 推断片名与年份后再查豆瓣 / IMDb</li>
              <li><b>② 英文资料汉化</b>：IMDb 兜底的英文片名与简介自动或一键译成流畅中文</li>
              <li><b>③ 海报墙自然语言找片</b>：例如「找几部轻松治愈的日本高分电影」</li>
              <li><b>④ 字幕质量抽检</b>：读取前 25 条对白，判断明显机翻、错语言或错片</li>
            </ul>
          </div>
        </div>
      </div>

      <div class="ai-card" id="ai-tier-card">
        <h2>② 配置分级评估（不扫描硬盘）</h2>
        <p class="hint">先选择电脑档位，或点「一键检测本机配置」。检测只读取系统内存总量、CPU 型号与核数、系统架构，以及本机 Ollama 是否在运行，<b>绝不扫描硬盘</b>。系统会自动分流推荐：8GB 档明确主推云端 API（本地跑模型会卡顿发热），16GB 及以上推荐本地小模型（1.5B 或 3B）；随时可改用另一种模式或暂不开启。</p>
        <div class="ai-tier-grid">${tierBtns}</div>
        <div class="ai-actions">
          <button class="btn btn-small btn-accent" data-ai-action="detect" id="ai-detect-hw-btn">⚙ 一键检测本机配置</button>
          <span class="hint" style="margin:0" id="ai-hw-info">本机：${esc(hw.cpuModel || '处理器未知')} · ${esc(String(hw.cores || '?'))} 核 · 内存 ${esc(String(hw.ramGB || '?'))} GB（${esc(String(hw.totalMemGB || '?'))} GiB）· ${esc(hw.platform || '')}/${esc(hw.arch || '')}${ai.tierSetting === 'auto' ? ' · 档位按本机配置自动判定' : ` · 当前为手动档位（${esc(ai.tier)}）`}</span>
        </div>
        <div class="ai-reco ${recIsCloud ? 'cloud' : ''}" id="ai-reco-box"><b>${esc(rec.title || '配置建议')}</b>：${esc(rec.reason || '')}</div>
      </div>

      <div class="ai-card" id="ai-local-card">
        <h2>③ 本地小模型 · 一键下载与生命周期</h2>
        <p class="hint">模型保存到数据目录 <span class="mono">ai/models/</span>，下载中用 <span class="mono">.part</span> 临时文件并支持断点续传，实时显示百分比 / 速度 / 剩余时间，可随时暂停或取消；下载源为魔搭 ModelScope（国内免代理直连）。</p>
        <div class="ai-presets">${presetsHtml}</div>
        <div class="ai-grid-2">
          ${runtimeHtml}
          ${ollamaHtml}
        </div>
      </div>

      <div class="ai-card" id="ai-cloud-card">
        <h2>④ 云端 API 模式（低配首选，OpenAI 兼容协议）</h2>
        ${cloudHtml}
      </div>

      <div class="ai-card" id="ai-caps-card">
        <h2>⑤ 4 项 AI 能力入口</h2>
        <ul class="tips">${capsHtml}</ul>
        <p class="hint">开启并就绪后：批量刮削遇到豆瓣与 IMDb 均未命中时会自动请 AI 猜片名再搜；IMDb 英文资料自动汉化；详情页出现「🤖 AI 猜片名重搜」「🤖 AI 翻译为中文」，字幕面板出现「🤖 AI 字幕抽检」；海报墙搜索框旁出现「✦ AI 语义搜片」。未开启时这些入口会提示并引导到本面板，原有扫盘 / 对轴流程不受任何影响。</p>
        <div class="ai-actions">
          <button class="btn btn-small btn-primary" data-ai-action="goto-library">▦ 返回海报墙</button>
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
        showToast(`本机配置：内存 ${hw.ramGB || '?'} GB · ${hw.cores || '?'} 核 ${hw.cpuModel || ''} → ${rec.title || '已给出推荐'}`, 'success', 5200);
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
        showToast(`已选择档位：${rec.title || tier}`, 'info', 4600);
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
        if (mode === 'off') showToast('已切回经典模式：扫盘、刮削、配字幕与对轴照常工作，AI 不再占用任何资源', 'info', 4800);
        else if (mode === 'cloud') {
          if (state.ai && state.ai.ready) showToast('已启用云端 API 模式', 'success', 3600);
          else showToast('已选择云端 API 模式：请在下方填写并保存 Base URL、模型名与 API Key，再点「测试连通」', 'info', 5200);
        } else if (mode === 'local') {
          if (state.ai && state.ai.ready) showToast('已启用本地小模型模式', 'success', 3600);
          else showToast('已选择本地小模型模式：请按下方提示下载 GGUF 模型，并点击「一键下载运行时并启用」', 'info', 5200);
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
        showToast('开始下载本地模型：支持断点续传、暂停与取消，可离开本页面，进度会持续更新', 'info', 4600);
      });
      return;
    }
    if (act === 'select-model') {
      const id = btn.dataset.id;
      await withBtnBusy(btn, async () => {
        state.ai = (await invoke('ai:updateLocal', { presetId: id })) || state.ai;
        renderAiPanel(); renderSettings(); renderAiBadge();
        showToast('已切换本地模型选择', 'success', 3000);
      });
      return;
    }
    if (act === 'pause-model') {
      await withBtnBusy(btn, async () => {
        state.aiDownload = await invoke('ai:modelDownloadPause');
        updateAiDownloadDom();
        showToast('已暂停下载：已下载部分保存在 .part 文件，点「继续下载」可断点续传', 'info', 4200);
      });
      return;
    }
    if (act === 'cancel-model') {
      await withBtnBusy(btn, async () => {
        state.aiDownload = await invoke('ai:modelDownloadCancel');
        updateAiDownloadDom();
        showToast('已取消下载并清理 .part 临时文件', 'info', 3600);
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
          ? '推理运行时已就绪，本地小模型模式已启用（如尚未下载模型请先下载 GGUF）'
          : `推理运行时已下载并解压${res && res.tag ? `（${res.tag}）` : ''}，本地小模型模式已启用`, 'success', 5200);
      });
      return;
    }
    if (act === 'use-ollama') {
      await withBtnBusy(btn, async () => {
        const el = $('#ai-ollama-input');
        const model = el ? el.value.trim() : '';
        state.ai = (await invoke('ai:useOllama', { model })) || state.ai;
        await refreshAiState(true);
        showToast(`已启用本机 Ollama 模型：${(state.ai && state.ai.local && state.ai.local.ollamaModel) || model}`, 'success', 4400);
      });
      return;
    }
    if (act === 'pull-ollama') {
      await withBtnBusy(btn, async () => {
        const el = $('#ai-ollama-input');
        const name = el ? el.value.trim() : '';
        if (!name) throw new Error('请先填写要拉取的 Ollama 模型名（如 qwen2.5:3b）');
        await invoke('ai:pullOllama', { name });
        await refreshAiState(true);
        showToast(`Ollama 模型 ${name} 拉取完成`, 'success', 4200);
      });
      return;
    }
    if (act === 'refresh-ollama') {
      await withBtnBusy(btn, async () => {
        await refreshAiState(true);
        const ol = state.ai && state.ai.local && state.ai.local.ollama;
        showToast(ol && ol.available ? `已检测到本机 Ollama（${(ol.models || []).length} 个模型）` : '未检测到本机 Ollama（http://127.0.0.1:11434）', ol && ol.available ? 'success' : 'info', 4000);
      });
      return;
    }
    if (act === 'provider') {
      const provider = btn.dataset.provider;
      await withBtnBusy(btn, async () => {
        state.aiTest = null;
        state.ai = (await invoke('ai:updateCloud', { provider })) || state.ai;
        renderAiPanel(); renderSettings(); renderAiBadge();
        showToast('已切换云端服务商模板：填写 API Key（可选改模型名）后点「保存配置」', 'info', 4200);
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
        showToast('云端 API 配置已保存：API Key 只写入本机 config.json，界面永不回显明文', 'success', 4600);
      });
      return;
    }
    if (act === 'clear-cloud-key') {
      await withBtnBusy(btn, async () => {
        state.aiTest = null;
        state.ai = (await invoke('ai:updateCloud', { clearApiKey: true })) || state.ai;
        renderAiPanel(); renderSettings(); renderAiBadge();
        showToast('已清除云端 API Key', 'info', 3000);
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
        if (res && res.ok) showToast(`AI 连通成功：${res.engine === 'cloud' ? '云端 API' : (res.engine === 'ollama' ? '本机 Ollama' : '本地小模型')} ${res.model || ''} · ${res.latencyMs} ms`, 'success', 4800);
        else showToast(`AI 连通测试失败：${(res && res.error) || '未知错误'}`, 'error', 6400);
        if (state.ai && state.ai.enabled && state.ai.ready) refreshAiState(false);
      });
      return;
    }
  }

  // ------------------------------------------------------------------ detail / modals
  function renderModals({ keepScroll = true } = {}) {
    const root = $('#modal-root');
    if (!root) return;
    const prevDetail = $('#detail-scroll');
    const prevRematch = $('#rematch-list');
    const prevKinds = state._modalKinds ? state._modalKinds.split('+') : [];
    const detailTop = keepScroll && prevDetail && state.detailRenderId === state.detailId ? prevDetail.scrollTop : 0;
    const rematchTop = keepScroll && prevRematch ? prevRematch.scrollTop : 0;
    const parts = [];
    if (state.preview) parts.push(previewHtml());
    else if (state.detailMovie && state.detailId) parts.push(detailHtml(state.detailMovie));
    if (state.rematch) parts.push(rematchHtml());
    if (state.clearConfirm) parts.push(clearConfirmHtml());
    const kinds = [state.preview ? 'preview' : (state.detailMovie && state.detailId) ? 'detail' : '', state.rematch ? 'rematch' : '', state.clearConfirm ? 'clear' : ''].filter(Boolean);
    // 同一弹窗内的数据刷新（对轴/微调/还原/后台更新）只重绘内容，不重播入场动画，避免闪烁。
    const animate = !(keepScroll && parts.length && kinds.every((k) => prevKinds.includes(k)));
    root.innerHTML = parts.join('');
    state._modalKinds = kinds.join('+');
    if (!animate) root.querySelectorAll('.modal-backdrop').forEach((el) => el.classList.add('no-anim'));
    state.detailRenderId = state.detailId;
    const d = $('#detail-scroll');
    if (d) d.scrollTop = detailTop;
    const r = $('#rematch-list');
    if (r) r.scrollTop = rematchTop;
    markLoadedImages(root);
    if (state.preview) mountPreviewVideo();
    if (state.rematch) {
      const cur = r ? r.querySelector('.rematch-row') : null;
      void cur;
    }
  }

  async function openDetail(id) {
    try {
      const movie = await invoke('library:get', id);
      state.detailId = id; state.detailMovie = movie; state.detailExpanded = false;
      state.detailRenderId = null;
      renderModals({ keepScroll: false });
    } catch (err) {
      showToast(err.message || '无法打开影片详情', 'error');
    }
  }
  function closeDetail() {
    state.detailId = null; state.detailMovie = null; state.detailExpanded = false;
    closeRematchSilent();
    cleanupPreviewBlob(); state.preview = null;
    renderModals();
  }
  function setDetailMovie(movie) {
    if (!movie) return;
    state.detailId = movie.id;
    state.detailMovie = movie;
    const idx = state.movies.findIndex((m) => m.id === movie.id);
    if (idx >= 0) state.movies[idx] = movie;
    renderModals({ keepScroll: true });
    renderSidebar(); renderStats(); renderTabs(); renderFilterOptions();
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
    return `<div class="modal-backdrop" data-modal="clear" style="z-index:160">
      <div class="modal modal-narrow" role="dialog" aria-modal="true" aria-label="一键清空片库">
        <div class="modal-scroll">
          <button class="modal-close" data-action="clear-cancel" title="关闭（Esc）" aria-label="关闭">✕</button>
          <div class="confirm-card">
            <h2>🗑 一键清空片库</h2>
            <div class="confirm-safe">🛡 仅清空软件内的影片索引与缓存海报，绝不会删除你硬盘里的任何电影或字幕文件</div>
            <div class="confirm-stats">当前片库：<b>${total}</b> 部影片索引 · 约 <b>${covers}</b> 张缓存海报<br>${active ? `当前有 <b>${active}</b> 个进行中/暂停的任务，会先安全中止并清理队列文件；清空后旧任务不会再回写任何记录。` : '清空后片库计数归零、缓存海报一并清理；已添加的扫描目录、密钥与 AI 配置默认保留。'}</div>
            <label class="checkbox-row"><input type="checkbox" id="clear-folders-check" autocomplete="off"> <span>同时移除已添加的扫描目录（默认不勾选；保留目录方便清空后立刻用多级智能扫描重扫）</span></label>
            <p class="hint" style="margin:0 0 14px">原始视频、本地字幕、<span class="mono">.orig.bak</span> / <span class="mono">.bak</span> 备份、AI 模型与密钥都不会被触碰。</p>
            <div class="confirm-actions">
              <button class="btn btn-ghost" data-action="clear-cancel">取消</button>
              <button class="btn btn-danger" data-action="clear-confirm">确认清空片库（不删硬盘文件）</button>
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
      closeRematchSilent();
      cleanupPreviewBlob(); state.preview = null;
      state.clearConfirm = false;
      if (res && res.config) state.config = res.config;
      renderModals();
      renderScanNotice();
      await refreshLibrary();
      renderAll();
      showToast(`已清空片库：移除 ${(res && res.removedMovies) || 0} 部影片索引与 ${(res && res.removedCovers) || 0} 张缓存海报；硬盘上的电影与字幕文件 0 改动${clearFolders ? '；已同时移除扫描目录' : ''}`, 'success', 5600);
    });
  }

  function subMetricsHtml(s) {
    const score = Number(s.score) || 0;
    const reliable = (s.segments || []).filter((x) => x.reliable);
    const samp = s.sampling || null;
    let modeLabel = '—';
    if (s.matchMode === 'subtitle-only' || (samp && samp.mode === 'subtitle-only')) modeLabel = '极速模式（仅时长比对）';
    else if (samp && samp.mode === 'fast-seek') modeLabel = `三段 Fast-Seek（抽 ${Math.round(samp.extractedSec || 0)}s）`;
    else if (samp && samp.fallback) modeLabel = '全片降级（容器不支持秒跳）';
    else if (samp && samp.mode === 'full') modeLabel = '全片提取（短片）';
    const items = [
      { k: '语音相关度', v: score ? score.toFixed(3) : '—', cls: score >= 0.5 ? 'good' : (score >= 0.18 ? 'warn' : (score ? 'bad' : '')) },
      { k: '本次计算偏移', v: s.matchMode === 'subtitle-only' ? '未对轴' : `${fmtSigned(Number(s.offsetSec) || 0, 2)}s`, cls: s.status === 'aligned' ? 'good' : (Math.abs(Number(s.offsetSec) || 0) > 0.35 ? 'warn' : '') },
      { k: '帧率校正', v: s.matchMode === 'subtitle-only' ? '未对轴' : (s.driftDetected ? `× ${Number(s.scale).toFixed(5)}` : '无（原速）'), cls: s.driftDetected ? 'warn' : '' },
      { k: '手动微调累计', v: `${fmtSigned(Number(s.manualOffsetSec) || 0, 2)}s`, cls: Math.abs(Number(s.manualOffsetSec) || 0) > 0.001 ? 'warn' : '' },
      { k: '抽样方式', v: modeLabel, cls: samp && samp.mode === 'fast-seek' ? 'good' : '' },
      { k: '分段一致性', v: s.matchMode === 'subtitle-only' ? (s.durationCheck && s.durationCheck.ok ? '时长吻合' : '未对轴') : (s.torn ? '不一致（撕裂）' : (reliable.length >= 2 ? `一致 · 极差 ${Number(s.spreadSec || 0).toFixed(2)}s` : '样本不足')), cls: s.torn ? 'bad' : (s.matchMode === 'subtitle-only' && s.durationCheck && s.durationCheck.ok ? 'good' : '') },
      { k: '对白条目', v: `${Number(s.cuesCount) || 0} 条`, cls: '' },
      { k: '影片时长', v: fmtDurClock(s.durationSec || 0), cls: '' },
      { k: '字幕末点', v: fmtDurClock(s.subEndSec || 0), cls: '' },
      { k: '字幕编码', v: s.encoding ? String(s.encoding).toUpperCase() : '—', cls: '' },
      { k: '字幕来源', v: providerLabel(s.source), cls: '' },
    ];
    return `<div class="metric-grid">${items.map((it) => `<div class="metric"><div class="m-k">${esc(it.k)}</div><div class="m-v ${it.cls}">${esc(it.v)}</div></div>`).join('')}</div>`;
  }

  function segmentsHtml(s) {
    if (!Array.isArray(s.segments) || !s.segments.length) return '';
    const rows = s.segments.map((seg) => {
      const cls = seg.insufficient ? 'na' : (seg.reliable ? 'ok' : 'bad');
      const txt = seg.insufficient ? '样本不足' : (seg.reliable ? '一致' : '偏离 / 低相关');
      return `<tr>
        <td>${esc(seg.label)}</td>
        <td>${Number(seg.startSec).toFixed(1)}–${Number(seg.endSec).toFixed(1)}s</td>
        <td>${fmtSigned(Number(seg.lagSec) || 0, 3)}s</td>
        <td>${Number(seg.score || 0).toFixed(3)}</td>
        <td>${Number(seg.activeTicks) || 0}</td>
        <td><span class="seg-badge ${cls}">${txt}</span></td>
      </tr>`;
    }).join('');
    return `<div class="seg-wrap"><table class="seg-table">
      <thead><tr><th>分段</th><th>区间</th><th>局部最佳偏移</th><th>分段相关度</th><th>对白活动帧</th><th>判定</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>`;
  }

  function candidatesHtml(m, s) {
    const total = Array.isArray(s.candidates) ? s.candidates.length : 0;
    const info = s.searchInfo;
    const searchLine = info
      ? `<div class="cand-note" style="border-style:solid;background:rgba(255,255,255,.02)">检索词：${esc((info.queries || []).join(' / ') || '—')}${info.localCid ? ` · 本地 CID <span class="mono">${esc(String(info.localCid).slice(0, 16))}…</span>` : ''} · 共 ${info.totalFound || 0} 条${(info.errors || []).length ? ` · <span style="color:#ffb3b9">${esc(info.errors.join('；'))}</span>` : ''}</div>`
      : '';
    if (!total) {
      return `${searchLine}<div class="cand-note">还没有候选字幕。点击上方「⌕ 搜索候选字幕」向迅雷字幕（及已配置的 ASSRT）检索并按 CID 精确匹配 / 简体双语 / 时长吻合 / 格式排序；也可以在 SubHD 手动下载字幕放到视频同目录后点「重新检查对齐」。</div>`;
    }
    const rows = s.candidates.slice(0, 24).map((c, i) => {
      const selected = s.candidateKey && c.key === s.candidateKey;
      const badges = [];
      if (c.hashMatch) badges.push('<span class="badge hash">CID 精确匹配</span>');
      if (c.provider === 'assrt') badges.push('<span class="badge assrt">ASSRT</span>');
      if (c.languageText && /简|中英|双语/.test(c.languageText)) badges.push(`<span class="badge simp">${esc(c.languageText)}</span>`);
      return `<div class="cand-row ${selected ? 'selected' : ''}">
        <div class="cand-rank">${i + 1}</div>
        <div class="cand-main">
          <div class="cand-title" title="${esc(c.label || c.simpleName || c.name)}">${selected ? '● ' : ''}${esc(c.label || c.simpleName || c.name || '未命名字幕')}</div>
          <div class="cand-meta">
            ${badges.join('')}
            <span>${esc(c.languageText || '语言未知')}</span>
            <span>时长 ${esc(fmtDurCn(c.durationSec))}</span>
            <span>${esc(String(c.ext || '').toUpperCase())}</span>
            <span>${esc(providerLabel(c.provider))}</span>
            <span>综合分 ${Number(c.score || 0).toFixed(1)}</span>
          </div>
        </div>
        <button class="btn btn-tiny ${selected ? 'btn-ghost' : 'btn-accent'}" data-action="cand-apply" data-key="${esc(c.key)}">${selected ? '重新校准' : '换用并校准'}</button>
      </div>`;
    }).join('');
    return `${searchLine}<div class="cand-list" id="cand-list">${rows}</div>${total > 24 ? `<div class="cand-note">仅显示前 24 条，共 ${total} 条候选，已按匹配度排序。</div>` : ''}`;
  }

  function latinOnly(s) {
    const t = String(s || '').trim();
    return Boolean(t) && /[A-Za-z]{2,}/.test(t) && !/[\u3400-\u9fff]/.test(t);
  }

  function aiSubCheckHtml(sub, active) {
    const chk = sub && sub.aiCheck;
    const aiOn = Boolean(state.ai && state.ai.enabled);
    const label = ({ ok: '🟢 质量良好', machine: '🟡 疑似机翻', wrong_language: '🟠 语言存疑', mismatch: '🔴 疑似错片' })[chk && chk.verdict] || '🤖 抽检完成';
    const result = chk
      ? `<div class="ai-check-head"><b>${esc(label)}</b></div>
        <div style="margin-top:4px">${esc(chk.summary || '')}</div>
        ${(chk.issues || []).length ? `<ul>${chk.issues.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
        <div class="src-note">抽检对白 ${Number(chk.linesChecked) || 0} 条 · ${esc(fmtDateTime(chk.checkedAt))}${chk.summary ? '' : ''}</div>`
      : `<div style="margin-top:4px">${aiOn ? '尚未抽检：读取当前外挂字幕前 25 条对白，由 AI 判断是否存在明显机翻、错语言或与本片无关。' : 'AI 智能助手未开启。开启后可在这里抽检字幕质量、机翻与错片（不影响原有对轴流程）。'}</div>`;
    return `<div class="ai-check-card" id="ai-check-card">
      <div class="ai-check-head"><b>🤖 AI 字幕抽检</b><button class="btn btn-tiny ${active ? 'btn-accent' : 'btn-ghost'}" data-action="ai-subtitle-check" ${active ? '' : 'disabled'} title="${active ? '用 AI 读取当前外挂字幕前 25 条对白判断字幕质量' : '当前没有外挂字幕可抽检'}">${chk ? '重新抽检' : 'AI 抽检当前字幕'}</button></div>
      ${result}
    </div>`;
  }

  function detailHtml(m) {
    const title = movieTitle(m);
    const orig = (m.meta && m.meta.originalTitle) || '';
    const sub = m.sub || { status: 'none', logs: [] };
    const st = subStatusOf(m);
    const sm = STATUS_META[st];
    const scraped = isScraped(m);
    const year = movieYear(m);
    const url = posterUrl(m);
    const meta = m.meta || {};
    const ratingHtml = meta.rating
      ? `<span class="detail-rating">★ ${Number(meta.rating).toFixed(1)}<small>${meta.ratingCount ? ` / 10 · ${fmtCount(meta.ratingCount)} 人评价` : ' / 10'}</small></span>`
      : '';
    const chips = [];
    if (meta.manual) chips.push('<span class="kicker-chip manual">人工纠偏</span>');
    if (meta.matchedBy === 'douban' || meta.source === 'douban') chips.push('<span class="kicker-chip src-douban">豆瓣资料</span>');
    if (meta.matchedBy === 'tmdb' || meta.source === 'tmdb') chips.push('<span class="kicker-chip src-tmdb">TMDB 资料</span>');
    if (meta.matchedBy === 'imdb' || meta.source === 'imdb') chips.push(`<span class="kicker-chip src-imdb">IMDb 兜底${meta.translatedByAi ? ' · AI 已汉化' : ''}</span>`);
    if (meta.aiGuessed) chips.push('<span class="kicker-chip">🤖 AI 猜片名</span>');
    if (!scraped) chips.push('<span class="kicker-chip">尚未刮削</span>');
    else if (meta.confidence && Number(meta.confidence) < 0.97 && !meta.manual) chips.push(`<span class="kicker-chip">自动匹配度 ${Math.round(Number(meta.confidence) * 100)}%</span>`);
    if (year) chips.push(`<span class="kicker-chip">${esc(year)}</span>`);
    for (const c of (meta.countries || []).slice(0, 3)) chips.push(`<span class="kicker-chip">${esc(c)}</span>`);
    if (meta.durations) chips.push(`<span class="kicker-chip">${esc(meta.durations)}</span>`);
    const genreChips = (meta.genres || []).map((g) => `<span class="chip-static">${esc(g)}</span>`).join('');
    const intro = meta.intro || '';
    const introHtml = intro
      ? `<p class="detail-intro ${state.detailExpanded ? 'expanded' : ''}">${esc(intro)}</p>${intro.length > 150 ? `<button class="intro-toggle" data-action="toggle-intro">${state.detailExpanded ? '收起简介 ▴' : '展开全部简介 ▾'}</button>` : ''}`
      : (scraped ? '' : '<p class="hint" style="margin-top:12px">这部影片还没有海报和简介。点击「重新匹配影片」可实时搜索豆瓣候选并手动选用，或返回海报墙点「补全海报资料」批量刮削。</p>');
    const people = [];
    if (meta.directors && meta.directors.length) people.push(`<div class="people-line"><b>导演</b>　${esc(meta.directors.slice(0, 4).join(' / '))}</div>`);
    if (meta.actors && meta.actors.length) people.push(`<div class="people-line"><b>主演</b>　${esc(meta.actors.slice(0, 8).join(' / '))}</div>`);
    if (meta.aka && meta.aka.length) people.push(`<div class="people-line"><b>又名</b>　${esc(meta.aka.slice(0, 4).join(' / '))}</div>`);
    const facts = [
      `<span class="fact">文件 <b>${esc(fmtBytes(m.size))}</b></span>`,
      `<span class="fact">时长 <b>${esc(fmtDurClock(m.durationSec))}</b></span>`,
      `<span class="fact">分辨率 <b>${m.width && m.height ? `${m.width}×${m.height}` : '未知'}</b></span>`,
      `<span class="fact">编码 <b>${esc([m.videoCodec, m.audioCodec].filter(Boolean).join(' / ') || '—')}</b></span>`,
      `<span class="fact">条目 <b>${esc(m.parsed && m.parsed.cleanTitle ? m.parsed.cleanTitle : '—')}${m.parsed && m.parsed.year ? ` (${esc(m.parsed.year)})` : ''}</b></span>`,
    ].join('');
    const active = Boolean(sub.activePath);
    const activeName = active ? String(sub.activePath).split(/[\\/]/).pop() : '';
    const logs = Array.isArray(sub.logs) ? sub.logs : [];
    const logsHtml = logs.length
      ? logs.map((l) => `<div class="log-row"><span class="log-time">${esc(timeHHMMSS(l.at))}</span><span class="log-msg">${esc(l.message || '')}</span></div>`).join('')
      : '<div class="empty-mini">暂无操作记录。</div>';
    const reasons = Array.isArray(sub.reasons) ? sub.reasons : [];
    const reasonsHtml = st === 'mismatch'
      ? `<div class="reasons"><b>🔴 判定为疑似不匹配，建议换源</b>${reasons.length ? `<ul>${reasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}<div style="margin-top:4px">可点击下方「换下一条并自动校准」自动换用下一条候选；或者到 SubHD 手动下载与当前视频版本（WEB-DL / BluRay / 片长）一致的字幕，放到视频同目录后点「重新检查对齐」。原字幕文件未被改动。</div></div>`
      : '';
    const subFileLine = active
      ? `当前字幕：<b style="color:#e7e9f0">${esc(activeName)}</b>　·　${esc(providerLabel(sub.source))}${sub.hashMatch ? '（CID 精确匹配）' : ''}　·　${sub.storage === 'app-data' ? '存放于应用数据目录（视频磁盘不可写）' : '位于视频同目录'}<br><span class="mono" style="font-size:10.5px">${esc(sub.activePath)}</span>${sub.origBackupPath ? `<br>原始字幕备份：<span class="mono" style="font-size:10.5px">${esc(sub.origBackupPath)}</span>` : ''}`
      : '当前没有外挂字幕文件。点击「换下一条并自动校准」会自动检索迅雷字幕（本地 CID 精确匹配 + 简体双语 / 时长 / 格式排序，配置了 ASSRT Token 时作为备用），下载后自动检测 GBK / GB18030 / UTF-16 并转成 UTF-8，备份同名文件后写入视频同目录，再立刻做音轨对轴。';
    const candidateCount = Array.isArray(sub.candidates) ? sub.candidates.length : 0;
    const isImdbMeta = meta.source === 'imdb' || meta.matchedBy === 'imdb';
    const needsTranslate = latinOnly(meta.title) || latinOnly(meta.intro) || Boolean(meta.translatedByAi && isImdbMeta);
    const srcNote = meta.sourceNote ? `<div class="src-note">来源：${esc(meta.sourceNote)}${meta.translatedByAi ? ' · 英文资料已由 AI 翻译为中文' : ''}</div>` : '';

    return `<div class="modal-backdrop" data-modal="detail">
      <div class="modal" role="dialog" aria-modal="true" aria-label="${esc(title)} 详情">
        <div class="modal-scroll" id="detail-scroll">
          <button class="modal-close" data-action="close-detail" title="关闭（Esc）" aria-label="关闭详情">✕</button>
          <div class="detail-hero">
            <div class="detail-poster">
              <div class="poster">${placeholderHtml(m)}${url ? `<img src="${esc(url)}" alt="${esc(title)} 海报">` : ''}</div>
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
                <button class="btn btn-primary" data-action="play-external">▶ 外部播放器打开</button>
                <button class="btn btn-ghost" data-action="open-preview">▷ 内置预览</button>
                <button class="btn btn-ghost" data-action="rematch-open">✎ 重新匹配影片</button>
                <button class="btn btn-ghost" data-action="open-folder">▣ 所在文件夹</button>
                <button class="btn btn-ghost" data-action="subhd">SubHD 外链 ↗</button>
                ${meta.detailUrl ? `<button class="btn btn-ghost" data-action="open-douban">${isImdbMeta ? 'IMDb 页面 ↗' : '豆瓣页面 ↗'}</button>` : ''}
                <button class="btn btn-ghost" data-action="ai-guess" title="请 AI 从文件名与父文件夹推断片名，再重新搜索豆瓣 / IMDb">🤖 AI 猜片名重搜</button>
                ${needsTranslate ? `<button class="btn btn-ghost" data-action="ai-translate" title="请 AI 把英文片名与简介翻译为中文并保存">🤖 ${meta.translatedByAi ? 'AI 重新翻译' : 'AI 翻译为中文'}</button>` : ''}
              </div>
            </div>
          </div>

          <div class="detail-body">
            <section class="panel" id="sub-panel">
              <div class="panel-head">
                <div class="panel-title">◎ 字幕匹配 · 音轨自动对轴</div>
                <div class="panel-actions">
                  <button class="btn btn-tiny btn-ghost" data-action="subtitle-align" title="用当前外挂字幕重新做音轨对轴；若没有字幕则自动搜索并下载最佳候选">重新检查对齐</button>
                  <button class="btn btn-tiny btn-ghost" data-action="subtitle-search" title="只搜索候选字幕，不更换当前字幕">搜索候选字幕</button>
                  <button class="btn btn-tiny btn-accent" data-action="subtitle-search-top" title="重新搜索并下载排名第一的候选字幕，备份旧字幕后自动校准">换下一条并自动校准</button>
                </div>
              </div>
              <div class="sub-hero">
                <span class="status-pill ${sm.pill}"><span class="sp-dot"></span>${esc(sm.big)}</span>
                <div class="sub-summary">${esc(sub.summary || (st === 'none' ? '⚪ 缺字幕：尚未检测到外挂字幕' : ''))}</div>
              </div>
              <div class="sub-file">${subFileLine}</div>
              ${reasonsHtml}
              ${aiSubCheckHtml(sub, active)}
              ${st !== 'none' || active ? subMetricsHtml(sub) : ''}
              ${st !== 'none' || active ? segmentsHtml(sub) : ''}
              <div class="manual-row">
                <span class="manual-label">手动微调时间轴</span>
                <button class="btn btn-tiny btn-ghost shift" data-action="manual-shift" data-delta="-0.5" ${active ? '' : 'disabled'}>−0.5s</button>
                <button class="btn btn-tiny btn-ghost shift" data-action="manual-shift" data-delta="-0.1" ${active ? '' : 'disabled'}>−0.1s</button>
                <button class="btn btn-tiny btn-ghost shift" data-action="manual-shift" data-delta="0.1" ${active ? '' : 'disabled'}>+0.1s</button>
                <button class="btn btn-tiny btn-ghost shift" data-action="manual-shift" data-delta="0.5" ${active ? '' : 'disabled'}>+0.5s</button>
                <span style="font-size:11.5px;color:var(--faint);margin-left:4px">字幕慢了就加，字幕快了就减${Math.abs(Number(sub.manualOffsetSec) || 0) > 0.001 ? ` · 已手动累计 ${fmtSigned(Number(sub.manualOffsetSec), 2)}s` : ''}</span>
              </div>
              <div class="split-actions">
                <button class="btn btn-tiny btn-ghost" data-action="subtitle-restore" ${sub.origBackupPath ? '' : 'disabled'} title="${sub.origBackupPath ? '把字幕文件还原为首次校准前的 .orig.bak 备份' : '还没有校准备份；只有自动校准或手动微调过才有 .orig.bak'}">↩ 还原原字幕</button>
                <span style="font-size:11.5px;color:var(--faint)">${sub.backupPath ? `下载时已备份原同名文件：${esc(String(sub.backupPath).split(/[\\/]/).pop())}` : ''}</span>
                <span class="spacer"></span>
                <span style="font-size:11.5px;color:var(--faint)">脚本驱动 · 20Hz 互相关 + 帧率换算 + 前中后分段校验</span>
              </div>
            </section>

            <section class="panel">
              <div class="panel-head">
                <div class="panel-title">⌕ 候选字幕 <span style="font-weight:500;color:var(--faint);font-size:12px">${candidateCount ? `已找到 ${candidateCount} 条` : ''}</span></div>
                <div class="panel-actions">
                  <button class="btn btn-tiny btn-ghost" data-action="open-subhd">在 SubHD 搜索「${esc(meta.title || (m.parsed && m.parsed.cleanTitle) || '')}」↗</button>
                </div>
              </div>
              ${candidatesHtml(m, sub)}
            </section>

            <section class="panel">
              <div class="panel-head"><div class="panel-title">≡ 操作日志</div><span style="font-size:11.5px;color:var(--faint)">最近 ${Math.min(logs.length, 50)} 条 · 新操作在最上方</span></div>
              <div class="logs">${logsHtml}</div>
            </section>

            <section class="panel">
              <div class="panel-head"><div class="panel-title">🎞 文件与片名解析</div>
                <div class="panel-actions"><button class="btn btn-tiny btn-ghost" data-action="open-folder">▣ 在文件夹中显示</button></div>
              </div>
              <div class="info-grid">
                <div class="k">文件路径</div><div class="v"><span class="mono">${esc(m.path)}</span></div>
                <div class="k">原始文件名</div><div class="v">${esc(m.filename)} <span style="color:var(--faint)">（始终保留，不改名不移动）</span></div>
                <div class="k">清洗片名</div><div class="v">${esc((m.parsed && m.parsed.cleanTitle) || '—')}${m.parsed && m.parsed.year ? ` · 年份 ${esc(m.parsed.year)}` : ' · 年份未识别'}${m.parsed && m.parsed.isChinese ? ' · 中文片名' : ''}</div>
                <div class="k">刮削检索词</div><div class="v">${esc(((m.parsed && m.parsed.queries) || []).join('  /  ') || '—')}</div>
                <div class="k">技术参数</div><div class="v">${m.width && m.height ? `${m.width}×${m.height}` : '分辨率未知'} · 视频 ${esc(m.videoCodec || '—')} · 音频 ${esc(m.audioCodec || '—')} · ${esc(fmtDurClock(m.durationSec))} · ${esc(fmtBytes(m.size))}${m.scanError ? ` · <span style="color:#ffb9a8">读取提示：${esc(m.scanError)}</span>` : ''}</div>
                <div class="k">入库 / 更新</div><div class="v">入库 ${esc(fmtDateTime(m.addedAt))} · 更新 ${esc(fmtDateTime(m.updatedAt))}${m.lastPlayedAt ? ` · 上次播放 ${esc(fmtDateTime(m.lastPlayedAt))}` : ''}</div>
              </div>
            </section>
          </div>
        </div>
      </div>
    </div>`;
  }

  // ---------------- rematch modal
  function rematchHtml() {
    const rm = state.rematch;
    const movie = state.detailMovie && state.detailMovie.id === rm.movieId ? state.detailMovie : null;
    const current = movie ? movieTitle(movie) : '';
    return `<div class="modal-backdrop" data-modal="rematch" style="z-index:140">
      <div class="modal modal-narrow" role="dialog" aria-modal="true" aria-label="重新匹配影片">
        <div class="modal-scroll">
          <button class="modal-close" data-action="close-rematch" title="关闭（Esc）" aria-label="关闭重新匹配">✕</button>
          <div class="rematch-head">
            <h2>✎ 重新匹配影片</h2>
            <p>当前：<b style="color:#e6e9f2">${esc(current || '—')}</b>　·　输入中文或英文片名（也可加年份，如「盗梦空间 2010」），实时检索豆瓣（配置了 TMDB Key 时同时检索 TMDB）候选，确认后更新海报、简介与资料。</p>
            <div class="rematch-search">
              <input class="input" id="rematch-input" type="search" autocomplete="off" spellcheck="false" value="${esc(rm.query)}" placeholder="输入片名搜索候选…">
              <button class="btn btn-primary" data-action="rematch-retry">搜索</button>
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
    if (rm.loading) return '<div class="rematch-state">正在实时搜索候选影片…（豆瓣接口有节流，限流时自动 IMDb 免代理兜底，请稍候）</div>';
    if (rm.error) return `<div class="rematch-state error">搜索失败：${esc(rm.error)}<br><button class="btn btn-ghost btn-small" style="margin-top:10px" data-action="rematch-retry">重试</button></div>`;
    if (!rm.searched) return '<div class="rematch-state">输入片名开始搜索。</div>';
    if (!rm.results.length) return '<div class="rematch-state">没有找到候选影片。试试只输入中文片名或英文原名，或去掉年份/副标题。</div>';
    return `<div class="rematch-list" id="rematch-list">${rm.results.map((c, i) => {
      const metaBits = [];
      if (c.year) metaBits.push(`<span>${esc(c.year)}</span>`);
      if (c.rating) metaBits.push(`<span style="color:#ffd37a">★ ${Number(c.rating).toFixed(1)}${c.ratingCount ? `（${fmtCount(c.ratingCount)}人）` : ''}</span>`);
      if (c.cardSubtitle) metaBits.push(`<span>${esc(c.cardSubtitle)}</span>`);
      metaBits.push(`<span>${esc(c.sourceLabel || (c.source === 'douban' ? '豆瓣' : (c.source === 'imdb' ? 'IMDb' : (c.source === 'tmdb' ? 'TMDB' : '未知来源'))))}</span>`);
      return `<div class="rematch-row">
        <div class="rematch-thumb">🎬</div>
        <div class="rematch-main">
          <div class="rematch-title">${esc(c.title || '未命名')}${c.subTitle ? ` <span style="font-weight:400;color:var(--muted)">/ ${esc(c.subTitle)}</span>` : ''}</div>
          <div class="rematch-meta">${metaBits.join('')}</div>
        </div>
        <button class="btn btn-small btn-accent" data-action="rematch-apply" data-index="${i}">选用并更新</button>
      </div>`;
    }).join('')}</div>`;
  }

  function openRematch(movieId) {
    const m = state.detailMovie;
    if (!m || m.id !== movieId) return;
    state.rematch = {
      movieId, query: (m.meta && m.meta.title) || (m.parsed && m.parsed.cleanTitle) || '', results: [], loading: false, error: '', searched: false,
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
      rm.error = (err && err.message) || '搜索失败';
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
  function previewHtml() {
    const p = state.preview;
    const m = state.detailMovie && state.detailMovie.id === p.movieId ? state.detailMovie : null;
    const title = (m && movieTitle(m)) || p.title || '内置预览';
    const hasSub = Boolean(p.vtt && p.vtt.replace(/^WEBVTT\s*/, '').trim());
    return `<div class="modal-backdrop" data-modal="preview" style="z-index:150">
      <div class="modal modal-preview" role="dialog" aria-modal="true" aria-label="内置预览">
        <div class="modal-scroll">
          <button class="modal-close" data-action="close-preview" title="关闭（Esc）" aria-label="关闭预览">✕</button>
          <div class="preview-head">
            <h2>▷ 内置预览 · ${esc(title)}</h2>
            <p>${p.ready ? (hasSub ? '已加载当前校准后的中文字幕轨（WebVTT），可在播放器右下角字幕按钮中切换。' : '当前没有可用字幕，仅预览画面。') : '正在准备字幕轨…'}</p>
          </div>
          <div class="preview-stage">
            <video id="preview-video" controls playsinline preload="metadata" src="cinevault://asset/video/${encodeURIComponent(p.movieId)}"></video>
            <div id="preview-error" class="preview-error hidden">
              <div style="font-size:24px">🎞</div>
              <div><b>浏览器内核无法直接解码这个视频格式</b></div>
              <div>内置预览仅支持 MP4（H.264 / AAC）与 WebM。MKV、AVI、WMV、RMVB、HEVC、AC3/DTS 等封装或编码请关闭预览后点「外部播放器打开」（推荐 IINA / VLC / mpv / PotPlayer，可自动挂载校准后的字幕）。</div>
            </div>
          </div>
          <div class="preview-note">
            <b>提示：</b>预览通过本地流式协议读取视频（支持拖动进度条）；字幕由当前外挂字幕实时转换，手动微调或重新校准后重新打开预览即可看到最新时间轴。外挂字幕文件本身不会被预览修改。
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
    video.addEventListener('error', () => { if (errBox) errBox.classList.remove('hidden'); });
    video.addEventListener('loadeddata', () => { if (errBox) errBox.classList.add('hidden'); });
    if (p.error) { if (errBox) { errBox.classList.remove('hidden'); errBox.innerHTML = `<div>无法读取字幕：${esc(p.error)}</div>`; } }
    const vttOk = p.vtt && p.vtt.replace(/^WEBVTT\s*/, '').trim().length > 0;
    if (p.ready && vttOk) {
      cleanupPreviewBlob();
      try {
        const blob = new Blob([p.vtt], { type: 'text/vtt' });
        state.previewBlobUrl = URL.createObjectURL(blob);
        const track = document.createElement('track');
        track.kind = 'subtitles'; track.label = '中文字幕'; track.srclang = 'zh'; track.default = true;
        track.src = state.previewBlobUrl;
        video.appendChild(track);
        const show = () => { try { if (video.textTracks && video.textTracks[0]) video.textTracks[0].mode = 'showing'; } catch (_) { /* ignore */ } };
        video.addEventListener('loadedmetadata', show, { once: true });
        track.addEventListener('load', show, { once: true });
        show();
      } catch (err) {
        console.error('[CineVault] failed to attach subtitle track', err);
      }
    }
    try { const pr = video.play(); if (pr && typeof pr.catch === 'function') pr.catch(() => {}); } catch (_) { /* ignore */ }
  }
  async function openPreview(movieId) {
    const m = state.detailMovie;
    if (!m || m.id !== movieId) return;
    cleanupPreviewBlob();
    state.preview = { movieId, title: movieTitle(m), vtt: '', ready: false, error: '' };
    renderModals({ keepScroll: true });
    try {
      const vtt = await invoke('subtitle:vtt', movieId);
      if (!state.preview || state.preview.movieId !== movieId) return;
      state.preview.vtt = typeof vtt === 'string' ? vtt : '';
      state.preview.ready = true;
      renderModals({ keepScroll: true });
    } catch (err) {
      if (!state.preview || state.preview.movieId !== movieId) return;
      state.preview.ready = true; state.preview.error = (err && err.message) || '读取字幕失败';
      renderModals({ keepScroll: true });
    }
  }
  function closePreview() {
    cleanupPreviewBlob();
    state.preview = null;
    renderModals({ keepScroll: true });
  }

  // ---------------- modal actions
  function toastForAlign(movie) {
    const st = subStatusOf(movie);
    const sub = movie.sub || {};
    if (st === 'aligned') showToast(`🟢 字幕已对齐：${sub.summary || ''}`, 'success', 4200);
    else if (st === 'calibrated') showToast(`🟡 已自动校准并重写时间轴：${sub.summary || ''}`, 'success', 5200);
    else if (st === 'matched') showToast(`🔵 已配字幕（极速模式）：${sub.summary || ''}`, 'success', 4200);
    else if (st === 'mismatch') showToast(`🔴 字幕疑似不匹配，建议换源：${(sub.reasons || []).join('；') || sub.summary || ''}`, 'warn', 6000);
    else if (st === 'none') showToast(`⚪ 未找到可用字幕：${sub.summary || '可到 SubHD 手动查找'}`, 'warn', 5600);
    else showToast(sub.summary || '已完成', 'info', 3600);
  }

  const modalActions = {
    'close-detail': () => closeDetail(),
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
        const res = await invoke('play:external', state.detailMovie.id);
        if (res.subtitleApplied) showToast(`已用 ${res.playerLabel} 打开，并自动挂载中文字幕`, 'success', 4200);
        else if (res.subtitlePath) showToast(`已用 ${res.playerLabel} 打开。默认播放器不会自动挂载中文字幕，建议安装 IINA / VLC / mpv / PotPlayer 后再点一次`, 'warn', 6200);
        else showToast(`已用 ${res.playerLabel} 打开（当前无字幕）`, 'info', 3600);
        scheduleRefresh(400);
      });
    },
    'open-preview': async () => { if (state.detailMovie) await openPreview(state.detailMovie.id); },
    'rematch-open': async () => { if (state.detailMovie) openRematch(state.detailMovie.id); },
    'rematch-retry': async (btn) => {
      if (!state.rematch) return;
      if (btn && btn.id !== 'rematch-input') { /* button path */ }
      const input = $('#rematch-input');
      if (input) state.rematch.query = input.value;
      doRematchSearch();
    },
    'rematch-apply': async (btn) => {
      const rm = state.rematch; const m = state.detailMovie;
      if (!rm || !m) return;
      const candidate = rm.results[Number(btn.dataset.index)];
      if (!candidate) return;
      await withBtnBusy(btn, async () => {
        const updated = await invoke('rematch:apply', rm.movieId, candidate);
        closeRematchSilent();
        setDetailMovie(updated);
        showToast(`已重新匹配为「${updated.meta.title}」（${updated.meta.year || '年份未知'}）`, 'success', 4200);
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
        if (res.candidates.length) showToast(`找到 ${res.candidates.length} 条候选字幕，已按 CID 精确匹配 / 简体双语 / 时长吻合 / 格式排序`, 'success', 4600);
        else showToast('没有找到可用字幕。可到 SubHD 手动查找同版本字幕，或换成更准确的片名/年份再试', 'warn', 5200);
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
        showToast(`已手动微调 ${delta > 0 ? '+' : ''}${delta}s（累计 ${fmtSigned(Number(updated.sub.manualOffsetSec) || 0, 2)}s），状态标记为 🟡 已校准`, 'success', 3600);
      });
    },
    'subtitle-restore': async (btn) => {
      const m = state.detailMovie; if (!m) return;
      await withBtnBusy(btn, async () => {
        const updated = await invoke('subtitle:restore', m.id);
        setDetailMovie(updated);
        showToast('已还原原始字幕备份（.orig.bak）；如需重新对齐请点「重新检查对齐」', 'success', 4400);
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
        showToast('AI 已把英文资料翻译为中文并保存', 'success', 4200);
      });
    },
    'ai-guess': async (btn) => {
      const m = state.detailMovie; if (!m) return;
      if (!ensureAiEnabled()) return;
      await withBtnBusy(btn, async () => {
        const updated = await invoke('ai:guessMovie', m.id);
        setDetailMovie(updated);
        showToast(`🤖 AI 猜片名为「${updated.meta.title}」（${updated.meta.year || '年份未知'}），已更新海报与资料`, 'success', 5200);
      });
    },
    'ai-subtitle-check': async (btn) => {
      const m = state.detailMovie; if (!m) return;
      if (!ensureAiEnabled()) return;
      await withBtnBusy(btn, async () => {
        const updated = await invoke('ai:subtitleCheck', m.id);
        setDetailMovie(updated);
        const chk = (updated.sub && updated.sub.aiCheck) || {};
        showToast(`🤖 AI 字幕抽检：${chk.verdictLabel || '已完成'} — ${chk.summary || ''}`, 'info', 5600);
      });
    },
  };

  function ensureAiEnabled() {
    if (state.ai && state.ai.enabled) return true;
    showToast('AI 智能助手尚未开启，已跳转到「AI 智能助手」面板，可按引导开启', 'info', 4800);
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
      showToast(`已在浏览器打开 SubHD 搜索「${q}」；下载字幕后放到视频同目录，再点「重新检查对齐」`, 'info', 5600);
    } catch (err) {
      showToast(err.message || '无法打开浏览器', 'error');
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

    // Library action buttons (sidebar + topbar)
    $('#btn-scan').addEventListener('click', (e) => onScanButton(e.currentTarget));
    $('#btn-top-scan').addEventListener('click', (e) => onScanButton(e.currentTarget));
    $('#btn-scrape').addEventListener('click', (e) => onScrapeButton(e.currentTarget));
    $('#btn-top-scrape').addEventListener('click', (e) => onScrapeButton(e.currentTarget));
    $('#btn-align-all').addEventListener('click', (e) => onAlignButton(e.currentTarget));
    $('#btn-top-align').addEventListener('click', (e) => onAlignButton(e.currentTarget));
    const pipeSide = $('#btn-pipeline'); if (pipeSide) pipeSide.addEventListener('click', (e) => onPipelineButton(e.currentTarget));
    const pipeTop = $('#btn-top-pipeline'); if (pipeTop) pipeTop.addEventListener('click', (e) => onPipelineButton(e.currentTarget));
    const modeSel = $('#pipeline-mode-select');
    if (modeSel) modeSel.addEventListener('change', async () => {
      const mode = modeSel.value;
      try {
        const cfg = await invoke('config:update', { alignMode: mode });
        if (cfg) state.config = cfg;
        renderSidebar(); renderSettings();
        showToast(mode === 'subtitle-only'
          ? '已切换为「极速模式」：一键流程与批量字幕仅自动配字幕并比对时长（不做音轨对轴）'
          : '已切换为「标准模式」：先极速配齐字幕，再用三段 Fast-Seek 快速对轴', 'success', 4200);
      } catch (err) {
        showToast((err && err.message) || '切换字幕模式失败', 'error', 5200);
        renderSidebar();
      }
    });
    const clearSide = $('#btn-clear-library'); if (clearSide) clearSide.addEventListener('click', () => openClearConfirm());
    const clearTop = $('#btn-top-clear'); if (clearTop) clearTop.addEventListener('click', () => openClearConfirm());
    const aiSearchBtn = $('#btn-ai-search');
    if (aiSearchBtn) aiSearchBtn.addEventListener('click', () => { if (state.aiSemantic) clearAiSemantic({ clearInput: true }); else runAiSemanticSearch(); });

    // Smart-scan notice bar (switch to full-disk scan / dismiss)
    const noticeEl = $('#scan-notice');
    if (noticeEl) noticeEl.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-notice-action]'); if (!btn) return;
      if (btn.dataset.noticeAction === 'dismiss') { state.scanNotice = null; renderScanNotice(); return; }
      if (btn.dataset.noticeAction === 'full-scan') {
        if (state.jobs.pipeline.status === 'running') { showToast('一键流程正在进行中，可等待当前任务结束或先暂停/清空片库', 'info', 4400); return; }
        await withBtnBusy(btn, async () => { await startPipeline({ scanMode: 'full', force: true }); });
      }
    });
    const aiBanner = $('#ai-search-banner');
    if (aiBanner) aiBanner.addEventListener('click', (e) => { if (e.target.closest('[data-ai-clear]')) clearAiSemantic({ clearInput: true }); });
    const aiPanel = $('#ai-panel');
    if (aiPanel) aiPanel.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-ai-action]'); if (!btn) return;
      try { await onAiAction(btn); } catch (err) { showToast((err && err.message) || 'AI 操作失败', 'error', 6000); }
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
      state.statusFilter = btn.dataset.status; renderStats(); renderTabs(); renderGrid();
    });
    $('#stat-row').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-status]'); if (!btn) return;
      state.statusFilter = state.statusFilter === btn.dataset.status && btn.dataset.status !== 'all' ? 'all' : btn.dataset.status;
      renderStats(); renderTabs(); renderGrid();
      const grid = $('#poster-grid'); if (grid) grid.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
    $('#active-filters').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-clear-filter]'); if (!btn) return;
      const key = btn.dataset.clearFilter;
      if (key === 'status') state.statusFilter = 'all';
      else if (key === 'genre') state.genre = '';
      else if (key === 'year') state.year = '';
      else if (key === 'folder') state.folder = '';
      else if (key === 'query') { state.query = ''; search.value = ''; clearBtn.classList.add('hidden'); }
      renderStats(); renderTabs(); renderFilterOptions(); renderGrid();
    });
    $('#filter-genre').addEventListener('change', (e) => { state.genre = e.target.value; renderGrid(); });
    $('#filter-year').addEventListener('change', (e) => { state.year = e.target.value; renderGrid(); });
    $('#filter-folder').addEventListener('change', (e) => { state.folder = e.target.value; renderGrid(); });
    $('#sort-by').addEventListener('change', (e) => { state.sort = e.target.value; renderGrid(); });

    // Poster grid: image load/error capture + open detail
    const grid = $('#poster-grid');
    grid.addEventListener('load', (e) => { if (e.target && e.target.tagName === 'IMG') e.target.classList.add('loaded'); }, true);
    grid.addEventListener('error', (e) => { if (e.target && e.target.tagName === 'IMG') e.target.classList.add('broken'); }, true);
    grid.addEventListener('click', (e) => {
      const card = e.target.closest('.movie-card'); if (!card) return;
      openDetail(card.dataset.id);
    });
    grid.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const card = e.target.closest('.movie-card'); if (!card) return;
      e.preventDefault(); openDetail(card.dataset.id);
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
        state.statusFilter = 'all'; state.genre = ''; state.year = ''; state.folder = ''; state.query = '';
        search.value = ''; clearBtn.classList.add('hidden');
        renderStats(); renderTabs(); renderFilterOptions(); renderGrid();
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
          if (state.jobs.scan.status === 'running') { showToast('扫描正在进行中，可在右下角任务浮窗暂停或继续', 'info'); return; }
          if (state.jobs.scan.status === 'paused') applyJob('scan', await invoke('scan:resume'));
          else await startScan(folderId);
        });
      } else if (act === 'remove-folder') await removeFolderFlow(btn, btn.dataset.id);
      else if (act === 'open-ai') switchView('ai');
      else if (act === 'clear-library') openClearConfirm();
      else if (act === 'save-tmdb') await saveKeyFlow(btn, 'tmdb', '#tmdb-key-input');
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
            showToast(`发现新版本 v${st.latestVersion}，可点击「下载更新」应用内直连升级`, 'info', 5200);
          } else if (st && st.status === 'up-to-date') {
            showToast(`当前已是最新版本（v${st.currentVersion}）`, 'success', 3600);
          } else if (st && st.status === 'error') {
            showToast(`检查更新失败：${st.error || '未知错误'}`, 'error', 6000);
          }
        });
      } else if (act === 'updater-download') {
        await withBtnBusy(btn, async () => {
          const st = await invoke('updater:download');
          applyUpdaterState(st, { notify: false });
          if (st && st.status === 'downloaded') {
            state.updaterReadyNotifiedVersion = st.latestVersion || '';
            showToast(`新版本 v${st.latestVersion} 下载并校验完成，点击「立即重启并完成更新」即可升级`, 'success', 5600);
          } else if (st && st.status === 'error') {
            showToast(`下载更新失败：${st.error || '未知错误'}`, 'error', 6400);
          }
        });
      } else if (act === 'updater-cancel') {
        await withBtnBusy(btn, async () => {
          const st = await invoke('updater:cancel');
          applyUpdaterState(st, { notify: false });
          showToast('已取消更新下载', 'info', 3400);
        });
      } else if (act === 'updater-install') {
        await withBtnBusy(btn, async () => {
          await invoke('updater:install');
          showToast('正在准备安装新版本并重启影库管家…', 'info', 5000);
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
          showToast(val ? `已保存 GitHub 更新加速镜像：${cfg.updateMirror}` : '已清空更新加速镜像（将直连 GitHub）', 'success', 4200);
        });
      } else if (act === 'clear-update-mirror') {
        await withBtnBusy(btn, async () => {
          const cfg = await invoke('config:update', { updateMirror: '' });
          if (cfg) state.config = cfg;
          renderSettings();
          showToast('已清除更新加速镜像，恢复直连 GitHub', 'info', 3600);
        });
      }
    });
    $('#settings-root').addEventListener('change', async (e) => {
      const autoChk = e.target.closest('[data-settings-action="updater-auto-check"]');
      if (autoChk) {
        const checked = Boolean(autoChk.checked);
        try {
          const cfg = await invoke('config:update', { autoCheckUpdates: checked });
          if (cfg) state.config = cfg;
          renderSettings();
          showToast(checked ? '已开启启动时自动静默检查更新' : '已关闭启动时自动检查更新（仍可随时手动检查）', 'info', 3600);
        } catch (err) {
          showToast((err && err.message) || '保存自动更新设置失败', 'error', 5200);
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
          showToast(mode === 'subtitle-only'
            ? '已切换为「极速模式」：仅自动配字幕并比对时长（不做音轨对轴）'
            : '已切换为「标准模式」：先批量配字幕，再用三段 Fast-Seek 快速对轴', 'success', 4200);
        } catch (err) {
          showToast((err && err.message) || '切换字幕模式失败', 'error', 5200);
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
        showToast(mode === 'full' ? '该目录已设为「强制全盘扫描」：将递归全盘并跳过相机目录 / 流水号文件' : '该目录已设为「智能优先『电影』目录」', 'success', 4400);
      } catch (err) {
        showToast((err && err.message) || '切换扫描模式失败', 'error', 5200);
        renderSettings();
      }
    });
    $('#settings-root').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      if (e.target && e.target.id === 'tmdb-key-input') { const b = $('[data-settings-action="save-tmdb"]', $('#settings-root')); if (b) b.click(); }
      if (e.target && e.target.id === 'assrt-token-input') { const b = $('[data-settings-action="save-assrt"]', $('#settings-root')); if (b) b.click(); }
      if (e.target && e.target.id === 'updater-mirror-input') { const b = $('[data-settings-action="save-update-mirror"]', $('#settings-root')); if (b) b.click(); }
    });

    // Modal root: backdrop click, buttons, rematch input
    const modalRoot = $('#modal-root');
    modalRoot.addEventListener('mousedown', (e) => {
      if (!e.target.classList.contains('modal-backdrop')) return;
      const which = e.target.dataset.modal;
      if (which === 'clear') closeClearConfirm();
      else if (which === 'rematch') closeRematch();
      else if (which === 'preview') closePreview();
      else if (which === 'detail') closeDetail();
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
      try { await handler(btn); } catch (err) { showToast((err && err.message) || '操作失败', 'error', 5600); }
    });
    // Images inside modal (poster fallback)
    modalRoot.addEventListener('error', (e) => { if (e.target && e.target.tagName === 'IMG') e.target.classList.add('broken'); }, true);
    modalRoot.addEventListener('load', (e) => { if (e.target && e.target.tagName === 'IMG') e.target.classList.add('loaded'); }, true);

    // Global keys
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (state.clearConfirm) { closeClearConfirm(); return; }
        if (state.rematch) { closeRematch(); return; }
        if (state.preview) { closePreview(); return; }
        if (state.detailId) { closeDetail(); return; }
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
        if (payload && payload.status === 'done') { scheduleRefresh(200); showToast(payload.message || '一键流程已完成', 'success', 5600); }
        else if (payload && payload.status === 'error') { scheduleRefresh(200); showToast(`一键流程出错：${payload.error || '未知错误'}`, 'error', 7000); }
      } else if (type === 'douban:blocked') {
        state.doubanBlockedUntil = (payload && payload.blockedUntil) || (Date.now() + 15000);
        showToast(`豆瓣接口触发风控/限流（${(payload && payload.message) || '403 need_login'}），已自动退避并切换全新 bid 重试；仍被挡时将自动使用 IMDb 免代理兜底`, 'warn', 6000);
      } else if (type === 'ai:download') {
        state.aiDownload = payload || null;
        if (state.view === 'ai') updateAiDownloadDom();
        const st = payload && payload.status;
        if (payload && (st === 'done' || st === 'error' || st === 'cancelled' || st === 'paused')) {
          if (payload.kind === 'model' && st === 'done') showToast(`本地模型下载完成${payload.filePath ? `：${String(payload.filePath).split(/[\\/]/).pop()}` : ''}`, 'success', 4800);
          if (st === 'error') showToast(payload.kind === 'runtime' ? `运行时下载/安装失败：${payload.error || '未知错误'}` : `模型下载失败：${payload.error || '未知错误'}`, 'error', 6400);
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
    } catch (err) {
      console.error('[CineVault] init failed', err);
      showToast(`初始化失败：${(err && err.message) || err}`, 'error', 8000);
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();

'use strict';

/**
 * Structured local "What's New" release notes (zh-CN / zh-TW / en)
 * plus semver comparison and startup display decision logic (matching SnapStage UX).
 */

const { compareSemver } = require('./updater');

const RELEASE_NOTES = [
  {
    version: '1.4.0',
    date: '2027-01-02',
    latest: true,
    locales: {
      'zh-CN': {
        headline: 'CineVault v1.4.0 更新内容',
        subtitle: '3D 流光墙海报墙、极简意象化界面与详情页减字重构、外部播放器菜单化首选，以及应用内更新器系统代理修复。',
        highlights: [
          {
            icon: '🎞️',
            title: '3D 流光墙海报墙',
            summary: '全新默认海报视图：黑底单列倾斜 3D 展板依次铺展，底部书脊信息条呈现评分、片名与字幕状态；滚轮 / 拖动带惯性阻尼滑动，焦点展板自动抬升放大，顶栏一键切回经典海报网格；自动遵循系统「减弱动态效果」回退为静态列表，大片库启用虚拟化挂载保持流畅。',
          },
          {
            icon: '✨',
            title: '极简意象化界面与详情页减字重构',
            summary: '可折叠极简左栏、纯图标顶栏与右下角固定「+」悬浮球（含自动收起的任务进度队列）；影院风模糊背景详情页默认仅保留核心信息行与纯图标操作按钮，剧情简介、技术参数与高级操作分别收入 ⓘ 信息浮层与「更多 ▾」菜单。',
          },
          {
            icon: '▶️',
            title: '外部播放器菜单化选择',
            summary: '详情页主播放按钮升级为「▶ + ▾」分裂按钮：点击 ▾ 直接展开已探测播放器列表并记住首选；设置页新增本机播放器单选卡片（自动选择、系统默认、自定义路径），首选播放器缺失时自动回退到默认探测顺序并给出提示。',
          },
          {
            icon: '🛰️',
            title: '应用内更新器系统代理修复',
            summary: '更新检查与下载改用 Electron net.fetch 网络栈，自动遵循 macOS / Windows 系统代理、PAC 脚本与 VPN 配置；流式下载加固超时、取消与异常状态判定，不再把停滞超时误判为用户取消。',
          },
        ],
      },
      'zh-TW': {
        headline: 'CineVault v1.4.0 更新內容',
        subtitle: '3D 流光牆海報牆、極簡意象化介面與詳情頁減字重構、外部播放器選單化首選，以及應用程式內更新器系統代理修正。',
        highlights: [
          {
            icon: '🎞️',
            title: '3D 流光牆海報牆',
            summary: '全新預設海報視圖：黑底單列傾斜 3D 展板依序鋪展，底部書脊資訊條呈現評分、片名與字幕狀態；滾輪／拖曳帶慣性阻尼滑動，焦點展板自動抬升放大，頂欄一鍵切回經典海報網格；自動遵循系統「減弱動態效果」回退為靜態清單，大片庫啟用虛擬化掛載保持流暢。',
          },
          {
            icon: '✨',
            title: '極簡意象化介面與詳情頁減字重構',
            summary: '可收合極簡左欄、純圖示頂欄與右下角固定「+」懸浮球（含自動收合的工作佇列）；影院風模糊背景詳情頁預設僅保留核心資訊列與純圖示操作按鈕，劇情簡介、技術參數與進階操作分別收納至 ⓘ 資訊浮層與「更多 ▾」選單。',
          },
          {
            icon: '▶️',
            title: '外部播放器選單化選擇',
            summary: '詳情頁主播放按鈕升級為「▶ + ▾」分裂按鈕：點擊 ▾ 直接展開已偵測播放器清單並記住首選；設定頁新增本機播放器單選卡片（自動選擇、系統預設、自訂路徑），首選播放器缺失時自動回退至預設偵測順序並提示原因。',
          },
          {
            icon: '🛰️',
            title: '應用程式內更新器系統代理修正',
            summary: '更新檢查與下載改用 Electron net.fetch 網路堆疊，自動遵循 macOS／Windows 系統代理、PAC 指令碼與 VPN 設定；串流下載強化逾時、取消與異常狀態判定，不再將停滯逾時誤判為使用者取消。',
          },
        ],
      },
      en: {
        headline: "What's New in CineVault v1.4.0",
        subtitle: '3D Shelf poster wall, minimalist icon-first UI with a decluttered detail page, selectable external player menu, and system-proxy support in the in-app updater.',
        highlights: [
          {
            icon: '🎞️',
            title: '3D Shelf Poster Wall',
            summary: 'New default library view: a single column of tilted 3D boards on a black stage with a book-spine strip showing rating, title and subtitle status. Wheel or drag glides with inertial damping and lifts the focused board toward you; one click switches back to the classic poster grid. Honors Reduce Motion with a static fallback and virtualizes mounting for large libraries.',
          },
          {
            icon: '✨',
            title: 'Minimalist Icon-First UI & Decluttered Detail Page',
            summary: 'Collapsible slim sidebar, pure-icon top toolbar and a fixed bottom-right “+” FAB with an auto-collapsing task queue. The blurred cinema-style detail page keeps only the core info row and icon buttons by default, folding synopsis, technical specs and advanced actions into the ⓘ popover and the “更多 ▾” (More) menu.',
          },
          {
            icon: '▶️',
            title: 'External Player Picker Menu',
            summary: 'The detail-page Play button becomes a “▶ + ▾” split button: ▾ opens the detected players list directly and remembers your preferred player. Settings adds a local player radio-card picker (Auto, System Default, Custom path); if the preferred player is missing, CineVault falls back to the auto order with a clear warning.',
          },
          {
            icon: '🛰️',
            title: 'System-Proxy Aware In-App Updater',
            summary: 'Update checks and downloads now use Electron’s net.fetch stack, automatically honoring macOS/Windows system proxies, PAC scripts and VPNs. Streaming downloads harden timeout, cancellation and error-state handling so stalled transfers are no longer mistaken for a user cancel.',
          },
        ],
      },
    },
  },
  {
    version: '1.3.0',
    date: '2026-12-30',
    latest: false,
    locales: {
      'zh-CN': {
        headline: 'CineVault v1.3.0 更新内容',
        subtitle: '界面全面去重减负、外部播放器可靠唤起、内置预览字幕防重叠开关、无标签内嵌中字抽样识别与剧集自动分组合集。',
        highlights: [
          {
            icon: '✨',
            title: '界面全面去重减负与渐进式信息层次',
            summary: '精简侧栏与顶栏重复操作按钮，移除冗余统计条，将次级筛选与高级诊断折叠收纳至抽屉与详情折叠区，弹窗与通知层次更清晰聚焦。',
          },
          {
            icon: '▶️',
            title: '外部播放器可靠唤起与自定义路径配置',
            summary: '扩展 macOS / Windows 多播放器探测范围，新增启动 300ms 存活检测与多候选自动回退，最终以系统默认关联（shell.openPath）兜底，并支持在设置页直接指定自定义播放器路径。',
          },
          {
            icon: '💬',
            title: '内置预览字幕彻底开关与硬字幕防重叠',
            summary: '预览页支持在关闭字幕、外置字幕与内嵌文本字幕间随时切换且彻底禁用不弹回；提供底部不透明黑底遮罩（含加高模式）与顶部避让显示，轻松避开画面硬字幕。',
          },
          {
            icon: '🔍',
            title: '内嵌中文字幕抽样识别与优先匹配',
            summary: '升级媒体探测至 SUB_PROBE_VERSION = 3，对 und / chi / zh 等无标签或模糊内嵌文本轨进行正文抽样识别，并在存在目标内嵌轨时自动解除错配/非目标外挂字幕遮蔽。',
          },
          {
            icon: '📺',
            title: '剧集自动分组、合集卡片与分季选集弹窗',
            summary: '智能识别单季/多季剧集命名且不误伤电影标题中的数字；海报墙自动聚合成剧集合集卡片，点击可按季浏览选集列表，并支持 TMDB TV 重匹配全集元数据一键同步。',
          },
        ],
      },
      'zh-TW': {
        headline: 'CineVault v1.3.0 更新內容',
        subtitle: '介面全面去重減負、外部播放器可靠喚起、內建預覽字幕防重疊開關、無標籤內嵌中字抽樣辨識與劇集自動分組合集。',
        highlights: [
          {
            icon: '✨',
            title: '介面全面去重減負與漸進式資訊層次',
            summary: '精簡側欄與頂欄重複操作按鈕，移除冗餘統計列，將次級篩選與進階診斷折疊收納至抽屜與詳情折疊區，彈窗與通知層次更清晰聚焦。',
          },
          {
            icon: '▶️',
            title: '外部播放器可靠喚起與自訂路徑設定',
            summary: '擴充 macOS / Windows 多款播放器偵測範圍，新增啟動 300ms 存活檢測與多候選自動回退，最終以系統預設關聯（shell.openPath）兜底，並支援於設定頁直接指定自訂播放器路徑。',
          },
          {
            icon: '💬',
            title: '內建預覽字幕徹底開關與硬字幕防重疊',
            summary: '預覽頁支援在關閉字幕、外掛字幕與內嵌文字字幕間隨時切換且徹底停用不回彈；提供底部不透明黑底遮罩（含加高模式）與頂部避讓顯示，輕鬆避開畫面硬字幕。',
          },
          {
            icon: '🔍',
            title: '內嵌中文字幕抽樣辨識與優先匹配',
            summary: '升級媒體探測至 SUB_PROBE_VERSION = 3，針對 und / chi / zh 等無標籤或模糊內嵌文字軌進行內文抽樣辨識，並在具備目標內嵌軌時自動解除錯配／非目標外掛字幕遮蔽。',
          },
          {
            icon: '📺',
            title: '劇集自動分組、合集卡片與分季選集彈窗',
            summary: '智慧辨識單季／多季劇集命名且不誤傷電影標題中的數字；海報牆自動聚合成劇集合集卡片，點擊可按季瀏覽選集清單，並支援 TMDB TV 重新匹配全集資料一鍵同步。',
          },
        ],
      },
      en: {
        headline: "What's New in CineVault v1.3.0",
        subtitle: 'Decluttered progressive UI, reliable external player launching, anti-overlap preview subtitle controls, embedded Chinese text sampling, and automatic TV series grouping.',
        highlights: [
          {
            icon: '✨',
            title: 'Decluttered UI & Progressive Disclosure',
            summary: 'Removed duplicated sidebar/topbar buttons and redundant stat bars, folded secondary filters and advanced diagnostics into clean drawers, and refined modal & toast layering.',
          },
          {
            icon: '▶️',
            title: 'Reliable External Player Launch & Custom Path',
            summary: 'Expanded macOS/Windows player discovery with 300ms liveness verification, automatic candidate fallback, shell.openPath safety net, and a dedicated custom player path picker in Settings.',
          },
          {
            icon: '💬',
            title: 'Preview Subtitle Off/External/Embedded Switch & Anti-Overlap',
            summary: 'Switch freely between off, external, and embedded subtitles without snap-back; toggle bottom opaque black-box masking (with tall mode) or top-avoid placement to stay clear of hardcoded subs.',
          },
          {
            icon: '🔍',
            title: 'Embedded Chinese Sampling & Priority Matching',
            summary: 'Upgraded media probing to SUB_PROBE_VERSION = 3 to sample und/chi/zh embedded text tracks directly and automatically clear mismatched or wrong-language external subtitles masking a valid embedded track.',
          },
          {
            icon: '📺',
            title: 'Automatic TV Series Grouping & Episode Picker',
            summary: 'Accurately parses single- and multi-season episodes without misclassifying numbers in movie titles, groups episodes into poster-wall series cards with a season/episode modal, and syncs TMDB TV rematches across all episodes.',
          },
        ],
      },
    },
  },
  {
    version: '1.2.0',
    date: '2026-12-29',
    latest: false,
    locales: {
      'zh-CN': {
        headline: 'CineVault v1.2.0 更新内容',
        subtitle: '错误语言内置字幕零漏字全覆盖、小众外语片 AI 保序翻译、可插拔国内外数据源与全界面多语言。',
        highlights: [
          {
            icon: '🛡️',
            title: '错误语言内置字幕无死角全覆盖',
            summary: '全面识别 MKV/MP4 多条内置与外挂字幕语种；内置预览与 IINA/mpv 播放强制禁用错误内封轨，支持 .zh.default 优先命名、一键停用非目标外挂（自动备份）、硬字幕不透明黑底遮罩、离线繁转简，以及带完整安全护栏的无损容器重封装与原片一键还原。',
          },
          {
            icon: '🌐',
            title: '小众外语片内置轨提取 + AI 保序翻译',
            summary: '支持无损提取内置文本字幕轨或抓取外语字幕，按 20~30 条分批附带上下文交由 AI 翻译为纯目标语言或双语，严格校验条数与毫秒级时间轴零漂移；对 PGS/VobSub 位图轨给出清晰替代引导。',
          },
          {
            icon: '🔌',
            title: '开放可插拔海报源与字幕源（国内/海外预设）',
            summary: '新增 OMDb、TVmaze 元数据源与 OpenSubtitles REST v1、Subdl、SubSource 字幕源；提供中国大陆与海外一键预设，支持开关、优先级排序、BYOK 本地密钥、连通性测试与超时熔断降级。',
          },
          {
            icon: '🗣️',
            title: '简体中文 / 繁體中文 / English 全面国际化',
            summary: '界面语言、刮削元数据语言与目标字幕语言三项独立配置，实时切换无需重启，并自动联动元数据抓取与各字幕源评分排序。',
          },
        ],
      },
      'zh-TW': {
        headline: 'CineVault v1.2.0 更新內容',
        subtitle: '錯誤語言內建字幕零漏字全覆蓋、冷門外語片 AI 保序翻譯、可插拔國內外資料源與全介面多語言。',
        highlights: [
          {
            icon: '🛡️',
            title: '錯誤語言內建字幕無死角全覆蓋',
            summary: '完整辨識 MKV/MP4 多條內建與外掛字幕語種；內建預覽與 IINA/mpv 播放強制停用錯誤內封軌，支援 .default 優先命名、一鍵停用非目標外掛（自動備份）、硬字幕不透明黑底遮罩、離線繁轉簡，以及附完整安全護欄的無損容器重封裝與原片一鍵還原。',
          },
          {
            icon: '🌐',
            title: '冷門外語片內建軌提取 + AI 保序翻譯',
            summary: '支援無損提取內建文字字幕軌或抓取外語字幕，以 20~30 條分批攜帶上下文交由 AI 翻譯為純目標語言或雙語，嚴格校驗條數與毫秒時間軸零漂移；對 PGS/VobSub 點陣軌提供清楚替代引導。',
          },
          {
            icon: '🔌',
            title: '開放可插拔海報源與字幕源（大陸/海外預設）',
            summary: '新增 OMDb、TVmaze 資料源與 OpenSubtitles REST v1、Subdl、SubSource 字幕源；提供中國大陸與海外一鍵預設，支援開關、優先順序調整、BYOK 本機金鑰、連線測試與逾時熔斷降級。',
          },
          {
            icon: '🗣️',
            title: '简体中文 / 繁體中文 / English 全面國際化',
            summary: '介面語言、刮削資料語言與目標字幕語言三項獨立設定，即時切換免重啟，並自動聯動海報刮削與各字幕源評分排序。',
          },
        ],
      },
      en: {
        headline: "What's New in CineVault v1.2.0",
        subtitle: 'Zero-leak wrong-language subtitle coverage, AI timeline-safe subtitle translation, pluggable regional providers, and full i18n.',
        highlights: [
          {
            icon: '🛡️',
            title: 'Zero-Leak Coverage Over Wrong-Language Embedded Subtitles',
            summary: 'Detects all MKV/MP4 embedded and external subtitle languages; disables unwanted tracks in built-in preview & IINA/mpv, supports priority naming, safe one-click disable (.bak) of wrong external subs, opaque black-box mask mode for hardcoded subs, offline Trad→Simp conversion, and guarded lossless remux with instant restore.',
          },
          {
            icon: '🌐',
            title: 'Embedded Text Extraction + Timeline-Safe AI Translation',
            summary: 'Extracts embedded text tracks or fetches foreign subtitles and translates them in contextual 20–30 cue batches (target-only or bilingual) with strict 100% cue-count and zero-drift timestamp verification, plus clear guidance for bitmap PGS/VobSub tracks.',
          },
          {
            icon: '🔌',
            title: 'Pluggable Metadata & Subtitle Providers (CN / Global Presets)',
            summary: 'Adds OMDb & TVmaze metadata providers and OpenSubtitles REST v1, Subdl, and SubSource subtitle providers, with CN/Global presets, per-provider toggles, priority order, local-only BYOK keys, connectivity tests, and circuit-breaker fallback.',
          },
          {
            icon: '🗣️',
            title: 'Full Internationalization (简体中文 / 繁體中文 / English)',
            summary: 'Independent UI, metadata, and target subtitle language settings with instant switching and automatic linkage to scrapers and subtitle ranking.',
          },
        ],
      },
    },
  },
  {
    version: '1.1.0',
    date: '2026-10-15',
    latest: false,
    locales: {
      'zh-CN': {
        headline: '应用内更新与自升级',
        subtitle: '内置 GitHub Release 更新检测、国内镜像加速、SHA256 完整性校验与一键升级。',
        highlights: [
          { icon: '⬆️', title: '应用内更新推送与校验', summary: '启动静默检查新版本，支持国内镜像下载与 SHA256 哈希校验，安全完成一键覆盖升级。' },
        ],
      },
      'zh-TW': {
        headline: '應用程式內更新與自升級',
        subtitle: '內建 GitHub Release 更新偵測、鏡像加速、SHA256 完整性校驗與一鍵升級。',
        highlights: [
          { icon: '⬆️', title: '應用程式內更新推送與校驗', summary: '啟動靜默檢查新版本，支援鏡像下載與 SHA256 雜湊校驗，安全完成一鍵升級。' },
        ],
      },
      en: {
        headline: 'In-App Update & Auto-Upgrade',
        subtitle: 'GitHub Release detection, mirror acceleration, SHA256 integrity checks, and one-click upgrade.',
        highlights: [
          { icon: '⬆️', title: 'Verified In-App Self-Updater', summary: 'Checks GitHub Releases with mirror fallback and SHA256 verification before installing updates.' },
        ],
      },
    },
  },
  {
    version: '1.0.0',
    date: '2026-09-01',
    latest: false,
    locales: {
      'zh-CN': {
        headline: '初始版本',
        subtitle: '本地海报墙、一键扫盘刮削、三段 Fast-Seek 声画字幕对齐与本地/云端 AI 助手。',
        highlights: [
          { icon: '🎬', title: '影库、声画对齐与 AI 助手', summary: '零代理国内直连豆瓣/迅雷/射手字幕，支持波形 VAD 三段对轴、时间轴微调与 AI 语义找片。' },
        ],
      },
      'zh-TW': {
        headline: '初始版本',
        subtitle: '本機海報牆、一鍵掃盤刮削、三段 Fast-Seek 聲畫字幕對齊與本機/雲端 AI 助手。',
        highlights: [
          { icon: '🎬', title: '影庫、聲畫對齊與 AI 助手', summary: '支援豆瓣/迅雷/射手字幕、波形 VAD 三段對軸、時間軸微調與 AI 語意找片。' },
        ],
      },
      en: {
        headline: 'Initial Release',
        subtitle: 'Local poster wall, fast scanning & scraping, 3-point Fast-Seek audio-subtitle alignment, and local/cloud AI assistant.',
        highlights: [
          { icon: '🎬', title: 'Core Library, Audio Alignment & AI Assistant', summary: 'Poster wall, Douban/IMDb/TMDB scraping, VAD audio-subtitle alignment, and natural-language AI search.' },
        ],
      },
    },
  },
];

function normalizeNotesLocale(lang) {
  const s = String(lang || '').trim().toLowerCase();
  if (s === 'en' || s.startsWith('en-')) return 'en';
  if (s === 'zh-tw' || s === 'zh-hk' || s === 'zh-hant') return 'zh-TW';
  return 'zh-CN';
}

function getReleaseNotes(lang = 'zh-CN') {
  const loc = normalizeNotesLocale(lang);
  return RELEASE_NOTES.map((entry) => ({
    version: entry.version,
    date: entry.date,
    latest: Boolean(entry.latest),
    ...(entry.locales[loc] || entry.locales['zh-CN']),
  }));
}

/**
 * Decide whether the startup "What's New" modal should open automatically.
 * Returns true if:
 *  - alwaysShowWhatsNew === true, OR
 *  - lastSeenWhatsNewVersion is empty / invalid, OR
 *  - compareSemver(currentVersion, lastSeenWhatsNewVersion) > 0 (e.g. 1.3.0 -> 1.4.0).
 */
function shouldShowWhatsNew(currentVersionOrOpts, config = {}) {
  let cur;
  let cfg;
  if (currentVersionOrOpts && typeof currentVersionOrOpts === 'object') {
    cur = String(currentVersionOrOpts.currentVersion || '').trim();
    cfg = currentVersionOrOpts;
  } else {
    cur = String(currentVersionOrOpts || '').trim();
    cfg = config || {};
  }
  if (cfg.alwaysShowWhatsNew === true) return true;
  if (!cur) return false;
  const seen = String(cfg.lastSeenWhatsNewVersion || '').trim();
  if (!seen) return true;
  return compareSemver(cur, seen) > 0;
}

module.exports = {
  RELEASE_NOTES,
  normalizeNotesLocale,
  getReleaseNotes,
  shouldShowWhatsNew,
};

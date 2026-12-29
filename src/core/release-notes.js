'use strict';

/**
 * Structured local "What's New" release notes (zh-CN / zh-TW / en)
 * plus semver comparison and startup display decision logic (matching SnapStage UX).
 */

const { compareSemver } = require('./updater');

const RELEASE_NOTES = [
  {
    version: '1.2.0',
    date: '2026-12-29',
    latest: true,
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
 *  - compareSemver(currentVersion, lastSeenWhatsNewVersion) > 0 (e.g. 1.1.0 -> 1.2.0).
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

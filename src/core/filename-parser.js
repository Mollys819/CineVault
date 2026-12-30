'use strict';

const path = require('node:path');
const { hasCjk } = require('./util');

const VIDEO_EXTENSIONS = [
  '.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.ts', '.m2ts', '.webm', '.rmvb',
];
const VIDEO_EXT_SET = new Set(VIDEO_EXTENSIONS);

const AD_BRACKET_RE = /^\s*[\[【（(]\s*([^\]】）)]*?)\s*[\]】）)]/;
const AD_CONTENT_RE = /广告|www\.|\.(?:com|net|org|cn|tv|me|cc|vip|top|xyz)(?:\b|$)|电影|影视|天堂|下载|论坛|资源|首发|预告|字幕组|压制|公众号|更多|最新|全网|免费|高清|蓝光|磁力|种子/i;

const RELEASE_GROUP_RE = /(?:^|[-_\s.])(RARBG|YTS(?:\.MX|\.LT|\.AG)?|YIFY|FGT|FTM|GALAXY|GECKOS|SPARKS|AMIABLE|NTb|EVO|CHD|WiKi|FRDS|CMCT|TLF|HDS|MTeam|TTG|HDC|CHDWEB|DREAM|OurTV|OurBits|XEBEC|CMCTV|HDR|PTH|BHD|TEPES|EDITH|COCAIN|NOSiViD|MeGusta|ION10|PSA|BADASS|RMT|Tigole|Joy|Vyndros|ZIMBO|Grym|FLUX|NTG|TURG|SVA|OFT|KOGi|TOMMY|ETHEL|LAMA|LAZY|BONE|POKE|FTP|W4F)$/i;

const TECH_TOKEN_RE = new RegExp([
  '^\\d{3,4}[pi]$', '^\\d{3,4}x\\d{3,4}$',
  '^(?:4k|8k|uhd|fhd|hd|sd|hq|hc|sdr|hdr|hdr10\\+?|dv|dovi|dolbyvision|dolby|vision|imax)$',
  '^(?:bluray|blu-ray|bdrip|brrip|bdremux|remux|web-dl|webdl|webrip|web|hdrip|dvdrip|dvdscr|hdtv|hdcam|cam|ts|tc|hdtc|hdts|dvd|bd25|bd50|bd|iso)$',
  '^(?:x264|x265|h264|h265|hevc|avc|av1|xvid|divx|mpeg2|mpeg4|vc1)$',
  '^(?:10bit|8bit|12bit|hi10p?|main10|proper|repack|extended|unrated|un-cut|remastered|restored|complete|limited|internal|readnfo|dubbed|subbed|multi|dual|nf|amzn|dsnp|hmax|atvp|hulu|openmatte|criterion|directors|cut)$',
  '^(?:chs|cht|chi|chn|eng|en|zh|zho|cn|gb|big5|sub|subs|subtitle|subtitles|forced|default)$',
  '^(?:mp4|mkv|avi|mov|wmv|flv|m2ts|webm|rmvb)$',
  '^(?:truehd|atmos|aac|ac3|eac3|ddp|ddp5|dts|dtshd|ma|flac|mp3|opus|lpcm|pcm|digital)$',
].join('|'), 'i');

// Un-bracketed download-site prefixes, e.g. "阳光电影www.ygdy8.com." / "www.66ys.co." / "电影天堂."
const AD_PREFIX_WITH_WWW_RE = /^[\s._-]*[㐀-鿿0-9]{0,8}(?:www\.[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,6})[.\s\-_]*/i;
const AD_PREFIX_BARE_WWW_RE = /^[\s._-]*www\.[a-z0-9-]+\.[a-z]{2,6}[.\s\-_]*/i;
const AD_PREFIX_CJK_RE = /^[\s._-]*(?:最新电影|电影天堂|阳光电影|迅雷电影天堂|飘花电影|BT天堂|人人影视|高清影视|影视天堂|66影视|88影视|星辰影院|策驰影院|天空影视|极速影视|免费影视)[.\s\-_]+/;

// Chinese quality / language / subtitle tags, longest first so "BD高清中字" wins over "中字".
const CJK_TAGS = [
  '中英双字', '中英字幕', '中文字幕', '中英双语', '国英双语', '双语字幕', '特效字幕', '简繁字幕', '简繁英字幕',
  '简体中字', '繁体中字', '简体中文', '繁体中文', '简体字幕', '繁体字幕',
  'BD高清中字', 'HD高清中字', 'BD中字', 'HD中字', 'DVD中字', 'HDTC中字', 'TC中字', 'TS中字',
  '国语中字', '国语中英', '粤语中字', '英语中字', '日语中字', '韩语中字', '法语中字', '德语中字', '西班牙语中字', '原声中字', '双字中字',
  '国语配音', '粤语配音', '日语配音', '中字', '双语', '双字', '简体', '繁体', '简繁', '国语', '粤语', '英语', '日语', '韩语', '原声', '国配', '中配',
  '蓝光', '高清', '超清', '原盘', '杜比视界', '杜比全景声', '杜比音效', '杜比',
  '未删减版', '未删减', '导演剪辑版', '导演剪辑', '加长版', '修复版', '重制版', '重映版', '收藏版', '典藏版', '完整版', '正式版', '公映版', '抢先版', '枪版', 'TC版', 'BD版', 'HD版', 'HDTC版',
  '特效', '无水印', '内封', '内嵌', '外挂', '字幕', '中英', '国英', '官方译制',
];
const CJK_TAG_SUFFIX_RE = new RegExp(
  `(?:[\\s._\\-\\[\\(【]|^)(?:${CJK_TAGS.join('|')})\\s*[\\]\\)】]?\\s*$`
);

const TECH_PHRASE_RES = [
  // 1920x1080 / 1280x720 etc.
  /\b\d{3,4}[xX×]\d{3,4}\b/g,
  // Audio phrase before dot-splitting: DTS-HD.MA.5.1 / DDP5.1.Atmos / AAC2.0 / DD5.1 / 5.1ch
  /\b(?:DTS[- .]?HD(?:[- .]?MA)?|TrueHD|Atmos|Dolby[ .]?Atmos|Dolby[ .]?Vision|AAC(?:[ .]?(?:2[ .]0|5[ .]1))?|AC3|AC-3|E-?AC3|DDP(?:[ .]?(?:2[ .]0|5[ .]1))?|DD(?:P)?[ .]?(?:2[ .]0|5[ .]1)|DTS(?:[ .]?(?:5[ .]1|X))?|FLAC|MP3|Opus|LPCM|PCM|(?:2[ .]0|5[ .]1|7[ .]1)(?:ch)?)\b/gi,
  /\b(?:HEVC|AVC|AV1|XviD|DivX|MPEG2|MPEG4|VC-?1)\b/gi,
  /\bH[ .]?26[45]\b/gi,
  /\bx26[45]\b/gi,
  /\bHDR10(?:\+)?\b/gi,
  /\b(?:Blu-?Ray|BDRip|BRRip|BDRemux|REMUX|WEB-?DL|WEBRip|HDRip|DVDRip|DVDScr|HDTV|HDCAM|HDTC|HDTS|CAM|TS|TC|HQ|HC)\b/gi,
  /\b(?:2160p|1080[pi]|720p|576p|480p|4K|8K|UHD|FHD|10bit|8bit|12bit|Hi10P?)\b/gi,
  /\b(?:IMMORTAL|DDP|DTSHD)\b/gi,
];
const TECH_BRACKET_RE = /[\[【（(]([^\]】）)]*)[\]】）)]/g;
const TRAILING_GROUP_DASH_RE = /\s*[-–—]\s*([A-Za-z0-9@]{2,18})\s*$/;
const KNOWN_GROUPS = new Set([
  'rarbg', 'yts', 'yify', 'fgt', 'ftm', 'galaxy', 'geckos', 'sparks', 'amiable', 'ntb', 'evo', 'chd', 'wiki',
  'frds', 'cmct', 'tlf', 'hds', 'mteam', 'ttg', 'hdc', 'chdweb', 'dream', 'ourtv', 'ourbits', 'xebec', 'cmctv',
  'hdr', 'pth', 'bhd', 'tepes', 'edith', 'cocain', 'nosivid', 'megusta', 'ion10', 'psa', 'badass', 'rmt',
  'tigole', 'joy', 'vyndros', 'zimbo', 'grym', 'flux', 'ntg', 'turg', 'sva', 'oft', 'kogi', 'tommy', 'ethel',
  'lama', 'lazy', 'bone', 'poke', 'ftp', 'w4f', 'x265', 'x264', 'hevc',
]);

function isVideoFile(name) {
  return VIDEO_EXT_SET.has(path.extname(String(name || '')).toLowerCase());
}

function isSampleOrTrailer(filename) {
  const stem = path.basename(String(filename || ''), path.extname(String(filename || '')));
  // Only treat "sample"/"trailer" as whole words so "Sampler" isn't discarded.
  return /(?:^|[\s._\-\[\(【])(?:sample|trailer|teaser|预告片?|花絮)(?:$|[\s._\-\]\)】])/i.test(stem);
}

function stripLeadingAdTags(input) {
  let s = input;
  for (let i = 0; i < 6; i += 1) {
    const m = s.match(AD_BRACKET_RE);
    if (!m) break;
    if (!AD_CONTENT_RE.test(m[1])) break;
    s = s.slice(m[0].length).trimStart();
  }
  // Un-bracketed site prefixes: "阳光电影www.ygdy8.com." / "66影视www.66ys.co" / "www.xxx.com." / "电影天堂."
  s = s.replace(AD_PREFIX_WITH_WWW_RE, '');
  s = s.replace(AD_PREFIX_BARE_WWW_RE, '');
  s = s.replace(AD_PREFIX_CJK_RE, '');
  return s;
}

// Strip every leading CJK tag from a short bracket text; returns what's left.
function stripAllCjkTags(text) {
  let rest = String(text || '').trim();
  for (const tag of CJK_TAGS) {
    while (rest.startsWith(tag)) rest = rest.slice(tag.length).trimStart();
  }
  return rest;
}

// Classify bracket content: 'ad' | 'tag' (technical/language/release-group) | 'title' | 'other'
function bracketInnerKind(t) {
  if (!t) return 'other';
  if (AD_CONTENT_RE.test(t)) return 'ad';
  if (hasCjk(t)) {
    // Pure language/quality tags like [国语中字] / [蓝光] / [导演剪辑版]
    if (/^[㐀-鿿\s]+$/.test(t) && stripAllCjkTags(t) === '') return 'tag';
    // A bracket holding a Chinese movie title (maybe with a year or sparsely mixed Latin)
    if (/[㐀-鿿]{2,}/.test(t)) return 'title';
    return 'other';
  }
  const pieces = t.split(/[\s._\-+&/,，、]+/).filter(Boolean);
  if (pieces.length && pieces.every((p) => TECH_TOKEN_RE.test(p) || CJK_TAGS.includes(p) || /^[\d.]+$/.test(p) || KNOWN_GROUPS.has(p.toLowerCase()))) return 'tag';
  // Domain / site / release-group noise in Latin brackets
  if (/^(?:www\.|yts\b|yify\b|rarbg\b)/i.test(t) || /\.(?:com|net|org|tv|cc|me|cn|xyz|mx|lt|ag|co)\b/i.test(t)) return 'ad';
  if (pieces.length && pieces.every((p) => /^[A-Z0-9]{2,8}$/.test(p) && !/[AEIOU]{2}/.test(p))) return 'tag';
  // "Before Sunset" / "Love Letter" style English title inside brackets
  if (/[A-Za-z]{2,}/.test(t) && /[\s.]/.test(t.replace(/^[\s.]+|[\s.]+$/g, '')) && !/\b(?:S\d{1,2}E\d{1,2}|\d{3,4}p|x26[45]|H\.?26[45])\b/i.test(t)) return 'title';
  return 'other';
}

function cleanBracketTags(input, collectedTitles) {
  let s = input;
  let prev;
  do {
    prev = s;
    s = s.replace(TECH_BRACKET_RE, (whole, inner) => {
      const t = inner.trim();
      if (!t) return '';
      const kind = bracketInnerKind(t);
      if (kind === 'title') {
        const titleText = t.replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim();
        if (Array.isArray(collectedTitles) && titleText && !collectedTitles.some((x) => x.toLowerCase() === titleText.toLowerCase())) {
          collectedTitles.push(titleText);
        }
        return ` ${titleText} `;
      }
      return ' ';
    });
  } while (s !== prev);
  return s;
}

function stripChineseSuffixTags(input) {
  let s = input.trim();
  for (let i = 0; i < 12; i += 1) {
    const before = s;
    s = s.replace(CJK_TAG_SUFFIX_RE, '').trim();
    s = s.replace(/[\[【（(]\s*[\]】）)]\s*$/, '').trim();
    if (s === before) break;
  }
  return s;
}

function stripTechFromTitle(input) {
  let s = ` ${input} `;
  // Strip trailing "-GROUP" before technical phrases disappear, but only for known groups
  let m = s.match(TRAILING_GROUP_DASH_RE);
  if (m && (KNOWN_GROUPS.has(m[1].toLowerCase()) || /\b(?:1080p|720p|2160p|4K|BluRay|WEB-?DL|REMUX|HDRip|x264|x265|HEVC|H\.?264|H\.?265|HDTV|BDRip)\b/i.test(s))) {
    s = s.slice(0, s.length - m[0].length);
  }
  for (const re of TECH_PHRASE_RES) s = s.replace(re, ' ');
  // Brackets that only contain technical or release-group noise.
  s = cleanBracketTags(s);
  // Token-by-token cleanup on separators (dot, underscore, whitespace, slashes, parentheses)
  const tokens = s.split(/[\s._/\\|+()（）\[\]【】]+/).filter(Boolean);
  const kept = [];
  for (const rawTok of tokens) {
    let tok = rawTok.replace(/^[-–—]+|[-–—]+$/g, '');
    if (!tok) continue;
    if (TECH_TOKEN_RE.test(tok)) continue;
    if (KNOWN_GROUPS.has(tok.toLowerCase())) continue;
    if (/^(?:5|7)[.,]1(?:ch)?$/i.test(tok)) continue;
    if (/^(?:2|0|1)$/.test(tok) && kept.length && /(?:ddp|dd|aac|dts|ac3|eac3|truehd|atmos|ma|5|7)$/i.test(kept[kept.length - 1])) {
      // drop stray channel suffix after an audio token
      continue;
    }
    kept.push(tok);
  }
  s = kept.join(' ');
  return s;
}

function normalizeTitlePunctuation(s) {
  return s
    .replace(/[·•・]/g, ' ')
    .replace(/[：]/g, '：')
    .replace(/\s*([：:，,。！!？?；;、])\s*/g, '$1')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—:：,，;；&]+/, '')
    .replace(/[\s\-–—:：,，;；&]+$/, '')
    .trim();
}

function extractTitleQueries(title) {
  const queries = [];
  const push = (q) => {
    const v = normalizeTitlePunctuation(String(q || '').replace(/^[\s\-–—:：,，;；&]+|[\s\-–—:：,，;；&]+$/g, '').trim());
    if (v && v.replace(/[^\p{L}\p{N}]/gu, '').length >= 1 && !queries.includes(v)) queries.push(v);
  };
  if (!hasCjk(title)) {
    push(title);
    return { queries, chineseTitle: null, englishTitle: title || null };
  }
  const cjkChunks = title.match(/[㐀-鿿][㐀-鿿0-9：:·、，,。！!？?&\- ]*/g) || [];
  let chineseTitle = null;
  for (const c of cjkChunks) {
    const t = c.trim();
    if (t && hasCjk(t)) {
      if (!chineseTitle) chineseTitle = t;
      push(t);
      break;
    }
  }
  const latin = normalizeTitlePunctuation(
    title
      .replace(/[㐀-鿿][㐀-鿿0-9：:·、，,。！!？?&\- ]*/g, ' ')
      .replace(/[：，。！？；、]/g, ' ')
      .replace(/\s+/g, ' ')
  );
  let englishTitle = null;
  if (latin && /[A-Za-z]/.test(latin)) {
    englishTitle = latin;
    push(latin);
  }
  // Keep the combined title as a last-resort query (e.g. "流浪地球 The Wandering Earth")
  if (queries.length > 1) push(title);
  return { queries, chineseTitle, englishTitle };
}

function extractYearMatches(s) {
  const currentYear = new Date().getFullYear() + 2;
  const out = [];
  const re = /(?:^|[^0-9])((?:19|20)\d{2})(?=$|[^0-9])/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const y = Number(m[1]);
    if (y >= 1910 && y <= currentYear) {
      out.push({ year: m[1], index: m.index + m[0].indexOf(m[1]) });
    }
  }
  return out;
}

const CN_NUM_MAP = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

function parseChineseSmallInt(str) {
  const s = String(str || '').trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  if (s === '十') return 10;
  if (s.length === 1 && CN_NUM_MAP[s] !== undefined) return CN_NUM_MAP[s];
  if (s.startsWith('十') && s.length === 2 && CN_NUM_MAP[s[1]] !== undefined) return 10 + CN_NUM_MAP[s[1]];
  if (s.endsWith('十') && s.length === 2 && CN_NUM_MAP[s[0]] !== undefined) return CN_NUM_MAP[s[0]] * 10;
  if (s.length === 3 && s[1] === '十' && CN_NUM_MAP[s[0]] !== undefined && CN_NUM_MAP[s[2]] !== undefined) {
    return CN_NUM_MAP[s[0]] * 10 + CN_NUM_MAP[s[2]];
  }
  return null;
}

function parseSeasonFromDirName(dirName) {
  const name = String(dirName || '').trim();
  if (!name) return null;
  const mEn = /(?:^|[\s._\-\[\(【])(?:season|s)\s*0?(\d{1,2})(?:$|[\s._\-\]\)】])/i.exec(name);
  if (mEn) {
    const n = Number(mEn[1]);
    if (n >= 0 && n <= 99) return n;
  }
  const mCn = /第\s*(\d{1,2}|[一二三四五六七八九十两]{1,3})\s*季/.exec(name);
  if (mCn) {
    const n = parseChineseSmallInt(mCn[1]);
    if (n !== null && n >= 0 && n <= 99) return n;
  }
  return null;
}

function isPureSeasonDirName(dirName) {
  const name = String(dirName || '').trim();
  if (!name) return false;
  return /^(?:season\s*\d{1,2}|s\d{1,2}|第\s*(?:\d{1,2}|[一二三四五六七八九十两]{1,3})\s*季)$/i.test(name);
}

function stripSeasonTokensFromTitle(str) {
  return String(str || '')
    .replace(/(?:^|[\s._\-])(?:season\s*\d{1,2}|s0?\d{1,2})(?=$|[\s._\-])/gi, ' ')
    .replace(/(?:^|[\s._\-])第\s*(?:\d{1,2}|[一二三四五六七八九十两]{1,3})\s*季(?=$|[\s._\-])/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatEpisodeTag(season, episode, episodeEnd = null) {
  const s = `S${String(Math.max(0, Number(season) || 1)).padStart(2, '0')}`;
  const e1 = `E${String(Math.max(0, Number(episode) || 0)).padStart(2, '0')}`;
  if (episodeEnd && Number(episodeEnd) > Number(episode)) {
    return `${s}${e1}-E${String(Number(episodeEnd)).padStart(2, '0')}`;
  }
  return `${s}${e1}`;
}

function buildSeriesKey(seriesTitle, chineseTitle, englishTitle) {
  const base = String(chineseTitle || seriesTitle || englishTitle || '')
    .toLowerCase()
    .replace(/[\s._\-:：·,，。!！?？'"‘’“”()（）\[\]【】]/g, '');
  if (base) return base;
  return String(seriesTitle || '').toLowerCase().trim() || null;
}

/**
 * Detect TV series season/episode markers from a normalized filename stem (and optional parent folder path).
 * Strictly avoids false positives on movies with numbers (2001, 1917, Blade Runner 2049, District 9, Iron Man 3, Ocean's 11).
 */
function detectSeriesInfo(stem, dirPath = '') {
  const s = String(stem || '');
  const dirParts = String(dirPath || '')
    .split(/[\\/]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const parentName = dirParts.length ? dirParts[dirParts.length - 1] : '';
  const grandParentName = dirParts.length >= 2 ? dirParts[dirParts.length - 2] : '';
  const folderSeason = parseSeasonFromDirName(parentName) ?? parseSeasonFromDirName(grandParentName);

  // 1. S01E02 / S1E2 / S01.E02 / S01_E02 / S01-E02 / S01E01-E02 / S01E01-02 / S01E01E02
  const reSE = /(?:^|[\s._\-\[\(【])S(\d{1,2})[\s._\-]*E(\d{1,4})(?:(?:[\s._\-]*E|-)(\d{1,4}))?(?=$|[\s._\-\]\)】]|[^0-9A-Za-z])/i;
  let m = reSE.exec(s);
  if (m) {
    const season = Number(m[1]);
    const episode = Number(m[2]);
    const episodeEnd = m[3] && Number(m[3]) > episode && Number(m[3]) - episode <= 10 ? Number(m[3]) : null;
    if (season >= 0 && season <= 99 && episode >= 0 && episode <= 2000) {
      const markerIdx = m.index + (m[0].length - m[0].replace(/^[\s._\-\[\(【]+/, '').length);
      return { isSeries: true, season, episode, episodeEnd, markerIndex: markerIdx, parentName, grandParentName };
    }
  }

  // 2. 1x02 / 01x02 (require 2-3 digit episode and season 1..50 so resolutions like 1920x1080 or 4x4 never match)
  const reX = /(?:^|[\s._\-\[\(【])(\d{1,2})[xX](\d{2,3})(?:-(\d{2,3}))?(?=$|[\s._\-\]\)】])/;
  m = reX.exec(s);
  if (m) {
    const season = Number(m[1]);
    const episode = Number(m[2]);
    const episodeEnd = m[3] && Number(m[3]) > episode && Number(m[3]) - episode <= 10 ? Number(m[3]) : null;
    if (season >= 1 && season <= 50 && episode >= 1 && episode <= 999) {
      const markerIdx = m.index + (m[0].length - m[0].replace(/^[\s._\-\[\(【]+/, '').length);
      return { isSeries: true, season, episode, episodeEnd, markerIndex: markerIdx, parentName, grandParentName };
    }
  }

  // 3. Chinese explicit episode: 第01集 / 第1话 / 第02回 / 第12期 / 第01-02集
  const reCnEp = /(?:第\s*(\d{1,2}|[一二三四五六七八九十两]{1,3})\s*季[\s._\-]*)?第\s*(\d{1,4})(?:\s*[-~至]\s*(\d{1,4}))?\s*[集话話回期]/;
  m = reCnEp.exec(s);
  if (m) {
    const explicitSeason = m[1] ? parseChineseSmallInt(m[1]) : null;
    const episode = Number(m[2]);
    const episodeEnd = m[3] && Number(m[3]) > episode && Number(m[3]) - episode <= 10 ? Number(m[3]) : null;
    if (episode >= 1 && episode <= 2000) {
      const sInPrefix = parseSeasonFromDirName(s.slice(0, m.index));
      const season = explicitSeason ?? sInPrefix ?? folderSeason ?? 1;
      return { isSeries: true, season, episode, episodeEnd, markerIndex: m.index, parentName, grandParentName };
    }
  }

  // 4. EP02 / Ep.02 / Ep 02 / Episode 02 / EP01-02
  const reEp = /(?:^|[\s._\-\[\(【])(?:episode|ep)[\s._\-]*(\d{1,4})(?:\s*[-~]\s*(?:ep[\s._\-]*)?(\d{1,4}))?(?=$|[\s._\-\]\)】]|[^0-9A-Za-z])/i;
  m = reEp.exec(s);
  if (m) {
    const episode = Number(m[1]);
    const episodeEnd = m[2] && Number(m[2]) > episode && Number(m[2]) - episode <= 10 ? Number(m[2]) : null;
    if (episode >= 1 && episode <= 2000) {
      const markerIdx = m.index + (m[0].length - m[0].replace(/^[\s._\-\[\(【]+/, '').length);
      const sInPrefix = parseSeasonFromDirName(s.slice(0, markerIdx));
      const season = sInPrefix ?? folderSeason ?? 1;
      return { isSeries: true, season, episode, episodeEnd, markerIndex: markerIdx, parentName, grandParentName };
    }
  }

  // 5. E02 / E01-E02 ONLY when accompanied by a season folder or season token in prefix (strict to avoid false positives)
  const reBareE = /(?:^|[\s._\-\[\(【])E(\d{2,4})(?:-E?(\d{2,4}))?(?=$|[\s._\-\]\)】])/i;
  m = reBareE.exec(s);
  if (m) {
    const markerIdx = m.index + (m[0].length - m[0].replace(/^[\s._\-\[\(【]+/, '').length);
    const sInPrefix = parseSeasonFromDirName(s.slice(0, markerIdx));
    if (sInPrefix !== null || folderSeason !== null) {
      const episode = Number(m[1]);
      const episodeEnd = m[2] && Number(m[2]) > episode && Number(m[2]) - episode <= 10 ? Number(m[2]) : null;
      if (episode >= 1 && episode <= 2000) {
        return { isSeries: true, season: sInPrefix ?? folderSeason ?? 1, episode, episodeEnd, markerIndex: markerIdx, parentName, grandParentName };
      }
    }
  }

  return { isSeries: false, season: null, episode: null, episodeEnd: null, markerIndex: -1, parentName, grandParentName };
}

/**
 * Parse a video filename (or full path) into a cleaned title + year + search queries + optional TV series metadata.
 * Keeps the original filename stem for subtitle lookup.
 */
function parseFilename(filename, opts = {}) {
  const rawInput = String(filename || '');
  const base = path.basename(rawInput);
  const dirFromInput = /[\\/]/.test(rawInput) ? path.dirname(rawInput) : '';
  const dirPath = opts.parentDir || opts.dirPath || dirFromInput || '';
  const ext = path.extname(base);
  const rawStem = ext ? base.slice(0, -ext.length) : base;
  let s = stripLeadingAdTags(rawStem.replace(/　/g, ' ').replace(/_/g, ' '));
  s = s.replace(/\s+/g, ' ').trim();

  const seriesInfo = detectSeriesInfo(s, dirPath);
  const workStr = seriesInfo.isSeries && seriesInfo.markerIndex >= 0
    ? s.slice(0, seriesInfo.markerIndex).trim()
    : s;

  // Find a release year: choose the last plausible year that leaves a non-empty title in front of it.
  let year = null;
  let titlePart = workStr;
  const yearMatches = extractYearMatches(workStr);
  for (let i = yearMatches.length - 1; i >= 0; i -= 1) {
    const candidate = yearMatches[i];
    const prefix = workStr.slice(0, candidate.index);
    const prefixClean = stripTechFromTitle(cleanBracketTags(prefix));
    if (/[\p{L}\p{N}]/u.test(prefixClean)) {
      year = candidate.year;
      titlePart = prefix;
      break;
    }
  }
  // For series, year may appear after S01E02 (e.g. "Show S01E01 2023 1080p")
  if (!year && seriesInfo.isSeries) {
    const afterYears = extractYearMatches(s.slice(Math.max(0, seriesInfo.markerIndex)));
    if (afterYears.length) year = afterYears[0].year;
  }

  let title = stripTechFromTitle(cleanBracketTags(titlePart));
  if (seriesInfo.isSeries) title = stripSeasonTokensFromTitle(title);
  title = stripChineseSuffixTags(title);
  title = stripTechFromTitle(title);
  title = normalizeTitlePunctuation(title);

  // If this is a series whose filename only had "S01E01.mkv" / "第01集.mkv", derive seriesTitle from parent/grandparent folder.
  if (seriesInfo.isSeries && (!title || !/[\p{L}\p{N}]/u.test(title))) {
    const folderCandidate = isPureSeasonDirName(seriesInfo.parentName)
      ? seriesInfo.grandParentName
      : seriesInfo.parentName;
    if (folderCandidate) {
      let ft = stripLeadingAdTags(folderCandidate.replace(/　/g, ' ').replace(/_/g, ' '));
      const fy = extractYearMatches(ft);
      if (fy.length) {
        if (!year) year = fy[fy.length - 1].year;
        const pfx = ft.slice(0, fy[fy.length - 1].index);
        if (/[\p{L}\p{N}]/u.test(stripTechFromTitle(cleanBracketTags(pfx)))) ft = pfx;
      }
      ft = stripSeasonTokensFromTitle(stripTechFromTitle(cleanBracketTags(ft)));
      ft = normalizeTitlePunctuation(stripTechFromTitle(stripChineseSuffixTags(ft)));
      if (ft && /[\p{L}\p{N}]/u.test(ft)) title = ft;
    }
  }

  // Fallback when over-aggressive tag stripping empties the title.
  if (!title || !/[\p{L}\p{N}]/u.test(title)) {
    title = normalizeTitlePunctuation(stripTechFromTitle(s)) || normalizeTitlePunctuation(s) || rawStem;
  }
  const { queries, chineseTitle, englishTitle } = extractTitleQueries(title);
  if (!queries.length) queries.push(title);

  const isSeries = Boolean(seriesInfo.isSeries);
  const season = isSeries ? (seriesInfo.season ?? 1) : null;
  const episode = isSeries ? seriesInfo.episode : null;
  const episodeEnd = isSeries ? seriesInfo.episodeEnd : null;
  const episodeTag = isSeries ? formatEpisodeTag(season, episode, episodeEnd) : null;
  const seriesTitle = isSeries ? title : null;
  const seriesKey = isSeries ? buildSeriesKey(seriesTitle, chineseTitle, englishTitle) : null;

  return {
    rawFilename: base,
    rawStem,
    ext: ext.toLowerCase(),
    year,
    cleanTitle: title,
    title,
    queries,
    primaryQuery: queries[0],
    chineseTitle,
    englishTitle,
    isChinese: hasCjk(title),
    isSeries,
    seriesTitle,
    season,
    episode,
    episodeEnd,
    episodeTag,
    seriesKey,
  };
}

// Camera / phone / screen-recorder serial filenames that are never movies.
const CAMERA_FILE_RE = /^(?:A\d{3}_\d{8}_C\d+|DSC[N_]?\d+|DSCF\d+|IMG[_-]?\d+|VID[_-]?\d+|PXL[_-]?\d+|MVIMG[_-]?\d+|MVI[_-]?\d+|MOV[_-]?\d+|GOPR\d+|GX\d{2}\d+|lv_0_\d+|DJI[_-]?\d+|C\d{4}|Screen[ _-]?Recording.*|Screen[ _-]?Shot.*|录屏.*|屏幕录制.*|微信(?:图片|视频).*|mmexport\d+|VID_\d{8}_\d{6})/i;

function isNonMovieMediaName(filename) {
  const base = path.basename(String(filename || ''));
  let stem = base;
  const ext = path.extname(stem);
  if (ext) stem = stem.slice(0, -ext.length);
  // Double extensions such as "DSCN2383(1).MOV.mp4" — drop the inner video extension too.
  const innerExt = path.extname(stem);
  if (innerExt && VIDEO_EXT_SET.has(innerExt.toLowerCase())) stem = stem.slice(0, -innerExt.length);
  stem = stem.trim();
  if (CAMERA_FILE_RE.test(stem)) return true;
  // Date-stamped phone/recorder names: 20210831_225502, 20210831225502, VID_20210831_225502
  if (/^(?:VID[_-]?|VIDEO[_-]?|MOVIE[_-]?)?(?:19|20)\d{6}[_-]?\d{6}(?:[_-].*)?$/.test(stem)) return true;
  // Bare numeric serial names: 00001.MP4 / 10000001
  if (/^(?:\d{5,8}|[A-Z]\d{4,6})(?:\(\d+\))?$/.test(stem)) return true;
  return false;
}

module.exports = {
  VIDEO_EXTENSIONS,
  VIDEO_EXT_SET,
  isVideoFile,
  isSampleOrTrailer,
  isNonMovieMediaName,
  parseFilename,
  extractTitleQueries,
  titleCleanupInternals: { stripTechFromTitle, stripChineseSuffixTags, stripLeadingAdTags, cleanBracketTags, bracketInnerKind },
};

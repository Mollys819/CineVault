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

/**
 * Parse a video filename into a cleaned title + year + search queries.
 * Keeps the original filename stem for subtitle lookup.
 */
function parseFilename(filename) {
  const base = path.basename(String(filename || ''));
  const ext = path.extname(base);
  const rawStem = ext ? base.slice(0, -ext.length) : base;
  let s = stripLeadingAdTags(rawStem.replace(/　/g, ' ').replace(/_/g, ' '));
  s = s.replace(/\s+/g, ' ').trim();

  // Find a release year: choose the last plausible year that leaves a non-empty title in front of it.
  let year = null;
  let titlePart = s;
  const yearMatches = extractYearMatches(s);
  for (let i = yearMatches.length - 1; i >= 0; i -= 1) {
    const candidate = yearMatches[i];
    const prefix = s.slice(0, candidate.index);
    const prefixClean = stripTechFromTitle(cleanBracketTags(prefix));
    if (/[\p{L}\p{N}]/u.test(prefixClean)) {
      year = candidate.year;
      titlePart = prefix;
      break;
    }
  }

  let title = stripTechFromTitle(cleanBracketTags(titlePart));
  title = stripChineseSuffixTags(title);
  title = stripTechFromTitle(title);
  title = normalizeTitlePunctuation(title);
  // Fallback when over-aggressive tag stripping empties the title.
  if (!title || !/[\p{L}\p{N}]/u.test(title)) {
    title = normalizeTitlePunctuation(stripTechFromTitle(s)) || normalizeTitlePunctuation(s) || rawStem;
  }
  const { queries, chineseTitle, englishTitle } = extractTitleQueries(title);
  if (!queries.length) queries.push(title);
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

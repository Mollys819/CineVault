'use strict';

/**
 * Subtitle language identification & normalization:
 *  - ISO 639-1 / 639-2 / 639-2B + track title -> canonical code (zh-CN, zh-TW, zh, en, ja, ko, ...)
 *  - External subtitle filename tag parsing (.zh, .chs, .cht, .ja, .en, .default, .forced, ...)
 *  - Subtitle text character distribution detection (Kana -> ja, Hangul -> ko, Simp vs Trad CJK -> zh-CN/zh-TW, Latin -> en)
 *  - Target language matching (strict: wrong-language subs like ja/en/zh-TW/und never satisfy zh-CN)
 */

const fs = require('node:fs');
const path = require('node:path');
const { detectAndDecode, stripMarkup } = require('./subtitle-codec');

const LANG_LABELS = {
  'zh-CN': '简体中文',
  'zh-TW': '繁体中文',
  zh: '中文（未标明简繁）',
  en: '英语',
  ja: '日语',
  ko: '韩语',
  fr: '法语',
  de: '德语',
  es: '西班牙语',
  ru: '俄语',
  it: '意大利语',
  pt: '葡萄牙语',
  ar: '阿拉伯语',
  th: '泰语',
  vi: '越南语',
  und: '未知语言',
  any: '不限语言',
};

const LANG_LABELS_SHORT = {
  'zh-CN': '简中',
  'zh-TW': '繁中',
  zh: '中文',
  en: '英语',
  ja: '日语',
  ko: '韩语',
  fr: '法语',
  de: '德语',
  es: '西语',
  ru: '俄语',
  it: '意语',
  pt: '葡语',
  ar: '阿语',
  th: '泰语',
  vi: '越语',
  und: '未知',
  any: '不限',
};

const ISO639_TO_CANONICAL = {
  zh: 'zh', zho: 'zh', chi: 'zh', cmn: 'zh', yue: 'zh-TW',
  'zh-cn': 'zh-CN', 'zh-hans': 'zh-CN', 'zh-sg': 'zh-CN', chs: 'zh-CN', sc: 'zh-CN', gb: 'zh-CN',
  'zh-tw': 'zh-TW', 'zh-hant': 'zh-TW', 'zh-hk': 'zh-TW', 'zh-mo': 'zh-TW', cht: 'zh-TW', tc: 'zh-TW', big5: 'zh-TW',
  en: 'en', eng: 'en', 'en-us': 'en', 'en-gb': 'en',
  ja: 'ja', jpn: 'ja', jap: 'ja', jp: 'ja',
  ko: 'ko', kor: 'ko', kr: 'ko',
  fr: 'fr', fre: 'fr', fra: 'fr',
  de: 'de', ger: 'de', deu: 'de',
  es: 'es', spa: 'es',
  ru: 'ru', rus: 'ru',
  it: 'it', ita: 'it',
  pt: 'pt', por: 'pt', 'pt-br': 'pt', 'pt-pt': 'pt',
  ar: 'ar', ara: 'ar',
  th: 'th', tha: 'th',
  vi: 'vi', vie: 'vi',
  und: 'und', '': 'und',
};

const CANONICAL_TO_ISO639_2 = {
  'zh-CN': 'chi',
  'zh-TW': 'chi',
  zh: 'chi',
  en: 'eng',
  ja: 'jpn',
  ko: 'kor',
  fr: 'fre',
  de: 'ger',
  es: 'spa',
  ru: 'rus',
  it: 'ita',
  pt: 'por',
  ar: 'ara',
  th: 'tha',
  vi: 'vie',
  und: 'und',
};

const SIMP_TITLE_RE = /(?:简体|简中|简英|简日|双语|中英|国语|大陆|simplified|zh[\-_]?cn|zh[\-_]?hans|\bchs\b|\bsc\b|\bgb\b|\bhans\b)/i;
const TRAD_TITLE_RE = /(?:繁體|繁体|繁中|繁英|繁日|正體|正体|港版|台版|台灣|台湾|香港|粵語|粤语|traditional|zh[\-_]?tw|zh[\-_]?hk|zh[\-_]?hant|\bcht\b|\btc\b|\bbig5\b|\bhant\b)/i;
const ZH_TITLE_RE = /(?:中文|中字|汉语|漢語|华语|華語|chinese|mandarin|\bchi\b|\bzho\b|\bzh\b)/i;
const JA_TITLE_RE = /(?:日语|日語|日文|日本語|japanese|\bjpn\b|\bja\b|\bjap\b)/i;
const KO_TITLE_RE = /(?:韩语|韓語|韩文|韓文|한국어|korean|\bkor\b|\bko\b)/i;
const EN_TITLE_RE = /(?:英语|英語|英文|english|\beng\b|\ben\b)/i;
const FR_TITLE_RE = /(?:法语|法語|法文|français|francais|french|\bfre\b|\bfra\b)/i;
const DE_TITLE_RE = /(?:德语|德語|德文|deutsch|german|\bger\b|\bdeu\b)/i;
const ES_TITLE_RE = /(?:西班牙语|西班牙語|西语|español|espanol|spanish|\bspa\b)/i;
const RU_TITLE_RE = /(?:俄语|俄語|俄文|русский|russian|\brus\b)/i;

// High-frequency exclusive Simplified vs Traditional characters for text script detection.
const SIMP_EXCLUSIVE = new Set(Array.from(
  '这为国发说时来对经会动过着还学进实关点种机现产没头开见长当问门体应样让从无义们个么里吗听话语请谢读写认识变换转传运选连退远边达适遗与车马鸟鱼风云电书画买卖间图书馆业影视复仇杂制恢复备准标师证征象远借范模荡回叠覆盖答御采纪伙面厅际际欢欢迎观觉际际处备导层属岁币广庄庆库应庞废张弹强归录彻总恶恳战户执扩扫扬扰扶技护报拟拥择挂挡挣挤挥损换据捷掌排接控推掩措提插搜摄摆摇摊摘摩撑撒撕撞扑击划刘则创删判别利刮制刷券刺刻剂剑剧劝办务劳势勋匀区医华协单卖卫却厂历压厌厕厢厦厨参双叙变叠号叹叽吓吗吨听启吴吸吹呐呜员呗呛呜咏呵哑哗响哟唤售唯唱商啊啡啤啥啦啪喂善喇喊喔喘喜喝喧喻丧乔单严'
));
const TRAD_EXCLUSIVE = new Set(Array.from(
  '這為國發說時來對經會動過著還學進實關點種機現產沒頭開見長當問門體應樣讓從無義們個麼裡嗎聽話語請謝讀寫認識變換轉傳運選連退遠邊達適遺與車馬鳥魚風雲電書畫買賣間圖書館業影視復仇雜製恢復備準標師證徵象遠藉範模盪迴疊覆蓋答禦採紀夥麵廳際歡歡迎觀覺處導層屬歲幣廣莊慶庫龐廢張彈強歸錄徹總惡懇戰戶執擴掃揚擾扶技護報擬擁擇掛擋掙擠揮損換據捷掌排接控推掩措提插搜攝擺搖攤摘摩撐撒撕撞撲擊劃劉則創刪判別利颳製刷券刺刻劑劍劇勸辦務勞勢勳勻區醫華協單賣衛卻廠歷壓厭廁廂廈廚參雙敘變號嘆嘰嚇噸啟吳吸吹吶嗚員唄嗆詠呵啞嘩響喲喚售唯唱商啡啤啥啦啪喂善喇喊喔喘喜喝喧喻喪喬嚴'
));

function langLabel(code) {
  return LANG_LABELS[code] || code || '未知语言';
}

function langShortLabel(code) {
  return LANG_LABELS_SHORT[code] || code || '未知';
}

function iso639_2FromLang(code) {
  return CANONICAL_TO_ISO639_2[code] || 'und';
}

function normalizeTargetLang(lang) {
  const s = String(lang || '').trim();
  if (!s) return 'zh-CN';
  const low = s.toLowerCase();
  if (low === 'any' || low === 'all') return 'any';
  if (low === 'zh-cn' || low === 'zh-hans' || low === 'chs' || low === 'zh') return 'zh-CN';
  if (low === 'zh-tw' || low === 'zh-hant' || low === 'zh-hk' || low === 'cht') return 'zh-TW';
  if (low === 'en' || low === 'en-us' || low === 'en-gb' || low === 'eng') return 'en';
  if (low === 'ja' || low === 'jpn' || low === 'jp') return 'ja';
  if (low === 'ko' || low === 'kor' || low === 'kr') return 'ko';
  return 'zh-CN';
}

/**
 * Normalize a stream's raw language tag + optional title into a canonical language code.
 */
function normalizeSubtitleLang(rawLang, title = '') {
  const raw = String(rawLang || '').trim().toLowerCase().replace(/_/g, '-');
  const t = String(title || '').trim();
  let code = ISO639_TO_CANONICAL[raw] || '';

  if (code === 'zh' || code === 'zh-CN' || code === 'zh-TW') {
    const hasSimp = SIMP_TITLE_RE.test(t) || SIMP_TITLE_RE.test(raw);
    const hasTrad = TRAD_TITLE_RE.test(t) || TRAD_TITLE_RE.test(raw);
    if (hasSimp && !hasTrad) return 'zh-CN';
    if (hasTrad && !hasSimp) return 'zh-TW';
    if (code === 'zh-CN' || code === 'zh-TW') return code;
    return 'zh';
  }

  if (!code || code === 'und') {
    if (SIMP_TITLE_RE.test(t)) return 'zh-CN';
    if (TRAD_TITLE_RE.test(t)) return 'zh-TW';
    if (ZH_TITLE_RE.test(t)) return 'zh';
    if (JA_TITLE_RE.test(t)) return 'ja';
    if (KO_TITLE_RE.test(t)) return 'ko';
    if (EN_TITLE_RE.test(t)) return 'en';
    if (FR_TITLE_RE.test(t)) return 'fr';
    if (DE_TITLE_RE.test(t)) return 'de';
    if (ES_TITLE_RE.test(t)) return 'es';
    if (RU_TITLE_RE.test(t)) return 'ru';
    return 'und';
  }
  return code;
}

/**
 * Parse multi-segment filename tags like "zh.default", "chs.eng", "ja.forced", "zh-TW".
 * Returns { langCode, isDefault, isForced, isSdh, isBilingual, rawTag }.
 */
function detectLangFromFilenameTag(tagStr) {
  const raw = String(tagStr || '').trim();
  if (!raw) return { langCode: 'und', isDefault: false, isForced: false, isSdh: false, isBilingual: false, rawTag: '' };
  const tokens = raw.split(/[._\-\s]+/).map((s) => s.toLowerCase()).filter(Boolean);
  const fullLow = raw.toLowerCase();
  const isDefault = tokens.includes('default');
  const isForced = tokens.includes('forced');
  const isSdh = tokens.includes('sdh') || tokens.includes('hi') || tokens.includes('cc');
  const isBilingual = /双语|雙語|中英|简英|繁英|bilingual/i.test(raw)
    || (tokens.some((t) => ['zh', 'chs', 'sc', 'cht', 'tc', 'chi', 'zho', 'cn'].includes(t)) && tokens.some((t) => ['en', 'eng'].includes(t)));

  // Check compound zh-CN / zh-TW first
  if (/(?:^|[._\s-])zh[\-_]?(?:cn|hans|sg)(?:$|[._\s-])/i.test(fullLow) || SIMP_TITLE_RE.test(raw)) {
    return { langCode: 'zh-CN', isDefault, isForced, isSdh, isBilingual, rawTag: raw };
  }
  if (/(?:^|[._\s-])zh[\-_]?(?:tw|hk|mo|hant)(?:$|[._\s-])/i.test(fullLow) || TRAD_TITLE_RE.test(raw)) {
    return { langCode: 'zh-TW', isDefault, isForced, isSdh, isBilingual, rawTag: raw };
  }

  for (const tok of tokens) {
    if (['default', 'forced', 'sdh', 'hi', 'cc', 'mask', 'masked', 'ai', 'sub', 'subs'].includes(tok)) continue;
    if (tok === 'chs' || tok === 'sc' || tok === 'gb' || tok === 'hans' || tok === 'cn') {
      return { langCode: 'zh-CN', isDefault, isForced, isSdh, isBilingual, rawTag: raw };
    }
    if (tok === 'cht' || tok === 'tc' || tok === 'big5' || tok === 'hant' || tok === 'tw' || tok === 'hk') {
      return { langCode: 'zh-TW', isDefault, isForced, isSdh, isBilingual, rawTag: raw };
    }
    if (tok === 'zh' || tok === 'chi' || tok === 'zho' || tok === 'cmn') {
      return { langCode: 'zh', isDefault, isForced, isSdh, isBilingual, rawTag: raw };
    }
    if (ISO639_TO_CANONICAL[tok] && ISO639_TO_CANONICAL[tok] !== 'und') {
      return { langCode: ISO639_TO_CANONICAL[tok], isDefault, isForced, isSdh, isBilingual, rawTag: raw };
    }
  }
  const fallback = normalizeSubtitleLang('', raw);
  return { langCode: fallback, isDefault, isForced, isSdh, isBilingual, rawTag: raw };
}

/**
 * Sample dialogue text from a decoded SRT/ASS/VTT subtitle string and detect language
 * from character distribution (Kana -> ja, Hangul -> ko, Simp/Trad CJK -> zh-CN/zh-TW, Latin -> en).
 */
function detectLangFromText(rawText) {
  const text = String(rawText || '');
  if (!text.trim()) return { langCode: 'und', confidence: 0, bilingual: false, stats: {} };

  // Extract pure dialogue lines (drop ASS headers/styles, SRT cue numbers & timestamps)
  const lines = text.slice(0, 120000).split(/\r?\n/);
  const isAss = /\[Events\]/i.test(text.slice(0, 8000)) || /^Dialogue:/im.test(text.slice(0, 16000));
  const dialogueParts = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (isAss) {
      if (!/^Dialogue\s*:/i.test(trimmed)) continue;
      // ASS Dialogue has 9 commas before Text
      let commas = 0;
      let idx = -1;
      for (let i = 0; i < trimmed.length; i += 1) {
        if (trimmed[i] === ',') {
          commas += 1;
          if (commas === 9) { idx = i + 1; break; }
        }
      }
      if (idx > 0) dialogueParts.push(stripMarkup(trimmed.slice(idx)));
    } else {
      if (/^\d+$/.test(trimmed)) continue;
      if (/-->/.test(trimmed)) continue;
      if (/^WEBVTT/i.test(trimmed) || /^NOTE\b/i.test(trimmed)) continue;
      dialogueParts.push(stripMarkup(trimmed));
    }
    if (dialogueParts.length >= 160) break;
  }

  const sample = dialogueParts.join('\n').slice(0, 24000);
  if (!sample.trim()) return { langCode: 'und', confidence: 0, bilingual: false, stats: {} };

  let kana = 0;
  let hangul = 0;
  let han = 0;
  let simpHits = 0;
  let tradHits = 0;
  let latin = 0;
  let cyrillic = 0;
  let arabic = 0;
  let thai = 0;

  for (const ch of sample) {
    const cp = ch.codePointAt(0);
    if ((cp >= 0x3040 && cp <= 0x309f) || (cp >= 0x30a0 && cp <= 0x30ff) || (cp >= 0xff65 && cp <= 0xff9f)) {
      kana += 1;
    } else if ((cp >= 0xac00 && cp <= 0xd7af) || (cp >= 0x1100 && cp <= 0x11ff)) {
      hangul += 1;
    } else if ((cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3400 && cp <= 0x4dbf)) {
      han += 1;
      if (SIMP_EXCLUSIVE.has(ch)) simpHits += 1;
      if (TRAD_EXCLUSIVE.has(ch)) tradHits += 1;
    } else if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) {
      latin += 1;
    } else if (cp >= 0x0400 && cp <= 0x04ff) {
      cyrillic += 1;
    } else if (cp >= 0x0600 && cp <= 0x06ff) {
      arabic += 1;
    } else if (cp >= 0x0e00 && cp <= 0x0e7f) {
      thai += 1;
    }
  }

  const totalLetters = kana + hangul + han + latin + cyrillic + arabic + thai;
  const stats = { kana, hangul, han, simpHits, tradHits, latin, cyrillic, arabic, thai, totalLetters };
  if (totalLetters < 6) return { langCode: 'und', confidence: 0, bilingual: false, stats };

  const cjkTotal = kana + hangul + han;
  const bilingual = han >= 20 && latin >= 40 && (han / (han + latin * 0.25)) >= 0.25;

  // Japanese: Kana is a definitive signal even alongside Kanji
  if (kana >= 8 || (cjkTotal > 0 && kana >= 4 && kana / cjkTotal >= 0.08)) {
    // Watch out for Chinese-Japanese bilingual subs: if Han dominates heavily (> 82%) and simp/trad cues exist, still check ratio
    const kanaRatioToCjk = cjkTotal > 0 ? kana / cjkTotal : 0;
    if (kanaRatioToCjk >= 0.14 || (kana >= 12 && han < kana * 6)) {
      return { langCode: 'ja', confidence: Math.min(1, 0.7 + kanaRatioToCjk), bilingual: han >= 20 && latin >= 40, stats };
    }
  }

  // Korean
  if (hangul >= 8 && hangul / Math.max(1, totalLetters) >= 0.12) {
    return { langCode: 'ko', confidence: Math.min(1, 0.7 + hangul / totalLetters), bilingual: false, stats };
  }

  // Chinese (Simplified vs Traditional)
  // Note: Latin words have ~5x as many characters as Chinese equivalents, so even 12% Han chars means bilingual Chinese.
  if (han >= 8 && (han / Math.max(1, han + latin * 0.22 + cyrillic + arabic + thai)) >= 0.28) {
    if (simpHits > tradHits * 1.4 && simpHits >= 2) {
      return { langCode: 'zh-CN', confidence: 0.92, bilingual, stats };
    }
    if (tradHits > simpHits * 1.4 && tradHits >= 2) {
      return { langCode: 'zh-TW', confidence: 0.92, bilingual, stats };
    }
    if (simpHits > tradHits) return { langCode: 'zh-CN', confidence: 0.75, bilingual, stats };
    if (tradHits > simpHits) return { langCode: 'zh-TW', confidence: 0.75, bilingual, stats };
    return { langCode: 'zh', confidence: 0.65, bilingual, stats };
  }

  if (cyrillic >= 15 && cyrillic / totalLetters >= 0.4) return { langCode: 'ru', confidence: 0.85, bilingual: false, stats };
  if (arabic >= 15 && arabic / totalLetters >= 0.4) return { langCode: 'ar', confidence: 0.85, bilingual: false, stats };
  if (thai >= 15 && thai / totalLetters >= 0.4) return { langCode: 'th', confidence: 0.85, bilingual: false, stats };
  if (latin >= 12 && latin / totalLetters >= 0.5) return { langCode: 'en', confidence: 0.8, bilingual: false, stats };

  return { langCode: 'und', confidence: 0.2, bilingual: false, stats };
}

/**
 * Inspect an external subtitle file combining filename tag + decoded text sample.
 * Text sampling takes precedence over ambiguous filename tags (e.g., `.zh.srt` containing Traditional or Japanese text!).
 */
function detectSubtitleFileLang(filePath, tagStr = '') {
  let effectiveTag = String(tagStr || '');
  if (!effectiveTag && filePath) {
    const base = path.basename(String(filePath), path.extname(String(filePath)));
    const segs = base.split('.').slice(-3);
    effectiveTag = segs.join('.');
  }
  const tagInfo = detectLangFromFilenameTag(effectiveTag);
  let textInfo = { langCode: 'und', confidence: 0, bilingual: false, stats: {} };
  let encoding = null;
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(Math.min(fs.fstatSync(fd).size, 131072));
    const readBytes = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const slice = buf.subarray(0, readBytes);
    const decoded = detectAndDecode(slice);
    encoding = decoded.encoding;
    textInfo = detectLangFromText(decoded.text);
  } catch (_) { /* unreadable file: rely on filename tag */ }

  let langCode = tagInfo.langCode;
  if (textInfo.langCode && textInfo.langCode !== 'und') {
    if (tagInfo.langCode === 'und' || tagInfo.langCode === 'zh') {
      langCode = textInfo.langCode;
    } else if (textInfo.confidence >= 0.85) {
      // Strong text evidence overrides misleading filename tags (e.g. movie.zh.srt that is actually Traditional or Japanese)
      langCode = textInfo.langCode;
    }
  }
  return {
    langCode: langCode || 'und',
    langLabel: langLabel(langCode || 'und'),
    tagLang: tagInfo.langCode,
    textLang: textInfo.langCode,
    isDefault: tagInfo.isDefault,
    isForced: tagInfo.isForced,
    isBilingual: tagInfo.isBilingual || textInfo.bilingual,
    encoding,
  };
}

/**
 * Match a subtitle language against the user's target subtitleLang.
 * Strict for zh-CN: ja, en, ko, zh-TW, und do NOT match zh-CN.
 * Returns { match: 'exact'|'compatible'|'mismatch', matches: boolean }.
 */
function matchTargetLang(langCode, targetLang = 'zh-CN', { acceptUnspecifiedChinese = false } = {}) {
  const target = normalizeTargetLang(targetLang);
  const code = String(langCode || 'und');
  if (target === 'any') {
    return { match: code !== 'und' ? 'exact' : 'compatible', matches: true };
  }
  if (code === target) return { match: 'exact', matches: true };
  if (code === 'zh' && (target === 'zh-CN' || target === 'zh-TW')) {
    return { match: 'compatible', matches: Boolean(acceptUnspecifiedChinese) };
  }
  return { match: 'mismatch', matches: false };
}

/** Filename language suffix used when CineVault writes a managed subtitle file. */
function subtitleFileLangTag(targetLang = 'zh-CN') {
  const t = normalizeTargetLang(targetLang);
  if (t === 'zh-CN') return 'zh';
  if (t === 'zh-TW') return 'zh-tw';
  if (t === 'en') return 'en';
  if (t === 'ja') return 'ja';
  if (t === 'ko') return 'ko';
  return 'sub';
}

/** Score a candidate's language metadata/name against targetLang (used across all subtitle providers). */
function scoreLanguageForTarget(languages, text, targetLang = 'zh-CN') {
  const target = normalizeTargetLang(targetLang);
  const joined = `${Array.isArray(languages) ? languages.join(' ') : String(languages || '')} ${String(text || '')}`;
  const hasSimp = /简体|简中|简英|简日|中英双字|中英字幕|双语|zh[\-_]?cn|zh[\-_]?hans|\bchs\b|\bsc\b|\bgb\b/i.test(joined);
  const hasBilingual = /双语|雙語|中英|简英|繁英|bilingual/i.test(joined);
  const hasTrad = /繁体|繁體|繁中|繁英|zh[\-_]?tw|zh[\-_]?hk|zh[\-_]?hant|\bcht\b|\btc\b|\bbig5\b/i.test(joined);
  const hasChinese = /中|chs|cht|chi|zho|gb|双语|雙語|chinese|\bzh\b/i.test(joined);
  const hasEn = /英|english|\beng\b|\ben\b/i.test(joined);
  const hasJa = /日|japanese|日本語|\bjpn\b|\bja\b/i.test(joined);
  const hasKo = /韩|韓|korean|한국어|\bkor\b|\bko\b/i.test(joined);

  if (target === 'any') {
    let s = 30;
    if (hasBilingual) s += 20;
    return s;
  }
  if (target === 'zh-CN') {
    let s = 0;
    if (hasSimp) s += 120;
    else if (hasChinese && !hasTrad) s += 65;
    else if (hasTrad) s += 25;
    if (hasBilingual && (hasSimp || hasChinese)) s += 45;
    if (!hasChinese) s -= 40;
    return s;
  }
  if (target === 'zh-TW') {
    let s = 0;
    if (hasTrad) s += 120;
    else if (hasChinese && !hasSimp) s += 65;
    else if (hasSimp) s += 30;
    if (hasBilingual && hasChinese) s += 40;
    if (!hasChinese) s -= 40;
    return s;
  }
  if (target === 'en') {
    let s = 0;
    if (hasEn && !hasChinese) s += 120;
    else if (hasEn && hasBilingual) s += 70;
    else if (hasEn) s += 60;
    else s -= 40;
    return s;
  }
  if (target === 'ja') {
    let s = 0;
    if (hasJa && !hasChinese) s += 120;
    else if (hasJa) s += 75;
    else s -= 40;
    return s;
  }
  if (target === 'ko') {
    let s = 0;
    if (hasKo && !hasChinese) s += 120;
    else if (hasKo) s += 75;
    else s -= 40;
    return s;
  }
  return 0;
}

module.exports = {
  LANG_LABELS,
  LANG_LABELS_SHORT,
  langLabel,
  langShortLabel,
  iso639_2FromLang,
  normalizeTargetLang,
  normalizeSubtitleLang,
  detectLangFromFilenameTag,
  detectLangFromText,
  detectSubtitleFileLang,
  matchTargetLang,
  subtitleFileLangTag,
  scoreLanguageForTarget,
};

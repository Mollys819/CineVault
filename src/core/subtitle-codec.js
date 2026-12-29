'use strict';

/**
 * Subtitle encoding detection / normalization + SRT & ASS parsing and timestamp rewriting.
 * Pure JS: uses the built-in WHATWG TextDecoder (full ICU in Node/Electron).
 */

const SIMPLIFIED_HINTS = [
  '我们', '你们', '他们', '她们', '什么', '这个', '那个', '没有', '一个', '知道', '不是', '可以', '就是', '这里', '那里',
  '现在', '时候', '为什么', '怎么', '已经', '还是', '但是', '因为', '所以', '如果', '真的', '不会', '没有', '一起', '开始',
  '电影', '公司', '对不起', '谢谢', '你好', '明白', '听我说', '小心', '快走', '不可能', '太棒了', '没问题', '发生', '事情',
  '起来', '出来', '回来', '过来', '进去', '东西', '地方', '朋友', '先生', '女士', '爸爸', '妈妈',
];
const TRADITIONAL_HINTS = [
  '我們', '你們', '他們', '她們', '什麼', '這個', '那個', '沒有', '一個', '知道', '不是', '可以', '就是', '這裡', '那裡',
  '現在', '時候', '為什麼', '怎麼', '已經', '還是', '但是', '因為', '所以', '如果', '真的', '不會', '一起', '開始',
  '電影', '公司', '對不起', '謝謝', '你好', '明白', '聽我說', '小心', '快走', '不可能', '太棒了', '沒問題', '發生', '事情',
  '起來', '出來', '回來', '過來', '進去', '東西', '地方', '朋友', '先生', '女士', '爸爸', '媽媽',
];

function decodeStrict(encoding, buf) {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(buf);
  } catch (_) {
    return null;
  }
}

function decodeLoose(encoding, buf) {
  try {
    return new TextDecoder(encoding, { fatal: false }).decode(buf);
  } catch (_) {
    return null;
  }
}

function scoreDecodedText(text) {
  if (!text) return -1e9;
  const sample = text.slice(0, 60000);
  const replacement = (sample.match(/�/g) || []).length;
  const nul = (sample.match(/\u0000/g) || []).length;
  const cjk = (sample.match(/[㐀-鿿]/g) || []).length;
  const latin = (sample.match(/[A-Za-z]/g) || []).length;
  const controls = (sample.match(/[\u0001-\u0008\u000b\u000c\u000e-\u001f]/g) || []).length;
  let score = cjk * 1.2 + latin * 0.15;
  for (const w of SIMPLIFIED_HINTS) if (sample.includes(w)) score += 18;
  for (const w of TRADITIONAL_HINTS) if (sample.includes(w)) score += 16;
  // Timing arrow is a strong signal the decode is sane
  if (/\d{1,3}:\d{2}:\d{2}[,.]\d{1,3}\s*-->\s*\d{1,3}:\d{2}:\d{2}[,.]\d{1,3}/.test(sample)) score += 80;
  if (/\[Events\]/i.test(sample) && /Dialogue:/i.test(sample)) score += 60;
  score -= replacement * 15;
  score -= nul * 30;
  score -= controls * 12;
  return score;
}

/**
 * Detect subtitle encoding and decode to a JS string.
 * Handles UTF-8 (BOM / no BOM), UTF-16 LE/BE (BOM or NUL pattern), GBK/GB18030, Big5.
 * @returns {{text: string, encoding: string, bomRemoved: boolean}}
 */
function detectAndDecode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (!buf.length) return { text: '', encoding: 'utf-8', bomRemoved: false };

  // BOM checks
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    const t = decodeLoose('utf-8', buf.subarray(3)) || '';
    return { text: t.replace(/^﻿/, ''), encoding: 'utf-8-bom', bomRemoved: true };
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    const t = decodeLoose('utf-16le', buf.subarray(2)) || '';
    return { text: t, encoding: 'utf-16le', bomRemoved: true };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const t = decodeLoose('utf-16be', buf.subarray(2)) || '';
    return { text: t, encoding: 'utf-16be', bomRemoved: true };
  }

  // UTF-16 without BOM: many NULs at either odd or even positions in first 512 bytes
  const probeLen = Math.min(buf.length, 512);
  let nulEven = 0;
  let nulOdd = 0;
  for (let i = 0; i < probeLen; i += 1) {
    if (buf[i] === 0) {
      if (i % 2 === 0) nulEven += 1; else nulOdd += 1;
    }
  }
  const half = probeLen / 2;
  if (nulEven > half * 0.15 || nulOdd > half * 0.15) {
    const enc = nulOdd >= nulEven ? 'utf-16le' : 'utf-16be';
    const t = decodeStrict(enc, buf);
    if (t !== null) return { text: t.replace(/^﻿/, ''), encoding: enc, bomRemoved: false };
  }

  // Strict UTF-8
  const utf8 = decodeStrict('utf-8', buf);
  if (utf8 !== null) {
    return { text: utf8.replace(/^﻿/, ''), encoding: 'utf-8', bomRemoved: false };
  }

  // Legacy CJK encodings: compare GB18030 vs Big5 by language + structure score.
  // UTF-16 is only considered via the BOM / NUL-pattern checks above: decoding arbitrary
  // single-byte CJK text as UTF-16 can accidentally score higher on naive heuristics.
  const candidates = [];
  for (const enc of ['gb18030', 'big5']) {
    const t = decodeLoose(enc, buf);
    if (t !== null) candidates.push({ enc, text: t, score: scoreDecodedText(t) });
  }
  candidates.sort((a, b) => b.score - a.score);
  if (!candidates.length || candidates[0].score < 20) {
    for (const enc of ['utf-16le', 'utf-16be']) {
      const t = decodeLoose(enc, buf);
      if (t !== null) candidates.push({ enc, text: t, score: scoreDecodedText(t) - 40 });
    }
    candidates.sort((a, b) => b.score - a.score);
  }
  if (candidates.length && candidates[0].score > -1e8) {
    const best = candidates[0];
    const label = best.enc === 'gb18030' ? 'gb18030' : best.enc;
    return { text: best.text.replace(/^﻿/, ''), encoding: label, bomRemoved: false };
  }
  // Last resort
  return { text: buf.toString('utf8'), encoding: 'utf-8-lossy', bomRemoved: false };
}

function parseSrtTime(str) {
  const m = String(str).trim().match(/^(\d{1,3}):(\d{1,2}):(\d{1,2})(?:[,.](\d{1,3}))?$/);
  if (!m) return null;
  const ms = m[4] ? Number(m[4].padEnd(3, '0')) : 0;
  return ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + ms;
}

function formatSrtTime(ms) {
  const total = Math.max(0, Math.round(ms));
  const h = Math.floor(total / 3600000);
  const m = Math.floor((total % 3600000) / 60000);
  const s = Math.floor((total % 60000) / 1000);
  const r = total % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(r).padStart(3, '0')}`;
}

function parseAssTime(str) {
  const m = String(str).trim().match(/^(\d{1,3}):(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/);
  if (!m) return null;
  let ms = 0;
  if (m[4]) ms = Number(m[4].padEnd(3, '0').slice(0, 3));
  return ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + ms;
}

function formatAssTime(ms) {
  // ASS uses centiseconds, H:MM:SS.cc
  const totalCs = Math.max(0, Math.round(ms / 10));
  const cs = totalCs % 100;
  const totalS = Math.floor(totalCs / 100);
  const h = Math.floor(totalS / 3600);
  const m = Math.floor((totalS % 3600) / 60);
  const s = totalS % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

const SRT_TIME_RE = /(\d{1,3}:\d{1,2}:\d{1,2}[,.]\d{1,3})\s*-->\s*(\d{1,3}:\d{1,2}:\d{1,2}[,.]\d{1,3})/g;

function parseSrt(text) {
  const src = String(text || '').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const cues = [];
  const blocks = src.split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.split('\n');
    let ti = -1;
    let m = null;
    for (let i = 0; i < Math.min(lines.length, 3); i += 1) {
      SRT_TIME_RE.lastIndex = 0;
      const mm = SRT_TIME_RE.exec(lines[i]);
      if (mm) { ti = i; m = mm; break; }
    }
    if (!m) continue;
    const startMs = parseSrtTime(m[1]);
    let endMs = parseSrtTime(m[2]);
    if (startMs === null || endMs === null) continue;
    if (endMs < startMs) endMs = startMs + 1000;
    const idxLine = (ti > 0 ? lines.slice(0, ti).join('\n').trim() : '');
    const cueText = stripMarkup(lines.slice(ti + 1).join('\n').replace(/\s+$/, ''));
    if (!cueText) continue;
    cues.push({
      index: /^\d+$/.test(idxLine) ? Number(idxLine) : cues.length + 1,
      startMs,
      endMs,
      text: cueText,
    });
  }
  cues.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  return { format: 'srt', cues };
}

function splitAssFields(rest, count) {
  // Split into at most `count` fields; the Text field (last) may contain commas.
  const out = [];
  let cur = '';
  for (let i = 0; i < rest.length; i += 1) {
    if (out.length === count - 1) {
      out.push(rest.slice(i));
      return out;
    }
    if (rest[i] === ',') { out.push(cur); cur = ''; } else cur += rest[i];
  }
  out.push(cur);
  while (out.length < count) out.push('');
  return out;
}

function parseAss(text) {
  const src = String(text || '').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const lines = src.split('\n');
  let inEvents = false;
  let fields = ['Layer', 'Start', 'End', 'Style', 'Name', 'MarginL', 'MarginR', 'MarginV', 'Effect', 'Text'];
  const cues = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (/^\[.*\]$/.test(line)) {
      inEvents = /^\[events\]$/i.test(line);
      continue;
    }
    if (!inEvents) continue;
    if (/^format\s*:/i.test(line)) {
      fields = line.slice(line.indexOf(':') + 1).split(',').map((x) => x.trim());
      continue;
    }
    if (!/^dialogue\s*:/i.test(line)) continue;
    const rest = raw.slice(raw.indexOf(':') + 1).replace(/^ /, '');
    const values = splitAssFields(rest, fields.length);
    const iStart = fields.findIndex((f) => /^start$/i.test(f));
    const iEnd = fields.findIndex((f) => /^end$/i.test(f));
    const iText = fields.findIndex((f) => /^text$/i.test(f));
    if (iStart < 0 || iEnd < 0) continue;
    let startMs = parseAssTime(values[iStart]);
    let endMs = parseAssTime(values[iEnd]);
    if (startMs === null || endMs === null) continue;
    if (endMs < startMs) endMs = startMs + 1000;
    const rawText = iText >= 0 ? values[iText] : '';
    const plain = rawText.replace(/\{[^}]*\}/g, '').replace(/\\N/g, '\n').replace(/\\n/g, '\n').replace(/\\h/g, ' ').trim();
    if (!plain) continue; // skip drawings / empty karaoke lines
    if (/^m\s+\d+/i.test(plain)) continue; // vector drawing
    cues.push({ index: cues.length + 1, startMs, endMs, text: plain });
  }
  cues.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  return { format: 'ass', cues };
}

function detectFormatFromExt(ext, text) {
  const e = String(ext || '').toLowerCase().replace(/^\./, '');
  if (e === 'ass' || e === 'ssa') return 'ass';
  if (e === 'srt') return 'srt';
  const s = String(text || '');
  if (/\[script info\]|\[events\]/i.test(s) && /^dialogue\s*:/im.test(s)) return 'ass';
  return 'srt';
}

function parseSubtitle(text, ext) {
  const format = detectFormatFromExt(ext, text);
  const parsed = format === 'ass' ? parseAss(text) : parseSrt(text);
  if (!parsed.cues.length && format === 'ass') {
    // Some mislabeled .ass files are really SRT
    const alt = parseSrt(text);
    if (alt.cues.length) { alt.format = 'srt'; return alt; }
  }
  return parsed;
}

function rewriteTime(ms, scale, offsetMs) {
  return Math.max(0, Math.round(ms * scale + offsetMs));
}

/**
 * Rewrite timestamps in a subtitle while leaving all other text/formatting intact.
 * new_time = old_time * scale + offsetMs  (clamped at 0)
 */
function rewriteSubtitle(text, ext, { scale = 1, offsetMs = 0 } = {}) {
  const format = detectFormatFromExt(ext, text);
  if (format === 'srt') {
    return String(text).replace(SRT_TIME_RE, (whole, s, e) => {
      const sMs = parseSrtTime(s);
      const eMs = parseSrtTime(e);
      if (sMs === null || eMs === null) return whole;
      const nS = rewriteTime(sMs, scale, offsetMs);
      let nE = rewriteTime(eMs, scale, offsetMs);
      if (nE < nS) nE = nS;
      return `${formatSrtTime(nS)} --> ${formatSrtTime(nE)}`;
    });
  }
  // ASS / SSA: rewrite only Dialogue lines in [Events]
  const eol = String(text).includes('\r\n') ? '\r\n' : '\n';
  const lines = String(text).replace(/^﻿/, '').split(/\r?\n/);
  let inEvents = false;
  let fields = ['Layer', 'Start', 'End', 'Style', 'Name', 'MarginL', 'MarginR', 'MarginV', 'Effect', 'Text'];
  const out = lines.map((line) => {
    const trimmed = line.trim();
    if (/^\[.*\]$/.test(trimmed)) {
      inEvents = /^\[events\]$/i.test(trimmed);
      return line;
    }
    if (!inEvents) return line;
    if (/^format\s*:/i.test(trimmed)) {
      fields = trimmed.slice(trimmed.indexOf(':') + 1).split(',').map((x) => x.trim());
      return line;
    }
    if (!/^dialogue\s*:/i.test(trimmed)) return line;
    const colon = line.indexOf(':');
    const prefix = line.slice(0, colon + 1);
    const afterColon = line.slice(colon + 1);
    const leadingSpace = /^ \s*/.test(afterColon) ? ' ' : '';
    const rest = afterColon.replace(/^ /, '');
    const iStart = fields.findIndex((f) => /^start$/i.test(f));
    const iEnd = fields.findIndex((f) => /^end$/i.test(f));
    const values = splitAssFields(rest, fields.length);
    if (iStart < 0 || iEnd < 0) return line;
    const sMs = parseAssTime(values[iStart]);
    const eMs = parseAssTime(values[iEnd]);
    if (sMs === null || eMs === null) return line;
    let nS = rewriteTime(sMs, scale, offsetMs);
    let nE = rewriteTime(eMs, scale, offsetMs);
    if (nE < nS) nE = nS;
    values[iStart] = formatAssTime(nS);
    values[iEnd] = formatAssTime(nE);
    return `${prefix}${leadingSpace}${values.join(',')}`;
  });
  return out.join(eol);
}

function stripMarkup(text) {
  return String(text || '')
    .replace(/\{[^}]*\}/g, '')
    .replace(/\\[Nn]/g, '\n')
    .replace(/\\h/g, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(?:i|b|u|s|em|strong|font|c|v|ruby|rt|rp|lang|span|div|p)[^>]*>/gi, '')
    .replace(/<(\d{1,2}):(\d{2}):(\d{2})[.,](\d{1,3})>/g, '') // SRT inline timestamps
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

function escapeVtt(text) {
  return String(text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function formatVttTime(ms) {
  const total = Math.max(0, Math.round(ms));
  const h = Math.floor(total / 3600000);
  const m = Math.floor((total % 3600000) / 60000);
  const s = Math.floor((total % 60000) / 1000);
  const r = total % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(r).padStart(3, '0')}`;
}

function toVtt(cues) {
  const parts = ['WEBVTT', ''];
  for (const cue of cues) {
    const text = escapeVtt(stripMarkup(cue.text));
    if (!text) continue;
    parts.push(`${formatVttTime(cue.startMs)} --> ${formatVttTime(cue.endMs)}`);
    parts.push(text);
    parts.push('');
  }
  return parts.join('\n');
}

/** Serialize cues `[{ startMs, endMs, text }]` into clean UTF-8 SRT. */
function serializeSrt(cues) {
  const blocks = [];
  let idx = 1;
  for (const cue of cues || []) {
    const startMs = Math.max(0, Math.round(Number(cue.startMs) || 0));
    const endMs = Math.max(startMs, Math.round(Number(cue.endMs) || startMs));
    const text = String(cue.text || '').replace(/\r\n/g, '\n').trim();
    if (!text) continue;
    blocks.push(`${idx}\n${formatSrtTime(startMs)} --> ${formatSrtTime(endMs)}\n${text}`);
    idx += 1;
  }
  return `${blocks.join('\n\n')}\n`;
}

/**
 * Generate a dual-layer full-width opaque black mask ASS subtitle designed to completely cover
 * burned-in / hardcoded wrong-language subtitles with zero corner or edge leakage:
 *  - Layer 0 (`MaskBar`): full-width vector drawing (`0..playResX`, bottom `maskHeightRatio`, default 21%)
 *    with adjacent cue intervals separated by `<= mergeGapMs` merged and padded by `padMs` to avoid flicker.
 *  - Layer 1 (`MaskText`): centered crisp white dialogue on top of the black mask band.
 */
function generateOpaqueMaskAss(cues, {
  title = 'CineVault Opaque Mask Subtitle',
  playResX = 1920,
  playResY = 1080,
  fontName = 'PingFang SC',
  fontSize = 58,
  marginV = 48,
  maskHeightRatio = 0.21,
  mergeGapMs = 250,
  padMs = 80,
} = {}) {
  const resX = Math.max(320, Math.round(Number(playResX) || 1920));
  const resY = Math.max(240, Math.round(Number(playResY) || 1080));
  const ratio = Math.min(0.45, Math.max(0.12, Number(maskHeightRatio) || 0.21));
  const yTop = Math.max(0, Math.min(resY - 1, Math.round(resY * (1 - ratio))));
  const gapLimit = Math.max(0, Math.round(Number(mergeGapMs) || 0));
  const pad = Math.max(0, Math.round(Number(padMs) || 0));

  const header = [
    '[Script Info]',
    `Title: ${title}`,
    'ScriptType: v4.00+',
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    `PlayResX: ${resX}`,
    `PlayResY: ${resY}`,
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: MaskBar,${fontName},${fontSize},&H00000000,&H00000000,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1`,
    `Style: MaskText,${fontName},${fontSize},&H00FFFFFF,&H000000FF,&H00000000,&H80000000,1,0,0,0,100,100,0,0,1,3,1,2,48,48,${marginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  const normalized = [];
  for (const cue of cues || []) {
    const startMs = Math.max(0, Math.round(Number(cue.startMs) || 0));
    const endMs = Math.max(startMs, Math.round(Number(cue.endMs) || startMs));
    const clean = stripMarkup(cue.text || '')
      .replace(/\r?\n/g, '\\N')
      .replace(/\{/g, '(')
      .replace(/\}/g, ')');
    if (!clean.trim()) continue;
    normalized.push({ startMs, endMs, clean });
  }
  normalized.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

  // Merge adjacent intervals within mergeGapMs, pad each edge by padMs (clamped >= 0), and coalesce any overlap
  const merged = [];
  for (const item of normalized) {
    const prev = merged[merged.length - 1];
    if (prev && item.startMs <= prev.endMs + gapLimit) {
      if (item.endMs > prev.endMs) prev.endMs = item.endMs;
    } else {
      merged.push({ startMs: item.startMs, endMs: item.endMs });
    }
  }
  const barIntervals = [];
  for (const iv of merged) {
    const pStart = Math.max(0, iv.startMs - pad);
    const pEnd = Math.max(pStart, iv.endMs + pad);
    const prev = barIntervals[barIntervals.length - 1];
    if (prev && pStart <= prev.endMs) {
      if (pEnd > prev.endMs) prev.endMs = pEnd;
    } else {
      barIntervals.push({ startMs: pStart, endMs: pEnd });
    }
  }

  const lines = [...header];
  const barDraw = `{\\an7\\pos(0,0)\\p1}m 0 ${yTop} l ${resX} ${yTop} l ${resX} ${resY} l 0 ${resY}{\\p0}`;
  for (const iv of barIntervals) {
    lines.push(`Dialogue: 0,${formatAssTime(iv.startMs)},${formatAssTime(iv.endMs)},MaskBar,,0,0,0,,${barDraw}`);
  }
  for (const item of normalized) {
    lines.push(`Dialogue: 1,${formatAssTime(item.startMs)},${formatAssTime(item.endMs)},MaskText,,0,0,0,,${item.clean}`);
  }
  return `${lines.join('\n')}\n`;
}

function mediaEndMs(cues) {
  let end = 0;
  for (const c of cues) if (c.endMs > end) end = c.endMs;
  return end;
}

/** 20 Hz binary activity series of subtitle cues (ticks of 50 ms). */
function buildSubtitleActivity(cues, nTicks, tickMs = 50) {
  const out = new Float32Array(nTicks);
  for (const cue of cues) {
    const s = Math.max(0, Math.floor(cue.startMs / tickMs));
    const e = Math.min(nTicks, Math.ceil(cue.endMs / tickMs));
    for (let i = s; i < e; i += 1) out[i] = 1;
  }
  return out;
}

function smoothBoxcar(series, radius = 2) {
  const n = series.length;
  const out = new Float32Array(n);
  if (radius <= 0) { out.set(series); return out; }
  const pref = new Float64Array(n + 1);
  for (let i = 0; i < n; i += 1) pref[i + 1] = pref[i] + series[i];
  for (let i = 0; i < n; i += 1) {
    const a = Math.max(0, i - radius);
    const b = Math.min(n - 1, i + radius);
    out[i] = (pref[b + 1] - pref[a]) / (b - a + 1);
  }
  return out;
}

module.exports = {
  detectAndDecode,
  parseSrtTime,
  formatSrtTime,
  parseAssTime,
  formatAssTime,
  parseSrt,
  parseAss,
  parseSubtitle,
  rewriteSubtitle,
  stripMarkup,
  toVtt,
  serializeSrt,
  generateOpaqueMaskAss,
  mediaEndMs,
  buildSubtitleActivity,
  smoothBoxcar,
  scoreDecodedText,
};

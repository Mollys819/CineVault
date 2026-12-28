'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ensureDirSync(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

async function ensureDir(dir) {
  await fs.promises.mkdir(dir, { recursive: true });
}

function atomicWriteFileSync(filePath, data) {
  const dir = path.dirname(filePath);
  ensureDirSync(dir);
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    fs.writeFileSync(tmp, data);
    try {
      fs.renameSync(tmp, filePath);
    } catch (err) {
      if (process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'EEXIST' || err.code === 'EACCES')) {
        try { fs.unlinkSync(filePath); } catch (_) { /* ignore */ }
        fs.renameSync(tmp, filePath);
      } else {
        throw err;
      }
    }
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    throw err;
  }
}

async function atomicWriteFile(filePath, data) {
  const dir = path.dirname(filePath);
  await ensureDir(dir);
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    await fs.promises.writeFile(tmp, data);
    try {
      await fs.promises.rename(tmp, filePath);
    } catch (err) {
      if (process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'EEXIST' || err.code === 'EACCES')) {
        try { await fs.promises.unlink(filePath); } catch (_) { /* ignore */ }
        await fs.promises.rename(tmp, filePath);
      } else {
        throw err;
      }
    }
  } catch (err) {
    try { await fs.promises.unlink(tmp); } catch (_) { /* ignore */ }
    throw err;
  }
}

function atomicWriteJsonSync(filePath, value, pretty = true) {
  atomicWriteFileSync(filePath, JSON.stringify(value, null, pretty ? 2 : 0));
}

function readJsonSync(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function sha1Hex(data) {
  return crypto.createHash('sha1').update(data).digest('hex');
}

function round(value, digits = 3) {
  if (!Number.isFinite(value)) return 0;
  const p = 10 ** digits;
  return Math.round(value * p) / p;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function nowIso() {
  return new Date().toISOString();
}

function normalizeText(str) {
  return String(str || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s　]+/g, '')
    .replace(/[·•・:：\-—–_.,，。!！?？'"“”‘’()（）\[\]【】《》<>/\\|&＆+]/g, '');
}

function charBigrams(str) {
  const s = String(str || '');
  const out = [];
  if (s.length === 1) return [s];
  for (let i = 0; i < s.length - 1; i += 1) out.push(s.slice(i, i + 2));
  return out;
}

/** Title similarity in [0,1] combining containment, Dice bigrams and normalized edit distance. */
function titleSimilarity(a, b) {
  const na = normalizeText(a);
  const nb = normalizeText(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;

  // Levenshtein (normalized)
  const lenA = na.length;
  const lenB = nb.length;
  let prev = new Array(lenB + 1);
  let cur = new Array(lenB + 1);
  for (let j = 0; j <= lenB; j += 1) prev[j] = j;
  for (let i = 1; i <= lenA; i += 1) {
    cur[0] = i;
    for (let j = 1; j <= lenB; j += 1) {
      const cost = na[i - 1] === nb[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, cur] = [cur, prev];
  }
  const lev = 1 - prev[lenB] / Math.max(lenA, lenB);

  // Dice bigrams
  const ba = charBigrams(na);
  const bb = charBigrams(nb);
  const pool = new Map();
  for (const g of ba) pool.set(g, (pool.get(g) || 0) + 1);
  let inter = 0;
  for (const g of bb) {
    const c = pool.get(g) || 0;
    if (c > 0) { inter += 1; pool.set(g, c - 1); }
  }
  const dice = (2 * inter) / (ba.length + bb.length || 1);

  // Containment (short query inside long title, useful for "盗梦空间" vs "盗梦空间：行动开始")
  const shorter = Math.min(lenA, lenB);
  const longer = Math.max(lenA, lenB);
  let contain = 0;
  if (shorter >= 2 && (na.includes(nb) || nb.includes(na))) {
    contain = Math.max(0.72, 0.55 + 0.45 * (shorter / longer));
  }
  // Token containment for Latin titles ("The Matrix" vs "The Matrix Reloaded")
  const ta = String(a || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const tb = String(b || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  let tokenScore = 0;
  if (ta.length && tb.length) {
    const setB = new Set(tb);
    const setA = new Set(ta);
    let common = 0;
    for (const w of new Set(ta)) if (setB.has(w)) common += 1;
    for (const w of new Set(tb)) if (setA.has(w)) common += 1;
    tokenScore = common / (new Set(ta).size + new Set(tb).size);
  }
  return clamp(Math.max(lev, dice, contain, tokenScore * 0.95), 0, 1);
}

function hasCjk(str) {
  return /[㐀-鿿]/.test(String(str || ''));
}

function formatDuration(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '未知';
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}小时${String(m).padStart(2, '0')}分`;
  return `${m}分${String(r).padStart(2, '0')}秒`;
}

function isImageBuffer(buf) {
  if (!buf || buf.length < 100) return false;
  const jpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const png = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const webp = buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP';
  const gif = buf.slice(0, 3).toString('ascii') === 'GIF';
  return jpeg || png || webp || gif;
}

function safeKey(str, len = 16) {
  return sha1Hex(String(str)).slice(0, len);
}

module.exports = {
  sleep,
  ensureDirSync,
  ensureDir,
  atomicWriteFileSync,
  atomicWriteFile,
  atomicWriteJsonSync,
  readJsonSync,
  sha1Hex,
  round,
  clamp,
  nowIso,
  normalizeText,
  titleSimilarity,
  hasCjk,
  formatDuration,
  isImageBuffer,
  safeKey,
};

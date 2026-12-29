'use strict';

/** Xunlei (Thunder) subtitle search client — no login, no key, no proxy. */

const { HttpClient } = require('./http-client');
const { sleep, sha1Hex, clamp } = require('./util');
const { scoreLanguageForTarget } = require('./subtitle-lang');

const API = 'https://api-shoulei-ssl.xunlei.com/oracle/subtitle';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SUPPORTED_EXTS = new Set(['srt', 'ass', 'ssa']);

function normalizeThunderItem(item, query) {
  if (!item || !item.url) return null;
  const ext = String(item.ext || (item.url.match(/\.([a-z0-9]+)(?:\?|$)/i) || [])[1] || '').toLowerCase();
  if (!SUPPORTED_EXTS.has(ext)) return null;
  const languages = Array.isArray(item.languages)
    ? item.languages.map((x) => String(x))
    : (item.languages ? [String(item.languages)] : []);
  const durMs = Number(item.duration);
  const key = sha1Hex(`${item.cid || ''}|${item.url}`).slice(0, 16);
  return {
    key,
    provider: 'thunder',
    cid: String(item.cid || item.gcid || '').toUpperCase(),
    gcid: String(item.gcid || '').toUpperCase(),
    url: String(item.url),
    ext,
    name: String(item.name || '').trim(),
    simpleName: String(item.simple_name || item.name || '').trim(),
    label: String(item.simple_name || item.name || '未命名字幕').trim(),
    durationSec: Number.isFinite(durMs) && durMs > 0 ? durMs / 1000 : 0,
    languages,
    languageText: languages.join('/') || '未标注语言',
    source: item.source,
    hashMatch: false,
    score: 0,
    query: query || '',
  };
}

function languageScore(languages, text, targetLang = 'zh-CN') {
  if (targetLang && targetLang !== 'zh-CN') {
    return scoreLanguageForTarget(languages, text, targetLang);
  }
  const joined = `${(languages || []).join(' ')} ${text || ''}`;
  let s = 0;
  const simplified = /简体|简中|简英|中英双字|中英字幕|双语|chs|gb/i.test(joined);
  const bilingual = /双语|中英|简英|繁英/i.test(joined);
  const traditional = /繁体|繁中|繁英|cht|big5/i.test(joined);
  const chinese = /中|chs|cht|chi|zho|gb|双语/i.test(joined);
  if (simplified) s += 120;
  else if (chinese) s += 65;
  if (bilingual) s += 45;
  else if (traditional) s += 25;
  if (!chinese) s += 5;
  return s;
}

// "CD1 / CD2 / Part1" style split-disc subtitle names; whole-movie files should not prefer half-movie subtitles.
const CD_SPLIT_SUB_RE = /\bcd\s*[12]\b/i;
const CD_SPLIT_VIDEO_RE = /cd\s*[12]|part\s*1/i;
const CD_SPLIT_LONG_MOVIE_MIN_SEC = 3600; // > 60 minutes

/**
 * Rank subtitle candidates: CID hash match >> target language >> duration closeness >> format.
 * For a single-file movie longer than 60 minutes, split-disc subtitles (CD1/CD2) are penalised so a
 * half-movie subtitle does not outrank a complete one (e.g. Before Sunrise 1995).
 */
function rankThunderCandidates(list, { localCid = '', durationSec = 0, fileName = '', targetLang = 'zh-CN' } = {}) {
  const local = String(localCid || '').toUpperCase();
  const dur = Number(durationSec) || 0;
  const videoHasPart = CD_SPLIT_VIDEO_RE.test(String(fileName || ''));
  const penalizeCdSplit = dur > CD_SPLIT_LONG_MOVIE_MIN_SEC && !videoHasPart;
  const out = list.map((raw, idx) => {
    const c = { ...raw };
    c.hashMatch = Boolean(local && c.cid && c.cid === local);
    let score = 0;
    if (c.hashMatch) score += 1000;
    score += languageScore(c.languages, `${c.simpleName} ${c.name}`, targetLang);
    if (dur > 0 && c.durationSec > 0) {
      const diff = Math.abs(c.durationSec - dur);
      if (diff <= 2) score += 100;
      else if (diff <= 5) score += 70;
      else if (diff <= 15) score += 35;
      else if (diff <= 60) score += 10;
      else if (diff > 120) score -= 40;
    }
    if (c.ext === 'srt') score += 10;
    else if (c.ext === 'ass') score += 6;
    else score += 2;
    if (/花絮|预告|预告片|特辑|幕后|访谈|trailer|interview|featurette/i.test(`${c.name} ${c.simpleName}`)) {
      // Extras are only useful when the local CID proves this is the exact file.
      if (!c.hashMatch) score -= 90;
    }
    // Long single-file movie: a CD1/CD2 subtitle only covers half the film → rank it below complete ones.
    if (penalizeCdSplit && !c.hashMatch && CD_SPLIT_SUB_RE.test(`${c.simpleName} ${c.name}`)) {
      score -= 60;
    }
    c.score = score + Math.max(0, 2 - idx * 0.001);
    return c;
  });
  out.sort((a, b) => b.score - a.score);
  return out;
}

class ThunderClient {
  constructor({ http = null, fetchImpl = null, minDelayMs = 120 } = {}) {
    this.http = http || new HttpClient({ fetchImpl: fetchImpl || undefined });
    this.minDelayMs = minDelayMs;
    this.stats = { search: 0 };
  }

  async searchRaw(query) {
    const q = String(query || '').trim();
    if (!q) return [];
    const url = `${API}?name=${encodeURIComponent(q)}`;
    const data = await this.http.request(url, { headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*' }, timeoutMs: 15000 });
    this.stats.search += 1;
    if (!data || (data.code !== undefined && Number(data.code) !== 0) || !Array.isArray(data.data)) return [];
    return data.data.map((it) => normalizeThunderItem(it, q)).filter(Boolean);
  }

  /**
   * Try several name forms (raw filename stem, Chinese title, English title, title + year) and merge.
   * @returns {Promise<{candidates: object[], queries: string[]}>}
   */
  async search({ queries = [], localCid = '', durationSec = 0, maxQueries = 5, fileName = '', targetLang = 'zh-CN' } = {}) {
    const tried = [];
    const merged = new Map();
    const qs = [];
    for (const q of queries) {
      const v = String(q || '').trim();
      if (v && !qs.includes(v)) qs.push(v);
    }
    for (const q of qs.slice(0, maxQueries)) {
      tried.push(q);
      let items = [];
      try {
        items = await this.searchRaw(q);
      } catch (err) {
        if (!merged.size) {
          // Keep first error to surface a helpful message if every query fails.
          if (q === qs[0]) this._lastError = err;
        }
        items = [];
      }
      for (const it of items) {
        if (!it) continue;
        const k = `${it.cid}|${it.url}`;
        if (!merged.has(k)) merged.set(k, it);
      }
      if (this.minDelayMs > 0 && tried.length < maxQueries) await sleep(this.minDelayMs);
    }
    const candidates = rankThunderCandidates(Array.from(merged.values()), { localCid, durationSec, fileName, targetLang });
    return { candidates, queries: tried };
  }

  async testConnection() {
    const t0 = Date.now();
    try {
      const items = await this.searchRaw('Inception');
      return { ok: true, latencyMs: Date.now() - t0, sample: `${items.length} candidates` };
    } catch (e) {
      return { ok: false, latencyMs: Date.now() - t0, error: e.message };
    }
  }
}

module.exports = { ThunderClient, normalizeThunderItem, rankThunderCandidates, languageScore, CD_SPLIT_SUB_RE, CD_SPLIT_VIDEO_RE, CD_SPLIT_LONG_MOVIE_MIN_SEC };

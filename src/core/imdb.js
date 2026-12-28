'use strict';

/**
 * IMDb public suggestion fallback — no proxy, no API key, works from mainland China:
 *   https://v3.sg.media-imdb.com/suggestion/x/<query>.json
 *   posters: https://m.media-amazon.com/images/... (downloaded directly by the main process)
 *
 * Used when Douban is risk-controlled (403 need_login / 429) or misses an English-titled film.
 */

const path = require('node:path');
const { HttpClient } = require('./http-client');
const {
  titleSimilarity, round, isImageBuffer, atomicWriteFile, sleep, hasCjk,
} = require('./util');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const HEADERS_SUGGEST = {
  'User-Agent': UA,
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  Referer: 'https://www.imdb.com/',
};
const HEADERS_POSTER = {
  'User-Agent': UA,
  Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
  Referer: 'https://www.imdb.com/',
};

const MOVIE_TYPES = new Set(['movie', 'tvMovie', 'video', 'short', 'tvShort', 'tvSpecial']);
const SOURCE_NOTE = 'IMDb 兜底（豆瓣限流时可用补全更新中文资料）';

/** Resize an Amazon media URL down to a ~380px poster to save bandwidth. */
function smallPosterUrl(url) {
  const u = String(url || '');
  if (!u) return '';
  if (/\._V1_[^/]*\.(jpe?g|png|webp)$/i.test(u)) return u.replace(/\._V1_[^/]*\.(jpe?g|png|webp)$/i, '._V1_QL75_UX380_CR0,0,380,562_.$1');
  return u;
}

function normalizeImdbItem(item) {
  if (!item || !/^tt\d+$/.test(String(item.id || ''))) return null;
  const qid = String(item.qid || '');
  const q = String(item.q || '');
  // Keep only film/video titles (skip podcasts, video games, people).
  if (qid) {
    if (!MOVIE_TYPES.has(qid)) return null;
  } else if (q && !['feature', 'movie', 'tvMovie', 'video'].includes(q)) {
    return null;
  }
  if (!item.l) return null;
  const image = item.i && typeof item.i === 'object' ? item.i : {};
  const imageUrl = image.imageUrl || '';
  const cast = item.s ? String(item.s).split(/,\s*/).map((s) => s.trim()).filter(Boolean) : [];
  return {
    source: 'imdb',
    sourceLabel: 'IMDb',
    id: String(item.id),
    title: String(item.l).trim(),
    originalTitle: String(item.l).trim(),
    year: item.y ? Number(item.y) : null,
    qid: qid || (q === 'feature' ? 'movie' : ''),
    type: q || qid,
    cast,
    stars: item.s ? String(item.s) : '',
    posterUrl: imageUrl,
    posterSmall: smallPosterUrl(imageUrl),
    posterWidth: Number(image.width) || 0,
    posterHeight: Number(image.height) || 0,
    rank: Number(item.rank) || 0,
    detailUrl: `https://www.imdb.com/title/${item.id}/`,
  };
}

/** Collect Latin-script queries suitable for IMDb (Chinese-only titles cannot hit IMDb's index). */
function buildImdbQueries(parsed, extraQueries = []) {
  const bases = [];
  const pushBase = (v) => {
    const t = String(v || '').replace(/[㐀-鿿]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!t || !/[A-Za-z]{2,}/.test(t)) return;
    if (!bases.some((b) => b.toLowerCase() === t.toLowerCase())) bases.push(t);
  };
  const p = parsed || {};
  pushBase(p.englishTitle);
  for (const q of [...(p.queries || []), p.cleanTitle, ...(extraQueries || [])]) {
    const v = String(q || '');
    // Skip mixed CJK+Latin queries (they are combined fallbacks, not real titles).
    if (hasCjk(v)) continue;
    pushBase(v);
  }
  const out = [];
  for (const b of bases) {
    if (p.year && !new RegExp(`\\b${p.year}\\b`).test(b)) out.push(`${b} ${p.year}`);
    out.push(b);
  }
  const dedup = [];
  for (const q of out) if (!dedup.some((x) => x.toLowerCase() === q.toLowerCase())) dedup.push(q);
  return dedup;
}

function scoreImdbCandidate(cand, parsed) {
  const p = parsed || {};
  const queries = [p.englishTitle, p.cleanTitle, ...(p.queries || [])]
    .map((q) => String(q || '').replace(/[㐀-鿿]/g, ' ').replace(/\s+/g, ' ').trim())
    .filter((q) => q && /[A-Za-z]{2,}/.test(q));
  let sim = 0;
  let matchedQuery = '';
  for (const q of queries) {
    for (const name of [cand.title, cand.originalTitle]) {
      if (!name) continue;
      const s = titleSimilarity(q, name);
      if (s > sim) { sim = s; matchedQuery = q; }
    }
  }
  let yearScore = 0.5;
  if (p.year && cand.year) {
    const diff = Math.abs(Number(p.year) - Number(cand.year));
    yearScore = diff === 0 ? 1 : diff === 1 ? 0.45 : 0;
  }
  // Subtle tie-breaker: lower IMDb search rank = more popular, poster available is a plus.
  const rankBonus = cand.rank > 0 ? Math.max(0, 0.03 - Math.log10(cand.rank + 1) * 0.01) : 0.015;
  const posterBonus = cand.posterUrl ? 0.01 : 0;
  const score = 0.76 * sim + 0.22 * yearScore + rankBonus + posterBonus;
  return {
    score: round(Math.min(1, score), 4),
    titleSim: round(sim, 4),
    yearScore,
    matchedQuery,
  };
}

function toImdbMeta(candidate, parsed = {}) {
  if (!candidate) throw new Error('IMDb 候选数据无效');
  return {
    source: 'imdb',
    sourceLabel: 'IMDb',
    imdbId: String(candidate.id || candidate.imdbId || ''),
    title: String(candidate.title || '').trim(),
    originalTitle: String(candidate.originalTitle || candidate.title || '').trim(),
    year: candidate.year ? String(candidate.year) : (parsed.year ? String(parsed.year) : ''),
    rating: 0,
    ratingCount: 0,
    genres: Array.isArray(candidate.genres) ? candidate.genres : [],
    directors: Array.isArray(candidate.directors) ? candidate.directors : [],
    actors: Array.isArray(candidate.cast) ? candidate.cast.slice(0, 12) : (Array.isArray(candidate.actors) ? candidate.actors.slice(0, 12) : []),
    pubdate: '',
    countries: [],
    durations: '',
    intro: '',
    aka: [],
    languages: [],
    posterUrl: candidate.posterUrl || '',
    posterSmall: candidate.posterSmall || smallPosterUrl(candidate.posterUrl || ''),
    detailUrl: candidate.detailUrl || `https://www.imdb.com/title/${candidate.id || candidate.imdbId}/`,
    sourceNote: SOURCE_NOTE,
    fetchedAt: new Date().toISOString(),
  };
}

class ImdbClient {
  constructor({ http = null, fetchImpl = null, minIntervalMs = 350, sleepFn = sleep, nowFn = () => Date.now() } = {}) {
    this.http = http || new HttpClient({ fetchImpl: fetchImpl || undefined, defaultTimeoutMs: 12000 });
    this.minIntervalMs = Math.max(0, minIntervalMs);
    this._sleep = sleepFn;
    this._now = nowFn;
    this._lastAt = 0;
    this.stats = { suggest: 0, poster: 0, errors: 0 };
  }

  async _throttle() {
    if (this.minIntervalMs > 0) {
      const wait = this._lastAt + this.minIntervalMs - this._now();
      if (wait > 0) await this._sleep(wait);
    }
    this._lastAt = this._now();
  }

  async suggest(query) {
    const q = String(query || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (!q) return [];
    await this._throttle();
    const url = `https://v3.sg.media-imdb.com/suggestion/x/${encodeURIComponent(q)}.json`;
    try {
      const data = await this.http.request(url, { headers: HEADERS_SUGGEST, timeoutMs: 12000, responseType: 'json' });
      this.stats.suggest += 1;
      const list = data && Array.isArray(data.d) ? data.d : [];
      return list.map(normalizeImdbItem).filter(Boolean);
    } catch (err) {
      this.stats.errors += 1;
      throw err;
    }
  }

  /** Search IMDb candidates for a parsed filename. Returns ranked candidates (best first). */
  async searchCandidates(parsed, { extraQueries = [], maxQueries = 2 } = {}) {
    const queries = buildImdbQueries(parsed, extraQueries);
    const collected = [];
    const seen = new Set();
    const usedQueries = [];
    let lastErr = null;
    for (const q of queries.slice(0, maxQueries)) {
      usedQueries.push(q);
      let items = [];
      try {
        items = await this.suggest(q);
      } catch (err) {
        lastErr = err;
        if (!collected.length && q === queries[Math.min(queries.length, maxQueries) - 1]) throw err;
        continue;
      }
      for (const it of items) {
        if (seen.has(it.id)) continue;
        seen.add(it.id);
        collected.push({ ...it, ...scoreImdbCandidate(it, parsed), query: q });
      }
      const best = collected.reduce((m, c) => Math.max(m, c.score), 0);
      if (best >= 0.9) break;
    }
    const ranked = collected.sort((a, b) => b.score - a.score || (a.rank || 999999) - (b.rank || 999999));
    return { candidates: ranked, queries: usedQueries, error: lastErr ? lastErr.message : null };
  }

  /** Convenience wrapper returning {meta, candidate, confidence, query} for the best candidate. */
  async findMetadata(parsed, { extraQueries = [], minTitleSim = 0.45, minScore = 0.42 } = {}) {
    const { candidates, queries } = await this.searchCandidates(parsed, { extraQueries });
    const best = candidates.find((c) => c.titleSim >= minTitleSim && c.score >= minScore);
    if (!best) return null;
    return { meta: toImdbMeta(best, parsed), candidate: best, confidence: best.score, query: best.query || queries[0] || '' };
  }

  async downloadPoster(url, destPath) {
    if (!url) throw new Error('IMDb 没有可用海报地址');
    if (!/^https?:\/\//i.test(url)) throw new Error('IMDb 海报地址无效');
    const buf = await this.http.request(url, { headers: HEADERS_POSTER, timeoutMs: 25000, responseType: 'buffer' });
    if (!isImageBuffer(buf) || buf.length < 1000) throw new Error(`IMDb 海报下载失败：返回的不是有效图片（${buf.length} 字节）`);
    await atomicWriteFile(destPath, buf);
    this.stats.poster += 1;
    return destPath;
  }
}

module.exports = {
  ImdbClient,
  normalizeImdbItem,
  scoreImdbCandidate,
  buildImdbQueries,
  toImdbMeta,
  smallPosterUrl,
  SOURCE_NOTE,
  HEADERS_SUGGEST,
  HEADERS_POSTER,
};

'use strict';

/**
 * Douban metadata client — domestic direct-access JSON endpoints (no proxy, no API key).
 *  - suggest: https://movie.douban.com/j/subject_suggest?q=...     (Chinese AND English titles; soft rate-limited)
 *  - search : https://m.douban.com/rexxar/api/v2/search/subjects?q=...&type=movie (anonymous random 11-char bid cookie)
 *  - detail : https://m.douban.com/rexxar/api/v2/movie/{id}         (NO apikey parameter!)
 *  - poster : pic.large from detail, downloaded with Referer: https://movie.douban.com/
 *
 * Risk control: requests are spaced 2200~3200ms (min interval + random jitter). On HTTP 403 need_login
 * (code 103) or 429 we do exponential backoff (15s → 35s), rotate bid, retry once; if still blocked we
 * record blockedUntil and throw DoubanBlockedError so the caller can fall back to IMDb instead of killing
 * the rest of the scrape queue.
 */

const path = require('node:path');
const { HttpClient, RateLimiter } = require('./http-client');
const {
  titleSimilarity, clamp, isImageBuffer, atomicWriteFile, atomicWriteJsonSync, readJsonSync, sleep,
} = require('./util');

const UA_DESKTOP = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const UA_MOBILE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const HEADERS_SUGGEST = { 'User-Agent': UA_DESKTOP, Referer: 'https://movie.douban.com/', Accept: 'application/json, text/javascript, */*; q=0.01' };
const HEADERS_REXXAR = { 'User-Agent': UA_MOBILE, Referer: 'https://m.douban.com/', Accept: 'application/json, text/plain, */*' };
const HEADERS_DETAIL = { 'User-Agent': UA_DESKTOP, Referer: 'https://movie.douban.com/', Accept: 'application/json, text/plain, */*' };
const HEADERS_POSTER = {
  'User-Agent': UA_DESKTOP,
  Referer: 'https://movie.douban.com/',
  Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
};

function normalizeSuggestItem(item, query) {
  if (!item || item.id === undefined || item.id === null) return null;
  const type = String(item.type || 'movie').toLowerCase();
  if (type && type !== 'movie' && type !== 'm') return null;
  return {
    source: 'douban',
    id: String(item.id),
    title: String(item.title || '').trim(),
    subTitle: String(item.sub_title || '').trim(),
    year: item.year ? String(item.year) : '',
    rating: null,
    ratingCount: 0,
    coverUrl: item.img || '',
    cardSubtitle: '',
    query: query || '',
  };
}

function normalizeSearchItem(item, query) {
  const t = item && (item.target || item);
  if (!t || t.id === undefined || t.id === null) return null;
  if (item && item.target_type && String(item.target_type).toLowerCase() !== 'movie') return null;
  if (item && item.type_name && !/电影|movie/i.test(String(item.type_name))) return null;
  const rating = t.rating && typeof t.rating === 'object' ? t.rating : {};
  return {
    source: 'douban',
    id: String(t.id),
    title: String(t.title || '').trim(),
    subTitle: '',
    year: t.year ? String(t.year) : '',
    rating: Number.isFinite(Number(rating.value)) && Number(rating.value) > 0 ? Number(rating.value) : null,
    ratingCount: Number(rating.count) || 0,
    coverUrl: t.cover_url || '',
    cardSubtitle: String(t.card_subtitle || '').trim(),
    query: query || '',
  };
}

function normalizeDoubanDetail(d) {
  if (!d || d.id === undefined || d.id === null) throw new Error('豆瓣详情数据无效');
  const rating = d.rating && typeof d.rating === 'object' ? d.rating : {};
  const nameList = (arr) => (Array.isArray(arr) ? arr.map((x) => (typeof x === 'string' ? x : x && x.name)).filter(Boolean) : []);
  const asArray = (v) => (Array.isArray(v) ? v : v ? [String(v)] : []);
  const pic = d.pic && typeof d.pic === 'object' ? d.pic : {};
  return {
    source: 'douban',
    doubanId: String(d.id),
    title: String(d.title || '').trim(),
    originalTitle: String(d.original_title || '').trim(),
    year: d.year ? String(d.year) : '',
    rating: Number.isFinite(Number(rating.value)) && Number(rating.value) > 0 ? Number(rating.value) : 0,
    ratingCount: Number(rating.count) || 0,
    genres: asArray(d.genres),
    directors: nameList(d.directors),
    actors: nameList(d.actors).slice(0, 12),
    pubdate: asArray(d.pubdate).join(' / '),
    countries: asArray(d.countries),
    durations: asArray(d.durations).join(' / '),
    intro: String(d.intro || '').trim(),
    aka: asArray(d.aka),
    languages: asArray(d.languages),
    posterUrl: pic.large || pic.normal || d.cover_url || '',
    posterSmall: pic.normal || '',
    detailUrl: `https://movie.douban.com/subject/${d.id}/`,
    fetchedAt: new Date().toISOString(),
  };
}

function candidateTitleSimilarity(candidate, parsed) {
  const queries = [parsed.cleanTitle, ...(parsed.queries || [])].filter(Boolean);
  const names = [candidate.title, candidate.subTitle, candidate.originalTitle].filter(Boolean);
  let best = 0;
  for (const q of queries) {
    for (const n of names) best = Math.max(best, titleSimilarity(q, n));
  }
  return best;
}

/** Score a candidate against parsed filename info. Returns {score, titleSim, yearScore, popularity}. */
function scoreDoubanCandidate(candidate, parsed) {
  const titleSim = candidateTitleSimilarity(candidate, parsed);
  let yearScore;
  if (parsed.year && candidate.year) {
    const diff = Math.abs(Number(parsed.year) - Number(candidate.year));
    yearScore = diff === 0 ? 1 : diff === 1 ? 0.45 : 0;
  } else {
    yearScore = 0.5;
  }
  const popularity = clamp(Math.log10((candidate.ratingCount || 0) + 1) / 8, 0, 1);
  const score = 0.72 * titleSim + 0.23 * yearScore + 0.05 * popularity;
  return {
    score: Number(score.toFixed(4)),
    titleSim: Number(titleSim.toFixed(4)),
    yearScore,
    popularity,
  };
}

function dedupeCandidates(list) {
  const map = new Map();
  for (const c of list) {
    if (!c || !c.id) continue;
    const prev = map.get(c.id);
    if (!prev) {
      map.set(c.id, { ...c });
      continue;
    }
    // Merge richer fields (rating from rexxar search, alternate title from suggest).
    map.set(c.id, {
      ...prev,
      ...c,
      subTitle: prev.subTitle || c.subTitle || '',
      rating: c.rating != null ? c.rating : prev.rating,
      ratingCount: Math.max(prev.ratingCount || 0, c.ratingCount || 0),
      coverUrl: prev.coverUrl || c.coverUrl || '',
      cardSubtitle: prev.cardSubtitle || c.cardSubtitle || '',
      query: prev.query || c.query || '',
    });
  }
  return Array.from(map.values());
}

function randomBid(randomFn = Math.random) {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let s = '';
  for (let i = 0; i < 11; i += 1) s += chars[Math.floor(randomFn() * chars.length)];
  return s;
}

/** HTTP 403 need_login (code 103) / 429 risk-control detection. */
function isRateLimitError(err) {
  if (!err) return false;
  if (err.doubanBlocked) return true;
  if (err.status === 403 || err.status === 429) return true;
  if (/need_login|["':\s]code["':\s]+103\b/i.test(String(err.message || ''))) return true;
  return false;
}

class DoubanClient {
  /**
   * @param {object} opts
   *  - minIntervalMs: minimum spacing between request starts (default 2200ms)
   *  - jitterMs: extra random 0..jitterMs on top (default 1000ms → 2200~3200ms)
   *  - backoffMs: [firstWait, secondWait] for 403/429 need_login exponential backoff (15s, 35s)
   *  - sleepFn / randomFn / nowFn: injectable for tests
   */
  constructor({
    http = null, minIntervalMs = 2200, jitterMs = undefined, cacheDir = null, fetchImpl = null,
    sleepFn = sleep, randomFn = Math.random, nowFn = () => Date.now(), backoffMs = [15000, 35000],
  } = {}) {
    this.http = http || new HttpClient({ fetchImpl: fetchImpl || undefined });
    this.limiter = new RateLimiter(minIntervalMs, { sleepFn, nowFn });
    this.minIntervalMs = minIntervalMs;
    this.jitterMs = jitterMs === undefined ? (minIntervalMs > 0 ? 1000 : 0) : Math.max(0, Number(jitterMs) || 0);
    this.cacheDir = cacheDir;
    this._sleep = sleepFn;
    this._random = randomFn;
    this._now = nowFn;
    this.backoffMs = Array.isArray(backoffMs) && backoffMs.length ? backoffMs.map(Number) : [15000, 35000];
    this.bid = randomBid(randomFn);
    this.blockedUntil = 0;
    this._blockCount = 0;
    this._lastBlockAt = 0;
    this.lastBlockedError = null;
    this.suggestCooldownUntil = 0;
    this.consecutiveEmptySuggest = 0;
    this.lastSuggestError = null;
    this.stats = { suggest: 0, search: 0, detail: 0, detailCacheHits: 0, poster: 0, blocked: 0, retries: 0 };
  }

  isBlocked() {
    return this._now() < this.blockedUntil;
  }

  get blockedRemainingMs() {
    return Math.max(0, this.blockedUntil - this._now());
  }

  _detailCachePath(id) {
    return this.cacheDir ? path.join(this.cacheDir, 'douban-detail', `${String(id).replace(/[^0-9a-zA-Z_-]/g, '')}.json`) : null;
  }

  _blockedError(cause) {
    const secs = Math.max(1, Math.ceil(this.blockedRemainingMs / 1000));
    const err = new Error(`豆瓣接口触发风控/限流（HTTP ${(cause && cause.status) || 403}），已冷却 ${secs} 秒，可先用 IMDb 兜底`);
    err.name = 'DoubanBlockedError';
    err.code = 'DOUBAN_BLOCKED';
    err.status = (cause && cause.status) || 403;
    err.doubanBlocked = true;
    err.blockedUntil = this.blockedUntil;
    return err;
  }

  _enterBackoff(err) {
    const now = this._now();
    if (now - this._lastBlockAt > 120000) this._blockCount = 0;
    this._lastBlockAt = now;
    const wait = this._blockCount === 0 ? this.backoffMs[0] : this.backoffMs[this.backoffMs.length - 1];
    this._blockCount += 1;
    this.blockedUntil = now + wait;
    this.lastBlockedError = err && err.message ? err.message : String(err);
    this.stats.blocked += 1;
    // Rotate the anonymous bid cookie before retrying.
    this.bid = randomBid(this._random);
    return wait;
  }

  _onRequestSuccess() {
    if (this._now() >= this.blockedUntil) this.blockedUntil = 0;
  }

  async _throttled(fn) {
    if (this.jitterMs > 0) {
      const extra = Math.floor(this._random() * this.jitterMs);
      if (extra > 0) await this._sleep(extra);
    }
    return this.limiter.run(fn);
  }

  /**
   * Rate-limited request with 403 need_login / 429 handling:
   * first block → backoff 15s, rotate bid, retry once; still blocked → 35s cooldown and throw DoubanBlockedError.
   */
  async _requestWithBackoff(url, headersFn, opts = {}) {
    if (this.isBlocked()) throw this._blockedError(null);
    const doReq = () => this._throttled(() => this.http.request(url, { ...opts, headers: headersFn() }));
    try {
      const out = await doReq();
      this._onRequestSuccess();
      return out;
    } catch (err) {
      if (!isRateLimitError(err)) throw err;
      const wait = this._enterBackoff(err);
      await this._sleep(wait);
      this.stats.retries += 1;
      try {
        const out = await doReq();
        this._onRequestSuccess();
        return out;
      } catch (err2) {
        if (!isRateLimitError(err2)) throw err2;
        this._enterBackoff(err2);
        throw this._blockedError(err2);
      }
    }
  }

  async suggest(query) {
    const q = String(query || '').trim();
    if (!q) return [];
    const url = `https://movie.douban.com/j/subject_suggest?q=${encodeURIComponent(q)}`;
    const data = await this._requestWithBackoff(url, () => HEADERS_SUGGEST, { timeoutMs: 15000 });
    this.stats.suggest += 1;
    if (!Array.isArray(data)) return [];
    return data.map((it) => normalizeSuggestItem(it, q)).filter(Boolean);
  }

  async search(query) {
    const q = String(query || '').trim();
    if (!q) return [];
    const url = `https://m.douban.com/rexxar/api/v2/search/subjects?q=${encodeURIComponent(q)}&type=movie`;
    const data = await this._requestWithBackoff(url, () => ({ ...HEADERS_REXXAR, Cookie: `bid=${this.bid}` }), { timeoutMs: 15000 });
    this.stats.search += 1;
    const items = data && data.subjects && Array.isArray(data.subjects.items)
      ? data.subjects.items
      : (data && Array.isArray(data.items) ? data.items : []);
    return items.map((it) => normalizeSearchItem(it, q)).filter(Boolean);
  }

  async getDetail(id, { useCache = true } = {}) {
    const cachePath = this._detailCachePath(id);
    if (useCache && cachePath) {
      const cached = readJsonSync(cachePath, null);
      if (cached && cached.doubanId) {
        this.stats.detailCacheHits += 1;
        return { ...cached, _fromCache: true };
      }
    }
    // NOTE: no apikey query parameter — adding one currently yields HTTP 400 invalid_request_997.
    const url = `https://m.douban.com/rexxar/api/v2/movie/${encodeURIComponent(String(id))}`;
    const data = await this._requestWithBackoff(url, () => ({ ...HEADERS_DETAIL, Cookie: `bid=${this.bid}` }), { timeoutMs: 15000 });
    this.stats.detail += 1;
    const meta = normalizeDoubanDetail(data);
    if (cachePath) {
      try { atomicWriteJsonSync(cachePath, meta); } catch (_) { /* cache write is best-effort */ }
    }
    return meta;
  }

  async downloadPoster(url, destPath) {
    if (!url) throw new Error('影片没有海报地址');
    if (!/^https?:\/\//i.test(url)) throw new Error('海报地址无效');
    const buf = await this.http.request(url, { headers: HEADERS_POSTER, timeoutMs: 25000, responseType: 'buffer' });
    this.stats.poster += 1;
    if (!isImageBuffer(buf) || buf.length < 1000) throw new Error(`海报下载失败：返回的不是有效图片（${buf.length} 字节）`);
    await atomicWriteFile(destPath, buf);
    return destPath;
  }

  /**
   * Search candidate films for a parsed filename.
   * Every query (Chinese AND English) tries subject_suggest first (cheaper, fewer risk-control hits),
   * then rexxar search when suggest is empty / weak. 403 need_login / 429 never kills the rest of the
   * queue: we back off (15s → 35s), rotate bid, retry once, then report { blocked: true } so the caller
   * can fall back to IMDb.
   */
  async searchCandidates(parsed, { extraQueries = [], maxQueries = 3 } = {}) {
    const queries = [];
    for (const q of [...(parsed.queries || []), ...(extraQueries || [])]) {
      const v = String(q || '').trim();
      if (v && !queries.includes(v)) queries.push(v);
    }
    const collected = [];
    const usedQueries = [];
    let blocked = false;
    let blockMessage = null;
    const noteBlock = (err) => {
      blocked = true;
      blockMessage = err && err.message ? err.message : String(err);
    };
    for (const q of queries.slice(0, maxQueries)) {
      if (this.isBlocked()) {
        blocked = true;
        blockMessage = this.lastBlockedError || '豆瓣接口冷却中';
        break;
      }
      usedQueries.push(q);
      let got = [];
      let usedSuggest = false;
      if (this._now() >= this.suggestCooldownUntil) {
        try {
          const s = await this.suggest(q);
          if (s.length) {
            got = s;
            usedSuggest = true;
            this.consecutiveEmptySuggest = 0;
          } else {
            this.consecutiveEmptySuggest += 1;
            if (this.consecutiveEmptySuggest >= 2) this.suggestCooldownUntil = this._now() + 60000;
          }
        } catch (err) {
          this.lastSuggestError = err.message;
          if (isRateLimitError(err)) noteBlock(err);
        }
      }
      if (!got.length && !blocked) {
        try {
          got = await this.search(q);
        } catch (err) {
          if (isRateLimitError(err)) noteBlock(err);
          else if (!collected.length) throw err;
        }
      }
      const hereSim = got.reduce((m, c) => Math.max(m, candidateTitleSimilarity(c, parsed)), 0);
      // Suggest can return only partial results; enrich with rexxar search when the title match is weak.
      if (usedSuggest && got.length && hereSim < 0.55 && !blocked) {
        try {
          const more = await this.search(q);
          got = got.concat(more);
        } catch (err) {
          if (isRateLimitError(err)) noteBlock(err); // keep suggest results
        }
      }
      collected.push(...got);
      if (blocked) break;
      const merged = dedupeCandidates(collected);
      const bestSim = merged.reduce((m, c) => Math.max(m, candidateTitleSimilarity(c, parsed)), 0);
      if (bestSim >= 0.8) break; // strong hit: no need to spend more rate-limited requests
    }
    const deduped = dedupeCandidates(collected);
    const ranked = deduped.map((c) => ({ ...c, ...scoreDoubanCandidate(c, parsed) }));
    ranked.sort((a, b) => b.score - a.score || (b.ratingCount || 0) - (a.ratingCount || 0));
    return {
      candidates: ranked,
      queries: usedQueries,
      blocked,
      blockedUntil: blocked ? this.blockedUntil : 0,
      blockMessage,
    };
  }

  /** Manual rematch search: returns a broad candidate list for a user-entered query. */
  async rematchSearch(query) {
    const q = String(query || '').trim();
    if (!q) return [];
    const all = [];
    if (!this.isBlocked() && this._now() >= this.suggestCooldownUntil) {
      try {
        const s = await this.suggest(q);
        if (s.length) this.consecutiveEmptySuggest = 0;
        else this.consecutiveEmptySuggest += 1;
        all.push(...s);
      } catch (err) { this.lastSuggestError = err.message; }
    }
    try {
      const r = await this.search(q);
      all.push(...r);
    } catch (err) {
      if (!all.length) throw err;
    }
    const merged = dedupeCandidates(all);
    merged.sort((a, b) => {
      const sa = candidateTitleSimilarity(a, { cleanTitle: q, queries: [q] });
      const sb = candidateTitleSimilarity(b, { cleanTitle: q, queries: [q] });
      if (Math.abs(sa - sb) > 0.08) return sb - sa;
      return (b.ratingCount || 0) - (a.ratingCount || 0);
    });
    return merged.slice(0, 20);
  }
}

module.exports = {
  DoubanClient,
  normalizeSuggestItem,
  normalizeSearchItem,
  normalizeDoubanDetail,
  candidateTitleSimilarity,
  scoreDoubanCandidate,
  dedupeCandidates,
  randomBid,
  isRateLimitError,
  HEADERS_POSTER,
  HEADERS_DETAIL,
};

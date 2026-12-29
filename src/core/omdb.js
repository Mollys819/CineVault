'use strict';

/**
 * OMDb API metadata provider (https://www.omdbapi.com/).
 * Requires user's own API key (BYOK). Data licensed under CC BY-NC 4.0 (attribution shown in Settings/About).
 */

const { HttpClient } = require('./http-client');
const { titleSimilarity, isImageBuffer, atomicWriteFile } = require('./util');

const DEFAULT_BASE = 'https://www.omdbapi.com/';

function parseOmdbYear(str) {
  const m = String(str || '').match(/\d{4}/);
  return m ? m[0] : '';
}

function splitList(str) {
  const s = String(str || '').trim();
  if (!s || s === 'N/A') return [];
  return s.split(',').map((x) => x.trim()).filter(Boolean);
}

class OmdbClient {
  constructor(opts = {}) {
    this.apiKey = String(opts.apiKey || '').trim();
    this.baseUrl = String(opts.baseUrl || DEFAULT_BASE);
    this.timeoutMs = opts.timeoutMs || 10000;
    this.http = opts.http || new HttpClient({ fetchImpl: opts.fetchImpl || undefined, defaultTimeoutMs: this.timeoutMs });
    this.stats = { search: 0, detail: 0, poster: 0 };
  }

  get configured() { return Boolean(this.apiKey); }

  _url(params) {
    const u = new URL(this.baseUrl);
    u.searchParams.set('apikey', this.apiKey);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
    }
    return u.toString();
  }

  async search(query, { year = null } = {}) {
    if (!this.configured) return [];
    const q = String(query || '').trim();
    if (!q) return [];
    const params = { s: q };
    if (year) params.y = year;
    const data = await this.http.request(this._url(params), { timeoutMs: this.timeoutMs, responseType: 'json' });
    this.stats.search += 1;
    if (!data || data.Response === 'False' || !Array.isArray(data.Search)) return [];
    return data.Search.slice(0, 12).map((item) => ({
      source: 'omdb',
      id: item.imdbID,
      imdbId: item.imdbID,
      title: item.Title || '',
      subTitle: item.Title || '',
      originalTitle: item.Title || '',
      year: parseOmdbYear(item.Year),
      type: item.Type === 'series' ? 'tv' : 'movie',
      coverUrl: item.Poster && item.Poster !== 'N/A' ? item.Poster : '',
      posterUrl: item.Poster && item.Poster !== 'N/A' ? item.Poster : '',
      rating: null,
      cardSubtitle: item.Year || '',
      query: q,
    }));
  }

  async getDetail(imdbId) {
    if (!this.configured || !imdbId) throw new Error('未配置 OMDb API Key 或缺少 IMDb ID');
    const d = await this.http.request(this._url({ i: imdbId, plot: 'full' }), { timeoutMs: this.timeoutMs, responseType: 'json' });
    this.stats.detail += 1;
    if (!d || d.Response === 'False' || !d.Title) throw new Error(d?.Error || 'OMDb 详情无效');
    const ratingNum = d.imdbRating && d.imdbRating !== 'N/A' ? Number(d.imdbRating) : 0;
    const votesNum = d.imdbVotes && d.imdbVotes !== 'N/A' ? Number(String(d.imdbVotes).replace(/,/g, '')) || 0 : 0;
    const posterUrl = d.Poster && d.Poster !== 'N/A' ? d.Poster : '';
    return {
      source: 'omdb',
      imdbId: d.imdbID || imdbId,
      title: d.Title,
      originalTitle: d.Title,
      year: parseOmdbYear(d.Year),
      rating: Number.isFinite(ratingNum) ? ratingNum : 0,
      ratingCount: votesNum,
      genres: splitList(d.Genre),
      directors: splitList(d.Director),
      actors: splitList(d.Actors),
      pubdate: d.Released && d.Released !== 'N/A' ? d.Released : '',
      countries: splitList(d.Country),
      durations: d.Runtime && d.Runtime !== 'N/A' ? [d.Runtime] : [],
      intro: d.Plot && d.Plot !== 'N/A' ? d.Plot : '',
      aka: [],
      languages: splitList(d.Language),
      posterUrl,
      posterSmall: posterUrl,
      detailUrl: d.imdbID ? `https://www.imdb.com/title/${d.imdbID}/` : '',
      fetchedAt: new Date().toISOString(),
    };
  }

  async findMetadata(parsed, { extraQueries = [], imdbId = null } = {}) {
    if (!this.configured) throw new Error('未配置 OMDb API Key');
    if (imdbId && /^tt\d+$/i.test(String(imdbId))) {
      const meta = await this.getDetail(imdbId);
      return { meta, candidate: { id: meta.imdbId, title: meta.title }, confidence: 1, query: imdbId };
    }
    const queries = [...(parsed.queries || []), ...extraQueries, parsed.cleanTitle].filter(Boolean);
    const year = parsed.year ? Number(parsed.year) : null;
    for (const q of queries.slice(0, 3)) {
      let items = await this.search(q, { year }).catch(() => []);
      if (!items.length && year) items = await this.search(q).catch(() => []);
      if (!items.length) continue;
      let best = null;
      let bestScore = -1;
      for (const item of items) {
        let score = titleSimilarity(q, item.title);
        if (year && item.year) {
          const diff = Math.abs(year - Number(item.year));
          if (diff === 0) score += 0.28;
          else if (diff === 1) score += 0.12;
          else if (diff >= 4) score -= 0.2;
        }
        if (item.posterUrl) score += 0.04;
        if (score > bestScore) { bestScore = score; best = item; }
      }
      if (best && bestScore >= 0.35) {
        const meta = await this.getDetail(best.imdbId);
        return { meta, candidate: best, confidence: Number(Math.min(1, bestScore).toFixed(3)), query: q };
      }
    }
    throw new Error('OMDb 未找到匹配影片');
  }

  async downloadPoster(url, destPath) {
    if (!url || url === 'N/A') throw new Error('影片没有海报地址');
    const buf = await this.http.request(url, { headers: { Accept: 'image/*,*/*;q=0.8' }, timeoutMs: Math.max(this.timeoutMs, 15000), responseType: 'buffer' });
    this.stats.poster += 1;
    if (!isImageBuffer(buf) || buf.length < 1000) throw new Error('OMDb 海报下载失败：返回不是有效图片');
    await atomicWriteFile(destPath, buf);
    return destPath;
  }

  async testConnection() {
    if (!this.configured) return { ok: false, error: '未配置 OMDb API Key' };
    const t0 = Date.now();
    try {
      const data = await this.http.request(this._url({ i: 'tt0111161' }), { timeoutMs: this.timeoutMs, responseType: 'json' });
      const latencyMs = Date.now() - t0;
      if (!data || data.Response === 'False') return { ok: false, latencyMs, error: data?.Error || 'OMDb 鉴权失败' };
      return { ok: true, latencyMs, sample: data.Title || 'OK' };
    } catch (e) {
      return { ok: false, latencyMs: Date.now() - t0, error: e.message };
    }
  }
}

module.exports = { OmdbClient };

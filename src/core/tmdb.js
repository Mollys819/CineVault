'use strict';

/** Optional TMDB fallback using the domestically reachable api.tmdb.org / image.tmdb.org hosts. */

const { HttpClient } = require('./http-client');
const { titleSimilarity, isImageBuffer, atomicWriteFile, clamp, hasCjk } = require('./util');
const { scoreDoubanCandidate } = require('./douban');

const BASE = 'https://api.tmdb.org/3';
const IMG_BASE = 'https://image.tmdb.org/t/p/w500';

function normalizeTmdbLang(lang) {
  const s = String(lang || '').trim();
  if (!s || s === 'auto') return 'zh-CN';
  if (s === 'en') return 'en-US';
  if (s === 'ja') return 'ja-JP';
  if (s === 'ko') return 'ko-KR';
  return s;
}

class TmdbClient {
  constructor({ http = null, apiKey = '', language = 'zh-CN', timeoutMs = 12000, fetchImpl = null } = {}) {
    this.http = http || new HttpClient({ fetchImpl: fetchImpl || undefined });
    this.apiKey = String(apiKey || '').trim();
    this.language = normalizeTmdbLang(language);
    this.timeoutMs = timeoutMs || 12000;
    this.stats = { search: 0, detail: 0, poster: 0 };
  }

  get configured() { return Boolean(this.apiKey); }

  _params(extra) {
    return new URLSearchParams({ api_key: this.apiKey, language: this.language || 'zh-CN', ...extra }).toString();
  }

  async testConnection() {
    if (!this.apiKey) return { ok: false, error: '未配置 TMDB API Key' };
    const t0 = Date.now();
    try {
      const url = `${BASE}/configuration?${this._params({})}`;
      const data = await this.http.request(url, { headers: { Accept: 'application/json' }, timeoutMs: this.timeoutMs });
      return { ok: Boolean(data && data.images), latencyMs: Date.now() - t0, sample: 'OK' };
    } catch (e) {
      return { ok: false, latencyMs: Date.now() - t0, error: e.message };
    }
  }

  async search(query) {
    if (!this.apiKey) return [];
    const url = `${BASE}/search/movie?${this._params({ query: String(query || '').trim(), include_adult: 'false' })}`;
    const data = await this.http.request(url, { headers: { Accept: 'application/json' }, timeoutMs: this.timeoutMs });
    this.stats.search += 1;
    return (data.results || []).map((r) => ({
      source: 'tmdb',
      id: String(r.id),
      title: String(r.title || r.original_title || '').trim(),
      subTitle: String(r.original_title || '').trim(),
      year: r.release_date ? String(r.release_date).slice(0, 4) : '',
      rating: Number(r.vote_average) > 0 ? Number(Number(r.vote_average).toFixed(1)) : null,
      ratingCount: Number(r.vote_count) || 0,
      coverUrl: r.poster_path ? `${IMG_BASE}${r.poster_path}` : '',
      cardSubtitle: '',
      query,
    }));
  }

  async getDetail(id) {
    if (!this.apiKey) throw new Error('未配置 TMDB API Key');
    const url = `${BASE}/movie/${encodeURIComponent(String(id))}?${this._params({ append_to_response: 'credits' })}`;
    const d = await this.http.request(url, { headers: { Accept: 'application/json' }, timeoutMs: this.timeoutMs });
    this.stats.detail += 1;
    if (!d || d.id === undefined) throw new Error('TMDB 详情数据无效');
    const crew = (d.credits && Array.isArray(d.credits.crew)) ? d.credits.crew : [];
    const cast = (d.credits && Array.isArray(d.credits.cast)) ? d.credits.cast : [];
    return {
      source: 'tmdb',
      tmdbId: String(d.id),
      title: String(d.title || d.original_title || '').trim(),
      originalTitle: String(d.original_title || '').trim(),
      year: d.release_date ? String(d.release_date).slice(0, 4) : '',
      rating: Number(d.vote_average) > 0 ? Number(Number(d.vote_average).toFixed(1)) : 0,
      ratingCount: Number(d.vote_count) || 0,
      genres: (d.genres || []).map((g) => g.name).filter(Boolean),
      directors: crew.filter((c) => c.job === 'Director').map((c) => c.name).filter(Boolean),
      actors: cast.slice(0, 12).map((c) => c.name).filter(Boolean),
      pubdate: d.release_date || '',
      countries: (d.production_countries || []).map((c) => c.name).filter(Boolean),
      durations: d.runtime ? [`${d.runtime}分钟`] : [],
      intro: String(d.overview || '').trim(),
      aka: [d.tagline, d.original_title].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i),
      languages: (d.spoken_languages || []).map((l) => l.name).filter(Boolean),
      posterUrl: d.poster_path ? `${IMG_BASE}${d.poster_path}` : '',
      posterSmall: d.poster_path ? `https://image.tmdb.org/t/p/w185${d.poster_path}` : '',
      detailUrl: `https://www.themoviedb.org/movie/${d.id}`,
      fetchedAt: new Date().toISOString(),
    };
  }

  async downloadPoster(url, destPath) {
    if (!url) throw new Error('影片没有海报地址');
    const buf = await this.http.request(url, { headers: { Accept: 'image/*,*/*;q=0.8' }, timeoutMs: 25000, responseType: 'buffer' });
    this.stats.poster += 1;
    if (!isImageBuffer(buf) || buf.length < 1000) throw new Error('海报下载失败：返回的不是有效图片');
    await atomicWriteFile(destPath, buf);
    return destPath;
  }

  async findMetadata(parsed, { extraQueries = [] } = {}) {
    if (!this.apiKey) throw new Error('未配置 TMDB API Key');
    const query = [...(parsed.queries || []), ...extraQueries, parsed.cleanTitle].filter(Boolean)[0];
    const results = await this.search(query);
    const ranked = results.map((c) => ({ ...c, ...scoreDoubanCandidate(c, parsed) })).sort((a, b) => b.score - a.score);
    if (!ranked.length || ranked[0].score < 0.42) throw new Error('TMDB 未找到足够匹配的影片');
    const detail = await this.getDetail(ranked[0].id);
    return { meta: detail, candidate: ranked[0], confidence: ranked[0].score, query };
  }
}

module.exports = { TmdbClient, normalizeTmdbLang };

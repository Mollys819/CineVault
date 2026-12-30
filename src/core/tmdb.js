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
  constructor({ http = null, apiKey = '', language = 'zh-CN', timeoutMs = 12000, fetchImpl = null, baseUrl = '', imageBase = '' } = {}) {
    this.http = http || new HttpClient({ fetchImpl: fetchImpl || undefined });
    this.apiKey = String(apiKey || '').trim();
    this.language = normalizeTmdbLang(language);
    this.timeoutMs = timeoutMs || 12000;
    this.baseUrl = String(baseUrl || BASE).replace(/\/+$/, '');
    this.imageBase = String(imageBase || IMG_BASE).replace(/\/+$/, '');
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
      const url = `${this.baseUrl}/configuration?${this._params({})}`;
      const data = await this.http.request(url, { headers: { Accept: 'application/json' }, timeoutMs: this.timeoutMs });
      return { ok: Boolean(data && data.images), latencyMs: Date.now() - t0, sample: 'OK' };
    } catch (e) {
      return { ok: false, latencyMs: Date.now() - t0, error: e.message };
    }
  }

  async search(query, { mediaType = 'movie' } = {}) {
    if (!this.apiKey) return [];
    const kind = mediaType === 'tv' ? 'tv' : 'movie';
    const url = `${this.baseUrl}/search/${kind}?${this._params({ query: String(query || '').trim(), include_adult: 'false' })}`;
    const data = await this.http.request(url, { headers: { Accept: 'application/json' }, timeoutMs: this.timeoutMs });
    this.stats.search += 1;
    return (data.results || []).map((r) => {
      const title = kind === 'tv'
        ? String(r.name || r.original_name || '').trim()
        : String(r.title || r.original_title || '').trim();
      const orig = kind === 'tv'
        ? String(r.original_name || '').trim()
        : String(r.original_title || '').trim();
      const dateStr = kind === 'tv' ? r.first_air_date : r.release_date;
      return {
        source: 'tmdb',
        mediaType: kind,
        id: String(r.id),
        title,
        subTitle: orig,
        year: dateStr ? String(dateStr).slice(0, 4) : '',
        rating: Number(r.vote_average) > 0 ? Number(Number(r.vote_average).toFixed(1)) : null,
        ratingCount: Number(r.vote_count) || 0,
        coverUrl: r.poster_path ? `${this.imageBase}${r.poster_path}` : '',
        cardSubtitle: kind === 'tv' ? 'TV' : '',
        query,
      };
    });
  }

  async searchTv(query) {
    return this.search(query, { mediaType: 'tv' });
  }

  async getDetail(id, { mediaType = 'movie' } = {}) {
    if (!this.apiKey) throw new Error('未配置 TMDB API Key');
    const kind = mediaType === 'tv' ? 'tv' : 'movie';
    const url = `${this.baseUrl}/${kind}/${encodeURIComponent(String(id))}?${this._params({ append_to_response: 'credits' })}`;
    const d = await this.http.request(url, { headers: { Accept: 'application/json' }, timeoutMs: this.timeoutMs });
    this.stats.detail += 1;
    if (!d || d.id === undefined) throw new Error('TMDB 详情数据无效');
    const crew = (d.credits && Array.isArray(d.credits.crew)) ? d.credits.crew : [];
    const cast = (d.credits && Array.isArray(d.credits.cast)) ? d.credits.cast : [];
    const title = kind === 'tv'
      ? String(d.name || d.original_name || '').trim()
      : String(d.title || d.original_title || '').trim();
    const originalTitle = kind === 'tv'
      ? String(d.original_name || '').trim()
      : String(d.original_title || '').trim();
    const dateStr = kind === 'tv' ? (d.first_air_date || '') : (d.release_date || '');
    const directors = kind === 'tv'
      ? ((Array.isArray(d.created_by) && d.created_by.length ? d.created_by : crew.filter((c) => c.job === 'Director')).map((c) => c.name).filter(Boolean))
      : crew.filter((c) => c.job === 'Director').map((c) => c.name).filter(Boolean);
    const epRuntime = Array.isArray(d.episode_run_time) && d.episode_run_time.length ? d.episode_run_time[0] : 0;
    const durations = kind === 'tv'
      ? (epRuntime ? [`单集${epRuntime}分钟`] : (d.number_of_episodes ? [`共${d.number_of_episodes}集`] : []))
      : (d.runtime ? [`${d.runtime}分钟`] : []);
    return {
      source: 'tmdb',
      mediaType: kind,
      tmdbId: String(d.id),
      title,
      originalTitle,
      year: dateStr ? String(dateStr).slice(0, 4) : '',
      rating: Number(d.vote_average) > 0 ? Number(Number(d.vote_average).toFixed(1)) : 0,
      ratingCount: Number(d.vote_count) || 0,
      genres: (d.genres || []).map((g) => g.name).filter(Boolean),
      directors,
      actors: cast.slice(0, 12).map((c) => c.name).filter(Boolean),
      pubdate: dateStr,
      countries: (d.production_countries || []).map((c) => c.name).filter(Boolean),
      durations,
      intro: String(d.overview || '').trim(),
      aka: [d.tagline, originalTitle].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i),
      languages: (d.spoken_languages || []).map((l) => l.name).filter(Boolean),
      posterUrl: d.poster_path ? `${this.imageBase}${d.poster_path}` : '',
      posterSmall: d.poster_path ? `https://image.tmdb.org/t/p/w185${d.poster_path}` : '',
      detailUrl: `https://www.themoviedb.org/${kind}/${d.id}`,
      numberOfSeasons: kind === 'tv' ? (Number(d.number_of_seasons) || null) : null,
      numberOfEpisodes: kind === 'tv' ? (Number(d.number_of_episodes) || null) : null,
      fetchedAt: new Date().toISOString(),
    };
  }

  async getTvDetail(id) {
    return this.getDetail(id, { mediaType: 'tv' });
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
    const query = [...(parsed.queries || []), ...extraQueries, parsed.seriesTitle, parsed.cleanTitle].filter(Boolean)[0];
    const primaryKind = parsed && parsed.isSeries ? 'tv' : 'movie';
    let results = await this.search(query, { mediaType: primaryKind });
    let ranked = results.map((c) => ({ ...c, ...scoreDoubanCandidate(c, parsed) })).sort((a, b) => b.score - a.score);
    let chosenKind = primaryKind;
    if ((!ranked.length || ranked[0].score < 0.42) && primaryKind === 'tv') {
      // Fallback to movie search if TV search had no match (e.g., miniseries listed as movie)
      const fallbackResults = await this.search(query, { mediaType: 'movie' });
      const fallbackRanked = fallbackResults.map((c) => ({ ...c, ...scoreDoubanCandidate(c, parsed) })).sort((a, b) => b.score - a.score);
      if (fallbackRanked.length && fallbackRanked[0].score >= 0.42) {
        ranked = fallbackRanked;
        chosenKind = 'movie';
      }
    }
    if (!ranked.length || ranked[0].score < 0.42) throw new Error('TMDB 未找到足够匹配的影片');
    const detail = await this.getDetail(ranked[0].id, { mediaType: chosenKind });
    return { meta: detail, candidate: ranked[0], confidence: ranked[0].score, query };
  }
}

module.exports = { TmdbClient, normalizeTmdbLang };

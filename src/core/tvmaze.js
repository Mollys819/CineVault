'use strict';

/**
 * TVmaze metadata provider (https://api.tvmaze.com).
 * Free, no API key required. Respects 20 req / 10s rate limit via RateLimiter (520ms spacing).
 * Data licensed under CC BY-SA (attribution shown in Settings/About).
 */

const { HttpClient, RateLimiter } = require('./http-client');
const { titleSimilarity, isImageBuffer, atomicWriteFile } = require('./util');

const DEFAULT_BASE = 'https://api.tvmaze.com';

function stripHtml(html) {
  return String(html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function parseYear(dateStr) {
  const m = String(dateStr || '').match(/^(\d{4})/);
  return m ? m[1] : '';
}

class TvmazeClient {
  constructor(opts = {}) {
    this.baseUrl = String(opts.baseUrl || DEFAULT_BASE).replace(/\/$/, '');
    this.timeoutMs = opts.timeoutMs || 10000;
    this.http = opts.http || new HttpClient({ fetchImpl: opts.fetchImpl || undefined, defaultTimeoutMs: this.timeoutMs });
    // TVmaze rate limit: at least 20 calls / 10s -> >= 520ms spacing
    this.limiter = opts.limiter || new RateLimiter(opts.minIntervalMs !== undefined ? opts.minIntervalMs : 520);
    this.stats = { search: 0, detail: 0, poster: 0 };
  }

  get configured() { return true; }

  _normalizeShow(show, query = '') {
    if (!show || !show.name) return null;
    const posterUrl = show.image ? (show.image.original || show.image.medium || '') : '';
    const country = show.network?.country?.name || show.webChannel?.country?.name || null;
    const runtime = show.averageRuntime || show.runtime || null;
    return {
      source: 'tvmaze',
      id: String(show.id),
      tvmazeId: String(show.id),
      imdbId: show.externals?.imdb || '',
      title: show.name,
      subTitle: show.name,
      originalTitle: show.name,
      year: parseYear(show.premiered),
      rating: show.rating && typeof show.rating.average === 'number' ? show.rating.average : 0,
      ratingCount: 0,
      genres: Array.isArray(show.genres) ? show.genres : [],
      directors: [],
      actors: [],
      pubdate: show.premiered || '',
      countries: country ? [country] : [],
      durations: runtime ? [`${runtime}分钟`] : [],
      intro: stripHtml(show.summary),
      aka: [],
      languages: show.language ? [show.language] : [],
      coverUrl: posterUrl,
      posterUrl,
      posterSmall: show.image?.medium || posterUrl,
      detailUrl: show.url || `https://www.tvmaze.com/shows/${show.id}`,
      cardSubtitle: [parseYear(show.premiered), ...(show.genres || []).slice(0, 2)].filter(Boolean).join(' / '),
      query,
      fetchedAt: new Date().toISOString(),
    };
  }

  async search(query) {
    const q = String(query || '').trim();
    if (!q) return [];
    const rows = await this.limiter.run(() =>
      this.http.request(`${this.baseUrl}/search/shows?q=${encodeURIComponent(q)}`, { timeoutMs: this.timeoutMs, responseType: 'json' }));
    this.stats.search += 1;
    if (!Array.isArray(rows)) return [];
    return rows.slice(0, 10).map((r) => this._normalizeShow(r.show, q)).filter(Boolean);
  }

  async getDetail(id) {
    if (!id) throw new Error('缺少 TVmaze Show ID');
    const show = await this.limiter.run(() =>
      this.http.request(`${this.baseUrl}/shows/${encodeURIComponent(id)}?embed=cast`, { timeoutMs: this.timeoutMs, responseType: 'json' }));
    this.stats.detail += 1;
    const norm = this._normalizeShow(show);
    if (!norm) throw new Error('TVmaze 详情无效');
    const castRows = show._embedded?.cast;
    if (Array.isArray(castRows)) {
      norm.actors = castRows.slice(0, 10).map((c) => c.person?.name).filter(Boolean);
    }
    return norm;
  }

  async findMetadata(parsed, { extraQueries = [] } = {}) {
    const queries = [...(parsed.queries || []), ...extraQueries, parsed.cleanTitle].filter(Boolean);
    const year = parsed.year ? Number(parsed.year) : null;
    for (const q of queries.slice(0, 2)) {
      const items = await this.search(q).catch(() => []);
      if (!items.length) continue;
      let best = null;
      let bestScore = -1;
      for (const item of items) {
        let score = titleSimilarity(q, item.title);
        if (year && item.year) {
          const diff = Math.abs(year - Number(item.year));
          if (diff === 0) score += 0.25;
          else if (diff === 1) score += 0.1;
          else if (diff === 2) score -= 0.15;
          else score -= 0.7;
        }
        if (item.posterUrl) score += 0.04;
        if (score > bestScore) { bestScore = score; best = item; }
      }
      if (best && bestScore >= 0.5) {
        const meta = await this.getDetail(best.id).catch(() => best);
        return { meta, candidate: best, confidence: Number(Math.min(1, bestScore).toFixed(3)), query: q };
      }
    }
    throw new Error('TVmaze 未找到匹配剧集');
  }

  async downloadPoster(url, destPath) {
    if (!url) throw new Error('影片没有海报地址');
    const buf = await this.http.request(url, { headers: { Accept: 'image/*,*/*;q=0.8' }, timeoutMs: Math.max(this.timeoutMs, 15000), responseType: 'buffer' });
    this.stats.poster += 1;
    if (!isImageBuffer(buf) || buf.length < 1000) throw new Error('TVmaze 海报下载失败');
    await atomicWriteFile(destPath, buf);
    return destPath;
  }

  async testConnection() {
    const t0 = Date.now();
    try {
      const rows = await this.limiter.run(() =>
        this.http.request(`${this.baseUrl}/search/shows?q=breaking+bad`, { timeoutMs: this.timeoutMs, responseType: 'json' }));
      const latencyMs = Date.now() - t0;
      return { ok: Array.isArray(rows), latencyMs, sample: rows?.[0]?.show?.name || 'OK' };
    } catch (e) {
      return { ok: false, latencyMs: Date.now() - t0, error: e.message };
    }
  }
}

module.exports = { TvmazeClient };

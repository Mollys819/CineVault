'use strict';

/**
 * SubSource API subtitle provider (https://api.subsource.net/api/v1).
 *  - Requires user's own API key via `X-API-Key` header (BYOK).
 *  - Two-step lookup: search movie -> fetch subtitles -> download (supports safe ZIP extraction).
 */

const { HttpClient } = require('./http-client');
const { isZipBuffer, pickBestSubtitleFromZip } = require('./zip-safe');
const { normalizeTargetLang, scoreLanguageForTarget } = require('./subtitle-lang');

const DEFAULT_BASE = 'https://api.subsource.net/api/v1';

function mapTargetLangToSubSource(targetLang) {
  const t = normalizeTargetLang(targetLang);
  if (t === 'zh-CN') return 'chinese_simplified';
  if (t === 'zh-TW') return 'chinese_traditional';
  if (t === 'en') return 'english';
  if (t === 'ja') return 'japanese';
  if (t === 'ko') return 'korean';
  return '';
}

class SubSourceClient {
  constructor(opts = {}) {
    this.apiKey = String(opts.apiKey || '').trim();
    this.baseUrl = String(opts.baseUrl || DEFAULT_BASE).replace(/\/$/, '');
    this.timeoutMs = opts.timeoutMs || 12000;
    this.http = opts.http || new HttpClient({ fetchImpl: opts.fetchImpl || undefined, defaultTimeoutMs: this.timeoutMs });
    this.stats = { search: 0, download: 0 };
  }

  get configured() { return Boolean(this.apiKey); }

  _headers() {
    return {
      'X-API-Key': this.apiKey,
      Accept: 'application/json',
      'User-Agent': 'CineVault v1.2.0',
    };
  }

  async search({ query = '', queries = [], imdbId = null, year = null, targetLang = 'zh-CN', anyLang = false } = {}) {
    if (!this.configured) return { candidates: [], queries: [] };
    const q = String(query || (Array.isArray(queries) ? queries.find(Boolean) : '') || '').trim();
    const searchUrl = new URL(`${this.baseUrl}/movies/search`);
    if (imdbId) {
      searchUrl.searchParams.set('searchType', 'imdb');
      searchUrl.searchParams.set('imdb', String(imdbId));
    } else if (q) {
      searchUrl.searchParams.set('searchType', 'text');
      searchUrl.searchParams.set('q', q);
      if (year) searchUrl.searchParams.set('year', String(year));
    } else {
      return { candidates: [], queries: [] };
    }

    const mData = await this.http.request(searchUrl.toString(), { headers: this._headers(), timeoutMs: this.timeoutMs, responseType: 'json' });
    this.stats.search += 1;
    const movies = Array.isArray(mData?.data) ? mData.data : (Array.isArray(mData?.results) ? mData.results : []);
    if (!movies.length) return { candidates: [], queries: [q || imdbId].filter(Boolean) };
    const movieId = movies[0].movieId || movies[0].id;
    if (!movieId) return { candidates: [], queries: [q || imdbId].filter(Boolean) };

    const subUrl = new URL(`${this.baseUrl}/subtitles`);
    subUrl.searchParams.set('movieId', String(movieId));
    const lang = anyLang ? '' : mapTargetLangToSubSource(targetLang);
    if (lang) subUrl.searchParams.set('language', lang);
    subUrl.searchParams.set('limit', '20');

    const sData = await this.http.request(subUrl.toString(), { headers: this._headers(), timeoutMs: this.timeoutMs, responseType: 'json' });
    const rows = Array.isArray(sData?.data) ? sData.data : (Array.isArray(sData?.subtitles) ? sData.subtitles : []);
    const out = [];
    for (const s of rows) {
      const subId = s.subtitleId || s.id;
      if (!subId) continue;
      const rel = Array.isArray(s.releaseInfo) ? s.releaseInfo.join(' ') : String(s.releaseInfo || s.releaseName || s.name || '');
      const langStr = String(s.language || '').trim();
      const score = 68 + scoreLanguageForTarget([langStr], rel, targetLang) + Math.min(25, Math.floor((Number(s.downloads) || 0) / 300));
      out.push({
        key: `subsource:${subId}`,
        provider: 'subsource',
        source: 'subsource',
        subtitleId: subId,
        name: rel || `subsource-${subId}.srt`,
        simpleName: rel || `subsource-${subId}.srt`,
        label: rel || `subsource-${subId}.srt`,
        ext: 'srt',
        languages: langStr ? [langStr] : [],
        languageText: langStr || '未标注语言',
        durationSec: 0,
        hashMatch: false,
        url: `${this.baseUrl}/subtitles/${encodeURIComponent(subId)}/download`,
        score,
        query: q || imdbId || '',
        meta: { hearingImpaired: Boolean(s.hearingImpaired), downloads: Number(s.downloads) || 0 },
      });
    }
    out.sort((a, b) => b.score - a.score);
    return { candidates: out.slice(0, 20), queries: [q || imdbId].filter(Boolean) };
  }

  async download(candidate, { targetLang = 'zh-CN' } = {}) {
    if (!this.configured) throw new Error('未配置 SubSource API Key');
    const url = candidate?.url || (candidate?.subtitleId ? `${this.baseUrl}/subtitles/${encodeURIComponent(candidate.subtitleId)}/download` : null);
    if (!url) throw new Error('缺少 SubSource 下载地址');

    const buf = await this.http.request(url, { headers: this._headers(), timeoutMs: Math.max(this.timeoutMs, 15000), responseType: 'buffer' });
    this.stats.download += 1;
    if (!Buffer.isBuffer(buf) || buf.length < 20) throw new Error('SubSource 下载内容为空');
    if (buf[0] === 0x7b) {
      let json = null;
      try { json = JSON.parse(buf.toString('utf8')); } catch (_) { /* not json */ }
      const dl = json?.downloadUrl || json?.url || json?.data?.downloadUrl;
      if (dl) {
        const fileBuf = await this.http.request(dl, { timeoutMs: Math.max(this.timeoutMs, 15000), responseType: 'buffer' });
        if (isZipBuffer(fileBuf)) {
          const picked = pickBestSubtitleFromZip(fileBuf, { targetLang });
          if (!picked) throw new Error('SubSource 压缩包内无可用字幕');
          return { buffer: picked.buffer, ext: picked.ext, filename: picked.name };
        }
        return { buffer: fileBuf, ext: `.${String(candidate.ext || 'srt').replace(/^\./, '')}`, filename: candidate.name || 'subsource.srt' };
      }
    }
    if (isZipBuffer(buf)) {
      const picked = pickBestSubtitleFromZip(buf, { targetLang });
      if (!picked) throw new Error('SubSource 压缩包内无可用字幕');
      return { buffer: picked.buffer, ext: picked.ext, filename: picked.name };
    }
    return { buffer: buf, ext: `.${String(candidate.ext || 'srt').replace(/^\./, '')}`, filename: candidate.name || 'subsource.srt' };
  }

  async testConnection() {
    if (!this.configured) return { ok: false, error: '未配置 SubSource API Key' };
    const t0 = Date.now();
    try {
      const data = await this.http.request(`${this.baseUrl}/movies/search?searchType=imdb&imdb=tt0111161`, {
        headers: this._headers(),
        timeoutMs: this.timeoutMs,
        responseType: 'json',
      });
      const latencyMs = Date.now() - t0;
      return { ok: Boolean(data && (data.success !== false)), latencyMs, sample: 'OK' };
    } catch (e) {
      return { ok: false, latencyMs: Date.now() - t0, error: e.message };
    }
  }
}

module.exports = { SubSourceClient, mapTargetLangToSubSource };

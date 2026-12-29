'use strict';

/**
 * Subdl API subtitle provider (https://api.subdl.com/api/v1/subtitles).
 *  - Requires user's own API key (BYOK).
 *  - Downloads ZIP archives from https://dl.subdl.com<url> and safely extracts subtitles using zip-safe.
 */

const { HttpClient } = require('./http-client');
const { isZipBuffer, pickBestSubtitleFromZip } = require('./zip-safe');
const { normalizeTargetLang, scoreLanguageForTarget } = require('./subtitle-lang');

const DEFAULT_API_BASE = 'https://api.subdl.com/api/v1/subtitles';
const DEFAULT_DL_BASE = 'https://dl.subdl.com';

function mapTargetLangToSubdl(targetLang) {
  const t = normalizeTargetLang(targetLang);
  if (t === 'zh-CN' || t === 'zh-TW') return 'ZH';
  if (t === 'en') return 'EN';
  if (t === 'ja') return 'JA';
  if (t === 'ko') return 'KO';
  return '';
}

class SubdlClient {
  constructor(opts = {}) {
    this.apiKey = String(opts.apiKey || '').trim();
    this.apiBase = String(opts.apiBase || DEFAULT_API_BASE);
    this.dlBase = String(opts.dlBase || DEFAULT_DL_BASE).replace(/\/$/, '');
    this.timeoutMs = opts.timeoutMs || 12000;
    this.http = opts.http || new HttpClient({ fetchImpl: opts.fetchImpl || undefined, defaultTimeoutMs: this.timeoutMs });
    this.stats = { search: 0, download: 0 };
  }

  get configured() { return Boolean(this.apiKey); }

  async search({ query = '', queries = [], imdbId = null, tmdbId = null, year = null, targetLang = 'zh-CN', anyLang = false } = {}) {
    if (!this.configured) return { candidates: [], queries: [] };
    const q = String(query || (Array.isArray(queries) ? queries.find(Boolean) : '') || '').trim();
    const u = new URL(this.apiBase);
    u.searchParams.set('api_key', this.apiKey);
    if (imdbId) u.searchParams.set('imdb_id', String(imdbId));
    else if (tmdbId) u.searchParams.set('tmdb_id', String(tmdbId));
    else if (q) u.searchParams.set('film_name', q);
    if (year) u.searchParams.set('year', String(year));
    const lang = anyLang ? '' : mapTargetLangToSubdl(targetLang);
    if (lang) u.searchParams.set('languages', lang);
    u.searchParams.set('subs_per_page', '20');

    const data = await this.http.request(u.toString(), { timeoutMs: this.timeoutMs, responseType: 'json' });
    this.stats.search += 1;
    if (!data || data.status === false || !Array.isArray(data.subtitles)) return { candidates: [], queries: [q].filter(Boolean) };

    const out = [];
    for (let i = 0; i < data.subtitles.length; i += 1) {
      const s = data.subtitles[i];
      if (!s || !s.url) continue;
      const dlUrl = /^https?:\/\//i.test(s.url) ? s.url : `${this.dlBase}${s.url.startsWith('/') ? '' : '/'}${s.url}`;
      const name = s.release_name || s.name || `subdl-${i + 1}.srt`;
      const langStr = String(s.lang || s.language || '').trim();
      const score = 70 + scoreLanguageForTarget([langStr], `${name} ${s.comment || ''}`, targetLang);
      out.push({
        key: `subdl:${s.sd_id || i}:${s.url}`,
        provider: 'subdl',
        source: 'subdl',
        name,
        simpleName: name,
        label: name,
        ext: 'srt',
        languages: langStr ? [langStr] : [],
        languageText: langStr || '未标注语言',
        durationSec: 0,
        hashMatch: false,
        url: dlUrl,
        score,
        query: q || imdbId || '',
        meta: { author: s.author || '', hi: Boolean(s.hi) },
      });
    }
    out.sort((a, b) => b.score - a.score);
    return { candidates: out.slice(0, 20), queries: [q || imdbId].filter(Boolean) };
  }

  async download(candidate, { targetLang = 'zh-CN' } = {}) {
    if (!candidate || !candidate.url) throw new Error('缺少 Subdl 下载地址');
    const buf = await this.http.request(candidate.url, { timeoutMs: Math.max(this.timeoutMs, 15000), responseType: 'buffer' });
    this.stats.download += 1;
    if (!Buffer.isBuffer(buf) || buf.length < 20) throw new Error('Subdl 下载内容为空');
    if (isZipBuffer(buf)) {
      const picked = pickBestSubtitleFromZip(buf, { targetLang });
      if (!picked) throw new Error('Subdl 压缩包内未找到可用字幕文件');
      return { buffer: picked.buffer, ext: picked.ext, filename: picked.name };
    }
    return { buffer: buf, ext: `.${String(candidate.ext || 'srt').replace(/^\./, '')}`, filename: candidate.name || 'subdl.srt' };
  }

  async testConnection() {
    if (!this.configured) return { ok: false, error: '未配置 Subdl API Key' };
    const t0 = Date.now();
    try {
      const u = new URL(this.apiBase);
      u.searchParams.set('api_key', this.apiKey);
      u.searchParams.set('imdb_id', 'tt0111161');
      u.searchParams.set('subs_per_page', '1');
      const data = await this.http.request(u.toString(), { timeoutMs: this.timeoutMs, responseType: 'json' });
      const latencyMs = Date.now() - t0;
      if (!data || data.status === false) return { ok: false, latencyMs, error: data?.error || 'Subdl 鉴权失败' };
      return { ok: true, latencyMs, sample: `${data?.subtitles?.length || 0} subs` };
    } catch (e) {
      return { ok: false, latencyMs: Date.now() - t0, error: e.message };
    }
  }
}

module.exports = { SubdlClient, mapTargetLangToSubdl };

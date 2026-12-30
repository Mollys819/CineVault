'use strict';

/**
 * OpenSubtitles REST API v1 client (https://api.opensubtitles.com/api/v1).
 *  - Requires Api-Key header + compliant User-Agent ("CineVault v1.3.0").
 *  - Supports optional username/password login (POST /login) to obtain JWT for higher download quota.
 *  - Supports standard 64KB little-endian 64-bit OpenSubtitles moviehash calculation.
 *  - Downloads via POST /download -> temporary download link.
 */

const fs = require('node:fs');
const { HttpClient } = require('./http-client');
const { isZipBuffer, pickBestSubtitleFromZip } = require('./zip-safe');
const { normalizeTargetLang, scoreLanguageForTarget } = require('./subtitle-lang');

const DEFAULT_BASE = 'https://api.opensubtitles.com/api/v1';
const DEFAULT_UA = 'CineVault v1.3.0';
const HASH_CHUNK = 65536;
const MASK_64 = (1n << 64n) - 1n;

/**
 * Standard OpenSubtitles 64-bit moviehash:
 * fileSize + sum(first 64KB as uint64 LE) + sum(last 64KB as uint64 LE) mod 2^64 -> 16-char lowercase hex.
 */
function computeOpenSubtitlesHash(filePath) {
  const stat = fs.statSync(filePath);
  const size = BigInt(stat.size);
  if (stat.size < HASH_CHUNK * 2) {
    const buf = fs.readFileSync(filePath);
    let hash = size;
    for (let i = 0; i + 8 <= buf.length; i += 8) {
      hash = (hash + buf.readBigUInt64LE(i)) & MASK_64;
    }
    return hash.toString(16).padStart(16, '0');
  }
  const fd = fs.openSync(filePath, 'r');
  try {
    const head = Buffer.alloc(HASH_CHUNK);
    const tail = Buffer.alloc(HASH_CHUNK);
    fs.readSync(fd, head, 0, HASH_CHUNK, 0);
    fs.readSync(fd, tail, 0, HASH_CHUNK, stat.size - HASH_CHUNK);
    let hash = size;
    for (let i = 0; i < HASH_CHUNK; i += 8) {
      hash = (hash + head.readBigUInt64LE(i)) & MASK_64;
      hash = (hash + tail.readBigUInt64LE(i)) & MASK_64;
    }
    return hash.toString(16).padStart(16, '0');
  } finally {
    fs.closeSync(fd);
  }
}

function mapTargetLangToOpenSubtitles(targetLang) {
  const t = normalizeTargetLang(targetLang);
  if (t === 'zh-CN') return 'zh-cn,zh-tw';
  if (t === 'zh-TW') return 'zh-tw,zh-cn';
  if (t === 'en') return 'en';
  if (t === 'ja') return 'ja';
  if (t === 'ko') return 'ko';
  return '';
}

class OpenSubtitlesClient {
  constructor(opts = {}) {
    this.apiKey = String(opts.apiKey || '').trim();
    this.username = String(opts.username || '').trim();
    this.password = String(opts.password || '');
    this.token = String(opts.token || '').trim();
    this.baseUrl = String(opts.baseUrl || DEFAULT_BASE).replace(/\/$/, '');
    this.userAgent = String(opts.userAgent || DEFAULT_UA);
    this.timeoutMs = opts.timeoutMs || 12000;
    this.http = opts.http || new HttpClient({ fetchImpl: opts.fetchImpl || undefined, defaultTimeoutMs: this.timeoutMs });
    this.stats = { search: 0, download: 0 };
  }

  get configured() { return Boolean(this.apiKey); }

  _headers(withAuth = false) {
    const h = {
      'Api-Key': this.apiKey,
      'User-Agent': this.userAgent,
      Accept: 'application/json',
    };
    if (withAuth && this.token) h.Authorization = `Bearer ${this.token}`;
    return h;
  }

  async login() {
    if (!this.configured || !this.username || !this.password) return null;
    const data = await this.http.request(`${this.baseUrl}/login`, {
      method: 'POST',
      headers: { ...this._headers(false), 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: this.username, password: this.password }),
      timeoutMs: this.timeoutMs,
      responseType: 'json',
    });
    if (data && data.token) {
      this.token = data.token;
      return data.token;
    }
    return null;
  }

  async search({ query = '', queries = [], imdbId = null, tmdbId = null, year = null, moviehash = null, targetLang = 'zh-CN', anyLang = false } = {}) {
    if (!this.configured) return { candidates: [], queries: [] };
    const q = String(query || (Array.isArray(queries) ? queries.find(Boolean) : '') || '').trim();
    const u = new URL(`${this.baseUrl}/subtitles`);
    if (moviehash) u.searchParams.set('moviehash', String(moviehash));
    if (imdbId) u.searchParams.set('imdb_id', String(imdbId).replace(/^tt/i, '').replace(/^0+/, '') || '0');
    else if (tmdbId) u.searchParams.set('tmdb_id', String(tmdbId));
    else if (q) u.searchParams.set('query', q);
    if (year) u.searchParams.set('year', String(year));
    const langParam = anyLang ? '' : mapTargetLangToOpenSubtitles(targetLang);
    if (langParam) u.searchParams.set('languages', langParam);
    u.searchParams.set('order_by', 'download_count');

    const payload = await this.http.request(u.toString(), {
      headers: this._headers(true),
      timeoutMs: this.timeoutMs,
      responseType: 'json',
    });
    this.stats.search += 1;
    const rows = Array.isArray(payload?.data) ? payload.data : [];
    const out = [];
    for (const row of rows) {
      const attr = row?.attributes || {};
      const file = Array.isArray(attr.files) && attr.files[0] ? attr.files[0] : null;
      if (!file || !file.file_id) continue;
      const lang = String(attr.language || '').toLowerCase();
      const name = file.file_name || attr.release || `opensubtitles-${file.file_id}.srt`;
      const extMatch = name.match(/\.(srt|ass|ssa|vtt)$/i);
      const ext = extMatch ? extMatch[1].toLowerCase() : 'srt';
      const hashMatch = Boolean(attr.moviehash_match);
      const langScore = scoreLanguageForTarget([lang], name, targetLang);
      const score = (hashMatch ? 150 : 60) + langScore + Math.min(40, Math.floor((Number(attr.download_count) || 0) / 200));
      out.push({
        key: `os:${file.file_id}`,
        provider: 'opensubtitles',
        source: 'opensubtitles',
        fileId: file.file_id,
        name,
        simpleName: name,
        label: name,
        ext,
        languages: lang ? [lang] : [],
        languageText: lang || '未标注语言',
        durationSec: 0,
        downloadCount: Number(attr.download_count) || 0,
        hashMatch,
        score,
        url: '',
        query: q || imdbId || moviehash || '',
        meta: {
          fps: attr.fps || null,
          hearingImpaired: Boolean(attr.hearing_impaired),
          foreignPartsOnly: Boolean(attr.foreign_parts_only),
          release: attr.release || '',
        },
      });
    }
    out.sort((a, b) => b.score - a.score);
    return { candidates: out.slice(0, 20), queries: [q || imdbId || moviehash].filter(Boolean) };
  }

  async download(candidate, { targetLang = 'zh-CN' } = {}) {
    if (!this.configured) throw new Error('未配置 OpenSubtitles API Key');
    const fileId = candidate?.fileId || candidate?.file_id;
    if (!fileId) throw new Error('缺少 OpenSubtitles file_id');
    if (!this.token && this.username && this.password) {
      await this.login().catch(() => {});
    }
    const data = await this.http.request(`${this.baseUrl}/download`, {
      method: 'POST',
      headers: { ...this._headers(true), 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_id: Number(fileId) }),
      timeoutMs: this.timeoutMs,
      responseType: 'json',
    });
    if (!data || !data.link) throw new Error(data?.message || 'OpenSubtitles 未返回下载链接');

    const buf = await this.http.request(data.link, {
      headers: { 'User-Agent': this.userAgent },
      timeoutMs: Math.max(this.timeoutMs, 15000),
      responseType: 'buffer',
    });
    this.stats.download += 1;
    if (!Buffer.isBuffer(buf) || buf.length < 20) throw new Error('OpenSubtitles 下载内容为空');
    if (isZipBuffer(buf)) {
      const picked = pickBestSubtitleFromZip(buf, { targetLang });
      if (!picked) throw new Error('OpenSubtitles 压缩包内无可用字幕');
      return { buffer: picked.buffer, ext: picked.ext, filename: picked.name };
    }
    const fname = data.file_name || candidate.name || 'subtitle.srt';
    const extMatch = fname.match(/\.(srt|ass|ssa|vtt)$/i);
    return {
      buffer: buf,
      ext: extMatch ? `.${extMatch[1].toLowerCase()}` : `.${String(candidate.ext || 'srt').replace(/^\./, '')}`,
      filename: fname,
    };
  }

  async testConnection() {
    if (!this.configured) return { ok: false, error: '未配置 OpenSubtitles API Key' };
    const t0 = Date.now();
    try {
      const data = await this.http.request(`${this.baseUrl}/infos/languages`, {
        headers: this._headers(false),
        timeoutMs: this.timeoutMs,
        responseType: 'json',
      });
      const latencyMs = Date.now() - t0;
      return { ok: Array.isArray(data?.data), latencyMs, sample: `${data?.data?.length || 0} languages` };
    } catch (e) {
      return { ok: false, latencyMs: Date.now() - t0, error: e.message };
    }
  }
}

module.exports = {
  OpenSubtitlesClient,
  computeOpenSubtitlesHash,
  mapTargetLangToOpenSubtitles,
};

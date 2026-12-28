'use strict';

/** Optional ASSRT (伪射手) subtitle source. Needs a user-supplied token. */

const path = require('node:path');
const { HttpClient } = require('./http-client');
const { sha1Hex, clamp } = require('./util');

const API_BASE = 'https://api.assrt.net/v1';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SUPPORTED_EXTS = new Set(['srt', 'ass', 'ssa']);

function assrtError(status, errmsg) {
  const code = Number(status);
  const map = {
    101: '关键词太短（至少 2 个字符）',
    20001: 'ASSRT Token 无效，请在设置中检查',
    30900: 'ASSRT 请求过于频繁（限流），请稍后再试',
  };
  const msg = map[code] || errmsg || '未知错误';
  return new Error(`ASSRT 错误（${code}）：${msg}`);
}

function langTextFromSub(sub) {
  const arr = [];
  const lang = sub && sub.lang;
  if (sub && Array.isArray(sub.langs)) {
    for (const l of sub.langs) arr.push(String(l));
  } else if (lang && typeof lang === 'object') {
    if (lang.chs) arr.push('简体');
    if (lang.cht) arr.push('繁体');
    if (lang.eng) arr.push('英语');
  }
  if (!arr.length && sub && sub.lang_desc) arr.push(String(sub.lang_desc));
  return arr.join('/') || '未标注语言';
}

function extFromName(name) {
  return String(path.extname(String(name || '')) || '').replace(/^\./, '').toLowerCase();
}

function normalizeAssrtFile(entry, base) {
  if (!entry) return null;
  if (typeof entry === 'string') {
    const ext = extFromName(entry) || (base && base.ext) || '';
    return { name: entry, url: base && base.url ? base.url : '', ext, raw: entry };
  }
  const name = String(entry.f || entry.name || entry.filename || entry.file || '');
  const url = String(entry.url || entry.download_url || entry.dlink || entry.link || '');
  const ext = extFromName(name) || extFromName(url.split('?')[0]) || (base && base.ext) || '';
  return { name, url, ext: ext.toLowerCase(), raw: entry };
}

class AssrtClient {
  constructor({ http = null, token = '', fetchImpl = null } = {}) {
    this.http = http || new HttpClient({ fetchImpl: fetchImpl || undefined });
    this.token = String(token || '').trim();
    this.stats = { search: 0, detail: 0 };
  }

  get configured() { return Boolean(this.token); }

  async _get(pathname, params) {
    const qs = new URLSearchParams({ token: this.token, ...params }).toString();
    const url = `${API_BASE}${pathname}?${qs}`;
    const data = await this.http.request(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, timeoutMs: 20000 });
    if (!data || Number(data.status) !== 0) {
      throw assrtError(data ? data.status : -1, data && (data.errmsg || data.message));
    }
    return data;
  }

  async searchRaw(query) {
    const q = String(query || '').trim();
    if (q.length < 2) return [];
    const data = await this._get('/sub/search', { q, cnt: '15', is_file: '1', no_muxer: '1' });
    this.stats.search += 1;
    const subs = data && data.sub && Array.isArray(data.sub.subs) ? data.sub.subs : [];
    return subs;
  }

  async search({ queries = [], localCid = '', durationSec = 0 } = {}) {
    const tried = [];
    const out = [];
    const seen = new Set();
    for (const q of queries.slice(0, 2)) {
      const v = String(q || '').trim();
      if (v.length < 2) continue;
      tried.push(v);
      let subs = [];
      try { subs = await this.searchRaw(v); } catch (err) { if (!out.length) throw err; }
      for (const sub of subs) {
        const id = String(sub.id || '');
        if (!id) continue;
        const filename = String(sub.filename || sub.native_name || sub.videoname || '');
        const ext = (extFromName(filename) || '').toLowerCase();
        const languageText = langTextFromSub(sub);
        const key = `assrt:${id}:${sha1Hex(filename).slice(0, 6)}`;
        if (seen.has(key)) continue;
        if (ext && !SUPPORTED_EXTS.has(ext) && !/\.(zip|rar|7z)$/i.test(filename)) continue;
        seen.add(key);
        out.push({
          key,
          provider: 'assrt',
          assrtId: id,
          url: sub.url || '',
          ext: SUPPORTED_EXTS.has(ext) ? ext : 'srt',
          name: filename || `ASSRT #${id}`,
          simpleName: String(sub.native_name || sub.videoname || filename || `ASSRT #${id}`),
          label: String(sub.native_name || sub.videoname || filename || `ASSRT #${id}`),
          filename,
          durationSec: 0,
          languages: languageText === '未标注语言' ? [] : languageText.split('/'),
          languageText,
          hashMatch: false,
          score: /简体|chs/i.test(languageText) ? 60 : (/中文|繁体|cht/i.test(languageText) ? 40 : 10),
          source: 'assrt',
          query: v,
        });
      }
      if (out.length >= 5) break;
    }
    out.sort((a, b) => b.score - a.score);
    return { candidates: out, queries: tried };
  }

  /** Resolve a playable direct subtitle URL for a chosen ASSRT candidate. */
  async resolveCandidate(candidate) {
    if (!this.token) throw new Error('未配置 ASSRT Token');
    if (candidate.url && !/\.(zip|rar|7z)(\?|$)/i.test(candidate.url)) {
      return { url: candidate.url, ext: candidate.ext || extFromName(candidate.url), filename: candidate.name };
    }
    const data = await this._get('/sub/detail', { id: String(candidate.assrtId) });
    this.stats.detail += 1;
    const subs = data && data.sub && Array.isArray(data.sub.subs) ? data.sub.subs : [];
    const sub = subs[0] || {};
    const listRaw = Array.isArray(sub.filelist) ? sub.filelist : (Array.isArray(sub.files) ? sub.files : []);
    const base = { url: sub.url || candidate.url || '', ext: candidate.ext || '' };
    const files = listRaw.map((f) => normalizeAssrtFile(f, base)).filter(Boolean);
    // Prefer the file matching the candidate filename, a compatible extension, and direct http(s) URLs.
    const scored = files.map((f) => {
      let score = 0;
      if (f.name && candidate.filename && f.name === candidate.filename) score += 50;
      if (SUPPORTED_EXTS.has(f.ext)) score += 30;
      if (f.url && /^https?:\/\//i.test(f.url)) score += 20;
      if (/\.(zip|rar|7z)(\?|$)/i.test(f.url || f.name || '')) score -= 100;
      return { ...f, score };
    }).sort((a, b) => b.score - a.score);
    const direct = scored.find((f) => f.url && /^https?:\/\//i.test(f.url) && SUPPORTED_EXTS.has(f.ext));
    if (direct) return { url: direct.url, ext: direct.ext, filename: direct.name || candidate.name };
    // Sometimes the API exposes a single signed archive URL only.
    const anyUrl = sub.url || candidate.url || (files[0] && files[0].url) || '';
    if (anyUrl && SUPPORTED_EXTS.has(extFromName(anyUrl.split('?')[0]) || candidate.ext)) {
      return { url: anyUrl, ext: extFromName(anyUrl.split('?')[0]) || candidate.ext, filename: candidate.name };
    }
    throw new Error('ASSRT 返回的是压缩包或未提供可直接下载的单文件字幕；请在 ASSRT 网页手动下载，或改用迅雷字幕源');
  }
}

module.exports = { AssrtClient, langTextFromSub, normalizeAssrtFile, SUPPORTED_EXTS };

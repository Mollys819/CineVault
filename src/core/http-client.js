'use strict';

const { sleep } = require('./util');

class HttpError extends Error {
  constructor(message, status, url) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.url = url;
  }
}

class HttpClient {
  constructor({ fetchImpl = null, defaultTimeoutMs = 15000 } = {}) {
    this._fetch = fetchImpl || ((...args) => globalThis.fetch(...args));
    this.defaultTimeoutMs = defaultTimeoutMs;
  }

  async request(url, { headers = {}, timeoutMs = this.defaultTimeoutMs, responseType = 'json', method = 'GET', body = undefined } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await this._fetch(url, { method, headers, body, signal: ctrl.signal, redirect: 'follow' });
    } catch (err) {
      clearTimeout(timer);
      if (err && (err.name === 'AbortError' || ctrl.signal.aborted)) throw new HttpError(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`, 0, url);
      const cause = err && err.cause && err.cause.code ? ` (${err.cause.code})` : '';
      throw new HttpError(`网络请求失败${cause}：${err && err.message ? err.message : String(err)}`, 0, url);
    }
    clearTimeout(timer);
    if (!res.ok) {
      let detail = '';
      try { detail = (await res.text()).slice(0, 160).replace(/\s+/g, ' '); } catch (_) { /* ignore */ }
      throw new HttpError(`HTTP ${res.status}${detail ? `：${detail}` : ''}`, res.status, url);
    }
    if (responseType === 'buffer') {
      const ab = await res.arrayBuffer();
      return Buffer.from(ab);
    }
    const text = await res.text();
    if (responseType === 'text') return text;
    try {
      return JSON.parse(text);
    } catch (_) {
      throw new HttpError('接口返回内容不是有效 JSON', res.status, url);
    }
  }
}

/** Serial FIFO rate limiter guaranteeing at least minIntervalMs between request starts. */
class RateLimiter {
  constructor(minIntervalMs = 1900, { sleepFn = sleep, nowFn = () => Date.now() } = {}) {
    this.minIntervalMs = Math.max(0, minIntervalMs);
    this._sleep = sleepFn;
    this._now = nowFn;
    this._nextStartAt = 0;
    this._chain = Promise.resolve();
  }

  run(fn) {
    const task = this._chain.then(async () => {
      const wait = this._nextStartAt - this._now();
      if (wait > 0) await this._sleep(wait);
      const start = this._now();
      this._nextStartAt = Math.max(this._nextStartAt + this.minIntervalMs, start + this.minIntervalMs);
      return fn();
    });
    this._chain = task.then(() => undefined, () => undefined);
    return task;
  }
}

module.exports = { HttpClient, HttpError, RateLimiter };

'use strict';
const fs = require('node:fs');
const path = require('node:path');

const OUT_DIR = path.join(__dirname, 'output');

function suite(name) {
  const started = Date.now();
  const rows = [];
  const api = {
    name,
    section(title) { console.log(`\n── ${title}`); },
    ok(cond, label, detail) {
      const pass = Boolean(cond);
      rows.push({ pass, label, detail: detail === undefined ? '' : String(detail) });
      console.log(`${pass ? '  PASS' : '  FAIL'}  ${label}${detail !== undefined && detail !== '' ? `  [${detail}]` : ''}`);
      return pass;
    },
    eq(actual, expected, label) {
      const pass = actual === expected;
      return api.ok(pass, label, pass ? JSON.stringify(actual) : `actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);
    },
    near(actual, expected, tol, label, unit = '') {
      const pass = Number.isFinite(actual) && Math.abs(actual - expected) <= tol;
      return api.ok(pass, label, pass ? `${actual}${unit} (±${tol})` : `actual=${actual}${unit} expected=${expected}±${tol}${unit}`);
    },
    finish(extra = {}) {
      const failed = rows.filter((r) => !r.pass).length;
      const summary = { suite: name, passed: rows.length - failed, failed, total: rows.length, ok: failed === 0, durationMs: Date.now() - started, at: new Date().toISOString(), rows, ...extra };
      try {
        fs.mkdirSync(OUT_DIR, { recursive: true });
        fs.writeFileSync(path.join(OUT_DIR, `${name}.json`), JSON.stringify(summary, null, 2));
      } catch (err) { console.error('failed to write suite output', err); }
      console.log(`\n== ${name}: ${summary.passed}/${summary.total} passed, ${failed} failed (${summary.durationMs} ms) ==`);
      if (failed > 0) process.exitCode = 1;
      return summary;
    },
  };
  return api;
}

module.exports = { suite, OUT_DIR };

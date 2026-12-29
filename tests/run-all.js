'use strict';
/**
 * Run all automated test suites in order.
 *   node tests/run-all.js            → offline suites (filename, subtitle-codec, cid, audio-align, ai, service, updater)
 *   node tests/run-all.js --live     → also runs live-network (real Douban / Xunlei / IMDb / poster / subtitle download, no proxy)
 *                                      and live ModelScope HEAD checks inside the ai suite
 *   CINEVAULT_LIVE=1 node tests/run-all.js  → same as --live
 * Each suite writes tests/output/<name>.json; combined summary → tests/output/run-all.json.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(__dirname, 'output');
const live = process.argv.includes('--live') || process.env.CINEVAULT_LIVE === '1';
const suites = [
  'filename',
  'subtitle-codec',
  'cid',
  'audio-align',
  'ai',
  'service',
  'updater',
  'v12-features',
  ...(live ? ['live-network'] : []),
];

const cleanEnv = { ...process.env };
for (const k of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'NODE_USE_ENV_PROXY', 'ELECTRON_RUN_AS_NODE']) delete cleanEnv[k];
cleanEnv.CINEVAULT_LIVE = live ? '1' : '0';

fs.mkdirSync(OUT, { recursive: true });
const results = [];
const startedAll = Date.now();
for (const name of suites) {
  const file = path.join(__dirname, `${name}.test.js`);
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [file], { cwd: ROOT, env: cleanEnv, encoding: 'utf8', timeout: 300000, maxBuffer: 64 * 1024 * 1024 });
  const ms = Date.now() - t0;
  const log = `${r.stdout || ''}${r.stderr || ''}`;
  fs.writeFileSync(path.join(OUT, `${name}.log`), log);
  let summary = null;
  try { summary = JSON.parse(fs.readFileSync(path.join(OUT, `${name}.json`), 'utf8')); } catch (_) { /* ignore */ }
  const ok = r.status === 0 && summary && summary.ok === true && summary.failed === 0;
  results.push({ suite: name, ok: Boolean(ok), exitCode: r.status, passed: summary ? summary.passed : 0, failed: summary ? summary.failed : (summary ? 0 : 1), total: summary ? summary.total : 0, durationMs: ms, log: path.join('tests', 'output', `${name}.log`) });
  const line = summary ? `${summary.passed}/${summary.total}` : `exit ${r.status} (no summary)`;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(16)} ${line.padEnd(10)} ${String(ms).padStart(6)} ms`);
  if (!ok) {
    const fails = log.split('\n').filter((l) => /FAIL|Error|异常|ENOENT|EADDR/.test(l)).slice(0, 12);
    for (const f of fails) console.log(`      ${f.trim()}`);
    if (!summary) console.log(log.split('\n').slice(-8).map((l) => `      ${l}`).join('\n'));
  }
}

const totalPassed = results.reduce((s, r) => s + r.passed, 0);
const totalFailed = results.reduce((s, r) => s + r.failed, 0);
const total = results.reduce((s, r) => s + r.total, 0);
const allOk = results.every((r) => r.ok);
const summary = { ok: allOk, live, totalSuites: suites.length, totalPassed, totalFailed, total, durationMs: Date.now() - startedAll, at: new Date().toISOString(), results };
fs.writeFileSync(path.join(OUT, 'run-all.json'), JSON.stringify(summary, null, 2));
console.log(`\n== run-all${live ? ' (incl. live-network)' : ''}: ${results.filter((r) => r.ok).length}/${results.length} suites passed, ${totalPassed}/${total} assertions passed, ${totalFailed} failed (${summary.durationMs} ms) ==`);
if (!allOk) process.exitCode = 1;

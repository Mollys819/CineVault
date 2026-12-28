'use strict';
/**
 * Generate dist/SHA256SUMS.txt for all packaged release artifacts of the current version
 * (CineVault-<version>-*.{dmg,zip,exe}, excluding .blockmap).
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const DIST_DIR = path.join(ROOT, 'dist');
const pkg = require(path.join(ROOT, 'package.json'));

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('error', reject);
    rs.on('end', () => resolve(hash.digest('hex').toLowerCase()));
  });
}

function fmtSize(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

async function main() {
  const versionArg = process.argv.find((a) => a.startsWith('--version='));
  const distArg = process.argv.find((a) => a.startsWith('--dist='));
  const version = (versionArg ? versionArg.slice('--version='.length) : pkg.version).trim();
  const distDir = distArg ? path.resolve(distArg.slice('--dist='.length)) : DIST_DIR;
  if (!fs.existsSync(distDir)) {
    throw new Error(`dist 目录不存在：${distDir}`);
  }

  const prefix = `CineVault-${version}-`;
  const entries = fs.readdirSync(distDir, { withFileTypes: true })
    .filter((ent) => (
      ent.isFile()
      && ent.name.startsWith(prefix)
      && /\.(dmg|zip|exe)$/i.test(ent.name)
      && !/\.blockmap$/i.test(ent.name)
    ))
    .map((ent) => ent.name)
    .sort((a, b) => a.localeCompare(b));

  if (!entries.length) {
    throw new Error(`在 ${distDir} 中未找到 ${prefix}*.{dmg,zip,exe} 产物`);
  }

  const lines = [];
  for (const name of entries) {
    const full = path.join(distDir, name);
    const stat = fs.statSync(full);
    const hash = await sha256File(full);
    lines.push(`${hash}  ${name}`);
    console.log(`${hash}  ${name}  (${fmtSize(stat.size)})`);
  }

  const outPath = path.join(distDir, 'SHA256SUMS.txt');
  fs.writeFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
  console.log(`\nWrote ${lines.length} checksums → ${outPath}`);
}

main().catch((err) => {
  console.error(`[gen-checksums] ${err && err.message ? err.message : err}`);
  process.exit(1);
});

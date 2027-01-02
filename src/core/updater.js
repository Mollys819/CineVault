'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { ensureDir, ensureDirSync, nowIso } = require('./util');

const execFileAsync = promisify(execFile);

const DEFAULT_UPDATE_URL = 'https://api.github.com/repos/Mollys819/CineVault/releases/latest';
const UPDATER_UA = 'CineVault-Updater';
const GITHUB_API_ACCEPT = 'application/vnd.github+json';
const METADATA_TIMEOUT_MS = 15000;
const DOWNLOAD_CONNECT_TIMEOUT_MS = 30000;
const DOWNLOAD_STALL_TIMEOUT_MS = 60000;
const PROGRESS_EMIT_INTERVAL_MS = 150;
const DEFAULT_MIN_PORTABLE_BYTES = 1024 * 1024;

function parseSemver(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^[vV]/, '');
  if (!trimmed) return null;
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/.exec(trimmed);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = m[3] !== undefined ? Number(m[3]) : 0;
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
  const prerelease = m[4]
    ? m[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  const build = m[5] || '';
  const normalized = `${major}.${minor}.${patch}${m[4] ? `-${m[4]}` : ''}`;
  return { major, minor, patch, prerelease, build, raw: raw.trim(), normalized };
}

function compareSemver(a, b) {
  const pa = typeof a === 'object' && a !== null && 'major' in a ? a : parseSemver(String(a || ''));
  const pb = typeof b === 'object' && b !== null && 'major' in b ? b : parseSemver(String(b || ''));
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  const preA = pa.prerelease || [];
  const preB = pb.prerelease || [];
  if (preA.length === 0 && preB.length === 0) return 0;
  if (preA.length === 0) return 1;
  if (preB.length === 0) return -1;
  const len = Math.max(preA.length, preB.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= preA.length) return -1;
    if (i >= preB.length) return 1;
    const ia = preA[i];
    const ib = preB[i];
    if (ia === ib) continue;
    const numA = typeof ia === 'number';
    const numB = typeof ib === 'number';
    if (numA && numB) return ia > ib ? 1 : -1;
    if (numA && !numB) return -1;
    if (!numA && numB) return 1;
    return String(ia) > String(ib) ? 1 : -1;
  }
  return 0;
}

function normalizeUpdateMirror(raw) {
  if (raw === undefined || raw === null) return '';
  const trimmed = String(raw).trim();
  if (!trimmed) return '';
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new Error('镜像前缀仅支持 http:// 或 https:// 开头的有效地址');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    throw new Error('镜像前缀不是有效的 URL 地址');
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw new Error('镜像前缀仅支持 http:// 或 https:// 开头的有效地址');
  }
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

function isGithubDownloadHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return (
    host === 'github.com'
    || host === 'objects.githubusercontent.com'
    || host === 'release-assets.githubusercontent.com'
    || host === 'raw.githubusercontent.com'
    || host.endsWith('.githubusercontent.com')
  );
}

function applyDownloadMirror(downloadUrl, mirror = '') {
  const urlStr = String(downloadUrl || '').trim();
  if (!urlStr) return '';
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch (_) {
    throw new Error(`无效的下载地址：${urlStr}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`不支持的下载协议：${parsed.protocol}`);
  }
  const normMirror = normalizeUpdateMirror(mirror);
  if (!normMirror) return urlStr;
  if (!isGithubDownloadHost(parsed.hostname)) return urlStr;
  if (urlStr.startsWith(normMirror)) return urlStr;
  return `${normMirror}${urlStr}`;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function selectPlatformAsset(assets, {
  platform = process.platform,
  arch = process.arch,
  isPortable = Boolean(process.env.PORTABLE_EXECUTABLE_FILE),
} = {}) {
  if (!Array.isArray(assets) || !assets.length) return null;
  const valid = assets.filter((a) => (
    a && typeof a.name === 'string' && typeof a.browser_download_url === 'string'
    && a.name.trim() && a.browser_download_url.trim()
    && !/\.blockmap$/i.test(a.name)
  ));
  if (!valid.length) return null;

  if (platform === 'darwin') {
    const targetArch = escapeRegExp(arch || 'arm64');
    const re = new RegExp(`^CineVault-.+-mac-${targetArch}\\.zip$`, 'i');
    return valid.find((a) => re.test(a.name)) || null;
  }

  if (platform === 'win32') {
    const targetArch = escapeRegExp(arch || 'x64');
    if (isPortable) {
      const re = new RegExp(`^CineVault-.+-win-${targetArch}-portable\\.exe$`, 'i');
      return valid.find((a) => re.test(a.name)) || null;
    }
    const re = new RegExp(`^CineVault-.+-win-${targetArch}\\.zip$`, 'i');
    return valid.find((a) => re.test(a.name)) || null;
  }

  return null;
}

function findChecksumAsset(assets) {
  if (!Array.isArray(assets)) return null;
  return assets.find((a) => (
    a && typeof a.name === 'string' && typeof a.browser_download_url === 'string'
    && /^SHA256SUMS(?:\.txt)?$/i.test(a.name.trim())
  )) || null;
}

function parseChecksums(text) {
  const out = {};
  if (typeof text !== 'string' || !text.trim()) return out;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (!m) continue;
    const hash = m[1].toLowerCase();
    const rawName = m[2].trim().replace(/^\.\//, '');
    const base = path.posix.basename(rawName.replace(/\\/g, '/'));
    if (base) out[base] = hash;
    if (rawName && rawName !== base) out[rawName] = hash;
  }
  return out;
}

function parseAssetDigest(digest) {
  if (typeof digest !== 'string') return '';
  const m = /^sha256:([a-fA-F0-9]{64})$/i.exec(digest.trim());
  return m ? m[1].toLowerCase() : '';
}

function resolveMacAppBundle(execPath) {
  if (typeof execPath !== 'string' || !execPath.trim()) return null;
  let cur = path.resolve(execPath);
  while (cur && cur !== path.dirname(cur)) {
    if (/\.app$/i.test(path.basename(cur))) return cur;
    cur = path.dirname(cur);
  }
  return null;
}

function checkMacBundleLocation(appPath) {
  if (!appPath) return '无法定位当前 CineVault.app 安装路径';
  if (appPath.startsWith('/Volumes/') || appPath.includes('/AppTranslocation/')) {
    return '请先将 CineVault.app 拖入「应用程序」文件夹后再一键更新';
  }
  return null;
}

function shQuote(str) {
  return `'${String(str).replace(/'/g, `'\\''`)}'`;
}

function psQuote(str) {
  return `'${String(str).replace(/'/g, "''")}'`;
}

function buildMacInstallScript({ pid, targetApp, stagedApp, stagingDir, backupApp, logFile }) {
  const lines = [
    '#!/bin/sh',
    'set -u',
    `PID=${Number(pid) || 0}`,
    `TARGET_APP=${shQuote(targetApp)}`,
    `STAGED_APP=${shQuote(stagedApp)}`,
    `STAGING_DIR=${shQuote(stagingDir)}`,
    `BACKUP_APP=${shQuote(backupApp)}`,
    `LOG_FILE=${shQuote(logFile || '/dev/null')}`,
    'log() { echo "[$(date "+%Y-%m-%d %H:%M:%S")] $1" >> "$LOG_FILE" 2>/dev/null || true; }',
    'log "Starting macOS in-app update for PID=$PID -> $TARGET_APP"',
    'i=0',
    'while [ "$PID" -gt 0 ] && kill -0 "$PID" 2>/dev/null; do',
    '  i=$((i + 1))',
    '  if [ "$i" -ge 150 ]; then',
    '    log "Timed out waiting for CineVault PID=$PID to exit; aborting update."',
    '    exit 1',
    '  fi',
    '  sleep 0.2',
    'done',
    'sleep 0.3',
    'if [ ! -d "$STAGED_APP" ]; then',
    '  log "Staged app missing: $STAGED_APP"',
    '  exit 1',
    'fi',
    'rm -rf "$BACKUP_APP" 2>/dev/null || true',
    'if ! mv "$TARGET_APP" "$BACKUP_APP"; then',
    '  log "Failed to move current app to backup; aborting."',
    '  exit 1',
    'fi',
    'if ! mv "$STAGED_APP" "$TARGET_APP"; then',
    '  log "Failed to move staged app into place; rolling back."',
    '  mv "$BACKUP_APP" "$TARGET_APP" 2>/dev/null || true',
    '  open -n "$TARGET_APP" 2>/dev/null || true',
    '  exit 1',
    'fi',
    'xattr -cr "$TARGET_APP" >/dev/null 2>&1 || true',
    'if ! codesign --verify --deep --strict "$TARGET_APP" >/dev/null 2>&1; then',
    '  log "Post-move codesign verification failed; rolling back to backup."',
    '  rm -rf "$TARGET_APP" 2>/dev/null || true',
    '  mv "$BACKUP_APP" "$TARGET_APP" 2>/dev/null || true',
    '  rm -rf "$STAGING_DIR" 2>/dev/null || true',
    '  open -n "$TARGET_APP" 2>/dev/null || true',
    '  exit 1',
    'fi',
    'log "Update swapped and verified OK. Cleaning up and launching new app."',
    'rm -rf "$BACKUP_APP" "$STAGING_DIR" 2>/dev/null || true',
    'open -n "$TARGET_APP" >/dev/null 2>&1 || true',
    'rm -f "$0" 2>/dev/null || true',
    'exit 0',
    '',
  ];
  return lines.join('\n');
}

function buildWinPortableInstallScript({ pid, targetExe, newExe, backupExe, logFile }) {
  const lines = [
    '$ErrorActionPreference = "Stop"',
    `$targetPid = ${Number(pid) || 0}`,
    `$targetExe = ${psQuote(targetExe)}`,
    `$newExe = ${psQuote(newExe)}`,
    `$backupExe = ${psQuote(backupExe)}`,
    `$logFile = ${psQuote(logFile || '')}`,
    'function Write-Log($msg) {',
    '  if ($logFile) { try { Add-Content -LiteralPath $logFile -Value ("[" + (Get-Date -Format "yyyy-MM-dd HH:mm:ss") + "] " + $msg) -Encoding UTF8 } catch {} }',
    '}',
    'Write-Log "Starting Windows portable update for PID=$targetPid -> $targetExe"',
    'for ($i = 0; $i -lt 300; $i++) {',
    '  if ($targetPid -le 0) { break }',
    '  $p = Get-Process -Id $targetPid -ErrorAction SilentlyContinue',
    '  if (-not $p) { break }',
    '  Start-Sleep -Milliseconds 200',
    '}',
    'Start-Sleep -Milliseconds 400',
    '$unlocked = $false',
    'for ($i = 0; $i -lt 50; $i++) {',
    '  try {',
    '    $fs = [System.IO.File]::Open($targetExe, "Open", "ReadWrite", "None")',
    '    $fs.Close()',
    '    $unlocked = $true',
    '    break',
    '  } catch {',
    '    Start-Sleep -Milliseconds 300',
    '  }',
    '}',
    'if (-not $unlocked) { Write-Log "Target exe remained locked; aborting."; exit 1 }',
    'if (Test-Path -LiteralPath $backupExe) { Remove-Item -LiteralPath $backupExe -Force -ErrorAction SilentlyContinue }',
    'try {',
    '  Move-Item -LiteralPath $targetExe -Destination $backupExe -Force',
    '  Move-Item -LiteralPath $newExe -Destination $targetExe -Force',
    '  if (-not (Test-Path -LiteralPath $targetExe)) { throw "New exe missing after swap" }',
    '  Remove-Item -LiteralPath $backupExe -Force -ErrorAction SilentlyContinue',
    '  Write-Log "Portable exe replaced OK. Launching updated app."',
    '  Start-Process -FilePath $targetExe',
    '} catch {',
    '  Write-Log ("Update failed: " + $_.Exception.Message + " - rolling back.")',
    '  if ((Test-Path -LiteralPath $backupExe) -and (-not (Test-Path -LiteralPath $targetExe))) {',
    '    try { Move-Item -LiteralPath $backupExe -Destination $targetExe -Force } catch {}',
    '  }',
    '  if (Test-Path -LiteralPath $targetExe) { try { Start-Process -FilePath $targetExe } catch {} }',
    '  exit 1',
    '}',
    'try { Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue } catch {}',
    'exit 0',
    '',
  ];
  return lines.join('\r\n');
}

function buildWinZipInstallScript({ pid, targetDir, stagedRoot, stagingDir, backupDir, logFile }) {
  const lines = [
    '$ErrorActionPreference = "Stop"',
    `$targetPid = ${Number(pid) || 0}`,
    `$targetDir = ${psQuote(targetDir)}`,
    `$stagedRoot = ${psQuote(stagedRoot)}`,
    `$stagingDir = ${psQuote(stagingDir)}`,
    `$backupDir = ${psQuote(backupDir)}`,
    `$logFile = ${psQuote(logFile || '')}`,
    '$preserveNames = @("CineVaultData", "data", "electron-profile")',
    'function Write-Log($msg) {',
    '  if ($logFile) { try { Add-Content -LiteralPath $logFile -Value ("[" + (Get-Date -Format "yyyy-MM-dd HH:mm:ss") + "] " + $msg) -Encoding UTF8 } catch {} }',
    '}',
    'Write-Log "Starting Windows zip update for PID=$targetPid -> $targetDir"',
    'for ($i = 0; $i -lt 300; $i++) {',
    '  if ($targetPid -le 0) { break }',
    '  $p = Get-Process -Id $targetPid -ErrorAction SilentlyContinue',
    '  if (-not $p) { break }',
    '  Start-Sleep -Milliseconds 200',
    '}',
    'Start-Sleep -Milliseconds 400',
    '$targetExe = Join-Path $targetDir "CineVault.exe"',
    'for ($i = 0; $i -lt 50; $i++) {',
    '  if (-not (Test-Path -LiteralPath $targetExe)) { break }',
    '  try {',
    '    $fs = [System.IO.File]::Open($targetExe, "Open", "ReadWrite", "None")',
    '    $fs.Close()',
    '    break',
    '  } catch {',
    '    Start-Sleep -Milliseconds 300',
    '  }',
    '}',
    'if (Test-Path -LiteralPath $backupDir) { Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue }',
    'New-Item -ItemType Directory -Path $backupDir -Force | Out-Null',
    'try {',
    '  Get-ChildItem -LiteralPath $targetDir -Force | Where-Object { $preserveNames -notcontains $_.Name } | ForEach-Object {',
    '    Move-Item -LiteralPath $_.FullName -Destination (Join-Path $backupDir $_.Name) -Force',
    '  }',
    '  Get-ChildItem -LiteralPath $stagedRoot -Force | Where-Object { $preserveNames -notcontains $_.Name } | ForEach-Object {',
    '    Move-Item -LiteralPath $_.FullName -Destination (Join-Path $targetDir $_.Name) -Force',
    '  }',
    '  if (-not (Test-Path -LiteralPath $targetExe)) { throw "CineVault.exe missing after swap" }',
    '  Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue',
    '  Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue',
    '  Write-Log "Zip update replaced OK. Launching CineVault.exe."',
    '  Start-Process -FilePath $targetExe',
    '} catch {',
    '  Write-Log ("Zip update failed: " + $_.Exception.Message + " - rolling back.")',
    '  Get-ChildItem -LiteralPath $targetDir -Force | Where-Object { $preserveNames -notcontains $_.Name } | ForEach-Object {',
    '    try { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue } catch {}',
    '  }',
    '  if (Test-Path -LiteralPath $backupDir) {',
    '    Get-ChildItem -LiteralPath $backupDir -Force | ForEach-Object {',
    '      try { Move-Item -LiteralPath $_.FullName -Destination (Join-Path $targetDir $_.Name) -Force } catch {}',
    '    }',
    '  }',
    '  if (Test-Path -LiteralPath $targetExe) { try { Start-Process -FilePath $targetExe } catch {} }',
    '  exit 1',
    '}',
    'try { Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue } catch {}',
    'exit 0',
    '',
  ];
  return lines.join('\r\n');
}

async function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('error', reject);
    rs.on('end', () => resolve(hash.digest('hex').toLowerCase()));
  });
}

async function isValidPeExecutable(filePath, minBytes = DEFAULT_MIN_PORTABLE_BYTES) {
  const st = await fsp.stat(filePath);
  if (!st.isFile() || st.size < minBytes) return false;
  const fh = await fsp.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(2);
    const { bytesRead } = await fh.read(buf, 0, 2, 0);
    return bytesRead === 2 && buf[0] === 0x4d && buf[1] === 0x5a;
  } finally {
    await fh.close();
  }
}

function sanitizeSegment(raw, fallback = 'update') {
  const base = path.basename(String(raw || '').trim()).replace(/[^\w.-]+/g, '_');
  return base && base !== '.' && base !== '..' ? base : fallback;
}

async function fetchWithTimeout(fetchImpl, url, { headers = {}, timeoutMs = METADATA_TIMEOUT_MS, signal = null } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`)), timeoutMs);
  const onParentAbort = () => ctrl.abort(signal.reason || new Error('已取消'));
  if (signal) {
    if (signal.aborted) { clearTimeout(timer); onParentAbort(); }
    else signal.addEventListener('abort', onParentAbort, { once: true });
  }
  try {
    return await fetchImpl(url, { method: 'GET', headers, redirect: 'follow', signal: ctrl.signal });
  } catch (err) {
    if (signal) signal.removeEventListener('abort', onParentAbort);
    if (ctrl.signal.aborted) {
      const reason = ctrl.signal.reason;
      if (signal && signal.aborted) {
        const abortErr = new Error('已取消下载');
        abortErr.code = 'ABORT_ERR';
        throw abortErr;
      }
      throw new Error((reason && reason.message) || `请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
    }
    const cause = err && err.cause && err.cause.code ? ` (${err.cause.code})` : '';
    throw new Error(`网络请求失败${cause}：${err && err.message ? err.message : String(err)}`);
  } finally {
    clearTimeout(timer);
    // Keep onParentAbort attached on success so cancelling or stalling while
    // streaming res.body also aborts the underlying fetch/Electron net.fetch request.
  }
}

class AppUpdater {
  constructor(options = {}) {
    if (!options.dataDir) throw new Error('AppUpdater 需要 dataDir');
    this.dataDir = path.resolve(options.dataDir);
    this.updatesDir = path.join(this.dataDir, 'updates');
    this.currentVersion = String(options.currentVersion || '1.0.0').replace(/^[vV]/, '');
    this.isPackaged = Boolean(options.isPackaged);
    this.execPath = options.execPath || process.execPath;
    this.platform = options.platform || process.platform;
    this.arch = options.arch || process.arch;
    this.portableExecutableFile = options.portableExecutableFile !== undefined
      ? options.portableExecutableFile
      : (process.env.PORTABLE_EXECUTABLE_FILE || '');
    this.isPortable = options.isPortable !== undefined
      ? Boolean(options.isPortable)
      : Boolean(this.platform === 'win32' && this.portableExecutableFile);
    this.updateUrl = (options.updateUrl || process.env.CINEVAULT_UPDATE_URL || DEFAULT_UPDATE_URL).trim();
    this.getMirror = typeof options.getMirror === 'function'
      ? options.getMirror
      : () => (typeof options.mirror === 'string' ? options.mirror : '');
    this.emit = typeof options.emit === 'function' ? options.emit : () => {};
    this._fetch = options.fetchImpl || ((...args) => globalThis.fetch(...args));
    this._execFile = options.execFileFn || execFileAsync;
    this._spawn = options.spawnFn || spawn;
    this._quitApp = options.quitAppFn || (() => {});
    this._accessSync = options.accessSyncFn || fs.accessSync;
    this._pid = options.pid || process.pid;
    this._metadataTimeoutMs = options.metadataTimeoutMs || METADATA_TIMEOUT_MS;
    this._downloadConnectTimeoutMs = options.downloadConnectTimeoutMs || DOWNLOAD_CONNECT_TIMEOUT_MS;
    this._downloadStallTimeoutMs = options.downloadStallTimeoutMs || DOWNLOAD_STALL_TIMEOUT_MS;
    this._progressIntervalMs = options.progressIntervalMs ?? PROGRESS_EMIT_INTERVAL_MS;
    this._minPortableBytes = options.minPortableBytes ?? DEFAULT_MIN_PORTABLE_BYTES;

    this._checkPromise = null;
    this._downloadPromise = null;
    this._downloadAbort = null;
    this._downloadPartPath = null;
    this._lastRelease = null;

    this.state = {
      status: 'idle',
      currentVersion: this.currentVersion,
      latestVersion: null,
      updateAvailable: false,
      releaseName: '',
      releaseNotes: '',
      releaseUrl: '',
      publishedAt: null,
      assetName: '',
      assetSize: 0,
      downloadUrl: '',
      effectiveDownloadUrl: '',
      expectedSha256: '',
      actualSha256: '',
      checksumVerified: false,
      downloadedPath: null,
      percent: 0,
      receivedBytes: 0,
      totalBytes: 0,
      speedBps: 0,
      lastCheckedAt: null,
      silent: false,
      error: null,
      platform: this.platform,
      arch: this.arch,
      isPackaged: this.isPackaged,
      isPortable: this.isPortable,
      canAutoInstall: true,
      installBlockedReason: null,
    };
    this._refreshInstallCapability();
  }

  _refreshInstallCapability() {
    let reason = null;
    if (!this.isPackaged) {
      reason = '当前为源码开发模式，请通过 git pull 更新';
    } else if (this.platform === 'darwin') {
      const appBundle = resolveMacAppBundle(this.execPath);
      reason = checkMacBundleLocation(appBundle);
    } else if (this.platform !== 'win32') {
      reason = `当前平台（${this.platform}）暂不支持应用内自动替换，请前往发布页手动下载`;
    }
    this.state.installBlockedReason = reason;
    this.state.canAutoInstall = !reason;
  }

  getState() {
    this._refreshInstallCapability();
    return { ...this.state };
  }

  _setState(patch, { emit = true } = {}) {
    Object.assign(this.state, patch);
    this._refreshInstallCapability();
    const snap = { ...this.state };
    if (emit) {
      try { this.emit(snap); } catch (_) { /* ignore */ }
    }
    return snap;
  }

  _currentMirror() {
    try {
      return normalizeUpdateMirror(this.getMirror ? this.getMirror() : '');
    } catch (_) {
      return '';
    }
  }

  async _fetchExpectedSha256(release, asset, mirror) {
    const digestHash = parseAssetDigest(asset && asset.digest);
    const checksumAsset = findChecksumAsset(release && release.assets);
    if (checksumAsset) {
      try {
        const url = applyDownloadMirror(checksumAsset.browser_download_url, mirror);
        const res = await fetchWithTimeout(this._fetch, url, {
          headers: { 'User-Agent': UPDATER_UA },
          timeoutMs: this._metadataTimeoutMs,
        });
        if (res.ok) {
          const text = await res.text();
          const map = parseChecksums(text);
          if (map[asset.name]) {
            return { sha256: map[asset.name], source: 'SHA256SUMS.txt' };
          }
        }
      } catch (_) {
        // Fall back to asset.digest if checksums file failed to load.
      }
    }
    if (digestHash) return { sha256: digestHash, source: 'asset.digest' };
    return { sha256: '', source: '' };
  }

  async checkForUpdates({ silent = false } = {}) {
    if (this._downloadPromise) return this.getState();
    if (this._checkPromise) return this._checkPromise;

    const run = async () => {
      const prevStatus = this.state.status;
      if (!silent) {
        this._setState({ status: 'checking', silent: false, error: null });
      }
      try {
        const headers = {
          Accept: GITHUB_API_ACCEPT,
          'User-Agent': UPDATER_UA,
        };
        const res = await fetchWithTimeout(this._fetch, this.updateUrl, {
          headers,
          timeoutMs: this._metadataTimeoutMs,
        });
        if (!res.ok) {
          let detail = '';
          try { detail = (await res.text()).slice(0, 140).replace(/\s+/g, ' '); } catch (_) { /* ignore */ }
          throw new Error(`检查更新失败（HTTP ${res.status}${detail ? `：${detail}` : ''}）`);
        }
        let release;
        try {
          release = await res.json();
        } catch (_) {
          throw new Error('更新源返回的不是有效 JSON');
        }
        if (!release || typeof release !== 'object' || !release.tag_name) {
          throw new Error('更新源响应缺少版本信息（tag_name）');
        }

        const remoteParsed = parseSemver(release.tag_name);
        if (!remoteParsed) {
          throw new Error(`无法解析远程版本号：${release.tag_name}`);
        }
        const latestVersion = remoteParsed.normalized;
        const newer = compareSemver(remoteParsed, this.currentVersion) > 0;
        const checkedAt = nowIso();

        if (!newer) {
          this._lastRelease = release;
          return this._setState({
            status: 'up-to-date',
            latestVersion,
            updateAvailable: false,
            releaseName: String(release.name || release.tag_name || ''),
            releaseNotes: String(release.body || ''),
            releaseUrl: String(release.html_url || ''),
            publishedAt: release.published_at || null,
            assetName: '',
            assetSize: 0,
            downloadUrl: '',
            effectiveDownloadUrl: '',
            expectedSha256: '',
            actualSha256: '',
            checksumVerified: false,
            downloadedPath: null,
            percent: 0,
            receivedBytes: 0,
            totalBytes: 0,
            speedBps: 0,
            lastCheckedAt: checkedAt,
            silent: Boolean(silent),
            error: null,
          });
        }

        const asset = selectPlatformAsset(release.assets, {
          platform: this.platform,
          arch: this.arch,
          isPortable: this.isPortable,
        });
        if (!asset) {
          throw new Error(`发现新版本 v${latestVersion}，但发布包中未找到适用于 ${this.platform}/${this.arch}${this.isPortable ? ' (portable)' : ''} 的更新文件`);
        }

        const mirror = this._currentMirror();
        const effectiveDownloadUrl = applyDownloadMirror(asset.browser_download_url, mirror);
        const { sha256: expectedSha256 } = await this._fetchExpectedSha256(release, asset, mirror);
        this._lastRelease = release;

        // Check if this version is already downloaded and valid on disk.
        const versionDir = path.join(this.updatesDir, sanitizeSegment(latestVersion, 'latest'));
        const finalPath = path.join(versionDir, sanitizeSegment(asset.name, 'update.bin'));
        let alreadyDownloaded = false;
        let actualSha256 = '';
        if (fs.existsSync(finalPath)) {
          try {
            const st = await fsp.stat(finalPath);
            if (st.isFile() && st.size > 0) {
              actualSha256 = await computeFileSha256(finalPath);
              if (!expectedSha256 || actualSha256 === expectedSha256) {
                alreadyDownloaded = true;
              }
            }
          } catch (_) { /* ignore */ }
        }

        return this._setState({
          status: alreadyDownloaded ? 'downloaded' : 'available',
          latestVersion,
          updateAvailable: true,
          releaseName: String(release.name || `v${latestVersion}`),
          releaseNotes: String(release.body || ''),
          releaseUrl: String(release.html_url || ''),
          publishedAt: release.published_at || null,
          assetName: asset.name,
          assetSize: Number(asset.size) || 0,
          downloadUrl: asset.browser_download_url,
          effectiveDownloadUrl,
          expectedSha256,
          actualSha256: alreadyDownloaded ? actualSha256 : '',
          checksumVerified: Boolean(alreadyDownloaded && expectedSha256 && actualSha256 === expectedSha256),
          downloadedPath: alreadyDownloaded ? finalPath : null,
          percent: alreadyDownloaded ? 100 : 0,
          receivedBytes: alreadyDownloaded ? (Number(asset.size) || 0) : 0,
          totalBytes: Number(asset.size) || 0,
          speedBps: 0,
          lastCheckedAt: checkedAt,
          silent: Boolean(silent),
          error: null,
        });
      } catch (err) {
        const msg = (err && err.message) || String(err);
        if (silent) {
          return this._setState({
            status: prevStatus === 'checking' ? 'idle' : prevStatus,
            silent: true,
            error: null,
          }, { emit: false });
        }
        this._setState({
          status: 'error',
          silent: false,
          error: msg,
          lastCheckedAt: nowIso(),
        });
        throw err;
      } finally {
        this._checkPromise = null;
      }
    };

    this._checkPromise = run();
    return this._checkPromise;
  }

  async downloadUpdate() {
    if (this._downloadPromise) return this._downloadPromise;
    if (!this.state.updateAvailable || !this.state.downloadUrl || !this.state.latestVersion) {
      await this.checkForUpdates({ silent: false });
    }
    if (!this.state.updateAvailable || !this.state.downloadUrl) {
      throw new Error('当前没有可下载的新版本');
    }

    const run = async () => {
      try {
        const version = sanitizeSegment(this.state.latestVersion, 'latest');
        const fileName = sanitizeSegment(this.state.assetName || 'CineVault-update.bin', 'CineVault-update.bin');
        const versionDir = path.join(this.updatesDir, version);
        await ensureDir(versionDir);
        const finalPath = path.join(versionDir, fileName);
        const partPath = `${finalPath}.part`;

        // Re-evaluate mirror in case user changed it after checking.
        const mirror = this._currentMirror();
        const effectiveUrl = applyDownloadMirror(this.state.downloadUrl, mirror);

        // Re-fetch checksum if still empty and we have cached release metadata.
        let expectedSha256 = this.state.expectedSha256 || '';
        if (!expectedSha256 && this._lastRelease) {
          const asset = (this._lastRelease.assets || []).find((a) => a && a.name === this.state.assetName);
          if (asset) {
            const found = await this._fetchExpectedSha256(this._lastRelease, asset, mirror);
            expectedSha256 = found.sha256;
          }
        }

        // If final file already exists and matches checksum, reuse it immediately.
        if (fs.existsSync(finalPath)) {
          try {
            const st = await fsp.stat(finalPath);
            if (st.isFile() && st.size > 0) {
              const existingHash = await computeFileSha256(finalPath);
              if (!expectedSha256 || existingHash === expectedSha256) {
                return this._setState({
                  status: 'downloaded',
                  effectiveDownloadUrl: effectiveUrl,
                  expectedSha256,
                  actualSha256: existingHash,
                  checksumVerified: Boolean(expectedSha256 && existingHash === expectedSha256),
                  downloadedPath: finalPath,
                  percent: 100,
                  receivedBytes: st.size,
                  totalBytes: st.size,
                  speedBps: 0,
                  error: null,
                });
              }
            }
          } catch (_) { /* ignore and re-download */ }
          try { await fsp.unlink(finalPath); } catch (_) { /* ignore */ }
        }

        try { await fsp.unlink(partPath); } catch (_) { /* ignore */ }

        const abortCtrl = new AbortController();
        this._downloadAbort = abortCtrl;
        this._downloadPartPath = partPath;

        this._setState({
          status: 'downloading',
          effectiveDownloadUrl: effectiveUrl,
          expectedSha256,
          actualSha256: '',
          checksumVerified: false,
          downloadedPath: null,
          percent: 0,
          receivedBytes: 0,
          totalBytes: Number(this.state.assetSize) || 0,
          speedBps: 0,
          error: null,
        });

        let ws = null;
        let stallTimer = null;
        const clearStall = () => { if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; } };
        const resetStall = () => {
          clearStall();
          stallTimer = setTimeout(() => {
            abortCtrl.abort(new Error(`下载超时（${Math.round(this._downloadStallTimeoutMs / 1000)} 秒无数据）`));
          }, this._downloadStallTimeoutMs);
        };

        try {
          const res = await fetchWithTimeout(this._fetch, effectiveUrl, {
            headers: { 'User-Agent': UPDATER_UA },
            timeoutMs: this._downloadConnectTimeoutMs,
            signal: abortCtrl.signal,
          });
          if (!res.ok) {
            throw new Error(`下载更新包失败（HTTP ${res.status}）`);
          }
          const contentLength = Number(res.headers && res.headers.get ? res.headers.get('content-length') : 0) || 0;
          const totalBytes = contentLength > 0 ? contentLength : (Number(this.state.assetSize) || 0);

          ws = fs.createWriteStream(partPath);
          const hash = crypto.createHash('sha256');
          let receivedBytes = 0;
          const startedAt = Date.now();
          let lastEmitAt = 0;

          const writeChunk = (chunk) => new Promise((resolve, reject) => {
            if (!ws.write(chunk)) {
              ws.once('drain', resolve);
              ws.once('error', reject);
            } else {
              resolve();
            }
          });

          const emitProgress = (force = false) => {
            const now = Date.now();
            if (!force && now - lastEmitAt < this._progressIntervalMs) return;
            lastEmitAt = now;
            const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
            const speedBps = Math.round(receivedBytes / elapsedSec);
            const percent = totalBytes > 0 ? Math.min(99, Math.round((receivedBytes / totalBytes) * 100)) : 0;
            this._setState({
              status: 'downloading',
              receivedBytes,
              totalBytes,
              percent,
              speedBps,
            });
          };

          if (res.body && typeof res.body.getReader === 'function') {
            const reader = res.body.getReader();
            const onStreamAbort = () => {
              try { Promise.resolve(reader.cancel()).catch(() => {}); } catch (_) { /* ignore */ }
            };
            abortCtrl.signal.addEventListener('abort', onStreamAbort, { once: true });
            try {
              resetStall();
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (abortCtrl.signal.aborted) {
                  try { await reader.cancel(); } catch (_) { /* ignore */ }
                  throw abortCtrl.signal.reason || new Error('已取消下载');
                }
                resetStall();
                const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
                receivedBytes += buf.length;
                hash.update(buf);
                await writeChunk(buf);
                emitProgress(false);
              }
            } finally {
              abortCtrl.signal.removeEventListener('abort', onStreamAbort);
            }
          } else {
            const ab = await res.arrayBuffer();
            const buf = Buffer.from(ab);
            receivedBytes = buf.length;
            hash.update(buf);
            await writeChunk(buf);
            emitProgress(true);
          }

          clearStall();
          await new Promise((resolve, reject) => {
            ws.once('error', reject);
            ws.end(resolve);
          });
          ws = null;

          if (abortCtrl.signal.aborted) {
            throw abortCtrl.signal.reason || new Error('已取消下载');
          }
          if (contentLength > 0 && receivedBytes !== contentLength) {
            throw new Error(`下载不完整（已接收 ${receivedBytes} 字节，预期 ${contentLength} 字节）`);
          }
          if (receivedBytes <= 0) {
            throw new Error('下载的更新包为空文件');
          }

          const actualSha256 = hash.digest('hex').toLowerCase();
          if (expectedSha256 && actualSha256 !== expectedSha256.toLowerCase()) {
            try { await fsp.unlink(partPath); } catch (_) { /* ignore */ }
            throw new Error(`安装包 SHA-256 校验失败，已删除损坏文件（预期 ${expectedSha256.slice(0, 12)}…，实际 ${actualSha256.slice(0, 12)}…）`);
          }

          // Atomic rename .part -> final file
          try {
            await fsp.rename(partPath, finalPath);
          } catch (err) {
            if (this.platform === 'win32' && (err.code === 'EPERM' || err.code === 'EEXIST' || err.code === 'EACCES')) {
              try { await fsp.unlink(finalPath); } catch (_) { /* ignore */ }
              await fsp.rename(partPath, finalPath);
            } else {
              throw err;
            }
          }

          const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
          return this._setState({
            status: 'downloaded',
            expectedSha256,
            actualSha256,
            checksumVerified: Boolean(expectedSha256 && actualSha256 === expectedSha256.toLowerCase()),
            downloadedPath: finalPath,
            percent: 100,
            receivedBytes,
            totalBytes: totalBytes || receivedBytes,
            speedBps: Math.round(receivedBytes / elapsedSec),
            error: null,
          });
        } catch (err) {
          clearStall();
          if (ws) {
            try { ws.destroy(); } catch (_) { /* ignore */ }
            ws = null;
          }
          try { await fsp.unlink(partPath); } catch (_) { /* ignore */ }

          const userCancelSignal = !abortCtrl.signal.aborted
            || !abortCtrl.signal.reason
            || abortCtrl.signal.reason.code === 'USER_CANCEL';
          const cancelled = Boolean(
            (abortCtrl.signal.aborted && (!abortCtrl.signal.reason || abortCtrl.signal.reason.code === 'USER_CANCEL'))
            || (((err && err.code === 'ABORT_ERR') || (err && err.name === 'AbortError')) && userCancelSignal)
          );
          if (cancelled) {
            return this._setState({
              status: 'available',
              downloadedPath: null,
              percent: 0,
              receivedBytes: 0,
              speedBps: 0,
              error: null,
            });
          }
          const finalErr = (abortCtrl.signal.aborted && abortCtrl.signal.reason instanceof Error && abortCtrl.signal.reason.code !== 'USER_CANCEL')
            ? abortCtrl.signal.reason
            : err;
          const msg = (finalErr && finalErr.message) || String(finalErr);
          this._setState({
            status: 'error',
            downloadedPath: null,
            speedBps: 0,
            error: msg,
          });
          throw finalErr;
        }
      } finally {
        this._downloadAbort = null;
        this._downloadPartPath = null;
        this._downloadPromise = null;
      }
    };

    this._downloadPromise = run();
    return this._downloadPromise;
  }

  async cancelDownload() {
    if (this._downloadAbort) {
      const cancelErr = new Error('已取消下载');
      cancelErr.code = 'USER_CANCEL';
      try { this._downloadAbort.abort(cancelErr); } catch (_) { /* ignore */ }
      if (this._downloadPromise) {
        try { await this._downloadPromise; } catch (_) { /* ignore */ }
      }
    }
    if (this._downloadPartPath) {
      try { await fsp.unlink(this._downloadPartPath); } catch (_) { /* ignore */ }
      this._downloadPartPath = null;
    }
    return this._setState({
      status: this.state.updateAvailable ? 'available' : 'idle',
      downloadedPath: null,
      percent: 0,
      receivedBytes: 0,
      speedBps: 0,
      error: null,
    });
  }

  async _stageMacUpdate(downloadedPath, targetApp) {
    const stamp = Date.now();
    const version = sanitizeSegment(this.state.latestVersion || 'next', 'next');
    const stagingDir = path.join(this.updatesDir, `staging-${version}-${stamp}`);
    await ensureDir(stagingDir);

    try {
      await this._execFile('ditto', ['-x', '-k', downloadedPath, stagingDir], { maxBuffer: 16 * 1024 * 1024 });
      const entries = await fsp.readdir(stagingDir, { withFileTypes: true });
      let appEntry = entries.find((e) => e.isDirectory() && e.name.toLowerCase() === 'cinevault.app');
      if (!appEntry) appEntry = entries.find((e) => e.isDirectory() && /\.app$/i.test(e.name));
      if (!appEntry) {
        throw new Error('更新包解压后未找到 CineVault.app');
      }
      const stagedApp = path.join(stagingDir, appEntry.name);

      // Verify ad-hoc / Developer signature before replacing the running app.
      try {
        await this._execFile('codesign', ['--verify', '--deep', '--strict', stagedApp], { maxBuffer: 16 * 1024 * 1024 });
      } catch (err) {
        const detail = (err && (err.stderr || err.message)) ? String(err.stderr || err.message).trim().slice(0, 200) : '';
        throw new Error(`新版本应用签名校验失败，已中止更新${detail ? `：${detail}` : ''}`);
      }

      const backupApp = `${targetApp}.bak.${stamp}`;
      const logFile = path.join(this.updatesDir, `install-${version}-${stamp}.log`);
      const scriptPath = path.join(this.updatesDir, `apply-update-${version}-${stamp}.sh`);
      const scriptContent = buildMacInstallScript({
        pid: this._pid,
        targetApp,
        stagedApp,
        stagingDir,
        backupApp,
        logFile,
      });
      await fsp.writeFile(scriptPath, scriptContent, { mode: 0o755 });
      return { scriptPath, stagingDir, stagedApp, backupApp, logFile };
    } catch (err) {
      try { await fsp.rm(stagingDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
      throw err;
    }
  }

  async _stageWinZipUpdate(downloadedPath, targetDir) {
    const stamp = Date.now();
    const version = sanitizeSegment(this.state.latestVersion || 'next', 'next');
    const stagingDir = path.join(this.updatesDir, `staging-${version}-${stamp}`);
    await ensureDir(stagingDir);

    try {
      const expandCmd = `Expand-Archive -LiteralPath ${psQuote(downloadedPath)} -DestinationPath ${psQuote(stagingDir)} -Force`;
      await this._execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', expandCmd], { maxBuffer: 16 * 1024 * 1024 });

      let stagedRoot = null;
      if (fs.existsSync(path.join(stagingDir, 'CineVault.exe'))) {
        stagedRoot = stagingDir;
      } else {
        const entries = await fsp.readdir(stagingDir, { withFileTypes: true });
        for (const ent of entries) {
          if (ent.isDirectory() && fs.existsSync(path.join(stagingDir, ent.name, 'CineVault.exe'))) {
            stagedRoot = path.join(stagingDir, ent.name);
            break;
          }
        }
      }
      if (!stagedRoot) {
        throw new Error('更新包解压后未找到 CineVault.exe');
      }

      const backupDir = path.join(this.updatesDir, `backup-${version}-${stamp}`);
      const logFile = path.join(this.updatesDir, `install-${version}-${stamp}.log`);
      const scriptPath = path.join(this.updatesDir, `apply-update-${version}-${stamp}.ps1`);
      const scriptContent = buildWinZipInstallScript({
        pid: this._pid,
        targetDir,
        stagedRoot,
        stagingDir,
        backupDir,
        logFile,
      });
      await fsp.writeFile(scriptPath, scriptContent, 'utf8');
      return { scriptPath, stagingDir, stagedRoot, backupDir, logFile };
    } catch (err) {
      try { await fsp.rm(stagingDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
      throw err;
    }
  }

  async quitAndInstall() {
    if (!this.isPackaged) {
      throw new Error('当前为源码开发模式，请通过 git pull 更新');
    }
    const downloadedPath = this.state.downloadedPath;
    if (!downloadedPath || !fs.existsSync(downloadedPath)) {
      throw new Error('尚未下载更新包，请先点击下载更新');
    }

    // Re-verify SHA-256 right before install if an expected checksum exists.
    if (this.state.expectedSha256) {
      const actual = await computeFileSha256(downloadedPath);
      if (actual !== this.state.expectedSha256.toLowerCase()) {
        try { await fsp.unlink(downloadedPath); } catch (_) { /* ignore */ }
        this._setState({
          status: 'error',
          downloadedPath: null,
          checksumVerified: false,
          error: '安装前 SHA-256 复验失败，已删除损坏文件，请重新下载',
        });
        throw new Error('安装前 SHA-256 复验失败，已删除损坏文件，请重新下载');
      }
    }

    ensureDirSync(this.updatesDir);

    if (this.platform === 'darwin') {
      const targetApp = resolveMacAppBundle(this.execPath);
      const locErr = checkMacBundleLocation(targetApp);
      if (locErr) throw new Error(locErr);

      const parentDir = path.dirname(targetApp);
      try {
        this._accessSync(parentDir, fs.constants.W_OK);
        this._accessSync(targetApp, fs.constants.W_OK);
      } catch (_) {
        throw new Error(`当前安装目录无写入权限（${parentDir}），请将 CineVault.app 移至「应用程序」或可写目录后再更新`);
      }

      this._setState({ status: 'installing', error: null });
      let staged;
      try {
        staged = await this._stageMacUpdate(downloadedPath, targetApp);
      } catch (err) {
        this._setState({ status: 'error', error: (err && err.message) || String(err) });
        throw err;
      }

      const child = this._spawn('/bin/sh', [staged.scriptPath], { detached: true, stdio: 'ignore' });
      if (child && typeof child.unref === 'function') child.unref();
      this._quitApp();
      return { ok: true, platform: 'darwin', targetApp, scriptPath: staged.scriptPath };
    }

    if (this.platform === 'win32') {
      const isPortablePkg = this.isPortable || /\.exe$/i.test(downloadedPath);
      if (isPortablePkg) {
        const validPe = await isValidPeExecutable(downloadedPath, this._minPortableBytes);
        if (!validPe) {
          throw new Error('下载的便携版更新文件不是有效的 Windows 可执行程序（PE 校验失败）');
        }
        const targetExe = this.portableExecutableFile || this.execPath;
        const targetDir = path.dirname(targetExe);
        try {
          this._accessSync(targetDir, fs.constants.W_OK);
        } catch (_) {
          throw new Error(`当前程序目录无写入权限（${targetDir}），请以管理员权限运行或移至可写目录`);
        }

        this._setState({ status: 'installing', error: null });
        const stamp = Date.now();
        const version = sanitizeSegment(this.state.latestVersion || 'next', 'next');
        const backupExe = `${targetExe}.bak.${stamp}`;
        const logFile = path.join(this.updatesDir, `install-${version}-${stamp}.log`);
        const scriptPath = path.join(this.updatesDir, `apply-update-${version}-${stamp}.ps1`);
        const scriptContent = buildWinPortableInstallScript({
          pid: this._pid,
          targetExe,
          newExe: downloadedPath,
          backupExe,
          logFile,
        });
        await fsp.writeFile(scriptPath, scriptContent, 'utf8');
        const child = this._spawn('powershell.exe', [
          '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath,
        ], { detached: true, stdio: 'ignore', windowsHide: true });
        if (child && typeof child.unref === 'function') child.unref();
        this._quitApp();
        return { ok: true, platform: 'win32', mode: 'portable', targetExe, scriptPath };
      }

      const targetDir = path.dirname(this.execPath);
      try {
        this._accessSync(targetDir, fs.constants.W_OK);
      } catch (_) {
        throw new Error(`当前程序目录无写入权限（${targetDir}），请以管理员权限运行或移至可写目录`);
      }

      this._setState({ status: 'installing', error: null });
      let staged;
      try {
        staged = await this._stageWinZipUpdate(downloadedPath, targetDir);
      } catch (err) {
        this._setState({ status: 'error', error: (err && err.message) || String(err) });
        throw err;
      }
      const child = this._spawn('powershell.exe', [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', staged.scriptPath,
      ], { detached: true, stdio: 'ignore', windowsHide: true });
      if (child && typeof child.unref === 'function') child.unref();
      this._quitApp();
      return { ok: true, platform: 'win32', mode: 'zip', targetDir, scriptPath: staged.scriptPath };
    }

    throw new Error(`当前平台（${this.platform}）暂不支持应用内自动更新`);
  }
}

module.exports = {
  AppUpdater,
  DEFAULT_UPDATE_URL,
  UPDATER_UA,
  parseSemver,
  compareSemver,
  normalizeUpdateMirror,
  applyDownloadMirror,
  selectPlatformAsset,
  findChecksumAsset,
  parseChecksums,
  parseAssetDigest,
  resolveMacAppBundle,
  checkMacBundleLocation,
  buildMacInstallScript,
  buildWinPortableInstallScript,
  buildWinZipInstallScript,
  computeFileSha256,
  isValidPeExecutable,
};

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

function platformBinDir(platform, arch) {
  if (platform === 'win32') return 'win-x64';
  if (platform === 'darwin') return arch === 'x64' ? 'mac-x64' : 'mac-arm64';
  return `linux-${arch === 'x64' ? 'x64' : 'arm64'}`;
}

/**
 * Locate ffmpeg: packaged resources/bin/<platform>/ first, then repo resources, ffmpeg-static, system PATH.
 */
function findFfmpeg({ resourcesPath = null, repoRoot = null, platform = process.platform, arch = process.arch, extraCandidates = [] } = {}) {
  const binName = platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates = [];
  if (resourcesPath) candidates.push(path.join(resourcesPath, 'bin', platformBinDir(platform, arch), binName));
  if (repoRoot) {
    candidates.push(path.join(repoRoot, 'resources', 'bin', platformBinDir(platform, arch), binName));
    // In dev on Apple Silicon, allow the shipped arm64 binary as fallback even under Rosetta.
    if (platform === 'darwin') candidates.push(path.join(repoRoot, 'resources', 'bin', 'mac-arm64', binName));
  }
  candidates.push(...extraCandidates);
  if (platform === 'darwin') {
    candidates.push('/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg');
  } else if (platform === 'win32') {
    candidates.push('C:\\ffmpeg\\bin\\ffmpeg.exe');
  } else {
    candidates.push('/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg');
  }
  for (const cand of candidates) {
    try {
      if (!cand || !fs.existsSync(cand)) continue;
      const st = fs.statSync(cand);
      if (!st.isFile() || st.size < 10000) continue;
      if (platform !== 'win32') {
        try {
          const mode = st.mode & 0o777;
          if (!(mode & 0o111)) fs.chmodSync(cand, mode | 0o755);
        } catch (_) { /* read-only volume: execute bit may already be set */ }
      }
      return cand;
    } catch (_) { /* try next */ }
  }
  // Dev fallback: ffmpeg-static package (not bundled in the packaged app).
  if (!resourcesPath) {
    try {
      // eslint-disable-next-line global-require, import/no-dynamic-require
      const p = require('ffmpeg-static');
      if (p && fs.existsSync(p)) return p;
    } catch (_) { /* ignore */ }
  }
  // Last resort: resolve from PATH (non-Windows only).
  if (platform !== 'win32') {
    const dirs = String(process.env.PATH || '').split(path.delimiter);
    for (const dir of dirs) {
      const p = path.join(dir, 'ffmpeg');
      try { if (fs.existsSync(p) && fs.statSync(p).isFile()) return p; } catch (_) { /* ignore */ }
    }
  }
  throw new Error('未找到 ffmpeg 可执行文件（应位于 resources/bin/<platform>/ 或系统 PATH）');
}

/** Probe duration and video stream info using `ffmpeg -i` (no ffprobe needed). */
function probeMedia(ffmpegPath, filePath, { spawnImpl = spawn, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(ffmpegPath, ['-hide_banner', '-nostdin', '-i', filePath], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    } catch (err) {
      reject(new Error(`ffmpeg 启动失败：${err.message}`));
      return;
    }
    let out = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
      reject(new Error('读取视频信息超时'));
    }, timeoutMs);
    child.stderr.on('data', (d) => { out += d.toString(); if (out.length > 200000) out = out.slice(-100000); });
    child.on('error', (err) => { if (done) return; done = true; clearTimeout(timer); reject(new Error(`ffmpeg 启动失败：${err.message}`)); });
    child.on('close', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const durMatch = out.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      let durationSec = 0;
      if (durMatch) durationSec = Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3]);
      const videoLine = out.split('\n').find((l) => /Stream #\d+:\d+.*Video:/.test(l)) || '';
      const sizeMatch = videoLine.match(/(\d{2,5})x(\d{2,5})/);
      const width = sizeMatch ? Number(sizeMatch[1]) : 0;
      const height = sizeMatch ? Number(sizeMatch[2]) : 0;
      const vCodec = videoLine.match(/Video:\s*([A-Za-z0-9_\-]+)/);
      const audioLines = out.split('\n').filter((l) => /Stream #\d+:\d+.*Audio:/.test(l));
      const aCodec = audioLines.length ? (audioLines[0].match(/Audio:\s*([A-Za-z0-9_\-]+)/) || [])[1] : '';
      const fmtMatch = out.match(/Input #0,\s*([^,\n]+)/);
      resolve({
        durationSec: Number.isFinite(durationSec) ? Math.round(durationSec * 1000) / 1000 : 0,
        width, height,
        videoCodec: vCodec ? vCodec[1] : '',
        audioCodec: aCodec || '',
        hasAudio: audioLines.length > 0,
        format: fmtMatch ? fmtMatch[1].trim() : '',
      });
    });
  });
}

function parentDirs(appPath, env, home) {
  const dirs = [];
  if (env && env.ProgramFiles) dirs.push(env.ProgramFiles);
  if (env && env['ProgramFiles(x86)']) dirs.push(env['ProgramFiles(x86)']);
  if (env && env.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA, 'Programs'));
  if (env && env.ProgramW6432) dirs.push(env.ProgramW6432);
  return [...new Set(dirs.filter(Boolean))];
}

/**
 * Detect external players in priority order.
 * Returns [{id,label,exists,kind,command,args}] including always-available default opener.
 */
function detectPlayers(platform, { env = process.env, home = os.homedir(), existsSync = fs.existsSync } = {}) {
  const out = [];
  const add = (id, label, kind, command, argsFn, exists = true) => {
    if (!command || !exists) return;
    out.push({ id, label, kind, command, argsFn, exists: true });
  };
  if (platform === 'darwin') {
    for (const base of ['/Applications', path.join(home, 'Applications')]) {
      const cli = path.join(base, 'IINA.app/Contents/MacOS/iina-cli');
      if (existsSync(cli)) { add('iina', 'IINA', 'spawn', cli, (v, s) => (s ? [`--sub=${s}`, v] : [v])); break; }
    }
    if (!out.some((p) => p.id === 'iina')) {
      for (const base of ['/Applications', path.join(home, 'Applications')]) {
        const app = path.join(base, 'IINA.app');
        if (existsSync(app)) { add('iina', 'IINA', 'spawn', '/usr/bin/open', (v, s) => (s ? ['-na', app, '--args', `--sub=${s}`, v] : ['-na', app, v])); break; }
      }
    }
    for (const base of ['/Applications', path.join(home, 'Applications')]) {
      const vlc = path.join(base, 'VLC.app/Contents/MacOS/VLC');
      if (existsSync(vlc)) { add('vlc', 'VLC', 'spawn', vlc, (v, s) => (s ? [`--sub-file=${s}`, v] : [v])); break; }
    }
    for (const mpv of ['/opt/homebrew/bin/mpv', '/usr/local/bin/mpv', '/Applications/mpv.app/Contents/MacOS/mpv', path.join(home, 'Applications/mpv.app/Contents/MacOS/mpv')]) {
      if (existsSync(mpv)) { add('mpv', 'mpv', 'spawn', mpv, (v, s) => (s ? [`--sub-file=${s}`, v] : [v])); break; }
    }
    add('default', '系统默认播放器', 'spawn', '/usr/bin/open', (v) => [v]);
  } else if (platform === 'win32') {
    for (const pf of parentDirs(null, env, home)) {
      for (const exe of ['PotPlayerMini64.exe', 'PotPlayerMini.exe']) {
        const p = path.join(pf, 'DAUM', 'PotPlayer', exe);
        if (existsSync(p)) { add('potplayer', 'PotPlayer', 'spawn', p, (v, s) => (s ? [v, `/sub=${s}`] : [v])); break; }
      }
    }
    for (const pf of parentDirs(null, env, home)) {
      const p = path.join(pf, 'VideoLAN', 'VLC', 'vlc.exe');
      if (existsSync(p)) { add('vlc', 'VLC', 'spawn', p, (v, s) => (s ? [`--sub-file=${s}`, v] : [v])); break; }
    }
    for (const pf of parentDirs(null, env, home)) {
      const p = path.join(pf, 'mpv', 'mpv.exe');
      if (existsSync(p)) { add('mpv', 'mpv', 'spawn', p, (v, s) => (s ? [`--sub-file=${s}`, v] : [v])); break; }
    }
    add('default', '系统默认播放器', 'spawn', 'explorer.exe', (v) => [v]);
  } else {
    for (const vlc of ['/usr/bin/vlc', '/snap/bin/vlc']) {
      if (existsSync(vlc)) { add('vlc', 'VLC', 'spawn', vlc, (v, s) => (s ? [`--sub-file=${s}`, v] : [v])); break; }
    }
    for (const mpv of ['/usr/bin/mpv', '/usr/local/bin/mpv']) {
      if (existsSync(mpv)) { add('mpv', 'mpv', 'spawn', mpv, (v, s) => (s ? [`--sub-file=${s}`, v] : [v])); break; }
    }
    add('default', '系统默认播放器', 'spawn', '/usr/bin/xdg-open', (v) => [v]);
  }
  return out;
}

/** Launch the best available external player with the active subtitle, falling back to the OS default. */
function launchPlayer({ videoPath, subtitlePath = null, platform = process.platform, env = process.env, home = os.homedir(), spawnImpl = spawn, existsSync = fs.existsSync } = {}) {
  if (!videoPath || !existsSync(videoPath)) throw new Error('视频文件不存在或硬盘未连接');
  const sub = subtitlePath && existsSync(subtitlePath) ? subtitlePath : null;
  const players = detectPlayers(platform, { env, home, existsSync });
  const chosen = players[0];
  if (!chosen) throw new Error('未找到可用的播放器');
  const args = chosen.argsFn(videoPath, sub);
  let child;
  try {
    child = spawnImpl(chosen.command, args, { detached: true, stdio: 'ignore', windowsHide: false });
  } catch (err) {
    throw new Error(`启动 ${chosen.label} 失败：${err.message}`);
  }
  if (child && typeof child.unref === 'function') child.unref();
  return { player: chosen.id, playerLabel: chosen.label, command: chosen.command, args, subtitleApplied: Boolean(sub) && chosen.id !== 'default' };
}

module.exports = { findFfmpeg, probeMedia, detectPlayers, launchPlayer, platformBinDir };

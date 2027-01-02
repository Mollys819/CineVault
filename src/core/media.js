'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { normalizeSubtitleLang, detectLangFromText, langLabel, iso639_2FromLang } = require('./subtitle-lang');

const SUB_PROBE_VERSION = 3;

const TEXT_SUB_CODECS = new Set([
  'subrip', 'srt', 'ass', 'ssa', 'webvtt', 'vtt', 'mov_text', 'tx3g', 'text', 'utf8', 'smi', 'sami', 'microdvd', 'subviewer',
]);
const BITMAP_SUB_CODECS = new Set([
  'hdmv_pgs_subtitle', 'pgssub', 'dvd_subtitle', 'dvdsub', 'vobsub', 'dvb_subtitle', 'dvbsub', 'xsub', 'dvb_teletext',
]);
const BLOCKED_REMUX_EXTS = new Set(['.ts', '.m2ts', '.mts', '.rmvb', '.rm', '.vob', '.iso', '.ifo']);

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
        } catch (_) { /* read-only volume */ }
      }
      return cand;
    } catch (_) { /* try next */ }
  }
  if (!resourcesPath) {
    try {
      // eslint-disable-next-line global-require, import/no-dynamic-require
      const p = require('ffmpeg-static');
      if (p && fs.existsSync(p)) return p;
    } catch (_) { /* ignore */ }
  }
  if (platform !== 'win32') {
    const dirs = String(process.env.PATH || '').split(path.delimiter);
    for (const dir of dirs) {
      const p = path.join(dir, 'ffmpeg');
      try { if (fs.existsSync(p) && fs.statSync(p).isFile()) return p; } catch (_) { /* ignore */ }
    }
  }
  throw new Error('未找到 ffmpeg 可执行文件（应位于 resources/bin/<platform>/ 或系统 PATH）');
}

/**
 * Pure parser for `ffmpeg -i <file>` stderr output.
 * Extracts duration, video/audio streams, Dolby Vision flag, and full multi-track subtitle metadata.
 */
function parseFfmpegProbeOutput(out) {
  const text = String(out || '');
  const lines = text.split(/\r?\n/);

  const durMatch = text.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  let durationSec = 0;
  if (durMatch) durationSec = Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3]);

  const fmtMatch = text.match(/Input #0,\s*([^,\s]+)/);
  const format = fmtMatch ? fmtMatch[1] : '';

  const videoLines = lines.filter((l) => /^\s*Stream #0:\d+.*Video:/.test(l));
  const videoLine = videoLines[0] || '';
  const sizeMatch = videoLine.match(/(\d{2,5})x(\d{2,5})/);
  const width = sizeMatch ? Number(sizeMatch[1]) : 0;
  const height = sizeMatch ? Number(sizeMatch[2]) : 0;
  const vCodec = (videoLine.match(/Video:\s*([A-Za-z0-9_\-]+)/) || [])[1] || '';

  const audioLines = lines.filter((l) => /^\s*Stream #0:\d+.*Audio:/.test(l));
  const aCodec = audioLines.length ? ((audioLines[0].match(/Audio:\s*([A-Za-z0-9_\-]+)/) || [])[1] || '') : '';

  // Dolby Vision detection (dvhe / dvh1 / DOVI configuration record)
  const hasDolbyVision = /\b(?:dvhe|dvh1|dav1)\b|DOVI configuration record|Dolby Vision/i.test(text);

  // Parse all subtitle streams including following Metadata blocks
  const subtitleStreams = [];
  let subIdx = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const m = line.match(/^\s*Stream #0:(\d+)(?:\[[^\]]*\])?(?:\(([^)]*)\))?:\s*Subtitle:\s*([A-Za-z0-9_\-]+)(.*)$/);
    if (!m) continue;
    const streamIndex = Number(m[1]);
    const rawLang = String(m[2] || '').trim();
    const codec = String(m[3] || '').trim().toLowerCase();
    const tail = String(m[4] || '');
    const isDefault = /\(default\)/i.test(tail);
    const isForced = /\(forced\)/i.test(tail);

    let title = '';
    let metaLang = '';
    // Scan subsequent indented metadata lines until the next Stream / Chapter / Output / non-indented section
    let inMetadata = false;
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j];
      if (/^\s*Stream #\d+:\d+/.test(next) || /^\s*Chapter #/.test(next) || /^Output #/.test(next) || /^At least one output/.test(next)) break;
      if (/^\s*Metadata\s*:/i.test(next)) { inMetadata = true; continue; }
      if (/^\s*Side data\s*:/i.test(next)) { inMetadata = false; continue; }
      if (inMetadata) {
        const kv = next.match(/^\s+([A-Za-z0-9_\-]+)\s*:\s*(.+)$/);
        if (kv) {
          const k = kv[1].toLowerCase();
          const v = kv[2].trim();
          if (k === 'title' && !title) title = v;
          if (k === 'language' && !metaLang) metaLang = v;
        }
      }
    }

    const effectiveRawLang = (rawLang && rawLang.toLowerCase() !== 'und') ? rawLang : (metaLang || rawLang || 'und');
    const langCode = normalizeSubtitleLang(effectiveRawLang, title);
    const isBitmap = BITMAP_SUB_CODECS.has(codec);
    const isText = TEXT_SUB_CODECS.has(codec) || (!isBitmap && /srt|ass|ssa|text|vtt|tx3g/i.test(codec));

    subtitleStreams.push({
      streamIndex,
      subIndex: subIdx,
      codec,
      isText,
      isBitmap,
      rawLang: effectiveRawLang || 'und',
      title,
      langCode,
      langLabel: langLabel(langCode),
      isDefault,
      isForced,
    });
    subIdx += 1;
  }

  return {
    durationSec,
    width,
    height,
    videoCodec: vCodec,
    videoCount: videoLines.length,
    audioCodec: aCodec,
    audioCount: audioLines.length,
    hasAudio: audioLines.length > 0,
    format,
    hasDolbyVision,
    subtitleStreams,
    embeddedSubCount: subtitleStreams.length,
    hasEmbeddedSub: subtitleStreams.length > 0,
    subProbeVersion: SUB_PROBE_VERSION,
  };
}

/**
 * Quickly sample the first few minutes of an embedded text subtitle track via ffmpeg
 * so untagged (`und`) or generic Chinese (`zh`) tracks can be reliably classified.
 */
function sampleEmbeddedSubtitleText(ffmpegPath, filePath, subIndex, { spawnImpl = spawn, timeoutMs = 8000, maxBytes = 65536 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(ffmpegPath, [
        '-hide_banner', '-nostdin', '-loglevel', 'error',
        '-i', filePath,
        '-t', '300',
        '-vn', '-an', '-dn',
        '-map', `0:s:${subIndex}`,
        '-f', 'srt',
        'pipe:1',
      ], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    } catch (_) {
      resolve('');
      return;
    }
    let out = '';
    let done = false;
    const finish = (text) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(text);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
      finish(out);
    }, timeoutMs);
    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        if (done) return;
        out += chunk.toString('utf8');
        if (out.length >= maxBytes) {
          out = out.slice(0, maxBytes);
          try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
          finish(out);
        }
      });
    }
    child.on('error', () => finish(''));
    child.on('close', () => finish(out));
  });
}

/** Probe duration, video/audio streams, and all embedded subtitle tracks using `ffmpeg -i`. */
async function probeMedia(ffmpegPath, filePath, { spawnImpl = spawn, timeoutMs = 30000, sampleSubtitles = true, sampleTimeoutMs = 8000 } = {}) {
  const probed = await new Promise((resolve, reject) => {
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
    child.stderr.on('data', (d) => { out += d.toString(); if (out.length > 250000) out = out.slice(-150000); });
    child.on('error', (err) => { if (done) return; done = true; clearTimeout(timer); reject(new Error(`ffmpeg 启动失败：${err.message}`)); });
    child.on('close', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(parseFfmpegProbeOutput(out));
    });
  });

  if (sampleSubtitles && probed && Array.isArray(probed.subtitleStreams) && probed.subtitleStreams.length) {
    for (const st of probed.subtitleStreams) {
      if (!st || !st.isText || st.isBitmap) continue;
      if (st.langCode !== 'und' && st.langCode !== 'zh') continue;
      try {
        const sample = await sampleEmbeddedSubtitleText(ffmpegPath, filePath, st.subIndex, { spawnImpl, timeoutMs: sampleTimeoutMs });
        if (!sample || !sample.trim()) continue;
        const detected = detectLangFromText(sample);
        const detectedCode = typeof detected === 'string' ? detected : (detected && detected.langCode);
        if (detectedCode && detectedCode !== 'und') {
          st.langCode = detectedCode;
          st.langLabel = langLabel(detectedCode);
          st.langSampled = true;
        }
      } catch (_) {
        // Sampling is best-effort; keep probed metadata on failure.
      }
    }
  }
  return probed;
}

function runFfmpegCommand(ffmpegPath, args, { spawnImpl = spawn, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      reject(new Error(`ffmpeg 启动失败：${err.message}`));
      return;
    }
    let stdout = '';
    let stderr = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
      reject(new Error('ffmpeg 执行超时'));
    }, timeoutMs);
    if (child.stdout) child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    if (child.stderr) child.stderr.on('data', (d) => { stderr += d.toString('utf8'); if (stderr.length > 120000) stderr = stderr.slice(-80000); });
    child.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(new Error(`ffmpeg 启动失败：${err.message}`));
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else {
        const tail = stderr.trim().split(/\r?\n/).slice(-4).join(' | ');
        reject(new Error(`ffmpeg 失败 (exit ${code})${tail ? `：${tail}` : ''}`));
      }
    });
  });
}

/**
 * Losslessly extract an embedded text subtitle track (`0:s:<subIndex>`) to SRT or ASS text.
 */
async function extractEmbeddedSubtitle(ffmpegPath, videoPath, subIndex = 0, { codec = 'subrip', preferFormat = null, spawnImpl = spawn, timeoutMs = 120000 } = {}) {
  if (!videoPath || !fs.existsSync(videoPath)) throw new Error('视频文件不存在或硬盘未连接');
  const idx = Number(subIndex);
  if (!Number.isInteger(idx) || idx < 0) throw new Error('无效的内置字幕轨序号');
  if (BITMAP_SUB_CODECS.has(String(codec || '').toLowerCase())) {
    throw new Error('该内置字幕轨为位图格式（PGS/VobSub），无法直接提取文本；请使用在线字幕搜索或抓取外语文本字幕后由 AI 翻译');
  }
  const wantAss = preferFormat === 'ass' || (!preferFormat && (codec === 'ass' || codec === 'ssa'));
  const format = wantAss ? 'ass' : 'srt';
  const subCodec = wantAss ? 'ass' : 'srt';
  const tmpFile = path.join(os.tmpdir(), `cinevault-extract-${Date.now()}-${Math.random().toString(16).slice(2)}.${format}`);
  try {
    await runFfmpegCommand(ffmpegPath, [
      '-hide_banner', '-nostdin', '-y',
      '-i', videoPath,
      '-vn', '-an', '-dn',
      '-map', `0:s:${idx}`,
      '-c:s', subCodec,
      tmpFile,
    ], { spawnImpl, timeoutMs });
    const text = fs.readFileSync(tmpFile, 'utf8');
    if (!text.trim()) throw new Error('提取到的内置字幕内容为空');
    return { text, ext: `.${format}` };
  } finally {
    try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch (_) { /* ignore */ }
  }
}

/**
 * Guardrails before running lossless container-level remux (`ffmpeg -c copy`):
 *  - Video file exists & parent directory is writable (blocks read-only external disks / APFS snapshots).
 *  - Container extension is supported (blocks `.ts`, `.m2ts`, `.rmvb`, `.vob`, `.iso`).
 *  - Not Dolby Vision (`dvhe`/`dvh1`), which ffmpeg remux can strip RPU metadata from.
 *  - Free disk space >= 1.15 * fileSize + 200 MB.
 */
function checkRemuxSafety(videoPath, probeInfo = null, { statfsSync = fs.statfsSync, accessSync = fs.accessSync } = {}) {
  const issues = [];
  if (!videoPath || !fs.existsSync(videoPath)) {
    return { safe: false, issues: ['视频文件不存在或硬盘未连接'], requiredBytes: 0, freeBytes: 0, fileSize: 0 };
  }
  const ext = path.extname(videoPath).toLowerCase();
  if (BLOCKED_REMUX_EXTS.has(ext)) {
    issues.push(`容器格式 ${ext} 不支持安全无损重封装，建议使用外挂覆盖或播放器禁轨方案`);
  }
  if (probeInfo && probeInfo.hasDolbyVision) {
    issues.push('检测到杜比视界（Dolby Vision）视频流，为防元数据丢失已拦截重封装，请使用外挂覆盖方案');
  }
  const dir = path.dirname(videoPath);
  try {
    accessSync(dir, fs.constants.W_OK);
  } catch (_) {
    issues.push('视频所在目录为只读（如只读 NTFS 移动硬盘），无法执行重封装');
  }
  let fileSize = 0;
  try { fileSize = fs.statSync(videoPath).size; } catch (_) { fileSize = 0; }
  const requiredBytes = Math.ceil(fileSize * 1.15) + 200 * 1024 * 1024;
  let freeBytes = Infinity;
  if (typeof statfsSync === 'function') {
    try {
      const stfs = statfsSync(dir);
      const bavail = Number(stfs.bavail || 0);
      const bsize = Number(stfs.bsize || 0);
      if (bavail >= 0 && bsize > 0) freeBytes = bavail * bsize;
    } catch (_) { /* ignore if statfs unsupported */ }
  }
  if (Number.isFinite(freeBytes) && freeBytes < requiredBytes) {
    const needMb = Math.ceil(requiredBytes / (1024 * 1024));
    const availMb = Math.floor(freeBytes / (1024 * 1024));
    issues.push(`磁盘剩余空间不足（需至少 ${needMb} MB，当前剩余 ${availMb} MB）`);
  }
  return {
    safe: issues.length === 0,
    issues,
    fileSize,
    requiredBytes,
    freeBytes: Number.isFinite(freeBytes) ? freeBytes : null,
  };
}

function backupVideoPathFor(videoPath) {
  return `${videoPath}.orig_video.bak`;
}

/**
 * Lossless container-level remux (`ffmpeg -c copy`):
 *  - mode = 'strip_embedded': removes all embedded subtitle streams while preserving all video/audio/chapters.
 *  - mode = 'replace_with_target': removes all existing embedded subtitle streams and embeds `subtitlePath`
 *    as the sole default target-language subtitle stream.
 *
 * Safety workflow:
 *  1) checkRemuxSafety (read-only disk, >= 1.15x + 200MB free space, block Dolby Vision & .ts/.m2ts/.rmvb)
 *  2) Write to same-directory temp file
 *  3) Re-probe temp file to verify video, audio, duration, and subtitle stream counts
 *  4) Back up original video to `<videoPath>.orig_video.bak` (preserving an existing original backup if present)
 *  5) Atomic rename temp file -> videoPath (rollback on failure)
 */
async function remuxVideoSubtitles(ffmpegPath, {
  videoPath,
  mode = 'strip_embedded',
  subtitlePath = null,
  subtitleLang = 'zh-CN',
  subtitleTitle = '',
  probeInfo = null,
  spawnImpl = spawn,
  statfsSync = fs.statfsSync,
  accessSync = fs.accessSync,
  timeoutMs = 600000,
} = {}) {
  if (!['strip_embedded', 'replace_with_target'].includes(mode)) {
    throw new Error(`不支持的重封装模式：${mode}`);
  }
  const origProbe = probeInfo || await probeMedia(ffmpegPath, videoPath, { spawnImpl });
  const safety = checkRemuxSafety(videoPath, origProbe, { statfsSync, accessSync });
  if (!safety.safe) {
    throw new Error(`安全检查未通过：${safety.issues.join('；')}`);
  }
  if (mode === 'replace_with_target') {
    if (!subtitlePath || !fs.existsSync(subtitlePath)) {
      throw new Error('缺少用于替换嵌入的目标语言字幕文件');
    }
  }

  const dir = path.dirname(videoPath);
  const ext = path.extname(videoPath).toLowerCase();
  const base = path.basename(videoPath, path.extname(videoPath));
  const tmpPath = path.join(dir, `${base}.cinevault_remux_${Date.now()}${ext}`);
  const bakPath = backupVideoPathFor(videoPath);

  const isMp4Family = ext === '.mp4' || ext === '.m4v' || ext === '.mov';
  const args = ['-hide_banner', '-nostdin', '-y', '-i', videoPath];
  if (mode === 'replace_with_target') {
    args.push('-i', subtitlePath);
    args.push('-map', '0:v', '-map', '0:a?', '-map', '1:0', '-map_chapters', '0');
    args.push('-c:v', 'copy', '-c:a', 'copy');
    if (!isMp4Family) {
      args.push('-map', '0:t?', '-c:t', 'copy');
    }
    const subExt = path.extname(subtitlePath).toLowerCase();
    const outSubCodec = isMp4Family ? 'mov_text' : (subExt === '.ass' || subExt === '.ssa' ? 'ass' : 'subrip');
    args.push('-c:s', outSubCodec);
    args.push('-disposition:s:0', 'default');
    args.push('-metadata:s:s:0', `language=${iso639_2FromLang(subtitleLang)}`);
    args.push('-metadata:s:s:0', `title=${subtitleTitle || langLabel(subtitleLang)}`);
  } else {
    args.push('-map', '0', '-map', '-0:s', '-c', 'copy');
  }
  if (isMp4Family) args.push('-movflags', '+faststart');
  args.push(tmpPath);

  try {
    await runFfmpegCommand(ffmpegPath, args, { spawnImpl, timeoutMs });
    if (!fs.existsSync(tmpPath) || fs.statSync(tmpPath).size < 1024) {
      throw new Error('重封装输出文件无效或过小');
    }
    const newProbe = await probeMedia(ffmpegPath, tmpPath, { spawnImpl });
    if (origProbe.videoCount > 0 && newProbe.videoCount < 1) {
      throw new Error('重封装校验失败：输出文件缺失视频流');
    }
    if (origProbe.audioCount > 0 && newProbe.audioCount < origProbe.audioCount) {
      throw new Error(`重封装校验失败：音轨数量不匹配（原 ${origProbe.audioCount}，新 ${newProbe.audioCount}）`);
    }
    if (origProbe.durationSec > 1 && Math.abs(newProbe.durationSec - origProbe.durationSec) > Math.max(2, origProbe.durationSec * 0.02)) {
      throw new Error(`重封装校验失败：时长异常（原 ${origProbe.durationSec.toFixed(1)}s，新 ${newProbe.durationSec.toFixed(1)}s）`);
    }
    const expectedSubCount = mode === 'replace_with_target' ? 1 : 0;
    if (newProbe.embeddedSubCount !== expectedSubCount) {
      throw new Error(`重封装校验失败：内置字幕轨数量为 ${newProbe.embeddedSubCount}（期望 ${expectedSubCount}）`);
    }

    // Atomic backup + swap: preserve original `.orig_video.bak` if it already exists from a prior remux
    const hadBackup = fs.existsSync(bakPath);
    if (!hadBackup) {
      fs.renameSync(videoPath, bakPath);
    } else {
      fs.unlinkSync(videoPath);
    }
    try {
      fs.renameSync(tmpPath, videoPath);
    } catch (swapErr) {
      if (!hadBackup && fs.existsSync(bakPath) && !fs.existsSync(videoPath)) {
        try { fs.renameSync(bakPath, videoPath); } catch (_) { /* ignore */ }
      }
      throw new Error(`原子替换视频文件失败：${swapErr.message}`);
    }

    return {
      ok: true,
      mode,
      videoPath,
      backupPath: bakPath,
      probe: newProbe,
    };
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) { /* ignore */ }
    throw err;
  }
}

/**
 * Restore the original un-remuxed video from `<videoPath>.orig_video.bak`.
 */
function restoreOriginalVideo(videoPath) {
  const bakPath = backupVideoPathFor(videoPath);
  if (!fs.existsSync(bakPath)) {
    throw new Error('未找到原视频备份文件（.orig_video.bak）');
  }
  const st = fs.statSync(bakPath);
  if (!st.isFile() || st.size < 1024) {
    throw new Error('原视频备份文件无效或已损坏');
  }
  const tmpDiscard = `${videoPath}.cinevault_discard_${Date.now()}`;
  const hadCurrent = fs.existsSync(videoPath);
  if (hadCurrent) fs.renameSync(videoPath, tmpDiscard);
  try {
    fs.renameSync(bakPath, videoPath);
  } catch (err) {
    if (hadCurrent && fs.existsSync(tmpDiscard) && !fs.existsSync(videoPath)) {
      try { fs.renameSync(tmpDiscard, videoPath); } catch (_) { /* ignore */ }
    }
    throw new Error(`还原原视频失败：${err.message}`);
  }
  try { if (fs.existsSync(tmpDiscard)) fs.unlinkSync(tmpDiscard); } catch (_) { /* ignore */ }
  return { ok: true, videoPath, restoredFrom: bakPath };
}

function parentDirs(p, env, home) {
  const dirs = [];
  if (env && env.ProgramFiles) dirs.push(env.ProgramFiles);
  if (env && env['ProgramFiles(x86)']) dirs.push(env['ProgramFiles(x86)']);
  if (env && env.LOCALAPPDATA) {
    dirs.push(path.join(env.LOCALAPPDATA, 'Programs'));
    dirs.push(env.LOCALAPPDATA);
  }
  if (env && env.ProgramW6432) dirs.push(env.ProgramW6432);
  if (home) dirs.push(path.join(home, 'scoop', 'shims'));
  return [...new Set(dirs.filter(Boolean))];
}

function findInPath(binNames, { env = process.env, platform = process.platform, existsSync = fs.existsSync } = {}) {
  const rawPath = (env && (env.PATH || env.Path || env.path)) || '';
  if (!rawPath) return null;
  const sep = platform === 'win32' ? ';' : ':';
  const dirs = rawPath.split(sep).map((s) => s.trim()).filter(Boolean);
  for (const dir of dirs) {
    for (const name of binNames) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function buildCustomPlayerEntry(customPath, platform, existsSync = fs.existsSync) {
  const raw = String(customPath || '').trim();
  if (!raw || !existsSync(raw)) return null;
  const baseName = path.basename(raw).toLowerCase();
  const label = path.basename(raw).replace(/\.(app|exe)$/i, '') || '自定义播放器';
  if (platform === 'darwin' && baseName.endsWith('.app')) {
    const iinaCli = path.join(raw, 'Contents/MacOS/iina-cli');
    if (baseName.includes('iina') && existsSync(iinaCli)) {
      return { id: 'custom', label, kind: 'spawn', command: iinaCli, argsFn: (v, s) => (s ? [`--sub=${s}`, '--mpv-secondary-sid=no', v] : [v]), exists: true, supportsSubCli: true };
    }
    const vlcBin = path.join(raw, 'Contents/MacOS/VLC');
    if (baseName.includes('vlc') && existsSync(vlcBin)) {
      return { id: 'custom', label, kind: 'spawn', command: vlcBin, argsFn: (v, s) => (s ? [`--sub-file=${s}`, v] : [v]), exists: true, supportsSubCli: true };
    }
    const mpvBin = path.join(raw, 'Contents/MacOS/mpv');
    if (baseName.includes('mpv') && existsSync(mpvBin)) {
      return { id: 'custom', label, kind: 'spawn', command: mpvBin, argsFn: (v, s) => (s ? ['--sid=auto', '--secondary-sid=no', `--sub-file=${s}`, v] : [v]), exists: true, supportsSubCli: true };
    }
    return { id: 'custom', label, kind: 'spawn', command: '/usr/bin/open', argsFn: (v) => ['-a', raw, v], exists: true, supportsSubCli: false };
  }
  if (baseName.includes('iina-cli')) {
    return { id: 'custom', label: 'IINA', kind: 'spawn', command: raw, argsFn: (v, s) => (s ? [`--sub=${s}`, '--mpv-secondary-sid=no', v] : [v]), exists: true, supportsSubCli: true };
  }
  if (baseName.includes('mpv')) {
    return { id: 'custom', label: 'mpv', kind: 'spawn', command: raw, argsFn: (v, s) => (s ? ['--sid=auto', '--secondary-sid=no', `--sub-file=${s}`, v] : [v]), exists: true, supportsSubCli: true };
  }
  if (baseName.includes('vlc')) {
    return { id: 'custom', label: 'VLC', kind: 'spawn', command: raw, argsFn: (v, s) => (s ? [`--sub-file=${s}`, v] : [v]), exists: true, supportsSubCli: true };
  }
  if (baseName.includes('potplayer')) {
    return { id: 'custom', label: 'PotPlayer', kind: 'spawn', command: raw, argsFn: (v, s) => (s ? [v, `/sub=${s}`] : [v]), exists: true, supportsSubCli: true };
  }
  if (baseName.includes('mpc-hc') || baseName.includes('mpc-be')) {
    return { id: 'custom', label, kind: 'spawn', command: raw, argsFn: (v, s) => (s ? [v, '/sub', s] : [v]), exists: true, supportsSubCli: true };
  }
  return { id: 'custom', label, kind: 'spawn', command: raw, argsFn: (v) => [v], exists: true, supportsSubCli: false };
}

/**
 * Detect external players in priority order.
 * Hardened to disable secondary/wrong-language embedded tracks when launching with a CineVault subtitle:
 *  - IINA: `--sub=<s> --mpv-secondary-sid=no`
 *  - mpv:  `--sid=auto --secondary-sid=no --sub-file=<s>`
 *  - VLC:  `--sub-file=<s>`
 *  - PotPlayer: `/sub=<s>`
 *  - MPC-HC / MPC-BE: `/sub <s>`
 */
function detectPlayers(platform, { env = process.env, home = os.homedir(), existsSync = fs.existsSync, customPlayerPath = '' } = {}) {
  const out = [];
  const seenIds = new Set();
  const add = (id, label, kind, command, argsFn, exists = true, supportsSubCli = true) => {
    if (!command || !exists || seenIds.has(id)) return;
    seenIds.add(id);
    out.push({ id, label, kind, command, argsFn, exists: true, supportsSubCli });
  };

  if (customPlayerPath) {
    const custom = buildCustomPlayerEntry(customPlayerPath, platform, existsSync);
    if (custom) {
      seenIds.add(custom.id);
      out.push(custom);
    }
  }

  if (platform === 'darwin') {
    const appBases = ['/Applications', path.join(home, 'Applications')];
    for (const base of appBases) {
      const cli = path.join(base, 'IINA.app/Contents/MacOS/iina-cli');
      if (existsSync(cli)) {
        add('iina', 'IINA', 'spawn', cli, (v, s) => (s ? [`--sub=${s}`, '--mpv-secondary-sid=no', v] : [v]), true, true);
        break;
      }
    }
    if (!seenIds.has('iina')) {
      for (const base of appBases) {
        const app = path.join(base, 'IINA.app');
        if (existsSync(app)) {
          // Without iina-cli, /usr/bin/open -a opens in existing/new IINA reliably without duplicate crashy instances.
          add('iina', 'IINA', 'spawn', '/usr/bin/open', (v) => ['-a', app, v], true, false);
          break;
        }
      }
    }
    for (const base of appBases) {
      const vlc = path.join(base, 'VLC.app/Contents/MacOS/VLC');
      if (existsSync(vlc)) { add('vlc', 'VLC', 'spawn', vlc, (v, s) => (s ? [`--sub-file=${s}`, v] : [v])); break; }
    }
    const mpvCandidates = [
      '/opt/homebrew/bin/mpv',
      '/usr/local/bin/mpv',
      '/Applications/mpv.app/Contents/MacOS/mpv',
      path.join(home, 'Applications/mpv.app/Contents/MacOS/mpv'),
      findInPath(['mpv'], { env, platform, existsSync }),
    ].filter(Boolean);
    for (const mpv of mpvCandidates) {
      if (existsSync(mpv)) {
        add('mpv', 'mpv', 'spawn', mpv, (v, s) => (s ? ['--sid=auto', '--secondary-sid=no', `--sub-file=${s}`, v] : [v]));
        break;
      }
    }
    const macAppFallbacks = [
      ['infuse', 'Infuse', 'Infuse.app'],
      ['movist-pro', 'Movist Pro', 'Movist Pro.app'],
      ['movist', 'Movist', 'Movist.app'],
      ['elmedia', 'Elmedia Player', 'Elmedia Video Player.app'],
    ];
    for (const [id, label, appName] of macAppFallbacks) {
      for (const base of appBases) {
        const app = path.join(base, appName);
        if (existsSync(app)) {
          add(id, label, 'spawn', '/usr/bin/open', (v) => ['-a', app, v], true, false);
          break;
        }
      }
    }
    add('default', '系统默认播放器', 'spawn', '/usr/bin/open', (v) => [v], true, false);
    for (const qt of ['/System/Applications/QuickTime Player.app', '/Applications/QuickTime Player.app']) {
      if (existsSync(qt)) {
        add('quicktime', 'QuickTime Player', 'spawn', '/usr/bin/open', (v) => ['-a', qt, v], true, false);
        break;
      }
    }
  } else if (platform === 'win32') {
    const dirs = parentDirs(null, env, home);
    for (const pf of dirs) {
      for (const exe of ['PotPlayerMini64.exe', 'PotPlayerMini.exe', 'PotPlayer64.exe', 'PotPlayer.exe']) {
        const p = path.join(pf, 'DAUM', 'PotPlayer', exe);
        if (existsSync(p)) { add('potplayer', 'PotPlayer', 'spawn', p, (v, s) => (s ? [v, `/sub=${s}`] : [v])); break; }
      }
      if (seenIds.has('potplayer')) break;
    }
    if (!seenIds.has('potplayer')) {
      const p = findInPath(['PotPlayerMini64.exe', 'PotPlayerMini.exe', 'PotPlayer64.exe', 'PotPlayer.exe'], { env, platform, existsSync });
      if (p) add('potplayer', 'PotPlayer', 'spawn', p, (v, s) => (s ? [v, `/sub=${s}`] : [v]));
    }
    for (const pf of dirs) {
      const p = path.join(pf, 'VideoLAN', 'VLC', 'vlc.exe');
      if (existsSync(p)) { add('vlc', 'VLC', 'spawn', p, (v, s) => (s ? [`--sub-file=${s}`, v] : [v])); break; }
    }
    if (!seenIds.has('vlc')) {
      const p = findInPath(['vlc.exe'], { env, platform, existsSync });
      if (p) add('vlc', 'VLC', 'spawn', p, (v, s) => (s ? [`--sub-file=${s}`, v] : [v]));
    }
    for (const pf of dirs) {
      const p = path.join(pf, 'mpv', 'mpv.exe');
      if (existsSync(p)) { add('mpv', 'mpv', 'spawn', p, (v, s) => (s ? ['--sid=auto', '--secondary-sid=no', `--sub-file=${s}`, v] : [v])); break; }
    }
    if (!seenIds.has('mpv')) {
      const p = findInPath(['mpv.exe'], { env, platform, existsSync });
      if (p) add('mpv', 'mpv', 'spawn', p, (v, s) => (s ? ['--sid=auto', '--secondary-sid=no', `--sub-file=${s}`, v] : [v]));
    }
    for (const pf of dirs) {
      for (const rel of [
        ['MPC-HC', 'mpc-hc64.exe'],
        ['MPC-HC', 'mpc-hc.exe'],
        ['K-Lite Codec Pack', 'MPC-HC64', 'mpc-hc64.exe'],
      ]) {
        const p = path.join(pf, ...rel);
        if (existsSync(p)) { add('mpc-hc', 'MPC-HC', 'spawn', p, (v, s) => (s ? [v, '/sub', s] : [v])); break; }
      }
      if (seenIds.has('mpc-hc')) break;
    }
    for (const pf of dirs) {
      for (const rel of [
        ['MPC-BE x64', 'mpc-be64.exe'],
        ['MPC-BE', 'mpc-be64.exe'],
        ['MPC-BE', 'mpc-be.exe'],
      ]) {
        const p = path.join(pf, ...rel);
        if (existsSync(p)) { add('mpc-be', 'MPC-BE', 'spawn', p, (v, s) => (s ? [v, '/sub', s] : [v])); break; }
      }
      if (seenIds.has('mpc-be')) break;
    }
    add('default', '系统默认播放器', 'spawn', 'explorer.exe', (v) => [v], true, false);
  } else {
    for (const vlc of ['/usr/bin/vlc', '/snap/bin/vlc', findInPath(['vlc'], { env, platform, existsSync })].filter(Boolean)) {
      if (existsSync(vlc)) { add('vlc', 'VLC', 'spawn', vlc, (v, s) => (s ? [`--sub-file=${s}`, v] : [v])); break; }
    }
    for (const mpv of ['/usr/bin/mpv', '/usr/local/bin/mpv', findInPath(['mpv'], { env, platform, existsSync })].filter(Boolean)) {
      if (existsSync(mpv)) { add('mpv', 'mpv', 'spawn', mpv, (v, s) => (s ? ['--sid=auto', '--secondary-sid=no', `--sub-file=${s}`, v] : [v])); break; }
    }
    add('default', '系统默认播放器', 'spawn', '/usr/bin/xdg-open', (v) => [v], true, false);
  }
  return out;
}

/**
 * Spawn a single player candidate and verify it does not immediately emit an error or exit non-zero.
 */
function trySpawnCandidate(chosen, args, { spawnImpl = spawn, verifyMs = 300 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(chosen.command, args, { detached: true, stdio: 'ignore', windowsHide: false });
    } catch (err) {
      resolve({ ok: false, error: err && err.message ? err.message : String(err) });
      return;
    }
    if (!child || typeof child.once !== 'function') {
      if (child && typeof child.unref === 'function') child.unref();
      resolve({ ok: true });
      return;
    }
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (typeof child.removeListener === 'function') {
        child.removeListener('error', onError);
        child.removeListener('exit', onExit);
      }
      if (res.ok && typeof child.unref === 'function') child.unref();
      resolve(res);
    };
    const onError = (err) => finish({ ok: false, error: err && err.message ? err.message : String(err) });
    const onExit = (code, signal) => {
      if (code === 0 || (chosen.command === 'explorer.exe' && code === 1)) {
        finish({ ok: true });
      } else {
        finish({ ok: false, error: `进程退出 (code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''})` });
      }
    };
    child.once('error', onError);
    child.once('exit', onExit);
    const timer = setTimeout(() => finish({ ok: true }), verifyMs);
  });
}

/**
 * Launch the best available external player with the active subtitle.
 * Verifies process startup and falls back across detected players, ending with Electron `shell.openPath` when provided.
 */
async function launchPlayer({
  videoPath,
  subtitlePath = null,
  customPlayerPath = '',
  preferredPlayerId = '',
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
  spawnImpl = spawn,
  existsSync = fs.existsSync,
  openPathFallback = null,
  verifyMs = 300,
} = {}) {
  if (!videoPath || !existsSync(videoPath)) throw new Error('视频文件不存在或硬盘未连接');
  const trimmedCustom = String(customPlayerPath || '').trim();
  const customMissing = Boolean(trimmedCustom) && !existsSync(trimmedCustom);
  const sub = subtitlePath && existsSync(subtitlePath) ? subtitlePath : null;
  const players = detectPlayers(platform, { env, home, existsSync, customPlayerPath: customMissing ? '' : trimmedCustom });
  const errors = [];
  if (customMissing) errors.push(`自定义播放器路径不存在：${trimmedCustom}`);

  // Preferred player goes first. If it is not detected (or is 'default' without a shell fallback),
  // fall back to the original auto priority order and surface the reason in warnings.
  const pref = String(preferredPlayerId || '').trim().toLowerCase();
  let candidates = players;
  if (pref) {
    const prefIdx = players.findIndex((p) => p.id === pref);
    if (prefIdx > 0) {
      candidates = [players[prefIdx], ...players.slice(0, prefIdx), ...players.slice(prefIdx + 1)];
    } else if (prefIdx < 0) {
      errors.push(`首选播放器 ${pref} 未检测到，已按自动顺序尝试`);
    }
  }

  for (const chosen of candidates) {
    if (chosen.id === 'default' && typeof openPathFallback === 'function') {
      try {
        const errMsg = await openPathFallback(videoPath);
        if (!errMsg) {
          return {
            player: 'default',
            playerLabel: chosen.label,
            command: 'shell.openPath',
            args: [videoPath],
            subtitleApplied: false,
            fallbackUsed: errors.length > 0,
            warnings: errors.length ? errors : undefined,
          };
        }
        errors.push(`系统默认打开失败：${errMsg}`);
        continue;
      } catch (err) {
        errors.push(`系统默认打开失败：${err.message}`);
        continue;
      }
    }
    const args = chosen.argsFn(videoPath, sub);
    const res = await trySpawnCandidate(chosen, args, { spawnImpl, verifyMs });
    if (res.ok) {
      return {
        player: chosen.id,
        playerLabel: chosen.label,
        command: chosen.command,
        args,
        subtitleApplied: Boolean(sub) && chosen.id !== 'default' && chosen.supportsSubCli !== false,
        fallbackUsed: errors.length > 0,
        warnings: errors.length ? errors : undefined,
      };
    }
    errors.push(`${chosen.label} 启动失败：${res.error}`);
  }

  if (typeof openPathFallback === 'function') {
    try {
      const errMsg = await openPathFallback(videoPath);
      if (!errMsg) {
        return {
          player: 'default',
          playerLabel: '系统默认播放器',
          command: 'shell.openPath',
          args: [videoPath],
          subtitleApplied: false,
          fallbackUsed: true,
          warnings: errors.length ? errors : undefined,
        };
      }
      errors.push(`系统默认打开失败：${errMsg}`);
    } catch (err) {
      errors.push(`系统默认打开失败：${err.message}`);
    }
  }

  const detail = errors.length ? errors.join('；') : '未找到可用的外部视频播放器';
  throw new Error(`无法跳转外部播放器（${detail}）。请在「设置 → 外部播放器」中手动指定播放器路径。`);
}

module.exports = {
  SUB_PROBE_VERSION,
  TEXT_SUB_CODECS,
  BITMAP_SUB_CODECS,
  BLOCKED_REMUX_EXTS,
  findFfmpeg,
  parseFfmpegProbeOutput,
  sampleEmbeddedSubtitleText,
  probeMedia,
  extractEmbeddedSubtitle,
  checkRemuxSafety,
  backupVideoPathFor,
  remuxVideoSubtitles,
  restoreOriginalVideo,
  detectPlayers,
  launchPlayer,
  platformBinDir,
};

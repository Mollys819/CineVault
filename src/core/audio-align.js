'use strict';

/**
 * CineVault audio/subtitle alignment engine (pure JS + ffmpeg).
 *
 *  1. Decode the first audio stream to 8 kHz mono s16le PCM via ffmpeg and build a 20 Hz speech envelope.
 *  2. Turn subtitle cues into a 20 Hz activity series.
 *  3. FFT cross-correlation finds the best constant shift for scale=1 and common frame-rate drift ratios.
 *  4. Front / middle / back local peaks validate linear consistency (detect torn / mismatched subtitles).
 *
 * Sign convention: offsetSec is the correction ADDED to subtitle timestamps. new_time = old_time * scale + offsetSec.
 */

const { spawn } = require('node:child_process');
const { crossCorrelate } = require('./fft');
const { buildSubtitleActivity, smoothBoxcar, mediaEndMs } = require('./subtitle-codec');
const { clamp, round } = require('./util');

const TICK_MS = 50;
const RATE = 20; // ticks per second
const SAMPLE_RATE = 8000;
const SAMPLES_PER_TICK = SAMPLE_RATE * TICK_MS / 1000;

const DEFAULT_OPTIONS = {
  safeScore: 0.18,
  greenOffsetSec: 0.35,
  tearThresholdSec: 1.2,
  medianDeviationSec: 2.0,
  driftGainThreshold: 0.03,
  localSearchSec: 8,
  localActiveMinTicks: 25,
  maxLagSec: 180,
  fastSeekMinDurationSec: 600,
  fastSeekWindowSec: 240,
  fastSeekSearchMarginSec: 240,
};

// Long movies (>= 10 min) use three keyframe fast-seek windows (~10% / 48% / 82% of duration,
// 210~240s each) instead of decoding the whole file; short clips keep the exact full extraction.
const FAST_SEEK_MIN_DURATION_SEC = 600;
const FAST_SEEK_WINDOW_FRACS = [0.10, 0.48, 0.82];
const FAST_SEEK_SEGMENT_LABELS = ['前段', '中段', '后段'];
const FAST_SEEK_WINDOW_SEC = 240;
const FAST_SEEK_SEARCH_MARGIN_SEC = 240;
const ENGINE_FULL = 'cinevault-audio-align@1.0';
const ENGINE_FAST = 'cinevault-audio-align@2.0-fastseek';

const SCALE_DEFS = [
  { scale: 1, label: '原速' },
  { scale: 25 / 23.976, label: '25 → 23.976 fps' },
  { scale: 23.976 / 25, label: '23.976 → 25 fps' },
  { scale: 24 / 23.976, label: '24 → 23.976 fps' },
  { scale: 23.976 / 24, label: '23.976 → 24 fps' },
  { scale: 25 / 24, label: '25 → 24 fps' },
  { scale: 24 / 25, label: '24 → 25 fps' },
];

function fmtSigned(sec, digits = 2) {
  if (!Number.isFinite(sec)) return '0.00';
  const v = Math.abs(sec) < 0.5 * 10 ** (-digits) ? 0 : sec;
  return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}`;
}

/**
 * Extract the 20 Hz RMS envelope from the first audio stream using ffmpeg.
 * @returns {Promise<Float32Array>} RMS per 50 ms window (values 0..1)
 */
/**
 * Shared ffmpeg → 20 Hz RMS envelope extractor.
 * `preArgs` are placed BEFORE `-i` (e.g. `-ss <sec> -t <sec>` triggers container keyframe fast-seek).
 */
function _extractEnvelope(videoPath, ffmpegPath, preArgs, { durationSec = 0, onProgress = null, emptyMessage = '未能从视频中提取到音轨，无法进行音轨对轴' } = {}) {
  if (!ffmpegPath) return Promise.reject(new Error('未找到内置 ffmpeg，无法提取音轨'));
  return new Promise((resolve, reject) => {
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      ...preArgs,
      '-i', videoPath,
      '-vn', '-map', '0:a:0?', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 's16le', 'pipe:1',
    ];
    let child;
    try {
      child = spawn(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      reject(new Error(`ffmpeg 启动失败：${err.message}`));
      return;
    }
    const rms = [];
    let sumSq = 0;
    let count = 0;
    let carry = Buffer.alloc(0);
    let stderr = '';
    let lastProgress = 0;
    let settled = false;
    const fail = (err) => { if (!settled) { settled = true; reject(err); } };

    child.on('error', (err) => fail(new Error(`ffmpeg 启动失败：${err.message}`)));
    child.stdout.on('data', (chunk) => {
      const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      const usable = buf.length - (buf.length % 2);
      for (let i = 0; i < usable; i += 2) {
        const v = buf.readInt16LE(i) / 32768;
        sumSq += v * v;
        count += 1;
        if (count === SAMPLES_PER_TICK) {
          rms.push(Math.sqrt(sumSq / count));
          sumSq = 0;
          count = 0;
        }
      }
      carry = usable < buf.length ? Buffer.from(buf.subarray(usable)) : Buffer.alloc(0);
      if (onProgress && rms.length - lastProgress >= 200) {
        lastProgress = rms.length;
        try { onProgress({ ticks: rms.length, seconds: rms.length / RATE, durationSec }); } catch (_) { /* ignore */ }
      }
    });
    child.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-3000); });
    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        fail(new Error(`音频提取失败（ffmpeg ${code}）：${stderr.trim().split('\n').slice(-2).join(' ').slice(0, 300) || '无音轨或文件损坏'}`));
        return;
      }
      if (count > 0) {
        rms.push(Math.sqrt(sumSq / count));
        sumSq = 0;
        count = 0;
      }
      if (!rms.length) {
        fail(new Error(emptyMessage));
        return;
      }
      settled = true;
      resolve(Float32Array.from(rms));
    });
  });
}

/** Extract the 20 Hz RMS envelope of the first audio stream from the entire file. */
function extractAudioEnvelope(videoPath, ffmpegPath, { durationSec = 0, onProgress = null } = {}) {
  return _extractEnvelope(videoPath, ffmpegPath, [], { durationSec, onProgress });
}

/**
 * Extract a single 20 Hz RMS envelope window using container fast-seek.
 * `-ss` / `-t` are placed BEFORE `-i` so ffmpeg jumps to the nearest keyframe instead of
 * sequentially reading the whole (10–80 GB) movie file.
 */
function extractAudioEnvelopeRange(videoPath, ffmpegPath, { startSec = 0, durationSec = 0, onProgress = null } = {}) {
  const ss = Math.max(0, Number(startSec) || 0);
  const win = Math.max(0, Number(durationSec) || 0);
  if (!(win > 0)) return Promise.reject(new Error('分段提取时长无效'));
  const preArgs = ['-ss', String(round(ss, 3)), '-t', String(round(win, 3))];
  return _extractEnvelope(videoPath, ffmpegPath, preArgs, {
    durationSec: win, onProgress, emptyMessage: `分段音轨提取为空（起点 ${round(ss, 1)}s，时长 ${round(win, 1)}s）`,
  });
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = clamp(Math.floor((sorted.length - 1) * p), 0, sorted.length - 1);
  return sorted[idx];
}

/** Convert RMS envelope into a soft speech-activity curve in [0,1] (dB domain, noise-floor compensated). */
function rmsToSpeech(rms) {
  const n = rms.length;
  const out = new Float32Array(n);
  if (n < 4) return out;
  const db = new Float64Array(n);
  for (let i = 0; i < n; i += 1) db[i] = 20 * Math.log10(Math.max(1e-6, rms[i] || 0));
  const sorted = Array.from(db).sort((a, b) => a - b);
  const floor = percentile(sorted, 0.10);
  const hi = percentile(sorted, 0.92);
  const range = hi - floor;
  if (range < 3) return out; // essentially constant energy — no usable rhythm
  const threshold = floor + range * 0.12;
  const width = range * 0.72;
  for (let i = 0; i < n; i += 1) out[i] = clamp((db[i] - threshold) / width, 0, 1);
  return smoothBoxcar(out, 1);
}

function zeroMean(series) {
  const n = series.length;
  const out = new Float64Array(n);
  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += series[i];
  const mean = n ? sum / n : 0;
  for (let i = 0; i < n; i += 1) out[i] = series[i] - mean;
  return out;
}

function prefixSquares(series) {
  const n = series.length;
  const pref = new Float64Array(n + 1);
  for (let i = 0; i < n; i += 1) pref[i + 1] = pref[i] + series[i] * series[i];
  return pref;
}

function resampleLinearNearest(series, scale, maxLen) {
  const outLen = Math.min(maxLen, Math.max(0, Math.ceil(series.length * scale)));
  const out = new Float32Array(outLen);
  for (let t = 0; t < outLen; t += 1) {
    const idx = Math.floor(t / scale);
    out[t] = idx >= 0 && idx < series.length ? series[idx] : 0;
  }
  return out;
}

function bestLagSearch(a, b, maxLagTicks) {
  const lenA = a.length;
  const lenB = b.length;
  const { c, nfft } = crossCorrelate(a, b);
  const prefA = prefixSquares(a);
  const prefB = prefixSquares(b);
  const totalA = prefA[lenA] || 1;
  const totalB = prefB[lenB] || 1;
  const minOverlapTicks = Math.max(20, 0.35 * Math.min(lenA, lenB));
  const scoreAt = (l) => {
    if (l < -maxLagTicks || l > maxLagTicks) return -1e9;
    const u0 = Math.max(0, -l);
    const u1 = Math.min(lenB, lenA - l);
    // Require meaningful overlap; otherwise two tiny matching fragments yield a spurious perfect score.
    if (u1 - u0 < minOverlapTicks) return -1e9;
    const eA = prefA[u1 + l] - prefA[u0 + l];
    const eB = prefB[u1] - prefB[u0];
    if (eA < 0.10 * totalA || eB < 0.10 * totalB) return -1e9;
    const den = Math.sqrt(Math.max(0, eA * eB));
    if (den < 1e-9) return 0;
    const val = c[l >= 0 ? l : nfft + l] / den;
    return Number.isFinite(val) ? val : 0;
  };
  let bestL = 0;
  let best = -Infinity;
  for (let l = -maxLagTicks; l <= maxLagTicks; l += 1) {
    const s = scoreAt(l);
    if (s > best) { best = s; bestL = l; }
  }
  let refined = bestL;
  if (bestL > -maxLagTicks && bestL < maxLagTicks) {
    const s0 = scoreAt(bestL - 1);
    const s2 = scoreAt(bestL + 1);
    const denom = s0 - 2 * best + s2;
    if (Math.abs(denom) > 1e-9) {
      const d = 0.5 * (s0 - s2) / denom;
      if (d >= -0.5 && d <= 0.5) refined = bestL + d;
    }
  }
  return {
    lagTicks: refined,
    lagSec: refined / RATE,
    score: best,
    integerLag: bestL,
    lenA, lenB, nfft, c, prefA, prefB, scoreAt,
  };
}

function analyzeSegments(aZero, bZero, rawActiveB, chosen, maxLagTicks, opts) {
  const nTicks = aZero.length;
  const bLen = bZero.length;
  const prefA = prefixSquares(aZero);
  const prefB = prefixSquares(bZero);
  const defs = [
    ['前段', 0, Math.floor(nTicks / 3)],
    ['中段', Math.floor(nTicks / 3), Math.floor(2 * nTicks / 3)],
    ['后段', Math.floor(2 * nTicks / 3), nTicks],
  ];
  const search = Math.round(opts.localSearchSec * RATE);
  const gInt = Math.round(chosen.lagTicks);
  const out = [];
  for (const [label, s, e] of defs) {
    // How many subtitle-active ticks fall inside this audio segment under the global shift?
    let activeTicks = 0;
    for (let t = s; t < e; t += 1) {
      const idx = t - gInt;
      if (idx >= 0 && idx < rawActiveB.length && rawActiveB[idx] > 0.12) activeTicks += 1;
    }
    const base = { label, startSec: round(s / RATE, 2), endSec: round(e / RATE, 2), activeTicks, lagSec: round(chosen.offsetSec, 3), score: 0, reliable: false, insufficient: false };
    if (activeTicks < opts.localActiveMinTicks || e - s < 20) {
      base.insufficient = true;
      out.push(base);
      continue;
    }
    const scoreAtLocal = (l) => {
      const t0 = Math.max(s, l);
      const t1 = Math.min(e, bLen + l);
      if (t1 - t0 < 10 || t1 - t0 < 0.5 * (e - s)) return -1e9;
      let sum = 0;
      for (let t = t0; t < t1; t += 1) sum += aZero[t] * bZero[t - l];
      const eA = prefA[t1] - prefA[t0];
      const eB = prefB[t1 - l] - prefB[t0 - l];
      const den = Math.sqrt(Math.max(0, eA * eB));
      if (den < 1e-9) return 0;
      const v = sum / den;
      return Number.isFinite(v) ? v : 0;
    };
    const lo = Math.max(-(bLen - 1), gInt - search);
    const hi = Math.min(nTicks - 1, gInt + search);
    let bestL = gInt;
    let best = -Infinity;
    for (let l = lo; l <= hi; l += 1) {
      const sc = scoreAtLocal(l);
      if (sc > best) { best = sc; bestL = l; }
    }
    let refined = bestL;
    if (bestL > lo && bestL < hi) {
      const s0 = scoreAtLocal(bestL - 1);
      const s2 = scoreAtLocal(bestL + 1);
      const denom = s0 - 2 * best + s2;
      if (Math.abs(denom) > 1e-9) {
        const d = 0.5 * (s0 - s2) / denom;
        if (d >= -0.5 && d <= 0.5) refined = bestL + d;
      }
    }
    out.push({ ...base, lagSec: round(refined / RATE, 3), score: round(best, 4), _rawLagTicks: refined });
  }
  for (const seg of out) {
    seg.reliable = !seg.insufficient && seg.score >= Math.max(0.08, 0.3 * Math.max(0, chosen.score)) && seg.score > 0;
  }
  return out;
}

/**
 * Compute alignment from an already extracted RMS envelope (no I/O). Exported for tests/tuning.
 * @param {object} p
 * @param {Float32Array} p.envelope raw 20 Hz RMS envelope
 * @param {Array} p.cues parsed cues [{startMs,endMs,text}]
 * @param {number} p.durationSec video duration if known
 * @param {object} [p.options]
 */
function computeAlignmentFromEnvelope({ envelope, cues, durationSec = 0, options = {} }) {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  if (!Array.isArray(cues) || cues.length === 0) {
    return finalizeResult({
      status: 'mismatch', score: 0, scale: 1, offsetSec: 0, driftDetected: false, scaleLabel: '原速',
      segments: [], spreadSec: 0, torn: false, durationSec, subEndSec: 0,
      reasons: ['字幕没有可用的对话条目'], scaleResults: [], tornReason: '',
    });
  }
  if (!envelope || envelope.length < 20) throw new Error('音轨过短或为空，无法进行对轴分析');

  const nTicks = envelope.length;
  const speech = rmsToSpeech(envelope);
  const aZero = zeroMean(speech);
  let energy = 0;
  for (let i = 0; i < aZero.length; i += 1) energy += aZero[i] * aZero[i];
  if (energy / nTicks < 1e-5) {
    return finalizeResult({
      status: 'mismatch', score: 0, scale: 1, offsetSec: 0, driftDetected: false, scaleLabel: '原速',
      segments: [], spreadSec: 0, torn: false, durationSec, subEndSec: round(mediaEndMs(cues) / 1000, 2),
      reasons: ['音轨能量过于平稳，未检测到可用于对轴的语音节奏'], scaleResults: [], tornReason: '',
    });
  }

  const subEndMs = mediaEndMs(cues);
  const baseLen = Math.min(nTicks, Math.max(1, Math.ceil((subEndMs + 500) / TICK_MS)));
  const rawBase = buildSubtitleActivity(cues, baseLen, TICK_MS);
  let activeTotal = 0;
  for (let i = 0; i < rawBase.length; i += 1) activeTotal += rawBase[i];
  if (activeTotal < 5) {
    return finalizeResult({
      status: 'mismatch', score: 0, scale: 1, offsetSec: 0, driftDetected: false, scaleLabel: '原速',
      segments: [], spreadSec: 0, torn: false, durationSec, subEndSec: round(subEndMs / 1000, 2),
      reasons: ['字幕有效对白时长过短，无法判断是否对齐'], scaleResults: [], tornReason: '',
    });
  }
  const baseActive = smoothBoxcar(rawBase, 2);
  const maxLagTicks = Math.min(Math.round(opts.maxLagSec * RATE), Math.max(Math.round(5 * RATE), Math.floor(nTicks * 0.9)));

  // Evaluate constant shift for every scale.
  const scaleResults = [];
  let chosen = null;
  let baseResult = null;
  let rawChosen = null;
  for (const def of SCALE_DEFS) {
    let raw;
    let bZero;
    if (Math.abs(def.scale - 1) < 1e-9) {
      raw = baseActive;
      bZero = zeroMean(baseActive);
    } else {
      raw = resampleLinearNearest(baseActive, def.scale, nTicks);
      bZero = zeroMean(raw);
    }
    let bEnergy = 0;
    for (let i = 0; i < bZero.length; i += 1) bEnergy += bZero[i] * bZero[i];
    let item;
    if (bEnergy < 1e-6) {
      item = { scale: def.scale, scaleLabel: def.label, score: 0, offsetSec: 0, lagTicks: 0 };
    } else {
      const r = bestLagSearch(aZero, bZero, maxLagTicks);
      item = { scale: def.scale, scaleLabel: def.label, score: r.score, offsetSec: r.lagSec, lagTicks: r.lagTicks };
    }
    scaleResults.push(item);
    if (Math.abs(def.scale - 1) < 1e-9) baseResult = { ...item, raw, bZero };
    if (!chosen || item.score > chosen.score) chosen = { ...item, raw, bZero };
  }

  // Only accept a drift correction when it clearly beats the "no drift" hypothesis.
  let driftDetected = false;
  if (chosen && baseResult && Math.abs(chosen.scale - 1) > 1e-6) {
    if (chosen.score - baseResult.score >= opts.driftGainThreshold) {
      driftDetected = true;
      // Near-ties between 24/25fps ratios and NTSC 23.976 ratios are unresolvable within a short clip
      // (sub-tick difference). Prefer the standard 23.976-family ratio when it is essentially tied.
      const isNtsc = (r) => /23\.976/.test(r.scaleLabel || '');
      if (!isNtsc(chosen)) {
        const tieEps = 0.0025;
        const alt = scaleResults
          .filter((r) => Math.abs(r.scale - 1) > 1e-6 && isNtsc(r) && r.score >= chosen.score - tieEps && r.score - baseResult.score >= opts.driftGainThreshold)
          .sort((a, b) => b.score - a.score)[0];
        if (alt) {
          const altRaw = resampleLinearNearest(baseActive, alt.scale, nTicks);
          chosen = { ...alt, raw: altRaw, bZero: zeroMean(altRaw) };
        }
      }
      rawChosen = chosen.raw;
    } else {
      chosen = { ...baseResult, driftDetected: false };
      rawChosen = baseResult.raw;
    }
  } else if (baseResult) {
    chosen = { ...baseResult, driftDetected: false };
    rawChosen = baseResult.raw;
  }
  const chosenB = zeroMean(rawChosen);
  // Recompute the exact peak for the chosen scale so rounded copies don't matter.
  const peak = bestLagSearch(aZero, chosenB, maxLagTicks);
  const chosenInfo = {
    ...chosen,
    score: peak.score,
    offsetSec: peak.lagSec,
    lagTicks: peak.lagTicks,
    scoreAt: peak.scoreAt,
    integerLag: peak.integerLag,
  };

  const segments = analyzeSegments(aZero, chosenB, rawChosen, chosenInfo, maxLagTicks, opts);
  const reliable = segments.filter((s) => s.reliable);
  const lags = reliable.map((s) => s.lagSec);
  const spreadSec = reliable.length >= 2 ? Math.max(...lags) - Math.min(...lags) : 0;
  let medianDeviation = 0;
  if (reliable.length >= 2) {
    const sorted = [...lags].sort((a, b) => a - b);
    const median = sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
    medianDeviation = Math.abs(median - chosenInfo.offsetSec);
  }
  const torn = reliable.length >= 2 && (spreadSec > opts.tearThresholdSec || medianDeviation > opts.medianDeviationSec);
  const tornReason = torn
    ? `前/中/后分段最佳偏移不一致（${reliable.map((s) => `${s.label} ${fmtSigned(s.lagSec)}s`).join(' / ')}），无法用线性修正`
    : '';

  // Duration sanity check: subtitles usually end before credits, so allow a generous tail gap.
  const subEndSec = subEndMs / 1000;
  const videoDur = Number(durationSec) || 0;
  let durationBad = false;
  if (videoDur > 0) {
    const shorterTol = Math.max(120, 0.15 * videoDur);
    const longerTol = Math.max(60, 0.10 * videoDur);
    if (subEndSec < videoDur - shorterTol || subEndSec > videoDur + longerTol) durationBad = true;
  }

  const reasons = [];
  if (durationBad) reasons.push(`字幕总时长与影片时长差过大（字幕末点 ${subEndSec.toFixed(1)}s，影片 ${videoDur.toFixed(1)}s）`);
  if (chosenInfo.score < opts.safeScore) reasons.push(`相关度过低（${chosenInfo.score.toFixed(3)} < ${opts.safeScore}），字幕内容与语音节奏不匹配`);
  if (torn) reasons.push(tornReason);

  let status;
  if (reasons.length) status = 'mismatch';
  else if (!driftDetected && Math.abs(chosenInfo.offsetSec) <= opts.greenOffsetSec) status = 'aligned';
  else status = 'calibrated';

  const scaleResultsOut = scaleResults
    .map((r) => ({ scale: round(r.scale, 6), scaleLabel: r.scaleLabel, score: round(r.score, 4), offsetSec: round(r.offsetSec, 3) }))
    .sort((a, b) => b.score - a.score);

  return finalizeResult({
    status,
    score: chosenInfo.score,
    scale: driftDetected ? chosenInfo.scale : 1,
    scaleLabel: driftDetected ? chosenInfo.scaleLabel : '原速',
    offsetSec: chosenInfo.offsetSec,
    driftDetected,
    baselineScore: baseResult ? baseResult.score : 0,
    baselineOffsetSec: baseResult ? baseResult.offsetSec : 0,
    segments: segments.map(({ _rawLagTicks, ...rest }) => rest),
    spreadSec,
    medianDeviationSec: medianDeviation,
    torn,
    tornReason,
    durationSec: videoDur,
    subEndSec,
    reasons,
    scaleResults: scaleResultsOut,
    maxLagSec: round(maxLagTicks / RATE, 1),
  });
}

function medianOf(arr) {
  if (!arr || !arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}

/**
 * Plan the three fast-seek sampling windows for a long movie.
 * Returns null when the movie is short (< fastSeekMinDurationSec) and should use full extraction.
 */
function fastSeekPlan(durationSec, options = {}) {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const D = Number(durationSec) || 0;
  if (!(D >= opts.fastSeekMinDurationSec)) return null;
  const maxWin = Number(opts.fastSeekWindowSec) > 0 ? Number(opts.fastSeekWindowSec) : FAST_SEEK_WINDOW_SEC;
  const winSec = Math.min(maxWin, Math.floor(D * 0.18));
  if (winSec < 30) return null;
  const starts = [];
  for (const f of FAST_SEEK_WINDOW_FRACS) {
    let s = Math.round(D * f);
    if (s + winSec > D - 2) s = Math.max(0, Math.floor(D - winSec - 2));
    if (!starts.includes(s)) starts.push(s);
  }
  if (starts.length < 2) return null;
  return { winSec, starts, durationSec: D };
}

/**
 * Compute alignment from THREE audio windows extracted with container fast-seek.
 * Each window is 20 Hz RMS for ~210–240s at ~10% / 48% / 82% of the movie. For every frame-rate
 * scale we resample the subtitle activity onto the video timeline, run a ±margin (default ±240s)
 * normalized FFT cross-correlation per window (giving residual offset o_i), then pick the scale
 * whose three residuals are the most consistent. This keeps the same aligned / calibrated /
 * mismatch / torn verdicts as the full-length engine while touching only ~50–60% of the audio
 * (and zero video decode) on huge BluRay/4K remux files.
 *
 * @param {object} p
 * @param {Array<{label?:string,startSec:number,envelope:Float32Array}>} p.segments
 * @param {Array} p.cues
 * @param {number} p.durationSec total movie duration (video timeline)
 * @param {object} [p.options]
 * @param {object} [p.samplingMeta]
 */
function computeFastSeekAlignment({ segments, cues, durationSec = 0, options = {}, samplingMeta = null } = {}) {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const videoDur = Number(durationSec) || 0;
  const sampling = { ...(samplingMeta || {}) };
  const mismatchEarly = (reason, extra = {}) => finalizeResult({
    engine: ENGINE_FAST, status: 'mismatch', score: 0, scale: 1, offsetSec: 0, driftDetected: false, scaleLabel: '原速',
    segments: [], spreadSec: 0, torn: false, durationSec: videoDur, subEndSec: round(mediaEndMs(cues || []) / 1000, 2),
    reasons: [reason], scaleResults: [], tornReason: '', sampling, ...extra,
  });
  if (!Array.isArray(cues) || cues.length === 0) return mismatchEarly('字幕没有可用的对话条目');
  const segs = (Array.isArray(segments) ? segments : []).filter((s) => s && s.envelope && s.envelope.length >= 20);
  if (!segs.length) throw new Error('快速对轴缺少可用的分段音轨包络');

  const subEndMs = mediaEndMs(cues);
  const subEndSec = round(subEndMs / 1000, 2);
  const rawLen = Math.max(1, Math.ceil((subEndMs + 500) / TICK_MS));
  const rawBase = buildSubtitleActivity(cues, rawLen, TICK_MS);
  let activeTotal = 0;
  for (let i = 0; i < rawBase.length; i += 1) activeTotal += rawBase[i];
  if (activeTotal < 5) return mismatchEarly('字幕有效对白时长过短，无法判断是否对齐');
  const rawActive = smoothBoxcar(rawBase, 2);

  const marginSec = Math.max(30, Number(opts.fastSeekSearchMarginSec) || FAST_SEEK_SEARCH_MARGIN_SEC);
  const M = Math.round(marginSec * RATE);
  let maxNeedTick = 0;
  for (const s of segs) {
    const S = Math.round((Number(s.startSec) || 0) * RATE);
    const W = s.envelope.length;
    if (S + W + M + 2 > maxNeedTick) maxNeedTick = S + W + M + 2;
  }
  maxNeedTick = Math.max(1, Math.min(maxNeedTick, Math.ceil((subEndMs / TICK_MS) * 1.2) + M + RATE));

  const audioSegs = segs.map((s, idx) => {
    const env = s.envelope;
    const speech = rmsToSpeech(env);
    const aZero = zeroMean(speech);
    const W = aZero.length;
    let energy = 0;
    for (let i = 0; i < W; i += 1) energy += aZero[i] * aZero[i];
    const startSec = Math.max(0, Number(s.startSec) || 0);
    return {
      idx,
      label: s.label || FAST_SEEK_SEGMENT_LABELS[idx] || `段${idx + 1}`,
      startSec,
      endSec: round(startSec + W / RATE, 2),
      aZero, W, S: Math.round(startSec * RATE),
      flat: (energy / W) < 1e-5,
    };
  });
  const usableCount = audioSegs.filter((s) => !s.flat).length;
  if (!usableCount) return mismatchEarly('音轨能量过于平稳，未检测到可用于对轴的语音节奏');

  const analyzeScale = (scale) => {
    // Subtitle activity on the video timeline: scaled[v] = rawActive[floor(v / scale)].
    const scaled = new Float32Array(maxNeedTick);
    if (Math.abs(scale - 1) < 1e-9) {
      const n = Math.min(maxNeedTick, rawActive.length);
      for (let i = 0; i < n; i += 1) scaled[i] = rawActive[i];
    } else {
      for (let v = 0; v < maxNeedTick; v += 1) {
        const idx = Math.floor(v / scale);
        scaled[v] = idx >= 0 && idx < rawActive.length ? rawActive[idx] : 0;
      }
    }
    const results = [];
    for (const seg of audioSegs) {
      const W = seg.W;
      const base = {
        label: seg.label, startSec: round(seg.startSec, 2), endSec: seg.endSec,
        activeTicks: 0, lagSec: 0, score: 0, reliable: false, insufficient: false, _rawLagTicks: 0, usable: false,
      };
      if (seg.flat || W < 20) { results.push({ ...base, insufficient: true }); continue; }
      const wLen = W + 2 * M;
      const wRaw = new Float64Array(wLen);
      const v0 = seg.S - M;
      for (let j = 0; j < wLen; j += 1) {
        const v = v0 + j;
        wRaw[j] = v >= 0 && v < maxNeedTick ? scaled[v] : 0;
      }
      const p1 = new Float64Array(wLen + 1);
      const p2 = new Float64Array(wLen + 1);
      for (let j = 0; j < wLen; j += 1) {
        p1[j + 1] = p1[j] + wRaw[j];
        p2[j + 1] = p2[j] + wRaw[j] * wRaw[j];
      }
      const { c, nfft } = crossCorrelate(seg.aZero, wRaw);
      let ea = 0;
      for (let t = 0; t < W; t += 1) ea += seg.aZero[t] * seg.aZero[t];
      const minVar = 0.01 * W; // require meaningful subtitle activity inside the overlap
      const scoreAt = (o) => {
        if (o < -M || o > M) return -1e9;
        const j0 = M - o;
        const sumW = p1[j0 + W] - p1[j0];
        const sumW2 = p2[j0 + W] - p2[j0];
        const varW = sumW2 - (sumW * sumW) / W;
        if (varW < minVar) return -1e9;
        const k = o - M;
        const num = c[k >= 0 ? k : nfft + k];
        const den = Math.sqrt(ea * varW);
        if (!(den > 1e-9)) return 0;
        const v = num / den;
        return Number.isFinite(v) ? v : 0;
      };
      let bestO = 0;
      let best = -1e9;
      for (let o = -M; o <= M; o += 1) {
        const sc = scoreAt(o);
        if (sc > best) { best = sc; bestO = o; }
      }
      let refined = bestO;
      if (best > -1e8 && bestO > -M && bestO < M) {
        const s0 = scoreAt(bestO - 1);
        const s2 = scoreAt(bestO + 1);
        if (s0 > -1e8 && s2 > -1e8) {
          const denom = s0 - 2 * best + s2;
          if (Math.abs(denom) > 1e-9) {
            const d = 0.5 * (s0 - s2) / denom;
            if (d >= -0.5 && d <= 0.5) refined = bestO + d;
          }
        }
      }
      // How many subtitle-active ticks fall inside this audio window under the best offset?
      let activeTicks = 0;
      const vStart = seg.S - Math.round(refined);
      for (let t = 0; t < W; t += 1) {
        const v = vStart + t;
        if (v < 0) continue;
        const ridx = Math.floor(v / scale);
        if (ridx >= 0 && ridx < rawBase.length && rawBase[ridx] > 0.12) activeTicks += 1;
      }
      const ok = best > -1e8;
      results.push({
        ...base,
        activeTicks,
        lagSec: ok ? round(refined / RATE, 3) : 0,
        score: ok ? round(Math.max(0, best), 4) : 0,
        insufficient: !ok,
        _rawLagTicks: refined,
        usable: ok,
      });
    }
    const usableRes = results.filter((r) => !r.insufficient);
    if (!usableRes.length) return { results, score: 0, quality: 0, offsetSec: 0 };
    const med = medianOf(usableRes.map((r) => r.lagSec));
    const inliers = usableRes.filter((r) => Math.abs(r.lagSec - med) <= opts.tearThresholdSec);
    const inlierMean = inliers.reduce((a, r) => a + Math.max(0, r.score), 0) / Math.max(1, inliers.length);
    const consistency = inliers.length / Math.max(1, usableCount);
    return {
      results,
      score: inlierMean,
      quality: inlierMean * consistency,
      offsetSec: medianOf(inliers.map((r) => r.lagSec)),
    };
  };

  const evaluated = [];
  let baseEval = null;
  for (const def of SCALE_DEFS) {
    const ev = analyzeScale(def.scale);
    const item = { ...ev, scale: def.scale, scaleLabel: def.label };
    evaluated.push(item);
    if (Math.abs(def.scale - 1) < 1e-9) baseEval = item;
  }
  let chosen = null;
  for (const it of evaluated) if (!chosen || it.quality > chosen.quality) chosen = it;
  let driftDetected = false;
  if (chosen && baseEval && Math.abs(chosen.scale - 1) > 1e-6) {
    if (chosen.quality - baseEval.quality >= opts.driftGainThreshold) {
      driftDetected = true;
      // Prefer the standard 23.976-family ratio when near-tied with a 24/25 ratio.
      const isNtsc = (r) => /23\.976/.test(r.scaleLabel || '');
      if (!isNtsc(chosen)) {
        const tieEps = 0.0025;
        const alt = evaluated
          .filter((r) => Math.abs(r.scale - 1) > 1e-6 && isNtsc(r) && r.quality >= chosen.quality - tieEps && r.quality - baseEval.quality >= opts.driftGainThreshold)
          .sort((a, b) => b.quality - a.quality)[0];
        if (alt) chosen = alt;
      }
    } else {
      chosen = baseEval;
      driftDetected = false;
    }
  } else if (baseEval) {
    chosen = baseEval;
  }

  const chosenScore0 = Math.max(0, chosen ? chosen.score : 0);
  if (chosen) {
    for (const r of chosen.results) {
      r.reliable = !r.insufficient && r.score > 0 && r.score >= Math.max(0.08, 0.3 * chosenScore0);
    }
  }
  const chosenResults = chosen ? chosen.results : [];
  const reliableRes = chosenResults.filter((r) => r.reliable);
  const usableResults = chosenResults.filter((r) => !r.insufficient);
  const finalScore = reliableRes.length
    ? reliableRes.reduce((a, r) => a + r.score, 0) / reliableRes.length
    : (usableResults.length ? Math.max(...usableResults.map((r) => r.score)) : 0);
  const lags = reliableRes.map((r) => r.lagSec);
  const offsetSec = lags.length
    ? medianOf(lags)
    : (usableResults.length ? medianOf(usableResults.map((r) => r.lagSec)) : 0);
  const spreadSec = lags.length >= 2 ? Math.max(...lags) - Math.min(...lags) : 0;
  let medianDeviationSec = 0;
  for (const l of lags) medianDeviationSec = Math.max(medianDeviationSec, Math.abs(l - offsetSec));
  const torn = lags.length >= 2 && (spreadSec > opts.tearThresholdSec || medianDeviationSec > opts.medianDeviationSec);
  const tornReason = torn
    ? `前/中/后分段最佳偏移不一致（${reliableRes.map((s) => `${s.label} ${fmtSigned(s.lagSec)}s`).join(' / ')}），无法用线性修正`
    : '';

  // Duration sanity check: subtitles usually end before credits, so allow a generous tail gap.
  let durationBad = false;
  if (videoDur > 0) {
    const shorterTol = Math.max(120, 0.15 * videoDur);
    const longerTol = Math.max(60, 0.10 * videoDur);
    if (subEndSec < videoDur - shorterTol || subEndSec > videoDur + longerTol) durationBad = true;
  }
  const reasons = [];
  if (durationBad) reasons.push(`字幕总时长与影片时长差过大（字幕末点 ${subEndSec.toFixed(1)}s，影片 ${videoDur.toFixed(1)}s）`);
  if (finalScore < opts.safeScore) reasons.push(`相关度过低（${finalScore.toFixed(3)} < ${opts.safeScore}），字幕内容与语音节奏不匹配`);
  if (torn) reasons.push(tornReason);

  let status;
  if (reasons.length) status = 'mismatch';
  else if (!driftDetected && Math.abs(offsetSec) <= opts.greenOffsetSec) status = 'aligned';
  else status = 'calibrated';

  const scaleResultsOut = evaluated
    .map((r) => ({
      scale: round(r.scale, 6), scaleLabel: r.scaleLabel,
      score: round(r.quality, 4), quality: round(r.quality, 4),
      offsetSec: round(r.offsetSec, 3),
      segments: r.results.map((s) => ({ label: s.label, lagSec: s.lagSec, score: s.score, reliable: s.reliable, insufficient: s.insufficient })),
    }))
    .sort((a, b) => b.score - a.score);

  const segmentsOut = chosenResults.map((s) => ({
    label: s.label, startSec: s.startSec, endSec: s.endSec, activeTicks: s.activeTicks,
    lagSec: s.lagSec, score: s.score, reliable: s.reliable, insufficient: s.insufficient,
  }));

  const extractedSec = segs.reduce((a, s) => a + s.envelope.length / RATE, 0);
  const mergedSampling = {
    mode: 'fast-seek',
    windowSec: round(Math.max(...segs.map((s) => s.envelope.length / RATE)), 1),
    windowStarts: segs.map((s) => round(Math.max(0, Number(s.startSec) || 0), 1)),
    extractedSec: round(extractedSec, 1),
    videoSec: round(videoDur, 1),
    searchMarginSec: round(M / RATE, 1),
    fallback: false,
    ...sampling,
  };

  return finalizeResult({
    engine: ENGINE_FAST,
    status,
    score: finalScore,
    scale: driftDetected ? chosen.scale : 1,
    scaleLabel: driftDetected ? chosen.scaleLabel : '原速',
    offsetSec,
    driftDetected,
    baselineScore: baseEval ? baseEval.score : 0,
    baselineOffsetSec: baseEval ? baseEval.offsetSec : 0,
    segments: segmentsOut,
    spreadSec,
    medianDeviationSec,
    torn,
    tornReason,
    durationSec: videoDur,
    subEndSec,
    reasons,
    scaleResults: scaleResultsOut,
    maxLagSec: round(M / RATE, 1),
    sampling: mergedSampling,
  });
}

function finalizeResult(r) {
  const score = round(r.score, 4);
  const offsetSec = round(r.offsetSec, 3);
  const scale = r.driftDetected ? round(r.scale, 6) : 1;
  let summary;
  if (r.status === 'aligned') {
    summary = `🟢 已对齐（相关度 ${score.toFixed(2)}，偏移 ${fmtSigned(offsetSec)}s）`;
  } else if (r.status === 'calibrated') {
    const parts = [];
    if (Math.abs(offsetSec) > 0.02) parts.push(`偏移校正 ${fmtSigned(offsetSec)}s`);
    if (r.driftDetected) parts.push(`帧率校正 ×${scale.toFixed(5)}（${r.scaleLabel}）`);
    if (!parts.length) parts.push('微调时间轴');
    summary = `🟡 已自动校准：${parts.join('，')}`;
  } else {
    summary = `🔴 疑似不匹配 · 建议换源：${(r.reasons || ['未知原因']).join('；')}`;
  }
  return {
    engine: r.engine || ENGINE_FULL,
    envelopeRateHz: RATE,
    ...(r.sampling ? { sampling: r.sampling } : {}),
    status: r.status,
    score,
    scale,
    scaleLabel: r.scaleLabel || '原速',
    offsetSec,
    driftDetected: Boolean(r.driftDetected),
    baselineScore: round(r.baselineScore || 0, 4),
    baselineOffsetSec: round(r.baselineOffsetSec || 0, 3),
    torn: Boolean(r.torn),
    spreadSec: round(r.spreadSec || 0, 3),
    medianDeviationSec: round(r.medianDeviationSec || 0, 3),
    segments: r.segments || [],
    durationSec: round(r.durationSec || 0, 2),
    subEndSec: round(r.subEndSec || 0, 2),
    reasons: r.reasons || [],
    scaleResults: r.scaleResults || [],
    summary,
    analysedAt: new Date().toISOString(),
  };
}

/**
 * Extract (or reuse) audio envelope and compute alignment.
 *  - Short clips (< fastSeekMinDurationSec, default 600s) and pre-supplied envelopes use the exact
 *    full-length engine.
 *  - Long movies (>= 600s) default to three fast-seek windows (`-ss` before `-i`), falling back to
 *    full extraction (with `sampling.fallback=true`) when the container has no seek index or the
 *    sampled audio comes back empty/short (e.g. damaged .ts/.rmvb).
 * @param {object} p
 * @param {string} p.videoPath
 * @param {string} p.ffmpegPath
 * @param {number} [p.durationSec]
 * @param {Array} p.cues
 * @param {Float32Array} [p.envelope] cached raw RMS envelope (full length)
 * @param {object} [p.options]
 */
async function alignCuesToVideo({ videoPath, ffmpegPath, durationSec = 0, cues, envelope = null, options = {}, onProgress = null }) {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const dur = Number(durationSec) || 0;
  if (!Array.isArray(cues) || !cues.length) {
    return computeAlignmentFromEnvelope({ envelope: null, cues, durationSec: dur, options });
  }
  if (envelope) {
    return computeAlignmentFromEnvelope({ envelope, cues, durationSec: dur, options });
  }
  const plan = opts.fastSeekMinDurationSec > 0 ? fastSeekPlan(dur, opts) : null;
  if (plan && ffmpegPath) {
    try {
      const segs = [];
      for (let i = 0; i < plan.starts.length; i += 1) {
        const startSec = plan.starts[i];
        const segEnv = await extractAudioEnvelopeRange(videoPath, ffmpegPath, {
          startSec, durationSec: plan.winSec,
          onProgress: onProgress ? (p) => { try { onProgress({ ...p, stage: 'fast-seek', segment: i + 1, segments: plan.starts.length, startSec }); } catch (_) { /* ignore */ } } : null,
        });
        segs.push({ label: FAST_SEEK_SEGMENT_LABELS[i] || `段${i + 1}`, startSec, durationSec: plan.winSec, envelope: segEnv });
      }
      // A broken seek (no index / truncated stream) yields empty or tiny windows → fall back to full extraction below.
      const minTicks = Math.min(Math.round(plan.winSec * RATE * 0.5), 60 * RATE);
      for (const s of segs) {
        if (s.envelope.length < Math.max(20, minTicks)) {
          throw new Error(`分段 ${s.label} 音轨过短（${round(s.envelope.length / RATE, 1)}s / 期望 ${plan.winSec}s）`);
        }
      }
      return computeFastSeekAlignment({
        segments: segs, cues, durationSec: dur, options: opts,
        samplingMeta: { windowSec: round(plan.winSec, 1), windowStarts: plan.starts, extractedSec: round(segs.reduce((a, s) => a + s.envelope.length / RATE, 0), 1), videoSec: round(dur, 1), fallback: false },
      });
    } catch (err) {
      const reason = (err && err.message) || String(err);
      console.warn(`[audio-align] 三段 Fast-Seek 不可用，降级为全片提取：${reason}`);
      const env = await extractAudioEnvelope(videoPath, ffmpegPath, { durationSec: dur, onProgress });
      const res = computeAlignmentFromEnvelope({ envelope: env, cues, durationSec: dur || round(env.length / RATE, 2), options: opts });
      res.sampling = { mode: 'full', fallback: true, fallbackReason: reason, extractedSec: round(env.length / RATE, 1), videoSec: round(dur || env.length / RATE, 1) };
      return res;
    }
  }
  const env = await extractAudioEnvelope(videoPath, ffmpegPath, { durationSec: dur, onProgress });
  const res = computeAlignmentFromEnvelope({ envelope: env, cues, durationSec: dur || round(env.length / RATE, 2), options: opts });
  res.sampling = { mode: 'full', fallback: false, extractedSec: round(env.length / RATE, 1), videoSec: round(dur || env.length / RATE, 1) };
  return res;
}

/** Apply computed alignment to cue times (for verification/tests). */
function applyAlignmentToCues(cues, { scale = 1, offsetSec = 0 } = {}) {
  return cues.map((c) => ({
    ...c,
    startMs: Math.max(0, Math.round(c.startMs * scale + offsetSec * 1000)),
    endMs: Math.max(0, Math.round(c.endMs * scale + offsetSec * 1000)),
  }));
}

module.exports = {
  TICK_MS,
  RATE,
  SAMPLE_RATE,
  DEFAULT_OPTIONS,
  SCALE_DEFS,
  FAST_SEEK_MIN_DURATION_SEC,
  FAST_SEEK_WINDOW_FRACS,
  FAST_SEEK_WINDOW_SEC,
  FAST_SEEK_SEARCH_MARGIN_SEC,
  extractAudioEnvelope,
  extractAudioEnvelopeRange,
  rmsToSpeech,
  computeAlignmentFromEnvelope,
  computeFastSeekAlignment,
  fastSeekPlan,
  alignCuesToVideo,
  applyAlignmentToCues,
  __test: { zeroMean, resampleLinearNearest, bestLagSearch, prefixSquares, medianOf },
};

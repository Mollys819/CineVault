'use strict';
/**
 * Real-ffmpeg audio alignment tests.
 * Builds a speech-like synthetic MP4 (irregular dialogue bursts) and checks:
 *   ① accurate subtitle                       → 🟢 aligned, no file rewrite
 *   ② subtitle +4.5s late                     → 🟡 calibrated, offset ≈ -4.5s, error after fix < 0.35s
 *   ③ 25fps ↔ 23.976fps frame-rate drift      → 🟡 calibrated, scale ≈ 25/23.976, error after fix < 0.5s
 *   ④ unrelated fake subtitle (same duration) → 🔴 mismatch (suggest changing source)
 *   plus torn (half accurate / half +6s)      → 🔴 mismatch, and early -3s → 🟡 calibrated, error < 0.35s
 * Rewrites are verified both in-memory (applyAlignmentToCues) and through the real
 * SRT / ASS rewrite pipeline (rewriteSubtitle → parseSubtitle).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { suite, OUT_DIR } = require('./helpers');
const ROOT = path.join(__dirname, '..');
const {
  extractAudioEnvelope, extractAudioEnvelopeRange, alignCuesToVideo, applyAlignmentToCues, SCALE_DEFS, TICK_MS, RATE, SAMPLE_RATE,
  computeAlignmentFromEnvelope, computeFastSeekAlignment, fastSeekPlan,
  FAST_SEEK_MIN_DURATION_SEC, FAST_SEEK_WINDOW_SEC, FAST_SEEK_SEARCH_MARGIN_SEC,
} = require('../src/core/audio-align');
const { parseSubtitle, rewriteSubtitle, buildSubtitleActivity, smoothBoxcar, mediaEndMs } = require('../src/core/subtitle-codec');
const { probeMedia, findFfmpeg } = require('../src/core/media');

const t = suite('audio-align');
const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'media');
const MP4 = path.join(FIXTURE_DIR, 'synth.mp4');
const LONG_MP4 = path.join(FIXTURE_DIR, 'synth-long.mp4');
const LONG_DUR = 1200;

function pad(n, w = 2) { return String(n).padStart(w, '0'); }
function srtTime(ms) {
  const s = Math.max(0, Math.round(ms));
  return `${pad(Math.floor(s / 3600000))}:${pad(Math.floor((s % 3600000) / 60000))}:${pad(Math.floor((s % 60000) / 1000))},${pad(s % 1000, 3)}`;
}
function assTime(ms) {
  const cs = Math.max(0, Math.round(ms / 10));
  const s = Math.floor(cs / 100);
  return `${Math.floor(s / 3600)}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}.${pad(cs % 100)}`;
}
function cuesToSrt(cues) {
  return cues.map((c, i) => `${i + 1}\n${srtTime(c.startMs)} --> ${srtTime(c.endMs)}\n${c.text}\n`).join('\n') + '\n';
}
function cuesToAss(cues) {
  const head = '[Script Info]\nTitle: synth\nScriptType: v4.00+\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,0,2,20,20,20,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n';
  return head + cues.map((c) => `Dialogue: 0,${assTime(c.startMs)},${assTime(c.endMs)},Default,,0,0,0,,${c.text}`).join('\n') + '\n';
}
function maxCueErrorMs(actual, expected) {
  let m = 0;
  for (let i = 0; i < expected.length; i += 1) {
    m = Math.max(m, Math.abs(actual[i].startMs - expected[i].startMs), Math.abs(actual[i].endMs - expected[i].endMs));
  }
  return m;
}
function roundtripErrorMs(cues, expected, ext, scale, offsetSec, startRef = 0) {
  const text = ext === 'ass' ? cuesToAss(cues) : cuesToSrt(cues);
  const rewritten = rewriteSubtitle(text, ext, { scale, offsetMs: Math.round(offsetSec * 1000) });
  const parsed = parseSubtitle(rewritten, ext);
  return { errMs: maxCueErrorMs(parsed.cues, expected), cues: parsed.cues.length, text: rewritten };
}

function ensureFixture(ffmpeg) {
  if (fs.existsSync(MP4) && fs.statSync(MP4).size > 500000) return false;
  fs.mkdirSync(FIXTURE_DIR, { recursive: true });
  const SR = 48000;
  const DUR = 68;
  const cueTimes = [
    [1.30, 3.95], [5.60, 6.85], [8.20, 11.60], [12.90, 14.20], [16.75, 19.90],
    [21.35, 22.60], [24.90, 28.30], [30.10, 32.50], [34.40, 35.55], [37.85, 41.60],
    [43.05, 43.95], [45.70, 48.90], [50.35, 52.10], [54.65, 58.20], [60.15, 62.90],
  ];
  const cues = cueTimes.map(([s, e], i) => ({ startMs: Math.round(s * 1000), endMs: Math.round(e * 1000), text: `对白第${i + 1}句` }));
  const N = SR * DUR;
  const pcm = new Int16Array(N);
  let seed = 1234567;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  for (let i = 0; i < N; i += 1) pcm[i] = Math.round((rnd() * 2 - 1) * 0.004 * 32767); // low room noise
  for (const cue of cues) {
    const s0 = Math.floor((cue.startMs / 1000) * SR); const s1 = Math.floor((cue.endMs / 1000) * SR);
    const f1 = 130 + rnd() * 120; const f2 = 500 + rnd() * 700; const f3 = 1400 + rnd() * 1200;
    const modRate = 2.5 + rnd() * 3.5; const baseAmp = 0.16 + rnd() * 0.14;
    for (let i = s0; i < s1; i += 1) {
      const tt = (i - s0) / SR;
      const fade = Math.min(1, tt / 0.035, (s1 - i) / SR / 0.035);
      const syl = 0.35 + 0.65 * Math.pow(0.5 + 0.5 * Math.sin(2 * Math.PI * modRate * tt + 0.6), 1.5);
      const v = baseAmp * fade * syl * (0.55 * Math.sin(2 * Math.PI * f1 * tt) + 0.30 * Math.sin(2 * Math.PI * f2 * tt) + 0.15 * Math.sin(2 * Math.PI * f3 * tt));
      pcm[i] = Math.max(-32767, Math.min(32767, pcm[i] + Math.round(v * 32767)));
    }
  }
  const wav = Buffer.alloc(44 + N * 2);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + N * 2, 4); wav.write('WAVE', 8); wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(SR, 24);
  wav.writeUInt32LE(SR * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(N * 2, 40);
  for (let i = 0; i < N; i += 1) wav.writeInt16LE(pcm[i], 44 + i * 2);
  const wavPath = path.join(os.tmpdir(), `cv-synth-${process.pid}.wav`);
  fs.writeFileSync(wavPath, wav);
  const r = spawnSync(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=0x101018:s=320x180:r=24:d=${DUR}`, '-i', wavPath, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-shortest', MP4], { encoding: 'utf8' });
  try { fs.unlinkSync(wavPath); } catch (_) { /* ignore */ }
  if (r.status !== 0) throw new Error(`ffmpeg 合成测试视频失败: ${r.stderr}`);
  return true;
}

/**
 * Deterministic dialogue script for the 1200s low-bitrate long-movie fixture
 * (bursts of synthesized formant "speech" with irregular gaps, like real dialogue subtitles).
 */
function buildLongScript() {
  let seed = 424242;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const cues = [];
  let tsec = 3 + rnd() * 3;
  while (tsec < LONG_DUR - 15) {
    const len = 1.1 + rnd() * 4.2;
    const gap = 0.9 + rnd() * 3.4;
    const f1 = 130 + rnd() * 120; const f2 = 500 + rnd() * 700; const f3 = 1400 + rnd() * 1200;
    const modRate = 2.5 + rnd() * 3.5; const baseAmp = 0.16 + rnd() * 0.14; const ph = rnd() * 6.28;
    const endSec = Math.min(LONG_DUR - 5, tsec + len);
    cues.push({
      startSec: tsec, endSec, f1, f2, f3, modRate, baseAmp, ph,
      startMs: Math.round(tsec * 1000), endMs: Math.round(endSec * 1000), text: `长片对白第${cues.length + 1}句`,
    });
    tsec += len + gap;
  }
  return cues;
}

function ensureLongFixture(ffmpeg) {
  if (fs.existsSync(LONG_MP4) && fs.statSync(LONG_MP4).size > 4000000) return false;
  fs.mkdirSync(FIXTURE_DIR, { recursive: true });
  const SR = 24000;
  const N = SR * LONG_DUR;
  const t0 = Date.now();
  const pcm = new Int16Array(N);
  let seed = 778899;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  for (let i = 0; i < N; i += 1) pcm[i] = Math.round((rnd() * 2 - 1) * 0.003 * 32767); // low room noise
  const script = buildLongScript();
  for (const cue of script) {
    const s0 = Math.floor(cue.startSec * SR); const s1 = Math.floor(cue.endSec * SR);
    for (let i = s0; i < s1; i += 1) {
      const tt = (i - s0) / SR;
      const fade = Math.min(1, tt / 0.035, (s1 - i) / SR / 0.035);
      const syl = 0.35 + 0.65 * Math.pow(0.5 + 0.5 * Math.sin(2 * Math.PI * cue.modRate * tt + cue.ph), 1.5);
      const v = cue.baseAmp * fade * syl * (0.55 * Math.sin(2 * Math.PI * cue.f1 * tt) + 0.30 * Math.sin(2 * Math.PI * cue.f2 * tt) + 0.15 * Math.sin(2 * Math.PI * cue.f3 * tt));
      pcm[i] = Math.max(-32767, Math.min(32767, pcm[i] + Math.round(v * 32767)));
    }
  }
  const wav = Buffer.alloc(44 + N * 2);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + N * 2, 4); wav.write('WAVE', 8); wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(SR, 24);
  wav.writeUInt32LE(SR * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(N * 2, 40);
  Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).copy(wav, 44);
  const wavPath = path.join(os.tmpdir(), `cv-synth-long-${process.pid}.wav`);
  fs.writeFileSync(wavPath, wav);
  const r = spawnSync(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=0x101018:s=160x90:r=1:d=${LONG_DUR}`, '-i', wavPath, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '10', '-c:a', 'aac', '-b:a', '48k', '-ar', String(SR), '-shortest', LONG_MP4], { encoding: 'utf8' });
  try { fs.unlinkSync(wavPath); } catch (_) { /* ignore */ }
  if (r.status !== 0) throw new Error(`ffmpeg 合成 1200s 长片测试视频失败: ${r.stderr}`);
  console.log(`  long fixture generated in ${Date.now() - t0}ms (${fs.statSync(LONG_MP4).size} bytes)`);
  return true;
}

(async () => {
  const ffmpeg = findFfmpeg({ repoRoot: ROOT });
  t.section('测试素材：真实 ffmpeg 合成带对白音轨的 MP4');
  const generated = ensureFixture(ffmpeg);
  const probe = await probeMedia(ffmpeg, MP4);
  console.log(`  fixture=${MP4} (${generated ? '本次新生成' : '复用已生成'}, ${fs.statSync(MP4).size} bytes) probe=${JSON.stringify(probe)}`);
  t.ok(fs.statSync(MP4).size > 500000, 'fixture MP4 存在且大小正常', fs.statSync(MP4).size);
  t.ok(probe.durationSec >= 67 && probe.durationSec <= 69, 'ffmpeg 读取精确时长 ≈ 68s', probe.durationSec);
  t.eq(probe.hasAudio, true, 'fixture 含音轨');
  t.eq(probe.audioCodec, 'aac', 'fixture 音频编码 aac');
  t.eq(SAMPLE_RATE, 8000, '包络采样率 8000Hz 单声道');
  t.eq(TICK_MS, 50, '包络步长 50ms');
  t.eq(RATE, 20, '包络 20Hz');

  const env = await extractAudioEnvelope(MP4, ffmpeg, { durationSec: probe.durationSec });
  const expectTicks = Math.round(probe.durationSec * 20);
  t.ok(Math.abs(env.length - expectTicks) <= 4, '音轨包络 tick 数 ≈ 时长 × 20Hz', `${env.length} vs ${expectTicks}`);
  t.ok(env.some((v) => v > 0.02), '包络含语音能量峰值', `max=${Math.max(...env).toFixed(4)}`);

  const baseCues = [
    [1.30, 3.95], [5.60, 6.85], [8.20, 11.60], [12.90, 14.20], [16.75, 19.90],
    [21.35, 22.60], [24.90, 28.30], [30.10, 32.50], [34.40, 35.55], [37.85, 41.60],
    [43.05, 43.95], [45.70, 48.90], [50.35, 52.10], [54.65, 58.20], [60.15, 62.90],
  ].map(([s, e], i) => ({ startMs: Math.round(s * 1000), endMs: Math.round(e * 1000), text: `对白第${i + 1}句` }));

  const run = (cues) => alignCuesToVideo({ videoPath: MP4, ffmpegPath: ffmpeg, durationSec: probe.durationSec, cues, envelope: env });
  const details = {};
  const brief = (r) => ({ status: r.status, score: r.score, offsetSec: r.offsetSec, scale: r.scale, scaleLabel: r.scaleLabel, driftDetected: r.driftDetected, torn: r.torn, spreadSec: r.spreadSec, reasons: r.reasons, summary: r.summary, segments: r.segments.map((s) => ({ label: s.label, lagSec: s.lagSec, score: s.score, reliable: s.reliable, activeTicks: s.activeTicks })) });

  // ① accurate subtitles → aligned
  t.section('场景① 准确字幕 → 🟢 已对齐（不改字幕文件）');
  const r1 = await run(baseCues);
  details.accurate = brief(r1);
  console.log('  ', JSON.stringify({ status: r1.status, score: r1.score, offsetSec: r1.offsetSec, drift: r1.driftDetected, torn: r1.torn, summary: r1.summary }));
  t.eq(r1.status, 'aligned', '① 判定为 aligned（🟢 已对齐）');
  t.ok(Math.abs(r1.offsetSec) <= 0.35, '① |offset| ≤ 0.35s', `offset=${r1.offsetSec}s`);
  t.ok(r1.score >= 0.18, '① 相关度分数达标', `score=${r1.score}`);
  t.eq(r1.driftDetected, false, '① 未检测到帧率漂移');
  t.eq(r1.torn, false, '① 分段一致，无撕裂');
  t.ok(r1.summary.startsWith('🟢'), '① 摘要以 🟢 标注', r1.summary);

  // ② subtitle shifted +4.5s (subtitle plays later than speech)
  t.section('场景② 字幕整体滞后 +4.5s → 🟡 已校准，自动拉回');
  const late = baseCues.map((c) => ({ ...c, startMs: c.startMs + 4500, endMs: c.endMs + 4500 }));
  const r2 = await run(late);
  details.late45 = brief(r2);
  console.log('  ', JSON.stringify({ status: r2.status, score: r2.score, offsetSec: r2.offsetSec, drift: r2.driftDetected, torn: r2.torn, summary: r2.summary }));
  t.eq(r2.status, 'calibrated', '② 判定为 calibrated（🟡 已校准）');
  t.ok(Math.abs(r2.offsetSec + 4.5) <= 0.35, '② 计算偏移 ≈ -4.5s', `offset=${r2.offsetSec}s`);
  const fixed2 = applyAlignmentToCues(late, r2);
  const err2 = Math.max(...fixed2.map((c, i) => Math.max(Math.abs(c.startMs - baseCues[i].startMs), Math.abs(c.endMs - baseCues[i].endMs))));
  t.ok(err2 < 350, '② 校正后与真实时间误差 < 0.35s（内存应用）', `maxErr=${err2}ms`);
  const rt2 = roundtripErrorMs(late, baseCues, 'srt', r2.scale, r2.offsetSec);
  t.ok(rt2.errMs < 350, '② 重写 .srt 文件并重新解析后误差 < 0.35s', `maxErr=${rt2.errMs}ms cues=${rt2.cues}`);
  t.ok(rt2.cues === baseCues.length && /00:00:0[1-9]/.test(rt2.text), '② 重写后仍为合法 SRT（15 条对白）', `${rt2.cues} 条`);
  t.eq(r2.driftDetected, false, '② 纯偏移不误报帧率漂移');

  // ③ 25fps sourced subtitle on 23.976fps video (subtitle times = correct / (25/23.976))
  t.section('场景③ 帧率漂移（25fps 字幕用于 23.976fps 视频）→ 🟡 已校准');
  const driftScale = 25 / 23.976;
  const drifted = baseCues.map((c) => ({ ...c, startMs: Math.round(c.startMs / driftScale), endMs: Math.round(c.endMs / driftScale) }));
  const r3 = await run(drifted);
  details.drift25 = { ...brief(r3), driftScale: Number(driftScale.toFixed(6)), topScales: r3.scaleResults.slice(0, 4).map((s) => ({ scale: s.scale, label: s.scaleLabel, score: s.score, offsetSec: s.offsetSec })) };
  console.log('  ', JSON.stringify({ status: r3.status, score: r3.score, scale: r3.scale, scaleLabel: r3.scaleLabel, offsetSec: r3.offsetSec, drift: r3.driftDetected, torn: r3.torn, summary: r3.summary }));
  t.ok(SCALE_DEFS.some((d) => /23\.976/.test(d.scaleLabel || d.label || '')), '比例表包含 23.976 帧率换算');
  t.eq(r3.status, 'calibrated', '③ 判定为 calibrated（🟡 已校准）');
  t.eq(r3.driftDetected, true, '③ 检测到帧率漂移');
  t.ok(Math.abs(r3.scale - driftScale) < 0.001, '③ 选用 25/23.976 ≈ 1.042709 帧率比', `scale=${r3.scale} label=${r3.scaleLabel}`);
  t.ok(/23\.976/.test(r3.scaleLabel), '③ 标注帧率换算方向', r3.scaleLabel);
  t.ok(Math.abs(r3.offsetSec) <= 0.35, '③ 换算后剩余偏移 ≤ 0.35s', `offset=${r3.offsetSec}s`);
  const fixed3 = applyAlignmentToCues(drifted, r3);
  const err3 = Math.max(...fixed3.map((c, i) => Math.max(Math.abs(c.startMs - baseCues[i].startMs), Math.abs(c.endMs - baseCues[i].endMs))));
  t.ok(err3 < 500, '③ 校正后与真实时间误差 < 0.5s（内存应用）', `maxErr=${err3}ms`);
  const rt3srt = roundtripErrorMs(drifted, baseCues, 'srt', r3.scale, r3.offsetSec);
  t.ok(rt3srt.errMs < 500, '③ 重写 .srt 后误差 < 0.5s', `maxErr=${rt3srt.errMs}ms`);
  const rt3ass = roundtripErrorMs(drifted, baseCues, 'ass', r3.scale, r3.offsetSec);
  t.ok(rt3ass.errMs < 500, '③ 重写 .ass 后误差 < 0.5s', `maxErr=${rt3ass.errMs}ms`);
  t.ok(rt3ass.text.includes('[Events]') && rt3ass.text.includes('Dialogue:'), '③ 重写 .ass 保留事件段');

  // ④ unrelated fake subtitles with similar total duration
  t.section('场景④ 不相关假字幕（时长相近）→ 🔴 疑似不匹配，建议换源');
  let s2 = 987654321;
  const rr = () => { s2 = (s2 * 1664525 + 1013904223) >>> 0; return s2 / 4294967296; };
  const fake = []; let tt = 0.8 + rr() * 1.5;
  while (tt < 63) { const len = 0.8 + rr() * 3.2; fake.push({ startMs: Math.round(tt * 1000), endMs: Math.round((tt + len) * 1000), text: 'fake' }); tt += len + 0.4 + rr() * 2.2; }
  const r4 = await run(fake);
  details.fake = { ...brief(r4), fakeCues: fake.length };
  console.log('  ', JSON.stringify({ status: r4.status, score: r4.score, torn: r4.torn, spreadSec: r4.spreadSec, reasons: r4.reasons, summary: r4.summary }));
  t.eq(r4.status, 'mismatch', '④ 判定为 mismatch（🔴 建议换源）');
  t.ok(r4.summary.startsWith('🔴'), '④ 摘要以 🔴 标注', r4.summary);
  t.ok(r4.reasons.length > 0, '④ 给出不匹配原因', r4.reasons.join('；'));

  // ⑤ torn: first 7 cues accurate, last 8 shifted +6s
  t.section('场景⑤ 分段撕裂（前半准确、后半 +6s）→ 🔴 疑似不匹配');
  const torn = baseCues.map((c, i) => (i < 7 ? c : { ...c, startMs: c.startMs + 6000, endMs: c.endMs + 6000 }));
  const r5 = await run(torn);
  details.torn = { ...brief(r5), spreadSec: r5.spreadSec };
  console.log('  ', JSON.stringify({ status: r5.status, score: r5.score, torn: r5.torn, spreadSec: r5.spreadSec, reasons: r5.reasons }));
  t.eq(r5.status, 'mismatch', '⑤ 半对半错被判为 mismatch');
  t.eq(r5.torn, true, '⑤ 分段校验检测到局部峰值撕裂', `spread=${r5.spreadSec}s`);

  // ⑥ early -3s → offset +3s
  t.section('场景⑥ 字幕提前 -3.0s → 🟡 已校准，偏移 +3.0s');
  const earlyBase = baseCues.slice(1); // skip cue 1 (1.30s) which would go negative when shifted -3s
  const early = earlyBase.map((c) => ({ ...c, startMs: c.startMs - 3000, endMs: c.endMs - 3000 }));
  const r6 = await run(early);
  details.early3 = brief(r6);
  console.log('  ', JSON.stringify({ status: r6.status, offsetSec: r6.offsetSec, score: r6.score, summary: r6.summary }));
  t.eq(r6.status, 'calibrated', '⑥ 提前字幕被判为 calibrated');
  t.ok(Math.abs(r6.offsetSec - 3.0) <= 0.35, '⑥ 计算偏移 ≈ +3.0s', `offset=${r6.offsetSec}s`);
  const rt6 = roundtripErrorMs(early, earlyBase, 'srt', r6.scale, r6.offsetSec);
  t.ok(rt6.errMs < 350, '⑥ 重写后误差 < 0.35s', `maxErr=${rt6.errMs}ms`);

  // edge: empty / very few cues
  t.section('边界：过少对白 → 低相关不匹配');
  const sparse = [{ startMs: 800, endMs: 2000, text: '仅一句' }];
  const r7 = await run(sparse);
  details.sparse = brief(r7);
  t.eq(r7.status, 'mismatch', '仅 1 条对白无法确认对齐 → mismatch');
  t.ok(r7.reasons.length > 0, '稀疏字幕给出原因', r7.reasons.join('；'));

  // ============================================================ 长片（1200s）三段 Fast-Seek
  t.section('长片三段 Fast-Seek：1200s 低码率素材，-ss 在 -i 之前仅抽样 3 段（约 10% / 48% / 82%）');
  const longGenerated = ensureLongFixture(ffmpeg);
  const probeLong = await probeMedia(ffmpeg, LONG_MP4);
  console.log(`  long fixture=${LONG_MP4} (${longGenerated ? '本次新生成' : '复用已生成'}, ${fs.statSync(LONG_MP4).size} bytes) probe=${JSON.stringify(probeLong)}`);
  t.ok(fs.statSync(LONG_MP4).size > 4000000, '1200s 长片 fixture 存在且大小正常', fs.statSync(LONG_MP4).size);
  t.ok(probeLong.durationSec >= 1199 && probeLong.durationSec <= 1201, '长片 fixture 时长 ≈ 1200s', probeLong.durationSec);
  t.eq(probeLong.hasAudio, true, '长片 fixture 含音轨');
  t.eq(FAST_SEEK_MIN_DURATION_SEC, 600, '长片阈值 = 600s');
  t.ok(FAST_SEEK_SEARCH_MARGIN_SEC >= 240, '每段互相关搜索余量 ≥ ±240s', FAST_SEEK_SEARCH_MARGIN_SEC);
  const plan = fastSeekPlan(probeLong.durationSec);
  t.ok(plan && plan.starts.length === 3, 'fastSeekPlan(1200s) 规划 3 段', plan && JSON.stringify(plan));
  t.ok(plan.winSec >= 210 && plan.winSec <= 240, '每段窗口 210~240s', plan.winSec);
  t.ok(Math.abs(plan.starts[0] / probeLong.durationSec - 0.10) < 0.01 && Math.abs(plan.starts[1] / probeLong.durationSec - 0.48) < 0.01 && Math.abs(plan.starts[2] / probeLong.durationSec - 0.82) < 0.01, '三段起点约为 10% / 48% / 82%', plan.starts.join(','));
  t.eq(fastSeekPlan(599), null, '短片（< 600s）不启用三段抽样');
  const plan2h = fastSeekPlan(7200);
  t.ok(plan2h && plan2h.winSec === FAST_SEEK_WINDOW_SEC && plan2h.starts.join(',') === '720,3456,5904', '2 小时长片：窗口 240s，起点 720s / 3456s / 5904s', JSON.stringify(plan2h));

  const longScript = buildLongScript();
  const longCues = longScript.map(({ startMs, endMs, text }) => ({ startMs, endMs, text }));

  // Baseline: full sequential extraction + full-length engine
  let tMark = Date.now();
  const longFullEnv = await extractAudioEnvelope(LONG_MP4, ffmpeg, { durationSec: probeLong.durationSec });
  const longFullExtractMs = Date.now() - tMark;
  tMark = Date.now();
  const longFullRes = computeAlignmentFromEnvelope({ envelope: longFullEnv, cues: longCues, durationSec: probeLong.durationSec });
  const longFullComputeMs = Date.now() - tMark;

  // Fast-seek: 3 window extractions only (`-ss` before `-i`) + fast engine
  tMark = Date.now();
  const longSegs = [];
  for (let i = 0; i < plan.starts.length; i += 1) {
    const segEnv = await extractAudioEnvelopeRange(LONG_MP4, ffmpeg, { startSec: plan.starts[i], durationSec: plan.winSec });
    longSegs.push({ label: ['前段', '中段', '后段'][i], startSec: plan.starts[i], durationSec: plan.winSec, envelope: segEnv });
  }
  const longFastExtractMs = Date.now() - tMark;
  tMark = Date.now();
  const rFastAccurate = computeFastSeekAlignment({ segments: longSegs, cues: longCues, durationSec: probeLong.durationSec });
  const longFastComputeMs = Date.now() - tMark;

  const longExtractedSec = Number((longSegs.reduce((a, s) => a + s.envelope.length / RATE, 0)).toFixed(1));
  const longTiming = {
    durationSec: probeLong.durationSec,
    fullExtractMs: longFullExtractMs, fastExtractMs: longFastExtractMs,
    fullComputeMs: longFullComputeMs, fastComputeMs: longFastComputeMs,
    fullTotalMs: longFullExtractMs + longFullComputeMs, fastTotalMs: longFastExtractMs + longFastComputeMs,
    speedupExtract: Number((longFullExtractMs / Math.max(1, longFastExtractMs)).toFixed(2)),
    extractedSec: longExtractedSec,
    fullTicks: longFullEnv.length, fastTicks: longSegs.reduce((a, s) => a + s.envelope.length, 0),
  };
  console.log('  long timing', JSON.stringify(longTiming));
  t.ok(longExtractedSec <= probeLong.durationSec * 0.6, '三段抽样仅提取 ≈54% 音轨（约 648s / 1200s）', `${longExtractedSec}s / ${probeLong.durationSec}s`);
  t.ok(longFastExtractMs < longFullExtractMs, '三段 Fast-Seek 提取耗时低于全片顺序提取', `${longFastExtractMs}ms vs ${longFullExtractMs}ms（×${longTiming.speedupExtract}）`);
  t.ok(longFastExtractMs + longFastComputeMs < longFullExtractMs + longFullComputeMs, 'Fast-Seek 端到端（提取+计算）快于全片流程', `${longFastExtractMs + longFastComputeMs}ms vs ${longFullExtractMs + longFullComputeMs}ms`);
  t.ok(longSegs.every((s) => Math.abs(s.envelope.length - plan.winSec * RATE) <= 4), '三段提取包络长度 ≈ 窗口秒数 × 20Hz', longSegs.map((s) => s.envelope.length).join('/'));

  t.section('长片场景① 准确字幕 → 🟢 已对齐（sampling.mode = fast-seek）');
  details.longAccurate = { ...brief(rFastAccurate), engine: rFastAccurate.engine, sampling: rFastAccurate.sampling };
  console.log('  ', JSON.stringify({ status: rFastAccurate.status, score: rFastAccurate.score, offsetSec: rFastAccurate.offsetSec, sampling: rFastAccurate.sampling, summary: rFastAccurate.summary }));
  t.eq(rFastAccurate.sampling.mode, 'fast-seek', '① 长片走三段 Fast-Seek 抽样');
  t.eq(rFastAccurate.sampling.fallback, false, '① 未触发全片降级');
  t.ok(/fastseek/.test(rFastAccurate.engine), '① 引擎标记为 Fast-Seek 版本', rFastAccurate.engine);
  t.eq(rFastAccurate.segments.length, 3, '① 返回前/中/后 3 段结果');
  t.ok(rFastAccurate.segments.map((s) => s.label).join('/') === '前段/中段/后段', '① 分段标签为 前段/中段/后段', rFastAccurate.segments.map((s) => s.label).join('/'));
  t.ok(rFastAccurate.segments.every((s) => s.reliable && s.score >= 0.18), '① 三段均可靠且相关度达标', rFastAccurate.segments.map((s) => `${s.label} ${s.score}`).join(' / '));
  t.eq(rFastAccurate.status, 'aligned', '① 判定为 aligned（🟢 已对齐）');
  t.ok(Math.abs(rFastAccurate.offsetSec) <= 0.35, '① |offset| ≤ 0.35s', `offset=${rFastAccurate.offsetSec}s`);
  t.ok(rFastAccurate.score >= 0.18, '① 相关度分数达标', `score=${rFastAccurate.score}`);
  t.eq(rFastAccurate.driftDetected, false, '① 未检测到帧率漂移');
  t.eq(rFastAccurate.torn, false, '① 分段一致，无撕裂');
  t.ok(rFastAccurate.summary.startsWith('🟢'), '① 摘要以 🟢 标注', rFastAccurate.summary);
  t.eq(rFastAccurate.status, longFullRes.status, '① 与全片引擎判定一致（aligned）');
  t.ok(Math.abs(rFastAccurate.offsetSec - longFullRes.offsetSec) <= 0.15, '① 与全片引擎偏移差 ≤ 0.15s', `fast=${rFastAccurate.offsetSec} full=${longFullRes.offsetSec}`);

  const longRun = (cues) => alignCuesToVideo({ videoPath: LONG_MP4, ffmpegPath: ffmpeg, durationSec: probeLong.durationSec, cues });

  t.section('长片场景② 整体滞后 +4.5s → 🟡 已校准，自动拉回');
  const longLate = longCues.map((c) => ({ ...c, startMs: c.startMs + 4500, endMs: c.endMs + 4500 }));
  const rLong2 = await longRun(longLate);
  details.longLate45 = { ...brief(rLong2), sampling: rLong2.sampling };
  console.log('  ', JSON.stringify({ status: rLong2.status, score: rLong2.score, offsetSec: rLong2.offsetSec, drift: rLong2.driftDetected, torn: rLong2.torn, summary: rLong2.summary }));
  t.eq(rLong2.sampling.mode, 'fast-seek', '② 长片走三段 Fast-Seek 抽样');
  t.eq(rLong2.status, 'calibrated', '② 判定为 calibrated（🟡 已校准）');
  t.ok(Math.abs(rLong2.offsetSec + 4.5) <= 0.35, '② 计算偏移 ≈ -4.5s', `offset=${rLong2.offsetSec}s`);
  t.eq(rLong2.driftDetected, false, '② 纯偏移不误报帧率漂移');
  const longFixed2 = applyAlignmentToCues(longLate, rLong2);
  const longErr2 = Math.max(...longFixed2.map((c, i) => Math.max(Math.abs(c.startMs - longCues[i].startMs), Math.abs(c.endMs - longCues[i].endMs))));
  t.ok(longErr2 < 350, '② 校正后与真实时间误差 < 0.35s', `maxErr=${longErr2}ms`);
  const longRt2 = roundtripErrorMs(longLate, longCues, 'srt', rLong2.scale, rLong2.offsetSec);
  t.ok(longRt2.errMs < 350 && longRt2.cues === longCues.length, '② 重写 .srt 文件并重新解析后误差 < 0.35s', `maxErr=${longRt2.errMs}ms cues=${longRt2.cues}`);

  t.section('长片场景③ 帧率漂移（25fps 字幕用于 23.976fps 视频）→ 🟡 已校准');
  const longDriftScale = 25 / 23.976;
  const longDrifted = longCues.map((c) => ({ ...c, startMs: Math.round(c.startMs / longDriftScale), endMs: Math.round(c.endMs / longDriftScale) }));
  const rLong3 = await longRun(longDrifted);
  details.longDrift25 = { ...brief(rLong3), driftScale: Number(longDriftScale.toFixed(6)), sampling: rLong3.sampling, topScales: rLong3.scaleResults.slice(0, 4).map((s) => ({ scale: s.scale, label: s.scaleLabel, score: s.score, offsetSec: s.offsetSec })) };
  console.log('  ', JSON.stringify({ status: rLong3.status, score: rLong3.score, scale: rLong3.scale, scaleLabel: rLong3.scaleLabel, offsetSec: rLong3.offsetSec, drift: rLong3.driftDetected, torn: rLong3.torn, summary: rLong3.summary }));
  t.eq(rLong3.sampling.mode, 'fast-seek', '③ 长片走三段 Fast-Seek 抽样');
  t.eq(rLong3.status, 'calibrated', '③ 判定为 calibrated（🟡 已校准）');
  t.eq(rLong3.driftDetected, true, '③ 三段联合测试检测到帧率漂移');
  t.ok(Math.abs(rLong3.scale - longDriftScale) < 0.001, '③ 选用 25/23.976 ≈ 1.042709 帧率比', `scale=${rLong3.scale} label=${rLong3.scaleLabel}`);
  t.ok(Math.abs(rLong3.offsetSec) <= 0.35, '③ 换算后剩余偏移 ≤ 0.35s', `offset=${rLong3.offsetSec}s`);
  const longFixed3 = applyAlignmentToCues(longDrifted, rLong3);
  const longErr3 = Math.max(...longFixed3.map((c, i) => Math.max(Math.abs(c.startMs - longCues[i].startMs), Math.abs(c.endMs - longCues[i].endMs))));
  t.ok(longErr3 < 500, '③ 校正后与真实时间误差 < 0.5s（内存应用）', `maxErr=${longErr3}ms`);
  const longRt3 = roundtripErrorMs(longDrifted, longCues, 'srt', rLong3.scale, rLong3.offsetSec);
  t.ok(longRt3.errMs < 500, '③ 重写 .srt 后误差 < 0.5s', `maxErr=${longRt3.errMs}ms`);

  t.section('长片场景④ 不相关假字幕（全长 1200s）→ 🔴 疑似不匹配，建议换源');
  let s3 = 987654321;
  const rr3 = () => { s3 = (s3 * 1664525 + 1013904223) >>> 0; return s3 / 4294967296; };
  const longFake = []; let tt3 = 0.8 + rr3() * 1.5;
  while (tt3 < probeLong.durationSec - 6) { const len = 0.8 + rr3() * 3.2; longFake.push({ startMs: Math.round(tt3 * 1000), endMs: Math.round((tt3 + len) * 1000), text: 'fake' }); tt3 += len + 0.4 + rr3() * 2.2; }
  const rLong4 = await longRun(longFake);
  details.longFake = { ...brief(rLong4), fakeCues: longFake.length, sampling: rLong4.sampling };
  console.log('  ', JSON.stringify({ status: rLong4.status, score: rLong4.score, torn: rLong4.torn, spreadSec: rLong4.spreadSec, reasons: rLong4.reasons, summary: rLong4.summary }));
  t.eq(rLong4.sampling.mode, 'fast-seek', '④ 长片走三段 Fast-Seek 抽样');
  t.eq(rLong4.status, 'mismatch', '④ 判定为 mismatch（🔴 建议换源）');
  t.ok(rLong4.summary.startsWith('🔴'), '④ 摘要以 🔴 标注', rLong4.summary);
  t.ok(rLong4.reasons.length > 0, '④ 给出不匹配原因', rLong4.reasons.join('；'));

  t.section('长片场景⑤ 分段撕裂（前半准确、后半 +6s）→ 🔴 疑似不匹配');
  const longTorn = longCues.map((c) => (c.startMs < 600000 ? c : { ...c, startMs: c.startMs + 6000, endMs: c.endMs + 6000 }));
  const rLong5 = await longRun(longTorn);
  details.longTorn = { ...brief(rLong5), spreadSec: rLong5.spreadSec, sampling: rLong5.sampling };
  console.log('  ', JSON.stringify({ status: rLong5.status, score: rLong5.score, torn: rLong5.torn, spreadSec: rLong5.spreadSec, reasons: rLong5.reasons }));
  t.eq(rLong5.sampling.mode, 'fast-seek', '⑤ 长片走三段 Fast-Seek 抽样');
  t.eq(rLong5.status, 'mismatch', '⑤ 前后半撕裂被判为 mismatch');
  t.eq(rLong5.torn, true, '⑤ 三段联合校验检测到局部偏移撕裂', `spread=${rLong5.spreadSec}s`);
  t.ok(rLong5.spreadSec >= 5.0, '⑤ 撕裂幅度 ≈ 6s', `spread=${rLong5.spreadSec}s`);

  t.section('短片兼容与降级：短片走全片提取；抽样取不到音频时自动降级全片并打日志');
  const rShortNoEnv = await alignCuesToVideo({ videoPath: MP4, ffmpegPath: ffmpeg, durationSec: probe.durationSec, cues: baseCues });
  t.eq(rShortNoEnv.status, 'aligned', '短片（68s）未传缓存包络时仍走全片提取并判定 aligned');
  t.eq(rShortNoEnv.engine, 'cinevault-audio-align@1.0', '短片使用全片引擎 v1.0');
  t.eq(rShortNoEnv.sampling.mode, 'full', '短片 sampling.mode = full');
  t.eq(rShortNoEnv.sampling.fallback, false, '短片未触发降级');
  t.eq(rShortNoEnv.sampling.extractedSec, Number((probe.durationSec).toFixed(1)), '短片全片提取秒数 ≈ 影片时长');
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => { warns.push(a.join(' ')); };
  let rFallback;
  try {
    // Claim a long duration for the short fixture: fast-seek windows land past EOF → empty audio → fallback to full extraction.
    rFallback = await alignCuesToVideo({ videoPath: MP4, ffmpegPath: ffmpeg, durationSec: 700, cues: baseCues, options: { fastSeekMinDurationSec: 600 } });
  } finally { console.warn = origWarn; }
  t.eq(rFallback.sampling.fallback, true, '异常容器秒跳取不到音频时自动降级回全片提取');
  t.eq(rFallback.sampling.mode, 'full', '降级后 sampling.mode = full');
  t.eq(rFallback.engine, 'cinevault-audio-align@1.0', '降级后使用全片引擎 v1.0');
  t.ok(String(rFallback.sampling.fallbackReason || '').length > 0, '降级原因写入 sampling.fallbackReason', rFallback.sampling.fallbackReason);
  t.ok(warns.some((w) => w.includes('Fast-Seek') && w.includes('降级') && w.includes('全片提取')), '降级时向日志打印原因', warns[0] || '无');

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'audio-align-scenarios.json'), JSON.stringify({
    fixture: MP4, fixtureBytes: fs.statSync(MP4).size, probe, envelopeTicks: env.length, ffmpeg,
    scenarios: details,
    long: {
      fixture: LONG_MP4, fixtureBytes: fs.statSync(LONG_MP4).size, generated: longGenerated, probe: probeLong, plan, timing: longTiming,
      sampling: rFastAccurate.sampling,
      accurate: { status: rFastAccurate.status, offsetSec: rFastAccurate.offsetSec, score: rFastAccurate.score, fullStatus: longFullRes.status, fullOffsetSec: longFullRes.offsetSec, fullScore: longFullRes.score },
      late45: { status: rLong2.status, offsetSec: rLong2.offsetSec, errMsAfterFix: longErr2, errMsAfterSrtRewrite: longRt2.errMs, sampling: rLong2.sampling },
      drift25: { status: rLong3.status, scale: rLong3.scale, label: rLong3.scaleLabel, offsetSec: rLong3.offsetSec, errMsAfterFix: longErr3, errMsAfterSrtRewrite: longRt3.errMs, sampling: rLong3.sampling },
      fake: { status: rLong4.status, score: rLong4.score, torn: rLong4.torn, reasons: rLong4.reasons, sampling: rLong4.sampling },
      torn: { status: rLong5.status, torn: rLong5.torn, spreadSec: rLong5.spreadSec, sampling: rLong5.sampling },
    },
    verification: {
      accurate: { status: r1.status, offsetSec: r1.offsetSec, score: r1.score },
      late45: { offsetSec: r2.offsetSec, errMsAfterFix: err2, errMsAfterSrtRewrite: rt2.errMs },
      drift25: { scale: r3.scale, label: r3.scaleLabel, offsetSec: r3.offsetSec, errMsAfterFix: err3, errMsAfterSrtRewrite: rt3srt.errMs, errMsAfterAssRewrite: rt3ass.errMs },
      fake: { status: r4.status, score: r4.score, torn: r4.torn, reasons: r4.reasons },
      torn: { status: r5.status, torn: r5.torn, spreadSec: r5.spreadSec },
      early3: { offsetSec: r6.offsetSec, errMsAfterSrtRewrite: rt6.errMs },
    },
  }, null, 2));

  t.finish({ fixture: MP4, ffmpeg });
})().catch((err) => { console.error(err); t.ok(false, '测试执行异常', err && err.stack ? err.stack.split('\n').slice(0, 3).join(' | ') : String(err)); t.finish(); process.exitCode = 1; });

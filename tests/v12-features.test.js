'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { suite } = require('./helpers');

const {
  detectLangFromFilenameTag,
  detectLangFromText,
  detectSubtitleFileLang,
  matchTargetLang,
  scoreLanguageForTarget,
  subtitleFileLangTag,
} = require('../src/core/subtitle-lang');
const {
  traditionalToSimplified,
  convertAssTextSegment,
  convertSubtitleTraditionalToSimplified,
} = require('../src/core/chinese-convert');
const {
  sanitizeZipEntryName,
  extractZipEntries,
  pickBestSubtitleFromZip,
  isZipBuffer,
  createSimpleZipBuffer,
} = require('../src/core/zip-safe');
const {
  SUB_PROBE_VERSION,
  findFfmpeg,
  parseFfmpegProbeOutput,
  probeMedia,
  extractEmbeddedSubtitle,
  checkRemuxSafety,
  remuxVideoSubtitles,
  restoreOriginalVideo,
  detectPlayers,
  launchPlayer,
} = require('../src/core/media');
const {
  parseSubtitle,
  serializeSrt,
  generateOpaqueMaskAss,
} = require('../src/core/subtitle-codec');
const {
  REGION_PRESETS,
  METADATA_PROVIDERS_CATALOG,
  SUBTITLE_PROVIDERS_CATALOG,
  COMPLIANCE_ATTRIBUTIONS,
  normalizeProviderSettings,
  applyRegionPreset,
  ProviderCircuitBreaker,
} = require('../src/core/provider-manager');
const { OmdbClient } = require('../src/core/omdb');
const { TvmazeClient } = require('../src/core/tvmaze');
const { OpenSubtitlesClient, computeOpenSubtitlesHash } = require('../src/core/opensubtitles');
const { SubdlClient } = require('../src/core/subdl');
const { SubSourceClient } = require('../src/core/subsource');
const { AiService } = require('../src/core/ai-service');
const {
  RELEASE_NOTES,
  getReleaseNotes,
  shouldShowWhatsNew,
} = require('../src/core/release-notes');
const { LibraryService, isCircuitOutageError } = require('../src/core/library-service');
const i18n = require('../renderer/i18n');

const t = suite('v12-features');
const ROOT = path.join(__dirname, '..');

function startServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function waitScanDone(svc, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = svc.getJobsStatus().scan;
    if (st && (st.status === 'done' || st.status === 'error')) return st;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('scan timeout');
}

function makeTempDir(prefix = 'cv-v12-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createSyntheticMkvWithSubtitles(ffmpegPath, outPath, { enSrtPath, twSrtPath }) {
  const args = [
    '-y',
    '-f', 'lavfi', '-i', 'color=c=black:s=320x240:d=4',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
    '-i', enSrtPath,
    '-i', twSrtPath,
    '-map', '0:v:0',
    '-map', '1:a:0',
    '-map', '2:0',
    '-map', '3:0',
    '-c:v', 'mpeg4',
    '-c:a', 'aac',
    '-c:s', 'srt',
    '-metadata:s:s:0', 'language=eng',
    '-metadata:s:s:0', 'title=English SDH',
    '-disposition:s:0', 'default',
    '-metadata:s:s:1', 'language=zho',
    '-metadata:s:s:1', 'title=Traditional Chinese',
    '-disposition:s:1', '0',
    outPath,
  ];
  const r = spawnSync(ffmpegPath, args, { encoding: 'utf8', timeout: 30000 });
  if (r.status !== 0) {
    throw new Error(`ffmpeg synthetic mkv failed (exit ${r.status}): ${(r.stderr || '').slice(-400)}`);
  }
}

(async () => {
  const tmpRoot = makeTempDir();
  try {
    // =========================================================================
    // PILLAR 1: Embedded/external subtitle language detection & zero-leak coverage
    // =========================================================================
    t.section('Pillar 1 — Subtitle Language Detection & Multi-Track Parsing');

    t.ok(SUB_PROBE_VERSION === 3, 'SUB_PROBE_VERSION is 3 for multi-track + text-sample migration');

    const sampleProbeStderr = [
      'Input #0, matroska,webm, from \'movie.mkv\':',
      '  Duration: 01:52:10.40, start: 0.000000, bitrate: 4500 kb/s',
      '  Stream #0:0(eng): Video: hevc (Main 10), yuv420p10le(tv, bt2020nc/bt2020/smpte2084), 3840x2160 [SAR 1:1 DAR 16:9], 23.98 fps (default)',
      '    Side data:',
      '      DOVI configuration record: version: 1.0, profile: 8',
      '  Stream #0:1(eng): Audio: dts, 48000 Hz, 5.1(side), fltp (default)',
      '  Stream #0:2(eng): Subtitle: subrip (default)',
      '    Metadata:',
      '      title           : English (Forced)',
      '  Stream #0:3(jpn): Subtitle: hdmv_pgs_subtitle',
      '    Metadata:',
      '      title           : Japanese PGS',
      '  Stream #0:4(chi): Subtitle: ass (forced)',
      '    Metadata:',
      '      title           : 繁體中文',
    ].join('\n');

    const parsedProbe = parseFfmpegProbeOutput(sampleProbeStderr);
    t.ok(parsedProbe.subProbeVersion === 3, 'parseFfmpegProbeOutput tags subProbeVersion=3');
    t.ok(parsedProbe.hasDolbyVision === true, 'parseFfmpegProbeOutput detects Dolby Vision');
    t.ok(Array.isArray(parsedProbe.subtitleStreams) && parsedProbe.subtitleStreams.length === 3, 'parses all 3 embedded subtitle streams');
    t.ok(parsedProbe.subtitleStreams[0].langCode === 'en' && parsedProbe.subtitleStreams[0].isDefault === true && parsedProbe.subtitleStreams[0].isText === true, 'track #0 parsed as default English text subrip');
    t.ok(parsedProbe.subtitleStreams[1].langCode === 'ja' && parsedProbe.subtitleStreams[1].isBitmap === true, 'track #1 parsed as Japanese bitmap PGS');
    t.ok(parsedProbe.subtitleStreams[2].langCode === 'zh-TW' && parsedProbe.subtitleStreams[2].isForced === true && parsedProbe.subtitleStreams[2].isText === true, 'track #2 parsed as forced Traditional Chinese ASS');

    t.ok(detectLangFromFilenameTag('Movie.2024.chs.srt').langCode === 'zh-CN', 'filename tag .chs -> zh-CN');
    t.ok(detectLangFromFilenameTag('Movie.2024.cht.ass').langCode === 'zh-TW', 'filename tag .cht -> zh-TW');
    t.ok(detectLangFromFilenameTag('Movie.2024.eng.srt').langCode === 'en', 'filename tag .eng -> en');
    t.ok(detectLangFromFilenameTag('Movie.2024.jpn.srt').langCode === 'ja', 'filename tag .jpn -> ja');
    t.ok(detectLangFromText('我们一起去电影院看这场精彩的电影吧，这里有很多关于时间和记忆的故事。').langCode === 'zh-CN', 'text sampling detects Simplified Chinese');
    t.ok(detectLangFromText('我們一起去電影院看這場精彩的電影吧，這裡有很多關於時間和記憶的真實故事。').langCode === 'zh-TW', 'text sampling detects Traditional Chinese');
    t.ok(detectLangFromText('Hello everyone, welcome back to the theater tonight for this wonderful screening.').langCode === 'en', 'text sampling detects English');
    t.ok(matchTargetLang('zh-CN', 'zh-CN').matches === true, 'matchTargetLang zh-CN matches zh-CN');
    t.ok(matchTargetLang('en', 'zh-CN').matches === false, 'matchTargetLang en does not match zh-CN');
    t.ok(matchTargetLang('zh-TW', 'zh-CN').matches === false, 'matchTargetLang zh-TW is distinct from zh-CN');
    t.ok(matchTargetLang('en', 'any').matches === true, 'matchTargetLang any accepts any language');
    t.ok(scoreLanguageForTarget(['zh-CN'], '简体中文字幕', 'zh-CN') > scoreLanguageForTarget(['en'], 'English.srt', 'zh-CN'), 'scoreLanguageForTarget ranks target lang above foreign');
    t.ok(subtitleFileLangTag('zh-CN') === 'zh', 'subtitleFileLangTag(zh-CN) === zh');

    // Offline Traditional -> Simplified conversion
    t.section('Pillar 1 — Offline Traditional-to-Simplified & Opaque Mask ASS');
    const tradSample = '這是一段繁體中文對白，關於電影、時間與記憶的真實故事。';
    const simpSample = traditionalToSimplified(tradSample);
    t.ok(simpSample.includes('这') && simpSample.includes('繁体') && simpSample.includes('电影') && simpSample.includes('时间'), 'traditionalToSimplified converts common Traditional chars', simpSample);
    const assSeg = convertAssTextSegment('{\\an2\\pos(960,1000)}這是一場精彩電影\\N{\\fs36}歡迎觀看');
    t.ok(assSeg.startsWith('{\\an2\\pos(960,1000)}') && assSeg.includes('\\N{\\fs36}') && assSeg.includes('这是') && assSeg.includes('电影') && assSeg.includes('欢迎'), 'convertAssTextSegment preserves ASS override tags and \\N', assSeg);
    const tradSrt = '1\n00:00:01,000 --> 00:00:03,500\n歡迎來到這個電影世界\n\n2\n00:00:04,000 --> 00:00:06,200\n時間會證明一切\n';
    const simpSrt = convertSubtitleTraditionalToSimplified(tradSrt, '.srt');
    t.ok(simpSrt.includes('00:00:01,000 --> 00:00:03,500') && simpSrt.includes('欢迎来到这个电影世界') && simpSrt.includes('时间会证明一切'), 'convertSubtitleTraditionalToSimplified preserves SRT timestamps and converts text');

    // Opaque Mask ASS (dual-layer full-width opaque black vector band + centered white text)
    const parsedCues = parseSubtitle(simpSrt, '.srt').cues;
    const opaqueAss = generateOpaqueMaskAss(parsedCues);
    t.ok(opaqueAss.includes('[V4+ Styles]') && opaqueAss.includes('Style: MaskBar,') && opaqueAss.includes('Style: MaskText,'), 'opaque mask ASS defines MaskBar and MaskText styles');
    t.ok(opaqueAss.includes('&H00000000'), 'opaque mask ASS sets solid opaque black colour &H00000000');
    t.ok(opaqueAss.includes('{\\an7\\pos(0,0)\\p1}') && opaqueAss.includes('Dialogue: 0,') && opaqueAss.includes('Dialogue: 1,'), 'opaque mask ASS emits Layer 0 full-width vector bar and Layer 1 dialogue');
    const reparsedAss = parseSubtitle(opaqueAss, '.ass');
    t.ok(reparsedAss.cues.length >= parsedCues.length, 'opaque mask ASS preserves all dialogue cues');

    // Zero-leak external player launch arguments
    t.section('Pillar 1 — External Player Zero-Leak Launch Arguments');
    const dummyVideo = path.join(tmpRoot, 'dummy.mkv');
    const dummySub = path.join(tmpRoot, 'dummy.zh.default.srt');
    fs.writeFileSync(dummyVideo, 'video');
    fs.writeFileSync(dummySub, simpSrt);

    // Test mpv args
    const mpvCalls = [];
    await launchPlayer({
      videoPath: dummyVideo,
      subtitlePath: dummySub,
      platform: 'darwin',
      existsSync: (p) => p === dummyVideo || p === dummySub || p === '/opt/homebrew/bin/mpv',
      spawnImpl: (cmd, args) => { mpvCalls.push({ cmd, args }); return { unref() {} }; },
    });
    t.ok(mpvCalls.length === 1 && mpvCalls[0].args.includes('--secondary-sid=no') && mpvCalls[0].args.includes('--sid=auto') && mpvCalls[0].args.includes(`--sub-file=${dummySub}`), 'mpv passes --sid=auto, --secondary-sid=no, and --sub-file');

    // Test IINA CLI args
    const iinaCalls = [];
    await launchPlayer({
      videoPath: dummyVideo,
      subtitlePath: dummySub,
      platform: 'darwin',
      existsSync: (p) => p === dummyVideo || p === dummySub || p === '/Applications/IINA.app/Contents/MacOS/iina-cli',
      spawnImpl: (cmd, args) => { iinaCalls.push({ cmd, args }); return { unref() {} }; },
    });
    t.ok(iinaCalls.length === 1 && iinaCalls[0].args.includes(`--sub=${dummySub}`) && iinaCalls[0].args.includes('--mpv-secondary-sid=no'), 'IINA CLI passes --sub and --mpv-secondary-sid=no');

    // Test VLC args
    const vlcCalls = [];
    await launchPlayer({
      videoPath: dummyVideo,
      subtitlePath: dummySub,
      platform: 'darwin',
      existsSync: (p) => p === dummyVideo || p === dummySub || p === '/Applications/VLC.app/Contents/MacOS/VLC',
      spawnImpl: (cmd, args) => { vlcCalls.push({ cmd, args }); return { unref() {} }; },
    });
    t.ok(vlcCalls.length === 1 && vlcCalls[0].args.includes(`--sub-file=${dummySub}`), 'VLC passes --sub-file');

    // Test PotPlayer args on Windows
    const potCalls = [];
    await launchPlayer({
      videoPath: dummyVideo,
      subtitlePath: dummySub,
      platform: 'win32',
      env: { ProgramFiles: 'C:\\Program Files' },
      existsSync: (p) => p === dummyVideo || p === dummySub || p.includes('PotPlayerMini64.exe'),
      spawnImpl: (cmd, args) => { potCalls.push({ cmd, args }); return { unref() {} }; },
    });
    t.ok(potCalls.length === 1 && potCalls[0].args.includes(`/sub=${dummySub}`), 'PotPlayer passes /sub=');
    t.ok(Array.isArray(detectPlayers('darwin', { existsSync: () => false })), 'detectPlayers falls back gracefully when none installed');

    // Guarded remux safety checks
    t.section('Pillar 1 — Guarded Lossless Remux Safety & Real FFmpeg End-to-End');
    const tsFile = path.join(tmpRoot, 'clip.ts');
    fs.writeFileSync(tsFile, Buffer.alloc(1024));
    const tsSafety = checkRemuxSafety(tsFile, { hasDolbyVision: false });
    t.ok(tsSafety.safe === false && tsSafety.issues.some((x) => x.includes('.ts')), 'checkRemuxSafety blocks .ts container');

    const dvSafety = checkRemuxSafety(dummyVideo, { hasDolbyVision: true });
    t.ok(dvSafety.safe === false && dvSafety.issues.some((x) => /Dolby Vision|杜比视界/i.test(x)), 'checkRemuxSafety blocks Dolby Vision');

    const lowDiskSafety = checkRemuxSafety(dummyVideo, { hasDolbyVision: false }, {
      statfsSync: () => ({ bavail: 10, bsize: 4096 }),
    });
    t.ok(lowDiskSafety.safe === false && lowDiskSafety.issues.some((x) => /空间/.test(x)), 'checkRemuxSafety blocks insufficient disk space');

    const readOnlySafety = checkRemuxSafety(dummyVideo, { hasDolbyVision: false }, {
      accessSync: () => { throw new Error('EACCES'); },
    });
    t.ok(readOnlySafety.safe === false && readOnlySafety.issues.some((x) => /只读|写入/.test(x)), 'checkRemuxSafety blocks read-only volume');

    // Real FFmpeg test: synthetic MKV with wrong-language default EN + TW track
    const ffmpegPath = findFfmpeg({ repoRoot: ROOT, platform: process.platform, arch: process.arch });
    t.ok(Boolean(ffmpegPath && fs.existsSync(ffmpegPath)), 'bundled or system ffmpeg found for real container tests', ffmpegPath);

    const movieDir = path.join(tmpRoot, 'Movies');
    fs.mkdirSync(movieDir, { recursive: true });
    const enSrtFile = path.join(tmpRoot, 'src-en.srt');
    const twSrtFile = path.join(tmpRoot, 'src-tw.srt');
    fs.writeFileSync(enSrtFile, '1\n00:00:00,500 --> 00:00:01,800\nGood evening everyone.\n\n2\n00:00:02,000 --> 00:00:03,500\nWelcome to the cinema.\n');
    fs.writeFileSync(twSrtFile, '1\n00:00:00,500 --> 00:00:01,800\n各位晚上好，歡迎來到電影院。\n\n2\n00:00:02,000 --> 00:00:03,500\n這場放映即將開始。\n');

    const synthMkv = path.join(movieDir, 'Test.Film.2024.1080p.mkv');
    createSyntheticMkvWithSubtitles(ffmpegPath, synthMkv, { enSrtPath: enSrtFile, twSrtPath: twSrtFile });
    const origMkvBytes = fs.readFileSync(synthMkv);

    // Put a wrong-language external English subtitle alongside it
    const wrongExtSrt = path.join(movieDir, 'Test.Film.2024.1080p.en.srt');
    fs.writeFileSync(wrongExtSrt, '1\n00:00:00,500 --> 00:00:01,800\nWrong language external English line.\n');

    const probedReal = await probeMedia(ffmpegPath, synthMkv);
    t.ok(probedReal.subProbeVersion === 3 && probedReal.subtitleStreams.length === 2, 'probeMedia reads both embedded subtitle tracks from real MKV', JSON.stringify(probedReal.subtitleStreams));
    t.ok(probedReal.subtitleStreams[0].langCode === 'en' && probedReal.subtitleStreams[0].isDefault === true, 'real MKV track #0 is default en');
    t.ok(probedReal.subtitleStreams[1].langCode === 'zh-TW', 'real MKV track #1 is zh-TW');

    // Extract track #0 directly
    const extracted0 = await extractEmbeddedSubtitle(ffmpegPath, synthMkv, 0);
    t.ok(extracted0.text.includes('Good evening everyone.'), 'extractEmbeddedSubtitle losslessly extracts track #0');

    // Full LibraryService test for Pillar 1
    const dataDir = path.join(tmpRoot, 'data-p1');
    const svc = new LibraryService({ dataDir, ffmpegPath, minSizeBytes: 100 }).init();
    svc.addFolder(movieDir, { scanMode: 'full' });
    await svc.scanStart({ force: true });
    await waitScanDone(svc);
    const movies = svc.listMovies();
    t.ok(movies.length === 1, 'LibraryService scanned synthetic MKV');
    const movie = movies[0];

    // Verify wrong-language embedded + external subtitle detection & coverage
    const cov0 = svc.getSubtitleCoverage(movie.id);
    t.ok(cov0.hasWrongLangEmbedded === true && cov0.wrongLangEmbeddedCount >= 1, 'getSubtitleCoverage flags wrong-language embedded tracks');
    t.ok(Array.isArray(cov0.wrongLangExternalSubs) && cov0.wrongLangExternalSubs.length >= 1, 'getSubtitleCoverage flags wrong-language external subtitle');
    t.ok(movie.sub.status === 'none' || !matchTargetLang(movie.sub.activeLang || movie.sub.langCode, 'zh-CN').matches, 'movie with only wrong-language subtitles is not treated as having target zh-CN subtitle');

    // Test subProbeVersion migration: force legacy v1 cache and re-scan
    svc.library.movies[movie.id].subProbeVersion = 1;
    svc.library.movies[movie.id].subtitleStreams = [];
    await svc.scanStart({ force: false });
    await waitScanDone(svc);
    const migrated = svc.getMovie(movie.id);
    t.ok(migrated.subProbeVersion === 3 && migrated.subtitleStreams.length === 2, 'subProbeVersion=1 legacy cache automatically migrates to v3 multi-track on scan');

    // Disable wrong-language external subtitles (non-destructive .disabled.bak)
    const disRes = await svc.disableWrongLangExternalSubtitles(movie.id);
    t.ok(disRes.disabled.length === 1 && !fs.existsSync(wrongExtSrt) && fs.existsSync(`${wrongExtSrt}.disabled.bak`), 'disableWrongLangExternalSubtitles renames to .disabled.bak without deleting');

    // Extract embedded Traditional Chinese track #1 and convert offline to Simplified Chinese
    // Because track #0 is default wrong-language embedded, output should use .zh.default.srt priority naming!
    const afterExtT2S = await svc.extractEmbeddedSubtitleTrack(movie.id, 1, { convertToSimplified: true });
    t.ok(Boolean(afterExtT2S.sub && afterExtT2S.sub.activePath && afterExtT2S.sub.activePath.endsWith('.zh.default.srt')), 'priority naming writes .zh.default.srt when default wrong-language embedded track exists', afterExtT2S.sub && afterExtT2S.sub.activePath);
    const t2sText = fs.readFileSync(afterExtT2S.sub.activePath, 'utf8');
    t.ok(t2sText.includes('欢迎来到电影院') && t2sText.includes('这场放映即将开始'), 'extracted embedded zh-TW track converted offline to Simplified Chinese');

    // Enable and disable opaque black-box mask ASS
    const afterMaskOn = await svc.generateOpaqueMaskSubtitle(movie.id, { enable: true });
    t.ok(afterMaskOn.sub.isOpaqueMask === true && afterMaskOn.sub.activePath.endsWith('.ass'), 'generateOpaqueMaskSubtitle enables opaque black-box ASS');
    const maskAssContent = fs.readFileSync(afterMaskOn.sub.activePath, 'utf8');
    t.ok(maskAssContent.includes('&H00000000') && maskAssContent.includes('Style: MaskBar,') && maskAssContent.includes('{\\an7\\pos(0,0)\\p1}'), 'written opaque mask ASS file contains full-width MaskBar vector rectangle and &H00000000');
    const afterMaskOff = await svc.generateOpaqueMaskSubtitle(movie.id, { enable: false });
    t.ok(afterMaskOff.sub.isOpaqueMask === false, 'generateOpaqueMaskSubtitle disables opaque mask cleanly');

    // Test lossless remux: replace_with_target -> verify only 1 default chi track, .orig_video.bak exists -> restore -> exact bytes
    const remuxCheck = svc.checkRemuxSafetyForMovie(movie.id);
    t.ok(remuxCheck.safe === true, 'checkRemuxSafetyForMovie passes for writable normal MKV');
    const remuxRes = await svc.remuxMovieSubtitles(movie.id, { mode: 'replace_with_target' });
    t.ok(fs.existsSync(remuxRes.backupPath), 'remux creates .orig_video.bak backup');
    const probedAfterRemux = await probeMedia(ffmpegPath, synthMkv);
    t.ok(probedAfterRemux.subtitleStreams.length === 1 && probedAfterRemux.subtitleStreams[0].isDefault === true && probedAfterRemux.subtitleStreams[0].langCode.startsWith('zh'), 'replace_with_target remux leaves single default target Chinese subtitle track', JSON.stringify(probedAfterRemux.subtitleStreams));

    // Also test strip_embedded directly via remuxVideoSubtitles on a copy
    const stripCopy = path.join(tmpRoot, 'strip-test.mkv');
    fs.writeFileSync(stripCopy, origMkvBytes);
    await remuxVideoSubtitles(ffmpegPath, { videoPath: stripCopy, mode: 'strip_embedded' });
    const probedStripped = await probeMedia(ffmpegPath, stripCopy);
    t.ok(probedStripped.subtitleStreams.length === 0, 'strip_embedded remux removes all embedded subtitle tracks');
    restoreOriginalVideo(stripCopy);
    t.ok(fs.readFileSync(stripCopy).equals(origMkvBytes), 'restoreOriginalVideo restores exact original MKV bytes');

    // Restore via LibraryService
    const restoredRes = await svc.restoreOriginalMovieVideo(movie.id);
    t.ok(fs.readFileSync(synthMkv).equals(origMkvBytes) && restoredRes.movie.subtitleStreams.length === 2, 'LibraryService.restoreOriginalMovieVideo restores original MKV bytes and re-probes tracks');

    // Verify extractEmbeddedSubtitleTrack disables superseded prior active subtitle (.disabled.bak)
    const freshBeforeExtract = svc.getMovie(movie.id) || restoredRes.movie;
    const prevActiveBeforeExtract = freshBeforeExtract.sub && freshBeforeExtract.sub.activePath;
    t.ok(Boolean(prevActiveBeforeExtract && fs.existsSync(prevActiveBeforeExtract)), 'prior active subtitle exists before re-extract');
    const afterReExtract = await svc.extractEmbeddedSubtitleTrack(movie.id, 0, { convertToSimplified: false, opaqueMask: false });
    t.ok(afterReExtract.sub.activePath !== prevActiveBeforeExtract && !fs.existsSync(prevActiveBeforeExtract) && fs.existsSync(`${prevActiveBeforeExtract}.disabled.bak`), 'extractEmbeddedSubtitleTrack supersedes previous active subtitle to .disabled.bak', `${prevActiveBeforeExtract} -> ${afterReExtract.sub.activePath}`);

    // =========================================================================
    // PILLAR 2: Internationalization (i18n) & Language Config
    // =========================================================================
    t.section('Pillar 2 — i18n Key Parity & Language Config Persistence');
    t.ok(i18n.SUPPORTED_LANGS.join(',') === 'zh-CN,zh-TW,en', 'i18n supports zh-CN, zh-TW, en');
    const zhCnKeys = Object.keys(i18n.DICT['zh-CN']).sort();
    const zhTwKeys = Object.keys(i18n.DICT['zh-TW']).sort();
    const enKeys = Object.keys(i18n.DICT.en).sort();
    t.ok(JSON.stringify(zhCnKeys) === JSON.stringify(zhTwKeys), 'zh-TW has 100% key parity with zh-CN');
    t.ok(JSON.stringify(zhCnKeys) === JSON.stringify(enKeys), 'en has 100% key parity with zh-CN');
    t.ok(zhCnKeys.every((k) => i18n.DICT['zh-CN'][k] && i18n.DICT['zh-TW'][k] && i18n.DICT.en[k]), 'no empty i18n values in any locale');
    const extractParams = (str) => Array.from(new Set(String(str || '').match(/\{\w+\}/g) || [])).sort().join(',');
    const paramMismatches = zhCnKeys.filter((k) => {
      const p0 = extractParams(i18n.DICT['zh-CN'][k]);
      return extractParams(i18n.DICT['zh-TW'][k]) !== p0 || extractParams(i18n.DICT.en[k]) !== p0;
    });
    t.ok(paramMismatches.length === 0, 'all i18n keys preserve identical {param} placeholders across locales', paramMismatches.join(', '));
    t.ok(i18n.resolveUiLang('auto', 'en-US') === 'en' && i18n.resolveUiLang('auto', 'zh-HK') === 'zh-TW' && i18n.resolveUiLang('auto', 'zh-CN') === 'zh-CN', 'resolveUiLang resolves auto from system locale');
    t.ok(i18n.t('zh-CN', 'whatsNewLink', { version: '1.2.0' }) === 'CineVault v1.2.0 — 查看更新内容…', 'zh-CN whatsNewLink formats exact version entry');
    t.ok(i18n.t('en', 'whatsNewLink', { version: '1.2.0' }).includes('1.2.0'), 'en whatsNewLink formats version');

    const cfgLang = svc.updateSettings({ uiLang: 'en', metaLang: 'ja', subtitleLang: 'zh-TW', opaqueMaskMode: true, autoAiTranslateFallback: true });
    t.ok(cfgLang.uiLang === 'en' && cfgLang.metaLang === 'ja' && cfgLang.subtitleLang === 'zh-TW' && cfgLang.opaqueMaskMode === true && cfgLang.autoAiTranslateFallback === true, 'updateSettings persists uiLang/metaLang/subtitleLang/opaqueMaskMode/autoAiTranslateFallback');
    const cfgNormHans = svc.updateSettings({ subtitleLang: 'zh-Hans' });
    const cfgNormHant = svc.updateSettings({ subtitleLang: 'zh-Hant' });
    const cfgNormAny = svc.updateSettings({ subtitleLang: 'any' });
    t.ok(cfgNormHans.subtitleLang === 'zh-CN' && cfgNormHant.subtitleLang === 'zh-TW' && cfgNormAny.subtitleLang === 'any', 'updateSettings normalizes subtitleLang variants cleanly');
    svc.updateSettings({ uiLang: 'zh-CN', metaLang: 'zh-CN', subtitleLang: 'zh-CN', opaqueMaskMode: false, autoAiTranslateFallback: false });

    // =========================================================================
    // PILLAR 3: Pluggable Providers, Region Presets, Circuit Breaker, Safe ZIP
    // =========================================================================
    t.section('Pillar 3 — Pluggable Providers, Region Presets, Circuit Breaker & Safe ZIP');
    t.ok(REGION_PRESETS.cn.metadata.join(',') === 'douban,imdb,tvmaze,omdb,tmdb', 'CN preset metadata order matches spec');
    t.ok(REGION_PRESETS.cn.subtitle.join(',') === 'thunder,assrt,subdl,opensubtitles,subsource', 'CN preset subtitle order matches spec');
    t.ok(REGION_PRESETS.global.metadata.join(',') === 'tmdb,omdb,imdb,tvmaze,douban', 'Global preset metadata order matches spec');
    t.ok(REGION_PRESETS.global.subtitle.join(',') === 'opensubtitles,subdl,subsource,thunder,assrt', 'Global preset subtitle order matches spec');

    const subIds = SUBTITLE_PROVIDERS_CATALOG.map((p) => p.id);
    t.ok(!subIds.includes('subhd') && !subIds.includes('zimuku') && !subIds.includes('podnapisi') && !subIds.includes('subscene'), 'forbidden scraping providers are NOT integrated');
    t.ok(METADATA_PROVIDERS_CATALOG.length === 5 && SUBTITLE_PROVIDERS_CATALOG.length === 5, '5 metadata providers and 5 subtitle providers registered');
    t.ok(COMPLIANCE_ATTRIBUTIONS.some((a) => a.id === 'tmdb') && COMPLIANCE_ATTRIBUTIONS.some((a) => a.id === 'omdb' && a.text.includes('CC BY-NC 4.0')) && COMPLIANCE_ATTRIBUTIONS.some((a) => a.id === 'tvmaze' && a.text.includes('CC BY-SA')), 'compliance attributions cover TMDB, OMDb (CC BY-NC 4.0), and TVmaze (CC BY-SA)');

    const appliedGlobal = applyRegionPreset('global', normalizeProviderSettings({}));
    t.ok(appliedGlobal.regionPreset === 'global' && appliedGlobal.metadataOrder[0] === 'tmdb' && appliedGlobal.subtitleOrder[0] === 'opensubtitles', 'applyRegionPreset switches to global cleanly');

    // Circuit breaker test
    const cb = new ProviderCircuitBreaker({ threshold: 3, cooldownMs: 5000 });
    t.ok(cb.isOpen('omdb') === false, 'circuit breaker starts closed');
    cb.recordFailure('omdb', 'timeout 1');
    cb.recordFailure('omdb', 'timeout 2');
    t.ok(cb.isOpen('omdb') === false, 'circuit breaker still closed after 2 failures');
    cb.recordFailure('omdb', 'timeout 3');
    t.ok(cb.isOpen('omdb') === true, 'circuit breaker opens on 3rd consecutive failure');
    cb.recordSuccess('omdb');
    t.ok(cb.isOpen('omdb') === false, 'circuit breaker resets on success');

    // Safe ZIP extraction test (including path traversal rejection)
    let threwTraversal = false;
    try { sanitizeZipEntryName('../../etc/passwd'); } catch (e) { threwTraversal = e.code === 'ZIP_SLIP'; }
    t.ok(threwTraversal, 'sanitizeZipEntryName throws ZIP_SLIP on path traversal');
    let threwAbs = false;
    try { sanitizeZipEntryName('/abs/path.srt'); } catch (e) { threwAbs = e.code === 'ZIP_SLIP'; }
    t.ok(threwAbs, 'sanitizeZipEntryName throws ZIP_SLIP on absolute path');
    t.ok(sanitizeZipEntryName('subs/movie.zh.srt') === 'subs/movie.zh.srt', 'sanitizeZipEntryName accepts safe relative path');
    const evilZipBuf = createSimpleZipBuffer([
      { name: '../evil.srt', data: Buffer.from('bad') },
      { name: 'movie.zh.srt', data: Buffer.from(simpSrt, 'utf8') },
    ]);
    let threwEvilZip = false;
    try { extractZipEntries(evilZipBuf); } catch (e) { threwEvilZip = e.code === 'ZIP_SLIP'; }
    t.ok(threwEvilZip, 'extractZipEntries rejects archives containing zip-slip entries');

    const zipBuf = createSimpleZipBuffer([
      { name: 'movie.zh.srt', data: Buffer.from(simpSrt, 'utf8') },
      { name: 'readme.txt', data: Buffer.from('notes') },
    ]);
    t.ok(isZipBuffer(zipBuf) === true, 'isZipBuffer identifies PK header');
    const entries = extractZipEntries(zipBuf);
    t.ok(entries.length === 2 && entries.every((e) => !e.name.includes('..')), 'extractZipEntries unpacks safe entries');
    const picked = pickBestSubtitleFromZip(zipBuf);
    t.ok(Boolean(picked && picked.name === 'movie.zh.srt' && picked.buffer.toString('utf8').includes('欢迎来到这个电影世界')), 'pickBestSubtitleFromZip extracts best subtitle safely');

    // Mock HTTP server for OMDb, TVmaze, OpenSubtitles, Subdl, SubSource
    const mockSrv = await startServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/omdb') {
        if (u.searchParams.get('i') === 'tt0133093') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ Response: 'True', Title: 'The Matrix', Year: '1999', imdbID: 'tt0133093', imdbRating: '8.7', Genre: 'Action, Sci-Fi', Director: 'Lana Wachowski', Actors: 'Keanu Reeves', Plot: 'A computer hacker learns about reality.', Poster: 'N/A' }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ Response: 'True', Search: [{ Title: 'The Matrix', Year: '1999', imdbID: 'tt0133093', Type: 'movie', Poster: 'N/A' }] }));
      }
      if (u.pathname === '/tvmaze/search/shows') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify([{ score: 0.95, show: { id: 82, name: 'Game of Thrones', premiered: '2011-04-17', rating: { average: 8.9 }, genres: ['Drama', 'Fantasy'], summary: '<p>Seven noble families fight for control.</p>', externals: { imdb: 'tt0944947' } } }]));
      }
      if (u.pathname === '/tvmaze/shows/82') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ id: 82, name: 'Game of Thrones', premiered: '2011-04-17', rating: { average: 8.9 }, genres: ['Drama', 'Fantasy'], summary: '<p>Seven noble families fight for control.</p>', externals: { imdb: 'tt0944947' }, _embedded: { cast: [] } }));
      }
      if (u.pathname === '/os/subtitles') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          data: [{
            id: '101',
            attributes: {
              language: 'zh-cn',
              release: 'The.Matrix.1999.1080p',
              download_count: 5000,
              moviehash_match: true,
              files: [{ file_id: 9001, file_name: 'matrix.zh.srt' }],
            },
          }],
        }));
      }
      if (u.pathname === '/os/download') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ link: `${mockSrv.url}/dl/matrix.srt`, file_name: 'matrix.zh.srt' }));
      }
      if (u.pathname === '/subdl/subtitles') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          status: true,
          subtitles: [{ release_name: 'Matrix.1999.CHS', name: 'matrix.chs.srt', lang: 'chinese bg code', url: '/dl/subdl.zip', author: 'tester' }],
        }));
      }
      if (u.pathname === '/subsource/movies/search') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ data: [{ movieId: 55, title: 'The Matrix', releaseYear: 1999, imdbId: 'tt0133093' }] }));
      }
      if (u.pathname === '/subsource/subtitles') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ data: [{ subtitleId: 777, releaseInfo: 'Matrix.1999.CHS', language: 'chinese_simplified', downloads: 300 }] }));
      }
      if (u.pathname === '/subsource/subtitles/777/download') {
        res.writeHead(200, { 'Content-Type': 'application/zip' });
        return res.end(zipBuf);
      }
      if (u.pathname === '/dl/matrix.srt') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end(simpSrt);
      }
      if (u.pathname === '/dl/subdl.zip') {
        res.writeHead(200, { 'Content-Type': 'application/zip' });
        return res.end(zipBuf);
      }
      res.writeHead(404);
      res.end('not found');
    });

    try {
      const omdb = new OmdbClient({ apiKey: 'test-omdb-key', baseUrl: `${mockSrv.url}/omdb` });
      const omdbRes = await omdb.findMetadata({ cleanTitle: 'The Matrix', year: 1999, queries: ['The Matrix'] });
      t.ok(Boolean(omdbRes && omdbRes.meta && omdbRes.meta.imdbId === 'tt0133093' && omdbRes.meta.rating === 8.7), 'OmdbClient searches and fetches detail cleanly');

      const tvmaze = new TvmazeClient({ baseUrl: `${mockSrv.url}/tvmaze` });
      const tvRes = await tvmaze.findMetadata({ cleanTitle: 'Game of Thrones', year: 2011, queries: ['Game of Thrones'] });
      t.ok(Boolean(tvRes && tvRes.meta && tvRes.meta.title === 'Game of Thrones' && tvRes.meta.imdbId === 'tt0944947'), 'TvmazeClient searches and normalizes show metadata');

      const osHash = computeOpenSubtitlesHash(synthMkv);
      t.ok(typeof osHash === 'string' && osHash.length === 16, 'computeOpenSubtitlesHash computes 16-hex OpenSubtitles hash', osHash);

      const osClient = new OpenSubtitlesClient({ apiKey: 'test-os-key', baseUrl: `${mockSrv.url}/os` });
      const osSearch = await osClient.search({ query: 'The Matrix', targetLang: 'zh-CN' });
      const osList = osSearch.candidates || [];
      t.ok(osList.length === 1 && osList[0].provider === 'opensubtitles' && osList[0].languages.includes('zh-cn') && osList[0].hashMatch === true, 'OpenSubtitlesClient searches, maps language, and boosts moviehash match');
      const osDl = await osClient.download(osList[0]);
      t.ok(osDl.buffer.toString('utf8').includes('欢迎来到这个电影世界'), 'OpenSubtitlesClient downloads subtitle');

      const subdl = new SubdlClient({ apiKey: 'test-subdl-key', apiBase: `${mockSrv.url}/subdl/subtitles`, dlBase: mockSrv.url });
      const subdlSearch = await subdl.search({ query: 'The Matrix', targetLang: 'zh-CN' });
      const subdlList = subdlSearch.candidates || [];
      t.ok(subdlList.length === 1 && subdlList[0].provider === 'subdl', 'SubdlClient searches cleanly');
      const subdlDl = await subdl.download(subdlList[0]);
      t.ok(subdlDl.buffer.toString('utf8').includes('欢迎来到这个电影世界'), 'SubdlClient downloads and safely extracts ZIP subtitle');

      const subsrc = new SubSourceClient({ apiKey: 'test-ss-key', baseUrl: `${mockSrv.url}/subsource` });
      const ssSearch = await subsrc.search({ query: 'The Matrix', year: 1999, targetLang: 'zh-CN' });
      const ssList = ssSearch.candidates || [];
      t.ok(ssList.length === 1 && ssList[0].provider === 'subsource', 'SubSourceClient searches cleanly');
      const ssDl = await subsrc.download(ssList[0]);
      t.ok(ssDl.buffer.toString('utf8').includes('欢迎来到这个电影世界'), 'SubSourceClient downloads and safely extracts ZIP subtitle');
    } finally {
      await closeServer(mockSrv.server);
    }

    // BYOK secret non-echo guarantee
    const secretOmdb = 'secret-omdb-9999';
    const secretOs = 'secret-os-8888';
    const secretSubdl = 'secret-subdl-7777';
    const secretSs = 'secret-ss-6666';
    const pubAfterKeys = svc.updateSettings({
      omdbKey: secretOmdb,
      openSubtitlesKey: secretOs,
      subdlKey: secretSubdl,
      subsourceKey: secretSs,
    });
    const pubJson = JSON.stringify(pubAfterKeys);
    t.ok(pubAfterKeys.omdbKeySet && pubAfterKeys.openSubtitlesKeySet && pubAfterKeys.subdlKeySet && pubAfterKeys.subsourceKeySet, 'public config exposes boolean keySet flags for all new providers');
    t.ok(!pubJson.includes(secretOmdb) && !pubJson.includes(secretOs) && !pubJson.includes(secretSubdl) && !pubJson.includes(secretSs), 'public config NEVER returns plaintext BYOK API keys');

    // =========================================================================
    // PILLAR 4: AI Subtitle Translation (Timeline Zero-Drift & Split-Retry)
    // =========================================================================
    t.section('Pillar 4 — Timeline-Safe AI Subtitle Translation (Batching, Context & Split-Retry)');
    let batchRequests = 0;
    let sawContextInLaterBatch = false;
    let forcedBadCountOnce = false;

    const aiSrv = await startServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        batchRequests += 1;
        const parsed = JSON.parse(body || '{}');
        const userMsg = (parsed.messages || []).find((m) => m.role === 'user')?.content || '';
        if (userMsg.includes('上文参考') || userMsg.includes('上文已译') || userMsg.includes('Previous translated')) {
          sawContextInLaterBatch = true;
        }
        // Extract numbered lines "[1] ..." or "1: ..." from prompt
        const lines = [];
        for (const rawLine of userMsg.split('\n')) {
          const m = /^\s*(?:\[(\d+)\]|(\d+)[\.:：])\s*(.+)$/.exec(rawLine);
          if (m) lines.push({ id: Number(m[1] || m[2]), text: m[3].trim() });
        }
        // On first large batch (>15 lines), intentionally return wrong count once to verify split-retry recovery!
        if (!forcedBadCountOnce && lines.length >= 15) {
          forcedBadCountOnce = true;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ translations: lines.slice(0, 3).map((x) => ({ id: x.id, text: `中译_${x.id}` })) }) } }],
          }));
        }
        const translations = lines.map((x) => ({ id: x.id, text: `中译_${x.id}_${x.text.slice(0, 8)}` }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ translations }) } }],
        }));
      });
    });

    try {
      const aiDataDir = path.join(tmpRoot, 'data-ai');
      const aiSvc = new AiService({
        dataDir: aiDataDir,
        getConfig: () => ({
          enabled: true,
          mode: 'cloud',
          cloud: { provider: 'custom', baseUrl: `${aiSrv.url}/v1`, model: 'mock-translator', apiKey: 'mock-key' },
        }),
        saveConfig: () => {},
      });
      const sampleCues = Array.from({ length: 32 }, (_, idx) => ({
        startMs: idx * 2500 + 123,
        endMs: idx * 2500 + 2100 + 45,
        text: `English line number ${idx + 1}`,
      }));

      // Target-only translation with split-retry recovery
      const trRes = await aiSvc.translateSubtitleCues({
        cues: sampleCues,
        targetLang: 'zh-CN',
        sourceLang: 'en',
        mode: 'target-only',
        title: 'Test Foreign Film',
        intro: 'A drama about memory.',
      });
      t.ok(forcedBadCountOnce === true, 'test triggered intentional bad-count response to exercise split-retry');
      t.ok(trRes.cues.length === sampleCues.length, 'AI translation preserves 100% cue count even after split-retry', `${trRes.cues.length}/${sampleCues.length}`);
      t.ok(trRes.cues.every((c, i) => c.startMs === sampleCues[i].startMs && c.endMs === sampleCues[i].endMs), 'AI translation preserves 100% millisecond-exact timestamps (zero drift)');
      t.ok(trRes.cues.every((c) => c.text.includes('中译_')), 'all 32 cues translated in target-only mode');
      t.ok(sawContextInLaterBatch === true, 'later batches receive prior translated lines as context');
      t.ok(batchRequests >= 3, 'multiple batches & split-retry executed', `requests=${batchRequests}`);

      // Bilingual mode
      const biRes = await aiSvc.translateSubtitleCues({
        cues: sampleCues.slice(0, 5),
        targetLang: 'zh-CN',
        sourceLang: 'en',
        mode: 'bilingual',
        title: 'Test Foreign Film',
      });
      t.ok(biRes.cues.length === 5 && biRes.cues.every((c, i) => c.text.includes('中译_') && c.text.includes(sampleCues[i].text) && c.startMs === sampleCues[i].startMs && c.endMs === sampleCues[i].endMs), 'bilingual mode includes both translated & original lines with zero timestamp drift');

      // End-to-end LibraryService.aiTranslateSubtitle
      svc.ai.updateCloud({ provider: 'custom', baseUrl: `${aiSrv.url}/v1`, model: 'mock-translator', apiKey: 'mock-key' });
      svc.ai.setMode('cloud');
      // Extract English track #0 as active external subtitle first, then AI-translate it
      await svc.extractEmbeddedSubtitleTrack(movie.id, 0, { convertToSimplified: false });
      const beforeAiSubPath = svc.getMovie(movie.id).sub.activePath;
      const beforeAiCues = parseSubtitle(fs.readFileSync(beforeAiSubPath, 'utf8'), '.srt').cues;
      const afterAiTrans = await svc.aiTranslateSubtitle(movie.id, { mode: 'target-only' });
      const afterAiCues = parseSubtitle(fs.readFileSync(afterAiTrans.sub.activePath, 'utf8'), '.srt').cues;
      t.ok(afterAiCues.length === beforeAiCues.length && afterAiCues.every((c, i) => c.startMs === beforeAiCues[i].startMs && c.endMs === beforeAiCues[i].endMs && c.text.includes('中译_')), 'LibraryService.aiTranslateSubtitle translates active subtitle with 100% cue & timestamp fidelity');
    } finally {
      await closeServer(aiSrv.server);
    }

    // =========================================================================
    // PILLAR 5: SnapStage-style What's New Modal & Version Persistence
    // =========================================================================
    t.section("Pillar 5 — What's New Startup Decision, Persistence & Tri-Lingual Notes");

    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    t.ok(pkg.version === '1.4.0', 'package.json version bumped to 1.4.0');

    // shouldShowWhatsNew decision matrix
    t.ok(shouldShowWhatsNew('1.4.0', { lastSeenWhatsNewVersion: '', alwaysShowWhatsNew: false }) === true, 'fresh install (empty lastSeen) -> shouldShowWhatsNew=true');
    t.ok(shouldShowWhatsNew('1.4.0', { lastSeenWhatsNewVersion: '1.3.0', alwaysShowWhatsNew: false }) === true, 'upgrade 1.3.0 -> 1.4.0 -> shouldShowWhatsNew=true');
    t.ok(shouldShowWhatsNew('1.4.0', { lastSeenWhatsNewVersion: '1.4.0', alwaysShowWhatsNew: false }) === false, 'already seen 1.4.0 & alwaysShow=false -> shouldShowWhatsNew=false');
    t.ok(shouldShowWhatsNew('1.4.0', { lastSeenWhatsNewVersion: '1.4.0', alwaysShowWhatsNew: true }) === true, 'alwaysShow=true overrides seen version -> shouldShowWhatsNew=true');
    t.ok(shouldShowWhatsNew('1.4.0', { lastSeenWhatsNewVersion: '1.5.0', alwaysShowWhatsNew: false }) === false, 'newer lastSeen 1.5.0 -> shouldShowWhatsNew=false');

    // Tri-lingual release notes completeness
    for (const loc of ['zh-CN', 'zh-TW', 'en']) {
      const notes = getReleaseNotes(loc);
      t.ok(Array.isArray(notes) && notes.length >= 5, `release notes (${loc}) include v1.4.0 + history (${notes.length} versions)`);
      t.ok(notes[0].version === '1.4.0' && notes[0].latest === true, `release notes (${loc}) first entry is v1.4.0`);
      t.ok(notes[0].headline && notes[0].subtitle && Array.isArray(notes[0].highlights) && notes[0].highlights.length >= 4, `release notes (${loc}) v1.4.0 has headline, subtitle, and >=4 highlight cards`);
      t.ok(notes[0].highlights.every((h) => h.icon && h.title && h.summary), `release notes (${loc}) all highlight cards have icon/title/summary`);
    }
    const allVersions = RELEASE_NOTES.map((r) => r.version);
    t.ok(allVersions.includes('1.3.0') && allVersions.includes('1.2.0') && allVersions.includes('1.1.0') && allVersions.includes('1.0.0'), 'collapsible history includes v1.3.0, v1.2.0, v1.1.0 and v1.0.0');
    t.ok(RELEASE_NOTES.filter((r) => r.latest).length === 1 && RELEASE_NOTES[0].version === '1.4.0', 'only v1.4.0 is marked latest: true');

    // Persistence of lastSeenWhatsNewVersion & alwaysShowWhatsNew across service restart
    const wnDataDir = path.join(tmpRoot, 'data-wn');
    const wnSvc1 = new LibraryService({ dataDir: wnDataDir, ffmpegPath }).init();
    const st1 = wnSvc1.getWhatsNewState('zh-CN');
    t.ok(st1.version === '1.4.0' && st1.shouldShow === true && st1.lastSeenWhatsNewVersion === '' && st1.alwaysShowWhatsNew === false, 'fresh LibraryService: getWhatsNewState returns shouldShow=true');

    // Restart without acknowledging -> still shouldShow=true
    const wnSvc2 = new LibraryService({ dataDir: wnDataDir, ffmpegPath }).init();
    const st2 = wnSvc2.getWhatsNewState('zh-CN');
    t.ok(st2.shouldShow === true, 'restarting without acknowledging still shows What\'s New on next boot');

    // Acknowledge -> persists lastSeenWhatsNewVersion='1.4.0' -> next boot shouldShow=false
    wnSvc2.updateSettings({ lastSeenWhatsNewVersion: '1.4.0' });
    const wnSvc3 = new LibraryService({ dataDir: wnDataDir, ffmpegPath }).init();
    const st3 = wnSvc3.getWhatsNewState('en');
    t.ok(st3.shouldShow === false && st3.lastSeenWhatsNewVersion === '1.4.0' && st3.notes[0].headline.includes('CineVault v1.4.0'), 'acknowledging persists lastSeenWhatsNewVersion=1.4.0 across restarts');

    // Enable alwaysShowWhatsNew -> next boot shouldShow=true
    wnSvc3.updateSettings({ alwaysShowWhatsNew: true });
    const wnSvc4 = new LibraryService({ dataDir: wnDataDir, ffmpegPath }).init();
    const st4 = wnSvc4.getWhatsNewState('zh-TW');
    t.ok(st4.shouldShow === true && st4.alwaysShowWhatsNew === true, 'alwaysShowWhatsNew=true persists and re-enables startup modal');

    // Verify renderer HTML/JS/CSS wiring invariants
    const indexHtml = fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8');
    const appJs = fs.readFileSync(path.join(ROOT, 'renderer', 'app.js'), 'utf8');
    const stylesCss = fs.readFileSync(path.join(ROOT, 'renderer', 'styles.css'), 'utf8');
    t.ok(indexHtml.includes('id="version-label"') && indexHtml.includes('data-open-whats-new="1"'), 'renderer/index.html exposes clickable sidebar version button for What\'s New');
    t.ok(indexHtml.includes('id="filter-sublang"'), 'renderer/index.html exposes subtitle language filter dropdown');
    t.ok(appJs.includes('enforceSingleTrack') && appJs.includes('preview-opaque-mask'), 'renderer/app.js enforces single target track & opaque mask class in built-in preview');
    t.ok(appJs.includes('preview-mask-band') && appJs.includes('cuechange') && appJs.includes('syncMaskBand') && stylesCss.includes('.preview-mask-band'), 'renderer/app.js and styles.css wire full-width opaque black-box preview mask band');
    t.ok(appJs.includes("circuit[`${kind === 'metadata' ? 'meta' : 'sub'}:${id}`]"), 'providersCardHtml looks up namespaced meta:/sub: circuit breaker keys');
    t.ok(
      isCircuitOutageError(Object.assign(new Error('rate limited'), { status: 429 }))
      && isCircuitOutageError(Object.assign(new Error('auth failed'), { status: 401 }))
      && isCircuitOutageError(new Error('DOUBAN_BLOCKED'))
      && isCircuitOutageError(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }))
      && !isCircuitOutageError(Object.assign(new Error('not found'), { status: 404 }))
      && !isCircuitOutageError(new Error('empty search result')),
      'isCircuitOutageError classifies outages vs normal misses accurately'
    );

    // =========================================================================
    // PILLAR 6: V1.3 User Feedback Fixes (UI, Player, Embedded Match, Preview, TV Series)
    // =========================================================================
    t.section('Pillar 6 — UI Deduplication, External Player Fallback, Embedded Chinese Sampling, Preview VTT & TV Series');

    // 6.1 UI deduplication, minimalist icon toolbar, collapsible sidebar & bottom-right FAB invariants
    t.ok(!indexHtml.includes('id="btn-top-scan"') && !indexHtml.includes('id="btn-top-scrape"') && !indexHtml.includes('id="btn-align-all"') && !indexHtml.includes('id="btn-clear-library"') && !indexHtml.includes('id="stat-row"') && !indexHtml.includes('id="side-stats"'), 'renderer/index.html removed all duplicated sidebar/topbar buttons, redundant stat-row and side-stats');
    t.ok(indexHtml.includes('id="btn-sidebar-collapse"') && indexHtml.includes('id="library-topbar"') && indexHtml.includes('id="btn-scrape"') && indexHtml.includes('id="btn-top-align"') && indexHtml.includes('id="btn-pipeline"') && indexHtml.includes('id="btn-toggle-filters"') && indexHtml.includes('id="btn-top-clear"') && indexHtml.includes('id="filter-drawer"') && indexHtml.includes('id="pipeline-mode-select"') && indexHtml.includes('id="fab-wrap"') && indexHtml.includes('id="btn-fab"') && indexHtml.includes('id="fab-menu"') && indexHtml.includes('id="fab-task-badge"'), 'renderer/index.html includes collapsible sidebar, library-only icon toolbar, filter drawer and bottom-right + FAB');
    t.ok(appJs.includes('detail-advanced') && appJs.includes('preview-sub-mode') && appJs.includes('preview-style') && appJs.includes('subtitle:embeddedVtt') && appJs.includes('seriesModalHtml'), 'renderer/app.js wires progressive detail disclosure, preview subtitle toggle/anti-overlap, and TV series modal');

    // 6.2 External player custom path & fallback when spawn fails
    const { EventEmitter } = require('node:events');
    let fallbackCalledWith = null;
    const brokenSpawn = () => {
      const ee = new EventEmitter();
      ee.unref = () => {};
      setTimeout(() => ee.emit('exit', 1), 15);
      return ee;
    };
    const fallbackRes = await launchPlayer({
      videoPath: dummyVideo,
      subtitlePath: dummySub,
      platform: 'darwin',
      existsSync: (p) => p === dummyVideo || p === dummySub || p === '/opt/homebrew/bin/mpv',
      spawnImpl: brokenSpawn,
      openPathFallback: async (target) => { fallbackCalledWith = target; return ''; },
    });
    t.ok(fallbackCalledWith === dummyVideo && fallbackRes.player === 'default', 'launchPlayer falls back to shell.openPath when spawned player exits immediately with non-zero code');

    const customCalls = [];
    const customRes = await launchPlayer({
      videoPath: dummyVideo,
      subtitlePath: dummySub,
      customPlayerPath: '/Applications/MyCustomPlayer.app',
      platform: 'darwin',
      existsSync: (p) => p === dummyVideo || p === dummySub || p === '/Applications/MyCustomPlayer.app',
      spawnImpl: (cmd, args) => { customCalls.push({ cmd, args }); return { unref() {} }; },
    });
    t.ok(customRes.player === 'custom' && customCalls.length === 1 && customCalls[0].cmd.endsWith('open') && customCalls[0].args.includes('/Applications/MyCustomPlayer.app'), 'launchPlayer supports custom macOS .app path');

    // externalPlayerPath setting persistence & detectedPlayers exposure
    const cfgWithPlayer = svc.updateSettings({ externalPlayerPath: '/Applications/VLC.app' });
    t.ok(cfgWithPlayer.externalPlayerPath === '/Applications/VLC.app' && Array.isArray(cfgWithPlayer.detectedPlayers), 'updateSettings persists externalPlayerPath and exposes detectedPlayers');

    // 6.3 Built-in preview embedded VTT extraction
    const embVtt = await svc.getEmbeddedVtt(movie.id, 0);
    t.ok(embVtt && typeof embVtt.vtt === 'string' && embVtt.vtt.startsWith('WEBVTT') && embVtt.vtt.includes('-->'), 'getEmbeddedVtt extracts playable WEBVTT from embedded track', JSON.stringify(embVtt));

    // 6.4 Embedded Chinese MKV with missing/und language tag -> text sampling identifies zh-CN -> recognized as matched!
    const undDir = path.join(tmpRoot, 'UndZhMovies');
    fs.mkdirSync(undDir, { recursive: true });
    const zhSimpSrt = path.join(tmpRoot, 'src-zh-simp.srt');
    fs.writeFileSync(zhSimpSrt, '1\n00:00:00,500 --> 00:00:02,000\n欢迎来到这个精彩的电影世界，今天我们一起看电影。\n\n2\n00:00:02,200 --> 00:00:03,800\n这是一段没有语言标签的内置简体中文字幕测试。\n');
    const undMkv = path.join(undDir, 'Unnamed.Chinese.Track.2024.1080p.mkv');
    const mkUnd = spawnSync(ffmpegPath, [
      '-y', '-f', 'lavfi', '-i', 'color=c=black:s=160x90:d=4',
      '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono:d=4',
      '-i', zhSimpSrt,
      '-map', '0:v:0', '-map', '1:a:0', '-map', '2:s:0',
      '-c:v', 'libx264', '-t', '4', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '32k', '-c:s', 'srt',
      '-metadata:s:s:0', 'language=und',
      '-disposition:s:0', 'default',
      undMkv,
    ], { encoding: 'utf8', timeout: 30000 });
    t.ok(mkUnd.status === 0, 'created synthetic MKV with language=und Simplified Chinese embedded subtitle');

    const probedUnd = await probeMedia(ffmpegPath, undMkv);
    t.ok(probedUnd.subtitleStreams.length === 1 && probedUnd.subtitleStreams[0].langCode === 'zh-CN' && probedUnd.subtitleStreams[0].langSampled === true, 'probeMedia text-samples language=und track and identifies zh-CN', JSON.stringify(probedUnd.subtitleStreams));

    const undDataDir = path.join(tmpRoot, 'data-und');
    const undSvc = new LibraryService({ dataDir: undDataDir, ffmpegPath, minSizeBytes: 100 }).init();
    undSvc.addFolder(undDir, { scanMode: 'full' });
    await undSvc.scanStart({ force: true });
    await waitScanDone(undSvc);
    const undMovie = undSvc.listMovies()[0];
    const undCov = undSvc.getSubtitleCoverage(undMovie.id);
    t.ok(undCov.hasEmbeddedTargetLang === true && undCov.hasWrongLangEmbedded === false, 'getSubtitleCoverage recognizes text-sampled embedded zh-CN track as matching target', JSON.stringify(undCov));
    t.ok(undMovie.sub && undMovie.sub.status === 'matched' && undMovie.sub.source === 'embedded', 'movie with matching embedded Chinese subtitle is marked matched (embedded), not none/mismatch', JSON.stringify(undMovie.sub));

    // 6.5 TV Series TMDB scraping + sibling episode metadata/poster sharing
    const { TmdbClient } = require('../src/core/tmdb');
    let tmdbTvCalls = 0;
    const tvSrv = await startServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/3/search/tv') {
        tmdbTvCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          results: [{ id: 1396, name: '绝命毒师', original_name: 'Breaking Bad', first_air_date: '2008-01-20', vote_average: 8.9, vote_count: 14000, popularity: 120 }],
        }));
      }
      if (u.pathname === '/3/tv/1396') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          id: 1396, name: '绝命毒师', original_name: 'Breaking Bad', first_air_date: '2008-01-20', vote_average: 8.9, vote_count: 14000,
          genres: [{ name: '剧情' }, { name: '犯罪' }],
          overview: '一位高中化学老师踏上不归路。',
          created_by: [{ name: 'Vince Gilligan' }],
          credits: { cast: [{ name: 'Bryan Cranston' }, { name: 'Aaron Paul' }] },
          poster_path: null,
          number_of_seasons: 5,
          number_of_episodes: 62,
        }));
      }
      res.writeHead(404); res.end('{}');
    });
    try {
      const tmdbTv = new TmdbClient({ apiKey: 'test-key', baseUrl: `${tvSrv.url}/3`, imageBase: `${tvSrv.url}/img` });
      const tvRes = await tmdbTv.findMetadata({ isSeries: true, seriesTitle: 'Breaking Bad', cleanTitle: 'Breaking Bad', queries: ['Breaking Bad'], year: '2008' });
      t.ok(tvRes && tvRes.meta && tvRes.meta.mediaType === 'tv' && tvRes.meta.title === '绝命毒师' && tvRes.meta.year === '2008', 'TmdbClient.findMetadata uses /search/tv + /tv/{id} for series', JSON.stringify(tvRes));

      // Sibling episode metadata sharing in LibraryService
      const tvDir = path.join(tmpRoot, 'TVShows');
      fs.mkdirSync(tvDir, { recursive: true });
      fs.copyFileSync(undMkv, path.join(tvDir, 'Breaking.Bad.S01E01.1080p.mkv'));
      fs.copyFileSync(undMkv, path.join(tvDir, 'Breaking.Bad.S01E02.1080p.mkv'));
      const tvDataDir = path.join(tmpRoot, 'data-tv');
      const tvSvc = new LibraryService({ dataDir: tvDataDir, ffmpegPath, minSizeBytes: 100, tmdb: tmdbTv }).init();
      tvSvc.updateSettings({
        tmdbKey: 'test-key',
        providers: {
          regionPreset: 'custom',
          metadataOrder: ['tmdb'],
          metadataEnabled: { tmdb: true, douban: false, imdb: false, omdb: false, tvmaze: false },
        },
      });
      tvSvc.addFolder(tvDir, { scanMode: 'full' });
      await tvSvc.scanStart({ force: true });
      await waitScanDone(tvSvc);
      const eps = tvSvc.listMovies();
      t.ok(eps.length === 2 && eps.every((e) => e.parsed && e.parsed.isSeries && e.parsed.seriesKey === eps[0].parsed.seriesKey), 'LibraryService scans 2 Breaking Bad episodes with shared seriesKey');
      const callsBefore = tmdbTvCalls;
      tvSvc.scrapeStart({ force: true });
      await tvSvc.waitScrapeDone();
      const epsAfter = tvSvc.listMovies();
      t.ok(epsAfter.every((e) => e.meta && e.meta.title === '绝命毒师'), 'both Breaking Bad episodes receive TV metadata');
      t.ok(tmdbTvCalls === callsBefore + 1, 'sibling episode reuses cached series metadata without extra TMDB API call', `calls=${tmdbTvCalls - callsBefore}`);
    } finally {
      await closeServer(tvSrv.server);
    }

    // =========================================================================
    // PILLAR 7: V1.3 Review Fixes Regression Suite (Items 1-6 + UI Cleanups)
    // =========================================================================
    t.section('Pillar 7 — Review Fixes: Upgrade/Mixed Subtitles, TV Rematch, Win Picker, Batch Summary & i18n Alignment');

    async function waitJobDone(service, jobKey, timeoutMs = 15000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const st = service.getJobsStatus()[jobKey];
        if (st && (st.status === 'done' || st.status === 'error')) return st;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(`${jobKey} timeout`);
    }

    // 7.1a Mixed foreign external (.en.srt) + matching embedded Chinese MKV -> embedded wins on scan
    const mixedDir = path.join(tmpRoot, 'MixedExtEmb');
    fs.mkdirSync(mixedDir, { recursive: true });
    const mixedMkv = path.join(mixedDir, 'Mixed.Film.2024.1080p.mkv');
    fs.copyFileSync(undMkv, mixedMkv);
    const mixedEnSrt = path.join(mixedDir, 'Mixed.Film.2024.1080p.en.srt');
    fs.writeFileSync(mixedEnSrt, '1\n00:00:00,500 --> 00:00:02,000\nHello world, this is an English external subtitle.\n\n2\n00:00:02,200 --> 00:00:03,800\nIt should not mask the embedded Chinese track.\n');
    const mixedSvc = new LibraryService({ dataDir: path.join(tmpRoot, 'data-mixed'), ffmpegPath, minSizeBytes: 100 }).init();
    mixedSvc.addFolder(mixedDir, { scanMode: 'full' });
    await mixedSvc.scanStart({ force: true });
    await waitScanDone(mixedSvc);
    const mixedMovie = mixedSvc.listMovies()[0];
    t.ok(
      mixedMovie.sub && mixedMovie.sub.status === 'matched' && mixedMovie.sub.source === 'embedded' && mixedMovie.sub.activePath === null,
      'mixed foreign external (.en.srt) + embedded zh-CN MKV selects embedded matched track on scan',
      JSON.stringify(mixedMovie.sub)
    );
    t.ok(
      Array.isArray(mixedMovie.sub.externalSubtitles) && mixedMovie.sub.externalSubtitles.length === 1 && mixedMovie.sub.externalSubtitles[0].matchesTarget === false,
      'foreign external subtitle is preserved in externalSubtitles metadata without blocking embedded track',
      JSON.stringify(mixedMovie.sub.externalSubtitles)
    );

    // 7.1b Existing library upgrade (subProbeVersion < SUB_PROBE_VERSION) with auto-downloaded mismatch external subtitle
    const upgDir = path.join(tmpRoot, 'UpgradeExtEmb');
    fs.mkdirSync(upgDir, { recursive: true });
    const upgMkv = path.join(upgDir, 'Legacy.Upgrade.2024.1080p.mkv');
    fs.copyFileSync(undMkv, upgMkv);
    const upgBadSrt = path.join(upgDir, 'Legacy.Upgrade.2024.1080p.zh.srt');
    fs.writeFileSync(upgBadSrt, '1\n00:00:00,500 --> 00:00:02,000\nWrong movie mismatched English subtitle downloaded earlier.\n');
    const upgDataDir = path.join(tmpRoot, 'data-upgrade');
    const upgSvc1 = new LibraryService({ dataDir: upgDataDir, ffmpegPath, minSizeBytes: 100 }).init();
    upgSvc1.addFolder(upgDir, { scanMode: 'full' });
    await upgSvc1.scanStart({ force: true });
    await waitScanDone(upgSvc1);
    // Simulate legacy v1.2/v1.3 library entry before text-sampling probe version
    const upgDbPath = path.join(upgDataDir, 'library.json');
    const upgDb = JSON.parse(fs.readFileSync(upgDbPath, 'utf8'));
    const upgRawMovie = Object.values(upgDb.movies)[0];
    upgRawMovie.subProbeVersion = SUB_PROBE_VERSION - 1;
    upgRawMovie.subtitleStreams = [];
    upgRawMovie.sub = {
      status: 'mismatch',
      source: 'subhd',
      activePath: upgBadSrt,
      activeName: path.basename(upgBadSrt),
      langCode: 'en',
      langMatchesTarget: false,
      logs: ['[legacy] auto-downloaded mismatched subtitle'],
    };
    fs.writeFileSync(upgDbPath, JSON.stringify(upgDb, null, 2));
    // Reload service and run non-forced scan (must detect subProbeVersion < SUB_PROBE_VERSION)
    const upgSvc2 = new LibraryService({ dataDir: upgDataDir, ffmpegPath, minSizeBytes: 100 }).init();
    await upgSvc2.scanStart();
    await waitScanDone(upgSvc2);
    const upgMovie = upgSvc2.listMovies()[0];
    t.ok(
      upgMovie.subProbeVersion >= SUB_PROBE_VERSION && upgMovie.sub.status === 'matched' && upgMovie.sub.source === 'embedded' && upgMovie.sub.activePath === null,
      'legacy library rescan (subProbeVersion < current) re-probes and switches mismatch auto-downloaded external to embedded zh-CN',
      JSON.stringify({ ver: upgMovie.subProbeVersion, sub: upgMovie.sub })
    );
    t.ok(
      !fs.existsSync(upgBadSrt) && fs.existsSync(`${upgBadSrt}.disabled.bak`),
      'superseded auto-downloaded mismatch external subtitle is safely renamed to .disabled.bak on scan upgrade'
    );

    // 7.1c alignMovie on mismatch auto-downloaded external + matching embedded track switches to embedded & disables old file
    const alignBadSrt = path.join(upgDir, 'Legacy.Upgrade.2024.1080p.auto.srt');
    fs.writeFileSync(alignBadSrt, '1\n00:00:00,500 --> 00:00:02,000\nMismatched opensubtitles external file.\n');
    upgMovie.sub = {
      status: 'mismatch',
      source: 'opensubtitles',
      activePath: alignBadSrt,
      activeName: path.basename(alignBadSrt),
      langCode: 'en',
      langMatchesTarget: false,
      logs: [],
    };
    t.ok(upgSvc2._hasTargetActiveSubtitle(upgMovie) === false, '_hasTargetActiveSubtitle returns false when status === mismatch');
    const alignedUpg = await upgSvc2.alignMovie(upgMovie.id);
    t.ok(
      alignedUpg.sub.status === 'matched' && alignedUpg.sub.source === 'embedded' && alignedUpg.sub.activePath === null,
      'alignMovie switches mismatch external subtitle to matching embedded Chinese track',
      JSON.stringify(alignedUpg.sub)
    );
    t.ok(
      !fs.existsSync(alignBadSrt) && fs.existsSync(`${alignBadSrt}.disabled.bak`),
      'alignMovie safely renames superseded auto-downloaded external subtitle to .disabled.bak'
    );

    // 7.1d User's own local external subtitle is NEVER renamed/deleted when switching to embedded
    const userLocalSrt = path.join(upgDir, 'Legacy.Upgrade.2024.1080p.user.srt');
    fs.writeFileSync(userLocalSrt, '1\n00:00:00,500 --> 00:00:02,000\nUser local English subtitle.\n');
    alignedUpg.sub = {
      status: 'mismatch',
      source: 'local',
      activePath: userLocalSrt,
      activeName: path.basename(userLocalSrt),
      langCode: 'en',
      langMatchesTarget: false,
      logs: [],
    };
    const alignedLocal = await upgSvc2.alignMovie(alignedUpg.id);
    t.ok(
      alignedLocal.sub.status === 'matched' && alignedLocal.sub.source === 'embedded' && fs.existsSync(userLocalSrt),
      'switching to embedded never deletes or renames user local external subtitle'
    );

    // 7.2 Manual TV series rematch (rematchSearch queries TMDB tv+movie; rematchApply fetches /tv/{id} & syncs siblings)
    let rematchTvDetailCalls = 0;
    let rematchMovieDetailCalls = 0;
    const tinyJpg = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
      Buffer.alloc(1400, 0x20),
      Buffer.from([0xff, 0xd9]),
    ]);
    const rmSrv = await startServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/3/search/tv') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          results: [{ id: 60059, name: '风骚律师', original_name: 'Better Call Saul', first_air_date: '2015-02-08', vote_average: 8.7, vote_count: 5200, popularity: 95 }],
        }));
      }
      if (u.pathname === '/3/search/movie') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        // Same numeric id 60059 as TV show to verify mediaType-scoped dedupe!
        return res.end(JSON.stringify({
          results: [{ id: 60059, title: 'Better Call Saul Documentary', original_title: 'Better Call Saul Documentary', release_date: '2016-01-01', vote_average: 6.5, vote_count: 100, popularity: 10 }],
        }));
      }
      if (u.pathname === '/3/tv/60059') {
        rematchTvDetailCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          id: 60059, name: '风骚律师', original_name: 'Better Call Saul', first_air_date: '2015-02-08', vote_average: 8.7, vote_count: 5200,
          genres: [{ name: '剧情' }, { name: '犯罪' }],
          overview: '吉米·麦吉尔蜕变为索尔·古德曼的故事。',
          created_by: [{ name: 'Vince Gilligan' }],
          credits: { cast: [{ name: 'Bob Odenkirk' }] },
          poster_path: '/bcs.jpg',
          number_of_seasons: 6,
          number_of_episodes: 63,
        }));
      }
      if (u.pathname === '/3/movie/60059') {
        rematchMovieDetailCalls += 1;
        res.writeHead(404); return res.end('{}');
      }
      if (u.pathname === '/img/bcs.jpg') {
        res.writeHead(200, { 'Content-Type': 'image/jpeg' });
        return res.end(tinyJpg);
      }
      res.writeHead(404); res.end('{}');
    });
    try {
      const rmTmdb = new TmdbClient({ apiKey: 'test-key', baseUrl: `${rmSrv.url}/3`, imageBase: `${rmSrv.url}/img` });
      const rmTvDir = path.join(tmpRoot, 'RematchTV');
      fs.mkdirSync(rmTvDir, { recursive: true });
      fs.copyFileSync(undMkv, path.join(rmTvDir, 'Mystery.Show.S01E01.1080p.mkv'));
      fs.copyFileSync(undMkv, path.join(rmTvDir, 'Mystery.Show.S01E02.1080p.mkv'));
      const rmDataDir = path.join(tmpRoot, 'data-rematch-tv');
      const rmSvc = new LibraryService({ dataDir: rmDataDir, ffmpegPath, minSizeBytes: 100, tmdb: rmTmdb }).init();
      rmSvc.updateSettings({
        tmdbKey: 'test-key',
        providers: {
          regionPreset: 'custom',
          metadataOrder: ['tmdb'],
          metadataEnabled: { tmdb: true, douban: false, imdb: false, omdb: false, tvmaze: false },
        },
      });
      rmSvc.addFolder(rmTvDir, { scanMode: 'full' });
      await rmSvc.scanStart({ force: true });
      await waitScanDone(rmSvc);
      const rmEps = rmSvc.listMovies();
      const candidates = await rmSvc.rematchSearch(rmEps[0].id, 'Better Call Saul');
      const tvCand = candidates.find((c) => c.source === 'tmdb' && c.mediaType === 'tv' && String(c.id) === '60059');
      const mvCand = candidates.find((c) => c.source === 'tmdb' && c.mediaType === 'movie' && String(c.id) === '60059');
      t.ok(Boolean(tvCand) && Boolean(mvCand), 'rematchSearch on TV series returns both TMDB tv and movie candidates without numeric ID collision', JSON.stringify(candidates));
      t.ok(candidates.indexOf(tvCand) < candidates.indexOf(mvCand), 'rematchSearch prioritizes TMDB tv candidate before movie candidate for series');

      const applied = await rmSvc.rematchApply(rmEps[0].id, tvCand);
      t.ok(rematchTvDetailCalls === 1 && rematchMovieDetailCalls === 0, 'rematchApply calls TMDB /tv/{id} rather than /movie/{id}');
      const afterEps = rmSvc.listMovies();
      t.ok(
        applied.meta && applied.meta.title === '风骚律师' && afterEps.every((e) => e.meta && e.meta.title === '风骚律师' && e.status === 'ready' && !e.error),
        'rematchApply syncs TV series metadata and ready status to all sibling episodes',
        JSON.stringify(afterEps.map((e) => ({ id: e.id, title: e.meta && e.meta.title, status: e.status })))
      );
      t.ok(
        afterEps.every((e) => e.meta && e.meta.posterFile && fs.existsSync(path.join(rmDataDir, e.meta.posterFile))),
        'rematchApply copies downloaded series poster to every sibling episode cover file',
        JSON.stringify(afterEps.map((e) => ({ id: e.id, posterFile: e.meta && e.meta.posterFile, posterError: e.meta && e.meta.posterError })))
      );
    } finally {
      await closeServer(rmSrv.server);
    }

    // 7.3 Windows .bat/.cmd rejection in updateSettings + electron/main.js dialog:pickPlayer checks
    let batErr = null;
    try { svc.updateSettings({ externalPlayerPath: 'C:\\Tools\\mpv.bat' }); } catch (e) { batErr = e; }
    let cmdErr = null;
    try { svc.updateSettings({ externalPlayerPath: 'C:\\Tools\\launch.CMD' }); } catch (e) { cmdErr = e; }
    t.ok(Boolean(batErr) && /bat|cmd/i.test(batErr.message) && /\.exe/i.test(batErr.message), 'updateSettings rejects .bat externalPlayerPath with clear .exe guidance', batErr && batErr.message);
    t.ok(Boolean(cmdErr) && /bat|cmd/i.test(cmdErr.message), 'updateSettings rejects .CMD externalPlayerPath (case-insensitive)', cmdErr && cmdErr.message);
    const exeCfg = svc.updateSettings({ externalPlayerPath: 'C:\\Program Files\\mpv\\mpv.exe' });
    t.ok(exeCfg.externalPlayerPath === 'C:\\Program Files\\mpv\\mpv.exe', 'updateSettings accepts .exe externalPlayerPath');
    svc.updateSettings({ externalPlayerPath: '' });

    const p7MainJs = fs.readFileSync(path.join(ROOT, 'electron/main.js'), 'utf8');
    const pickIdx = p7MainJs.indexOf("handle('dialog:pickPlayer'");
    const pickPlayerBlock = pickIdx >= 0 ? p7MainJs.slice(pickIdx, pickIdx + 1200) : '';
    t.ok(
      p7MainJs.includes('PICK_PLAYER_LABELS') && pickPlayerBlock.includes("extensions: ['exe']") && !pickPlayerBlock.includes("'bat'") && !pickPlayerBlock.includes("'cmd'"),
      'electron/main.js dialog:pickPlayer localizes labels and restricts Windows extensions to exe only'
    );

    // 7.4 Standard-mode batch align & pipeline completion message includes 🔵 内置已匹配 N 部
    undSvc.alignAllStart({ mode: 'standard' });
    const stdAlignDone = await waitJobDone(undSvc, 'align');
    t.ok(
      stdAlignDone.matched === 1 && typeof stdAlignDone.message === 'string' && stdAlignDone.message.includes('🔵 内置已匹配 1 部'),
      'standard-mode alignAll completion message reports matched embedded count',
      JSON.stringify(stdAlignDone)
    );
    // Simulate a movie in standard-mode pipeline whose mismatch external subtitle gets rescued by its embedded Chinese track
    const pipeMovie = undSvc.listMovies()[0];
    pipeMovie.status = 'ready';
    pipeMovie.meta = { title: 'Test Embedded Movie', year: '2024', source: 'tmdb' };
    pipeMovie.sub = { status: 'mismatch', source: 'subhd', activePath: null, activeName: null, langCode: 'en', langMatchesTarget: false, logs: [] };
    undSvc.pipelineStart({ alignMode: 'standard' });
    const stdPipeDone = await waitJobDone(undSvc, 'pipeline');
    t.ok(
      typeof stdPipeDone.message === 'string' && stdPipeDone.message.includes('🔵 内置已匹配 1 部'),
      'standard-mode pipeline completion message reports matched embedded count',
      JSON.stringify(stdPipeDone)
    );

    // 7.5 i18n 3-locale 100% key & placeholder alignment + UI/CSS review invariants
    const p7ZhCNKeys = Object.keys(i18n.DICT['zh-CN']).sort();
    const p7ZhTWKeys = Object.keys(i18n.DICT['zh-TW']).sort();
    const p7EnKeys = Object.keys(i18n.DICT.en).sort();
    t.eq(JSON.stringify(p7ZhCNKeys), JSON.stringify(p7ZhTWKeys), 'i18n zh-CN and zh-TW have 100% identical key sets');
    t.eq(JSON.stringify(p7ZhCNKeys), JSON.stringify(p7EnKeys), 'i18n zh-CN and en have 100% identical key sets');
    const placeholderMismatches = [];
    const extractPlaceholders = (s) => Array.from(new Set(String(s).match(/\{\w+\}/g) || [])).sort().join(',');
    for (const k of p7ZhCNKeys) {
      const pCn = extractPlaceholders(i18n.DICT['zh-CN'][k]);
      const pTw = extractPlaceholders(i18n.DICT['zh-TW'][k]);
      const pEn = extractPlaceholders(i18n.DICT.en[k]);
      if (pCn !== pTw || pCn !== pEn) placeholderMismatches.push(`${k}: zh-CN=[${pCn}] zh-TW=[${pTw}] en=[${pEn}]`);
    }
    t.ok(placeholderMismatches.length === 0, 'all i18n keys have 100% matching placeholders across zh-CN, zh-TW, and en', placeholderMismatches.join('; '));
    for (const reqKey of ['seriesBtnRematch', 'rematchSeriesTitle', 'setPlayerAutoBadge', 'previewEmbeddedNote']) {
      t.ok(Boolean(i18n.DICT['zh-CN'][reqKey] && i18n.DICT['zh-TW'][reqKey] && i18n.DICT.en[reqKey]), `i18n includes new key ${reqKey} in all 3 locales`);
    }

    // 7.5b Static i18n key guard: every literal tr('…') in renderer/app.js and every data-i18n* attribute in
    // renderer/index.html must resolve in ALL three locales (zh-CN / zh-TW / en) — no raw key may ever leak to UI.
    const staticI18nIndexHtml = fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8');
    const staticI18nKeys = new Set();
    for (const m of appJs.matchAll(/\btr\(\s*'([A-Za-z0-9_]+)'/g)) staticI18nKeys.add(m[1]);
    for (const m of appJs.matchAll(/\btr\(\s*"([A-Za-z0-9_]+)"/g)) staticI18nKeys.add(m[1]);
    for (const m of staticI18nIndexHtml.matchAll(/data-i18n(?:-[a-z-]+)?=(?:"([A-Za-z0-9_]+)"|'([A-Za-z0-9_]+)')/g)) staticI18nKeys.add(m[1] || m[2]);
    const staticI18nMissing = {};
    for (const lang of ['zh-CN', 'zh-TW', 'en']) {
      staticI18nMissing[lang] = Array.from(staticI18nKeys).filter((k) => !i18n.DICT[lang] || typeof i18n.DICT[lang][k] !== 'string' || !i18n.DICT[lang][k]).sort();
    }
    t.ok(staticI18nKeys.size >= 800 && staticI18nKeys.has('qdAlign') && appJs.includes("align: tr('qdAlign')"), 'static i18n scan extracts the full key set (>=800 keys incl. tr(\'qdAlign\') used by the FAB task badge)', `keys=${staticI18nKeys.size}`);
    t.ok(staticI18nMissing['zh-CN'].length === 0 && staticI18nMissing['zh-TW'].length === 0 && staticI18nMissing.en.length === 0, 'every tr(...) key in renderer/app.js and data-i18n key in renderer/index.html exists in all 3 locales (0 missing)', JSON.stringify(staticI18nMissing));
    t.ok(i18n.DICT['zh-CN'].qdAlign === '字幕校准' && i18n.DICT['zh-TW'].qdAlign === '字幕校準' && i18n.DICT.en.qdAlign === 'Aligning Subtitles' && i18n.t('zh-CN', 'fabBadgeRunning', { label: i18n.DICT['zh-CN'].qdAlign, pct: 42 }) === '字幕校准 · 42%', 'qdAlign present in zh-CN / zh-TW / en and renders the align-only FAB badge as 「字幕校准 · 42%」');

    const p7StylesCss = fs.readFileSync(path.join(ROOT, 'renderer/styles.css'), 'utf8');
    t.ok(!appJs.includes('function renderStats') && !appJs.includes('renderStats(') && !appJs.includes('#stat-row'), 'renderer/app.js removed dead renderStats and #stat-row listener');
    t.ok(appJs.includes('detailAdvOpen') && appJs.includes("details.detail-advanced"), 'renderer/app.js preserves details.detail-advanced open state across modal redraws');
    t.ok(appJs.includes('previewEmbeddedNote') && appJs.includes('setPlayerAutoBadge') && appJs.includes("p.command || p.path || ''") && appJs.includes('series-rematch') && appJs.includes("invoke('align:startAll'") && appJs.includes('externalSubBad'), 'renderer/app.js includes all UI/UX fixes (preview note, player pill/badge, series rematch, preview fallback)');
    t.ok(/\.toast-root\s*\{[^}]*left:\s*50%[^}]*bottom:\s*24px[^}]*z-index:\s*400/.test(p7StylesCss) && /\.modal-backdrop\s*\{[^}]*z-index:\s*500/.test(p7StylesCss) && /\.fab-wrap\s*\{[^}]*z-index:\s*300/.test(p7StylesCss) && /\.queue-dock\s*\{[^}]*z-index:\s*250/.test(p7StylesCss), 'renderer/styles.css places .toast-root at bottom-center (z=400) with strict Modal(500) > Toast(400) > FAB(300) > Dock(250) hierarchy');

    // =========================================================================
    // PILLAR 8: v1.4 — Icon-first detail page, selectable external player, 3D shelf view
    // =========================================================================
    t.section('Pillar 8 — Icon-first Detail Page, Selectable External Player & 3D Shelf View');

    // 8.1 launchPlayer preferred player ordering & fallbacks
    const p8Exists = (p) => p === dummyVideo || p === dummySub
      || p === '/Applications/VLC.app/Contents/MacOS/VLC' || p === '/opt/homebrew/bin/mpv';
    const p8AutoCalls = [];
    const p8Auto = await launchPlayer({
      videoPath: dummyVideo, subtitlePath: dummySub, platform: 'darwin', env: {}, home: '/nonexistent-home-p8',
      existsSync: p8Exists, spawnImpl: (cmd, args) => { p8AutoCalls.push({ cmd, args }); return { unref() {} }; }, verifyMs: 20,
    });
    t.ok(p8Auto.player === 'vlc' && p8AutoCalls.length === 1 && p8Auto.fallbackUsed === false, 'launchPlayer default auto order picks first detected player (VLC)', JSON.stringify(p8Auto));

    const p8PrefCalls = [];
    const p8Pref = await launchPlayer({
      videoPath: dummyVideo, subtitlePath: dummySub, preferredPlayerId: 'mpv', platform: 'darwin', env: {}, home: '/nonexistent-home-p8',
      existsSync: p8Exists, spawnImpl: (cmd, args) => { p8PrefCalls.push({ cmd, args }); return { unref() {} }; }, verifyMs: 20,
    });
    t.ok(p8Pref.player === 'mpv' && p8PrefCalls.length === 1 && p8PrefCalls[0].cmd === '/opt/homebrew/bin/mpv'
      && p8PrefCalls[0].args.includes(`--sub-file=${dummySub}`) && p8Pref.subtitleApplied === true && p8Pref.fallbackUsed === false,
    'launchPlayer preferredPlayerId moves the chosen player (mpv) ahead of the auto order and applies subtitles', JSON.stringify(p8Pref));

    let p8DefaultOpened = null;
    let p8DefaultSpawned = 0;
    const p8Default = await launchPlayer({
      videoPath: dummyVideo, subtitlePath: dummySub, preferredPlayerId: 'default', platform: 'darwin', env: {}, home: '/nonexistent-home-p8',
      existsSync: p8Exists, spawnImpl: () => { p8DefaultSpawned += 1; return { unref() {} }; },
      openPathFallback: async (target) => { p8DefaultOpened = target; return ''; }, verifyMs: 20,
    });
    t.ok(p8Default.player === 'default' && p8Default.command === 'shell.openPath' && p8DefaultOpened === dummyVideo
      && p8DefaultSpawned === 0 && p8Default.fallbackUsed === false && p8Default.subtitleApplied === false,
    'launchPlayer preferredPlayerId="default" opens via shell.openPath first without spawning other players', JSON.stringify(p8Default));

    const p8UnknownCalls = [];
    const p8Unknown = await launchPlayer({
      videoPath: dummyVideo, subtitlePath: dummySub, preferredPlayerId: 'potplayer', platform: 'darwin', env: {}, home: '/nonexistent-home-p8',
      existsSync: p8Exists, spawnImpl: (cmd, args) => { p8UnknownCalls.push({ cmd, args }); return { unref() {} }; }, verifyMs: 20,
    });
    t.ok(p8Unknown.player === 'vlc' && p8Unknown.fallbackUsed === true && Array.isArray(p8Unknown.warnings)
      && p8Unknown.warnings.some((w) => w.includes('potplayer') && w.includes('未检测到')),
    'launchPlayer falls back to auto order with fallbackUsed + warning when preferred player is not detected', JSON.stringify(p8Unknown));

    // 8.2 Config persistence: externalPlayerId + libraryViewMode
    const p8DataDir = path.join(tmpRoot, 'data-p8');
    const p8Svc = new LibraryService({ dataDir: p8DataDir, ffmpegPath, minSizeBytes: 100 }).init();
    const p8DefaultCfg = p8Svc.getConfig();
    t.ok(p8DefaultCfg.externalPlayerId === '' && p8DefaultCfg.libraryViewMode === 'shelf', 'config defaults: externalPlayerId="" (auto) and libraryViewMode="shelf"', JSON.stringify({ externalPlayerId: p8DefaultCfg.externalPlayerId, libraryViewMode: p8DefaultCfg.libraryViewMode }));
    const p8Cfg1 = p8Svc.updateSettings({ externalPlayerId: 'VLC', libraryViewMode: 'grid' });
    t.ok(p8Cfg1.externalPlayerId === 'vlc' && p8Cfg1.libraryViewMode === 'grid', 'updateSettings persists normalized externalPlayerId=vlc and libraryViewMode=grid', JSON.stringify({ externalPlayerId: p8Cfg1.externalPlayerId, libraryViewMode: p8Cfg1.libraryViewMode }));
    const p8CfgBad = p8Svc.updateSettings({ externalPlayerId: 'bad/../id', libraryViewMode: 'bogus-mode' });
    t.ok(p8CfgBad.externalPlayerId === '' && p8CfgBad.libraryViewMode === 'shelf', 'invalid externalPlayerId and unknown libraryViewMode normalize to "" and "shelf"', JSON.stringify({ externalPlayerId: p8CfgBad.externalPlayerId, libraryViewMode: p8CfgBad.libraryViewMode }));
    const p8CfgCustomNoPath = p8Svc.updateSettings({ externalPlayerId: 'custom' });
    t.ok(p8CfgCustomNoPath.externalPlayerId === '', 'externalPlayerId "custom" without externalPlayerPath is cleared back to auto');
    p8Svc.updateSettings({ externalPlayerId: 'mpv', libraryViewMode: 'grid' });
    const p8SvcReload = new LibraryService({ dataDir: p8DataDir, ffmpegPath, minSizeBytes: 100 }).init();
    const p8ReloadCfg = p8SvcReload.getConfig();
    t.ok(p8ReloadCfg.externalPlayerId === 'mpv' && p8ReloadCfg.libraryViewMode === 'grid', 'externalPlayerId and libraryViewMode persist across service reload', JSON.stringify({ externalPlayerId: p8ReloadCfg.externalPlayerId, libraryViewMode: p8ReloadCfg.libraryViewMode }));
    const p8CfgDefault = p8SvcReload.updateSettings({ externalPlayerId: 'default' });
    t.ok(p8CfgDefault.externalPlayerId === 'default', 'updateSettings accepts the built-in "default" (system default player) id');
    const p8CfgAuto = p8SvcReload.updateSettings({ externalPlayerId: '' });
    t.ok(p8CfgAuto.externalPlayerId === '' && p8CfgAuto.libraryViewMode === 'grid', 'updateSettings({ externalPlayerId: "" }) resets to auto without touching libraryViewMode');

    // 8.3 Static UI wiring checks (icon-first detail, player picker, 3D shelf)
    const p8IndexHtml = fs.readFileSync(path.join(ROOT, 'renderer/index.html'), 'utf8');
    const p8AppJs = fs.readFileSync(path.join(ROOT, 'renderer/app.js'), 'utf8');
    const p8Css = fs.readFileSync(path.join(ROOT, 'renderer/styles.css'), 'utf8');
    t.ok(p8IndexHtml.includes('id="btn-view-toggle"') && p8IndexHtml.includes('id="shelf-stage"') && p8IndexHtml.includes('vt-ico-grid') && p8IndexHtml.includes('vt-ico-shelf'), 'index.html includes shelf stage container and topbar view-toggle icon button');
    t.ok(p8AppJs.includes("data-action=\"toggle-info\"") && p8AppJs.includes('id="detail-info-block"') && p8AppJs.includes("data-action=\"player-picker\"") && p8AppJs.includes('id="player-menu"') && p8AppJs.includes("data-action=\"player-pick\"") && p8AppJs.includes('data-settings-action="pick-player-option"') && p8AppJs.includes("invoke('play:external', movieId"), 'renderer/app.js wires info toggle, player picker menu, settings player radio options and play:external playerId launch');
    t.ok(p8AppJs.includes('function renderShelf') && p8AppJs.includes('function shelfTick') && p8AppJs.includes('function onShelfWheel') && p8AppJs.includes('function shelfTeardown') && p8AppJs.includes('shelf-board') && p8AppJs.includes('prefers-reduced-motion'), 'renderer/app.js implements 3D shelf renderer, rAF inertial scroll, wheel/pointer handlers, reduced-motion and cleanup');
    t.ok(p8Css.includes('.shelf-stage') && p8Css.includes('.shelf-board') && p8Css.includes('.shelf-spine') && p8Css.includes('.player-menu') && p8Css.includes('.player-option') && p8Css.includes('.btn-play-split') && p8Css.includes('.sub-icon-btn') && p8Css.includes('prefers-reduced-motion'), 'renderer/styles.css includes 3D shelf, player menu, player options and compact detail styles');
    t.ok(!p8AppJs.includes('pm-sub') && !p8AppJs.includes('po-sub') && !p8AppJs.includes('infoChips') && !p8Css.includes('.pm-sub') && !p8Css.includes('.po-sub') && p8AppJs.includes("title: tr('playerMenuAutoSub')") && p8AppJs.includes("title: tr('setPlayerAutoOptionHint')") && p8AppJs.includes('info-kicker'), 'player menu and settings player options show player names only (no gray id subline; auto hint kept in title) and detail info block keeps genres on row 1 without duplicating country/duration on row 2');
    for (const reqKey8 of ['detailMoreShort', 'detailInfoTip', 'detailPlayAutoTip', 'detailPlayWithTip', 'playerPickerTip', 'playerMenuAuto', 'playerDefaultLabel', 'setPlayerAutoOption', 'setPlayerCustomLabel', 'viewToggleToGrid', 'viewToggleToShelf', 'shelfAria', 'shelfHelp']) {
      t.ok(Boolean(i18n.DICT['zh-CN'][reqKey8] && i18n.DICT['zh-TW'][reqKey8] && i18n.DICT.en[reqKey8]), `i18n includes v1.4 key ${reqKey8} in all 3 locales`);
    }

    // 8.4 3D 流光墙阻尼收敛阈值一致性（回归：步进 0.05 / 停帧 0.08 不一致导致残差死区）
    const p8EpsMatch = p8AppJs.match(/const SHELF_SNAP_EPS\s*=\s*([0-9.]+)\s*;/);
    const p8TickMatch = p8AppJs.match(/function shelfTick\(\)\s*\{([\s\S]*?)\n  \}/);
    const p8TickBody = p8TickMatch ? p8TickMatch[1] : '';
    const p8Eps = p8EpsMatch ? Number(p8EpsMatch[1]) : NaN;
    const p8EpsRefs = (p8TickBody.match(/SHELF_SNAP_EPS/g) || []).length;
    t.ok(p8Eps === 0.08 && Boolean(p8TickBody) && p8EpsRefs >= 3 && !/0\.0[58]/.test(p8TickBody), 'shelfTick shares one SHELF_SNAP_EPS=0.08 constant for step, snap-after-step and stop-frame checks (no literal 0.05/0.08 thresholds)', `eps=${p8Eps} refs=${p8EpsRefs}`);
    const p8Sim = (target) => {
      let current = 0; let steps = 0; let zeroAtStop = false;
      while (steps < 100000) {
        steps += 1;
        const diff = target - current;
        if (Math.abs(diff) > p8Eps) {
          current += diff * 0.12;
          if (Math.abs(target - current) <= p8Eps) current = target;
        } else {
          current = target;
        }
        const moving = Math.abs(target - current) > p8Eps;
        if (!moving) { zeroAtStop = current === target; break; }
      }
      return { steps, zeroAtStop, residual: Math.abs(target - current) };
    };
    const p8Sims = [0.01, 0.05, 0.079, 0.081, 0.085, 0.09, 0.091, 0.12, 0.5, 3.3, 120, 388.5].map((v) => ({ target: v, ...p8Sim(v) }));
    t.ok(p8Sims.every((r) => r.zeroAtStop && r.residual === 0 && r.steps < 200), 'shelf damping converges to exact target (zero residual on stop frame) across the old dead-zone boundary', JSON.stringify(p8Sims.slice(3, 8)));
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }

  t.finish();
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

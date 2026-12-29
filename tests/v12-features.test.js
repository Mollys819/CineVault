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

    t.ok(SUB_PROBE_VERSION === 2, 'SUB_PROBE_VERSION is 2 for multi-track migration');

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
    t.ok(parsedProbe.subProbeVersion === 2, 'parseFfmpegProbeOutput tags subProbeVersion=2');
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
    launchPlayer({
      videoPath: dummyVideo,
      subtitlePath: dummySub,
      platform: 'darwin',
      existsSync: (p) => p === dummyVideo || p === dummySub || p === '/opt/homebrew/bin/mpv',
      spawnImpl: (cmd, args) => { mpvCalls.push({ cmd, args }); return { unref() {} }; },
    });
    t.ok(mpvCalls.length === 1 && mpvCalls[0].args.includes('--secondary-sid=no') && mpvCalls[0].args.includes('--sid=auto') && mpvCalls[0].args.includes(`--sub-file=${dummySub}`), 'mpv passes --sid=auto, --secondary-sid=no, and --sub-file');

    // Test IINA CLI args
    const iinaCalls = [];
    launchPlayer({
      videoPath: dummyVideo,
      subtitlePath: dummySub,
      platform: 'darwin',
      existsSync: (p) => p === dummyVideo || p === dummySub || p === '/Applications/IINA.app/Contents/MacOS/iina-cli',
      spawnImpl: (cmd, args) => { iinaCalls.push({ cmd, args }); return { unref() {} }; },
    });
    t.ok(iinaCalls.length === 1 && iinaCalls[0].args.includes(`--sub=${dummySub}`) && iinaCalls[0].args.includes('--mpv-secondary-sid=no'), 'IINA CLI passes --sub and --mpv-secondary-sid=no');

    // Test VLC args
    const vlcCalls = [];
    launchPlayer({
      videoPath: dummyVideo,
      subtitlePath: dummySub,
      platform: 'darwin',
      existsSync: (p) => p === dummyVideo || p === dummySub || p === '/Applications/VLC.app/Contents/MacOS/VLC',
      spawnImpl: (cmd, args) => { vlcCalls.push({ cmd, args }); return { unref() {} }; },
    });
    t.ok(vlcCalls.length === 1 && vlcCalls[0].args.includes(`--sub-file=${dummySub}`), 'VLC passes --sub-file');

    // Test PotPlayer args on Windows
    const potCalls = [];
    launchPlayer({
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
    t.ok(probedReal.subProbeVersion === 2 && probedReal.subtitleStreams.length === 2, 'probeMedia reads both embedded subtitle tracks from real MKV', JSON.stringify(probedReal.subtitleStreams));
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
    t.ok(migrated.subProbeVersion === 2 && migrated.subtitleStreams.length === 2, 'subProbeVersion=1 legacy cache automatically migrates to v2 multi-track on scan');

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
    t.ok(pkg.version === '1.2.0', 'package.json version bumped to 1.2.0');

    // shouldShowWhatsNew decision matrix
    t.ok(shouldShowWhatsNew('1.2.0', { lastSeenWhatsNewVersion: '', alwaysShowWhatsNew: false }) === true, 'fresh install (empty lastSeen) -> shouldShowWhatsNew=true');
    t.ok(shouldShowWhatsNew('1.2.0', { lastSeenWhatsNewVersion: '1.1.0', alwaysShowWhatsNew: false }) === true, 'upgrade 1.1.0 -> 1.2.0 -> shouldShowWhatsNew=true');
    t.ok(shouldShowWhatsNew('1.2.0', { lastSeenWhatsNewVersion: '1.2.0', alwaysShowWhatsNew: false }) === false, 'already seen 1.2.0 & alwaysShow=false -> shouldShowWhatsNew=false');
    t.ok(shouldShowWhatsNew('1.2.0', { lastSeenWhatsNewVersion: '1.2.0', alwaysShowWhatsNew: true }) === true, 'alwaysShow=true overrides seen version -> shouldShowWhatsNew=true');
    t.ok(shouldShowWhatsNew('1.2.0', { lastSeenWhatsNewVersion: '1.3.0', alwaysShowWhatsNew: false }) === false, 'newer lastSeen 1.3.0 -> shouldShowWhatsNew=false');

    // Tri-lingual release notes completeness
    for (const loc of ['zh-CN', 'zh-TW', 'en']) {
      const notes = getReleaseNotes(loc);
      t.ok(Array.isArray(notes) && notes.length >= 3, `release notes (${loc}) include v1.2.0 + history (${notes.length} versions)`);
      t.ok(notes[0].version === '1.2.0' && notes[0].latest === true, `release notes (${loc}) first entry is v1.2.0`);
      t.ok(notes[0].headline && notes[0].subtitle && Array.isArray(notes[0].highlights) && notes[0].highlights.length >= 4, `release notes (${loc}) v1.2.0 has headline, subtitle, and >=4 highlight cards`);
      t.ok(notes[0].highlights.every((h) => h.icon && h.title && h.summary), `release notes (${loc}) all highlight cards have icon/title/summary`);
    }
    t.ok(RELEASE_NOTES.map((r) => r.version).includes('1.1.0') && RELEASE_NOTES.map((r) => r.version).includes('1.0.0'), 'collapsible history includes v1.1.0 and v1.0.0');

    // Persistence of lastSeenWhatsNewVersion & alwaysShowWhatsNew across service restart
    const wnDataDir = path.join(tmpRoot, 'data-wn');
    const wnSvc1 = new LibraryService({ dataDir: wnDataDir, ffmpegPath }).init();
    const st1 = wnSvc1.getWhatsNewState('zh-CN');
    t.ok(st1.version === '1.2.0' && st1.shouldShow === true && st1.lastSeenWhatsNewVersion === '' && st1.alwaysShowWhatsNew === false, 'fresh LibraryService: getWhatsNewState returns shouldShow=true');

    // Restart without acknowledging -> still shouldShow=true
    const wnSvc2 = new LibraryService({ dataDir: wnDataDir, ffmpegPath }).init();
    const st2 = wnSvc2.getWhatsNewState('zh-CN');
    t.ok(st2.shouldShow === true, 'restarting without acknowledging still shows What\'s New on next boot');

    // Acknowledge -> persists lastSeenWhatsNewVersion='1.2.0' -> next boot shouldShow=false
    wnSvc2.updateSettings({ lastSeenWhatsNewVersion: '1.2.0' });
    const wnSvc3 = new LibraryService({ dataDir: wnDataDir, ffmpegPath }).init();
    const st3 = wnSvc3.getWhatsNewState('en');
    t.ok(st3.shouldShow === false && st3.lastSeenWhatsNewVersion === '1.2.0' && st3.notes[0].headline.includes('CineVault v1.2.0'), 'acknowledging persists lastSeenWhatsNewVersion=1.2.0 across restarts');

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
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }

  t.finish();
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

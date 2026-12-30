'use strict';
/**
 * LibraryService end-to-end integration tests (real ffmpeg probing + real envelope extraction,
 * local HTTP server for subtitle CDN / posters, deterministic mock metadata providers).
 *   scan: filtering, pause, restart recovery from scan-job.json, resume, incremental, update, delete
 *   scrape: auto-match, poster cache, low-score review, pause/resume, empty-queue message
 *   subtitles: CID passed to provider, GBK download → UTF-8, .bak backup, VTT
 *   align: 🟢 accurate, 🟡 +4.5s offset, 🟡 25→23.976 drift, 🔴 fake, candidate switch, manual shift, restore
 *   batch align with pause/resume, rematch (douban + tmdb), settings never echo secrets,
 *   removeFolder keeps files on disk, persistence across instances.
 */
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { suite } = require('./helpers');
const ROOT = path.join(__dirname, '..');
const { LibraryService } = require('../src/core/library-service');
const { findFfmpeg } = require('../src/core/media');
const { computeCid } = require('../src/core/subtitle-hash');
const { parseSubtitle, detectAndDecode } = require('../src/core/subtitle-codec');
const { DoubanClient, randomBid, isRateLimitError } = require('../src/core/douban');
const { toImdbMeta } = require('../src/core/imdb');
const { rankThunderCandidates } = require('../src/core/thunder-subtitle');

for (const k of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'NODE_USE_ENV_PROXY']) delete process.env[k];

const t = suite('service');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pad(n, w = 2) { return String(n).padStart(w, '0'); }
function srtTime(ms) {
  const s = Math.max(0, Math.round(ms));
  return `${pad(Math.floor(s / 3600000))}:${pad(Math.floor((s % 3600000) / 60000))}:${pad(Math.floor((s % 60000) / 1000))},${pad(s % 1000, 3)}`;
}
function cuesToSrt(cues) {
  return cues.map((c, i) => `${i + 1}\n${srtTime(c.startMs)} --> ${srtTime(c.endMs)}\n${c.text}\n`).join('\n') + '\n';
}
function maxCueErr(cues, expected) {
  let m = 0;
  for (let i = 0; i < expected.length; i += 1) {
    m = Math.max(m, Math.abs(cues[i].startMs - expected[i].startMs), Math.abs(cues[i].endMs - expected[i].endMs));
  }
  return m;
}
const GBK_SRT_B64 = 'MQ0KMDA6MDA6MDEsMDAwIC0tPiAwMDowMDowNCwyMDANCtXiyse88szl1tDOxNfWxLujrLLiytRHQkux4MLroaMNCg0KMg0KMDA6MDA6MDUsNTAwIC0tPiAwMDowMDowOCwwMDANCjxpPrXatv6+5LbUsNejusTjusOjrMrAveejoTwvaT4NCg0KMw0KMDA6MDA6MDksMDAwIC0tPiAwMDowMDoxMiw1MDANCiAgtdrI/b7ko6y6rLHqteOjuqG4serM4qG5oaqhqr3hyvihow0K';
const CUE_TIMES = [
  [1.30, 3.95], [5.60, 6.85], [8.20, 11.60], [12.90, 14.20], [16.75, 19.90],
  [21.35, 22.60], [24.90, 28.30], [30.10, 32.50], [34.40, 35.55], [37.85, 41.60],
  [43.05, 43.95], [45.70, 48.90], [50.35, 52.10], [54.65, 58.20], [60.15, 62.90],
];
const baseCues = CUE_TIMES.map(([s, e], i) => ({ startMs: Math.round(s * 1000), endMs: Math.round(e * 1000), text: `对白第${i + 1}句` }));
const shift = (cues, ms) => cues.map((c) => ({ ...c, startMs: c.startMs + ms, endMs: c.endMs + ms }));
const DRIFT_SCALE = 25 / 23.976;
const driftCues = baseCues.map((c) => ({ ...c, startMs: Math.round(c.startMs / DRIFT_SCALE), endMs: Math.round(c.endMs / DRIFT_SCALE) }));

(async () => {
  const ffmpeg = findFfmpeg({ repoRoot: ROOT });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-service-'));
  const mediaDir = path.join(tmp, 'media');
  const subDir = path.join(mediaDir, '子目录');
  const extraDir = path.join(tmp, 'extra');
  const dataDir = path.join(tmp, 'data');
  for (const d of [mediaDir, subDir, path.join(mediaDir, 'trailers'), extraDir]) fs.mkdirSync(d, { recursive: true });
  const SYNTH = path.join(__dirname, 'fixtures', 'media', 'synth.mp4');
  const posterPath = path.join(tmp, 'poster.jpg');
  const pr = spawnSync(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=300x450:d=1', '-frames:v', '1', '-q:v', '4', posterPath], { encoding: 'utf8' });
  if (pr.status !== 0) throw new Error(`poster gen failed: ${pr.stderr}`);
  const posterBuf = fs.readFileSync(posterPath);

  // ---- media tree
  const V = {
    A: path.join(mediaDir, '盗梦空间.Inception.2010.1080p.BluRay.x264.mp4'),
    B: path.join(subDir, 'The.Dark.Knight.2008.1080p.BluRay.x264.mp4'),
    C: path.join(mediaDir, '让子弹飞.2010.1080p.mp4'),
    D: path.join(mediaDir, '流浪地球.2019.1080p.mp4'),
    E: path.join(mediaDir, 'Unknown.Film.2022.1080p.mp4'),
  };
  for (const p of Object.values(V)) fs.copyFileSync(SYNTH, p);
  // ignored entries
  fs.copyFileSync(SYNTH, path.join(mediaDir, 'Inception.2010.SAMPLE.mp4'));
  fs.copyFileSync(SYNTH, path.join(mediaDir, 'trailers', 'Inception.trailer.mp4'));
  fs.writeFileSync(path.join(mediaDir, '超小文件.mp4'), Buffer.alloc(300, 1));
  fs.writeFileSync(path.join(mediaDir, 'readme.txt'), 'not a video');
  // local subtitles
  const SUB = {
    A_zh: `${V.A.slice(0, -4)}.zh.srt`,
    A_en: `${V.A.slice(0, -4)}.en.srt`,
    B: `${V.B.slice(0, -4)}.srt`,
    C_old: `${V.C.slice(0, -4)}.zh.srt`,
  };
  const accurateSrtBuf = Buffer.from(cuesToSrt(baseCues), 'utf8');
  const shiftedSrtBuf = Buffer.from(cuesToSrt(shift(baseCues, 4500)), 'utf8');
  const driftedSrtBuf = Buffer.from(cuesToSrt(driftCues), 'utf8');
  const gbkBuf = Buffer.from(GBK_SRT_B64, 'base64');
  fs.writeFileSync(SUB.A_zh, accurateSrtBuf);
  fs.writeFileSync(SUB.A_en, 'decoy english subtitle\r\n\r\n1\r\n00:00:00,000 --> 00:00:01,000\r\nhello\r\n');
  fs.writeFileSync(SUB.B, shiftedSrtBuf);
  const OLD_SUB = 'OLD-SUBTITLE-FROM-PREVIOUS-APP\r\n';
  fs.writeFileSync(SUB.C_old, OLD_SUB, 'utf8');

  // ---- local HTTP server acting as subtitle CDN / poster host
  const httpRequests = [];
  const server = http.createServer((req, res) => {
    httpRequests.push({ url: req.url, ua: req.headers['user-agent'] || '' });
    const routes = {
      '/poster.jpg': ['image/jpeg', posterBuf],
      '/subs/accurate.srt': ['application/octet-stream', accurateSrtBuf],
      '/subs/shifted.srt': ['application/octet-stream', shiftedSrtBuf],
      '/subs/gbk.srt': ['application/octet-stream', gbkBuf],
    };
    const hit = routes[req.url.split('?')[0]];
    if (!hit) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': hit[0], 'Content-Length': hit[1].length });
    res.end(hit[1]);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const fetchLocal = (url) => new Promise((resolve, reject) => {
    http.get(url, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    }).on('error', reject);
  });

  // ---- mocks
  const TMDB_KEY = 'fake-tmdb-key-for-test-only-0001';
  const ASSRT_TOKEN = 'fake-assrt-token-for-test-only-0002';
  const DOUBAN = {
    3541415: { title: '盗梦空间', originalTitle: 'Inception', year: '2010', rating: 9.4, ratingCount: 2376347, genres: ['剧情', '科幻', '悬疑'], directors: ['克里斯托弗·诺兰'], actors: ['莱昂纳多·迪卡普里奥'], countries: ['美国', '英国'], durations: '148分钟', intro: '造梦师柯布带领特工团队进入他人梦境。' },
    1851857: { title: '蝙蝠侠：黑暗骑士', originalTitle: 'The Dark Knight', year: '2008', rating: 9.2, ratingCount: 1100000, genres: ['剧情', '动作', '犯罪'], directors: ['克里斯托弗·诺兰'], actors: ['克里斯蒂安·贝尔'], countries: ['美国'], durations: '152分钟', intro: '小丑出现后，哥谭市陷入混乱。' },
    3742360: { title: '让子弹飞', originalTitle: '', year: '2010', rating: 9.0, ratingCount: 1700000, genres: ['剧情', '喜剧', '动作'], directors: ['姜文'], actors: ['姜文', '葛优'], countries: ['中国大陆'], durations: '132分钟', intro: '土匪张麻子摇身一变化身县长。' },
    26266893: { title: '流浪地球', originalTitle: '', year: '2019', rating: 7.9, ratingCount: 1800000, genres: ['科幻', '冒险'], directors: ['郭帆'], actors: ['吴京'], countries: ['中国大陆'], durations: '125分钟', intro: '人类启动流浪地球计划。' },
    999: { title: '测试新片', originalTitle: 'Test New Film', year: '2021', rating: 7.1, ratingCount: 5000, genres: ['剧情'], directors: ['测试导演'], actors: ['测试演员'], countries: ['中国大陆'], durations: '100分钟', intro: '重新匹配测试用详情。' },
  };
  const doubanCalls = { searchCandidates: [], getDetail: [], rematchSearch: [] };
  const doubanMock = {
    async searchCandidates(parsed) {
      doubanCalls.searchCandidates.push(parsed.cleanTitle);
      const q = `${parsed.cleanTitle} ${(parsed.queries || []).join(' ')}`.toLowerCase();
      if (q.includes('盗梦空间') || q.includes('inception')) return { queries: ['盗梦空间'], candidates: [{ id: '3541415', title: '盗梦空间', subTitle: 'Inception', year: '2010', rating: 9.4, ratingCount: 2376347, score: 0.99, titleSim: 1, query: '盗梦空间' }] };
      if (q.includes('dark knight') || q.includes('黑暗骑士')) return { queries: ['The Dark Knight'], candidates: [{ id: '1851857', title: '蝙蝠侠：黑暗骑士', originalTitle: 'The Dark Knight', year: '2008', rating: 9.2, ratingCount: 1100000, score: 0.95, titleSim: 0.92, query: 'The Dark Knight' }] };
      if (q.includes('让子弹飞')) return { queries: ['让子弹飞'], candidates: [{ id: '3742360', title: '让子弹飞', year: '2010', rating: 9.0, ratingCount: 1700000, score: 0.98, titleSim: 1, query: '让子弹飞' }] };
      if (q.includes('流浪地球')) return { queries: ['流浪地球'], candidates: [{ id: '26266893', title: '流浪地球', year: '2019', rating: 7.9, ratingCount: 1800000, score: 0.98, titleSim: 1, query: '流浪地球' }] };
      if (q.includes('测试新片') || q.includes('test new film')) return { queries: ['测试新片'], candidates: [{ id: '999', title: '测试新片', subTitle: '', year: '2021', rating: 7.1, ratingCount: 5000, score: 0.98, titleSim: 1, query: '测试新片' }] };
      return { queries: parsed.queries || [], candidates: [{ id: '111', title: '完全无关的影片', year: '1930', rating: 5.0, ratingCount: 10, score: 0.2, titleSim: 0.1, query: 'Unknown Film' }] };
    },
    async getDetail(id, opts = {}) {
      doubanCalls.getDetail.push({ id: String(id), useCache: opts.useCache });
      await sleep(30);
      const d = DOUBAN[String(id)];
      if (!d) throw new Error(`mock douban detail missing: ${id}`);
      return { source: 'douban', doubanId: String(id), year: '', rating: 0, ratingCount: 0, genres: [], directors: [], actors: [], pubdate: '', countries: [], durations: '', intro: '', aka: [], languages: [], ...d, posterUrl: `${base}/poster.jpg`, posterSmall: '', detailUrl: `https://movie.douban.com/subject/${id}/`, fetchedAt: new Date().toISOString() };
    },
    async downloadPoster(url, dest) {
      const buf = await fetchLocal(url);
      if (buf.length < 1000) throw new Error('poster too small');
      fs.writeFileSync(dest, buf);
      return dest;
    },
    async rematchSearch(q) {
      doubanCalls.rematchSearch.push(q);
      return [{ source: 'douban', id: '999', title: '测试新片', subTitle: '', year: '2021', rating: 7.1, ratingCount: 5000, coverUrl: '' }];
    },
  };
  const thunderCalls = [];
  const thunderMock = {
    async search({ queries, localCid, durationSec, maxQueries, fileName }) {
      thunderCalls.push({ queries, localCid, durationSec, fileName });
      const joined = queries.join(' | ').toLowerCase();
      const tried = queries.slice(0, maxQueries);
      const cand = (key, url, label, extra = {}) => ({ key, provider: 'thunder', cid: '', gcid: '', url, ext: 'srt', name: `${label}.srt`, simpleName: label, label, durationSec: 68, languages: ['简体'], languageText: '简体', hashMatch: false, score: 100, query: queries[0], ...extra });
      if (joined.includes('dark knight') || joined.includes('黑暗骑士')) {
        return { queries: tried, candidates: [
          cand('b-accurate', `${base}/subs/accurate.srt`, '黑暗骑士 简体双语 精准', { languages: ['简体', '双语'], languageText: '简体/双语', hashMatch: true, score: 210 }),
          cand('b-shifted', `${base}/subs/shifted.srt`, '黑暗骑士 简体 偏移版', { score: 120 }),
        ] };
      }
      if (joined.includes('让子弹飞')) return { queries: tried, candidates: [cand('c-gbk', `${base}/subs/gbk.srt`, '让子弹飞 简体 SRT (GBK)', { score: 150 })] };
      if (joined.includes('盗梦空间')) return { queries: tried, candidates: [cand('a-accurate', `${base}/subs/accurate.srt`, '盗梦空间 简体双语 精准', { languages: ['简体', '双语'], languageText: '简体/双语', hashMatch: true, score: 220 })] };
      return { queries: tried, candidates: [] };
    },
  };
  const tmdbMock = {
    apiKey: '',
    get configured() { return Boolean(this.apiKey); },
    async search(q) { return [{ source: 'tmdb', id: '777', title: '测试新片 TMDB', subTitle: '', year: '2021', rating: 7.3, ratingCount: 300 }]; },
    async getDetail(id) {
      await sleep(20);
      return { source: 'tmdb', tmdbId: String(id), title: '测试新片 TMDB', originalTitle: 'Test New Film TMDB', year: '2021', rating: 7.3, ratingCount: 300, genres: ['剧情'], directors: ['T'], actors: ['A'], countries: ['美国'], durations: '101分钟', intro: 'TMDB 详情', aka: [], posterUrl: `${base}/poster.jpg`, detailUrl: `https://www.themoviedb.org/movie/${id}`, fetchedAt: new Date().toISOString() };
    },
    async downloadPoster(url, dest) {
      const buf = await fetchLocal(url);
      if (buf.length < 1000) throw new Error('poster too small');
      fs.writeFileSync(dest, buf);
      return dest;
    },
    async findMetadata(parsed, { extraQueries } = {}) {
      return {
        query: parsed.primaryQuery,
        confidence: 0.9,
        candidate: { titleSim: 0.9 },
        meta: { source: 'tmdb', tmdbId: '603', title: '黑客帝国', originalTitle: 'The Matrix', year: '1999', rating: 8.7, ratingCount: 20000, genres: ['科幻', '动作'], directors: ['沃卓斯基姐妹'], actors: ['基努·里维斯'], countries: ['美国'], durations: '136分钟', intro: 'TMDB 兜底匹配成功', aka: [], posterUrl: `${base}/poster.jpg`, detailUrl: 'https://www.themoviedb.org/movie/603', fetchedAt: new Date().toISOString() },
      };
    },
  };
  const imdbCalls = { searchCandidates: [], findMetadata: [], downloadPoster: [] };
  const IMDB_FIXTURES = [
    { id: 'tt10640346', title: 'Babylon', originalTitle: 'Babylon', year: 2022, cast: ['Brad Pitt', 'Margot Robbie'], posterUrl: `${base}/poster.jpg`, posterSmall: '', detailUrl: 'https://www.imdb.com/title/tt10640346/', rank: 10, qid: 'movie', score: 0.99, titleSim: 1, query: 'Babylon 2022', source: 'imdb', sourceLabel: 'IMDb' },
    { id: 'tt0105323', title: 'Scent of a Woman', originalTitle: 'Scent of a Woman', year: 1992, cast: ['Al Pacino', "Chris O'Donnell"], posterUrl: `${base}/poster.jpg`, posterSmall: '', detailUrl: 'https://www.imdb.com/title/tt0105323/', rank: 10, qid: 'movie', score: 0.99, titleSim: 1, query: 'Scent of a Woman 1992', source: 'imdb', sourceLabel: 'IMDb' },
  ];
  const imdbMock = {
    async searchCandidates(parsed) {
      imdbCalls.searchCandidates.push(parsed.cleanTitle);
      const q = `${parsed.cleanTitle || ''} ${(parsed.queries || []).join(' ')}`.toLowerCase();
      const hit = IMDB_FIXTURES.find((c) => q.includes(c.title.toLowerCase()));
      return { candidates: hit ? [{ ...hit }] : [], queries: parsed.queries || [], error: null };
    },
    async findMetadata(parsed, opts = {}) {
      imdbCalls.findMetadata.push(parsed.cleanTitle);
      const { candidates, queries } = await this.searchCandidates(parsed, opts);
      if (!candidates.length) return null;
      const best = candidates[0];
      return { meta: toImdbMeta(best, parsed), candidate: best, confidence: best.score, query: best.query || queries[0] || '' };
    },
    async downloadPoster(url, dest) {
      imdbCalls.downloadPoster.push(url);
      const buf = await fetchLocal(url);
      if (buf.length < 1000) throw new Error('poster too small');
      fs.writeFileSync(dest, buf);
      return dest;
    },
  };
  const assrtMock = {
    token: '',
    get configured() { return Boolean(this.token); },
    async search() { return { candidates: [], queries: [] }; },
  };
  const spawnCalls = [];
  const fakeSpawn = (cmd, args) => { spawnCalls.push({ cmd, args }); return { unref() {}, on() {}, kill() {} }; };
  const events = [];
  const emit = (type, payload) => { events.push({ type, payload }); if (events.length > 6000) events.splice(0, 2000); };

  const makeService = () => new LibraryService({
    dataDir, ffmpegPath: ffmpeg, minSizeBytes: 1024, platform: process.platform, emit,
    doubanMinIntervalMs: 0, thunderMinDelayMs: 0,
    douban: doubanMock, thunder: thunderMock, tmdb: tmdbMock, assrt: assrtMock, imdb: imdbMock, spawnImpl: fakeSpawn,
  });

  // NOTE: each service gets its own TMDB instance (Object.create inherits methods + dynamic `configured` getter)
  // so updateSettings({tmdbKey}) in one scenario never leaks into another.
  const makeSvcAt = (dd, extra = {}) => new LibraryService({
    dataDir: dd, ffmpegPath: ffmpeg, minSizeBytes: 1024, platform: process.platform, emit,
    doubanMinIntervalMs: 0, thunderMinDelayMs: 0,
    douban: doubanMock, thunder: thunderMock, tmdb: Object.create(tmdbMock), assrt: assrtMock, imdb: imdbMock, spawnImpl: fakeSpawn,
    ...extra,
  }).init();

  try {
    // ================================================================ 1. init / config
    t.section('初始化与设置：配置、密钥不回显、目录校验');
    const svc1 = makeService().init();
    const cfg0 = svc1.getConfig();
    t.eq(cfg0.folders.length, 0, '初始无片库目录');
    t.eq(cfg0.ffmpegFound, true, 'ffmpeg 可执行文件已定位');
    t.ok(cfg0.ffmpegPath.startsWith(ROOT), 'ffmpeg 路径来自项目 resources/bin', path.relative(ROOT, cfg0.ffmpegPath));
    t.eq(cfg0.minSizeBytes, 1024, 'minSizeBytes 生效（测试用小阈值）');
    t.eq(cfg0.tmdbKeySet, false, 'TMDB 默认未配置');
    t.eq(cfg0.assrtTokenSet, false, 'ASSRT 默认未配置');
    let err0 = null; try { await svc1.scanStart(); } catch (e) { err0 = e.message; }
    t.ok(err0 && err0.includes('还没有添加片子目录'), '无目录时扫描给出中文提示', err0);
    let err1 = null; try { svc1.addFolder(path.join(tmp, 'nope')); } catch (e) { err1 = e.message; }
    t.ok(err1 && err1.includes('目录不存在'), '添加不存在目录报错', err1);
    let err2 = null; try { svc1.addFolder(path.join(mediaDir, 'readme.txt')); } catch (e) { err2 = e.message; }
    t.ok(err2 && err2.includes('不是文件夹'), '添加文件而非目录报错', err2);
    const cfg1 = svc1.addFolder(mediaDir);
    t.eq(cfg1.folders.length, 1, '添加片库目录成功');
    t.eq(cfg1.folders[0].path, mediaDir, '目录路径已规范化保存');
    t.ok(!JSON.stringify(svc1.getConfig()).includes('tmdbKey"'), '公共配置不含 tmdbKey 原文字段');

    // ================================================================ 2. scan
    t.section('扫描：过滤、暂停、重启恢复、断点续传');
    const j0 = await svc1.scanStart();
    t.eq(j0.total, 5, '枚举命中 5 个视频（忽略 SAMPLE / trailer / 小于阈值 / txt）');
    t.eq(j0.files, undefined, '对外任务对象不暴露内部文件列表');
    const jp = svc1.scanPause();
    t.eq(jp.status, 'paused', '扫描可暂停');
    t.ok(fs.existsSync(path.join(dataDir, 'scan-job.json')), '暂停状态落盘 scan-job.json');
    await sleep(350);
    const s1 = svc1.getJobsStatus().scan;
    t.eq(s1.status, 'paused', '暂停后保持在 paused');
    t.eq(s1.processed, 1, '暂停后只完成当前 1 个文件', `processed=${s1.processed}/${s1.total}`);
    svc1.shutdown();
    await sleep(220);

    const svc2 = makeService().init();
    const s2 = svc2.getJobsStatus().scan;
    t.eq(s2.status, 'paused', '重启新实例后扫描任务恢复为 paused');
    t.eq(s2.paused, true, '恢复的任务保持 paused 标志');
    t.eq(s2.processed, 1, '重启后进度从断点继续（N/总数保留）', `${s2.processed}/${s2.total}`);
    const r2 = svc2.scanResume();
    t.eq(r2.status, 'running', '断点续传开始');
    const doneScan = await svc2.waitScanDone();
    t.eq(doneScan.status, 'done', '续传后扫描完成');
    t.eq(doneScan.total, 5, '总数 5');
    t.eq(doneScan.processed, 5, '全部处理完（5/5）');
    t.eq(doneScan.failed, 0, '无失败');
    t.eq(doneScan.skipped, 0, '重启续传从断点之后继续，不重复处理已完成文件');
    t.eq(doneScan.added, 5, '续传补完其余 4 部 + 断点前已入库 1 部 = 5');
    t.eq(doneScan.updated, 0, '续传无内容更新');
    t.eq(doneScan.added + doneScan.updated + doneScan.skipped, 5, '新增 + 更新 + 跳过 = 5，计数与总数一致', `add=${doneScan.added} upd=${doneScan.updated} skip=${doneScan.skipped}`);
    t.ok(!fs.existsSync(path.join(dataDir, 'scan-job.json')), '完成后清理 scan-job.json');
    let movies = svc2.listMovies();
    t.eq(movies.length, 5, '片库收录 5 部影片');
    const byName = (n) => movies.find((m) => m.filename === n);
    const A = byName(path.basename(V.A)); const B = byName(path.basename(V.B)); const C = byName(path.basename(V.C));
    const D = byName(path.basename(V.D)); const E = byName(path.basename(V.E));
    t.ok(A && B && C && D && E, '5 部影片均按原始文件名收录');
    t.eq(A.filename, '盗梦空间.Inception.2010.1080p.BluRay.x264.mp4', '保留原始文件名');
    t.eq(A.parsed.cleanTitle, '盗梦空间 Inception', '清洗中英文混合片名');
    t.eq(A.parsed.year, '2010', '提取年份');
    t.eq(B.parsed.cleanTitle, 'The Dark Knight', '英文片名清洗');
    t.ok(B.dir === subDir, '递归扫描子目录');
    t.ok(A.durationSec > 67.8 && A.durationSec < 68.2, 'ffmpeg 取精确时长 ≈ 68s', A.durationSec);
    t.eq(A.width, 320, '记录分辨率宽度 320');
    t.eq(A.height, 180, '记录分辨率高度 180');
    t.eq(A.videoCodec, 'h264', '记录视频编码 h264');
    t.eq(A.audioCodec, 'aac', '记录音频编码 aac');
    t.eq(A.scanError, null, '探测无错误');
    t.eq(A.status, 'scanned', '新片状态 scanned');
    t.eq(A.sub.status, 'unchecked', '发现本地字幕状态 unchecked');
    t.eq(A.sub.source, 'local', '本地字幕来源 local');
    t.eq(A.sub.activePath, SUB.A_zh, '同名多字幕优先简体 zh（忽略 en 干扰项）');
    t.eq(B.sub.activePath, SUB.B, '识别无语言标签的同名外挂字幕');
    t.eq(D.sub.status, 'none', '无字幕影片标记 none');
    t.eq(D.sub.activePath, null, '无字幕影片 activePath 为空');
    t.ok(!movies.some((m) => /sample|trailer|超小文件|readme/i.test(m.filename)), 'SAMPLE / trailer / 小于阈值的文件未入库');

    t.section('扫描：增量、文件更新、新增与删除');
    await svc2.scanStart(); const inc = await svc2.waitScanDone();
    t.eq(inc.status, 'done', '二次扫描完成');
    t.eq(inc.added, 0, '增量：无新增');
    t.eq(inc.updated, 0, '增量：无更新');
    t.eq(inc.skipped, 5, '增量：5 部全部跳过');
    t.eq(inc.processed, 5, '增量进度 5/5');
    fs.appendFileSync(V.B, Buffer.alloc(2048, 0));
    await svc2.scanStart(); const jUp = await svc2.waitScanDone();
    t.eq(jUp.updated, 1, '文件大小变化 → 更新 1 部');
    t.eq(jUp.skipped, 4, '其余 4 部跳过');
    t.eq(svc2.getMovie(B.id).size, fs.statSync(V.B).size, '更新记录文件大小');
    const F = path.join(mediaDir, 'Parasite.2019.1080p.mp4');
    fs.copyFileSync(SYNTH, F);
    await svc2.scanStart(); const jAdd = await svc2.waitScanDone();
    t.eq(jAdd.added, 1, '新增文件 → added 1');
    t.eq(jAdd.skipped, 5, '既有 5 部跳过');
    t.eq(svc2.listMovies().length, 6, '片库 6 部');
    fs.unlinkSync(F);
    await svc2.scanStart(); const jDel = await svc2.waitScanDone();
    t.eq(jDel.removed, 1, '磁盘文件消失 → 记录被清理 removed 1');
    t.eq(svc2.listMovies().length, 5, '片库回到 5 部');
    movies = svc2.listMovies();
    t.eq(B.sub.status, 'unchecked', '影片文件更新后字幕状态重置为待检查');

    // ================================================================ 3. scrape
    t.section('刮削：自动匹配、海报缓存、低分待人工确认');
    svc2.scrapeStart({}); const sj = await svc2.waitScrapeDone();
    t.eq(sj.status, 'done', '刮削任务完成');
    t.eq(sj.total, 5, '队列 5 部');
    t.eq(sj.processed, 5, '进度 5/5');
    t.eq(sj.succeeded, 4, '成功 4 部');
    t.eq(sj.failed, 1, '失败 1 部（低分不自动接受）');
    const mA = svc2.getMovie(A.id); const mB = svc2.getMovie(B.id); const mC = svc2.getMovie(C.id);
    const mD = svc2.getMovie(D.id); const mE = svc2.getMovie(E.id);
    t.eq(mA.status, 'ready', 'A 刮削就绪');
    t.eq(mA.meta.title, '盗梦空间', 'A 中文片名');
    t.eq(mA.meta.originalTitle, 'Inception', 'A 原始片名');
    t.eq(mA.meta.year, '2010', 'A 年份');
    t.eq(mA.meta.rating, 9.4, 'A 评分');
    t.eq(mA.meta.ratingCount, 2376347, 'A 评价人数');
    t.ok(Array.isArray(mA.meta.genres) && mA.meta.genres.includes('科幻'), 'A 类型含科幻');
    t.eq(mA.meta.posterFile, `covers/${A.id}.jpg`, 'A 海报路径 covers/<id>.jpg');
    const coverA = path.join(dataDir, 'covers', `${A.id}.jpg`);
    t.ok(fs.existsSync(coverA) && fs.statSync(coverA).size === posterBuf.length, 'A 海报已落盘本地缓存', fs.existsSync(coverA) ? fs.statSync(coverA).size : 'missing');
    t.eq(fs.readFileSync(coverA).subarray(0, 3).toString('hex'), 'ffd8ff', 'A 海报为 JPEG 魔数 ffd8ff');
    t.eq(mA.meta.matchedBy, 'douban', 'A 来源 douban');
    t.ok(mA.meta.confidence >= 0.42, 'A 置信度达标', mA.meta.confidence);
    t.eq(mA.error, null, 'A 无错误');
    t.eq(mB.meta.title, '蝙蝠侠：黑暗骑士', 'B 命中 The Dark Knight 中文名');
    t.ok(fs.existsSync(path.join(dataDir, 'covers', `${B.id}.jpg`)), 'B 海报已缓存');
    t.eq(mC.meta.title, '让子弹飞', 'C 刮削片名');
    t.eq(mD.meta.title, '流浪地球', 'D 刮削片名');
    t.ok(fs.existsSync(path.join(dataDir, 'covers', `${D.id}.jpg`)), 'D 海报已缓存');
    t.eq(mE.status, 'needs_review', 'E 低分候选 → 待人工确认 needs_review');
    t.eq(mE.meta, null, 'E 不保存低分自动结果');
    t.ok(mE.error && mE.error.includes('匹配度过低'), 'E 记录匹配度过低原因', mE.error);
    const libOnDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'library.json'), 'utf8'));
    t.eq(libOnDisk.movies[A.id].meta.title, '盗梦空间', 'library.json 原子落盘包含元数据');

    t.section('刮削：队列暂停与继续（强制重刮）');
    const sjf = svc2.scrapeStart({ force: true });
    t.eq(sjf.total, 5, '强制重刮队列 5 部');
    const sjp = svc2.scrapePause();
    t.eq(sjp.status, 'paused', '刮削队列可暂停');
    await sleep(350);
    const sp = svc2.getJobsStatus().scrape;
    t.eq(sp.status, 'paused', '刮削保持 paused');
    t.ok(sp.processed <= 1 && sp.processed < sp.total, '暂停时进度保留在中间状态', `${sp.processed}/${sp.total}`);
    svc2.scrapeResume();
    const sjr = await svc2.waitScrapeDone();
    t.eq(sjr.status, 'done', '继续后刮削完成');
    t.eq(sjr.processed, 5, '继续后进度 5/5');
    t.eq(sjr.succeeded, 4, '强制重刮成功 4 部');
    t.eq(sjr.failed, 1, '强制重刮失败 1 部');

    // ================================================================ 4. subtitles
    t.section('字幕检索：CID 传给迅雷接口、候选排序与保存');
    const cidA = await computeCid(V.A); const cidB = await computeCid(V.B); const cidC = await computeCid(V.C);
    const sA = await svc2.searchSubtitles(A.id);
    t.eq(sA.candidates.length, 1, 'A 得到 1 条候选');
    t.eq(sA.info.provider, 'thunder', 'A 候选来源 thunder');
    t.eq(sA.info.localCid, cidA, 'A 本地 CID 与真实文件 CID 一致');
    t.ok(/^[0-9A-F]{40}$/.test(sA.info.localCid), 'A CID 为 40 位大写十六进制');
    t.eq(thunderCalls[thunderCalls.length - 1].localCid, cidA, '调用迅雷检索时传入本地 CID');
    t.ok(thunderCalls[thunderCalls.length - 1].queries.includes('盗梦空间'), '检索词包含清洗后的中文片名');
    t.near(thunderCalls[thunderCalls.length - 1].durationSec, 68, 0.3, '检索传入视频时长', 's');
    t.eq(svc2.getMovie(A.id).sub.candidates.length, 1, '候选保存到影片 sub.candidates');
    const sB = await svc2.searchSubtitles(B.id);
    t.eq(sB.candidates.map((c) => c.key).join(','), 'b-accurate,b-shifted', 'B 候选按 hashMatch 排序');
    t.eq(sB.candidates[0].hashMatch, true, 'B 首条候选标记本地 CID 精确匹配');
    t.eq(sB.info.localCid, cidB, 'B 本地 CID 正确');
    const sC = await svc2.searchSubtitles(C.id);
    t.eq(sC.candidates.length, 1, 'C 得到 1 条候选');
    t.eq(sC.candidates[0].key, 'c-gbk', 'C 候选 key 正确');
    t.eq(sC.info.localCid, cidC, 'C 本地 CID 正确');
    let errBad = null; try { await svc2.subtitleApply(B.id, 'no-such-key'); } catch (e) { errBad = e.message; }
    t.ok(errBad && errBad.includes('候选字幕不存在'), '应用不存在候选时报错', errBad);

    t.section('字幕下载与编码：GBK → UTF-8、同名 .bak 备份、VTT');
    const cRes = await svc2.subtitleApply(C.id, 'c-gbk', { alignAfter: true });
    const subC = cRes.sub;
    t.eq(subC.activePath, SUB.C_old, '下载后写入同目录同名 .zh.srt');
    t.eq(subC.storage, 'video-dir', '字幕存储于视频目录');
    t.ok(['gb18030', 'gbk'].includes(subC.downloadedEncoding), '下载检测到 GBK/GB18030 编码', subC.downloadedEncoding);
    t.eq(subC.encoding, 'utf-8', '写入后编码标记 utf-8');
    t.ok(subC.backupPath && fs.existsSync(subC.backupPath) && subC.backupPath.endsWith('.bak'), '已有同名文件先备份 .bak', subC.backupPath ? path.basename(subC.backupPath) : '');
    t.eq(fs.readFileSync(subC.backupPath, 'utf8'), OLD_SUB, '.bak 保留旧字幕原始内容');
    const cBytes = fs.readFileSync(subC.activePath);
    const cText = cBytes.toString('utf8');
    t.ok(!cText.includes('�'), '写入文件是合法 UTF-8（无替换字符）');
    t.ok(cText.includes('这是简体中文字幕，测试GBK编码。'), 'GBK 中文正确转码为 UTF-8');
    t.ok(cText.includes('第二句对白：你好，世界！'), '第二句中文正确');
    t.eq(detectAndDecode(cBytes).encoding, 'utf-8', '复检写入文件编码为 utf-8');
    t.eq(subC.cuesCount, 3, '解析出 3 条对白');
    t.eq(subC.candidateKey, 'c-gbk', '记录所用候选 key');
    t.eq(subC.source, 'thunder', '记录候选来源 thunder');
    t.eq(subC.hashMatch, false, '非 CID 匹配候选 hashMatch=false');
    t.eq(subC.status, 'mismatch', '不相关 GBK 字幕对轴后判为 mismatch（🔴）');
    t.ok(String(subC.summary).startsWith('🔴'), '不匹配摘要以 🔴 开头', subC.summary);
    t.ok(/utf-8/i.test(subC.logs.map((l) => l.message).join(' ')), '日志含编码转换记录');
    t.ok(httpRequests.some((r) => r.url === '/subs/gbk.srt' && /Mozilla/i.test(r.ua)), '真实 HTTP 下载字幕（本地服务器记录到请求）');
    const vttC = await svc2.getVtt(C.id);
    t.ok(vttC.startsWith('WEBVTT'), '内置预览 VTT 以 WEBVTT 开头');
    t.ok(vttC.includes('这是简体中文字幕'), 'VTT 含中文字幕文本');
    t.ok(vttC.includes('-->'), 'VTT 含时间轴');

    t.section('缺字幕影片：无候选 → ⚪，提示 SubHD');
    const dAl = await svc2.alignMovie(D.id);
    t.eq(dAl.sub.status, 'none', 'D 无字幕且无候选 → none');
    t.ok(String(dAl.sub.summary).includes('缺字幕') && String(dAl.sub.summary).includes('SubHD'), 'D 摘要 ⚪ 缺字幕并提示 SubHD', dAl.sub.summary);
    t.eq((dAl.sub.candidates || []).length, 0, 'D 候选列表为空');

    // ================================================================ 5. align
    t.section('对轴 ① 准确字幕 → 🟢 已对齐（不改写文件）');
    const aBefore = fs.readFileSync(SUB.A_zh);
    const rA = await svc2.alignMovie(A.id);
    t.eq(rA.sub.status, 'aligned', 'A 准确字幕 → aligned');
    t.ok(String(rA.sub.summary).startsWith('🟢'), 'A 摘要以 🟢 开头', rA.sub.summary);
    t.ok(Math.abs(rA.sub.offsetSec) <= 0.35, 'A |offset| ≤ 0.35s', `${rA.sub.offsetSec}s`);
    t.ok(rA.sub.score >= 0.18, 'A 相关度达标', rA.sub.score);
    t.eq(rA.sub.driftDetected, false, 'A 无漂移');
    t.eq(rA.sub.origBackupPath, null, 'A 未改写 → 不产生 .orig.bak');
    t.ok(fs.readFileSync(SUB.A_zh).equals(aBefore), 'A 字幕文件字节完全未变');
    t.eq(rA.sub.cuesCount, 15, 'A 对白 15 条');
    t.eq(rA.sub.logs[0].status, 'aligned', 'A 日志记录 aligned');
    const evA = { status: rA.sub.status, offsetSec: rA.sub.offsetSec, score: rA.sub.score, driftDetected: rA.sub.driftDetected };

    t.section('对轴 ② 字幕滞后 +4.5s → 🟡 已校准，自动重写并留 .orig.bak');
    const bBefore = fs.readFileSync(SUB.B);
    const rB = await svc2.alignMovie(B.id);
    t.eq(rB.sub.status, 'calibrated', 'B +4.5s → calibrated');
    t.ok(String(rB.sub.summary).startsWith('🟡'), 'B 摘要以 🟡 开头', rB.sub.summary);
    t.near(rB.sub.offsetSec, -4.5, 0.35, 'B 计算偏移 ≈ -4.5s', 's');
    t.eq(rB.sub.driftDetected, false, 'B 纯偏移不误报漂移');
    t.eq(rB.sub.scale, 1, 'B 不缩放');
    t.eq(rB.sub.origBackupPath, `${SUB.B}.orig.bak`, 'B 原始字幕备份路径 .orig.bak');
    t.ok(fs.existsSync(rB.sub.origBackupPath) && fs.readFileSync(rB.sub.origBackupPath).equals(bBefore), '.orig.bak 保留原始字节');
    const bAfterText = fs.readFileSync(SUB.B, 'utf8');
    const bParsed = parseSubtitle(bAfterText, 'srt');
    t.eq(bParsed.cues.length, 15, 'B 重写后仍 15 条对白');
    const bErr = maxCueErr(bParsed.cues, baseCues);
    t.ok(bErr < 350, 'B 重写后时间戳相对真实对白误差 < 0.35s', `maxErr=${bErr}ms`);
    t.eq(rB.sub.encoding, 'utf-8', 'B 重写文件为 UTF-8');
    t.eq(rB.sub.manualOffsetSec, 0, 'B 手动微调累计为 0');
    t.ok(/重写|校准/.test(rB.sub.summary), 'B 摘要注明偏移/已校准', rB.sub.summary);
    t.eq(rB.sub.logs[0].status, 'calibrated', 'B 日志记录 calibrated');
    const evB = { status: rB.sub.status, offsetSec: rB.sub.offsetSec, scale: rB.sub.scale, driftDetected: rB.sub.driftDetected, summary: rB.sub.summary };

    t.section('手动微调 ±0.5 / ±0.1s 与一键还原');
    const m1 = await svc2.subtitleManualShift(B.id, 0.5);
    const p1 = parseSubtitle(fs.readFileSync(SUB.B, 'utf8'), 'srt').cues;
    const e1 = maxCueErr(p1, shift(baseCues, 500));
    t.ok(e1 <= 20, '手动 +0.5s：全部时间戳后移 500ms', `maxErr=${e1}ms`);
    t.eq(m1.sub.status, 'calibrated', '手动微调后状态 calibrated（🟡）');
    t.near(m1.sub.manualOffsetSec, 0.5, 1e-6, '累计手动偏移 0.5s', 's');
    t.ok(String(m1.sub.summary).includes('手动微调'), '摘要注明手动微调', m1.sub.summary);
    t.ok(fs.readFileSync(m1.sub.origBackupPath).equals(bBefore), '.orig.bak 始终保留最初原始字幕');
    const m2 = await svc2.subtitleManualShift(B.id, -0.1);
    const p2 = parseSubtitle(fs.readFileSync(SUB.B, 'utf8'), 'srt').cues;
    t.ok(maxCueErr(p2, shift(baseCues, 400)) <= 20, '-0.1s：时间戳相对基准 +400ms', `maxErr=${maxCueErr(p2, shift(baseCues, 400))}ms`);
    t.near(m2.sub.manualOffsetSec, 0.4, 1e-6, '累计手动偏移 0.4s', 's');
    const rBrest = await svc2.subtitleRestore(B.id);
    t.eq(rBrest.sub.status, 'unchecked', '一键还原后状态 unchecked');
    t.eq(rBrest.sub.manualOffsetSec, 0, '还原后手动偏移归零');
    t.ok(fs.readFileSync(SUB.B).equals(bBefore), '还原后字幕文件与最初原始字节完全一致');
    t.ok(String(rBrest.sub.summary).includes('已还原'), '还原摘要含已还原', rBrest.sub.summary);
    const rB2 = await svc2.alignMovie(B.id);
    t.eq(rB2.sub.status, 'calibrated', '还原后重新检查再次校准为 calibrated');
    t.ok(fs.readFileSync(rB2.sub.origBackupPath).equals(bBefore), '再次校准不会覆盖最初的 .orig.bak');

    t.section('候选切换「换下一条并自动校准」');
    const bLocalCalibrated = fs.readFileSync(SUB.B);
    const accRes = await svc2.subtitleApply(B.id, 'b-accurate', { alignAfter: true });
    const zhB = `${V.B.slice(0, -4)}.zh.srt`;
    t.eq(accRes.sub.activePath, zhB, '换源后写入同目录 <视频名>.zh.srt');
    t.eq(accRes.sub.candidateKey, 'b-accurate', '记录候选 key b-accurate');
    t.eq(accRes.sub.hashMatch, true, 'CID 精确匹配候选 hashMatch=true');
    t.eq(accRes.sub.status, 'aligned', '换到准确字幕 → 🟢 aligned');
    t.ok(String(accRes.sub.summary).startsWith('🟢'), '摘要以 🟢 开头', accRes.sub.summary);
    t.ok(/CID/.test(accRes.sub.logs.map((l) => l.message).join(' ')), '日志注明本地 CID 精确匹配');
    t.ok(fs.readFileSync(SUB.B).equals(bLocalCalibrated), '换源不会改动原本地 .srt 文件');
    t.eq(parseSubtitle(fs.readFileSync(zhB, 'utf8'), 'srt').cues.length, 15, '新 .zh.srt 解析 15 条对白');
    t.ok(fs.readFileSync(zhB).equals(accurateSrtBuf), '准确候选按 UTF-8 原样写入（未改写时间轴）');
    const accBytesBefore = fs.readFileSync(zhB);
    const shRes = await svc2.subtitleApply(B.id, 'b-shifted', { alignAfter: true });
    const shSub = shRes.sub;
    t.eq(shSub.candidateKey, 'b-shifted', '换下一条候选 b-shifted');
    t.ok(shSub.backupPath && fs.existsSync(shSub.backupPath), '换源前旧 .zh.srt 已备份 .bak', shSub.backupPath ? path.basename(shSub.backupPath) : '');
    t.ok(fs.readFileSync(shSub.backupPath).equals(accBytesBefore), '旧字幕备份内容与上一条一致');
    t.eq(shSub.status, 'calibrated', '偏移候选自动校准 → 🟡 calibrated');
    t.ok(String(shSub.summary).startsWith('🟡'), '摘要以 🟡 开头', shSub.summary);
    t.near(shSub.offsetSec, -4.5, 0.35, '偏移 ≈ -4.5s', 's');
    t.eq(shSub.origBackupPath, `${zhB}.orig.bak`, '新候选 .orig.bak 备份路径');
    t.ok(fs.readFileSync(shSub.origBackupPath).equals(shiftedSrtBuf), '.orig.bak 是换源前下载的偏移原稿');
    const shErr = maxCueErr(parseSubtitle(fs.readFileSync(zhB, 'utf8'), 'srt').cues, baseCues);
    t.ok(shErr < 350, '自动校准重写后误差 < 0.35s', `maxErr=${shErr}ms`);
    t.ok(/重写/.test(shSub.logs.map((l) => l.message).join(' ')), '日志注明已重写时间轴并保留 .orig.bak');
    t.ok(/偏移|校准/.test(shSub.summary), '摘要注明偏移与校准', shSub.summary);
    const shRestore = await svc2.subtitleRestore(B.id);
    t.ok(fs.readFileSync(zhB).equals(shiftedSrtBuf), '还原后 .zh.srt 回到偏移原稿字节');
    t.eq(shRestore.sub.status, 'unchecked', '还原后状态 unchecked');
    const accAgain = await svc2.subtitleApply(B.id, 'b-accurate', { alignAfter: true });
    t.eq(accAgain.sub.status, 'aligned', '再换回准确候选 → 🟢 aligned');
    t.ok(accAgain.sub.backupPath && fs.existsSync(accAgain.sub.backupPath), '同路径再次换源生成不覆盖旧备份的 .bak', accAgain.sub.backupPath ? path.basename(accAgain.sub.backupPath) : '');
    t.eq(accAgain.sub.candidateKey, 'b-accurate', '候选 key 更新');
    t.eq(accAgain.sub.origBackupPath, null, '新下载准确候选无历史改写备份');

    t.section('对轴 ③ 帧率漂移 25fps 字幕用于 23.976fps 视频 → 🟡 已校准');
    fs.writeFileSync(SUB.A_zh, driftedSrtBuf);
    const rA3 = await svc2.alignMovie(A.id);
    t.eq(rA3.sub.status, 'calibrated', 'A 漂移字幕 → calibrated');
    t.eq(rA3.sub.driftDetected, true, '检测到帧率漂移 driftDetected=true');
    t.ok(Math.abs(rA3.sub.scale - DRIFT_SCALE) < 0.001, '选用帧率比 25/23.976 ≈ 1.042709', `scale=${rA3.sub.scale}`);
    t.ok(/23\.976/.test(String(rA3.sub.scaleLabel)), '标注帧率换算方向含 23.976', rA3.sub.scaleLabel);
    t.ok(/23\.976|帧率/.test(String(rA3.sub.summary)), '摘要注明帧率校正', rA3.sub.summary);
    t.ok(String(rA3.sub.summary).startsWith('🟡'), '漂移摘要以 🟡 开头');
    t.ok(Math.abs(rA3.sub.offsetSec) <= 0.35, '换算后剩余偏移 ≤ 0.35s', `${rA3.sub.offsetSec}s`);
    t.eq(rA3.sub.origBackupPath, `${SUB.A_zh}.orig.bak`, '漂移校准同样生成 .orig.bak');
    t.ok(fs.readFileSync(rA3.sub.origBackupPath).equals(driftedSrtBuf), '.orig.bak 保留漂移原稿');
    const a3Err = maxCueErr(parseSubtitle(fs.readFileSync(SUB.A_zh, 'utf8'), 'srt').cues, baseCues);
    t.ok(a3Err < 500, '漂移校准重写后误差 < 0.5s', `maxErr=${a3Err}ms`);
    t.eq(rA3.sub.encoding, 'utf-8', '漂移校准后文件为 UTF-8');
    const evDrift = { status: rA3.sub.status, scale: rA3.sub.scale, scaleLabel: rA3.sub.scaleLabel, offsetSec: rA3.sub.offsetSec, driftDetected: rA3.sub.driftDetected, summary: rA3.sub.summary };
    const rA3rest = await svc2.subtitleRestore(A.id);
    t.ok(fs.readFileSync(SUB.A_zh).equals(driftedSrtBuf), 'A 还原回漂移原稿');
    t.eq(rA3rest.sub.status, 'unchecked', 'A 还原后 unchecked');
    fs.writeFileSync(SUB.A_zh, accurateSrtBuf);
    const rA4 = await svc2.alignMovie(A.id);
    t.eq(rA4.sub.status, 'aligned', 'A 换回准确字幕重新检查 → 🟢 aligned');
    t.ok(fs.readFileSync(SUB.A_zh).equals(accurateSrtBuf), 'A 准确字幕文件未被改动');

    t.section('对轴 ④ 不相关假字幕 → 🔴 疑似不匹配，建议换源（原文件不动）');
    const fakeCues = [];
    let seed = 987654321; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    let tt = 0.8 + rnd() * 1.5;
    while (tt < 63) { const len = 0.8 + rnd() * 3.2; fakeCues.push({ startMs: Math.round(tt * 1000), endMs: Math.round((tt + len) * 1000), text: 'fake subtitle' }); tt += len + 0.4 + rnd() * 2.2; }
    const fakeSrtBuf = Buffer.from(cuesToSrt(fakeCues), 'utf8');
    fs.writeFileSync(SUB.A_zh, fakeSrtBuf);
    const rAf = await svc2.alignMovie(A.id);
    t.eq(rAf.sub.status, 'mismatch', 'A 假字幕 → mismatch');
    t.ok(String(rAf.sub.summary).startsWith('🔴'), '假字幕摘要以 🔴 开头', rAf.sub.summary);
    t.ok(String(rAf.sub.summary).includes('换源'), '假字幕摘要建议换源');
    t.ok(Array.isArray(rAf.sub.reasons) && rAf.sub.reasons.length > 0, '给出不匹配原因', (rAf.sub.reasons || []).join('；'));
    t.ok(fs.readFileSync(SUB.A_zh).equals(fakeSrtBuf), '假字幕文件未被改写（字节一致）');
    t.ok(!fs.existsSync(`${SUB.A_zh}.orig.bak`) || fs.readFileSync(`${SUB.A_zh}.orig.bak`).equals(driftedSrtBuf), 'mismatch 不产生新的 .orig.bak');
    const evFake = { status: rAf.sub.status, reasons: (rAf.sub.reasons || []).slice(), summary: rAf.sub.summary };
    fs.writeFileSync(SUB.A_zh, accurateSrtBuf);
    const rA5 = await svc2.alignMovie(A.id);
    t.eq(rA5.sub.status, 'aligned', 'A 恢复准确字幕 → 🟢 aligned');

    t.section('批量「一键检查/校准全部字幕」：暂停、继续、统计');
    const aj = svc2.alignAllStart();
    t.eq(aj.total, 5, '批量队列 5 部');
    const ajp = svc2.alignAllPause();
    t.eq(ajp.status, 'paused', '批量对轴可暂停');
    await sleep(300);
    const ap = svc2.getJobsStatus().align;
    t.eq(ap.status, 'paused', '批量对轴保持 paused');
    t.ok(ap.processed <= 1 && ap.processed < ap.total, '批量暂停时进度保留', `${ap.processed}/${ap.total}`);
    svc2.alignAllResume();
    const ajd = await svc2.waitAlignDone();
    t.eq(ajd.status, 'done', '批量对轴完成');
    t.eq(ajd.total, 5, '批量总数 5');
    t.eq(ajd.processed, 5, '批量进度 5/5');
    t.eq(ajd.aligned, 2, '批量统计 🟢 aligned = 2（A、B）', `aligned=${ajd.aligned}`);
    t.eq(ajd.calibrated, 0, '批量统计 🟡 calibrated = 0', `calibrated=${ajd.calibrated}`);
    t.eq(ajd.mismatch, 1, '批量统计 🔴 mismatch = 1（C）', `mismatch=${ajd.mismatch}`);
    t.eq(ajd.none, 2, '批量统计 ⚪ none = 2（D、E）', `none=${ajd.none}`);
    t.eq(ajd.failed, 0, '批量对轴无异常失败');
    t.ok(!fs.existsSync(path.join(dataDir, 'align-job.json')), '完成后清理 align-job.json');
    const finalStatuses = svc2.listMovies().map((m) => `${m.filename.split('.')[0]}:${m.sub.status}`).sort().join(' ');
    console.log('  final sub statuses:', finalStatuses);

    // ================================================================ 6. rematch / tmdb / settings
    t.section('重新匹配（人工纠偏）与 TMDB 兜底');
    const pubT = svc2.updateSettings({ tmdbKey: TMDB_KEY });
    t.eq(pubT.tmdbKeySet, true, '保存 TMDB Key 后仅回显 tmdbKeySet=true');
    t.ok(!JSON.stringify(pubT).includes(TMDB_KEY), '公共配置不回显 TMDB Key 原文');
    t.ok(!JSON.stringify(svc2.getConfig()).includes(TMDB_KEY), 'getConfig 不回显 TMDB Key 原文');
    t.eq(tmdbMock.configured, true, 'TMDB 客户端进入可用状态');
    const rem = await svc2.rematchSearch(E.id, '测试新片');
    t.eq(rem.length, 2, '重新匹配聚合豆瓣 + TMDB 候选');
    t.eq(rem.filter((c) => c.source === 'douban')[0].sourceLabel, '豆瓣', '豆瓣候选带 sourceLabel 豆瓣');
    t.eq(rem.filter((c) => c.source === 'tmdb')[0].sourceLabel, 'TMDB', 'TMDB 候选带 sourceLabel TMDB');
    t.eq(doubanCalls.rematchSearch[doubanCalls.rematchSearch.length - 1], '测试新片', '实时检索使用用户输入关键词');
    const remA = await svc2.rematchApply(E.id, { source: 'douban', id: '999', title: '测试新片' });
    t.eq(remA.meta.title, '测试新片', 'rematchApply 更新标题');
    t.eq(remA.meta.manual, true, '人工纠偏标记 manual=true');
    t.eq(remA.meta.confidence, 1, '人工纠偏置信度 1');
    t.eq(remA.status, 'ready', 'rematch 后状态 ready');
    t.eq(remA.meta.posterFile, `covers/${E.id}.jpg`, 'rematch 后海报缓存路径');
    t.ok(fs.existsSync(path.join(dataDir, 'covers', `${E.id}.jpg`)), 'rematch 海报落盘');
    t.eq(doubanCalls.getDetail[doubanCalls.getDetail.length - 1].useCache, false, 'rematchApply 强制拉取最新详情（不走缓存）');
    svc2.scrapeStart({}); const sj2 = await svc2.waitScrapeDone();
    t.eq(sj2.status, 'done', '全部有资料后再刮削直接完成');
    t.eq(sj2.total, 0, '待刮削队列为空');
    t.ok(String(sj2.message).includes('所有影片均已有海报与资料'), '空队列给出中文提示', sj2.message);
    const remT = await svc2.rematchApply(E.id, { source: 'tmdb', id: '777', title: '测试新片 TMDB' });
    t.eq(remT.meta.matchedBy, 'tmdb', 'rematchApply 支持 TMDB 候选');
    t.eq(remT.meta.title, '测试新片 TMDB', 'TMDB 详情标题');
    t.eq(remT.meta.manual, true, 'TMDB 人工纠偏 manual=true');

    // TMDB fallback during auto scrape: new movie whose douban candidates are low-score → tmdb.findMetadata
    const G = path.join(mediaDir, 'Matrix.1999.1080p.mp4');
    fs.copyFileSync(SYNTH, G);
    await svc2.scanStart(); await svc2.waitScanDone();
    const mG = svc2.listMovies().find((m) => m.filename === 'Matrix.1999.1080p.mp4');
    t.ok(Boolean(mG), '新增 Matrix.1999 已入库');
    svc2.scrapeStart({ ids: [mG.id] }); const gj = await svc2.waitScrapeDone();
    t.eq(gj.succeeded, 1, '豆瓣低分时自动降级 TMDB 兜底成功');
    const mG2 = svc2.getMovie(mG.id);
    t.eq(mG2.meta.matchedBy, 'tmdb', '兜底来源标记 tmdb');
    t.eq(mG2.meta.title, '黑客帝国', 'TMDB 兜底片名');
    t.ok(fs.existsSync(path.join(dataDir, 'covers', `${mG.id}.jpg`)), 'TMDB 海报已缓存');
    // clean up G so later counts stay 5
    fs.unlinkSync(G);
    await svc2.scanStart(); await svc2.waitScanDone();
    t.eq(svc2.listMovies().length, 5, '清理 G 后片库回到 5 部');

    t.section('设置：ASSRT Token 与密钥清除');
    const pubA = svc2.updateSettings({ assrtToken: ASSRT_TOKEN });
    t.eq(pubA.assrtTokenSet, true, '保存 ASSRT Token 后仅回显 assrtTokenSet=true');
    t.ok(!JSON.stringify(pubA).includes(ASSRT_TOKEN), '公共配置不回显 ASSRT Token 原文');
    t.eq(assrtMock.configured, true, 'ASSRT 客户端进入可用状态');
    const cfgFile1 = fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8');
    t.ok(cfgFile1.includes(TMDB_KEY) && cfgFile1.includes(ASSRT_TOKEN), '密钥仅持久化在本地 config.json');
    const pubC = svc2.updateSettings({ clearTmdbKey: true, clearAssrtToken: true });
    t.eq(pubC.tmdbKeySet, false, '清除 TMDB Key');
    t.eq(pubC.assrtTokenSet, false, '清除 ASSRT Token');
    const cfgFile2 = fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8');
    t.ok(!cfgFile2.includes(TMDB_KEY) && !cfgFile2.includes(ASSRT_TOKEN), '清除后 config.json 不含密钥');
    t.eq(tmdbMock.configured, false, '清除后 TMDB 客户端不可用');

    // ================================================================ 7. external player (mock spawn) / removeFolder
    t.section('外部播放器（注入 spawn 验证参数，不真正启动进程）');
    const played = await svc2.launchExternalPlayer(B.id);
    t.ok(['iina', 'vlc', 'mpv', 'default'].includes(played.player), '按优先级选择可用播放器（含系统默认）', played.playerLabel);
    t.ok(spawnCalls.length === 1 && spawnCalls[0].args.includes(V.B), '启动参数包含视频绝对路径');
    t.ok(played.subtitlePath === zhB, '携带当前激活的外挂字幕路径');
    if (played.player !== 'default') t.ok(spawnCalls[0].args.some((a) => String(a).includes(zhB) || String(a).includes('--sub') || String(a).includes('/sub=')), '非默认播放器传入字幕参数');

    t.section('移除片库目录：只移记录、不删磁盘文件；已移除目录不再参与扫描');
    fs.copyFileSync(SYNTH, path.join(extraDir, '热辣滚烫.2024.1080p.mp4'));
    const cfgE = svc2.addFolder(extraDir);
    const extraFolder = cfgE.folders.find((f) => f.path === extraDir);
    t.ok(Boolean(extraFolder) && cfgE.folders.length === 2, '添加第二个目录 extra');
    await svc2.scanStart({ folderId: extraFolder.id }); const exScan = await svc2.waitScanDone();
    t.eq(exScan.total, 1, '仅扫描所选目录 1 部影片');
    t.eq(exScan.added, 1, 'extra 扫描新增 1 部');
    t.eq(svc2.listMovies().length, 6, '片库 6 部');
    const extraVideo = path.join(extraDir, '热辣滚烫.2024.1080p.mp4');
    const rm = svc2.removeFolder(extraFolder.id);
    t.eq(rm.removedMovies, 1, '移除目录同时移除 1 条影片记录');
    t.eq(rm.config.folders.length, 1, '配置目录回到 1 个');
    t.eq(svc2.listMovies().length, 5, '片库回到 5 部');
    t.ok(fs.existsSync(extraVideo), '磁盘上的原始视频文件未被删除');
    await svc2.scanStart(); const afterRm = await svc2.waitScanDone();
    t.eq(afterRm.total, 5, '移除后的目录不再参与扫描（总数 5）');
    t.eq(afterRm.skipped, 5, '其余 5 部均跳过');
    t.eq(afterRm.removed, 0, '无记录被误删');

    // ================================================================ 8. persistence
    t.section('持久化：新实例读回一致状态');
    const svc3 = makeService().init();
    const lib3 = svc3.listMovies();
    t.eq(lib3.length, 5, '新实例读回 5 部影片');
    const g3 = (n) => lib3.find((m) => m.filename === n);
    t.eq(g3(path.basename(V.A)).meta.title, '盗梦空间', '新实例读回 A 元数据');
    t.eq(g3(path.basename(V.A)).sub.status, 'aligned', '新实例读回 A 字幕状态 aligned');
    t.eq(g3(path.basename(V.A)).sub.origBackupPath, `${SUB.A_zh}.orig.bak`, '新实例读回 A 原始备份指针');
    t.eq(g3(path.basename(V.B)).meta.title, '蝙蝠侠：黑暗骑士', '新实例读回 B 元数据');
    t.eq(g3(path.basename(V.B)).sub.status, 'aligned', '新实例读回 B 字幕状态 aligned');
    t.eq(g3(path.basename(V.B)).sub.candidateKey, 'b-accurate', '新实例读回 B 候选 key');
    t.eq(g3(path.basename(V.C)).sub.status, 'mismatch', '新实例读回 C 字幕状态 mismatch');
    t.eq(g3(path.basename(V.C)).sub.downloadedEncoding, 'gb18030', '新实例读回 C 下载编码记录');
    t.eq(g3(path.basename(V.D)).sub.status, 'none', '新实例读回 D 状态 none');
    t.eq(g3(path.basename(V.E)).meta.title, '测试新片 TMDB', '新实例读回 E 人工纠偏结果（第二次改为 TMDB）');
    t.eq(g3(path.basename(V.E)).meta.matchedBy, 'tmdb', '新实例读回 E 人工纠偏来源');
    t.eq(g3(path.basename(V.E)).meta.manual, true, '新实例读回 E manual 标记');
    t.eq(svc3.getConfig().folders.length, 1, '新实例读回目录配置 1 个');
    t.eq(svc3.getConfig().tmdbKeySet, false, '密钥清除状态持久化');
    t.eq(svc3.getJobsStatus().scan.status, 'idle', '无挂起任务时状态 idle');
    svc3.shutdown();

    // ================================================================ 9. multi-level smart scan
    t.section('多级智能扫描：浅层命中「电影」目录仅扫该目录 → 全盘模式 → 回退全盘并跳过相机/手机素材');
    const smartRoot = path.join(tmp, 'Elements');
    const camDir = path.join(smartRoot, 'Blackmagic cam');
    const vivoDir = path.join(smartRoot, 'vivo x80');
    const randomDir = path.join(smartRoot, '太热象限');
    const movieDir = path.join(smartRoot, '电影');
    const movieSubDir = path.join(movieDir, '子目录');
    for (const d of [camDir, vivoDir, randomDir, movieDir, movieSubDir]) fs.mkdirSync(d, { recursive: true });
    const CAM_FILES = [
      path.join(camDir, 'A001_01011234_C001.mp4'),
      path.join(camDir, 'IMG_0001.MOV'),
      path.join(vivoDir, 'VID_20220101_123456.mp4'),
      path.join(randomDir, 'DSC01234.MOV'),
      path.join(randomDir, 'A001_01011234_C002.mp4'),
    ];
    for (const p of CAM_FILES) fs.copyFileSync(SYNTH, p);
    const SMART_MOVIES = [
      path.join(movieDir, '花束般的恋爱.2021.1080p.mkv'),
      path.join(movieSubDir, '爱在日落黄昏时.2004.mkv'),
    ];
    for (const p of SMART_MOVIES) fs.copyFileSync(SYNTH, p);
    const ROOT_FILM = path.join(smartRoot, '根目录电影.2018.mp4');
    fs.copyFileSync(SYNTH, ROOT_FILM);

    const smartDataDir = path.join(tmp, 'data-smart');
    const svcS = makeSvcAt(smartDataDir).init();
    const cfgS = svcS.addFolder(smartRoot);
    const smartFolder = cfgS.folders.find((f) => f.path === smartRoot);
    t.eq(smartFolder.scanMode, 'smart', '新添加目录默认 scanMode=smart（智能优先电影目录）');
    t.eq(svcS.getConfig().imdbFallback, true, '配置暴露 IMDb 兜底已启用');

    const sj0 = await svcS.scanStart();
    t.eq(sj0.mode, 'smart', '默认智能扫描模式');
    t.eq(sj0.scanLevel, 1, '第 1 级：浅层命中「电影」目录');
    t.ok(Array.isArray(sj0.detectedMovieDirs) && sj0.detectedMovieDirs.length === 1 && sj0.detectedMovieDirs[0] === movieDir, 'detectedMovieDirs 指向「电影」目录');
    t.ok(sj0.movieDirNotice.includes('检测到「电影」目录，本次仅扫描该目录（共 2 部）'), '提示条文案：仅扫描该目录（共 2 部）', sj0.movieDirNotice);
    t.ok(sj0.movieDirNotice.includes('如需扫全盘可在旁切换「全盘扫描」'), '提示条提供全盘扫描切换说明');
    t.eq(sj0.total, 2, '仅枚举「电影」目录内 2 部（含其子目录）');
    t.eq(sj0.skippedCameraFiles, 0, '第 1 级不触发相机流水号跳过');
    t.eq(sj0.skippedMediaDirs, 0, '第 1 级不触发媒体目录跳过');
    t.eq(sj0.markedCameraFiles, 0, '第 1 级不标注相机素材');
    const sd0 = await svcS.waitScanDone();
    t.eq(sd0.status, 'done', '智能扫描完成');
    t.eq(sd0.added, 2, '新增 2 部');
    t.eq(svcS.listMovies().length, 2, '片库仅收录「电影」目录 2 部');
    t.ok(svcS.listMovies().every((m) => m.path === movieDir || m.path.startsWith(movieDir + path.sep)), '所有影片均位于「电影」目录下');
    t.ok(!svcS.listMovies().some((m) => m.filename === '根目录电影.2018.mp4' || m.isLikelyCameraClip), '根目录影片与相机素材未被第 1 级扫描收录');

    let modeErr = null; try { svcS.setFolderScanMode(smartFolder.id, 'bogus'); } catch (e) { modeErr = e.message; }
    t.ok(modeErr && modeErr.includes('不支持的扫描模式'), '非法扫描模式报错', modeErr);
    let modeErr2 = null; try { svcS.setFolderScanMode('no-such-folder', 'full'); } catch (e) { modeErr2 = e.message; }
    t.ok(modeErr2 && modeErr2.includes('目录不存在'), '切换不存在目录的扫描模式报错', modeErr2);

    const cfgFull = svcS.setFolderScanMode(smartFolder.id, 'full');
    t.eq(cfgFull.folders.find((f) => f.id === smartFolder.id).scanMode, 'full', '切换为 full（全盘扫描）并持久化');
    const sj1 = await svcS.scanStart();
    t.eq(sj1.mode, 'full', '全盘扫描模式');
    t.eq(sj1.scanLevel, 2, '达到第 2 级（逐层全盘递归）');
    t.eq(sj1.total, 3, '全盘共 3 部（根目录 1 + 电影目录 2）');
    t.eq(sj1.skippedMediaDirs, 2, '跳过 2 个相机/手机媒体目录（Blackmagic cam、vivo x80）');
    t.eq(sj1.skippedCameraFiles, 2, '跳过 2 个位于非媒体目录内的相机流水号文件（DSC01234.MOV、A001_01011234_C002.mp4；Blackmagic cam/ 与 vivo x80/ 内 3 个已随目录整体跳过）');
    t.ok(sj1.movieDirNotice.includes('全盘扫描模式（共 3 部）'), '全盘模式提示条', sj1.movieDirNotice);
    t.ok(sj1.movieDirNotice.includes('已跳过 2 个相机/手机媒体目录、2 个相机流水号文件'), '提示条告知已跳过的相机素材数量');
    const sd1 = await svcS.waitScanDone();
    t.eq(sd1.status, 'done', '全盘扫描完成');
    t.eq(sd1.added, 1, '新增根目录 1 部');
    t.eq(sd1.skipped, 2, '既有 2 部增量跳过');
    t.eq(svcS.listMovies().length, 3, '片库 3 部');
    t.ok(svcS.listMovies().some((m) => m.filename === '根目录电影.2018.mp4'), '根目录影片入库');
    t.ok(!svcS.listMovies().some((m) => /A001_|^DSC|^IMG_|^VID_/.test(m.filename)), '相机/手机流水号文件未入库');

    // 回到智能模式，去掉「电影」目录名 → 第 2 级回退全盘 + 跳过相机素材 + 清理消失/移动的记录
    svcS.setFolderScanMode(smartFolder.id, 'smart');
    fs.unlinkSync(ROOT_FILM);
    const renamedDir = path.join(smartRoot, '其他影片');
    fs.renameSync(movieDir, renamedDir);
    const sjFallback2 = await svcS.scanStart();
    t.eq(sjFallback2.mode, 'smart', '回退场景仍为 smart 模式');
    t.eq(sjFallback2.scanLevel, 2, '未发现「电影」文件夹 → 回退第 2 级全盘递归');
    t.eq(sjFallback2.detectedMovieDirs.length, 0, '未检测到电影目录');
    t.ok(sjFallback2.movieDirNotice.includes('未发现「电影」文件夹，已回退全盘扫描（共 2 部）'), '回退提示条文案', sjFallback2.movieDirNotice);
    t.ok(sjFallback2.movieDirNotice.includes('已跳过 2 个相机/手机媒体目录、2 个相机流水号文件'), '回退提示条同样告知跳过相机素材');
    t.eq(sjFallback2.total, 2, '回退后仅 2 部非相机影片');
    const sd2 = await svcS.waitScanDone();
    t.eq(sd2.status, 'done', '回退扫描完成');
    t.eq(sd2.added, 2, '移动后的 2 部以新路径入库');
    t.eq(sd2.removed, 3, '清理 3 条失效记录（已删根目录片 + 2 条旧路径）');
    t.eq(svcS.listMovies().length, 2, '片库回到 2 部');
    t.ok(svcS.listMovies().every((m) => m.path.startsWith(renamedDir + path.sep)), '仅收录非相机目录内的 2 部影片');
    t.ok(svcS.listMovies().every((m) => !m.isLikelyCameraClip && !/A001_|^DSC|^IMG_|^VID_/.test(m.filename)), '片库不含任何相机流水号影片');

    // 第二层子目录中的 Movies 目录也能被浅层查找命中
    const moviesRoot = path.join(tmp, 'MoviesDrive');
    const moviesDir = path.join(moviesRoot, 'sub', 'Movies');
    fs.mkdirSync(moviesDir, { recursive: true });
    const MOVIE2 = path.join(moviesDir, 'Test.Movie.2020.mkv');
    fs.copyFileSync(SYNTH, MOVIE2);
    const cfgS2 = svcS.addFolder(moviesRoot);
    const moviesFolder = cfgS2.folders.find((f) => f.path === moviesRoot);
    const sj3 = await svcS.scanStart({ folderId: moviesFolder.id });
    t.eq(sj3.scanLevel, 1, '第 2 层子目录中的 Movies 目录被浅层查找命中');
    t.eq(sj3.detectedMovieDirs.length, 1, '检测到 1 个 Movies 目录');
    t.eq(sj3.detectedMovieDirs[0], moviesDir, 'detectedMovieDirs 指向 sub/Movies');
    t.eq(sj3.total, 1, '仅扫描 sub/Movies 内 1 部');
    t.ok(sj3.movieDirNotice.includes('检测到「Movies」目录，本次仅扫描该目录（共 1 部）'), 'Movies 目录提示条文案', sj3.movieDirNotice);
    const sd3 = await svcS.waitScanDone();
    t.eq(sd3.added, 1, '新增 sub/Movies 1 部');
    t.eq(svcS.listMovies().length, 3, '片库 3 部');
    const rmS2 = svcS.removeFolder(moviesFolder.id);
    t.eq(rmS2.removedMovies, 1, '移除 MoviesDrive 目录仅移除其 1 条记录');
    t.eq(rmS2.config.folders.length, 1, '目录配置回到 1 个');
    t.ok(fs.existsSync(MOVIE2), '移除目录不删磁盘文件');
    svcS.shutdown();

    t.section('多级智能扫描：暂停 → 重启恢复 → 断点续传（保留 scanLevel 与提示条）');
    const restartRoot = path.join(tmp, 'restart-drive');
    const restartMovieDir = path.join(restartRoot, '电影');
    fs.mkdirSync(restartMovieDir, { recursive: true });
    const RESTART_FILES = ['Alpha.2001.mp4', 'Beta.2002.mp4', 'Gamma.2003.mp4', 'Delta.2004.mp4'].map((n) => path.join(restartMovieDir, n));
    for (const p of RESTART_FILES) fs.copyFileSync(SYNTH, p);
    const restartDataDir = path.join(tmp, 'data-smart-restart');
    const svcR = makeSvcAt(restartDataDir).init();
    svcR.addFolder(restartRoot);
    const sr0 = await svcR.scanStart();
    t.eq(sr0.scanLevel, 1, '恢复测试：smart 第 1 级命中「电影」目录');
    svcR.scanPause();
    await sleep(350);
    t.ok(fs.existsSync(path.join(restartDataDir, 'scan-job.json')), '暂停后落盘 scan-job.json');
    const rj1 = JSON.parse(fs.readFileSync(path.join(restartDataDir, 'scan-job.json'), 'utf8'));
    t.eq(rj1.status, 'paused', 'scan-job.json 记录 paused');
    t.eq(rj1.processed, 1, '暂停后仅完成当前 1 个文件');
    t.eq(rj1.mode, 'smart', 'scan-job.json 保留 mode=smart');
    t.eq(rj1.scanLevel, 1, 'scan-job.json 保留 scanLevel=1');
    t.ok(String(rj1.movieDirNotice).includes('检测到「电影」目录'), 'scan-job.json 保留 movieDirNotice');
    svcR.shutdown();
    await sleep(220);
    const svcR2 = makeSvcAt(restartDataDir).init();
    const rs = svcR2.getJobsStatus().scan;
    t.eq(rs.status, 'paused', '重启后扫描任务恢复为 paused');
    t.eq(rs.mode, 'smart', '重启后保留 mode=smart');
    t.eq(rs.scanLevel, 1, '重启后保留 scanLevel=1');
    t.ok(String(rs.movieDirNotice).includes('检测到「电影」目录'), '重启后保留提示条文案');
    svcR2.scanResume();
    const rd = await svcR2.waitScanDone();
    t.eq(rd.status, 'done', '续传完成');
    t.eq(rd.total, 4, '续传总数为 4');
    t.eq(rd.processed, 4, '续传处理 4/4');
    t.eq(rd.added, 4, '续传累计入库 4 部');
    t.eq(rd.skipped, 0, '续传无重复处理');
    t.eq(svcR2.listMovies().length, 4, '片库 4 部');
    svcR2.shutdown();

    // ================================================================ 10. Douban 403/429 backoff
    t.section('豆瓣客户端：随机 bid / 403 need_login 退避（15s→35s）/ 重试换 bid / 冷却后恢复');
    const bidA = randomBid(() => 0.5);
    t.ok(/^[A-Za-z0-9]{11}$/.test(bidA) && bidA.length === 11, 'randomBid 生成 11 位匿名 bid');
    t.eq(isRateLimitError({ status: 403 }), true, '403 识别为限流');
    t.eq(isRateLimitError({ status: 429 }), true, '429 识别为限流');
    t.eq(isRateLimitError(new Error('HTTP 403：{"code":103,"msg":"need_login"}')), true, 'body code 103 need_login 识别为限流');
    t.eq(isRateLimitError({ status: 404 }), false, '404 不视为限流');
    t.eq(isRateLimitError(null), false, '空错误不视为限流');

    const dbClock = { now: 5_000_000 };
    const dbSleeps = [];
    const dbCalls = [];
    const dbRes = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });
    let dbMode = 'blocked';
    const dbFetch = async (url, opts = {}) => {
      dbCalls.push({ url: String(url), headers: { ...(opts.headers || {}) } });
      if (dbMode === 'blocked') return dbRes(403, { code: 103, msg: 'need_login' });
      return dbRes(200, [{ id: '1292063', title: '盗梦空间', sub_title: 'Inception', year: '2010', type: 'movie', img: 'https://img.example/p.jpg' }]);
    };
    let dbRnd = 0;
    const dbRandom = () => { dbRnd += 1; return ((dbRnd * 37) % 100) / 100; };
    const dbClient = new DoubanClient({
      fetchImpl: dbFetch, minIntervalMs: 0, jitterMs: 0, cacheDir: path.join(tmp, 'douban-cache'),
      sleepFn: async (ms) => { dbSleeps.push(ms); }, randomFn: dbRandom, nowFn: () => dbClock.now,
    });
    const bidBefore = dbClient.bid;
    t.ok(/^[A-Za-z0-9]{11}$/.test(bidBefore), '客户端初始化随机 bid');
    const resBlocked = await dbClient.searchCandidates({ cleanTitle: '盗梦空间', englishTitle: 'Inception', year: '2010', queries: ['盗梦空间'] });
    t.eq(dbCalls.length, 2, '首次 403 后重试 1 次（共 2 次请求）');
    t.ok(dbSleeps.length === 1 && dbSleeps[0] === 15000, '首次风控退避 15 秒', dbSleeps.join(','));
    t.ok(dbClient.bid !== bidBefore && /^[A-Za-z0-9]{11}$/.test(dbClient.bid), '403 后更换新的随机 bid');
    t.eq(resBlocked.blocked, true, '仍被风控时返回 blocked=true（不抛错中断队列）');
    t.eq(resBlocked.blockedUntil, 5_000_000 + 35000, '二次风控进入 35 秒冷却（blockedUntil=now+35000）');
    t.ok(String(resBlocked.blockMessage).includes('风控'), '返回中文风控提示');
    t.eq(dbClient.isBlocked(), true, '冷却期内 isBlocked() 为 true');
    t.eq(dbClient.stats.blocked, 2, 'stats 记录 2 次风控');
    t.eq(dbClient.stats.retries, 1, 'stats 记录 1 次重试');
    const resStill = await dbClient.searchCandidates({ cleanTitle: '盗梦空间', queries: ['盗梦空间'] });
    t.eq(dbCalls.length, 2, '冷却期内不再发请求');
    t.eq(resStill.blocked, true, '冷却期内直接返回 blocked=true');
    dbClock.now += 35001;
    t.eq(dbClient.isBlocked(), false, '冷却结束后 isBlocked() 恢复 false');
    dbMode = 'ok';
    const resOk = await dbClient.searchCandidates({ cleanTitle: '盗梦空间', englishTitle: 'Inception', year: '2010', queries: ['盗梦空间', 'Inception'] });
    t.eq(resOk.blocked, false, '冷却后恢复成功（blocked=false）');
    t.eq(resOk.blockedUntil, 0, '成功后清空 blockedUntil');
    t.eq(resOk.candidates.length, 1, '解析出 1 条候选');
    t.eq(resOk.candidates[0].id, '1292063', '候选 id 正确');
    t.eq(dbCalls.length, 3, '恢复后仅新增 1 次请求（suggest 命中，无需 rexxar）');
    t.ok(String(dbCalls[2].url).includes('movie.douban.com/j/subject_suggest?q='), '中英文查询均优先走 subject_suggest');
    t.eq(dbClient.stats.suggest, 1, 'stats.suggest 计数 +1');
    t.eq(dbClient.blockedUntil, 0, '成功后 blockedUntil 归零');

    // 空 suggest → 回退 rexxar（携带随机 bid Cookie 与移动端 Referer）
    const rxCalls = [];
    const rxClient = new DoubanClient({
      minIntervalMs: 0, jitterMs: 0, sleepFn: async () => {},
      fetchImpl: async (url, opts = {}) => {
        rxCalls.push({ url: String(url), headers: { ...(opts.headers || {}) } });
        if (String(url).includes('/j/subject_suggest')) return dbRes(200, []);
        if (String(url).includes('/rexxar/api/v2/search/subjects')) return dbRes(200, { subjects: { items: [{ id: '3541415', title: '盗梦空间', year: '2010', rating: { value: 9.4, count: 2376347 }, pic: { normal: 'https://img.example/n.jpg' } }] } });
        return dbRes(404, {});
      },
    });
    const rxRes = await rxClient.searchCandidates({ cleanTitle: '盗梦空间', englishTitle: 'Inception', year: '2010', queries: ['盗梦空间', 'Inception'] });
    t.eq(rxCalls.length, 2, 'suggest 为空时再走 rexxar 搜索');
    t.ok(rxCalls[0].url.includes('/j/subject_suggest?q='), '第 1 次请求 subject_suggest');
    t.ok(rxCalls[1].url.includes('/rexxar/api/v2/search/subjects') && rxCalls[1].url.includes('type=movie'), '第 2 次请求 rexxar 搜索');
    t.ok(/^bid=[A-Za-z0-9]{11}$/.test(String(rxCalls[1].headers.Cookie || '')), 'rexxar 请求携带 11 位随机 bid Cookie');
    t.eq(rxCalls[1].headers.Referer, 'https://m.douban.com/', 'rexxar 请求携带 m.douban.com Referer');
    t.eq(rxRes.blocked, false, 'rexxar 命中 blocked=false');
    t.ok(rxRes.candidates.length === 1 && rxRes.candidates[0].id === '3541415', 'rexxar 候选解析正确');
    t.ok(rxRes.candidates[0].score > 0.8, '候选评分包含标题/年份/热度');

    // 默认构造：2200ms 最小间隔 + 0~1000ms 抖动（2200~3200ms）
    const defClient = new DoubanClient({ fetchImpl: async () => dbRes(200, []) });
    t.eq(defClient.minIntervalMs, 2200, '默认最小请求间隔 2200ms');
    t.eq(defClient.jitterMs, 1000, '默认抖动 0~1000ms（合计 2200~3200ms）');
    t.ok(Array.isArray(defClient.backoffMs) && defClient.backoffMs[0] === 15000 && defClient.backoffMs[1] === 35000, '默认退避 15s → 35s');
    const jtSleeps = [];
    const jtClient = new DoubanClient({
      fetchImpl: async () => dbRes(200, []), sleepFn: async (ms) => { jtSleeps.push(ms); },
      randomFn: () => 0.5, nowFn: () => 1_000_000,
    });
    await jtClient.suggest('甲');
    await jtClient.suggest('乙');
    const jtGap = jtSleeps.slice(1).reduce((a, b) => a + b, 0);
    t.ok(jtSleeps[0] === 500 && jtSleeps[1] === 500 && jtSleeps[2] === 2200, '抖动 500ms + 限速 2200ms 生效', jtSleeps.join(','));
    t.ok(jtGap >= 2200 && jtGap <= 3200, '两次请求间隔落在 2200~3200ms 窗口', String(jtGap));

    t.section('豆瓣被风控时不中断刮削：自动 IMDb 免代理兜底 + 海报落盘 + 人工 IMDb 重新匹配');
    const imdbRoot = path.join(tmp, 'imdb-drive');
    const imdbMovieDir = path.join(imdbRoot, '电影');
    fs.mkdirSync(imdbMovieDir, { recursive: true });
    const IM = {
      babylon: path.join(imdbMovieDir, 'Babylon.2022.1080p.mp4'),
      scent: path.join(imdbMovieDir, 'Scent.of.a.Woman.1992.1080p.mp4'),
      chinese: path.join(imdbMovieDir, '盗梦空间.2010.1080p.mp4'),
    };
    for (const p of Object.values(IM)) fs.copyFileSync(SYNTH, p);
    const blockedUntilVal = Date.now() + 35000;
    const blockedDoubanCalls = [];
    const doubanBlockedMock = {
      blockedUntil: blockedUntilVal,
      async searchCandidates(parsed) {
        blockedDoubanCalls.push(parsed.cleanTitle);
        return { candidates: [], queries: parsed.queries || [], blocked: true, blockedUntil: blockedUntilVal, blockMessage: '豆瓣接口触发风控/限流（HTTP 403），已冷却 35 秒，可先用 IMDb 兜底' };
      },
      async getDetail() { throw new Error('blocked: getDetail 不应被调用'); },
      async downloadPoster() { throw new Error('blocked: downloadPoster 不应被调用'); },
      async rematchSearch() { return []; },
    };
    const dataImdb = path.join(tmp, 'data-imdb');
    const svcI = makeSvcAt(dataImdb, { douban: doubanBlockedMock }).init();
    svcI.addFolder(imdbRoot);
    const si0 = await svcI.scanStart();
    t.ok(si0.movieDirNotice.includes('检测到「电影」目录'), 'IMDb 场景：智能扫描命中「电影」目录');
    await svcI.waitScanDone();
    t.eq(svcI.listMovies().length, 3, '扫描收录 3 部');

    const imEv0 = events.length;
    const sjI = svcI.scrapeStart({});
    t.eq(sjI.total, 3, '刮削队列 3 部');
    const sdI = await svcI.waitScrapeDone();
    t.eq(sdI.status, 'done', '豆瓣全线风控下刮削任务仍正常结束（不中断队列）');
    t.eq(sdI.succeeded, 2, '2 部英文片经 IMDb 兜底成功');
    t.eq(sdI.failed, 1, '1 部纯中文片无英文名可兜底 → 待人工确认');
    t.eq(sdI.processed, 3, '3 部全部处理');
    const imEv = events.slice(imEv0);
    const blockedEvs = imEv.filter((e) => e.type === 'douban:blocked');
    t.eq(blockedEvs.length, 3, '每部影片风控时都发出 douban:blocked 事件通知 UI');
    t.ok(blockedEvs.every((e) => e.payload && e.payload.fallback === 'imdb' && e.payload.blockedUntil === blockedUntilVal), '事件携带 fallback=imdb 与 blockedUntil');
    const imMovies = svcI.listMovies();
    const mBab = imMovies.find((m) => m.filename === 'Babylon.2022.1080p.mp4');
    const mScent = imMovies.find((m) => m.filename === 'Scent.of.a.Woman.1992.1080p.mp4');
    const mCn = imMovies.find((m) => m.filename === '盗梦空间.2010.1080p.mp4');
    t.eq(mBab.status, 'ready', 'Babylon 刮削成功');
    t.eq(mBab.meta.source, 'imdb', 'Babylon 资料来源于 IMDb');
    t.eq(mBab.meta.matchedBy, 'imdb', 'Babylon 标记 matchedBy=imdb');
    t.eq(mBab.meta.imdbId, 'tt10640346', 'Babylon 命中 tt10640346');
    t.eq(mBab.meta.title, 'Babylon', 'Babylon 标题');
    t.eq(mBab.meta.year, '2022', 'Babylon 年份 2022');
    t.eq(mBab.meta.doubanBlocked, true, 'Babylon 记录豆瓣风控标记');
    t.eq(mBab.meta.sourceNote, 'IMDb 兜底（豆瓣限流时可用补全更新中文资料）', 'Babylon 来源说明文案');
    t.eq(mBab.meta.posterFile, `covers/${mBab.id}.jpg`, 'Babylon 海报缓存到本地 covers/');
    t.ok(fs.existsSync(path.join(dataImdb, 'covers', `${mBab.id}.jpg`)) && fs.statSync(path.join(dataImdb, 'covers', `${mBab.id}.jpg`)).size === posterBuf.length, 'Babylon 海报文件真实落盘且大小一致');
    t.eq(mScent.status, 'ready', 'Scent of a Woman 刮削成功');
    t.eq(mScent.meta.imdbId, 'tt0105323', 'Scent of a Woman 命中 tt0105323');
    t.eq(mScent.meta.title, 'Scent of a Woman', 'Scent of a Woman 标题');
    t.eq(mScent.meta.year, '1992', 'Scent of a Woman 年份 1992');
    t.ok(fs.existsSync(path.join(dataImdb, 'covers', `${mScent.id}.jpg`)), 'Scent of a Woman 海报文件真实落盘');
    t.eq(mCn.status, 'needs_review', '纯中文片无法 IMDb 兜底 → needs_review');
    t.ok(String(mCn.error || '').includes('IMDb 兜底未命中'), '错误文案明确说明 IMDb 兜底未命中', mCn.error);
    t.ok(String(mCn.error || '').includes('风控'), '错误文案同时保留豆瓣风控原因');
    t.eq(svcI.getConfig().doubanBlockedUntil, blockedUntilVal, '公共配置暴露 doubanBlockedUntil 供 UI 提示');
    t.ok(svcI.getJobsStatus().doubanBlockedUntil === blockedUntilVal, 'getJobsStatus 暴露 doubanBlockedUntil');
    t.ok(blockedDoubanCalls.length === 3, '每部影片仅向豆瓣发起一次候选查询（被挡即切换 IMDb）', String(blockedDoubanCalls.length));
    t.eq(svcI.getConfig().ai.cloud.apiKeySet, false, '公共配置只暴露 apiKeySet 布尔值');
    t.ok(!('apiKey' in svcI.getConfig().ai.cloud) && !JSON.stringify(svcI.getConfig().ai).includes('apiKey"'), '公共配置不含 apiKey 字段');

    // 人工重新匹配：选择 IMDb 候选（source=imdb）
    const imEv1 = events.length;
    const pickedIm = await svcI.rematchApply(mCn.id, { ...IMDB_FIXTURES[0], source: 'imdb', id: 'tt10640346' });
    t.eq(pickedIm.meta.source, 'imdb', 'rematchApply 支持 source=imdb');
    t.eq(pickedIm.meta.matchedBy, 'imdb', '人工 IMDb 匹配 matchedBy=imdb');
    t.eq(pickedIm.meta.manual, true, '人工 IMDb 匹配标记 manual=true');
    t.eq(pickedIm.meta.imdbId, 'tt10640346', '人工匹配写入 imdbId');
    t.eq(pickedIm.meta.title, 'Babylon', '人工匹配标题');
    t.eq(pickedIm.meta.sourceNote, 'IMDb 兜底（豆瓣限流时可用补全更新中文资料）', '人工 IMDb 匹配同样带来源说明');
    t.eq(pickedIm.status, 'ready', '人工匹配后状态 ready');
    t.ok(pickedIm.meta.posterFile && fs.existsSync(path.join(dataImdb, pickedIm.meta.posterFile)), '人工 IMDb 匹配下载海报到本地缓存');
    t.ok(events.slice(imEv1).some((e) => e.type === 'library:updated' && e.payload && e.payload.reason === 'rematch'), '人工匹配发出 library:updated(rematch)');
    svcI.shutdown();

    // ================================================================ 11. one-click pipeline
    t.section('一键全流程：多级扫盘 → 刮削海报 → 配字幕与对轴（阶段顺序 / 只处理缺字幕待检查 / 暂停继续 / 强制重跑）');
    const pipeRoot = path.join(tmp, 'pipe-drive');
    const pipeMovieDir = path.join(pipeRoot, '电影');
    fs.mkdirSync(pipeMovieDir, { recursive: true });
    const PV = {
      dream: path.join(pipeMovieDir, '盗梦空间.Inception.2010.1080p.BluRay.x264.mp4'),
      knight: path.join(pipeMovieDir, 'The.Dark.Knight.2008.1080p.BluRay.x264.mp4'),
      earth: path.join(pipeMovieDir, '流浪地球.2019.1080p.mp4'),
    };
    for (const p of Object.values(PV)) fs.copyFileSync(SYNTH, p);
    const PSUB = {
      dream: `${PV.dream.slice(0, -4)}.zh.srt`,
      knight: `${PV.knight.slice(0, -4)}.srt`,
    };
    fs.writeFileSync(PSUB.dream, accurateSrtBuf);
    fs.writeFileSync(PSUB.knight, shiftedSrtBuf);

    const dataPipe = path.join(tmp, 'data-pipe');
    const svcP = makeSvcAt(dataPipe).init();
    svcP.addFolder(pipeRoot);
    const svcPipeEmpty = makeSvcAt(path.join(tmp, 'data-pipe-empty')).init();
    let pipeNoFolderErr = null;
    try { svcPipeEmpty.pipelineStart({}); } catch (e) { pipeNoFolderErr = e.message; }
    svcPipeEmpty.shutdown();
    t.ok(pipeNoFolderErr && pipeNoFolderErr.includes('还没有添加片子目录'), '无目录时一键流程给出中文提示', pipeNoFolderErr);

    const pipeEv0 = events.length;
    const pjRun0 = svcP.pipelineStart({});
    t.eq(pjRun0.type, 'pipeline', 'pipelineStart 返回 pipeline 任务');
    t.eq(pjRun0.status, 'running', '一键流程启动 running');
    t.eq(pjRun0.stageLabel, '1/3 扫描目录', '初始阶段 1/3 扫描目录');
    t.eq(pjRun0.stages.map((s) => s.label).join('|'), '1/3 扫描目录|2/3 刮削海报|3/3 配字幕与对轴', '三阶段定义完整');
    t.ok(fs.existsSync(path.join(dataPipe, 'pipeline-job.json')), '运行中落盘 pipeline-job.json');
    const pjDone = await svcP.waitPipelineDone();
    t.eq(pjDone.status, 'done', '一键流程完成');
    t.eq(pjDone.stage, 'done', '最终阶段 done');
    t.eq(pjDone.stageLabel, '全部完成', '最终阶段文案「全部完成」');
    t.ok(pjDone.stages.every((s) => s.status === 'done'), '三个阶段均为 done');
    t.eq(pjDone.scanned, 3, '阶段 1 扫描 3 部');
    t.eq(pjDone.scraped, 3, '阶段 2 刮削成功 3 部');
    t.eq(pjDone.subtitlePending, 3, '阶段 3 待配字幕 3 部');
    t.ok(String(pjDone.scan.movieDirNotice).includes('检测到「电影」目录，本次仅扫描该目录（共 3 部）'), '阶段 1 使用多级智能扫描并回传提示条');
    t.ok(pjDone.scan.scanLevel === 1 && pjDone.scan.mode === 'smart', '阶段 1 记录 scanLevel=1 / mode=smart');
    t.eq(pjDone.scrape.succeeded, 3, '阶段 2 刮削统计 succeeded=3');
    t.eq(pjDone.align.total, 3, '阶段 3 字幕对轴处理 3 部');
    t.eq(pjDone.align.aligned, 1, '阶段 3：本地准确字幕 → 🟢 已对齐 1 部');
    t.eq(pjDone.align.calibrated, 1, '阶段 3：本地偏移字幕 → 🟡 已校准 1 部');
    t.eq(pjDone.align.none, 1, '阶段 3：无可用字幕 → ⚪ 缺字幕 1 部');
    t.eq(pjDone.align.mismatch, 0, '阶段 3：无 🔴 不匹配');
    t.eq(pjDone.align.failed, 0, '阶段 3：无失败');
    const pipeEvs = events.slice(pipeEv0).filter((e) => e.type === 'pipeline:progress').map((e) => e.payload);
    const labelsSeen = pipeEvs.map((p) => p && p.stageLabel).filter(Boolean);
    const idxOf = (lab) => labelsSeen.indexOf(lab);
    t.ok(idxOf('1/3 扫描目录') === 0 && idxOf('2/3 刮削海报') > idxOf('1/3 扫描目录') && idxOf('3/3 配字幕与对轴') > idxOf('2/3 刮削海报') && idxOf('全部完成') > idxOf('3/3 配字幕与对轴'), '进度事件按 1/3 → 2/3 → 3/3 → 全部完成 顺序推送', labelsSeen.join(' → '));
    t.ok(events.slice(pipeEv0).some((e) => e.type === 'library:updated' && e.payload && e.payload.reason === 'pipeline-done'), '完成时发出 library:updated(pipeline-done)');
    t.ok(!fs.existsSync(path.join(dataPipe, 'pipeline-job.json')), '完成后清理 pipeline-job.json');
    t.ok(!fs.existsSync(path.join(dataPipe, 'scan-job.json')) && !fs.existsSync(path.join(dataPipe, 'align-job.json')), '子任务 job 文件均已清理');
    const pMovies = svcP.listMovies();
    t.eq(pMovies.length, 3, '片库 3 部');
    const pD = pMovies.find((m) => m.filename === path.basename(PV.dream));
    const pK = pMovies.find((m) => m.filename === path.basename(PV.knight));
    const pE = pMovies.find((m) => m.filename === path.basename(PV.earth));
    t.ok(pD.meta && pD.meta.title === '盗梦空间' && Boolean(pD.meta.posterFile), '盗梦空间已完成刮削并缓存海报');
    t.eq(pD.sub.status, 'aligned', '盗梦空间字幕 🟢 已对齐');
    t.eq(pK.meta && pK.meta.title, '蝙蝠侠：黑暗骑士', '黑暗骑士已完成刮削');
    t.eq(pK.sub.status, 'calibrated', '黑暗骑士偏移字幕 → 🟡 已校准');
    t.ok(fs.existsSync(`${PSUB.knight}.orig.bak`), '校准前备份 .orig.bak 存在');
    const kcues = parseSubtitle(detectAndDecode(fs.readFileSync(PSUB.knight)).text, '.srt').cues;
    t.ok(maxCueErr(kcues, baseCues) < 120, '校准后字幕时间轴回到准确位置', String(maxCueErr(kcues, baseCues)));
    t.eq(pE.sub.status, 'none', '流浪地球无可用字幕 → ⚪ 缺字幕');
    t.eq(pE.meta && pE.meta.title, '流浪地球', '流浪地球仍完成海报刮削');

    // 第二次运行：只处理缺字幕/待检查的影片，不重刮已有资料
    svcP.pipelineStart({});
    const pj2 = await svcP.waitPipelineDone();
    t.eq(pj2.status, 'done', '第二次一键流程完成');
    t.eq(pj2.scraped, 0, '第二次无待刮削影片（scraped=0）');
    t.ok(String(pj2.scrape.message || '').includes('所有影片均已有海报与资料'), '全部已有资料时给出提示', pj2.scrape.message);
    t.eq(pj2.align.total, 1, '阶段 3 只处理仍缺字幕/待检查的 1 部（流浪地球）');
    t.eq(pj2.align.none, 1, '流浪地球仍无可用字幕 ⚪');
    t.eq(svcP.getMovie(pD.id).sub.status, 'aligned', '已对齐影片不被重复处理');
    t.eq(svcP.getMovie(pK.id).sub.status, 'calibrated', '已校准影片不被重复处理');
    svcP.shutdown();

    // 暂停 / 继续 / 强制重跑（独立实例 + 全新拷贝的片源目录，避免复用 svcP 已校准/重写过的字幕文件）
    const pipeRoot2 = path.join(tmp, 'pipe-drive-2');
    const pipeMovieDir2 = path.join(pipeRoot2, '电影');
    fs.mkdirSync(pipeMovieDir2, { recursive: true });
    const PV2 = {
      dream: path.join(pipeMovieDir2, '盗梦空间.Inception.2010.1080p.BluRay.x264.mp4'),
      knight: path.join(pipeMovieDir2, 'The.Dark.Knight.2008.1080p.BluRay.x264.mp4'),
      earth: path.join(pipeMovieDir2, '流浪地球.2019.1080p.mp4'),
    };
    for (const p of Object.values(PV2)) fs.copyFileSync(SYNTH, p);
    fs.writeFileSync(`${PV2.dream.slice(0, -4)}.zh.srt`, accurateSrtBuf);
    fs.writeFileSync(`${PV2.knight.slice(0, -4)}.srt`, shiftedSrtBuf);
    const dataPipe2 = path.join(tmp, 'data-pipe2');
    const svcP2 = makeSvcAt(dataPipe2).init();
    svcP2.addFolder(pipeRoot2);
    const pjP0 = svcP2.pipelineStart({});
    t.eq(pjP0.status, 'running', '实例 2 启动一键流程');
    svcP2.pipelinePause();
    const pjPauseState = svcP2.getJobsStatus().pipeline;
    t.eq(pjPauseState.status, 'paused', 'pipelinePause 后任务 paused');
    const pjPauseFile = JSON.parse(fs.readFileSync(path.join(dataPipe2, 'pipeline-job.json'), 'utf8'));
    t.eq(pjPauseFile.status, 'paused', '暂停状态落盘 pipeline-job.json');
    const waitFor = async (fn, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(50); } return false; };
    const reachedScrape = await waitFor(() => { const st = svcP2.getJobsStatus(); return st.pipeline.stage === 'scrape' && st.pipeline.status === 'paused'; });
    t.ok(reachedScrape, '扫描阶段完成后在刮削阶段边界暂停（不会继续刮削）');
    await sleep(400);
    const stPaused = svcP2.getJobsStatus();
    t.eq(stPaused.pipeline.status, 'paused', '暂停期间保持 paused');
    t.eq(stPaused.scrape.status, 'idle', '暂停期间未启动刮削');
    t.eq(stPaused.pipeline.scanned, 3, '暂停边界时已记录扫描 3 部');
    t.eq(svcP2.listMovies().length, 3, '扫描完成后 3 部已入库（等待继续刮削）');
    t.ok(svcP2.listMovies().every((m) => !m.meta), '暂停在刮削前：尚无影片被刮削');
    svcP2.pipelineResume();
    t.eq(svcP2.getJobsStatus().pipeline.status, 'running', 'pipelineResume 后恢复 running');
    const pjResumed = await svcP2.waitPipelineDone();
    t.eq(pjResumed.status, 'done', '继续后一键流程完成');
    t.ok(pjResumed.stages.every((s) => s.status === 'done'), '继续后三阶段均完成');
    t.eq(pjResumed.scraped, 3, '继续后刮削 3 部');
    t.eq(pjResumed.align.total, 3, '继续后字幕对轴 3 部');
    t.eq(pjResumed.align.aligned, 1, '继续后：🟢 1 部');
    t.eq(pjResumed.align.calibrated, 1, '继续后：🟡 1 部');
    t.eq(pjResumed.align.none, 1, '继续后：⚪ 1 部');
    t.eq(pjResumed.align.failed, 0, '继续后：无失败');

    // force=true + scanMode=full：强制全盘重跑
    const pjForce = svcP2.pipelineStart({ scanMode: 'full', force: true });
    t.eq(pjForce.force, true, 'force=true 时启动新任务');
    t.eq(pjForce.scanMode, 'full', 'force 时应用 scanMode=full');
    const pjForceDone = await svcP2.waitPipelineDone();
    t.eq(pjForceDone.status, 'done', '全盘强制重跑完成');
    t.eq(pjForceDone.scan.mode, 'full', '强制重跑使用全盘扫描模式');
    t.eq(pjForceDone.scan.scanLevel, 2, '全盘扫描 scanLevel=2');
    t.ok(String(pjForceDone.scan.movieDirNotice).includes('全盘扫描模式（共 3 部）'), '全盘扫描提示条', pjForceDone.scan.movieDirNotice);
    t.ok(pjForceDone.stages.every((s) => s.status === 'done'), '强制重跑三阶段均 done');
    t.ok(!fs.existsSync(path.join(dataPipe2, 'pipeline-job.json')), '强制重跑完成后清理 pipeline-job.json');
    svcP2.shutdown();

    // ================================================================ 12. clear library (never touches disk files)
    t.section('一键清空片库：片库归零、队列中止不回写、磁盘原始视频/字幕/.bak 字节 100% 不变');
    const clearRoot = path.join(tmp, 'clear-drive');
    const clearMovieDir = path.join(clearRoot, '电影');
    fs.mkdirSync(clearMovieDir, { recursive: true });
    const CV = {
      a: path.join(clearMovieDir, '盗梦空间.Inception.2010.1080p.BluRay.x264.mp4'),
      b: path.join(clearMovieDir, 'The.Dark.Knight.2008.1080p.BluRay.x264.mp4'),
    };
    for (const p of Object.values(CV)) fs.copyFileSync(SYNTH, p);
    const CSUB = { a: `${CV.a.slice(0, -4)}.zh.srt`, b: `${CV.b.slice(0, -4)}.srt` };
    fs.writeFileSync(CSUB.a, accurateSrtBuf);
    fs.writeFileSync(CSUB.b, shiftedSrtBuf);
    const EXTRA_BAK = path.join(clearMovieDir, '用户自己备份.srt.bak');
    fs.writeFileSync(EXTRA_BAK, 'USER-OWN-BACKUP-DO-NOT-TOUCH\r\n', 'utf8');
    const dataClear = path.join(tmp, 'data-clear');
    const svcC = makeSvcAt(dataClear).init();
    const FAKE_AI_KEY_CLEAR = 'sk-fake-clear-test-key-0004-not-real';
    svcC.updateSettings({ tmdbKey: TMDB_KEY, assrtToken: ASSRT_TOKEN });
    await svcC.ai.updateCloud({ provider: 'custom', baseUrl: 'http://mock.local/v1', model: 'mock-qwen', apiKey: FAKE_AI_KEY_CLEAR });
    svcC.addFolder(clearRoot);
    await svcC.scanStart(); const csd = await svcC.waitScanDone();
    t.eq(csd.total, 2, '清空场景：扫入 2 部');
    svcC.scrapeStart({}); const csj = await svcC.waitScrapeDone();
    t.eq(csj.succeeded, 2, '清空场景：刮削 2 部成功');
    svcC.alignAllStart({}); const caj = await svcC.waitAlignDone();
    t.eq(caj.aligned, 1, '清空场景：盗梦空间 🟢 已对齐');
    t.eq(caj.calibrated, 1, '清空场景：黑暗骑士 🟡 已校准');
    t.ok(fs.existsSync(`${CSUB.b}.orig.bak`), '校准产生 .orig.bak 备份');
    t.eq(fs.readdirSync(path.join(dataClear, 'covers')).length, 2, 'covers/ 缓存 2 张海报');

    // snapshot every file under clearRoot (bytes) BEFORE clearing
    const snapshotDir = (root) => {
      const out = {};
      const walkSync = (d) => {
        for (const ent of fs.readdirSync(d, { withFileTypes: true }).sort((x, y) => x.name.localeCompare(y.name))) {
          const p = path.join(d, ent.name);
          if (ent.isDirectory()) walkSync(p);
          else if (ent.isFile()) out[path.relative(root, p)] = Buffer.from(fs.readFileSync(p));
        }
      };
      walkSync(root);
      return out;
    };
    const diskBefore = snapshotDir(clearRoot);
    const diskRelKeys = Object.keys(diskBefore);
    t.ok(diskRelKeys.length >= 5 && diskRelKeys.some((k) => k.endsWith('.orig.bak')) && diskRelKeys.some((k) => k.endsWith('.bak') && k.includes('用户自己备份')), '快照包含视频、字幕、.orig.bak 与用户 .bak 文件', diskRelKeys.join(', '));

    // put queues into paused state (force rescrape + align) so the in-flight loops are active while clearing
    svcC.scrapeStart({ force: true });
    svcC.scrapePause();
    svcC.alignAllStart({});
    svcC.alignAllPause();
    await sleep(180);
    t.eq(svcC.getJobsStatus().scrape.status, 'paused', '清空前存在暂停中的刮削队列');
    t.ok(fs.existsSync(path.join(dataClear, 'scrape-job.json')) && fs.existsSync(path.join(dataClear, 'align-job.json')), '清空前 scrape-job.json / align-job.json 存在');
    const coversAllBefore = fs.readdirSync(path.join(dataClear, 'covers')).length;
    t.ok(coversAllBefore >= 2, '清空前 covers/ 有缓存海报');

    const clearEv0 = events.length;
    const cr = svcC.clearLibrary();
    t.eq(cr.ok, true, 'clearLibrary 返回 ok=true');
    t.eq(cr.removedMovies, 2, 'removedMovies=2');
    t.eq(cr.removedCovers, coversAllBefore, 'removedCovers 等于缓存海报数量');
    t.eq(cr.removedFolders, 0, '默认不移除扫描目录');
    t.eq(cr.folders, 1, '默认保留 1 个扫描目录');
    t.eq(cr.diskFilesTouched, false, 'diskFilesTouched=false');
    t.ok(cr.note.includes('仅清空软件内的影片索引与缓存海报，绝不会删除硬盘里的任何电影或字幕文件'), '返回说明文案明确不删硬盘文件');
    t.eq(cr.config.folders.length, 1, '返回配置仍保留扫描目录');
    t.eq(cr.config.folders[0].path, clearRoot, '保留的目录路径不变');
    t.eq(cr.config.tmdbKeySet, true, '默认保留 TMDB 密钥');
    t.eq(cr.config.assrtTokenSet, true, '默认保留 ASSRT Token');
    t.eq(cr.config.ai.cloud.apiKeySet, true, '默认保留 AI 云端密钥标记');
    t.ok(!JSON.stringify(cr).includes(FAKE_AI_KEY_CLEAR), '清空结果不回显任何密钥');
    t.eq(svcC.listMovies().length, 0, '片库计数归零');
    const libAfter = JSON.parse(fs.readFileSync(path.join(dataClear, 'library.json'), 'utf8'));
    t.eq(Object.keys(libAfter.movies).length, 0, 'library.json 已原子写入空片库');
    t.eq(fs.readdirSync(path.join(dataClear, 'covers')).length, 0, 'covers/ 缓存海报已清空');
    for (const f of ['scan-job.json', 'scrape-job.json', 'align-job.json', 'pipeline-job.json']) t.ok(!fs.existsSync(path.join(dataClear, f)), `已清理 ${f}`);
    const stAfterClear = svcC.getJobsStatus();
    t.ok(stAfterClear.scan.status === 'idle' && stAfterClear.scrape.status === 'idle' && stAfterClear.align.status === 'idle' && stAfterClear.pipeline.status === 'idle', '清除后所有任务状态回到 idle');
    const clearEvs = events.slice(clearEv0);
    t.ok(['scan', 'scrape', 'align', 'pipeline'].every((ty) => clearEvs.some((e) => e.type === `${ty}:progress` && e.payload && e.payload.cleared === true && e.payload.status === 'idle')), '发出 4 类任务 idle(cleared) 事件');
    t.ok(clearEvs.some((e) => e.type === 'library:updated' && e.payload && e.payload.reason === 'cleared'), '发出 library:updated(cleared) 事件');
    const cfgFileAfterClear = fs.readFileSync(path.join(dataClear, 'config.json'), 'utf8');
    t.ok(cfgFileAfterClear.includes(TMDB_KEY) && cfgFileAfterClear.includes(ASSRT_TOKEN), 'config.json 仍保留密钥（仅本地）');

    // cancelled / paused loops must NOT write back
    t.eq(svcC.scrapeResume().status, 'idle', '清空后再调用 scrapeResume 不会恢复旧队列');
    t.eq(svcC.alignAllResume().status, 'idle', '清空后再调用 alignAllResume 不会恢复旧队列');
    await sleep(500);
    t.eq(svcC.listMovies().length, 0, '等待 500ms 后片库仍为空（取消中的队列未回写）');
    t.ok(!fs.existsSync(path.join(dataClear, 'scrape-job.json')) && !fs.existsSync(path.join(dataClear, 'align-job.json')), '回写保护：旧 job 文件未被重新写出');
    const libAfterWait = JSON.parse(fs.readFileSync(path.join(dataClear, 'library.json'), 'utf8'));
    t.eq(Object.keys(libAfterWait.movies).length, 0, '回写保护：library.json 保持空片库');
    t.eq(fs.readdirSync(path.join(dataClear, 'covers')).length, 0, '回写保护：covers/ 保持为空');

    // disk files 100% untouched
    const diskAfter = snapshotDir(clearRoot);
    t.eq(Object.keys(diskAfter).length, diskRelKeys.length, '磁盘文件数量完全一致');
    let allBytesEqual = true; const mismatches = [];
    for (const k of diskRelKeys) {
      if (!diskAfter[k] || !diskAfter[k].equals(diskBefore[k])) { allBytesEqual = false; mismatches.push(k); }
    }
    t.ok(allBytesEqual, '磁盘上的原始视频、外挂字幕、.orig.bak 与用户 .bak 字节 100% 原封不动', mismatches.join(','));
    t.ok(fs.readFileSync(EXTRA_BAK, 'utf8').startsWith('USER-OWN-BACKUP'), '用户 .bak 文件内容原样保留');

    // clearFolders=true
    const cr2 = svcC.clearLibrary({ clearFolders: true });
    t.eq(cr2.ok, true, 'clearLibrary({clearFolders:true}) 成功');
    t.eq(cr2.folders, 0, 'clearFolders=true 后目录列表为空');
    t.eq(cr2.removedFolders, 1, 'removedFolders=1');
    t.eq(svcC.getConfig().folders.length, 0, '公共配置 folders 为空');
    t.eq(cr2.config.tmdbKeySet, true, '清空目录仍保留密钥');
    const diskAfter2 = snapshotDir(clearRoot);
    t.ok(Object.keys(diskAfter2).length === diskRelKeys.length && diskRelKeys.every((k) => diskAfter2[k].equals(diskBefore[k])), '勾选移除扫描目录后磁盘文件仍 100% 原封不动');
    svcC.shutdown();

    // ================================================================ 13. AI assistant integration
    t.section('AI 智能助手集成：云端 OpenAI 兼容 + 4 项能力（猜片名 / 英文汉化 / 语义找片 / 字幕抽检）+ 密钥不回显');
    const FAKE_AI_KEY = 'sk-fake-service-ai-key-0005-do-not-print';
    const aiState = { failTranslate: false, semanticReply: null };
    const aiChatCalls = [];
    const fakeAiFetch = async (url, opts = {}) => {
      const body = JSON.parse((opts && opts.body) || '{}');
      const msgs = body.messages || [];
      const sys = (msgs.find((m) => m.role === 'system') || {}).content || '';
      const user = (msgs.find((m) => m.role === 'user') || {}).content || '';
      aiChatCalls.push({ url: String(url), sys, user, hasAuth: Boolean(opts.headers && opts.headers.Authorization) });
      const ok = (obj) => ({ ok: true, status: 200, text: async () => JSON.stringify({ model: body.model || 'mock', choices: [{ message: { role: 'assistant', content: typeof obj === 'string' ? obj : JSON.stringify(obj) } }] }) });
      const fail = (status, msg) => ({ ok: false, status, text: async () => JSON.stringify({ error: { message: msg } }) });
      if (sys.includes('文件名解析专家')) return ok({ title: '测试新片', originalTitle: 'Test New Film', year: '2021' });
      if (sys.includes('电影资料翻译')) {
        const scent = user.includes('Scent of a Woman');
        if (aiState.failTranslate && scent) return fail(500, 'mock translate down');
        return ok({ titleZh: scent ? '闻香识女人' : '巴比伦', introZh: scent ? '退伍中校与年轻学生之间的旅程。' : '好莱坞默片时代向有声片转型的群像故事。' });
      }
      if (sys.includes('找片助手')) return ok(aiState.semanticReply || { ids: [], reason: '' });
      if (sys.includes('字幕质检员')) return ok({ verdict: 'machine', summary: '多处生硬机翻，疑似机器翻译', issues: ['语序生硬', '用词机械'] });
      return ok('可用');
    };
    const aiRoot = path.join(tmp, 'ai-drive');
    const aiMovieDir = path.join(aiRoot, '电影');
    fs.mkdirSync(aiMovieDir, { recursive: true });
    const AV = {
      dream: path.join(aiMovieDir, '盗梦空间.Inception.2010.1080p.mp4'),
      babylon: path.join(aiMovieDir, 'Babylon.2022.1080p.mp4'),
      scent: path.join(aiMovieDir, 'Scent.of.a.Woman.1992.1080p.mp4'),
      weird: path.join(aiMovieDir, 'mysteryclip.mkv'),
      guessme: path.join(aiMovieDir, 'guessme.mkv'),
    };
    for (const p of Object.values(AV)) fs.copyFileSync(SYNTH, p);
    fs.writeFileSync(`${AV.dream.slice(0, -4)}.zh.srt`, accurateSrtBuf);

    const rejectMsg = async (p) => { try { await p; return ''; } catch (e) { return String(e.message || e); } };

    // AI disabled by default: 4 entry points refuse with a clear Chinese message
    const svcOff = makeSvcAt(path.join(tmp, 'data-ai-off'), { fetchImpl: fakeAiFetch }).init();
    t.eq(svcOff.getConfig().ai.enabled, false, '默认关闭 AI（经典模式），配置 enabled=false');
    t.eq(svcOff.ai.isEnabled(), false, 'AiService.isEnabled() 默认 false');
    t.ok((await rejectMsg(svcOff.aiSemanticSearch('找电影'))).includes('AI 智能助手未开启'), '关闭时 AI 语义找片给出中文提示');
    t.ok((await rejectMsg(svcOff.aiSubtitleCheck('x'))).includes('AI 智能助手未开启'), '关闭时 AI 字幕抽检给出中文提示');
    t.ok((await rejectMsg(svcOff.aiTranslateMovie('x'))).includes('AI 智能助手未开启'), '关闭时 AI 翻译给出中文提示');
    t.ok((await rejectMsg(svcOff.aiGuessMovie('x'))).includes('AI 智能助手未开启'), '关闭时 AI 猜片名给出中文提示');
    svcOff.shutdown();

    const dataAi = path.join(tmp, 'data-ai');
    const svcA = makeSvcAt(dataAi, { fetchImpl: fakeAiFetch }).init();
    await svcA.ai.updateCloud({ provider: 'custom', baseUrl: 'http://mock.local/v1', model: 'mock-qwen', apiKey: FAKE_AI_KEY });
    await svcA.ai.setMode('cloud');
    t.eq(svcA.ai.isEnabled(), true, '切换云端模式后 AI 启用');
    const pubAiA = svcA.getConfig().ai;
    t.eq(pubAiA.mode, 'cloud', '公共配置 ai.mode=cloud');
    t.eq(pubAiA.cloud.provider, 'custom', '公共配置 ai.cloud.provider=custom');
    t.eq(pubAiA.cloud.baseUrl, 'http://mock.local/v1', '公共配置 ai.cloud.baseUrl');
    t.eq(pubAiA.cloud.model, 'mock-qwen', '公共配置 ai.cloud.model');
    t.eq(pubAiA.cloud.apiKeySet, true, '公共配置仅暴露 apiKeySet=true');
    t.ok(!('apiKey' in pubAiA.cloud), '公共配置 ai.cloud 不含 apiKey 字段');
    t.ok(!JSON.stringify(svcA.getConfig()).includes(FAKE_AI_KEY), 'getConfig() 序列化不回显 AI 密钥');
    const cfgAiOnDisk = fs.readFileSync(path.join(dataAi, 'config.json'), 'utf8');
    t.ok(cfgAiOnDisk.includes(FAKE_AI_KEY), 'AI 密钥仅写入本地 config.json');
    const conn = await svcA.ai.testConnection();
    t.eq(conn.ok, true, '测试连通成功（OpenAI 兼容 /chat/completions）');
    t.eq(conn.reply, '可用', '测试连通返回模型回复');
    t.eq(conn.engine, 'cloud', 'testConnection 识别 engine=cloud');
    t.eq(conn.model, 'mock-qwen', 'testConnection 识别 model');
    const firstChat = aiChatCalls.find((c) => c.url.endsWith('/chat/completions'));
    t.ok(firstChat && firstChat.url === 'http://mock.local/v1/chat/completions', '请求 OpenAI 兼容 /chat/completions 地址', firstChat ? firstChat.url : 'none');
    t.eq(firstChat && firstChat.hasAuth, true, '请求携带 Authorization 头（值不落日志）');

    svcA.addFolder(aiRoot);
    const sa0 = await svcA.scanStart();
    t.ok(sa0.movieDirNotice.includes('检测到「电影」目录'), 'AI 场景：多级扫描正常（与 AI 开关无关）');
    await svcA.waitScanDone();
    t.eq(svcA.listMovies().length, 5, '扫描 5 部');

    aiState.failTranslate = true; // Scent of a Woman 的自动翻译暂时失败 → 稍后用详情页按钮手动翻译
    const aj0 = svcA.scrapeStart({});
    t.eq(aj0.total, 5, '刮削队列 5 部');
    const asd = await svcA.waitScrapeDone();
    t.eq(asd.status, 'done', '启用 AI 后刮削完成');
    t.eq(asd.succeeded, 5, '5 部全部刮削成功（含 AI 猜片名与 IMDb 兜底）');
    t.eq(asd.failed, 0, '无失败');
    const aMovies = svcA.listMovies();
    const aiM = {};
    for (const [k, p] of Object.entries(AV)) aiM[k] = aMovies.find((m) => m.path === p);
    // (1) weird filename → AI guess → douban hit
    for (const k of ['weird', 'guessme']) {
      t.eq(aiM[k].status, 'ready', `${aiM[k].filename} 刮削成功`);
      t.eq(aiM[k].meta.matchedBy, 'douban', `${aiM[k].filename} AI 猜片名后豆瓣命中`);
      t.eq(aiM[k].meta.aiGuessed, true, `${aiM[k].filename} 标记 aiGuessed=true`);
      t.eq(aiM[k].meta.aiGuess && aiM[k].meta.aiGuess.title, '测试新片', `${aiM[k].filename} 保存 AI 猜名结果`);
      t.eq(aiM[k].meta.aiGuess && aiM[k].meta.aiGuess.originalTitle, 'Test New Film', `${aiM[k].filename} 保存 AI 猜英文名`);
      t.eq(aiM[k].meta.aiGuess && aiM[k].meta.aiGuess.year, 2021, `${aiM[k].filename} 保存 AI 猜年份`);
      t.eq(aiM[k].meta.title, '测试新片', `${aiM[k].filename} 最终标题为 AI 猜名命中结果`);
      t.eq(aiM[k].meta.doubanId, '999', `${aiM[k].filename} 豆瓣详情 999`);
    }
    const guessCalls = aiChatCalls.filter((c) => c.sys.includes('文件名解析专家'));
    t.ok(guessCalls.length === 2, '怪名影片各调用一次 AI 猜片名', String(guessCalls.length));
    t.ok(guessCalls.some((c) => c.user.includes('mysteryclip.mkv') && c.user.includes('父文件夹：电影')), '猜片名提示词包含文件名与父文件夹');
    // (2) english IMDb fallback → auto translate to Chinese
    t.eq(aiM.babylon.meta.source, 'imdb', 'Babylon 走 IMDb 兜底');
    t.eq(aiM.babylon.meta.imdbId, 'tt10640346', 'Babylon 命中 tt10640346');
    t.eq(aiM.babylon.meta.title, '巴比伦', 'Babylon 英文资料已自动汉化（title）');
    t.eq(aiM.babylon.meta.titleOriginal, 'Babylon', 'Babylon 保留英文原名');
    t.eq(aiM.babylon.meta.translatedByAi, true, 'Babylon 标记 translatedByAi=true');
    t.ok(aiM.babylon.meta.intro.includes('好莱坞'), 'Babylon 简介已译为中文');
    t.ok(aiM.babylon.meta.posterFile && fs.existsSync(path.join(dataAi, aiM.babylon.meta.posterFile)), 'Babylon 海报缓存到本地');
    // translation failed during scrape → keep English, record error, poster still present
    t.eq(aiM.scent.meta.source, 'imdb', 'Scent of a Woman 走 IMDb 兜底');
    t.eq(aiM.scent.meta.imdbId, 'tt0105323', 'Scent of a Woman 命中 tt0105323');
    t.eq(aiM.scent.meta.title, 'Scent of a Woman', '自动翻译失败时保留英文片名');
    t.ok(String(aiM.scent.meta.translateError || '').includes('HTTP 500'), '自动翻译失败记录原因但不影响刮削', aiM.scent.meta.translateError);
    t.ok(aiM.scent.meta.translatedByAi !== true, '翻译失败不标记 translatedByAi');
    t.ok(aiM.scent.meta.posterFile && fs.existsSync(path.join(dataAi, aiM.scent.meta.posterFile)), '翻译失败仍保留海报');
    t.eq(aiM.dream.meta.matchedBy, 'douban', '盗梦空间走豆瓣（未触发翻译）');
    t.eq(aiM.dream.meta.title, '盗梦空间', '盗梦空间标题');
    // detail-page button: manual translate
    aiState.failTranslate = false;
    const aiEv0 = events.length;
    const trMovie = await svcA.aiTranslateMovie(aiM.scent.id);
    t.eq(trMovie.meta.title, '闻香识女人', '详情页「AI 翻译」把英文片名译为中文');
    t.eq(trMovie.meta.titleOriginal, 'Scent of a Woman', '详情页翻译保留英文原名');
    t.ok(trMovie.meta.intro.includes('退伍中校'), '详情页翻译写入中文简介');
    t.eq(trMovie.meta.translatedByAi, true, '详情页翻译标记 translatedByAi=true');
    t.ok(trMovie.meta.translateError === undefined, '详情页翻译成功后清除 translateError');
    t.ok(events.slice(aiEv0).some((e) => e.type === 'library:updated' && e.payload && e.payload.reason === 'ai-translate' && e.payload.movieId === aiM.scent.id), '详情页翻译发出 library:updated(ai-translate)');
    // (3) semantic search
    const chatBeforeSem = aiChatCalls.length;
    aiState.semanticReply = { ids: [aiM.dream.id, 'ghost-id-not-in-library', aiM.babylon.id, aiM.dream.id], reason: '两部都是高分治愈系日本电影' };
    const sem = await svcA.aiSemanticSearch('找几部轻松治愈的日本高分电影');
    t.eq(sem.ids.join(','), [aiM.dream.id, aiM.babylon.id].join(','), '语义找片只返回有效 id 且自动去重/过滤幻觉 id');
    t.eq(sem.reason, '两部都是高分治愈系日本电影', '语义找片返回推荐理由');
    t.eq(sem.total, 5, '语义找片使用本地片库摘要（total=5）');
    t.eq(sem.query, '找几部轻松治愈的日本高分电影', '语义找片回显查询');
    const semPrompt = aiChatCalls.slice(chatBeforeSem).find((c) => c.url.endsWith('/chat/completions') && c.sys.includes('找片助手'));
    t.ok(semPrompt.user.includes('找几部轻松治愈的日本高分电影'), '语义找片提示词包含自然语言需求');
    t.ok(semPrompt.user.includes(`"id":"${aiM.dream.id}"`) && semPrompt.user.includes('"title":"盗梦空间"'), '语义找片提示词包含本地片库摘要（ID/片名）');
    t.ok(semPrompt.user.includes('"rating":9.4'), '语义找片提示词包含评分');
    // (4) subtitle check
    const chatBeforeSub = aiChatCalls.length;
    const chk = await svcA.aiSubtitleCheck(aiM.dream.id);
    t.ok(chk.sub && chk.sub.aiCheck, '字幕抽检结果写入 movie.sub.aiCheck');
    t.eq(chk.sub.aiCheck.verdict, 'machine', 'AI 字幕抽检结论 verdict=machine');
    t.eq(chk.sub.aiCheck.verdictLabel, '疑似机翻', 'AI 字幕抽检中文标签「疑似机翻」');
    t.ok(String(chk.sub.aiCheck.summary).includes('机翻'), '字幕抽检结论文本');
    t.eq(chk.sub.aiCheck.linesChecked, 15, '字幕抽检读取前 15 条对白（≤25）');
    t.ok(Array.isArray(chk.sub.aiCheck.issues) && chk.sub.aiCheck.issues.length === 2, '字幕抽检返回问题列表');
    t.ok(chk.sub.aiCheck.checkedAt, '字幕抽检带 checkedAt 时间戳');
    const lastLog = chk.sub.logs[chk.sub.logs.length - 1];
    t.ok(lastLog && String(lastLog.message).includes('AI 字幕抽检：疑似机翻'), '字幕抽检写入操作日志');
    const subPrompt = aiChatCalls.slice(chatBeforeSub).find((c) => c.url.endsWith('/chat/completions') && c.sys.includes('字幕质检员'));
    t.ok(subPrompt.user.includes('1. 对白第1句') && subPrompt.user.includes('15. 对白第15句'), '字幕抽检提示词包含前 15 条对白');
    t.ok(!subPrompt.user.includes('16. 对白第16句'), '只取对白、不超出上限');
    t.ok((await rejectMsg(svcA.aiSubtitleCheck(aiM.babylon.id))).includes('没有外挂字幕可供抽检'), '无外挂字幕时给出中文提示');
    // detail-page button: AI guess film title & re-search
    const gm0 = svcA.getMovie(aiM.guessme.id);
    gm0.meta = null; gm0.status = 'needs_review';
    svcA._saveLibrary();
    const aiEv1 = events.length;
    const guessed = await svcA.aiGuessMovie(gm0.id);
    t.eq(guessed.meta && guessed.meta.aiGuessed, true, '「AI 猜片名重搜」标记 aiGuessed=true');
    t.eq(guessed.meta && guessed.meta.title, '测试新片', '「AI 猜片名重搜」命中并写入片名');
    t.eq(guessed.parsed && guessed.parsed.aiGuess && guessed.parsed.aiGuess.title, '测试新片', '解析结果写入 parsed.aiGuess');
    t.eq(guessed.status, 'ready', '「AI 猜片名重搜」后状态 ready');
    t.ok(guessed.meta.posterFile && fs.existsSync(path.join(dataAi, guessed.meta.posterFile)), '「AI 猜片名重搜」下载海报');
    t.ok(events.slice(aiEv1).some((e) => e.type === 'library:updated' && e.payload && e.payload.reason === 'ai-guess'), '发出 library:updated(ai-guess)');
    // persisted config & never echo the key
    svcA.shutdown();
    const svcA2 = makeSvcAt(dataAi, { fetchImpl: fakeAiFetch }).init();
    t.eq(svcA2.getConfig().ai.enabled, true, 'AI 开启状态持久化');
    t.eq(svcA2.getConfig().ai.mode, 'cloud', 'AI 模式持久化 cloud');
    t.eq(svcA2.getConfig().ai.cloud.apiKeySet, true, '重启后 apiKeySet=true');
    t.ok(!('apiKey' in svcA2.getConfig().ai.cloud) && !JSON.stringify(svcA2.getConfig()).includes(FAKE_AI_KEY), '重启后公共配置仍不回显 AI 密钥');
    t.eq(svcA2.ai.isEnabled(), true, '重启后 AiService 读回 enabled');
    const persistedScent = svcA2.getMovie(aiM.scent.id);
    t.eq(persistedScent.meta.title, '闻香识女人', 'AI 翻译结果已持久化');
    svcA2.shutdown();

    // ============================================================ Fast-Seek / Decoupled 2-Phase / Subtitle-Only Mode / CD1 Penalty
    t.section('极速配字幕模式、两阶段解耦、三段 Fast-Seek 接入与 CD1/CD2 分盘字幕降权');

    // (1) Thunder CD1/CD2 split-disc penalty
    const rawSplitCands = [
      { key: 'cd1', provider: 'thunder', cid: 'c1', gcid: 'g1', url: 'http://x/1.srt', ext: 'srt', name: 'Before.Sunrise.1995.CD1.chs.srt', simpleName: 'Before.Sunrise.1995.CD1.chs', durationSec: 6050, languages: ['简体'], hashMatch: false, score: 0 },
      { key: 'full', provider: 'thunder', cid: 'c2', gcid: 'g2', url: 'http://x/2.srt', ext: 'srt', name: 'Before.Sunrise.1995.BluRay.chs.srt', simpleName: 'Before.Sunrise.1995.BluRay.chs', durationSec: 6050, languages: ['简体'], hashMatch: false, score: 0 },
    ];
    const rankedLong = rankThunderCandidates(rawSplitCands, { durationSec: 6060, fileName: 'Before.Sunrise.1995.1080p.BluRay.x264.mkv' });
    t.eq(rankedLong[0].key, 'full', '长片（>60分钟）整片文件名时，整片字幕排在 CD1 分盘字幕前');
    t.ok(Math.abs((rankedLong[0].score - rankedLong[1].score) - 60) < 0.01, 'CD1 分盘字幕被扣 60 分', `${rankedLong[0].score} vs ${rankedLong[1].score}`);

    const rankedSplitVideo = rankThunderCandidates(rawSplitCands, { durationSec: 6060, fileName: 'Before.Sunrise.1995.CD1.1080p.mkv' });
    t.ok(Math.abs(rankedSplitVideo.find((c) => c.key === 'cd1').score - rankedSplitVideo.find((c) => c.key === 'full').score) < 0.01, '视频文件名本身含 CD1 时不对 CD1 字幕扣分');

    const rankedShortVideo = rankThunderCandidates(rawSplitCands, { durationSec: 1800, fileName: 'Short.Film.1080p.mkv' });
    t.ok(Math.abs(rankedShortVideo.find((c) => c.key === 'cd1').score - rankedShortVideo.find((c) => c.key === 'full').score) < 0.01, '时长 ≤60 分钟短片不触发 CD1 扣分');

    const rawCidMatch = [
      { ...rawSplitCands[0], cid: 'MATCHCID', hashMatch: false },
      { ...rawSplitCands[1], cid: 'OTHERCID', hashMatch: false },
    ];
    const rankedCid = rankThunderCandidates(rawCidMatch, { localCid: 'MATCHCID', durationSec: 6060, fileName: 'Before.Sunrise.1995.1080p.mkv' });
    t.eq(rankedCid[0].key, 'cd1', 'CID 精确命中时保留最高优先不被误扣');
    t.ok(thunderCalls.some((c) => typeof c.fileName === 'string' && c.fileName.length > 0), 'LibraryService 检索字幕时透传视频文件名 fileName');

    // (2) alignMode config default & persistence + subtitle-only fast mode (zero ffmpeg audio extraction) vs standard mode
    const dataMode = path.join(tmp, 'data-align-mode');
    const dirMode = path.join(tmp, 'media-align-mode');
    fs.mkdirSync(dirMode, { recursive: true });
    fs.copyFileSync(SYNTH, path.join(dirMode, '盗梦空间.Inception.2010.1080p.mp4'));
    fs.copyFileSync(SYNTH, path.join(dirMode, '黑暗骑士.The.Dark.Knight.2008.1080p.mp4'));
    // Third movie simulates a 7200s feature paired with a 64s mismatched local subtitle
    const longMismatchPath = path.join(dirMode, '让子弹飞.2010.1080p.mp4');
    fs.copyFileSync(SYNTH, longMismatchPath);
    fs.writeFileSync(path.join(dirMode, '让子弹飞.2010.1080p.zh.srt'), cuesToSrt(baseCues), 'utf8');

    const fastEvents = [];
    const svcFast = new LibraryService({
      dataDir: dataMode,
      ffmpegPath: '/nonexistent-ffmpeg-must-not-run', // any ffmpeg audio spawn would ENOENT -> proves subtitle-only never extracts audio
      minSizeBytes: 1024,
      douban: doubanMock,
      thunder: thunderMock,
      tmdb: tmdbMock,
      probeFn: async (_ff, filePath) => ({
        durationSec: filePath.includes('让子弹飞') ? 7200 : 68,
        width: 320, height: 180, videoCodec: 'h264', audioCodec: 'aac', error: null,
      }),
      emit: (type, payload) => fastEvents.push({ type, payload }),
    }).init();
    t.eq(svcFast.getConfig().alignMode, 'standard', '默认字幕处理模式为 standard');
    const cfgFast = svcFast.updateSettings({ alignMode: 'subtitle-only' });
    t.eq(cfgFast.alignMode, 'subtitle-only', 'updateSettings 切换到极速模式 subtitle-only');
    svcFast.addFolder(dirMode);

    // Run full pipeline in subtitle-only mode
    const pipeFastStart = svcFast.pipelineStart();
    t.eq(pipeFastStart.alignMode, 'subtitle-only', '一键流程继承配置中的 subtitle-only 模式');
    const pipeFastDone = await svcFast.waitPipelineDone();
    t.eq(pipeFastDone.status, 'done', '极速模式一键流程全部完成');
    t.eq(pipeFastDone.align.mode, 'subtitle-only', '阶段 3 使用 subtitle-only 模式');
    t.eq(pipeFastDone.align.downloaded, 2, '阶段 1/2 批量下载了 2 部缺字幕影片');
    t.eq(pipeFastDone.align.matched, 2, '极速模式时长吻合影片标记为 matched (🔵)');
    t.eq(pipeFastDone.align.mismatch, 1, '极速模式时长严重不符（7200s vs 64s）标记为 mismatch (🔴)');
    t.eq(pipeFastDone.align.failed, 0, '极速模式无 ffmpeg 抽音轨仍 0 失败');

    const alignPhases = fastEvents.filter((e) => e.type === 'align:progress').map((e) => e.payload.phase);
    const firstDl = alignPhases.indexOf('download');
    const firstAl = alignPhases.indexOf('align');
    t.ok(firstDl >= 0 && firstAl > firstDl, '批量字幕先执行 download 阶段再进入 align 阶段', `firstDl=${firstDl}, firstAl=${firstAl}`);

    const fastMovies = svcFast.listMovies();
    const fmDream = fastMovies.find((m) => m.filename.includes('盗梦空间'));
    const fmDark = fastMovies.find((m) => m.filename.includes('黑暗骑士'));
    const fmBullet = fastMovies.find((m) => m.filename.includes('让子弹飞'));
    t.eq(fmDream.sub.status, 'matched', '盗梦空间在极速模式下为 matched');
    t.eq(fmDream.sub.matchMode, 'subtitle-only', '盗梦空间记录 matchMode=subtitle-only');
    t.eq(fmDream.sub.sampling && fmDream.sub.sampling.mode, 'subtitle-only', '盗梦空间 sampling.mode=subtitle-only');
    t.eq(fmDream.sub.durationCheck && fmDream.sub.durationCheck.ok, true, '盗梦空间时长比对通过');
    t.eq(fmDark.sub.status, 'matched', '黑暗骑士在极速模式下为 matched');
    t.eq(fmBullet.sub.status, 'mismatch', '让子弹飞（7200s vs 64s）在极速模式下判 mismatch');
    t.eq(fmBullet.sub.durationCheck && fmBullet.sub.durationCheck.ok, false, '让子弹飞 durationCheck.ok=false');

    // Re-running pipeline in subtitle-only mode should skip already matched movies
    svcFast.pipelineStart();
    const pipeFastSecond = await svcFast.waitPipelineDone();
    t.eq(pipeFastSecond.subtitlePending, 0, '再次运行极速模式一键流程不重复处理已 matched 影片');
    svcFast.shutdown();

    // Persistence check + switching back to standard mode upgrades matched -> aligned via real ffmpeg
    const svcStd = new LibraryService({
      dataDir: dataMode,
      ffmpegPath: ffmpeg,
      minSizeBytes: 1024,
      douban: doubanMock,
      thunder: thunderMock,
      tmdb: tmdbMock,
      emit: () => {},
    }).init();
    t.eq(svcStd.getConfig().alignMode, 'subtitle-only', '重启后 alignMode=subtitle-only 持久化保留');
    t.eq(svcStd.updateSettings({ alignMode: 'invalid-mode' }).alignMode, 'standard', '无效 alignMode 规范化回 standard');
    svcStd.pipelineStart({ alignMode: 'standard' });
    const pipeStdDone = await svcStd.waitPipelineDone();
    t.eq(pipeStdDone.status, 'done', '切回标准模式后一键流程完成');
    t.eq(pipeStdDone.subtitlePending, 2, '切回标准模式自动把 2 部 matched 影片纳入对轴队列');
    t.eq(pipeStdDone.align.aligned, 2, '2 部 matched 影片经音轨对轴升级为 aligned (🟢)');
    const upgradedDream = svcStd.getMovie(fmDream.id);
    t.eq(upgradedDream.sub.status, 'aligned', '盗梦空间已从 matched 升级为 aligned');
    t.eq(upgradedDream.sub.matchMode, 'audio-align', '盗梦空间更新为 audio-align');

    // (3) Decoupled 2-phase verification in standard mode: ALL missing subtitles exist on disk before phase='align' starts
    const dataDec = path.join(tmp, 'data-decoupled');
    const dirDec = path.join(tmp, 'media-decoupled');
    fs.mkdirSync(dirDec, { recursive: true });
    fs.copyFileSync(SYNTH, path.join(dirDec, '盗梦空间.Inception.2010.1080p.mp4'));
    fs.copyFileSync(SYNTH, path.join(dirDec, '黑暗骑士.The.Dark.Knight.2008.1080p.mp4'));
    const decEvents = [];
    let filesAtPhaseSwitch = 0;
    const svcDec = new LibraryService({
      dataDir: dataDec,
      ffmpegPath: ffmpeg,
      minSizeBytes: 1024,
      douban: doubanMock,
      thunder: thunderMock,
      tmdb: tmdbMock,
      emit: (type, payload) => {
        decEvents.push({ type, payload });
        if (type === 'align:progress' && payload.phase === 'align' && payload.processed === 0 && filesAtPhaseSwitch === 0) {
          filesAtPhaseSwitch = fs.readdirSync(dirDec).filter((f) => f.endsWith('.srt')).length;
        }
      },
    }).init();
    svcDec.addFolder(dirDec);
    await svcDec.scanStart();
    await svcDec.waitScanDone();
    svcDec.alignAllStart({ mode: 'standard' });
    const decDone = await svcDec.waitAlignDone();
    t.eq(decDone.status, 'done', '标准模式两阶段批量对轴完成');
    t.eq(decDone.downloaded, 2, '阶段 1 下载了 2 条缺失字幕');
    t.eq(filesAtPhaseSwitch, 2, '进入阶段 2 对轴前，2 部电影的字幕文件已全部落盘', `filesAtPhaseSwitch=${filesAtPhaseSwitch}`);
    t.eq(decDone.aligned, 2, '阶段 2 对轴后 2 部均 aligned');
    svcDec.shutdown();

    // (4) Long-movie 3-segment Fast-Seek routing through LibraryService.alignMovie
    const longFixture = path.join(__dirname, 'fixtures', 'media', 'synth-long.mp4');
    if (fs.existsSync(longFixture)) {
      const dataLong = path.join(tmp, 'data-long-fastseek');
      const dirLong = path.join(tmp, 'media-long-fastseek');
      fs.mkdirSync(dirLong, { recursive: true });
      const longVideo = path.join(dirLong, 'Long.Feature.2020.1080p.mp4');
      try { fs.linkSync(longFixture, longVideo); } catch (_) { fs.copyFileSync(longFixture, longVideo); }
      // Generate matching deterministic dialogue cues for synth-long.mp4 (same buildLongScript as audio-align.test.js)
      let seed = 424242;
      const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
      const longCues = [];
      let tsec = 3 + rnd() * 3;
      while (tsec < 1200 - 15) {
        const len = 1.1 + rnd() * 4.2;
        const gap = 0.9 + rnd() * 3.4;
        rnd(); rnd(); rnd(); rnd(); rnd(); rnd();
        const endSec = Math.min(1200 - 5, tsec + len);
        longCues.push({ startMs: Math.round(tsec * 1000), endMs: Math.round(endSec * 1000), text: `长片对白第${longCues.length + 1}句` });
        tsec += len + gap;
      }
      fs.writeFileSync(path.join(dirLong, 'Long.Feature.2020.1080p.zh.srt'), cuesToSrt(longCues), 'utf8');
      const svcLong = new LibraryService({
        dataDir: dataLong, ffmpegPath: ffmpeg, minSizeBytes: 1024, douban: doubanMock, thunder: thunderMock, tmdb: tmdbMock, emit: () => {},
      }).init();
      svcLong.addFolder(dirLong);
      await svcLong.scanStart();
      await svcLong.waitScanDone();
      const lm = svcLong.listMovies()[0];
      const t0 = Date.now();
      const alignedLong = await svcLong.alignMovie(lm.id);
      const longMs = Date.now() - t0;
      t.eq(alignedLong.sub.status, 'aligned', '1200s 长片经 LibraryService 对轴判 aligned (🟢)');
      t.eq(alignedLong.sub.engine, 'cinevault-audio-align@2.0-fastseek', '长片使用 cinevault-audio-align@2.0-fastseek 引擎');
      t.eq(alignedLong.sub.sampling && alignedLong.sub.sampling.mode, 'fast-seek', '长片 sampling.mode === fast-seek');
      t.eq(alignedLong.sub.sampling && alignedLong.sub.sampling.fallback, false, '长片 Fast-Seek 未降级');
      t.ok(longMs < 10000, `长片端到端 Fast-Seek 耗时 < 10s (${longMs}ms)`, `${longMs}ms`);
      svcLong.shutdown();
    }
    svcStd.shutdown();

    // evidence summary
    const summary = {
      dataDir, mediaDir,
      scan: { resumedFromPause: true, total: doneScan.total, added: doneScan.added, updated: doneScan.updated, incrementalSkipped: inc.skipped },
      scrape: { succeeded: sj.succeeded, failed: sj.failed, tmdbFallback: mG2.meta.title },
      align: {
        accurate: evA,
        late45: { ...evB, maxErrMsAfterRewrite: bErr },
        drift25: { ...evDrift, maxErrMsAfterRewrite: a3Err },
        fake: evFake,
        gbk: { downloadedEncoding: subC.downloadedEncoding, statusAfterAlign: subC.status, backup: subC.backupPath ? path.basename(subC.backupPath) : null },
        batch: { aligned: ajd.aligned, calibrated: ajd.calibrated, mismatch: ajd.mismatch, none: ajd.none, failed: ajd.failed },
        finalStatuses,
      },
      events: events.length,
      httpRequests: httpRequests.length,
      thunderCalls: thunderCalls.length,
    };
    fs.writeFileSync(path.join(__dirname, 'output', 'service-evidence.json'), JSON.stringify(summary, null, 2));
    svc2.shutdown();
    t.finish({ evidence: summary });
  } finally {
    await new Promise((r) => { try { server.close(() => r()); } catch (_) { r(); } });
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
})().catch((err) => { console.error(err); t.ok(false, '测试执行异常', err && err.stack ? err.stack.split('\n').slice(0, 4).join(' | ') : String(err)); t.finish(); process.exitCode = 1; });

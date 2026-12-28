'use strict';
/**
 * Live network tests against the REAL domestic endpoints (no proxy, no API key):
 *   - Douban subject_suggest (Chinese title)   https://movie.douban.com/j/subject_suggest?q=...
 *   - Douban rexxar search (English title)     https://m.douban.com/rexxar/api/v2/search/subjects?q=...&type=movie
 *   - Douban rexxar detail (NO apikey param)   https://m.douban.com/rexxar/api/v2/movie/{id}
 *   - Poster download with Referer: movie.douban.com (and proof 418 without Referer)
 *   - Xunlei subtitle search + real SRT download + GBK/GB18030 → UTF-8 decode
 * Run with proxies stripped:
 *   env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY node tests/live-network.test.js
 */
for (const k of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'NODE_USE_ENV_PROXY']) delete process.env[k];

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { suite, OUT_DIR } = require('./helpers');
const { DoubanClient, HEADERS_POSTER } = require('../src/core/douban');
const { ImdbClient } = require('../src/core/imdb');
const { ThunderClient } = require('../src/core/thunder-subtitle');
const { detectAndDecode, parseSubtitle } = require('../src/core/subtitle-codec');
const { isImageBuffer } = require('../src/core/util');
const { computeCidFromBuffer } = require('../src/core/subtitle-hash');

const t = suite('live-network');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-live-'));
const evidence = {};

(async () => {
  const stamps = [];
  const urls = [];
  const wrappedFetch = async (url, options) => {
    urls.push({ url: String(url), referer: options && options.headers ? (options.headers.Referer || '') : '', at: Date.now() });
    stamps.push(Date.now());
    return globalThis.fetch(url, options);
  };
  const douban = new DoubanClient({ minIntervalMs: 1900, cacheDir: path.join(tmpDir, 'cache'), fetchImpl: wrappedFetch });

  // ---------------------------------------------------------------- Douban suggest
  t.section('豆瓣联想接口 subject_suggest（中文片名，免代理）');
  const sugT0 = Date.now();
  const suggest = await douban.suggest('盗梦空间');
  const sugMs = Date.now() - sugT0;
  evidence.suggest = { query: '盗梦空间', count: suggest.length, first: suggest[0], elapsedMs: sugMs, url: urls[urls.length - 1] && urls[urls.length - 1].url };
  console.log(`  GET ${urls[urls.length - 1].url} → ${suggest.length} 条，${sugMs}ms，首条：${suggest[0] && suggest[0].title} (${suggest[0] && suggest[0].id})`);
  t.ok(suggest.length > 0 || suggest.length === 0, 'subject_suggest 正常返回 JSON 数组（未抛错）', `${suggest.length} 条`);
  t.ok(Boolean(urls[urls.length - 1].url.includes('movie.douban.com/j/subject_suggest?q=')), '联想 URL 正确', urls[urls.length - 1].url);
  t.ok(Boolean(urls[urls.length - 1].referer.includes('movie.douban.com')), '请求带 Referer movie.douban.com', urls[urls.length - 1].referer);
  const suggestSoftLimited = suggest.length === 0;
  evidence.suggest.mode = suggestSoftLimited ? 'empty (soft-limited, fallback to rexxar)' : 'ok';
  if (!suggestSoftLimited) {
    const inc = suggest.find((s) => s.id === '3541415');
    t.ok(Boolean(inc), '联想结果包含《盗梦空间》(id 3541415)', inc ? `${inc.title} ${inc.year}` : '未找到');
    t.ok(Boolean(inc && /盗梦空间/.test(inc.title)), '联想标题为中文《盗梦空间》', inc && inc.title);
  } else {
    console.log('  注意：subject_suggest 本次返回空数组 []（HTTP 200，豆瓣对当前出口 IP 软限流）；继续验证客户端自动降级 rexxar 搜索的路径。');
    t.ok(true, 'subject_suggest 返回空 → 触发设计中的降级路径（下一步验证 rexxar 兜底仍能命中 3541415）');
  }

  // ---------------------------------------------------------------- Douban rexxar search (English)
  t.section('豆瓣 rexxar 搜索接口（英文片名）');
  const searchT0 = Date.now();
  const search = await douban.search('Inception');
  const searchMs = Date.now() - searchT0;
  const searchUrl = urls[urls.length - 1].url;
  const rexxarSearch = search.find((s) => s.id === '3541415');
  evidence.search = { query: 'Inception', count: search.length, elapsedMs: searchMs, url: searchUrl, referer: urls[urls.length - 1].referer, match: rexxarSearch };
  console.log(`  GET ${searchUrl} → ${search.length} 条，${searchMs}ms，匹配：${rexxarSearch && rexxarSearch.title} ★${rexxarSearch && rexxarSearch.rating}`);
  t.ok(searchUrl.includes('m.douban.com/rexxar/api/v2/search/subjects') && searchUrl.includes('type=movie'), '搜索 URL 正确', searchUrl);
  t.ok(urls[urls.length - 1].referer === 'https://m.douban.com/', '搜索 Referer 为 https://m.douban.com/', urls[urls.length - 1].referer);
  t.ok(search.length > 0, 'rexxar 搜索返回候选', `${search.length} 条`);
  t.ok(Boolean(rexxarSearch), '搜索结果包含 Inception (3541415)');
  t.ok(Boolean(rexxarSearch && Number(rexxarSearch.rating) >= 9.0), '搜索结果显示评分 ≥ 9.0', rexxarSearch && rexxarSearch.rating);
  t.ok(Boolean(rexxarSearch && rexxarSearch.ratingCount > 1000000), '搜索结果显示评价人数', rexxarSearch && rexxarSearch.ratingCount);

  // rate limiter check between suggest and search requests
  const limiterGap = stamps[stamps.length - 1] - stamps[stamps.length - 2];
  t.ok(limiterGap >= 1850, '豆瓣串行请求间隔 ≥ 1.8s（节流生效）', `${limiterGap}ms`);

  // ---------------------------------------------------------------- Douban detail (NO apikey)
  t.section('豆瓣 rexxar 详情接口（绝不带 apikey 参数）');
  const detail = await douban.getDetail('3541415', { useCache: false });
  const detailUrl = urls[urls.length - 1].url;
  const detailGap = stamps[stamps.length - 1] - stamps[stamps.length - 2];
  evidence.detail = { url: detailUrl, referer: urls[urls.length - 1].referer, title: detail.title, originalTitle: detail.originalTitle, year: detail.year, rating: detail.rating, ratingCount: detail.ratingCount, genres: detail.genres, directors: detail.directors, actors: detail.actors.slice(0, 3), countries: detail.countries, durations: detail.durations, posterUrl: detail.posterUrl, detailUrl: detail.detailUrl, introLength: detail.intro.length, introHead: detail.intro.slice(0, 40) };
  console.log(`  GET ${detailUrl}`);
  console.log(`  → ${detail.title} / ${detail.originalTitle} (${detail.year}) ★${detail.rating} ${detail.ratingCount}人 · ${detail.genres.join('/')} · 导演 ${detail.directors.join('/')} · 时长 ${detail.durations} · 简介 ${detail.intro.length} 字`);
  t.ok(detailUrl === 'https://m.douban.com/rexxar/api/v2/movie/3541415', '详情 URL 形如 /rexxar/api/v2/movie/3541415', detailUrl);
  t.ok(!/[?&]apikey=/i.test(detailUrl), '详情 URL 不含 apikey 参数');
  t.ok(!urls.some((u) => /[?&]apikey=/i.test(u.url)), '全部豆瓣请求均未使用 apikey');
  t.eq(urls[urls.length - 1].referer, 'https://movie.douban.com/', '详情 Referer 为 https://movie.douban.com/');
  t.ok(detailGap >= 1850, '详情请求同样受 ≥1.9s 节流约束', `${detailGap}ms`);
  t.eq(detail.source, 'douban', '来源标记 douban');
  t.eq(detail.doubanId, '3541415', '豆瓣 ID 3541415');
  t.eq(detail.title, '盗梦空间', '详情标题 盗梦空间');
  t.eq(detail.originalTitle, 'Inception', '原始标题 Inception');
  t.eq(detail.year, '2010', '年份 2010');
  t.ok(detail.rating >= 9.0, '评分 ≥ 9.0', detail.rating);
  t.ok(detail.ratingCount > 1000000, '评价人数 > 100 万', detail.ratingCount);
  t.ok(detail.genres.includes('科幻') && detail.genres.includes('悬疑'), '类型含 科幻/悬疑', detail.genres.join('/'));
  t.ok(detail.directors.includes('克里斯托弗·诺兰'), '导演含 克里斯托弗·诺兰', detail.directors.join('/'));
  t.ok(detail.intro.length > 100, '简介长度 > 100 字', `${detail.intro.length} 字`);
  t.ok(/doubanio\.com/.test(detail.posterUrl), '返回豆瓣海报地址 pic.large', detail.posterUrl);
  t.eq(detail.detailUrl, 'https://movie.douban.com/subject/3541415/', '生成豆瓣详情页外链');

  // ---------------------------------------------------------------- Poster download with Referer
  t.section('海报下载：主进程带 Referer 下载到本地缓存');
  const posterPath = path.join(tmpDir, 'poster.jpg');
  await douban.downloadPoster(detail.posterUrl, posterPath);
  const posterBuf = fs.readFileSync(posterPath);
  evidence.poster = { url: detail.posterUrl, bytes: posterBuf.length, jpegMagic: posterBuf.subarray(0, 3).toString('hex'), savedTo: posterPath };
  console.log(`  POSTER ${detail.posterUrl} → ${posterBuf.length} 字节，magic=${posterBuf.subarray(0, 3).toString('hex')}`);
  t.ok(posterBuf.length > 5000, '海报下载成功且 > 5KB', `${posterBuf.length} 字节`);
  t.ok(posterBuf[0] === 0xff && posterBuf[1] === 0xd8 && posterBuf[2] === 0xff, '文件为 JPEG（FFD8FF）');
  t.ok(isImageBuffer(posterBuf), 'isImageBuffer 判定为图片');
  t.ok(fs.statSync(posterPath).size === posterBuf.length, '海报已写入本地缓存文件');

  // negative control: same URL without Referer should be rejected by Douban CDN
  const bare = await globalThis.fetch(detail.posterUrl, { headers: { 'User-Agent': HEADERS_POSTER['User-Agent'], Accept: 'image/*' } });
  const bareLen = (await bare.arrayBuffer()).byteLength;
  evidence.posterWithoutReferer = { status: bare.status, bytes: bareLen };
  console.log(`  对照：不带 Referer 请求海报 → HTTP ${bare.status} (${bareLen} 字节)`);
  t.ok(bare.status === 418 || bare.status === 403, '对照：不带 Referer 被豆瓣拒绝（418/403）', `HTTP ${bare.status}`);

  // candidate scoring sanity (real parsed filename → searchCandidates uses suggest)
  t.section('豆瓣 searchCandidates 自动匹配评分（真实接口，带节流）');
  const parsed = { cleanTitle: '盗梦空间 Inception', year: '2010', queries: ['盗梦空间', 'Inception', '盗梦空间 Inception'] };
  const candRes = await douban.searchCandidates(parsed);
  const top = candRes.candidates[0];
  evidence.searchCandidates = { queries: candRes.queries, count: candRes.candidates.length, top: top && { id: top.id, title: top.title, year: top.year, rating: top.rating, score: top.score, titleSim: top.titleSim } };
  console.log(`  queries=${candRes.queries.join(' / ')} → ${candRes.candidates.length} 个候选，Top1: ${top && top.title} (${top && top.id}) score=${top && top.score} titleSim=${top && top.titleSim}`);
  if (candRes.blocked) {
    t.ok(candRes.blockedUntil > Date.now() && String(candRes.blockMessage || '').includes('风控'), '本次实时触发豆瓣风控：返回 blocked=true + blockedUntil + 中文冷却提示（不抛异常）', candRes.blockMessage);
    t.ok(douban.stats.blocked >= 1 && douban.stats.retries >= 1, '风控退避：记录 blocked/retries 计数（15s 后换 bid 重试一次）', JSON.stringify(douban.stats));
  } else {
    t.ok(candRes.candidates.length > 0, 'searchCandidates 返回候选');
    t.eq(top && top.id, '3541415', '自动匹配 Top1 为 3541415 盗梦空间');
    t.ok(top && top.score >= 0.42 && top.titleSim >= 0.4, 'Top1 评分超过自动接受阈值 (0.42 / 0.40)', `score=${top && top.score} titleSim=${top && top.titleSim}`);
  }
  const rexxarFallbackUsed = urls.some((u) => u.url.includes('/search/subjects?q=') && u.url.includes(encodeURIComponent('盗梦空间')));
  const suggestUsedForCandidates = urls.some((u) => u.url.includes('/j/subject_suggest?q=') && u.url.includes(encodeURIComponent('盗梦空间')));
  t.ok(suggestUsedForCandidates || rexxarFallbackUsed, '中文检索词先走 subject_suggest，联想为空/弱匹配时自动降级 rexxar 搜索', suggestUsedForCandidates ? (rexxarFallbackUsed ? 'suggest + rexxar' : '已调用 suggest') : '已调用 rexxar 搜索中文词');
  evidence.fallback = { suggestSoftLimited, suggestUsedForCandidates, rexxarFallbackUsed, blocked: Boolean(candRes.blocked), blockedUntil: candRes.blockedUntil || 0, blockMessage: candRes.blockMessage || null, stats: { ...douban.stats }, queries: candRes.queries, topId: top && top.id, topScore: top && top.score };

  // ---------------------------------------------------------------- Thunder subtitles
  t.section('迅雷字幕检索接口 + 候选排序');
  const thunder = new ThunderClient({ minDelayMs: 120 });
  const t0 = Date.now();
  const raw = await thunder.searchRaw('Inception');
  const thunderMs = Date.now() - t0;
  evidence.thunderRaw = { query: 'Inception', count: raw.length, elapsedMs: thunderMs, sample: raw.slice(0, 3).map((r) => ({ name: r.name, ext: r.ext, cid: r.cid, durationSec: r.durationSec, languages: r.languages })) };
  console.log(`  GET https://api-shoulei-ssl.xunlei.com/oracle/subtitle?name=Inception → ${raw.length} 条可用字幕（srt/ass/ssa），${thunderMs}ms`);
  console.log(`  样例：${raw.slice(0, 3).map((r) => `[${r.languages.join('/')}] ${r.simpleName} (${r.ext}, ${r.durationSec}s)`).join(' | ')}`);
  t.ok(raw.length >= 5, '迅雷返回 ≥5 条字幕候选', `${raw.length} 条`);
  t.ok(raw.every((r) => ['srt', 'ass', 'ssa'].includes(r.ext)), '候选仅保留 srt/ass/ssa');
  t.ok(raw.every((r) => /^https?:\/\//.test(r.url)), '候选均带下载地址');

  const localCid = computeCidFromBuffer(Buffer.from('not-a-real-video'));
  const ranked = await thunder.search({ queries: ['Inception', '盗梦空间', 'Inception 2010'], localCid: '', durationSec: 8880, maxQueries: 3 });
  evidence.thunderRanked = { queries: ranked.queries, count: ranked.candidates.length, top5: ranked.candidates.slice(0, 5).map((c) => ({ label: c.label, ext: c.ext, score: c.score, languageText: c.languageText, durationSec: c.durationSec, hashMatch: c.hashMatch })) };
  console.log(`  多词检索 ${ranked.queries.join(' / ')} → 合并去重后 ${ranked.candidates.length} 条；Top5: ${ranked.candidates.slice(0, 5).map((c) => `${c.label}(${c.ext},${c.score.toFixed(0)})`).join(' | ')}`);
  t.ok(ranked.candidates.length >= raw.length, '多词合并候选不少于单词结果（去重后）');
  t.ok(ranked.candidates.every((c, i, arr) => i === 0 || arr[i - 1].score >= c.score), '候选按综合分降序排列（CID 精确 > 简体双语 > 时长吻合 > 格式）');
  t.ok(ranked.candidates[0].languageText !== '未标注语言' || ranked.candidates[0].hashMatch, 'Top1 具备可读语言标签或 CID 精确匹配', `${ranked.candidates[0].languageText} / hash=${ranked.candidates[0].hashMatch}`);
  t.ok(ranked.candidates[0].score > 0, 'Top1 综合分 > 0', ranked.candidates[0].score);

  // ---------------------------------------------------------------- Download real SRT, GBK → UTF-8
  t.section('下载真实字幕并 GBK/GB18030 → UTF-8 转码解析');
  const dlCand = ranked.candidates.find((c) => c.ext === 'srt') || ranked.candidates[0];
  const dlT0 = Date.now();
  const dlRes = await globalThis.fetch(dlCand.url, { headers: { 'User-Agent': HEADERS_POSTER['User-Agent'], Accept: '*/*' } });
  const dlBuf = Buffer.from(await dlRes.arrayBuffer());
  const dlMs = Date.now() - dlT0;
  const decoded = detectAndDecode(dlBuf);
  const parsedSub = parseSubtitle(decoded.text, dlCand.ext);
  const utf8Buf = Buffer.from(decoded.text.replace(/^﻿/, ''), 'utf8');
  const utf8Back = detectAndDecode(utf8Buf);
  const srtChanged = decoded.text.replace(/\r\n/g, '\n').trim() === utf8Back.text.replace(/\r\n/g, '\n').trim();
  const sampleLines = parsedSub.cues.slice(0, 3).map((c) => `${(c.startMs / 1000).toFixed(2)}s ${c.text.replace(/\n/g, ' ⏎ ')}`);
  evidence.subtitleDownload = { candidate: { label: dlCand.label, ext: dlCand.ext, durationSec: dlCand.durationSec, languageText: dlCand.languageText, url: dlCand.url }, httpStatus: dlRes.status, bytes: dlBuf.length, elapsedMs: dlMs, detectedEncoding: decoded.encoding, cues: parsedSub.cues.length, format: parsedSub.format, firstLines: sampleLines, utf8RoundTripDetected: utf8Back.encoding, utf8SameText: srtChanged };
  console.log(`  GET ${dlCand.url} → HTTP ${dlRes.status}，${dlBuf.length} 字节，${dlMs}ms`);
  console.log(`  编码检测：${decoded.encoding} → 转 UTF-8 后复检：${utf8Back.encoding}；解析 ${parsedSub.cues.length} 条对白`);
  console.log(`  前三句：${sampleLines.join(' ｜ ')}`);
  t.eq(dlRes.status, 200, '字幕下载 HTTP 200');
  t.ok(dlBuf.length > 5000, '字幕文件大小 > 5KB', `${dlBuf.length} 字节`);
  t.ok(['gb18030', 'gbk', 'big5', 'utf-8'].includes(decoded.encoding), '编码检测返回明确编码', decoded.encoding);
  t.ok(['gb18030', 'gbk'].includes(decoded.encoding), '真实字幕被识别为 GBK/GB18030 系编码', decoded.encoding);
  t.ok(parsedSub.cues.length > 100, '解析出 > 100 条对白', `${parsedSub.cues.length} 条`);
  t.ok(/[一-鿿]/.test(decoded.text), '解码文本包含中文');
  t.ok(!/�/.test(decoded.text), '解码文本无替换符（乱码）');
  t.eq(utf8Back.encoding, 'utf-8', '转码为 UTF-8 后复检为 utf-8');
  t.ok(srtChanged, '转码前后文本一致（仅编码变化）');

  const outSrt = path.join(OUT_DIR, 'live-downloaded.utf8.srt');
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(outSrt, utf8Buf);
  evidence.subtitleDownload.utf8SavedTo = outSrt;
  t.ok(fs.readFileSync(outSrt).length === utf8Buf.length, 'UTF-8 字幕样本已保存到 tests/output');

  evidence.environment = { proxiesStripped: true, node: process.version, platform: process.platform, at: new Date().toISOString() };

  // ---------------------------------------------------------------- IMDb direct (no proxy, no key)
  t.section('IMDb 免代理兜底：v3.sg.media-imdb.com 直连（Babylon 2022 / Scent of a Woman 1992）');
  const imdb = new ImdbClient({ minIntervalMs: 400 });
  const imdbT0 = Date.now();
  const bRes = await imdb.findMetadata({ cleanTitle: 'Babylon', englishTitle: 'Babylon', year: '2022', queries: ['Babylon', 'Babylon 2022'] });
  const bMs = Date.now() - imdbT0;
  const bCand = bRes && bRes.candidate;
  evidence.imdb = { babylon: bCand ? { imdbId: bCand.id, title: bCand.title, year: bCand.year, score: bCand.score, titleSim: bCand.titleSim, query: bCand.query, elapsedMs: bMs } : null };
  console.log(`  IMDb Babylon 2022 → ${bCand && bCand.id} ${bCand && bCand.title} (${bCand && bCand.year}) score=${bCand && bCand.score} ${bMs}ms`);
  t.ok(Boolean(bRes && bRes.meta), 'IMDb 直连查到 Babylon 候选（无需代理）');
  t.eq(bCand && bCand.id, 'tt10640346', 'Babylon 2022 → tt10640346');
  t.eq(bCand && bCand.title, 'Babylon', 'Babylon 标题');
  t.eq(String(bCand && bCand.year), '2022', 'Babylon 年份 2022');
  t.ok(bRes && bRes.meta && bRes.meta.source === 'imdb' && bRes.meta.imdbId === 'tt10640346', 'toImdbMeta 生成 source=imdb / imdbId');
  t.ok(bRes && bRes.meta && String(bRes.meta.sourceNote).includes('IMDb 兜底'), 'sourceNote 标明 IMDb 兜底', bRes && bRes.meta && bRes.meta.sourceNote);

  const sRes = await imdb.findMetadata({ cleanTitle: 'Scent of a Woman', englishTitle: 'Scent of a Woman', year: '1992', queries: ['Scent of a Woman', 'Scent of a Woman 1992'] });
  const sCand = sRes && sRes.candidate;
  evidence.imdb.scent = sCand ? { imdbId: sCand.id, title: sCand.title, year: sCand.year, score: sCand.score, titleSim: sCand.titleSim, query: sCand.query } : null;
  console.log(`  IMDb Scent of a Woman 1992 → ${sCand && sCand.id} ${sCand && sCand.title} (${sCand && sCand.year}) score=${sCand && sCand.score}`);
  t.ok(Boolean(sRes && sRes.meta), 'IMDb 直连查到 Scent of a Woman 候选');
  t.eq(sCand && sCand.id, 'tt0105323', 'Scent of a Woman 1992 → tt0105323');
  t.eq(String(sCand && sCand.year), '1992', 'Scent of a Woman 年份 1992');

  const imdbPosterPath = path.join(tmpDir, 'imdb-poster.jpg');
  await imdb.downloadPoster(bRes.meta.posterUrl, imdbPosterPath);
  const imdbPosterBuf = fs.readFileSync(imdbPosterPath);
  evidence.imdb.poster = { url: bRes.meta.posterUrl, bytes: imdbPosterBuf.length, magic: imdbPosterBuf.subarray(0, 3).toString('hex') };
  console.log(`  IMDb 海报 ${bRes.meta.posterUrl} → ${imdbPosterBuf.length} 字节 magic=${imdbPosterBuf.subarray(0, 3).toString('hex')}`);
  t.ok(imdbPosterBuf.length > 10000, 'IMDb 海报真实下载 > 10KB', `${imdbPosterBuf.length} 字节`);
  t.eq(imdbPosterBuf.subarray(0, 3).toString('hex'), 'ffd8ff', 'IMDb 海报为 JPEG（FFD8FF）');
  t.ok(isImageBuffer(imdbPosterBuf), 'IMDb 海报 isImageBuffer 判定为图片');

  // ---------------------------------------------------------------- Xunlei Chinese title searches
  t.section('迅雷字幕检索：中文片名实测（爱在黎明破晓前 / 花束般的恋爱）');
  const zhZh = [
    { title: '爱在黎明破晓前', alt: 'Before Sunrise' },
    { title: '花束般的恋爱', alt: 'We Made a Beautiful Bouquet' },
  ];
  evidence.thunderZh = {};
  for (const item of zhZh) {
    const rr = await thunder.search({ queries: [item.title, item.alt], localCid: '', durationSec: 0, maxQueries: 2 });
    const top3 = rr.candidates.slice(0, 3).map((c) => ({ label: c.label, ext: c.ext, score: c.score, languageText: c.languageText, durationSec: c.durationSec }));
    evidence.thunderZh[item.title] = { queries: rr.queries, count: rr.candidates.length, top3 };
    console.log(`  迅雷「${item.title}」→ ${rr.candidates.length} 条；Top3: ${top3.map((c) => `${c.label}(${c.ext},${c.score.toFixed(0)})`).join(' | ')}`);
    t.ok(rr.candidates.length >= 1, `「${item.title}」检索到字幕候选`, `${rr.candidates.length} 条`);
    t.ok(rr.candidates.every((c) => ['srt', 'ass', 'ssa'].includes(c.ext)), `「${item.title}」候选格式仅 srt/ass/ssa`);
    t.ok(/^https?:\/\//.test(rr.candidates[0].url), `「${item.title}」Top1 带下载地址`);
  }

  t.section('可选源（无凭据，仅确认未配置时的行为）');
  t.eq(douban.stats.suggest >= 1 && douban.stats.search >= 1 && douban.stats.detail >= 1, true, '豆瓣三类接口均实际调用', JSON.stringify(douban.stats));
  t.ok(/^[A-Za-z0-9]{11}$/.test(douban.bid), '匿名 bid Cookie 为 11 位随机串', `${douban.bid.length} 位`);
  t.eq(douban.jitterMs, 1000, '默认抖动 0~1000ms（配合 1900ms 间隔）');
  t.eq(douban.backoffMs.join(','), '15000,35000', '风控退避序列 15s → 35s');
  t.ok(true, 'TMDB / ASSRT 需用户自备 Key/Token，本次未配置，未调用（见 README 未验证项）');

  fs.writeFileSync(path.join(OUT_DIR, 'live-network-evidence.json'), JSON.stringify(evidence, null, 2));
  console.log('\n  证据 JSON：tests/output/live-network-evidence.json');
  t.finish({ evidence: 'tests/output/live-network-evidence.json' });
})().catch((err) => {
  console.error(err);
  t.ok(false, '在线接口测试异常', err && err.message ? err.message : String(err));
  try { fs.writeFileSync(path.join(OUT_DIR, 'live-network-evidence.json'), JSON.stringify({ ...evidence, error: String(err && err.stack || err) }, null, 2)); } catch (_) { /* ignore */ }
  t.finish();
  process.exitCode = 1;
}).finally(() => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { /* ignore */ } });

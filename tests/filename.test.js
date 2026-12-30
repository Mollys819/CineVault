'use strict';
const { suite } = require('./helpers');
const { parseFilename, isVideoFile, isSampleOrTrailer, isNonMovieMediaName, VIDEO_EXTENSIONS } = require('../src/core/filename-parser');

const t = suite('filename');

t.section('英文片名 + 技术标签');
{
  const p = parseFilename('Inception.2010.1080p.BluRay.x264.DTS-HD.MA.5.1-FGT.mkv');
  t.eq(p.cleanTitle, 'Inception', 'Inception 清洗片名');
  t.eq(p.year, '2010', 'Inception 年份');
  t.eq(p.queries.join('|'), 'Inception', 'Inception 检索词');
  t.eq(p.isChinese, false, 'Inception 非中文');
  t.eq(p.rawFilename, 'Inception.2010.1080p.BluRay.x264.DTS-HD.MA.5.1-FGT.mkv', '保留原始文件名');
  t.eq(p.rawStem, 'Inception.2010.1080p.BluRay.x264.DTS-HD.MA.5.1-FGT', '保留原始文件名词干');

  const dark = parseFilename('The.Dark.Knight.2008.2160p.UHD.BluRay.REMUX.HDR.HEVC.TrueHD.7.1.Atmos-FGT.mkv');
  t.eq(dark.cleanTitle, 'The Dark Knight', 'The Dark Knight 清洗');
  t.eq(dark.year, '2008', 'The Dark Knight 年份');

  const spider = parseFilename('Spider-Man.No.Way.Home.2021.720p.WEB-DL.H.264.AAC-SPARKS.mp4');
  t.eq(spider.cleanTitle, 'Spider-Man No Way Home', 'Spider-Man 清洗');
  t.eq(spider.year, '2021', 'Spider-Man 年份');

  const parasite = parseFilename('Parasite (2019) [1080p] [BluRay] [5.1] [YTS.MX].mp4');
  t.eq(parasite.cleanTitle, 'Parasite', 'Parasite 清洗');
  t.eq(parasite.year, '2019', 'Parasite 年份');

  const inter = parseFilename('Interstellar.2014.IMAX.2160p.WEB-DL.DDP5.1.Atmos.HDR10+.HEVC-EDITH.mkv');
  t.eq(inter.cleanTitle, 'Interstellar', 'Interstellar 清洗');
  t.eq(inter.year, '2014', 'Interstellar 年份');
}

t.section('中英文混合片名');
{
  const p = parseFilename('盗梦空间.Inception.2010.蓝光1080P.国英双语.中英双字.mp4');
  t.eq(p.cleanTitle, '盗梦空间 Inception', '中英混合清洗');
  t.eq(p.year, '2010', '中英混合年份');
  t.eq(p.chineseTitle, '盗梦空间', '提取中文片名');
  t.eq(p.englishTitle, 'Inception', '提取英文片名');
  t.eq(p.queries[0], '盗梦空间', '中文检索词优先');
  t.ok(p.queries.includes('Inception'), '同时提供英文检索词', p.queries.join(' | '));
  t.eq(p.isChinese, true, '标记中文');

  const shaw = parseFilename('肖申克的救赎.The.Shawshank.Redemption.1994.1080p.BluRay.x265.10bit.AAC.中英字幕.mkv');
  t.eq(shaw.cleanTitle, '肖申克的救赎 The Shawshank Redemption', '肖申克的救赎 清洗');
  t.eq(shaw.year, '1994', '肖申克的救赎 年份');
  t.eq(shaw.chineseTitle, '肖申克的救赎', '中文主标题保留“的”');
  t.eq(shaw.englishTitle, 'The Shawshank Redemption', '英文标题');

  const earth2 = parseFilename('流浪地球2.The.Wandering.Earth.II.2023.2160p.WEB-DL.H265.60fps.DTS5.1.MP4-BANDI.mkv');
  t.eq(earth2.cleanTitle, '流浪地球2 The Wandering Earth II', '流浪地球2 清洗');
  t.eq(earth2.year, '2023', '流浪地球2 年份');
  t.eq(earth2.chineseTitle, '流浪地球2', '中文片名保留数字 2');
  t.eq(earth2.englishTitle, 'The Wandering Earth II', '英文片名不带游离数字');
}

t.section('中文片名 + 广告/版本/画质标签');
{
  const ad1 = parseFilename('【电影天堂www.dy2018.com】盗梦空间.2010.HD1280高清中字.mp4');
  t.eq(ad1.cleanTitle, '盗梦空间', '前置【电影天堂…】广告标签被清洗');
  t.eq(ad1.year, '2010', '广告样本年份');

  const ad2 = parseFilename('[阳光电影www.ygdy8.com]流浪地球.2019.BD.1080p.国语中字.mkv');
  t.eq(ad2.cleanTitle, '流浪地球', '前置[阳光电影…]被清洗');
  t.eq(ad2.year, '2019', '流浪地球年份');

  const ad3 = parseFilename('[广告]三体.2023.S01E01.4K.HDR.国语中字.mp4');
  t.eq(ad3.cleanTitle, '三体', '[广告] 标签被清洗');
  t.eq(ad3.year, '2023', '三体年份');

  const bullet = parseFilename('让子弹飞.2010.未删减版.蓝光1080p.中字.mkv');
  t.eq(bullet.cleanTitle, '让子弹飞', '未删减版/蓝光/中字 后缀被清洗');
  t.eq(bullet.year, '2010', '让子弹飞年份');

  const pure = parseFilename('盗梦空间.2010.国语中字.蓝光原盘.杜比视界.mkv');
  t.eq(pure.cleanTitle, '盗梦空间', '纯中文标签全部清洗');
  t.eq(pure.year, '2010', '年份紧跟片名');

  const noYear = parseFilename('霸王别姬.修复版.1080p.中字.mkv');
  t.eq(noYear.cleanTitle, '霸王别姬', '无年份中文片名');
  t.eq(noYear.year, null, '无年份时为 null');
}

t.section('扩展名与样片/预告片判断');
{
  for (const ext of VIDEO_EXTENSIONS) t.eq(isVideoFile(`movie${ext}`), true, `识别视频扩展名 ${ext}`);
  t.eq(isVideoFile('movie.mp4'), true, '大写/普通 mp4');
  t.eq(isVideoFile('poster.jpg'), false, '图片不是视频');
  t.eq(isVideoFile('movie.nfo'), false, 'nfo 不是视频');
  t.eq(isVideoFile('movie.srt'), false, '字幕不是视频');
  t.eq(isSampleOrTrailer('Inception.2010.SAMPLE.mkv'), true, 'sample 文件被忽略');
  t.eq(isSampleOrTrailer('Inception.trailer.mp4'), true, 'trailer 文件被忽略');
  t.eq(isSampleOrTrailer('Inception.2010.Teaser.mp4'), true, 'teaser 文件被忽略');
  t.eq(isSampleOrTrailer('预告片.mp4'), true, '中文预告片被忽略');
  t.eq(isSampleOrTrailer('Movie.2010.花絮.mp4'), true, '花絮被忽略');
  t.eq(isSampleOrTrailer('Sampler.2010.mkv'), false, 'Sampler 整词不误伤');
  t.eq(isSampleOrTrailer('Inception.2010.mkv'), false, '正常影片不误判');
}


t.section('V2 真实漏网文件名：站点前缀 / 画质字幕连写 / 方括号片名');
{
  const p1 = parseFilename('余命10年.1080p.BD中字[66影视www.66Ys.Co].mp4');
  t.eq(p1.cleanTitle, '余命10年', '剥离 [66影视www.66Ys.Co] 广告标签与 BD中字');
  t.eq(p1.year, null, '余命10年 无年份');
  t.ok(p1.queries.includes('余命10年'), '余命10年 检索词', p1.queries.join('|'));
  t.ok(!/66影视|66Ys|BD中字/i.test(p1.cleanTitle), '广告与画质字幕标签不残留');

  const p2 = parseFilename('阳光电影www.ygdy8.com.花束般的恋爱.2021.BD.1080P.日语中字.mkv');
  t.eq(p2.cleanTitle, '花束般的恋爱', '剥离无括号站点前缀 阳光电影www.ygdy8.com 与 日语中字');
  t.eq(p2.year, '2021', '花束般的恋爱 年份 2021');
  t.ok(p2.queries.includes('花束般的恋爱'), '花束般的恋爱 检索词', p2.queries.join('|'));

  const p3 = parseFilename('[爱在日落黄昏时].Before.Sunset.2004.CC.BluRay.1080p.x264.DTS-CMCT.mkv');
  t.eq(p3.cleanTitle, '爱在日落黄昏时 Before Sunset', '方括号内中文片名 + 外部英文名组合');
  t.eq(p3.chineseTitle, '爱在日落黄昏时', 'chineseTitle 提取方括号内片名');
  t.eq(p3.englishTitle, 'Before Sunset', 'englishTitle 保留外部英文名');
  t.eq(p3.year, '2004', '爱在日落黄昏时 年份 2004');
  t.ok(p3.queries.includes('爱在日落黄昏时') && p3.queries.includes('Before Sunset'), '中英文双词进入 queries', p3.queries.join('|'));
  t.eq(p3.primaryQuery, '爱在日落黄昏时', 'primaryQuery 优先括号内中文片名');
  t.ok(!/CMCT|1080p|BluRay/i.test(p3.cleanTitle), '技术标签不残留');
}

t.section('V2 相机/手机流水号文件识别 isNonMovieMediaName');
{
  for (const f of ['A001_01011234_C001.mp4', 'DSC01234.MOV', 'DSC_0001.MP4', 'IMG_1234.MP4', 'VID_20220101_123456.mp4', 'lv_0_20230101010101.mp4', 'A012_01012345_C002.mp4', 'DJI_0042.MP4', 'GOPR0001.MP4', 'MVI_1234.MOV', 'PXL_20220101_123456789.mp4']) {
    t.eq(isNonMovieMediaName(f), true, `流水号文件识别：${f}`);
  }
  for (const f of ['Inception.2010.mkv', '流浪地球2.2023.mp4', 'A.Beautiful.Mind.2001.mkv', 'The.Dark.Knight.2008.1080p.mkv', '让子弹飞.2010.mkv', 'Dune.2021.1080p.mkv', 'Up.2009.1080p.mkv']) {
    t.eq(isNonMovieMediaName(f), false, `正常影片不误判：${f}`);
  }
}

t.section('V1.3 剧集识别：S01E01 / EP03 / 第05集 / 多集 / 2x03 与电影不误判');
{
  const s1 = parseFilename('Breaking.Bad.S01E01.1080p.BluRay.x264.mkv');
  t.eq(s1.isSeries, true, 'Breaking Bad S01E01 识别为剧集');
  t.eq(s1.season, 1, 'S01E01 season=1');
  t.eq(s1.episode, 1, 'S01E01 episode=1');
  t.eq(s1.episodeTag, 'S01E01', 'S01E01 episodeTag');
  t.eq(s1.seriesTitle, 'Breaking Bad', 'S01E01 seriesTitle');
  t.ok(Boolean(s1.seriesKey), 'S01E01 生成 seriesKey');

  const s2 = parseFilename('Breaking.Bad.S01E02.1080p.BluRay.x264.mkv');
  t.eq(s2.isSeries, true, 'Breaking Bad S01E02 识别为剧集');
  t.eq(s2.seriesKey, s1.seriesKey, '同剧不同集共享一致的 seriesKey');
  t.eq(s2.episode, 2, 'S01E02 episode=2');

  const s3 = parseFilename('繁花.EP03.4K.WEB-DL.mp4');
  t.eq(s3.isSeries, true, '繁花 EP03 识别为剧集');
  t.eq(s3.episode, 3, 'EP03 episode=3');
  t.eq(s3.seriesTitle, '繁花', 'EP03 seriesTitle=繁花');

  const s4 = parseFilename('三体.第05集.2023.1080p.mkv');
  t.eq(s4.isSeries, true, '三体 第05集 识别为剧集');
  t.eq(s4.episode, 5, '第05集 episode=5');
  t.eq(s4.seriesTitle, '三体', '第05集 seriesTitle=三体');

  const s5 = parseFilename('Game.of.Thrones.S01E01E02.1080p.mkv');
  t.eq(s5.isSeries, true, '双集 S01E01E02 识别为剧集');
  t.eq(s5.season, 1, 'S01E01E02 season=1');
  t.eq(s5.episode, 1, 'S01E01E02 episode=1');
  t.eq(s5.episodeEnd, 2, 'S01E01E02 episodeEnd=2');

  const s6 = parseFilename('权力的游戏.第2季第04集.1080p.mkv');
  t.eq(s6.isSeries, true, '中文 第2季第04集 识别为剧集');
  t.eq(s6.season, 2, '第2季 season=2');
  t.eq(s6.episode, 4, '第04集 episode=4');

  const s7 = parseFilename('The.Office.2x03.720p.mkv');
  t.eq(s7.isSeries, true, '2x03 格式识别为剧集');
  t.eq(s7.season, 2, '2x03 season=2');
  t.eq(s7.episode, 3, '2x03 episode=3');

  const m1 = parseFilename('Inception.2010.1080p.BluRay.mkv');
  t.eq(m1.isSeries, false, '普通电影 Inception 不误判为剧集');
  const m2 = parseFilename('流浪地球2.2023.4K.mp4');
  t.eq(m2.isSeries, false, '续集电影 流浪地球2 不误判为剧集');
}

t.finish();

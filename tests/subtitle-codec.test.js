'use strict';
const { suite } = require('./helpers');
const {
  detectAndDecode, parseSubtitle, parseSrt, parseAss, rewriteSubtitle, toVtt, mediaEndMs, stripMarkup,
  parseSrtTime, parseAssTime,
} = require('../src/core/subtitle-codec');

const t = suite('subtitle-codec');

// GBK-encoded SRT: 3 cues with Chinese text (generated with Python gbk codec)
const GBK_SRT_B64 = 'MQ0KMDA6MDA6MDEsMDAwIC0tPiAwMDowMDowNCwyMDANCtXiyse88szl1tDOxNfWxLujrLLiytRHQkux4MLroaMNCg0KMg0KMDA6MDA6MDUsNTAwIC0tPiAwMDowMDowOCwwMDANCjxpPrXatv6+5LbUsNejusTjusOjrMrAveejoTwvaT4NCg0KMw0KMDA6MDA6MDksMDAwIC0tPiAwMDowMDoxMiw1MDANCiAgtdrI/b7ko6y6rLHqteOjuqG4serM4qG5oaqhqr3hyvihow0K';
// GBK-encoded ASS: 2 dialogues, one with \N and {\fad}
const GBK_ASS_B64 = 'W1NjcmlwdCBJbmZvXQpUaXRsZTogdGVzdApTY3JpcHRUeXBlOiB2NC4wMCsKCltWNCsgU3R5bGVzXQpGb3JtYXQ6IE5hbWUsIEZvbnRuYW1lLCBGb250c2l6ZSwgUHJpbWFyeUNvbG91ciwgU2Vjb25kYXJ5Q29sb3VyLCBPdXRsaW5lQ29sb3VyLCBCYWNrQ29sb3VyLCBCb2xkLCBJdGFsaWMsIFVuZGVybGluZSwgU3RyaWtlT3V0LCBTY2FsZVgsIFNjYWxlWSwgU3BhY2luZywgQW5nbGUsIEJvcmRlclN0eWxlLCBPdXRsaW5lLCBTaGFkb3csIEFsaWdubWVudCwgTWFyZ2luTCwgTWFyZ2luUiwgTWFyZ2luViwgRW5jb2RpbmcKU3R5bGU6IERlZmF1bHQszqLI7dHFutosNDgsJkgwMEZGRkZGRiwmSDAwMDAwMEZGLCZIMDAwMDAwMDAsJkg4MDAwMDAwMCwwLDAsMCwwLDEwMCwxMDAsMCwwLDEsMiwwLDIsMjAsMjAsMjAsMQoKW0V2ZW50c10KRm9ybWF0OiBMYXllciwgU3RhcnQsIEVuZCwgU3R5bGUsIE5hbWUsIE1hcmdpbkwsIE1hcmdpblIsIE1hcmdpblYsIEVmZmVjdCwgVGV4dApEaWFsb2d1ZTogMCwwOjAwOjAxLjAwLDA6MDA6MDQuNTAsRGVmYXVsdCwsMCwwLDAsLHtcZmFkKDIwMCwyMDApfbXa0rvQ0FxOtdq2/tDQCkRpYWxvZ3VlOiAwLDA6MDA6MDUuMjUsMDowMDowNy43NSxEZWZhdWx0LCwwLDAsMCws1Nm8+6OsysC956OhCg==';

t.section('编码检测：GBK / GB18030 → Unicode 文本');
{
  const gbk = Buffer.from(GBK_SRT_B64, 'base64');
  const dec = detectAndDecode(gbk);
  t.ok(['gb18030', 'gbk'].includes(dec.encoding), 'GBK 字节被识别为 gb18030 系编码', dec.encoding);
  t.ok(dec.text.includes('这是简体中文字幕，测试GBK编码。'), 'GBK 解码后中文正确', dec.text.split(/\r?\n/)[2]);
  t.ok(dec.text.includes('第二句对白：你好，世界！'), 'GBK 第二句中文正确');
  const parsed = parseSubtitle(dec.text, 'srt');
  t.eq(parsed.cues.length, 3, 'GBK SRT 解析出 3 条对白');
  t.eq(parsed.cues[1].text, '第二句对白：你好，世界！', 'HTML 标签 <i> 被清理');
  t.eq(parsed.cues[0].startMs, 1000, '第一条开始 1000ms');
  t.eq(parsed.cues[2].endMs, 12500, '第三条结束 12500ms');
}

t.section('编码检测：UTF-8 / UTF-8 BOM / UTF-16 LE / UTF-16 BE');
{
  const srt = '1\n00:00:01,000 --> 00:00:03,000\nUTF-8 中文字幕 ok\n';
  const plain = detectAndDecode(Buffer.from(srt, 'utf8'));
  t.eq(plain.encoding, 'utf-8', 'UTF-8 识别');
  t.ok(plain.text.includes('UTF-8 中文字幕 ok'), 'UTF-8 解码正确');

  const bom = detectAndDecode(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(srt, 'utf8')]));
  t.eq(bom.encoding, 'utf-8-bom', 'UTF-8 BOM 识别');
  t.ok(!bom.text.startsWith('﻿'), 'BOM 被去除');
  t.ok(bom.text.startsWith('1\n'), 'BOM 后正文正确');

  const u16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(srt, 'utf16le')]);
  const d16le = detectAndDecode(u16le);
  t.eq(d16le.encoding, 'utf-16le', 'UTF-16LE BOM 识别');
  t.ok(d16le.text.includes('UTF-8 中文字幕 ok'), 'UTF-16LE 解码正确');

  const u16beBody = Buffer.from(srt, 'utf16le');
  for (let i = 0; i + 1 < u16beBody.length; i += 2) { const tmp = u16beBody[i]; u16beBody[i] = u16beBody[i + 1]; u16beBody[i + 1] = tmp; }
  const u16be = Buffer.concat([Buffer.from([0xfe, 0xff]), u16beBody]);
  const d16be = detectAndDecode(u16be);
  t.eq(d16be.encoding, 'utf-16be', 'UTF-16BE BOM 识别');
  t.ok(d16be.text.includes('UTF-8 中文字幕 ok'), 'UTF-16BE 解码正确');

  // UTF-16LE without BOM (NUL pattern)
  const noBom = Buffer.from(srt, 'utf16le');
  const dNoBom = detectAndDecode(noBom);
  t.ok(dNoBom.encoding === 'utf-16le' && dNoBom.text.includes('UTF-8 中文字幕 ok'), '无 BOM UTF-16LE 依据 NUL 分布识别', dNoBom.encoding);
}

t.section('SRT 解析与时间格式');
{
  t.eq(parseSrtTime('00:00:01,000'), 1000, 'SRT 时间 00:00:01,000');
  t.eq(parseSrtTime('01:02:03,456'), 3723456, 'SRT 时间 01:02:03,456');
  t.eq(parseSrtTime('00:00:04.200'), 4200, 'SRT 兼容点号毫秒');
  const srt = '1\n00:00:01,000 --> 00:00:04,000\n第一行\n{\\an8}第二行 <font color="#fff">彩色</font>\n\n2\n00:00:05,500 --> 00:00:07,000\n<i>斜体</i>\n';
  const p = parseSrt(srt);
  t.eq(p.cues.length, 2, 'SRT 两条');
  t.ok(p.cues[0].text.includes('第一行') && p.cues[0].text.includes('第二行') && p.cues[0].text.includes('彩色'), 'SRT 多行/标签文本保留', p.cues[0].text);
  t.ok(!/\{\\an8\}|<\/?font|<\/?i>/.test(p.cues[0].text + p.cues[1].text), 'SRT 样式标签被清理', `${p.cues[0].text} / ${p.cues[1].text}`);
  t.eq(mediaEndMs(p.cues), 7000, 'mediaEndMs 取最后结束时间');
}

t.section('ASS 解析（GBK 源）与时间格式');
{
  t.eq(parseAssTime('0:00:01.50'), 1500, 'ASS 时间 0:00:01.50');
  t.eq(parseAssTime('1:02:03.45'), 3723450, 'ASS 时间 1:02:03.45');
  const ass = Buffer.from(GBK_ASS_B64, 'base64');
  const dec = detectAndDecode(ass);
  t.ok(['gb18030', 'gbk'].includes(dec.encoding), 'GBK ASS 识别', dec.encoding);
  const p = parseAss(dec.text);
  t.eq(p.cues.length, 2, 'ASS 解析出 2 条 Dialogue');
  t.eq(p.cues[0] && p.cues[0].startMs, 1000, 'ASS 第一条开始');
  t.eq(p.cues[0] && p.cues[0].endMs, 4500, 'ASS 第一条结束');
  t.ok(Boolean(p.cues[0]) && p.cues[0].text.includes('第一行') && p.cues[0].text.includes('第二行'), 'ASS \\N 转为换行且文本保留', JSON.stringify(p.cues[0] && p.cues[0].text));
  t.ok(Boolean(p.cues[0]) && !/\\fad|\{|\}/.test(p.cues[0].text), 'ASS 特效标签移除', p.cues[0] && p.cues[0].text);
  t.eq(p.cues[1] && p.cues[1].text, '再见，世界！', 'ASS 第二条中文正确');
  const parsed2 = parseSubtitle(dec.text, 'ass');
  t.eq(parsed2.format, 'ass', '自动识别 ASS 格式');
}

t.section('时间轴重写：偏移 + 帧率缩放（SRT 与 ASS）');
{
  const srt = '1\n00:00:10,000 --> 00:00:12,000\n偏移测试\n\n2\n00:00:20,000 --> 00:00:22,500\n第二句\n';
  const shifted = rewriteSubtitle(srt, 'srt', { scale: 1, offsetMs: -4500 });
  const p = parseSrt(shifted);
  t.eq(p.cues[0].startMs, 5500, 'SRT 偏移 -4.5s 后开始 5500ms');
  t.eq(p.cues[0].endMs, 7500, 'SRT 偏移 -4.5s 后结束 7500ms');
  t.eq(p.cues[1].startMs, 15500, 'SRT 第二条开始 15500ms');
  t.ok(!/-->/.test(p.cues[0].text), '重写后结构仍为合法 SRT');

  // frame-rate drift: subtitle times must be multiplied by 25/23.976 then offset
  const scale = 25 / 23.976;
  const drift = rewriteSubtitle(srt, 'srt', { scale, offsetMs: -1000 });
  const pd = parseSrt(drift);
  t.near(pd.cues[0].startMs, Math.round(10000 * scale - 1000), 2, 'SRT 帧率缩放+偏移 第一条开始', 'ms');
  t.near(pd.cues[1].endMs, Math.round(22500 * scale - 1000), 2, 'SRT 帧率缩放+偏移 第二条结束', 'ms');

  // negative clamp: cue before zero must not produce negative timestamps
  const early = rewriteSubtitle(srt, 'srt', { scale: 1, offsetMs: -30000 });
  t.ok(!/-\d/.test(early.split(/\n/).filter((l) => l.includes('-->')).join(' ')), '负时间被钳制为 0 而非负值', early.split('\n')[1]);

  const ass = '[Script Info]\nTitle: t\n\n[V4+ Styles]\nFormat: Name, Fontname\nStyle: Default,Arial\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:10.00,0:00:12.00,Default,,0,0,0,,第一行\\N第二行\nDialogue: 0,0:00:20.00,0:00:22.50,Default,,0,0,0,,再见\n';
  const assShift = rewriteSubtitle(ass, 'ass', { scale: 1, offsetMs: 4500 });
  const pa = parseAss(assShift);
  t.eq(pa.cues[0].startMs, 14500, 'ASS 偏移 +4.5s 开始 14500ms');
  t.eq(pa.cues[0].endMs, 16500, 'ASS 偏移 +4.5s 结束 16500ms');
  t.ok(pa.cues[0].text.includes('第一行') && pa.cues[0].text.includes('第二行'), 'ASS 重写保留 \\N 文本与样式段', JSON.stringify(pa.cues[0].text));
  t.ok(assShift.includes('[V4+ Styles]') && assShift.includes('Style: Default,Arial'), 'ASS 样式与头部原样保留');
  t.ok(assShift.includes('Dialogue: 0,0:00:14.50,0:00:16.50,Default'), 'ASS 时间戳以 H:MM:SS.cc 重写', assShift.split('\n').filter((l) => l.startsWith('Dialogue')).join(' || '));
  const assDrift = rewriteSubtitle(ass, 'ass', { scale, offsetMs: 0 });
  const pad = parseAss(assDrift);
  t.near(pad.cues[1].startMs, Math.round(20000 * scale), 15, 'ASS 帧率缩放 第二条开始', 'ms');
  t.ok(assDrift.includes('[Script Info]') && assDrift.includes('Title: t'), 'ASS 帧率缩放保留 Script Info');
}

t.section('WebVTT 转换与文本清理');
{
  const cues = [{ startMs: 1000, endMs: 3000, text: '第一句\n第二行' }, { startMs: 3661000, endMs: 3665500, text: '含 <尖括号> & 符号' }];
  const vtt = toVtt(cues);
  t.ok(vtt.startsWith('WEBVTT'), 'VTT 以 WEBVTT 开头', vtt.split('\n')[0]);
  t.ok(vtt.includes('00:00:01.000 --> 00:00:03.000'), 'VTT 时间格式（点号毫秒）');
  t.ok(vtt.includes('01:01:01.000 --> 01:01:05.500'), 'VTT 超过 1 小时格式');
  t.ok(vtt.includes('第一句\n第二行'), 'VTT 保留多行对白');
  t.ok(vtt.includes('&lt;尖括号&gt; &amp; 符号'), 'VTT 转义尖括号与 &', vtt.split('\n').slice(-3).join(' / '));
  t.eq(stripMarkup('<i>斜体</i> {\\an8}正常'), '斜体 正常', 'stripMarkup 去除标签');
}

t.finish();

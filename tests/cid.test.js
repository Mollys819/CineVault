'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { suite } = require('./helpers');
const { computeCid, computeCidFromBuffer, MIN_SIZE, CHUNK } = require('../src/core/subtitle-hash');

const t = suite('cid');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-cid-'));

(async () => {
  t.section('常量');
  t.eq(CHUNK, 0x5000, '分块大小 0x5000 (20480B)');
  t.eq(MIN_SIZE, 0xF000, '阈值 0xF000 (61440B)');

  t.section('小文件（<0xF000）：整文件 SHA1 大写');
  {
    const buf = Buffer.alloc(4096);
    for (let i = 0; i < buf.length; i += 1) buf[i] = (i * 31 + 7) & 0xff;
    const file = path.join(tmpDir, 'small.srt');
    fs.writeFileSync(file, buf);
    const expect = crypto.createHash('sha1').update(buf).digest('hex').toUpperCase();
    const cid = await computeCid(file);
    t.eq(cid, expect, '4096B 小文件 CID = 整文件 SHA1 大写');
    t.eq(cid, cid.toUpperCase(), 'CID 为大写十六进制');
    t.eq(cid.length, 40, 'SHA1 长度 40');
    t.eq(computeCidFromBuffer(buf), expect, 'computeCidFromBuffer 一致');

    const justBelow = Buffer.alloc(MIN_SIZE - 1, 0x41);
    const f2 = path.join(tmpDir, 'just-below.srt');
    fs.writeFileSync(f2, justBelow);
    t.eq(await computeCid(f2), crypto.createHash('sha1').update(justBelow).digest('hex').toUpperCase(), '0xEFFF 字节仍走整文件 SHA1');
  }

  t.section('大文件（>=0xF000）：offset 0 / floor(size/3) / size-0x5000 三段拼接');
  {
    const size = 0x20000 + 12345; // non-aligned size to exercise floor(size/3)
    const buf = Buffer.alloc(size);
    let seed = 0x12345678;
    for (let i = 0; i < size; i += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      buf[i] = seed & 0xff;
    }
    const file = path.join(tmpDir, 'large.srt');
    fs.writeFileSync(file, buf);
    const off2 = Math.floor(size / 3);
    const expect = crypto.createHash('sha1')
      .update(buf.subarray(0, CHUNK))
      .update(buf.subarray(off2, off2 + CHUNK))
      .update(buf.subarray(size - CHUNK, size))
      .digest('hex').toUpperCase();
    const cid = await computeCid(file);
    t.eq(cid, expect, `size=${size} 三段拼接 SHA1 正确`);
    t.eq(computeCidFromBuffer(buf), expect, 'computeCidFromBuffer 大文件一致');

    // Prove it differs from whole-file hash and from other sampling schemes
    const whole = crypto.createHash('sha1').update(buf).digest('hex').toUpperCase();
    t.ok(cid !== whole, '大文件 CID 不等于整文件 SHA1（确实按小米算法采样）');
    const wrongThird = Buffer.concat([buf.subarray(0, CHUNK), buf.subarray(Math.floor(size / 3) + 1, Math.floor(size / 3) + 1 + CHUNK), buf.subarray(size - CHUNK)]);
    t.ok(cid !== crypto.createHash('sha1').update(wrongThird).digest('hex').toUpperCase(), '对偏移敏感：offset 错 1 字节结果不同');

    // Only middle chunk changes → CID changes
    const buf2 = Buffer.from(buf);
    buf2[off2 + 100] ^= 0xff;
    const f3 = path.join(tmpDir, 'large2.srt');
    fs.writeFileSync(f3, buf2);
    t.ok((await computeCid(f3)) !== cid, '改动中段采样字节会改变 CID');
    // Change outside sampled regions → CID unchanged
    const buf3 = Buffer.from(buf);
    buf3[CHUNK + 50] ^= 0xff; // between chunk 0 end and off2 start (off2 ≈ 44k > CHUNK=20480)
    t.ok(CHUNK + 50 < off2, '构造的未采样区间有效');
    const f4 = path.join(tmpDir, 'large3.srt');
    fs.writeFileSync(f4, buf3);
    t.eq(await computeCid(f4), cid, '仅改动未采样区间不影响 CID');
  }

  t.section('恰好 0xF000 字节');
  {
    const buf = Buffer.alloc(MIN_SIZE);
    for (let i = 0; i < buf.length; i += 1) buf[i] = (i * 7 + 3) & 0xff;
    const file = path.join(tmpDir, 'exact.srt');
    fs.writeFileSync(file, buf);
    const off2 = Math.floor(MIN_SIZE / 3);
    const expect = crypto.createHash('sha1')
      .update(buf.subarray(0, CHUNK)).update(buf.subarray(off2, off2 + CHUNK)).update(buf.subarray(MIN_SIZE - CHUNK, MIN_SIZE))
      .digest('hex').toUpperCase();
    t.eq(await computeCid(file), expect, '恰好 0xF000 字节进入三段采样分支');
    const whole = crypto.createHash('sha1').update(buf).digest('hex').toUpperCase();
    // At exactly 3 x 0x5000 the three windows are contiguous and cover the whole file (边界自洽).
    t.eq(expect, whole, '恰好 0xF000 时三段窗口首尾相接，结果与整文件 SHA1 一致（边界自洽）');
  }

  t.section('空文件与真实大文件读取（随机访问）');
  {
    const empty = path.join(tmpDir, 'empty.srt');
    fs.writeFileSync(empty, Buffer.alloc(0));
    t.eq(await computeCid(empty), crypto.createHash('sha1').update(Buffer.alloc(0)).digest('hex').toUpperCase(), '空文件 = 空 SHA1');
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });
  t.finish();
})().catch((err) => { console.error(err); process.exitCode = 1; });

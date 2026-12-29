'use strict';

/**
 * Pure-Node safe ZIP archive reader for subtitle packages (Subdl / SubSource / Assrt).
 * Security guardrails:
 *  - Zip-Slip defense: rejects absolute paths, Windows drive letters, null bytes, backslashes traversing `..`,
 *    or any normalized relative path starting with `..`.
 *  - Symlink defense: ignores POSIX symlink entries (mode 0o120000).
 *  - Zip-Bomb defense: caps max entries (200), max uncompressed single entry (20 MB), max total uncompressed (40 MB),
 *    and max inflation ratio (100x for entries > 64 KB).
 *  - Supports Stored (method 0) and Deflate (method 8) entries without native dependencies.
 */

const path = require('node:path');
const zlib = require('node:zlib');
const { scoreLanguageForTarget } = require('./subtitle-lang');

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

const SUBTITLE_EXTS = new Set(['.srt', '.ass', '.ssa', '.vtt']);

const DEFAULT_LIMITS = {
  maxEntries: 200,
  maxEntryBytes: 20 * 1024 * 1024,
  maxTotalBytes: 40 * 1024 * 1024,
  maxCompressionRatio: 100,
};

/**
 * Validate a ZIP entry filename against path traversal / Zip-Slip attacks.
 * Returns sanitized POSIX relative path or throws an Error with code `ZIP_SLIP`.
 */
function sanitizeZipEntryName(rawName) {
  const name = String(rawName || '');
  if (!name) throw Object.assign(new Error('Empty zip entry name'), { code: 'ZIP_SLIP' });
  if (name.includes('\0')) throw Object.assign(new Error(`Null byte in zip entry: ${name}`), { code: 'ZIP_SLIP' });
  const unified = name.replace(/\\/g, '/');
  if (unified.startsWith('/') || /^[a-zA-Z]:/.test(unified)) {
    throw Object.assign(new Error(`Absolute path in zip entry: ${name}`), { code: 'ZIP_SLIP' });
  }
  const parts = unified.split('/');
  for (const seg of parts) {
    if (seg === '..') {
      throw Object.assign(new Error(`Path traversal (..) in zip entry: ${name}`), { code: 'ZIP_SLIP' });
    }
  }
  const normalized = path.posix.normalize(unified);
  if (normalized === '..' || normalized.startsWith('../') || path.posix.isAbsolute(normalized)) {
    throw Object.assign(new Error(`Unsafe normalized zip path: ${name}`), { code: 'ZIP_SLIP' });
  }
  return normalized;
}

function findEocdOffset(buf) {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen <= buf.length) return i;
    }
  }
  return -1;
}

/**
 * Parse a ZIP buffer and return safe entries `{ name, ext, buffer, compressedSize, uncompressedSize }`.
 * Rejects any archive containing zip-slip paths or exceeding zip-bomb limits.
 */
function extractZipEntries(zipBuf, opts = {}) {
  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22) {
    throw Object.assign(new Error('Invalid ZIP buffer (too small)'), { code: 'ZIP_INVALID' });
  }
  const limits = { ...DEFAULT_LIMITS, ...opts };
  const eocdOff = findEocdOffset(zipBuf);
  if (eocdOff < 0) {
    throw Object.assign(new Error('ZIP end-of-central-directory not found'), { code: 'ZIP_INVALID' });
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOff + 10);
  const cdSize = zipBuf.readUInt32LE(eocdOff + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOff + 16);

  if (totalEntries > limits.maxEntries) {
    throw Object.assign(new Error(`ZIP has too many entries (${totalEntries} > ${limits.maxEntries})`), { code: 'ZIP_BOMB' });
  }
  if (cdOffset + cdSize > zipBuf.length) {
    throw Object.assign(new Error('ZIP central directory out of bounds'), { code: 'ZIP_INVALID' });
  }

  const entries = [];
  let totalUncompressed = 0;
  let pos = cdOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > zipBuf.length || zipBuf.readUInt32LE(pos) !== CD_SIG) {
      throw Object.assign(new Error('ZIP central directory entry corrupt'), { code: 'ZIP_INVALID' });
    }
    const versionMadeBy = zipBuf.readUInt16LE(pos + 4);
    const flags = zipBuf.readUInt16LE(pos + 8);
    const method = zipBuf.readUInt16LE(pos + 10);
    const compressedSize = zipBuf.readUInt32LE(pos + 20);
    const uncompressedSize = zipBuf.readUInt32LE(pos + 24);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const externalAttr = zipBuf.readUInt32LE(pos + 38);
    const lfhOffset = zipBuf.readUInt32LE(pos + 42);

    const nameEnd = pos + 46 + nameLen;
    if (nameEnd + extraLen + commentLen > zipBuf.length) {
      throw Object.assign(new Error('ZIP entry metadata truncated'), { code: 'ZIP_INVALID' });
    }
    const isUtf8 = (flags & 0x0800) !== 0;
    const rawName = zipBuf.subarray(pos + 46, nameEnd).toString(isUtf8 ? 'utf8' : 'latin1');
    pos = nameEnd + extraLen + commentLen;

    const safeName = sanitizeZipEntryName(rawName);
    if (safeName.endsWith('/') || safeName.includes('__MACOSX/')) continue;

    // Skip POSIX and Darwin (macOS) symlinks
    const madeByHost = (versionMadeBy >> 8) & 0xff;
    const unixMode = (externalAttr >>> 16) & 0xffff;
    if ((madeByHost === 3 || madeByHost === 19) && (unixMode & 0o170000) === 0o120000) continue;

    if (uncompressedSize > limits.maxEntryBytes) {
      throw Object.assign(new Error(`ZIP entry exceeds size limit: ${safeName}`), { code: 'ZIP_BOMB' });
    }
    if (totalUncompressed + uncompressedSize > limits.maxTotalBytes) {
      throw Object.assign(new Error('ZIP total uncompressed size exceeds limit'), { code: 'ZIP_BOMB' });
    }
    if (uncompressedSize > 65536 && compressedSize > 0 && (uncompressedSize / compressedSize) > limits.maxCompressionRatio) {
      throw Object.assign(new Error(`Suspicious ZIP compression ratio in ${safeName}`), { code: 'ZIP_BOMB' });
    }

    if (lfhOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(lfhOffset) !== LFH_SIG) {
      throw Object.assign(new Error(`Invalid local file header for ${safeName}`), { code: 'ZIP_INVALID' });
    }
    const lfhNameLen = zipBuf.readUInt16LE(lfhOffset + 26);
    const lfhExtraLen = zipBuf.readUInt16LE(lfhOffset + 28);
    const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBuf.length) {
      throw Object.assign(new Error(`Truncated compressed data for ${safeName}`), { code: 'ZIP_INVALID' });
    }

    const rawSlice = zipBuf.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = Buffer.from(rawSlice);
    } else if (method === 8) {
      data = zlib.inflateRawSync(rawSlice, { maxOutputLength: limits.maxEntryBytes });
    } else {
      continue;
    }

    if (data.length > limits.maxEntryBytes || totalUncompressed + data.length > limits.maxTotalBytes) {
      throw Object.assign(new Error(`Inflated ZIP entry exceeds limit: ${safeName}`), { code: 'ZIP_BOMB' });
    }
    if (data.length > 65536 && compressedSize > 0 && (data.length / compressedSize) > limits.maxCompressionRatio) {
      throw Object.assign(new Error(`Suspicious inflated ZIP compression ratio in ${safeName}`), { code: 'ZIP_BOMB' });
    }
    totalUncompressed += data.length;

    entries.push({
      name: safeName,
      basename: path.posix.basename(safeName),
      ext: path.posix.extname(safeName).toLowerCase(),
      buffer: data,
      compressedSize,
      uncompressedSize: data.length,
    });
  }

  return entries;
}

/**
 * Pick the best subtitle file (.srt/.ass/.ssa/.vtt) inside a ZIP buffer for targetLang.
 * Returns `{ name, ext, buffer }` or null if no subtitle file exists.
 */
function pickBestSubtitleFromZip(zipBuf, { targetLang = 'zh-CN', preferExt = '.srt' } = {}) {
  const entries = extractZipEntries(zipBuf);
  const subs = entries.filter((e) => SUBTITLE_EXTS.has(e.ext) && e.buffer.length >= 20);
  if (!subs.length) return null;

  subs.sort((a, b) => {
    const score = (item) => {
      let s = scoreLanguageForTarget([], item.name, targetLang);
      if (item.ext === preferExt) s += 12;
      else if (item.ext === '.srt') s += 10;
      else if (item.ext === '.ass') s += 8;
      if (/trailer|sample|commentary|forced/i.test(item.name)) s -= 45;
      s += Math.min(15, Math.floor(item.buffer.length / 8000));
      return s;
    };
    return score(b) - score(a);
  });

  return subs[0];
}

function isZipBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05);
}

/**
 * Minimal pure-Node ZIP builder (Stored or Deflate) for tests and local archival.
 */
function createSimpleZipBuffer(files) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };

  for (const f of files) {
    const nameBuf = Buffer.from(String(f.name), 'utf8');
    const raw = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data || ''), 'utf8');
    const useDeflate = f.deflate === true;
    const comp = useDeflate ? zlib.deflateRawSync(raw) : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(LFH_SIG, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    localParts.push(lfh, nameBuf, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(CD_SIG, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += lfh.length + nameBuf.length + comp.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

module.exports = {
  sanitizeZipEntryName,
  extractZipEntries,
  pickBestSubtitleFromZip,
  isZipBuffer,
  createSimpleZipBuffer,
};

'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');

const CHUNK = 0x5000; // 20480 bytes
const MIN_SIZE = 0xf000; // 61440 bytes

/**
 * Xunlei/Thunder CID (MeiamSubtitles algorithm):
 *  - filesize >= 0xF000: read 0x5000 bytes at offset 0, floor(filesize/3) and filesize-0x5000
 *    concatenate to 0xF000 bytes, SHA1 uppercase hex.
 *  - smaller files: SHA1 of whole file.
 */
async function computeCid(filePath) {
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const stat = await handle.stat();
    const size = stat.size;
    const hash = crypto.createHash('sha1');
    if (size >= MIN_SIZE) {
      const offsets = [0, Math.floor(size / 3), size - CHUNK];
      for (const off of offsets) {
        const buf = Buffer.allocUnsafe(CHUNK);
        let readTotal = 0;
        while (readTotal < CHUNK) {
          const { bytesRead } = await handle.read(buf, readTotal, CHUNK - readTotal, off + readTotal);
          if (bytesRead <= 0) break;
          readTotal += bytesRead;
        }
        hash.update(readTotal === CHUNK ? buf : buf.subarray(0, readTotal));
      }
    } else {
      const buf = Buffer.allocUnsafe(Math.max(0, size));
      let readTotal = 0;
      while (readTotal < size) {
        const { bytesRead } = await handle.read(buf, readTotal, size - readTotal, readTotal);
        if (bytesRead <= 0) break;
        readTotal += bytesRead;
      }
      hash.update(buf.subarray(0, readTotal));
    }
    return hash.digest('hex').toUpperCase();
  } finally {
    await handle.close();
  }
}

function computeCidFromBuffer(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const hash = crypto.createHash('sha1');
  if (b.length >= MIN_SIZE) {
    const offsets = [0, Math.floor(b.length / 3), b.length - CHUNK];
    for (const off of offsets) hash.update(b.subarray(off, off + CHUNK));
  } else {
    hash.update(b);
  }
  return hash.digest('hex').toUpperCase();
}

module.exports = { computeCid, computeCidFromBuffer, MIN_SIZE, CHUNK };

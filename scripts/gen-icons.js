'use strict';

/**
 * Generate the CineVault app icon from scratch (no external image libraries):
 *   build/icon.png (1024), build/icon.icns (via iconutil on macOS), build/icon.ico (PNG-compressed multi-size).
 * Visual: a warm amber "vault dial" ring around a glowing play button on a deep midnight squircle.
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const BUILD = path.join(ROOT, 'build');
const SIZE = 1024;

function clamp(v, a = 0, b = 1) { return Math.min(b, Math.max(a, v)); }
function smoothstep(e0, e1, x) { const t = clamp((x - e0) / (e1 - e0)); return t * t * (3 - 2 * t); }
function mix(a, b, t) { return a + (b - a) * t; }
function mixColor(c1, c2, t) { return [mix(c1[0], c2[0], t), mix(c1[1], c2[1], t), mix(c1[2], c2[2], t)]; }

function sdRoundedRect(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - hw + r;
  const qy = Math.abs(py - cy) - hh + r;
  return Math.min(Math.max(qx, qy), 0) + Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) - r;
}
function sdCircle(px, py, cx, cy, r) { return Math.hypot(px - cx, py - cy) - r; }
function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax; const pay = py - ay; const bax = bx - ax; const bay = by - ay;
  const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay));
  return Math.hypot(pax - bax * h, pay - bay * h);
}
// Signed distance to a convex polygon (negative inside). Points in any winding order.
function sdConvexPolygon(px, py, pts) {
  let area = 0;
  for (let i = 0; i < pts.length; i += 1) {
    const a = pts[i]; const b = pts[(i + 1) % pts.length];
    area += a[0] * b[1] - b[0] * a[1];
  }
  const sign = area >= 0 ? 1 : -1;
  // Signed distance = max over edges of (-signed half-plane distance): negative inside, positive outside.
  let maxD = -Infinity;
  const cx = (pts[0][0] + pts[1][0] + pts[2][0]) / 3;
  const cy = (pts[0][1] + pts[1][1] + pts[2][1]) / 3;
  for (let i = 0; i < pts.length; i += 1) {
    const a = pts[i]; const b = pts[(i + 1) % pts.length];
    const ex = b[0] - a[0]; const ey = b[1] - a[1];
    const len = Math.hypot(ex, ey) || 1;
    let nx = ey / len; let ny = -ex / len;
    const mx = (a[0] + b[0]) / 2; const my = (a[1] + b[1]) / 2;
    if ((cx - mx) * nx + (cy - my) * ny < 0) { nx = -nx; ny = -ny; }
    const d = (px - a[0]) * nx + (py - a[1]) * ny; // positive inside
    maxD = Math.max(maxD, -d);
  }
  return maxD;
}

function renderIcon() {
  const W = SIZE;
  const data = new Float32Array(W * W * 4); // RGBA 0..255, alpha 0..255

  const over = (i, r, g, b, a) => {
    if (a <= 0.0005) return;
    const da = clamp(data[i + 3] / 255);
    const oa = a + da * (1 - a);
    if (oa <= 0) return;
    data[i] = (r * a + data[i] * da * (1 - a)) / oa;
    data[i + 1] = (g * a + data[i + 1] * da * (1 - a)) / oa;
    data[i + 2] = (b * a + data[i + 2] * da * (1 - a)) / oa;
    data[i + 3] = oa * 255;
  };

  const bgCX = 512; const bgCY = 512; const bgHW = 440; const bgHH = 440; const bgR = 196;
  const dialCX = 512; const dialCY = 512; const dialR = 292; const dialW = 52;
  const innerR = 218;
  const tri = [[430, 384], [430, 640], [672, 512]];

  for (let y = 0; y < W; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = (y * W + x) * 4;
      const px = x + 0.5; const py = y + 0.5;

      // Soft drop shadow under the tile.
      const sdTile = sdRoundedRect(px, py, bgCX, bgCY + 10, bgHW, bgHH, bgR);
      const shadowA = 0.42 * (1 - smoothstep(-10, 46, sdTile + 18));
      over(i, 0, 0, 0, shadowA);

      // Tile background with vertical + diagonal gradient.
      const covTile = clamp(0.5 - sdRoundedRect(px, py, bgCX, bgCY, bgHW, bgHH, bgR), 0, 1);
      if (covTile > 0) {
        const tY = (py - 72) / 880;
        const tD = ((px - 72) + (py - 72)) / 1760;
        let col = mixColor([25, 34, 58], [9, 12, 22], clamp(0.62 * tY + 0.38 * tD, 0, 1));
        // top-left cool sheen
        const sheen = Math.exp(-(((px - 250) / 420) ** 2 + ((py - 170) / 300) ** 2));
        col = mixColor(col, [72, 96, 150], 0.34 * sheen);
        // warm glow behind the dial
        const glow = Math.exp(-(((px - 540) / 360) ** 2 + ((py - 560) / 330) ** 2));
        col = mixColor(col, [120, 66, 12], 0.36 * glow);
        // subtle film-strip holes along the left and right inner margins
        const holeL = sdRoundedRect(px, py, 158, 512, 15, 26, 9);
        const holeR = sdRoundedRect(px, py, 866, 512, 15, 26, 9);
        const holeMask = 1 - smoothstep(-1, 1, Math.min(
          Math.min(holeL, holeR),
          Math.min(sdRoundedRect(px, py, 158, 300, 15, 26, 9), sdRoundedRect(px, py, 866, 300, 15, 26, 9)),
          Math.min(sdRoundedRect(px, py, 158, 724, 15, 26, 9), sdRoundedRect(px, py, 866, 724, 15, 26, 9)),
        ));
        col = mixColor(col, [7, 9, 16], 0.72 * holeMask);
        // inner rim highlight
        const rim = sdRoundedRect(px, py, bgCX, bgCY, bgHW - 3, bgHH - 3, bgR - 3);
        const rimLine = 1 - smoothstep(0, 6, Math.abs(rim + 3));
        col = mixColor(col, [126, 148, 205], 0.20 * rimLine);
        over(i, col[0], col[1], col[2], covTile);
      }

      // Dial soft glow (behind ring + play)
      const r = Math.hypot(px - dialCX, py - dialCY);
      const ringGlow = 0.30 * Math.exp(-(((r - dialR) / 78) ** 2));
      over(i, 255, 176, 56, ringGlow);

      // Inner dark well
      const covWell = clamp(0.5 - sdCircle(px, py, dialCX, dialCY, innerR), 0, 1);
      if (covWell > 0) {
        const rt = clamp(r / innerR, 0, 1);
        let well = mixColor([32, 40, 64], [8, 10, 18], clamp(rt * 0.85 + (py - 360) / 900, 0, 1));
        const warm = Math.exp(-(((px - 520) / 150) ** 2 + ((py - 520) / 150) ** 2));
        well = mixColor(well, [255, 170, 60], 0.16 * warm);
        over(i, well[0], well[1], well[2], covWell);
      }

      // Vault ring with amber gradient by angle
      const ringD = Math.abs(r - dialR) - dialW / 2;
      const covRing = clamp(0.5 - ringD, 0, 1);
      if (covRing > 0) {
        const ang = Math.atan2(py - dialCY, px - dialCX);
        const shade = 0.5 + 0.5 * Math.sin(ang - 0.6);
        let ring = mixColor([214, 132, 28], [255, 216, 128], clamp(0.25 + 0.75 * shade, 0, 1));
        const topLight = clamp(((dialCY - py) / dialR + 1) / 2, 0, 1);
        ring = mixColor(ring, [255, 243, 205], 0.28 * topLight * smoothstep(0, 30, -ringD));
        // Notches: 8 evenly spaced cuts, like a vault dial / film reel.
        let cut = 0;
        for (let k = 0; k < 8; k += 1) {
          const a = (k * Math.PI) / 4 + Math.PI / 8;
          const ax = dialCX + Math.cos(a) * 236; const ay = dialCY + Math.sin(a) * 236;
          const bx = dialCX + Math.cos(a) * 348; const by = dialCY + Math.sin(a) * 348;
          const d = sdSegment(px, py, ax, ay, bx, by) - 9.5;
          cut = Math.max(cut, 1 - smoothstep(-1, 1, d));
        }
        if (cut > 0) ring = mixColor(ring, [17, 21, 34], 0.94 * cut);
        over(i, ring[0], ring[1], ring[2], covRing);
      }

      // Small amber indicator dot at top of ring (turns the ring into a classy gauge).
      const dotD = sdCircle(px, py, dialCX, dialCY - dialR, 21);
      over(i, 255, 237, 194, clamp(0.5 - dotD, 0, 1));

      // Play button: soft shadow, then warm gradient with rounded-corner feel via extra erosion + AA.
      const sdfTri = sdConvexPolygon(px, py, tri);
      const shadowTri = sdConvexPolygon(px, py - 14, tri);
      over(i, 0, 0, 0, 0.38 * (1 - smoothstep(-6, 30, shadowTri)));
      const sdTriFinal = sdConvexPolygon(px, py, tri);
      const covTri = clamp(0.5 - sdTriFinal, 0, 1);
      if (covTri > 0) {
        const ty = clamp((py - 384) / 256, 0, 1);
        let play = mixColor([255, 244, 209], [247, 174, 52], ty);
        // inner highlight on the left edge
        const hi = smoothstep(0, 70, 520 - px) * 0.35;
        play = mixColor(play, [255, 255, 240], hi);
        over(i, play[0], play[1], play[2], covTri);
      }
    }
  }
  // Encode to RGBA8
  const out = Buffer.alloc(W * W * 4);
  for (let i = 0; i < W * W; i += 1) {
    out[i * 4] = Math.round(clamp(data[i * 4], 0, 255));
    out[i * 4 + 1] = Math.round(clamp(data[i * 4 + 1], 0, 255));
    out[i * 4 + 2] = Math.round(clamp(data[i * 4 + 2], 0, 255));
    out[i * 4 + 3] = Math.round(clamp(data[i * 4 + 3], 0, 255));
  }
  return out;
}

// ---------- PNG encoding ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}
function encodePng(rgba, w, h) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const stride = w * 4;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y += 1) {
    raw[y * (stride + 1)] = 0; // filter None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}
// Box-filter downscale from 1024 RGBA to target x target.
function downscale(src, srcSize, dstSize) {
  if (dstSize === srcSize) return src;
  const dst = Buffer.alloc(dstSize * dstSize * 4);
  const ratio = srcSize / dstSize;
  for (let y = 0; y < dstSize; y += 1) {
    const sy0 = y * ratio; const sy1 = (y + 1) * ratio;
    for (let x = 0; x < dstSize; x += 1) {
      const sx0 = x * ratio; const sx1 = (x + 1) * ratio;
      // Accumulate premultiplied alpha to avoid dark fringes.
      let r = 0; let g = 0; let b = 0; let a = 0; let wsum = 0;
      for (let sy = Math.floor(sy0); sy < Math.ceil(sy1); sy += 1) {
        const wy = Math.min(sy + 1, sy1) - Math.max(sy, sy0);
        for (let sx = Math.floor(sx0); sx < Math.ceil(sx1); sx += 1) {
          const wx = Math.min(sx + 1, sx1) - Math.max(sx, sx0);
          const w = wx * wy;
          const si = (sy * srcSize + sx) * 4;
          const sa = src[si + 3] / 255;
          r += src[si] * sa * w; g += src[si + 1] * sa * w; b += src[si + 2] * sa * w; a += sa * w; wsum += w;
        }
      }
      const di = (y * dstSize + x) * 4;
      const alpha = a / wsum;
      if (alpha > 0.0001) {
        dst[di] = Math.round(clamp(r / wsum / alpha, 0, 255));
        dst[di + 1] = Math.round(clamp(g / wsum / alpha, 0, 255));
        dst[di + 2] = Math.round(clamp(b / wsum / alpha, 0, 255));
        dst[di + 3] = Math.round(clamp(alpha * 255, 0, 255));
      }
    }
  }
  return dst;
}
function makeIco(pngs) {
  const count = pngs.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(count, 4);
  const entries = [];
  let offset = 6 + count * 16;
  for (const { size, png } of pngs) {
    const e = Buffer.alloc(16);
    e[0] = size >= 256 ? 0 : size; e[1] = size >= 256 ? 0 : size; e[2] = 0; e[3] = 0;
    e.writeUInt16LE(1, 4); e.writeUInt16LE(32, 6);
    e.writeUInt32LE(png.length, 8); e.writeUInt32LE(offset, 12);
    entries.push(e);
    offset += png.length;
  }
  return Buffer.concat([header, ...entries, ...pngs.map((p) => p.png)]);
}

function main() {
  fs.mkdirSync(BUILD, { recursive: true });
  console.log('Rendering 1024x1024 icon…');
  const base = renderIcon();
  const pngBase = encodePng(base, SIZE, SIZE);
  fs.writeFileSync(path.join(BUILD, 'icon.png'), pngBase);
  fs.writeFileSync(path.join(BUILD, 'icon-1024.png'), pngBase);

  const iconsetDir = path.join(BUILD, 'icon.iconset');
  fs.rmSync(iconsetDir, { recursive: true, force: true });
  fs.mkdirSync(iconsetDir, { recursive: true });
  const iconsetMap = [
    ['icon_16x16.png', 16], ['icon_16x16@2x.png', 32], ['icon_32x32.png', 32], ['icon_32x32@2x.png', 64],
    ['icon_128x128.png', 128], ['icon_128x128@2x.png', 256], ['icon_256x256.png', 256], ['icon_256x256@2x.png', 512],
    ['icon_512x512.png', 512], ['icon_512x512@2x.png', 1024],
  ];
  const cache = new Map();
  const getPng = (size) => {
    if (!cache.has(size)) cache.set(size, size === 1024 ? pngBase : encodePng(downscale(base, SIZE, size), size, size));
    return cache.get(size);
  };
  for (const [name, size] of iconsetMap) fs.writeFileSync(path.join(iconsetDir, name), getPng(size));

  if (process.platform === 'darwin') {
    const r = spawnSync('iconutil', ['-c', 'icns', iconsetDir, '-o', path.join(BUILD, 'icon.icns')], { encoding: 'utf8' });
    if (r.status !== 0) { console.error('iconutil failed:', r.stderr); process.exit(1); }
    console.log('Wrote build/icon.icns');
  } else {
    console.log('Not on macOS; skipped iconutil (icon.icns needs macOS or a prebuilt file).');
  }

  const icoSizes = [16, 24, 32, 48, 64, 128, 256];
  const ico = makeIco(icoSizes.map((size) => ({ size, png: getPng(size) })));
  fs.writeFileSync(path.join(BUILD, 'icon.ico'), ico);
  console.log('Wrote build/icon.png, build/icon.ico (sizes ' + icoSizes.join('/') + '), build/icon.iconset');
  for (const f of ['icon.png', 'icon.icns', 'icon.ico']) {
    const p = path.join(BUILD, f);
    if (fs.existsSync(p)) console.log(`  ${f}: ${fs.statSync(p).size} bytes`);
  }
}

main();

'use strict';

/** Iterative radix-2 Cooley-Tukey FFT (in-place). */
function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

function fft(re, im, invert = false) {
  const n = re.length;
  // bit-reversal permutation
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (2 * Math.PI / len) * (invert ? 1 : -1);
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      for (let j = 0; j < half; j += 1) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * curRe - im[i + j + half] * curIm;
        const vIm = re[i + j + half] * curIm + im[i + j + half] * curRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
  if (invert) {
    const inv = 1 / n;
    for (let i = 0; i < n; i += 1) { re[i] *= inv; im[i] *= inv; }
  }
}

/**
 * Linear cross-correlation of zero-padded arrays:
 *   c[k] = sum_n a[n + k] * b[n]   (negative lags live at index nfft + k)
 * Returns { c: Float64Array(nfft), nfft }.
 */
function crossCorrelate(a, b) {
  const lenA = a.length;
  const lenB = b.length;
  const nfft = nextPow2(lenA + lenB + 1);
  const aRe = new Float64Array(nfft);
  const aIm = new Float64Array(nfft);
  const bRe = new Float64Array(nfft);
  const bIm = new Float64Array(nfft);
  for (let i = 0; i < lenA; i += 1) aRe[i] = a[i];
  for (let i = 0; i < lenB; i += 1) bRe[i] = b[i];
  fft(aRe, aIm, false);
  fft(bRe, bIm, false);
  // A * conj(B)
  for (let i = 0; i < nfft; i += 1) {
    const re = aRe[i] * bRe[i] + aIm[i] * bIm[i];
    const im = aIm[i] * bRe[i] - aRe[i] * bIm[i];
    aRe[i] = re;
    aIm[i] = im;
  }
  fft(aRe, aIm, true);
  return { c: aRe, nfft };
}

module.exports = { fft, crossCorrelate, nextPow2 };

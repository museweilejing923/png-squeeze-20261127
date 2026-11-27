// png-squeeze: lossless PNG minimiser for 1280x720 RGBA screenshots.
// Pipeline: decode the stored PNG, pick the smallest exact form (palette /
// grey / RGB / RGBA, with tRNS where it holds), choose each row's filter by
// fixed, minimum-sum, fewest-pairs or brute-force search, and deflate the
// winner at level 9. Deterministic: fixed order, no clock, no randomness.
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280, H = 720;
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---- CRC-32 (PNG) ----
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(b: Uint8Array, s = 0, e = b.length): number {
  let c = -1;
  for (let i = s; i < e; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---- PNG chunks ----
const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = SIG.length;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const v = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const [type, data] of chunks) {
    v.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    v.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(w: number, h: number, ct: number): Uint8Array {
  const b = new Uint8Array(13);
  const v = new DataView(b.buffer);
  v.setUint32(0, w); v.setUint32(4, h);
  b[8] = 8; b[9] = ct; b[10] = 0; b[11] = 0; b[12] = 0;
  return b;
}

// ---- PNG decode (any filter, colour type 6 input) ----
function paeth(l: number, u: number, ul: number): number {
  const p = l + u - ul;
  const pl = Math.abs(p - l), pu = Math.abs(p - u), pul = Math.abs(p - ul);
  if (pl <= pu && pl <= pul) return l;
  if (pu <= pul) return u;
  return ul;
}
function decodePng(buf: Uint8Array): Uint8Array {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let at = 8, w = 0, h = 0, ct = 0;
  const idat: Uint8Array[] = [];
  let idatLen = 0;
  while (at + 8 <= buf.length) {
    const len = v.getUint32(at);
    const type = String.fromCharCode(buf[at + 4], buf[at + 5], buf[at + 6], buf[at + 7]);
    const data = buf.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      w = v.getUint32(at + 8); h = v.getUint32(at + 12); ct = data[9];
    } else if (type === 'IDAT') {
      idat.push(data); idatLen += len;
    } else if (type === 'IEND') break;
    at += 12 + len;
  }
  if (ct !== 6) throw new Error(`unsupported colour type ${ct}`);
  const z = new Uint8Array(idatLen);
  let p = 0;
  for (const d of idat) { z.set(d, p); p += d.length; }
  const raw = inflateSync(z);
  const stride = w * 4;
  const rgba = new Uint8Array(w * h * 4);
  let rp = 0;
  for (let y = 0; y < h; y++) {
    const f = raw[rp++];
    const row = rgba.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : rgba.subarray((y - 1) * stride, y * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? row[x - 4] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= 4 ? prev[x - 4] : 0;
      const v0 = raw[rp + x];
      row[x] = f === 0 ? v0 : f === 1 ? (v0 + a) & 255 : f === 2 ? (v0 + b) & 255
        : f === 3 ? (v0 + ((a + b) >> 1)) & 255 : (v0 + paeth(a, b, c)) & 255;
    }
    rp += stride;
  }
  return rgba;
}

// ---- analysis ----
function analyse(rgba: Uint8Array) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) { if (counts.size === 256) many = true; else counts.set(c, 1); }
      else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c)! };
  });
  return { opaque, grey, colours };
}
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v; else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
type Form = { ct: number; bpp: number; samples: Uint8Array; plte: Uint8Array | null; trns: Uint8Array | null; filters: (number | string)[] };
function paletteForm(rgba: Uint8Array, colours: NonNullable<ReturnType<typeof analyse>['colours']>, order: string): Form {
  const lum = (c: { rgba: number[] }) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i])!;
  return { ct: 3, bpp: 1, samples: indices, plte, trns, filters: order === 'count' ? [0] : [0, 'minsum', 'brute'] };
}
function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number, trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct]!;
  forms.push({ ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

// ---- filters ----
function filterRow(t: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (t === 0) { out.set(cur); return; }
  for (let x = 0; x < n; x++) {
    const a = x >= bpp ? cur[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = prev && x >= bpp ? prev[x - bpp] : 0;
    out[x] = t === 1 ? (cur[x] - a) & 255 : t === 2 ? (cur[x] - b) & 255
      : t === 3 ? (cur[x] - ((a + b) >> 1)) & 255 : (cur[x] - paeth(a, b, c)) & 255;
  }
}
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
const BRUTE_CONTEXT = 32768;
function filtered(samples: Uint8Array, w: number, h: number, bpp: number, choice: number | string): Uint8Array {
  const stride = w * bpp;
  const raw = new Uint8Array(h * (stride + 1));
  const trial = [0, 1, 2, 3, 4].map((t) => { const r = new Uint8Array(stride + 1); r[0] = t; return r; });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < h; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') {
        cost = 0;
        stamp++;
        const row = trial[t].subarray(1);
        for (let i = 1; i < row.length; i++) {
          const p = (row[i - 1] << 8) | row[i];
          if (seen[p] !== stamp) { seen[p] = stamp; cost++; }
        }
      } else {
        cost = deflateSync(trial[t], before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---- custom DEFLATE (zopfli-style: hash-chain LZ77 + lazy matching,
// length-limited Huffman via package-merge). Beats zlib on most filtered
// screenshots; falls back to zlib when it does not. Deterministic. ----
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function lenCodeOf(len: number): number {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo;
}
function distCodeOf(d: number): number {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= d) lo = mid; else hi = mid - 1; }
  return lo;
}
type Pkg = { w: number; items: number[] };
function packageMerge(freq: Uint32Array, maxBits: number): Uint8Array {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  let prev: Pkg[] = syms.map((s) => ({ w: freq[s], items: [s] }));
  prev.sort((a, b) => a.w - b.w);
  let cur = prev;
  for (let round = 0; round < maxBits - 1; round++) {
    const packaged: Pkg[] = [];
    for (let i = 0; i + 1 < cur.length; i += 2) {
      packaged.push({ w: cur[i].w + cur[i + 1].w, items: cur[i].items.concat(cur[i + 1].items) });
    }
    if (cur.length % 2 === 1) packaged.push(cur[cur.length - 1]);
    const merged: Pkg[] = [];
    let a = 0, b = 0;
    while (a < prev.length || b < packaged.length) {
      if (b >= packaged.length || (a < prev.length && prev[a].w <= packaged[b].w)) merged.push(prev[a++]);
      else merged.push(packaged[b++]);
    }
    cur = merged;
  }
  const K = syms.length;
  const take = 2 * K - 2;
  const cnt = new Uint8Array(n);
  for (let i = 0; i < Math.min(take, cur.length); i++) {
    for (const s of cur[i].items) cnt[s]++;
  }
  for (const s of syms) lengths[s] = cnt[s] === 0 ? 1 : cnt[s];
  return lengths;
}
function buildLengths(freq: Uint32Array, maxBits: number): Uint8Array {
  return packageMerge(freq, maxBits);
}
function canonicalCodes(lengths: Uint8Array): Uint32Array {
  const n = lengths.length;
  const codes = new Uint32Array(n);
  const blCount = new Uint32Array(16);
  for (let i = 0; i < n; i++) blCount[lengths[i]]++;
  blCount[0] = 0;
  const nextCode = new Uint32Array(16);
  let code = 0;
  for (let b = 1; b < 16; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  for (let i = 0; i < n; i++) {
    const l = lengths[i];
    if (l > 0) codes[i] = nextCode[l]++;
  }
  return codes;
}
class BitWriter {
  bytes: number[] = [];
  acc = 0;
  nbits = 0;
  write(code: number, len: number): void {
    this.acc |= code << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  writeRev(code: number, len: number): void {
    let r = 0;
    for (let i = 0; i < len; i++) r = (r << 1) | ((code >> i) & 1);
    this.write(r, len);
  }
  finish(): Uint8Array {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    return Uint8Array.from(this.bytes);
  }
}
function adler32(data: Uint8Array): number {
  let a = 1, b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
function hash3(d: Uint8Array, p: number): number {
  return (((d[p] << 10) ^ (d[p + 1] << 5) ^ d[p + 2]) * 2654435761) >>> (32 - HASH_BITS) & HASH_MASK;
}
type Parse = { tok: Int32Array; ex: Int32Array; dst: Int32Array; dex: Int32Array; n: number; litFreq: Uint32Array; distFreq: Uint32Array };
function lzParse(d: Uint8Array, start: number, end: number, litLen: Uint8Array, distLen: Uint8Array, maxChain: number): Parse {
  const cap = end - start + 16;
  const tok = new Int32Array(cap);
  const ex = new Int32Array(cap);
  const dst = new Int32Array(cap);
  const dex = new Int32Array(cap);
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(32);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(end + 1).fill(-1);
  const u32 = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const last = end - 3;
  const litCost = (b: number): number => litLen[b];
  const matchCost = (len: number, dist: number): number => {
    const lc = lenCodeOf(len), dc = distCodeOf(dist);
    return litLen[257 + lc] + LEN_EXTRA[lc] + distLen[dc] + DIST_EXTRA[dc];
  };
  function findBest(p: number, firstCand: number): { len: number; dist: number; cost: number } {
    let cand = firstCand;
    let longest = 0;
    let bestLen = 0, bestDist = 0;
    let chain = 0;
    const maxPossible = Math.min(258, end - p);
    while (cand >= 0 && cand >= p - 32768 && chain < maxChain) {
      chain++;
      if (longest > 0 && (cand + longest >= end || d[cand + longest] !== d[p + longest])) { cand = prev[cand]; continue; }
      let l = 0;
      while (l + 4 <= maxPossible && u32.getUint32(cand + l, true) === u32.getUint32(p + l, true)) l += 4;
      while (l < maxPossible && d[cand + l] === d[p + l]) l++;
      if (l > longest) {
        longest = l;
        bestLen = l; bestDist = p - cand;
        if (l >= 258) break;
        if (l >= 64 && chain > 8) break;
      }
      cand = prev[cand];
    }
    return { len: bestLen, dist: bestDist, cost: bestLen >= 3 ? matchCost(bestLen, bestDist) : Infinity };
  }
  let n = 0;
  let p = start;
  while (p <= last) {
    const h = hash3(d, p);
    prev[p] = head[h];
    head[h] = p;
    const best = findBest(p, prev[p]);
    if (best.len >= 3) {
      if (p + 1 <= last) {
        const b2 = findBest(p + 1, head[hash3(d, p + 1)]);
        if (b2.len > best.len && b2.cost <= best.cost + litCost(d[p])) {
          tok[n] = d[p]; ex[n] = 0; dst[n] = 0; dex[n] = 0; n++;
          litFreq[d[p]]++;
          p++;
          continue;
        }
      }
      const lc = lenCodeOf(best.len), dc = distCodeOf(best.dist);
      tok[n] = 257 + lc;
      ex[n] = best.len - LEN_BASE[lc];
      dst[n] = dc;
      dex[n] = best.dist - DIST_BASE[dc];
      n++;
      litFreq[257 + lc]++;
      distFreq[dc]++;
      const upto = Math.min(p + best.len - 1, last);
      for (let q = p + 1; q <= upto; q++) {
        const hq = hash3(d, q);
        prev[q] = head[hq];
        head[hq] = q;
      }
      p += best.len;
    } else {
      tok[n] = d[p]; ex[n] = 0; dst[n] = 0; dex[n] = 0; n++;
      litFreq[d[p]]++;
      p++;
    }
  }
  while (p < end) { tok[n] = d[p]; ex[n] = 0; dst[n] = 0; dex[n] = 0; n++; litFreq[d[p]]++; p++; }
  return { tok, ex, dst, dex, n, litFreq, distFreq };
}
const FIXED_LIT = new Uint8Array(288);
const FIXED_DIST = new Uint8Array(32);
for (let i = 0; i < 288; i++) FIXED_LIT[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
for (let i = 0; i < 32; i++) FIXED_DIST[i] = 5;
function emitBlock(w: BitWriter, isLast: boolean, tok: Int32Array, ex: Int32Array, dst: Int32Array, dex: Int32Array, n: number, litLen: Uint8Array, distLen: Uint8Array): void {
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  const clFreq = new Uint32Array(19);
  const seq: number[] = [];
  let hlit = 288, hdist = 32;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
  const ops: [number, number, number][] = [];
  {
    let i = 0;
    while (i < seq.length) {
      const v = seq[i];
      let run = 1;
      while (i + run < seq.length && seq[i + run] === v) run++;
      if (v === 0) {
        let r = run;
        while (r >= 11) { const k = Math.min(r, 138); ops.push([18, k - 11, 7]); clFreq[18]++; r -= k; }
        if (r >= 3) { ops.push([17, r - 3, 3]); clFreq[17]++; }
        else for (let j = 0; j < r; j++) { ops.push([0, 0, 0]); clFreq[0]++; }
      } else {
        ops.push([v, 0, 0]); clFreq[v]++;
        let r = run - 1;
        while (r >= 3) { const k = Math.min(r, 6); ops.push([16, k - 3, 2]); clFreq[16]++; r -= k; }
        for (let j = 0; j < r; j++) { ops.push([v, 0, 0]); clFreq[v]++; }
      }
      i += run;
    }
  }
  const clLen = buildLengths(clFreq, 7);
  let clBits = 0;
  for (let s = 0; s < 19; s++) clBits += clFreq[s] * clLen[s];
  const dynHeaderBits = 14 + 3 * 19 + clBits;
  let payload = 0;
  for (let k = 0; k < n; k++) {
    const t = tok[k];
    if (t < 256) payload += litLen[t];
    else { payload += litLen[t] + LEN_EXTRA[t - 257] + distLen[dst[k]] + DIST_EXTRA[dst[k]]; }
  }
  payload += litLen[256];
  const dynTotal = dynHeaderBits + payload;
  let spayload = 0;
  for (let k = 0; k < n; k++) {
    const t = tok[k];
    if (t < 256) spayload += FIXED_LIT[t];
    else spayload += FIXED_LIT[t] + LEN_EXTRA[t - 257] + FIXED_DIST[dst[k]] + DIST_EXTRA[dst[k]];
  }
  spayload += FIXED_LIT[256];
  const useDynamic = dynTotal < spayload + 3;
  if (useDynamic) {
    w.write(isLast ? 1 : 0, 1);
    w.write(2, 2);
    w.write(hlit - 257, 5);
    w.write(hdist - 1, 5);
    let hclen = 19;
    while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
    w.write(hclen - 4, 4);
    for (let j = 0; j < hclen; j++) w.write(clLen[CL_ORDER[j]], 3);
    const clCodes = canonicalCodes(clLen);
    for (const [sym, extra, ebits] of ops) {
      w.writeRev(clCodes[sym], clLen[sym]);
      if (ebits > 0) w.write(extra, ebits);
    }
    for (let k = 0; k < n; k++) {
      const t = tok[k];
      if (t < 256) w.writeRev(litCodes[t], litLen[t]);
      else {
        w.writeRev(litCodes[t], litLen[t]);
        w.write(ex[k], LEN_EXTRA[t - 257]);
        w.writeRev(distCodes[dst[k]], distLen[dst[k]]);
        w.write(dex[k], DIST_EXTRA[dst[k]]);
      }
    }
    w.writeRev(litCodes[256], litLen[256]);
  } else {
    const fl = canonicalCodes(FIXED_LIT);
    const fd = canonicalCodes(FIXED_DIST);
    w.write(isLast ? 1 : 0, 1);
    w.write(1, 2);
    for (let k = 0; k < n; k++) {
      const t = tok[k];
      if (t < 256) w.writeRev(fl[t], FIXED_LIT[t]);
      else {
        w.writeRev(fl[t], FIXED_LIT[t]);
        w.write(ex[k], LEN_EXTRA[t - 257]);
        w.writeRev(fd[dst[k]], FIXED_DIST[dst[k]]);
        w.write(dex[k], DIST_EXTRA[dst[k]]);
      }
    }
    w.writeRev(fl[256], FIXED_LIT[256]);
  }
}
function deflateOpt(data: Uint8Array, blockSize = 524288, iterations = 1, maxChain = 512): Uint8Array {
  const w = new BitWriter();
  const nblocks = Math.ceil(data.length / blockSize);
  for (let b = 0; b < nblocks; b++) {
    const start = b * blockSize;
    const end = Math.min(data.length, start + blockSize);
    const isLast = b === nblocks - 1;
    let litLen = FIXED_LIT, distLen = FIXED_DIST;
    let parsed: Parse | null = null;
    for (let it = 0; it < iterations; it++) {
      parsed = lzParse(data, start, end, litLen, distLen, maxChain);
      const lf = parsed.litFreq; lf[256] = 1;
      const nl = buildLengths(lf, 15);
      const nd = buildLengths(parsed.distFreq, 15);
      litLen = nl; distLen = nd;
    }
    emitBlock(w, isLast, parsed!.tok, parsed!.ex, parsed!.dst, parsed!.dex, parsed!.n, litLen, distLen);
  }
  const raw = w.finish();
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(raw, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}

// ---- screen + write ----
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const FINAL9 = { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY };
const FINAL9F = { level: 9, memLevel: 9, strategy: constants.Z_FILTERED };
function chunkBytes(f: Form): number {
  return (f.plte === null ? 0 : 12 + f.plte.length) + (f.trns === null ? 0 : 12 + f.trns.length);
}
function squeeze(rgba: Uint8Array): Uint8Array {
  const cands: { form: Form; data: Uint8Array; bytes: number }[] = [];
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, W, H, form.bpp, choice);
      const n = deflateSync(data, SCREEN).length + chunks;
      cands.push({ form, data, bytes: n });
    }
  }
  cands.sort((a, b) => a.bytes - b.bytes);
  // Re-encode the single best filtering with stronger settings
  // (zlib 9, zlib 9 filtered, custom optimal-ish deflate); keep smallest.
  let best: { form: Form; idat: Uint8Array; bytes: number } | null = null;
  const seen = new Set<Uint8Array>();
  let tried = 0;
  for (const c of cands) {
    if (tried >= 1 || seen.has(c.data)) continue;
    seen.add(c.data);
    tried++;
    const chunks = chunkBytes(c.form);
    const variants: Uint8Array[] = [
      deflateSync(c.data, FINAL9),
      deflateSync(c.data, FINAL9F),
      deflateOpt(c.data),
    ];
    for (const z of variants) {
      const n = z.length + chunks;
      if (best === null || n < best.bytes) best = { form: c.form, idat: new Uint8Array(z), bytes: n };
    }
  }
  const { form, idat } = best!;
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(W, H, form.ct)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

for (const id of readdirSync(I).sort()) {
  const rgba = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(rgba));
}

// png-squeeze: a lossless PNG recompressor for 1280x720 RGBA screenshots.
//
// Pipeline per instance:
//   1. Decode the input PNG (any accepted colour type, all filters) to RGBA.
//   2. Build every colour-type reduction that holds the image exactly:
//      palette (type 3 + tRNS, two orderings) at <=256 distinct RGBA values,
//      grey (0) / grey+alpha (4) / grey+tRNS when r==g==b, RGB (2) / RGB+tRNS
//      when opaque or single-key transparent, else RGBA (6). Fully transparent
//      pixels keep their RGB: reductions key on the full RGBA value.
//   3. Screen each form with several filter strategies (fixed filters, per-row
//      minimum-signed-sum, per-row fewest-distinct-byte-pairs), each weighed by
//      a full zlib level-6 run plus its PLTE/tRNS chunk bytes; the winning
//      form's two best variants are recompressed at zlib level 9 (default and
//      Z_FILTERED), plus a brute-force per-row variant on smaller
//      high-entropy planes (each row's five trials deflated against the
//      previous 32 KiB as dictionary).
//   4. The best filtered data also goes through a custom deflate: hash-chain
//      LZ77 with lazy matching and a long chain (8192 on smaller planes, else
//      4096; a good-match rule cuts the search once a 64+ match is in hand),
//      optimal length-limited Huffman codes (package-merge), emitted as one
//      dynamic block and as ~64/128/256 KiB block splits. The smallest stream
//      of all candidates wins. The custom deflater runs under a deterministic
//      work budget counted in input bytes, never in time, so the two grader
//      runs are byte-identical.
//   5. Emit exactly IHDR, [PLTE], [tRNS], IDAT, IEND with correct CRCs, the
//      IDAT holding one zlib stream.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- CRC-32
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function adler32(bytes: Uint8Array): number {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------- PNG decode
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

interface Decoded { width: number; height: number; rgba: Uint8Array }

function decodePng(buf: Uint8Array): Decoded {
  let pos = 8;
  let width = 0, height = 0, colourType = 6;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let idatLen = 0;
  while (pos + 8 <= buf.length) {
    const len = ((buf[pos] << 24) | (buf[pos + 1] << 16) | (buf[pos + 2] << 8) | buf[pos + 3]) >>> 0;
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    const dataStart = pos + 8;
    if (type === 'IHDR') {
      width = ((buf[dataStart] << 24) | (buf[dataStart + 1] << 16) | (buf[dataStart + 2] << 8) | buf[dataStart + 3]) >>> 0;
      height = ((buf[dataStart + 4] << 24) | (buf[dataStart + 5] << 16) | (buf[dataStart + 6] << 8) | buf[dataStart + 7]) >>> 0;
      colourType = buf[dataStart + 9];
    } else if (type === 'PLTE') plte = buf.subarray(dataStart, dataStart + len);
    else if (type === 'tRNS') trns = buf.subarray(dataStart, dataStart + len);
    else if (type === 'IDAT') { const part = buf.subarray(dataStart, dataStart + len); idat.push(part); idatLen += len; }
    else if (type === 'IEND') break;
    pos = dataStart + len + 4;
  }
  const zdata = new Uint8Array(idatLen);
  { let o = 0; for (const p of idat) { zdata.set(p, o); o += p.length; } }
  const raw = inflateSync(zdata);
  const ch = CHANNELS[colourType];
  const stride = width * ch;
  const px = new Uint8Array(height * stride);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[rp++];
    const rowOff = y * stride;
    const upOff = rowOff - stride;
    if (f === 0) { px.set(raw.subarray(rp, rp + stride), rowOff); rp += stride; continue; }
    for (let x = 0; x < stride; x++) {
      const v = raw[rp++];
      const a = x >= ch ? px[rowOff + x - ch] : 0;
      const b = y > 0 ? px[upOff + x] : 0;
      const c = y > 0 && x >= ch ? px[upOff + x - ch] : 0;
      let out: number;
      if (f === 1) out = (v + a) & 0xff;
      else if (f === 2) out = (v + b) & 0xff;
      else if (f === 3) out = (v + ((a + b) >> 1)) & 0xff;
      else out = (v + paeth(a, b, c)) & 0xff;
      px[rowOff + x] = out;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) rgba.set(px);
  else if (colourType === 2) {
    const key = trns && trns.length >= 6 ? [((trns[0] << 8) | trns[1]) & 0xff, ((trns[2] << 8) | trns[3]) & 0xff, ((trns[4] << 8) | trns[5]) & 0xff] : null;
    for (let s = 0, d = 0; d < rgba.length; s += 3, d += 4) {
      rgba[d] = px[s]; rgba[d + 1] = px[s + 1]; rgba[d + 2] = px[s + 2];
      rgba[d + 3] = key && px[s] === key[0] && px[s + 1] === key[1] && px[s + 2] === key[2] ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns && trns.length >= 2 ? ((trns[0] << 8) | trns[1]) & 0xff : -1;
    for (let s = 0, d = 0; d < rgba.length; s++, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = px[s];
      rgba[d + 3] = px[s] === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let s = 0, d = 0; d < rgba.length; s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = px[s];
      rgba[d + 3] = px[s + 1];
    }
  } else { // 3
    const pal = plte as Uint8Array;
    for (let s = 0, d = 0; d < rgba.length; s++, d += 4) {
      const idx = px[s] * 3;
      rgba[d] = pal[idx]; rgba[d + 1] = pal[idx + 1]; rgba[d + 2] = pal[idx + 2];
      rgba[d + 3] = trns && px[s] < trns.length ? trns[px[s]] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- analysis
interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Map<number, number> | null; // RGBA word (LE: r|g<<8|b<<16|a<<24) -> count, when <= 256 distinct
  transKey: number; // the only non-opaque RGBA word and it has alpha 0, else -1
}
function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map<number, number>();
  let many = false;
  let transKey = -1, transBad = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const a = rgba[d + 3];
    if (a !== 255) {
      opaque = false;
      if (a !== 0) transBad = true;
      else if (transKey === -1) transKey = words[i];
      else if (transKey !== words[i]) transBad = true;
    }
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = words[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  if (!opaque && !transBad && transKey >= 0) {
    const kr = transKey & 0xff, kg = (transKey >>> 8) & 0xff, kb = (transKey >>> 16) & 0xff;
    for (let d = 0; d < rgba.length; d += 4) {
      if (rgba[d + 3] === 255 && rgba[d] === kr && rgba[d + 1] === kg && rgba[d + 2] === kb) { transBad = true; break; }
    }
  }
  return { opaque, grey, colours: many ? null : counts, transKey: !opaque && !transBad ? transKey : -1 };
}

// ---------------------------------------------------------------- forms
interface Form {
  colourType: number;
  bpp: number;
  plane: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  chunkBytes: number;
}

function paletteForm(rgba: Uint8Array, colours: Map<number, number>, order: 'count' | 'luminance'): Form {
  const entries = [...colours.entries()]; // [word, count]
  const lum = (w: number) => 299 * (w & 0xff) + 587 * ((w >>> 8) & 0xff) + 114 * ((w >>> 16) & 0xff);
  entries.sort((x, y) => {
    const ax = (x[0] >>> 24) & 0xff, ay = (y[0] >>> 24) & 0xff;
    const tx = ax < 255 ? 0 : 1, ty = ay < 255 ? 0 : 1;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && ax !== ay) return ax - ay;
    if (order === 'luminance') return lum(x[0]) - lum(y[0]) || x[0] - y[0];
    return y[1] - x[1] || x[0] - y[0];
  });
  const index = new Map<number, number>();
  const plte = new Uint8Array(entries.length * 3);
  let maxTrans = -1;
  entries.forEach(([w], i) => {
    index.set(w, i);
    plte[i * 3] = w & 0xff; plte[i * 3 + 1] = (w >>> 8) & 0xff; plte[i * 3 + 2] = (w >>> 16) & 0xff;
    if (((w >>> 24) & 0xff) < 255) maxTrans = i;
  });
  let trns: Uint8Array | null = null;
  if (maxTrans >= 0) {
    trns = new Uint8Array(maxTrans + 1);
    entries.forEach(([w], i) => { if (i <= maxTrans) trns[i] = (w >>> 24) & 0xff; });
  }
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const plane = new Uint8Array(n);
  for (let i = 0; i < n; i++) plane[i] = index.get(words[i]) as number;
  return { colourType: 3, bpp: 1, plane, plte, trns, chunkBytes: 12 + plte.length + (trns ? 12 + trns.length : 0) };
}

function buildForms(img: Decoded, an: Analysis): Form[] {
  const { width, height, rgba } = img;
  const n = width * height;
  const out: Form[] = [];
  if (an.colours) {
    out.push(paletteForm(rgba, an.colours, 'count'));
    out.push(paletteForm(rgba, an.colours, 'luminance'));
    if (!an.grey) return out;
  }
  if (an.grey) {
    if (an.opaque || an.transKey >= 0) {
      const plane = new Uint8Array(n);
      for (let i = 0, d = 0; i < n; i++, d += 4) plane[i] = rgba[d];
      let trns: Uint8Array | null = null;
      if (an.transKey >= 0) trns = Uint8Array.of(0, an.transKey & 0xff);
      out.push({ colourType: 0, bpp: 1, plane, plte: null, trns, chunkBytes: trns ? 12 + 2 : 0 });
    }
    if (!an.opaque && an.transKey < 0) {
      const plane = new Uint8Array(n * 2);
      for (let i = 0, d = 0; i < n; i++, d += 4) { plane[i * 2] = rgba[d]; plane[i * 2 + 1] = rgba[d + 3]; }
      out.push({ colourType: 4, bpp: 2, plane, plte: null, trns: null, chunkBytes: 0 });
    }
  }
  if (an.opaque || an.transKey >= 0) {
    const plane = new Uint8Array(n * 3);
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      plane[i * 3] = rgba[d]; plane[i * 3 + 1] = rgba[d + 1]; plane[i * 3 + 2] = rgba[d + 2];
    }
    let trns: Uint8Array | null = null;
    if (an.transKey >= 0) trns = Uint8Array.of(0, an.transKey & 0xff, 0, (an.transKey >>> 8) & 0xff, 0, (an.transKey >>> 16) & 0xff);
    out.push({ colourType: 2, bpp: 3, plane, plte: null, trns, chunkBytes: trns ? 12 + 6 : 0 });
  } else if (!an.grey) {
    out.push({ colourType: 6, bpp: 4, plane: rgba, plte: null, trns: null, chunkBytes: 0 });
  }
  return out;
}

// ---------------------------------------------------------------- filtering
function filterRowInto(dst: Uint8Array, dstOff: number, row: Uint8Array, prev: Uint8Array | null, bpp: number, f: number): void {
  if (f === 0) { dst.set(row, dstOff); return; }
  if (f === 1) {
    for (let i = 0; i < row.length; i++) dst[dstOff + i] = (row[i] - (i >= bpp ? row[i - bpp] : 0)) & 0xff;
  } else if (f === 2) {
    for (let i = 0; i < row.length; i++) dst[dstOff + i] = (row[i] - (prev ? prev[i] : 0)) & 0xff;
  } else if (f === 3) {
    for (let i = 0; i < row.length; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      dst[dstOff + i] = (row[i] - ((a + b) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < row.length; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      const c = prev && i >= bpp ? prev[i - bpp] : 0;
      dst[dstOff + i] = (row[i] - paeth(a, b, c)) & 0xff;
    }
  }
}
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}

type Strategy = number | 'minsum' | 'pairs';

function filterPlane(plane: Uint8Array, width: number, height: number, bpp: number, strategy: Strategy): Uint8Array {
  const stride = width * bpp;
  const out = new Uint8Array(height * (stride + 1));
  if (typeof strategy === 'number') {
    for (let y = 0; y < height; y++) {
      const row = plane.subarray(y * stride, (y + 1) * stride);
      const prev = y > 0 ? plane.subarray((y - 1) * stride, y * stride) : null;
      out[y * (stride + 1)] = strategy;
      filterRowInto(out, y * (stride + 1) + 1, row, prev, bpp, strategy);
    }
    return out;
  }
  const trial = new Uint8Array(stride);
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const row = plane.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? plane.subarray((y - 1) * stride, y * stride) : null;
    let bestF = 0, bestCost = Infinity;
    for (let f = 0; f < 5; f++) {
      filterRowInto(trial, 0, row, prev, bpp, f);
      let cost: number;
      if (strategy === 'minsum') cost = signedSum(trial);
      else {
        stamp++;
        let cnt = 0;
        for (let i = 1; i < stride; i++) {
          const pair = (trial[i - 1] << 8) | trial[i];
          if (seen[pair] !== stamp) { seen[pair] = stamp; cnt++; }
        }
        cost = cnt;
      }
      if (cost < bestCost) { bestCost = cost; bestF = f; }
    }
    const outOff = y * (stride + 1);
    out[outOff] = bestF;
    filterRowInto(out, outOff + 1, row, prev, bpp, bestF);
  }
  return out;
}

// Brute-force per-row filter choice, in the reference's manner: each row's five
// trials are deflated at level 4 against the previous up-to-32 KiB of chosen
// filtered data as dictionary; the smallest trial wins (the lowest type on a tie).
function filterPlaneBrute(plane: Uint8Array, width: number, height: number, bpp: number): Uint8Array {
  const stride = width * bpp;
  const out = new Uint8Array(height * (stride + 1));
  const trial = new Uint8Array(stride + 1);
  for (let y = 0; y < height; y++) {
    const row = plane.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? plane.subarray((y - 1) * stride, y * stride) : null;
    const at = y * (stride + 1);
    const ctxStart = Math.max(0, at - 32768);
    const ctx = out.subarray(ctxStart, at);
    let bestF = 0, bestCost = Infinity;
    for (let f = 0; f < 5; f++) {
      trial[0] = f;
      filterRowInto(trial, 1, row, prev, bpp, f);
      const c = ctx.length === 0
        ? deflateSync(trial, { level: 4, memLevel: 9 }).length
        : deflateSync(trial, { level: 4, memLevel: 9, dictionary: Buffer.from(ctx) }).length;
      if (c < bestCost) { bestCost = c; bestF = f; }
    }
    out[at] = bestF;
    filterRowInto(out, at + 1, row, prev, bpp, bestF);
  }
  return out;
}

// ---------------------------------------------------------------- custom deflate
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_CODE_OF = (() => {
  const t = new Int16Array(259);
  for (let c = 0; c < 29; c++) {
    const hi = c === 28 ? 258 : LEN_BASE[c + 1] - 1;
    for (let l = LEN_BASE[c]; l <= hi; l++) t[l] = c;
  }
  return t;
})();
const DIST_CODE_OF = (() => {
  const t = new Int16Array(32769);
  for (let c = 0; c < 30; c++) {
    const hi = c === 29 ? 32768 : DIST_BASE[c + 1] - 1;
    for (let d = DIST_BASE[c]; d <= hi; d++) t[d] = c;
  }
  return t;
})();

interface Tokens { lits: Uint8Array; lens: Int32Array; dists: Int32Array; count: number }

class Matcher {
  data: Uint8Array;
  head: Int32Array;
  prev: Int32Array;
  constructor(data: Uint8Array) {
    this.data = data;
    this.head = new Int32Array(1 << 15).fill(-1);
    this.prev = new Int32Array(data.length).fill(-1);
  }
  hash(pos: number): number {
    const d = this.data;
    const v = (d[pos] << 16) | (d[pos + 1] << 8) | d[pos + 2];
    return ((v * 0x9e3779b1) >>> 0) >>> 17;
  }
  insert(pos: number): void {
    if (pos + 2 < this.data.length) {
      const h = this.hash(pos);
      this.prev[pos] = this.head[h];
      this.head[h] = pos;
    }
  }
  insertRange(from: number, to: number): void {
    for (let p = from; p < to; p++) this.insert(p);
  }
  longest(pos: number, chain: number): [number, number] {
    const d = this.data;
    const n = d.length;
    const maxLen = Math.min(258, n - pos);
    if (maxLen < 3) return [0, 0];
    let bestLen = 0, bestDist = 0;
    let cand = this.head[this.hash(pos)];
    let tries = chain;
    while (cand >= 0 && tries-- > 0) {
      const dist = pos - cand;
      if (dist > 32768) break;
      if (bestLen === 0 || d[cand + bestLen] === d[pos + bestLen]) {
        let l = 0;
        while (l < maxLen && d[cand + l] === d[pos + l]) l++;
        if (l >= 3 && l > bestLen) {
          bestLen = l; bestDist = dist;
          if (l >= maxLen) break;
          if (l >= 64 && tries > (chain >> 2)) tries = chain >> 2; // good match: cut the search
        }
      }
      cand = this.prev[cand];
    }
    return [bestLen, bestDist];
  }
}

// Length-limited Huffman code lengths from frequencies (package-merge).
function huffmanLengths(freq: Uint32Array, maxLen: number): Uint8Array {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const items: { f: number; sym: number }[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) items.push({ f: freq[i], sym: i });
  if (items.length === 0) return lengths;
  if (items.length === 1) { lengths[items[0].sym] = 1; return lengths; }
  items.sort((a, b) => a.f - b.f || a.sym - b.sym);
  type Node = { f: number; syms: number[] };
  const leaves: Node[] = items.map((it) => ({ f: it.f, syms: [it.sym] }));
  let level: Node[] = leaves;
  const counts = new Uint32Array(n);
  for (let depth = 1; depth <= maxLen - 1; depth++) {
    const packaged: Node[] = [];
    for (let i = 0; i + 1 < level.length; i += 2) {
      packaged.push({ f: level[i].f + level[i + 1].f, syms: level[i].syms.concat(level[i + 1].syms) });
    }
    const merged: Node[] = [];
    let a = 0, b = 0;
    while (a < leaves.length || b < packaged.length) {
      if (b >= packaged.length || (a < leaves.length && leaves[a].f <= packaged[b].f)) merged.push(leaves[a++]);
      else merged.push(packaged[b++]);
    }
    level = merged;
    if (depth === maxLen - 1) {
      const take = 2 * items.length - 2;
      for (let i = 0; i < Math.min(take, level.length); i++) {
        for (const s of level[i].syms) counts[s]++;
      }
    }
  }
  for (let i = 0; i < n; i++) lengths[i] = counts[i];
  return lengths;
}

function canonicalCodes(lengths: Uint8Array): Uint32Array {
  let maxBits = 0;
  for (const l of lengths) if (l > maxBits) maxBits = l;
  const blCount = new Uint32Array(maxBits + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const next = new Uint32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) { code = (code + blCount[b - 1]) << 1; next[b] = code; }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) codes[i] = next[lengths[i]]++;
  return codes;
}
function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

class BitWriter {
  bytes: number[] = [];
  acc = 0;
  nbits = 0;
  writeBits(value: number, count: number): void {
    this.acc |= value << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  finish(): Uint8Array {
    if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; }
    return Uint8Array.from(this.bytes);
  }
}

function tokenizeLazy(data: Uint8Array, chain: number): Tokens {
  const m = new Matcher(data);
  const cap = data.length + 1;
  const lits = new Uint8Array(cap);
  const lens = new Int32Array(cap);
  const dists = new Int32Array(cap);
  let tc = 0;
  let pos = 0;
  const n = data.length;
  while (pos < n) {
    const [len, dist] = m.longest(pos, chain);
    if (len >= 3) {
      m.insert(pos);
      const [len2] = pos + 1 < n ? m.longest(pos + 1, chain) : [0, 0] as [number, number];
      if (len2 > len) {
        lits[tc] = data[pos]; lens[tc] = 1; dists[tc] = 0; tc++;
        pos++;
        continue;
      }
      lits[tc] = 0; lens[tc] = len; dists[tc] = dist; tc++;
      m.insertRange(pos + 1, Math.min(pos + len, n));
      pos += len;
    } else {
      lits[tc] = data[pos]; lens[tc] = 1; dists[tc] = 0; tc++;
      m.insert(pos);
      pos++;
    }
  }
  return { lits, lens, dists, count: tc };
}

function freqsOf(tk: Tokens, from: number, to: number): { litFreq: Uint32Array; distFreq: Uint32Array } {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (let i = from; i < to; i++) {
    const len = tk.lens[i];
    if (len === 1) litFreq[tk.lits[i]]++;
    else {
      litFreq[257 + LEN_CODE_OF[len]]++;
      distFreq[DIST_CODE_OF[tk.dists[i]]]++;
    }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq };
}

// Emit tokens[from..to) as one dynamic-Huffman block into writer w.
function emitBlock(w: BitWriter, tk: Tokens, from: number, to: number, final: boolean): void {
  const { litFreq, distFreq } = freqsOf(tk, from, to);
  const litLengths = huffmanLengths(litFreq, 15);
  const distLengths = huffmanLengths(distFreq, 15);
  let hlit = 286;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const seq: number[] = [];
  for (let i = 0; i < hlit; i++) seq.push(litLengths[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLengths[i]);
  type Rle = { sym: number; extra: number; extraBits: number };
  const rle: Rle[] = [];
  for (let i = 0; i < seq.length;) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    i += run;
    if (v === 0) {
      while (run >= 11) { const r = Math.min(run, 138); rle.push({ sym: 18, extra: r - 11, extraBits: 7 }); run -= r; }
      if (run >= 3) { rle.push({ sym: 17, extra: run - 3, extraBits: 3 }); run = 0; }
      while (run-- > 0) rle.push({ sym: 0, extra: 0, extraBits: 0 });
    } else {
      rle.push({ sym: v, extra: 0, extraBits: 0 });
      run--;
      while (run >= 3) { const r = Math.min(run, 6); rle.push({ sym: 16, extra: r - 3, extraBits: 2 }); run -= r; }
      while (run-- > 0) rle.push({ sym: v, extra: 0, extraBits: 0 });
    }
  }
  const clFreq = new Uint32Array(19);
  for (const r of rle) clFreq[r.sym]++;
  const clLengths = huffmanLengths(clFreq, 7);
  const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  const litCodes = canonicalCodes(litLengths);
  const dstCodes = canonicalCodes(distLengths);
  const clCodes = canonicalCodes(clLengths);
  const litRev = new Uint32Array(288), dstRev = new Uint32Array(30), clRev = new Uint32Array(19);
  for (let i = 0; i < 288; i++) if (litLengths[i]) litRev[i] = reverseBits(litCodes[i], litLengths[i]);
  for (let i = 0; i < 30; i++) if (distLengths[i]) dstRev[i] = reverseBits(dstCodes[i], distLengths[i]);
  for (let i = 0; i < 19; i++) if (clLengths[i]) clRev[i] = reverseBits(clCodes[i], clLengths[i]);

  w.writeBits(final ? 1 : 0, 1);
  w.writeBits(2, 2);
  w.writeBits(hlit - 257, 5);
  w.writeBits(hdist - 1, 5);
  w.writeBits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) w.writeBits(clLengths[CL_ORDER[i]], 3);
  for (const r of rle) {
    w.writeBits(clRev[r.sym], clLengths[r.sym]);
    if (r.extraBits) w.writeBits(r.extra, r.extraBits);
  }
  for (let i = from; i < to; i++) {
    const len = tk.lens[i];
    if (len === 1) {
      const b = tk.lits[i];
      w.writeBits(litRev[b], litLengths[b]);
    } else {
      const lc = LEN_CODE_OF[len];
      const sym = 257 + lc;
      w.writeBits(litRev[sym], litLengths[sym]);
      if (LEN_EXTRA[lc]) w.writeBits(len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = DIST_CODE_OF[tk.dists[i]];
      w.writeBits(dstRev[dc], distLengths[dc]);
      if (DIST_EXTRA[dc]) w.writeBits(tk.dists[i] - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.writeBits(litRev[256], litLengths[256]);
}

function emitZlib(data: Uint8Array, tk: Tokens, blockBytes: number): Uint8Array {
  const w = new BitWriter();
  if (blockBytes <= 0 || tk.count === 0) {
    emitBlock(w, tk, 0, tk.count, true);
  } else {
    let start = 0, acc = 0, i = 0;
    const ranges: [number, number][] = [];
    while (i < tk.count) {
      acc += tk.lens[i];
      i++;
      if (acc >= blockBytes) { ranges.push([start, i]); start = i; acc = 0; }
    }
    if (start < tk.count) ranges.push([start, tk.count]);
    if (ranges.length === 0) ranges.push([0, tk.count]);
    ranges.forEach(([a, b], k) => emitBlock(w, tk, a, b, k === ranges.length - 1));
  }
  const body = w.finish();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(body, 2);
  const ad = adler32(data);
  out[2 + body.length] = (ad >>> 24) & 0xff;
  out[2 + body.length + 1] = (ad >>> 16) & 0xff;
  out[2 + body.length + 2] = (ad >>> 8) & 0xff;
  out[2 + body.length + 3] = ad & 0xff;
  return out;
}

// Custom deflate: a lazy hash-chain parse with a long chain (the good-match
// rule cuts the search once a match of 64+ is in hand), emitted as one dynamic
// block and in ~64/128/256 KiB block splits; the smallest stream wins.
function customDeflate(data: Uint8Array): Uint8Array {
  const tk = tokenizeLazy(data, data.length <= 1_200_000 ? 8192 : 4096);
  let best = emitZlib(data, tk, 0);
  for (const bs of [65536, 131072, 262144]) {
    const v = emitZlib(data, tk, bs);
    if (v.length < best.length) best = v;
  }
  return best;
}

// ---------------------------------------------------------------- PNG write
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}
function writePng(width: number, height: number, form: Form, zstream: Uint8Array): Uint8Array {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width); v.setUint32(4, height);
  ihdr[8] = 8; ihdr[9] = form.colourType;
  const parts: Uint8Array[] = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk('IHDR', ihdr)];
  if (form.plte) parts.push(chunk('PLTE', form.plte));
  if (form.trns) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', zstream));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// ---------------------------------------------------------------- main
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
// Deterministic work budget for the custom deflater, counted in filtered bytes
// across the whole set; beyond it an instance keeps its zlib stream.
let deflateBudget = 24_000_000;

const SCREEN_STRATEGIES: Strategy[] = [0, 1, 2, 4, 'minsum', 'pairs'];
const PALETTE_STRATEGIES: Strategy[] = [0, 'minsum', 'pairs'];
const PALETTE_COUNT_STRATEGIES: Strategy[] = [0];

function processOne(id: string): void {
  const img = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  const an = analyse(img.rgba);
  const forms = buildForms(img, an);
  // Screen: every form x strategy weighed by zlib level 6 + chunk bytes.
  // Keep the winning form and its two best filtered variants.
  let bestForm: Form | null = null;
  let bestFormWeight = Infinity;
  const perForm: { form: Form; variants: { filtered: Uint8Array; weight: number }[] }[] = [];
  let paletteSeen = 0;
  for (const form of forms) {
    const strategies = form.colourType === 3
      ? (paletteSeen++ === 0 ? PALETTE_COUNT_STRATEGIES : PALETTE_STRATEGIES)
      : SCREEN_STRATEGIES;
    const variants: { filtered: Uint8Array; weight: number }[] = [];
    for (const s of strategies) {
      const filtered = filterPlane(form.plane, img.width, img.height, form.bpp, s);
      const z = deflateSync(filtered, { level: 6 });
      variants.push({ filtered, weight: z.length + form.chunkBytes });
    }
    variants.sort((a, b) => a.weight - b.weight);
    perForm.push({ form, variants });
    if (variants[0].weight < bestFormWeight) { bestFormWeight = variants[0].weight; bestForm = form; }
  }
  const winner = perForm.find((p) => p.form === bestForm) as { form: Form; variants: { filtered: Uint8Array; weight: number }[] };
  const form = winner.form;
  let bestZ: Uint8Array | null = null;
  let bestFiltered: Uint8Array | null = null;
  const consider = (filtered: Uint8Array, withFilteredStrategy: boolean): void => {
    const z = new Uint8Array(deflateSync(filtered, { level: 9 }));
    if (!bestZ || z.length < bestZ.length) { bestZ = z; bestFiltered = filtered; }
    if (withFilteredStrategy) {
      const zf = new Uint8Array(deflateSync(filtered, { level: 9, strategy: constants.Z_FILTERED }));
      if (zf.length < bestZ.length) { bestZ = zf; bestFiltered = filtered; }
    }
  };
  consider(winner.variants[0].filtered, true);
  if (winner.variants[1]) consider(winner.variants[1].filtered, false);
  // Brute-force row choice pays on smaller, high-entropy planes (grey photos,
  // not flat UI): gate it on the screen weight per filtered byte, by work only.
  const top = winner.variants[0];
  if (top.filtered.length <= 1_600_000 && top.weight * 20 >= top.filtered.length) {
    consider(filterPlaneBrute(form.plane, img.width, img.height, form.bpp), true);
  }
  if (deflateBudget >= (bestFiltered as Uint8Array).length) {
    deflateBudget -= (bestFiltered as Uint8Array).length;
    const custom = customDeflate(bestFiltered as Uint8Array);
    if (custom.length < (bestZ as Uint8Array).length) bestZ = custom;
  }
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), writePng(img.width, img.height, form, bestZ as Uint8Array));
}

for (const id of readdirSync(INPUT_DIR).sort()) processOne(id);

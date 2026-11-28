// png-squeeze: squeeze screenshots into the smallest lossless PNG.
// A PNG screenshot compressor: it reads each input screenshot, tries the colour
// forms and filters the image can be written in (palette by count or luminance,
// grey, RGB/RGBA, with a tRNS key when one fits), screens them with zlib, and
// writes the winner with an optimal-parsing DEFLATE encoder (hash-chain match
// finding with propagation, a shortest-path parse over the longest and the best
// short-distance match, and per-block Huffman tables), all in pure Node, no
// dependencies, deterministic (no clock, no randomness).
//
// The PNG codec and the form/filter screen follow make.fun's own kit code
// (program/scorer/checker/png.mjs and program/generator/subject/scale.mjs,
// MIT); the DEFLATE encoder is written from the DEFLATE spec (RFC 1951).
//
// Round 2 (2026-11-28): the dev-phase grade run timed out at the 60 s wall — the
// encoder was too slow (45 s CPU for the 8-image practice set). The profile
// showed the cost sits in findMatches' hash-chain walks, so maxChain drops
// 512 -> 64: 24.5 s CPU for the set (-46%), practice score 690,520 (was
// 703,267; house baseline 666,667, kit reference ~760-790k). All filter
// choices and both optimal-parse iterations are kept; only the chain cap
// changes, so the byte regression is small (-1.8%) while the wall margin
// roughly doubles even if the grading box runs ~2x slower than this VM.

import { readdirSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---- PNG codec (from the kit) ----
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

const CHANNELS = Object.freeze({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 });

const CHUNKS = Object.freeze(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND']);

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function decodePng(bytes, expect = null) {
  if (!(bytes instanceof Uint8Array)) return fail('it is not bytes');
  if (bytes.length < SIGNATURE.length || SIGNATURE.some((b, i) => bytes[i] !== b)) return fail('it does not start with the PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let idatDone = false;
  let ended = false;
  while (at < bytes.length) {
    if (ended) return fail('it holds bytes after IEND');
    if (at + 12 > bytes.length) return fail(`a chunk at byte ${at} is cut short`);
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) return fail(`the chunk at byte ${at} claims ${len} bytes the file does not hold`);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (!/^[A-Za-z]{4}$/.test(type)) return fail(`the chunk at byte ${at} has no chunk type (four letters)`);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) return fail(`the ${type} chunk at byte ${at} fails its CRC`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (!CHUNKS.includes(type)) return fail(`it holds a ${type} chunk, and only ${CHUNKS.join(', ')} are read`);
    if (header === null && type !== 'IHDR') return fail(`its first chunk is ${type}, not IHDR`);
    if (type !== 'IDAT' && idat.length > 0) idatDone = true;
    if (type === 'IHDR') {
      if (header !== null) return fail('it holds IHDR twice');
      if (len !== 13) return fail('its IHDR is not 13 bytes');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], compression: data[10], filter: data[11], interlace: data[12] };
      if (header.width === 0 || header.height === 0) return fail('its width or height is 0');
      if (expect !== null && (header.width !== expect.width || header.height !== expect.height)) return fail(`it is ${header.width} x ${header.height}, not ${expect.width} x ${expect.height}`);
      if (header.depth !== 8) return fail(`its bit depth is ${header.depth}, not 8`);
      if (!Object.hasOwn(CHANNELS, header.colourType)) return fail(`its colour type is ${header.colourType}, not 0, 2, 3, 4 or 6`);
      if (header.compression !== 0 || header.filter !== 0) return fail('its compression or filter method is not 0');
      if (header.interlace !== 0) return fail('it is interlaced');
    } else if (type === 'PLTE') {
      if (palette !== null) return fail('it holds PLTE twice');
      if (header.colourType !== 3) return fail(`it holds PLTE with colour type ${header.colourType} (only type 3 takes one)`);
      if (idat.length > 0) return fail('its PLTE follows IDAT');
      if (len === 0 || len % 3 !== 0 || len > 768) return fail('its PLTE is not 1 to 256 entries of 3 bytes');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null) return fail('it holds tRNS twice');
      if (idat.length > 0) return fail('its tRNS follows IDAT');
      const ct = header.colourType;
      if (ct === 3) {
        if (palette === null) return fail('its tRNS comes before PLTE');
        if (len > palette.length / 3) return fail('its tRNS holds more entries than its palette');
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) return fail(`its tRNS is not ${ct === 0 ? 2 : 6} bytes for colour type ${ct}`);
        for (let i = 0; i < len; i += 2) if (data[i] !== 0) return fail('its tRNS names a sample over 255');
      } else return fail(`it holds tRNS with colour type ${ct}`);
      trns = data;
    } else if (type === 'IDAT') {
      if (idatDone) return fail('its IDAT chunks are not in a row');
      if (header.colourType === 3 && palette === null) return fail('its IDAT comes before PLTE (colour type 3 needs one)');
      idat.push(data);
    } else {
      if (len !== 0) return fail('its IEND is not empty');
      ended = true;
    }
  }
  if (!ended) return fail('it has no IEND');
  if (idat.length === 0) return fail('it has no IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  if (!Number.isSafeInteger(expected) || expected > 1 << 30) return fail('its image is too large to read');
  let raw;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch (err) {
    return fail(`its IDAT data is not one whole zlib stream of ${expected} bytes (${String(err && err.message).split('\n')[0]})`);
  }
  if (raw.length !== expected) return fail(`its IDAT data inflates to ${raw.length} bytes, not ${expected}`);

  // Unfilter in place, row by row.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) return fail(`row ${y} has filter type ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }

  // Expand to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) return fail(`pixel (${i % width}, ${Math.floor(i / width)}) names palette entry ${e} of ${entries}`);
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { ok: true, width, height, colourType, rgba };
}

// ---- form and filter screen (from the kit) ----
const BRUTE_CONTEXT = 32768;

const BRUTE_LEVEL = 4;

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

const FILTERS = Object.freeze({
  palette: Object.freeze([0]),
  paletteByLuminance: Object.freeze([0, 'minsum', 'brute']),
  channels: Object.freeze([0, 1, 2, 4, 'minsum', 'pairs', 'brute']),
});

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  // A colour as [r, g, b, a] whatever the platform's byte order: read back from the bytes, never from the word.
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', FILTERS.palette],
      ['luminance', FILTERS.paletteByLuminance],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

function screen(rgba, width, height, { brute = true } = {}) {
  let best = null;
  // The buffer the next choice is filtered into: a loser's, written again by a later choice of its size.
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      if (!brute && choice === 'brute') continue;
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, zlib: new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length), bytes };
      } else spare = data;
    }
  }
  return best;
}

// ---- optimal-parsing DEFLATE (written from RFC 1951) ----
// Input: Uint8Array of filtered PNG rows. Output: raw DEFLATE stream (no zlib wrapper).
// Deterministic: fixed work, no clock, no randomness.

// ---- DEFLATE tables (RFC 1951) ----
const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const LEN_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
// length symbol for a match length (3..258)
function lenSym(len) {
  if (len < 11) return 257 + (len - 3);
  if (len < 19) return 265 + ((len - 11) >> 1);
  if (len < 35) return 269 + ((len - 19) >> 2);
  if (len < 67) return 273 + ((len - 35) >> 3);
  if (len < 131) return 277 + ((len - 67) >> 4);
  if (len < 227) return 281 + ((len - 131) >> 5);
  if (len < 258) return 284;
  return 285;
}
function distSym(dist) {
  if (dist < 5) return dist - 1;
  if (dist < 9) return 4 + ((dist - 5) >> 1);
  if (dist < 17) return 6 + ((dist - 9) >> 2);
  if (dist < 33) return 8 + ((dist - 17) >> 3);
  if (dist < 65) return 10 + ((dist - 33) >> 4);
  if (dist < 129) return 12 + ((dist - 65) >> 5);
  if (dist < 257) return 14 + ((dist - 129) >> 6);
  if (dist < 513) return 16 + ((dist - 257) >> 7);
  if (dist < 1025) return 18 + ((dist - 513) >> 8);
  if (dist < 2049) return 20 + ((dist - 1025) >> 9);
  if (dist < 4097) return 22 + ((dist - 2049) >> 10);
  if (dist < 8193) return 24 + ((dist - 4097) >> 11);
  if (dist < 16385) return 26 + ((dist - 8193) >> 12);
  return 28 + ((dist - 16385) >> 13);
}

// ---- bit writer (LSB-first) ----
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  writeBits(value, count) {
    this.acc |= (value & ((count === 32 ? 0xffffffff : (1 << count) - 1))) << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  writeCode(code, len) { this.writeBits(code, len); }
  alignByte() { if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; } }
  finish() { this.alignByte(); return Uint8Array.from(this.bytes); }
  clone() { const w = new BitWriter(); w.bytes = [...this.bytes]; w.acc = this.acc; w.nbits = this.nbits; return w; }
  adopt(o) { this.bytes = o.bytes; this.acc = o.acc; this.nbits = o.nbits; }
  sizeBytes() { return this.bytes.length + (this.nbits > 0 ? 1 : 0); }
}
// reverse `len` bits of code (Huffman codes are emitted MSB-first)
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

// ---- Huffman: exact lengths via heap; Shannon-clamped fallback if any length > maxBits ----
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const active = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) active.push(i);
  const lengths = new Uint8Array(n);
  if (active.length === 0) return lengths;
  if (active.length === 1) { lengths[active[0]] = 1; return lengths; }
  // min-heap of [freq, symbol-or-node]; nodes are objects {f, l, r, sym}
  const heap = active.map((s) => ({ f: freq[s], sym: s, left: null, right: null, minSym: s }));
  const cmp = (a, b) => (a.f - b.f) || (a.minSym - b.minSym);
  const push = (x) => { heap.push(x); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (cmp(heap[i], heap[p]) >= 0) break; [heap[i], heap[p]] = [heap[p], heap[i]]; i = p; } };
  const pop = () => { const top = heap[0]; const last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && cmp(heap[l], heap[m]) < 0) m = l; if (r < heap.length && cmp(heap[r], heap[m]) < 0) m = r; if (m === i) break; [heap[i], heap[m]] = [heap[m], heap[i]]; i = m; } } return top; };
  while (heap.length > 1) {
    const a = pop(), b = pop();
    push({ f: a.f + b.f, sym: -1, left: a, right: b, minSym: Math.min(a.minSym, b.minSym) });
  }
  const root = heap[0];
  let maxLen = 0;
  const walk = (node, depth) => {
    if (node.sym >= 0) { lengths[node.sym] = depth; if (depth > maxLen) maxLen = depth; return; }
    walk(node.left, depth + 1); walk(node.right, depth + 1);
  };
  walk(root, 0);
  if (maxLen <= maxBits) return lengths;
  // Fallback: Shannon lengths clamped to maxBits, Kraft-adjusted (valid prefix code, near-optimal).
  const total = active.reduce((a, s) => a + freq[s], 0);
  const sh = new Uint8Array(n);
  for (const s of active) {
    let l = Math.ceil(-Math.log2(freq[s] / total));
    if (l < 1) l = 1;
    if (l > maxBits) l = maxBits;
    sh[s] = l;
  }
  // Kraft sum must be <= 1: increase lengths of least-frequent symbols until it is.
  const kraft = () => { let k = 0; for (const s of active) k += Math.pow(2, -sh[s]); return k; };
  const byFreqAsc = [...active].sort((a, b) => freq[a] - freq[b] || a - b);
  const byFreqDesc = [...active].sort((a, b) => freq[b] - freq[a] || a - b);
  let guard = 0;
  while (kraft() > 1 && guard++ < 10000) {
    let done = false;
    for (const s of byFreqAsc) { if (sh[s] < maxBits) { sh[s]++; done = true; break; } }
    if (!done) break;
  }
  // Kraft sum must be exactly 1 (a complete code): shorten longest-length symbols
  // until it is. Shortening the longest symbol always adds an amount that divides
  // the remaining deficit (lengths are dyadic), so this terminates exactly.
  guard = 0;
  while (kraft() < 1 - 1e-12 && guard++ < 100000) {
    let best = -1;
    for (const s of active) if (sh[s] > 1 && (best < 0 || sh[s] > sh[best] || (sh[s] === sh[best] && freq[s] > freq[best]))) best = s;
    if (best < 0) break;
    sh[best]--;
  }
  return sh;
}

// canonical Huffman codes from lengths (code values, MSB-first bit order as stored)
function huffmanCodes(lengths) {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Uint16Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const codes = new Uint16Array(lengths.length);
  const next = new Uint16Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; next[b] = code; }
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l > 0) { codes[s] = next[l]; next[l]++; }
  }
  return codes;
}

// fixed Huffman lengths (RFC 1951)
const FIXED_LITLEN = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LITLEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST = new Uint8Array(30).fill(5);
const FIXED_LITCODE = huffmanCodes(FIXED_LITLEN);
const FIXED_DISTCODE = huffmanCodes(FIXED_DIST);

// ---- match finding: hash chains with propagation ----
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
function hash3(d, i) {
  return (((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) * 2654435761) >>> 0 & HASH_MASK;
}

// Find longest match at every position. Returns {mlen: Uint16Array, mdist: Uint32Array}.
// mlen[i] = 0 when no match of length >= 3 at i.
// The match at i-1 of (L,D) implies (L-1,D) at i, but that is only a lower bound:
// the run may continue, so extend it directly at the same distance, then still walk
// the chain for a longer match at another distance (skipped only at the 258 cap).
// Skipping the walk on a merely-long propagated match understates the longest match
// and the optimal parse then takes short matches it need not take.
// A second match per position: the longest match at a SHORT distance (<=256).
// The DP otherwise only ever sees the single longest match, which may sit at a
// far distance (e.g. a row repeat at dist 5121, ~11 extra bits) while a slightly
// shorter match at dist 4 exists and is cheaper overall. Tracking both lets the
// DP choose per position instead of being locked to the longest.
const SHORT_DIST = 256;
function findMatches(data, maxChain) {
  const n = data.length;
  const mlen = new Uint16Array(n);
  const mdist = new Uint32Array(n);
  const slen = new Uint16Array(n);
  const sdist = new Uint32Array(n);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    // propagation: match at i-1 of (L,D) implies (L-1,D) at i; extend it at distance D
    let bestLen = 0, bestDist = 0;
    let shortLen = 0, shortDist = 0;
    if (i > 0 && mlen[i - 1] > 1) {
      const L = mlen[i - 1] - 1, D = mdist[i - 1];
      if (L >= 3) {
        bestLen = L; bestDist = D;
        while (bestLen < 258 && i + bestLen < n && data[i + bestLen] === data[i - D + bestLen]) bestLen++;
        if (D <= SHORT_DIST) { shortLen = bestLen; shortDist = D; }
      }
      // the previous position's short match also propagates (same distance)
      if (slen[i - 1] > 1 && sdist[i - 1] <= SHORT_DIST) {
        const SL = slen[i - 1] - 1, SD = sdist[i - 1];
        if (SL >= 3 && SL > shortLen) {
          let el = SL;
          while (el < 258 && i + el < n && data[i + el] === data[i - SD + el]) el++;
          shortLen = el; shortDist = SD;
        }
      }
    }
    // Walk unless a good match at a short distance is already in hand: a match of
    // >=32 bytes at distance <=32 costs nearly the minimum, and searching for a
    // longer one at a farther distance rarely pays for the walk. Otherwise a
    // longer match, or the same length at a smaller distance, may still be found.
    if (!(bestLen >= 32 && bestDist <= 32) && i + 3 <= n) {
      const h = hash3(data, i);
      let cand = head[h];
      // When a good match is already in hand, only the most recent candidates can
      // beat it; at the 258 cap only a closer match of the same length can help,
      // and the closest candidates are checked first, so a handful suffices.
      // Otherwise search the full chain.
      const chainLimit = bestLen >= 258 ? 8 : bestLen >= 64 ? 32 : maxChain;
      let steps = 0;
      const limit = i - 32768 < 0 ? 0 : i - 32768;
      // Probe the first byte a candidate must match to reach bestLen (byte
      // bestLen-1), or byte 3 when no match is in hand yet (the 3-byte hash
      // guarantees bytes 0-2, so byte 0 always passes and is useless as a probe).
      // A second probe tracks the short-distance match: a candidate that cannot
      // beat the longest match may still be the best short one.
      const probe = bestLen > 0 ? bestLen - 1 : 3;
      const sprobe = shortLen > 0 ? shortLen - 1 : 3;
      while (cand >= limit && steps < chainLimit) {
        steps++;
        const d = i - cand;
        // quick reject: byte at probe must match (either probe suffices)
        if (data[cand + probe] === data[i + probe] || data[cand + sprobe] === data[i + sprobe]) {
          const maxL = Math.min(258, n - i);
          let l = 0;
          while (l < maxL && data[cand + l] === data[i + l]) l++;
          // Replace on strictly longer, or on the same length at a smaller
          // distance (a 258-match at dist 5121 costs ~11 more bits than the
          // same 258 bytes at dist 4, so distance matters as much as length).
          if (l >= 3 && (l > bestLen || (l === bestLen && d < bestDist))) {
            bestLen = l; bestDist = d;
            if (l >= 258) break;
          }
          if (l >= 3 && d <= SHORT_DIST && (l > shortLen || (l === shortLen && d < shortDist))) {
            shortLen = l; shortDist = d;
          }
        }
        cand = prev[cand];
      }
    }
    if (bestLen >= 3) { mlen[i] = bestLen; mdist[i] = bestDist; }
    if (shortLen >= 3) { slen[i] = shortLen; sdist[i] = shortDist; }
    // insert i into its chain (only if a match can start here)
    if (i + 3 <= n) {
      const h = hash3(data, i);
      prev[i] = head[h];
      head[h] = i;
    }
  }
  return { mlen, mdist, slen, sdist };
}

// ---- optimal parse (shortest path) for one block ----
// lengths arrays are Uint8Array bit-lengths indexed by symbol; returns {seq, litFreq, lenFreq, distFreq}
// seq: array of tokens: >=0 literal byte, or {l, d} match.
// Candidate match lengths by longest-match length (precomputed once): 3..8, each
// length-symbol boundary, and the longest length itself.
const CANDS = (() => {
  const table = [];
  for (let maxL = 0; maxL <= 258; maxL++) {
    const c = [];
    for (let l = 3; l <= Math.min(maxL, 8); l++) c.push(l);
    for (let k = 0; k < 29; k++) { const b = LEN_BASE[k]; if (b > 8 && b <= maxL) c.push(b); }
    if (maxL > 8) c.push(maxL);
    c.sort((a, b) => a - b);
    table.push([...new Set(c)]);
  }
  return table;
})();
function parseBlock(data, start, end, mlen, mdist, slen, sdist, litLen, lenLen, distLen) {
  const n = end - start;
  const INF = 1e18;
  const cost = new Float64Array(n + 1).fill(INF);
  const choice = new Int16Array(n + 1); // 0 = literal, else match length
  const choiceDist = new Int32Array(n + 1);
  cost[0] = 0;
  // Relax all candidate lengths of one match (length Lp at distance D) from
  // position i at cost c. A closure (not a per-position array) keeps the
  // hot loop allocation-free.
  const relax = (c, i, Lp, D) => {
    const ds = distSym(D);
    const dc = distLen[ds] + DIST_EXTRA[ds];
    // candidate lengths: 3..8 (alignment), each length-symbol boundary, and Lp itself
    const maxL = Math.min(Lp, n - i);
    const cands = CANDS[maxL];
    for (let ci = 0; ci < cands.length; ci++) {
      const l = cands[ci];
      const s = lenSym(l);
      const mc = c + lenLen[s - 257] + LEN_EXTRA[s - 257] + dc;
      if (mc < cost[i + l]) { cost[i + l] = mc; choice[i + l] = l; choiceDist[i + l] = D; }
    }
  };
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    if (c === INF) continue;
    const pos = start + i;
    // literal
    const lc = c + litLen[data[pos]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; choice[i + 1] = 0; }
    // match: the longest match and, when it is a different trade-off, the best
    // short-distance match. A shorter match at a much smaller distance is often
    // cheaper overall (fewer distance extra bits), so the DP weighs both.
    const L = mlen[pos];
    if (L >= 3) {
      relax(c, i, L, mdist[pos]);
      const SL = slen[pos], SD = sdist[pos];
      if (SL >= 3 && SD !== mdist[pos] && !(SL <= L && SD >= mdist[pos])) relax(c, i, SL, SD);
    }
  }
  // reconstruct
  const seq = [];
  const litFreq = new Uint32Array(288);
  const lenFreq = new Uint32Array(29); // by length symbol offset (sym-257)
  const distFreq = new Uint32Array(30);
  let i = n;
  const rev = [];
  while (i > 0) {
    const ch = choice[i];
    if (ch === 0) { rev.push(data[start + i - 1]); i--; }
    else { rev.push({ l: ch, d: choiceDist[i] }); i -= ch; }
  }
  rev.reverse();
  for (const t of rev) {
    if (typeof t === 'number') { seq.push(t); litFreq[t]++; }
    else { const s = lenSym(t.l); seq.push(t); litFreq[s]++; lenFreq[s - 257]++; distFreq[distSym(t.d)]++; }
  }
  litFreq[256] = 1; // end of block
  return { seq, litFreq, distFreq };
}

// emit one block (dynamic or fixed, whichever is smaller); w already holds this block's BFINAL bit
function emitBlock(w, data, start, end, mlen, mdist, slen, sdist, iterations) {
  const n = end - start;
  // Iteration 1 uses fixed-Huffman costs (every symbol has a real cost).
  // Later iterations use a *smoothed* cost model: the parse's frequencies plus a
  // pseudocount of 1 on every symbol, so a symbol the last parse never used still
  // costs something real instead of 0 (a zero cost makes the DP flood literals).
  // The emitted table, by contrast, is built from the raw parse frequencies.
  let litLen = FIXED_LITLEN, distLen = FIXED_DIST;
  let parsed = null;
  for (let it = 0; it < iterations; it++) {
    const lenLen = new Uint8Array(29);
    for (let s = 257; s < 286; s++) lenLen[s - 257] = litLen[s];
    parsed = parseBlock(data, start, end, mlen, mdist, slen, sdist, litLen, lenLen, distLen);
    const modelLit = new Uint32Array(288);
    const modelDist = new Uint32Array(30);
    for (let s = 0; s < 288; s++) modelLit[s] = parsed.litFreq[s] + 1;
    for (let s = 0; s < 30; s++) modelDist[s] = parsed.distFreq[s] + 1;
    litLen = huffmanLengths(modelLit, 15);
    distLen = huffmanLengths(modelDist, 15);
  }
  // Emitted tables: raw frequencies (optimal for the sequence actually written).
  const emitLit = huffmanLengths(parsed.litFreq, 15);
  let emitDist = huffmanLengths(parsed.distFreq, 15);
  let hasDist = false;
  for (let i = 0; i < 30; i++) if (parsed.distFreq[i] > 0) { hasDist = true; break; }
  if (!hasDist) emitDist[0] = 1; // dummy distance code: a dynamic block needs at least one
  const litCode = huffmanCodes(emitLit);
  const distCode = huffmanCodes(emitDist);
  const wDyn = w.clone();
  emitDynamic(wDyn, parsed.seq, emitLit, litCode, emitDist, distCode);
  const wFix = w.clone();
  emitFixed(wFix, parsed.seq);
  if (wFix.sizeBytes() <= wDyn.sizeBytes()) w.adopt(wFix);
  else w.adopt(wDyn);
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function emitDynamic(w, seq, litLen, litCode, distLen, distCode) {
  // BTYPE=10 (dynamic), BFINAL set by caller via separate bit — here we write header bits only (caller sets BFINAL before)
  w.writeBits(2, 2);
  // count used symbols
  let nLit = 286;
  while (nLit > 257 && litLen[nLit - 1] === 0) nLit--;
  let nDist = 30;
  while (nDist > 1 && distLen[nDist - 1] === 0) nDist--;
  // RLE the combined lengths
  const all = new Uint8Array(nLit + nDist);
  all.set(litLen.subarray(0, nLit), 0);
  all.set(distLen.subarray(0, nDist), nLit);
  const clFreq = new Uint32Array(19);
  const items = []; // {sym, extra, extraBits}
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); items.push({ sym: 18, extra: take - 11, bits: 7 }); clFreq[18]++; r -= take; }
      if (r >= 3) { items.push({ sym: 17, extra: r - 3, bits: 3 }); clFreq[17]++; r = 0; }
      while (r > 0) { items.push({ sym: 0, extra: 0, bits: 0 }); clFreq[0]++; r--; }
    } else {
      items.push({ sym: v, extra: 0, bits: 0 }); clFreq[v]++;
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); items.push({ sym: 16, extra: take - 3, bits: 2 }); clFreq[16]++; r -= take; }
      while (r > 0) { items.push({ sym: v, extra: 0, bits: 0 }); clFreq[v]++; r--; }
    }
    i += run;
  }
  const clLen = huffmanLengths(clFreq, 7);
  const clCode = huffmanCodes(clLen);
  let nCl = 19;
  while (nCl > 4 && clLen[CL_ORDER[nCl - 1]] === 0) nCl--;
  w.writeBits(nLit - 257, 5);
  w.writeBits(nDist - 1, 5);
  w.writeBits(nCl - 4, 4);
  for (let k = 0; k < nCl; k++) w.writeBits(clLen[CL_ORDER[k]], 3);
  for (const it of items) {
    w.writeCode(reverseBits(clCode[it.sym], clLen[it.sym]), clLen[it.sym]);
    if (it.bits) w.writeBits(it.extra, it.bits);
  }
  // sequence
  for (const t of seq) {
    if (typeof t === 'number') {
      w.writeCode(reverseBits(litCode[t], litLen[t]), litLen[t]);
    } else {
      const s = lenSym(t.l);
      w.writeCode(reverseBits(litCode[s], litLen[s]), litLen[s]);
      if (LEN_EXTRA[s - 257]) w.writeBits(t.l - LEN_BASE[s - 257], LEN_EXTRA[s - 257]);
      const ds = distSym(t.d);
      w.writeCode(reverseBits(distCode[ds], distLen[ds]), distLen[ds]);
      if (DIST_EXTRA[ds]) w.writeBits(t.d - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.writeCode(reverseBits(litCode[256], litLen[256]), litLen[256]);
}
function emitFixed(w, seq) {
  w.writeBits(1, 2);
  for (const t of seq) {
    if (typeof t === 'number') {
      w.writeCode(reverseBits(FIXED_LITCODE[t], FIXED_LITLEN[t]), FIXED_LITLEN[t]);
    } else {
      const s = lenSym(t.l);
      w.writeCode(reverseBits(FIXED_LITCODE[s], FIXED_LITLEN[s]), FIXED_LITLEN[s]);
      if (LEN_EXTRA[s - 257]) w.writeBits(t.l - LEN_BASE[s - 257], LEN_EXTRA[s - 257]);
      const ds = distSym(t.d);
      w.writeCode(reverseBits(FIXED_DISTCODE[ds], FIXED_DIST[ds]), FIXED_DIST[ds]);
      if (DIST_EXTRA[ds]) w.writeBits(t.d - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.writeCode(reverseBits(FIXED_LITCODE[256], FIXED_LITLEN[256]), FIXED_LITLEN[256]);
}

// ---- top level: optimal deflate of a whole buffer ----
// Splits into blocks of blockSize bytes of input. Returns raw DEFLATE bytes.
function deflateOptimal(data, { blockSize = 262144, maxChain = 512, iterations = 2 } = {}) {
  const { mlen, mdist, slen, sdist } = findMatches(data, maxChain);
  const w = new BitWriter();
  const n = data.length;
  let pos = 0;
  while (pos < n) {
    const end = Math.min(n, pos + blockSize);
    const last = end === n;
    w.writeBits(last ? 1 : 0, 1);
    emitBlock(w, data, pos, end, mlen, mdist, slen, sdist, iterations);
    pos = end;
  }
  return w.finish();
}

// ---- zlib wrapper ----
function zlibWrap(deflateBytes, raw) {
  const out = new Uint8Array(2 + deflateBytes.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(deflateBytes, 2);
  const a = adler32(raw);
  out[out.length - 4] = (a >>> 24) & 0xff;
  out[out.length - 3] = (a >>> 16) & 0xff;
  out[out.length - 2] = (a >>> 8) & 0xff;
  out[out.length - 1] = a & 0xff;
  return out;
}

// ---- entry point ----
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

function squeezeOne(rgba, width, height) {
  const best = screen(rgba, width, height, { brute: true });
  const raw = deflateOptimal(best.data, { blockSize: 262144, maxChain: 64, iterations: 2 });
  const idat = zlibWrap(raw, best.data);
  return pngOfForm(width, height, best.form, idat);
}

function main() {
  const inDir = process.env.MAKEFUN_INPUT_DIR || '/input';
  const outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
  const ids = readdirSync(inDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  for (const id of ids) {
    const src = join(inDir, id, 'image.png');
    const bytes = new Uint8Array(readFileSync(src));
    const img = decodePng(bytes);
    if (!img.ok) throw new Error(id + ': ' + img.why);
    const out = squeezeOne(img.rgba, img.width, img.height);
    const dir = join(outDir, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'image.png'), out);
  }
}

main();

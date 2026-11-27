// Squeeze: a lossless PNG recompressor for 1280x720 RGBA screenshots.
//
// For every /input/<id>/image.png it writes the smallest valid PNG it can
// build to /output/<id>/image.png. The work, per image:
//
//   1. Decode the stored PNG to exact RGBA pixels (every channel of every
//      pixel, including the colour of fully transparent pixels).
//   2. Analyse the pixels and pick the lossless sample forms that can hold
//      them: a palette (colour type 3) when the image uses at most 256
//      distinct colours, grey (0) or grey+alpha (4) when every pixel is
//      grey, RGB (2) when opaque, RGB or grey with a tRNS key when exactly
//      one colour is fully transparent and every other pixel is opaque,
//      and RGBA (6) otherwise.
//   3. For each form, filter the rows several ways (fixed filters and
//      per-row adaptive choices scored by minimum sum, by byte entropy
//      and by distinct byte pairs, plus one brute-force per-row pass over
//      the leading form), screen the filtered data with zlib level 6, and
//      refine the best candidates with zlib level 9 under several
//      strategies. The smallest finished file wins.
//
// Only Node's standard library is used, nothing is read but the input
// images, and every choice is a deterministic function of the pixels, so
// two runs over the same set write byte-identical answers.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const Z_DEFAULT = constants.Z_DEFAULT_STRATEGY;
const Z_FILTERED = constants.Z_FILTERED;
const Z_RLE = constants.Z_RLE;
const Z_FIXED = constants.Z_FIXED;

// ---------------------------------------------------------------- PNG in

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decode any PNG the contest format allows into { width, height, rgba }. */
function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) {
    throw new Error('input is not a PNG');
  }
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette = null;
  let trns = null;
  const idat = [];
  let at = 8;
  while (at + 12 <= bytes.length) {
    const len = bytes.readUInt32BE(at);
    const type = bytes.toString('ascii', at + 4, at + 8);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported PNG header');
      colourType = data[9];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  if (colourType < 0 || idat.length === 0) throw new Error('input PNG is incomplete');
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idat));
  if (raw.length !== height * (stride + 1)) throw new Error('inflated size mismatch');

  // Unfilter.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = (raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0)) & 0xff;
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = (raw[src + i] + (y > 0 ? samples[p + i] : 0)) & 0xff;
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        samples[o + i] = (raw[src + i] + ((a + b) >> 1)) & 0xff;
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = (raw[src + i] + paeth(a, b, c)) & 0xff;
      }
    } else {
      throw new Error('bad filter type ' + ft);
    }
  }

  // Expand to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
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
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- PNG out

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function pngOf(width, height, form, idat) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = form.colourType;
  const parts = [Buffer.from(SIGNATURE), chunk('IHDR', ihdr)];
  if (form.plte !== null) parts.push(chunk('PLTE', Buffer.from(form.plte)));
  if (form.trns !== null) parts.push(chunk('tRNS', Buffer.from(form.trns)));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------- filters

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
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

/** The minimum-sum heuristic's cost: a filtered row's bytes read as signed. */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/**
 * The raw scanline data of `samples` with every row behind filter `choice`
 * (a filter type, 0 to 4).
 */
function fixedRaw(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    raw[at] = choice;
    filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

/** c * log2(c) for a byte count c, the entropy scorer's building block. */
const CLOGC = (() => {
  const t = new Float64Array(16384);
  for (let c = 2; c < t.length; c++) t[c] = c * Math.log2(c);
  return t;
})();

/**
 * The raw scanline data of `samples` under each adaptive per-row filter
 * choice in `scorers`, computed in one pass (the five trial rows of a row
 * are filtered once and scored by every scorer):
 *   'minsum'  — the least sum of the filtered bytes read as signed;
 *   'entropy' — the least byte-histogram entropy of the filtered row;
 *   'pairs'   — the fewest distinct neighbouring byte pairs in the row.
 * The lower filter type wins a tie, for every scorer.
 */
function adaptiveRaw(samples, width, height, bpp, scorers) {
  const stride = width * bpp;
  const raws = {};
  for (const s of scorers) raws[s] = new Uint8Array(height * (stride + 1));
  const trials = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const hist = new Int32Array(256);
  const seen = new Int32Array(65536);
  let stamp = 0;
  const wantEntropy = scorers.includes('entropy');
  const wantPairs = scorers.includes('pairs');
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let minType = 0;
    let minCost = Infinity;
    let entType = 0;
    let entScore = -Infinity;
    let pairType = 0;
    let pairCost = Infinity;
    for (let t = 0; t < 5; t++) {
      const row = trials[t];
      filterRow(t, cur, prev, bpp, row);
      const s = signedSum(row);
      if (s < minCost) {
        minCost = s;
        minType = t;
      }
      if (wantEntropy) {
        hist.fill(0);
        for (let i = 0; i < stride; i++) hist[row[i]]++;
        let score = 0;
        for (let v = 0; v < 256; v++) if (hist[v] > 1) score += CLOGC[hist[v]];
        if (score > entScore) {
          entScore = score;
          entType = t;
        }
      }
      if (wantPairs) {
        if (stamp > 2000000000) {
          seen.fill(0);
          stamp = 0;
        }
        stamp++;
        let count = 0;
        for (let i = 1; i < stride; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) {
            seen[pair] = stamp;
            count++;
          }
        }
        if (count < pairCost) {
          pairCost = count;
          pairType = t;
        }
      }
    }
    const chosen = { minsum: minType, entropy: entType, pairs: pairType };
    for (const s of scorers) {
      raws[s][at] = chosen[s];
      raws[s].set(trials[chosen[s]], at + 1);
    }
  }
  return raws;
}

/**
 * The raw scanline data of `samples` under the brute-force per-row choice:
 * each row's five filtered forms are deflated (level 4) against the raw
 * bytes written before the row, and the smallest is kept. The lower filter
 * type wins a tie.
 */
function bruteRaw(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = new Uint8Array(stride + 1);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      trial[0] = t;
      filterRow(t, cur, prev, bpp, trial.subarray(1));
      const opts = before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before };
      const len = deflateSync(trial, opts).length;
      if (len < best) {
        best = len;
        type = t;
      }
    }
    raw[at] = type;
    filterRow(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

// ---------------------------------------------------------------- analysis

/**
 * What an image holds: whether every pixel is grey, whether its alpha is
 * all opaque / all binary / arbitrary, and — when it uses at most 256
 * distinct colours — the colour table with per-colour pixel counts, first
 * occurrence order and a per-pixel colour index map.
 */
function analyse(rgba, width, height) {
  const n = width * height;
  let grey = true;
  let anyTransparent = false;
  let anyPartial = false;
  const colours = [];
  const byKey = new Map();
  const indexSamples = new Uint8Array(n);
  let tooMany = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (r !== g || r !== b) grey = false;
    if (a !== 255) {
      anyTransparent = true;
      if (a !== 0) anyPartial = true;
    }
    if (!tooMany) {
      const key = (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
      let idx = byKey.get(key);
      if (idx === undefined) {
        if (colours.length === 256) {
          tooMany = true;
        } else {
          idx = colours.length;
          byKey.set(key, idx);
          colours.push({ key, r, g, b, a, count: 0, first: i });
        }
      }
      if (!tooMany) {
        colours[idx].count++;
        indexSamples[i] = idx;
      }
    }
  }
  return {
    grey,
    anyTransparent,
    anyPartial,
    colours: tooMany ? null : colours,
    indexSamples: tooMany ? null : indexSamples,
  };
}

/**
 * The single transparent value an image may key with tRNS, or null: every
 * pixel is opaque or exactly this value at alpha 0, and no opaque pixel
 * holds the same value. `grey` selects the grey value over the RGB triple.
 */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 0) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (v !== key) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

/** An image's samples in a direct colour type (0, 2, 4 or 6). */
function samplesOf(rgba, colourType) {
  const n = rgba.length >>> 2;
  if (colourType === 6) return rgba;
  const ch = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    out[s] = rgba[d];
    if (colourType === 4) out[s + 1] = rgba[d + 3];
    else if (colourType === 2) {
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// ---------------------------------------------------------------- palettes

function mortonOf(r, g, b) {
  const spread = (v) => {
    v = (v | (v << 8)) & 0x00ff00ff;
    v = (v | (v << 4)) & 0x0f0f0f0f;
    v = (v | (v << 2)) & 0x33333333;
    v = (v | (v << 1)) & 0x55555555;
    return v;
  };
  return (spread(r) | (spread(g) << 1) | (spread(b) << 2)) >>> 0;
}

const luminance = (c) => 299 * c.r + 587 * c.g + 114 * c.b;

/** How often each pair of colours sits side by side (right or below). */
function adjacencyMatrix(analysis, width, height) {
  const k = analysis.colours.length;
  const indexSamples = analysis.indexSamples;
  const m = new Uint32Array(k * k);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = indexSamples[y * width + x];
      if (x + 1 < width) {
        const j = indexSamples[y * width + x + 1];
        if (j !== i) {
          m[i * k + j]++;
          m[j * k + i]++;
        }
      }
      if (y + 1 < height) {
        const j = indexSamples[(y + 1) * width + x];
        if (j !== i) {
          m[i * k + j]++;
          m[j * k + i]++;
        }
      }
    }
  }
  return m;
}

/**
 * A greedy chain order of one colour group: start from its most frequent
 * colour, then repeatedly take the remaining colour that sits beside the
 * last one most often (ties: the more frequent, then the lower key). Each
 * colour's rank in the chain is written to `rank` under its `orig` index.
 */
function greedyRanks(group, matrix, k, rank) {
  const left = new Set(group.map((c) => c.orig));
  let last = null;
  let at = 0;
  while (left.size > 0) {
    let pick = null;
    for (const c of group) {
      if (!left.has(c.orig)) continue;
      if (pick === null) {
        pick = c;
        continue;
      }
      const cAdj = last === null ? 0 : matrix[last.orig * k + c.orig];
      const pAdj = last === null ? 0 : matrix[last.orig * k + pick.orig];
      if (cAdj > pAdj || (cAdj === pAdj && (c.count > pick.count || (c.count === pick.count && c.key < pick.key)))) {
        pick = c;
      }
    }
    rank[pick.orig] = at++;
    left.delete(pick.orig);
    last = pick;
  }
}

/**
 * A palette form under one entry ordering. Non-opaque entries always come
 * first (by alpha), so the tRNS chunk stops at the last of them; the rest
 * follow the ordering's rule. `orig` on each colour is its index in the
 * analysis colour table.
 */
function paletteForm(analysis, order, width, height) {
  const colours = analysis.colours.map((c, orig) => ({ ...c, orig }));
  const transparent = colours.filter((c) => c.a !== 255);
  const opaque = colours.filter((c) => c.a === 255);
  let cmp;
  if (order === 'frequency') {
    cmp = (x, y) => y.count - x.count || x.key - y.key;
  } else if (order === 'luminance') {
    cmp = (x, y) => luminance(x) - luminance(y) || y.count - x.count || x.key - y.key;
  } else if (order === 'scan') {
    cmp = (x, y) => x.first - y.first;
  } else if (order === 'adjacency') {
    // Colours that sit beside each other in the image get neighbouring
    // indices, so filtered index differences stay small.
    const matrix = adjacencyMatrix(analysis, width, height);
    const rank = new Int32Array(colours.length);
    greedyRanks(transparent, matrix, colours.length, rank);
    greedyRanks(opaque, matrix, colours.length, rank);
    cmp = (x, y) => rank[x.orig] - rank[y.orig];
  } else {
    // 'morton': similar colours get neighbouring indices.
    cmp = (x, y) => mortonOf(x.r, x.g, x.b) - mortonOf(y.r, y.g, y.b) || x.key - y.key;
  }
  transparent.sort((x, y) => x.a - y.a || cmp(x, y));
  opaque.sort(cmp);
  const entries = [...transparent, ...opaque];
  const plte = new Uint8Array(entries.length * 3);
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
  });
  const trns = transparent.length === 0 ? null : Uint8Array.from(transparent, (c) => c.a);
  const lut = new Uint8Array(colours.length);
  entries.forEach((c, i) => {
    lut[c.orig] = i;
  });
  const samples = new Uint8Array(analysis.indexSamples.length);
  for (let i = 0; i < samples.length; i++) samples[i] = lut[analysis.indexSamples[i]];
  return { colourType: 3, bpp: 1, samples, plte, trns, label: 'palette-' + order };
}

/** Every lossless sample form worth trying for an image. */
function formsOf(image, analysis) {
  const { rgba } = image;
  const forms = [];
  if (analysis.colours !== null) {
    for (const order of ['frequency', 'luminance', 'scan', 'morton', 'adjacency']) {
      forms.push(paletteForm(analysis, order, image.width, image.height));
    }
    if (!analysis.grey) return forms;
  }
  const key = !analysis.anyTransparent || analysis.anyPartial ? null : transparentKey(rgba, analysis.grey);
  let colourType;
  let trns = null;
  if (analysis.grey) {
    colourType = !analysis.anyTransparent || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    colourType = !analysis.anyTransparent || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, (key >>> 16) & 0xff, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = CHANNELS[colourType];
  forms.push({
    colourType,
    bpp,
    samples: samplesOf(rgba, colourType),
    plte: null,
    trns,
    label: 'type-' + colourType,
  });
  return forms;
}

// ---------------------------------------------------------------- squeeze

const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: Z_DEFAULT };
const REFINE_OPTS = [
  { level: 9, memLevel: 9, strategy: Z_DEFAULT },
  { level: 9, memLevel: 9, strategy: Z_FILTERED },
  { level: 9, memLevel: 8, strategy: Z_DEFAULT },
  { level: 9, memLevel: 8, strategy: Z_FILTERED },
  { level: 9, memLevel: 9, strategy: Z_FIXED },
  { level: 9, memLevel: 9, strategy: Z_RLE },
];

/** A form's PLTE + tRNS chunk overhead, so screen weights compare files. */
function chunkOverhead(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

/** The smallest PNG this program can build for one decoded image. */
function squeeze(image) {
  const { width, height } = image;
  const analysis = analyse(image.rgba, width, height);
  const forms = formsOf(image, analysis);
  const pool = [];
  const screen = (form, raw) => {
    const stream = deflateSync(raw, SCREEN_OPTS);
    const bytes = stream.length + chunkOverhead(form);
    pool.push({ form, raw, bytes });
    return bytes;
  };
  const screenAdaptive = (form) => {
    const scorers = form.bpp <= 2 ? ['minsum', 'entropy', 'pairs'] : ['minsum', 'pairs'];
    const raws = adaptiveRaw(form.samples, width, height, form.bpp, scorers);
    for (const scorer of scorers) screen(form, raws[scorer]);
  };
  const palettes = [];
  for (const form of forms) {
    const fixed = form.colourType === 3 ? [0] : [0, 1, 2, 4];
    let fixedBest = Infinity;
    for (const choice of fixed) {
      fixedBest = Math.min(fixedBest, screen(form, fixedRaw(form.samples, width, height, form.bpp, choice)));
    }
    // The adaptive pass is the expensive one: a palette ordering whose
    // fixed screen is far off the best ordering's rarely wins it back, so
    // only the three leading palette forms get it.
    if (form.colourType === 3) palettes.push({ form, fixedBest });
    else screenAdaptive(form);
  }
  palettes.sort((x, y) => x.fixedBest - y.fixedBest);
  for (const { form } of palettes.slice(0, 3)) screenAdaptive(form);
  // One brute-force filter pass over the leading form only: it costs five
  // deflations a row, so it is spent where the screen says it can pay.
  pool.sort((x, y) => x.bytes - y.bytes);
  const lead = pool[0].form;
  screen(lead, bruteRaw(lead.samples, width, height, lead.bpp));
  pool.sort((x, y) => x.bytes - y.bytes);
  let best = null;
  for (const candidate of pool.slice(0, 3)) {
    for (const opts of REFINE_OPTS) {
      const stream = deflateSync(candidate.raw, opts);
      const total = stream.length + chunkOverhead(candidate.form);
      if (best === null || total < best.total) {
        best = { form: candidate.form, stream, total };
      }
    }
  }
  return pngOf(width, height, best.form, best.stream);
}

// ---------------------------------------------------------------- main

const ids = readdirSync(INPUT_DIR, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();
for (const id of ids) {
  const image = decodePng(readFileSync(join(INPUT_DIR, id, 'image.png')));
  const png = squeeze(image);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}

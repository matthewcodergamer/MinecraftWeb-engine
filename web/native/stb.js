// stb_image / stb_image_write / stb_image_resize for the browser (the functions NativeImage uses).
// Decoding must be synchronous (NativeImage.read returns pixels immediately), so PNG is decoded here with a
// small inflate implementation; output follows stb semantics (8 bits per channel, desired channel count).
'use strict';
(function () {
  const H = () => globalThis.__mcHeap, N = globalThis.__mcNative;
  let failure = 'no error';
  let failurePtr = 0;

  // ------------------------------------------------------------------ inflate (RFC 1951)
  const LBASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
  const LEXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
  const DBASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073,
    4097, 6145, 8193, 12289, 16385, 24577];
  const DEXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
  const CLORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

  /**
   * Huffman decoding tables, refilled for every block. `fast` maps the next FAST bits of input to
   * (symbol << 4 | code length) for codes that short; `counts` and `symbols` (sorted by code)
   * decode the rare longer ones bit by bit.
   */
  const FAST = 9, FAST_MASK = (1 << FAST) - 1;
  const newTree = (n) => ({ fast: new Uint16Array(1 << FAST), counts: new Uint16Array(16), symbols: new Uint16Array(n) });
  const OFFS = new Uint16Array(16), CODES = new Uint16Array(16);
  function buildTree(t, lengths, from, n) {
    const { fast, counts, symbols } = t;
    counts.fill(0);
    fast.fill(0);
    for (let i = 0; i < n; i++) counts[lengths[from + i]]++;
    counts[0] = 0;
    OFFS[0] = CODES[0] = 0;
    for (let i = 1, code = 0; i < 16; i++) {
      OFFS[i] = OFFS[i - 1] + counts[i - 1];
      code = (code + counts[i - 1]) << 1;
      CODES[i] = code;
    }
    for (let i = 0; i < n; i++) {
      const len = lengths[from + i];
      if (!len) continue;
      symbols[OFFS[len]++] = i;
      if (len <= FAST) {
        let code = CODES[len]++, reversed = 0;
        for (let k = 0; k < len; k++) { reversed = (reversed << 1) | (code & 1); code >>= 1; }
        const entry = (i << 4) | len;
        for (let k = reversed; k <= FAST_MASK; k += 1 << len) fast[k] = entry;
      }
    }
    return t;
  }

  const FIXED_L = (() => { const l = new Uint8Array(288); l.fill(8, 0, 144); l.fill(9, 144, 256); l.fill(7, 256, 280); l.fill(8, 280, 288); return buildTree(newTree(288), l, 0, 288); })();
  const FIXED_D = (() => { const l = new Uint8Array(30); l.fill(5); return buildTree(newTree(30), l, 0, 30); })();
  const TREE_L = newTree(320), TREE_D = newTree(320), TREE_C = newTree(19);
  const LENGTHS = new Uint8Array(640), CODE_LENGTHS = new Uint8Array(19);

  function inflate(src, expected) {
    const end = src.length;
    let out = new Uint8Array(expected || end * 4 + 1024), op = 0;
    let pos = 0, bitbuf = 0, bitcnt = 0;
    const grow = (n) => { const o = new Uint8Array(Math.max(out.length * 2, op + n)); o.set(out); out = o; };
    const refill = () => { while (bitcnt <= 22 && pos < end) { bitbuf |= src[pos++] << bitcnt; bitcnt += 8; } };
    const bits = (n) => {
      if (bitcnt < n) { refill(); if (bitcnt < n) throw new Error('inflate: unexpected end'); }
      const v = bitbuf & ((1 << n) - 1);
      bitbuf >>>= n; bitcnt -= n;
      return v;
    };
    /** The next symbol; the caller has refilled, so 15 bits are there unless the input ends. */
    const decode = (t) => {
      const e = t.fast[bitbuf & FAST_MASK];
      let len = e & 15;
      if (len !== 0 && len <= bitcnt) { bitbuf >>>= len; bitcnt -= len; return e >> 4; }
      const counts = t.counts;
      for (let code = 0, first = 0, index = 0, rest = bitbuf, k = 1; k < 16; k++) {
        if (k > bitcnt) throw new Error('inflate: unexpected end');
        code |= rest & 1; rest >>>= 1;
        const count = counts[k];
        if (code - count < first) { bitbuf >>>= k; bitcnt -= k; return t.symbols[index + (code - first)]; }
        index += count; first += count; first <<= 1; code <<= 1;
      }
      throw new Error('inflate: bad code');
    };
    let last;
    do {
      last = bits(1);
      const type = bits(2);
      if (type === 0) {
        pos -= bitcnt >> 3;                    // whole bytes read ahead go back
        bitbuf = 0; bitcnt = 0;
        const len = src[pos] | (src[pos + 1] << 8);
        pos += 4;
        if (op + len > out.length) grow(len);
        out.set(src.subarray(pos, pos + len), op);
        pos += len; op += len;
        continue;
      }
      let lt, dt;
      if (type === 1) { lt = FIXED_L; dt = FIXED_D; } else if (type === 2) {
        const hlit = bits(5) + 257, hdist = bits(5) + 1, hclen = bits(4) + 4;
        CODE_LENGTHS.fill(0);
        for (let i = 0; i < hclen; i++) CODE_LENGTHS[CLORDER[i]] = bits(3);
        const ct = buildTree(TREE_C, CODE_LENGTHS, 0, 19);
        const lens = LENGTHS.fill(0);
        for (let i = 0; i < hlit + hdist;) {
          refill();
          const sym = decode(ct);
          if (sym < 16) lens[i++] = sym;
          else if (sym === 16) { const p = lens[i - 1]; for (let r = bits(2) + 3; r > 0; r--) lens[i++] = p; } else if (sym === 17) { i += bits(3) + 3; } else { i += bits(7) + 11; }
        }
        lt = buildTree(TREE_L, lens, 0, hlit);
        dt = buildTree(TREE_D, lens, hlit, hdist);
      } else throw new Error('inflate: bad block type');
      const lfast = lt.fast;
      for (;;) {
        if (bitcnt < 15) refill();
        const e = lfast[bitbuf & FAST_MASK], el = e & 15;
        let sym;
        if (el !== 0 && el <= bitcnt) { bitbuf >>>= el; bitcnt -= el; sym = e >> 4; } else sym = decode(lt);
        if (sym < 256) {
          if (op === out.length) grow(1);
          out[op++] = sym;
        } else if (sym === 256) break; else {
          const s = sym - 257;
          const len = LBASE[s] + bits(LEXT[s]);
          if (bitcnt < 15) refill();
          const ds = decode(dt);
          const dist = DBASE[ds] + bits(DEXT[ds]);
          if (op + len > out.length) grow(len);
          for (const to = op + len; op < to; op++) out[op] = out[op - dist];
        }
      }
    } while (!last);
    return out.subarray(0, op);
  }
  globalThis.__mcInflate = inflate;

  // ------------------------------------------------------------------ PNG
  /** Undoes a row's filter in place: `n` bytes at `at`, the previous row n + 1 bytes before them. */
  function unfilter(raw, at, n, bpp, filter, hasPrevious) {
    const end = at + n, up = n + 1;
    switch (filter) {
      case 1:
        for (let i = at + bpp; i < end; i++) raw[i] = raw[i] + raw[i - bpp];
        break;
      case 2:
        if (hasPrevious) for (let i = at; i < end; i++) raw[i] = raw[i] + raw[i - up];
        break;
      case 3:
        for (let i = at; i < end; i++) {
          raw[i] = raw[i] + (((i - at >= bpp ? raw[i - bpp] : 0) + (hasPrevious ? raw[i - up] : 0)) >> 1);
        }
        break;
      case 4:
        for (let i = at; i < end; i++) {
          const left = i - at >= bpp;
          const a = left ? raw[i - bpp] : 0, b = hasPrevious ? raw[i - up] : 0, c = left && hasPrevious ? raw[i - up - bpp] : 0;
          const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          raw[i] = raw[i] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
        }
        break;
      default:
    }
  }

  function decodePNG(u8) {
    const sig = [137, 80, 78, 71, 13, 10, 26, 10];
    for (let i = 0; i < 8; i++) if (u8[i] !== sig[i]) throw new Error('not a PNG');
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let p = 8, w = 0, h = 0, depth = 0, ctype = 0, interlace = 0, palette = null, trns = null;
    const idat = [];
    let idatLen = 0;
    while (p < u8.length) {
      const len = dv.getUint32(p), type = String.fromCharCode(u8[p + 4], u8[p + 5], u8[p + 6], u8[p + 7]);
      const data = u8.subarray(p + 8, p + 8 + len);
      if (type === 'IHDR') { w = dv.getUint32(p + 8); h = dv.getUint32(p + 12); depth = data[8]; ctype = data[9]; interlace = data[12]; } else if (type === 'PLTE') palette = data; else if (type === 'tRNS') trns = data; else if (type === 'IDAT') { idat.push(data); idatLen += len; } else if (type === 'IEND') break;
      p += 12 + len;
    }
    let z = idat[0];
    if (idat.length !== 1) {
      z = new Uint8Array(idatLen);
      let zo = 0;
      for (const d of idat) { z.set(d, zo); zo += d.length; }
    }
    const channels = [1, 0, 3, 1, 2, 0, 4][ctype];
    if (!channels) throw new Error('bad PNG color type ' + ctype);
    const bpp = Math.max(1, (channels * depth) >> 3);           // bytes per complete pixel for filtering
    const rowBytes = (pw) => Math.ceil(pw * channels * depth / 8);
    const passes = interlace ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] : [[0, 0, 1, 1]];
    let expected = 0;
    for (const [x0, y0, dx, dy] of passes) {
      const pw = Math.ceil((w - x0) / dx), ph = Math.ceil((h - y0) / dy);
      if (pw > 0 && ph > 0) expected += ph * (rowBytes(pw) + 1);
    }
    const raw = inflate(z.subarray(2), expected);   // skip the zlib header
    if (raw.length < expected) throw new Error('PNG: not enough pixel data');
    const rgba = new Uint8Array(w * h * 4);
    const palette32 = ctype === 3 ? new Uint8Array(1024) : null;
    if (palette32) {
      for (let i = 0; i < 256; i++) {
        palette32[i * 4] = palette[i * 3]; palette32[i * 4 + 1] = palette[i * 3 + 1]; palette32[i * 4 + 2] = palette[i * 3 + 2];
        palette32[i * 4 + 3] = trns && i < trns.length ? trns[i] : 255;
      }
    }
    // The one color a tRNS chunk makes transparent in an image without a palette, as decoded below.
    const clear = !trns ? -1 : ctype === 0 ? (depth === 16 ? (trns[0] << 8) | trns[1] : trns[1] * (depth < 8 ? 255 / ((1 << depth) - 1) : 1))
      : ctype === 2 && depth === 8 ? (trns[1] << 16) | (trns[3] << 8) | trns[5] : -1;
    let rp = 0;
    for (const [x0, y0, dx, dy] of passes) {
      const pw = Math.ceil((w - x0) / dx), ph = Math.ceil((h - y0) / dy);
      if (pw <= 0 || ph <= 0) continue;
      const rb = rowBytes(pw), samples = pw * channels;
      const row = depth === 8 ? null : new Uint8Array(samples);
      for (let y = 0; y < ph; y++) {
        const f = raw[rp++];
        unfilter(raw, rp, rb, bpp, f, y > 0);
        // One byte per sample: `cur` from `at`. 16-bit samples keep their high byte.
        let cur = raw, at = rp;
        if (row !== null) {
          cur = row; at = 0;
          if (depth === 16) {
            for (let i = 0, q = rp; i < samples; i++, q += 2) row[i] = raw[q];
          } else {
            const mask = (1 << depth) - 1, scale = ctype === 3 ? 1 : 255 / mask;   // 255, 85 or 17
            for (let i = 0, bit = 0; i < samples; i++, bit += depth) row[i] = ((raw[rp + (bit >> 3)] >> (8 - depth - (bit & 7))) & mask) * scale;
          }
        }
        let o = ((y0 + y * dy) * w + x0) * 4;
        const step = dx * 4;
        switch (ctype) {
          case 0:
            for (let x = 0; x < pw; x++, o += step) {
              const v = cur[at + x];
              rgba[o] = v; rgba[o + 1] = v; rgba[o + 2] = v;
              rgba[o + 3] = clear >= 0 && (depth === 16 ? (raw[rp + x * 2] << 8) | raw[rp + x * 2 + 1] : v) === clear ? 0 : 255;
            }
            break;
          case 2:
            for (let x = 0; x < pw; x++, o += step, at += 3) {
              const r = cur[at], g = cur[at + 1], b = cur[at + 2];
              rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b;
              rgba[o + 3] = clear >= 0 && ((r << 16) | (g << 8) | b) === clear ? 0 : 255;
            }
            break;
          case 3:
            for (let x = 0; x < pw; x++, o += step) {
              const i = cur[at + x] * 4;
              rgba[o] = palette32[i]; rgba[o + 1] = palette32[i + 1]; rgba[o + 2] = palette32[i + 2]; rgba[o + 3] = palette32[i + 3];
            }
            break;
          case 4:
            for (let x = 0; x < pw; x++, o += step, at += 2) {
              const v = cur[at];
              rgba[o] = v; rgba[o + 1] = v; rgba[o + 2] = v; rgba[o + 3] = cur[at + 1];
            }
            break;
          default:
            if (step === 4) rgba.set(cur.subarray(at, at + samples), o);
            else {
              for (let x = 0; x < pw; x++, o += step, at += 4) {
                rgba[o] = cur[at]; rgba[o + 1] = cur[at + 1]; rgba[o + 2] = cur[at + 2]; rgba[o + 3] = cur[at + 3];
              }
            }
        }
        rp += rb;
      }
    }
    // stb reports the file's channel count: grey=1, grey+alpha=2, rgb=3, rgba=4 (palette with tRNS = 4)
    const fileComp = ctype === 0 ? (trns ? 2 : 1) : ctype === 4 ? 2 : ctype === 2 ? (trns ? 4 : 3) : ctype === 3 ? (trns ? 4 : 3) : 4;
    return { w, h, rgba, fileComp };
  }

  function convert(rgba, n, comp) {
    if (comp === 4) return rgba;
    const out = new Uint8Array(n * comp);
    for (let i = 0; i < n; i++) {
      const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
      if (comp === 3) { out[i * 3] = r; out[i * 3 + 1] = g; out[i * 3 + 2] = b; } else {
        const y = ((r * 77 + g * 150 + b * 29) >> 8);   // stbi__compute_y
        if (comp === 1) out[i] = y; else { out[i * 2] = y; out[i * 2 + 1] = a; }
      }
    }
    return out;
  }

  // ------------------------------------------------------------------ PNG encoding (screenshots)
  const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  function crc32(b) { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
  function adler32(b) { let a = 1, s = 0; for (let i = 0; i < b.length; i++) { a = (a + b[i]) % 65521; s = (s + a) % 65521; } return ((s << 16) | a) >>> 0; }

  function encodePNG(px, w, h, comp, stride) {
    const ctype = [0, 0, 4, 2, 6][comp];
    const raw = new Uint8Array(h * (w * comp + 1));
    for (let y = 0; y < h; y++) {
      raw[y * (w * comp + 1)] = 0;
      raw.set(px.subarray(y * stride, y * stride + w * comp), y * (w * comp + 1) + 1);
    }
    // zlib with stored blocks (no compression): simple and fast
    const blocks = Math.ceil(raw.length / 65535) || 1;
    const z = new Uint8Array(2 + raw.length + blocks * 5 + 4);
    z[0] = 0x78; z[1] = 0x01;
    let zp = 2;
    for (let i = 0; i < blocks; i++) {
      const chunk = raw.subarray(i * 65535, Math.min(raw.length, (i + 1) * 65535));
      z[zp++] = i === blocks - 1 ? 1 : 0;
      z[zp++] = chunk.length & 255; z[zp++] = chunk.length >> 8;
      z[zp++] = ~chunk.length & 255; z[zp++] = (~chunk.length >> 8) & 255;
      z.set(chunk, zp); zp += chunk.length;
    }
    const ad = adler32(raw);
    z[zp++] = ad >>> 24; z[zp++] = (ad >>> 16) & 255; z[zp++] = (ad >>> 8) & 255; z[zp++] = ad & 255;
    const chunks = [];
    const chunk = (type, data) => {
      const c = new Uint8Array(12 + data.length), d = new DataView(c.buffer);
      d.setUint32(0, data.length);
      for (let i = 0; i < 4; i++) c[4 + i] = type.charCodeAt(i);
      c.set(data, 8);
      d.setUint32(8 + data.length, crc32(c.subarray(4, 8 + data.length)));
      chunks.push(c);
    };
    const ihdr = new Uint8Array(13), id = new DataView(ihdr.buffer);
    id.setUint32(0, w); id.setUint32(4, h); ihdr[8] = 8; ihdr[9] = ctype;
    chunk('IHDR', ihdr);
    chunk('IDAT', z.subarray(0, zp));
    chunk('IEND', new Uint8Array(0));
    const total = 8 + chunks.reduce((s, c) => s + c.length, 0);
    const out = new Uint8Array(total);
    out.set([137, 80, 78, 71, 13, 10, 26, 10]);
    let o = 8;
    for (const c of chunks) { out.set(c, o); o += c.length; }
    return out;
  }

  N.defineAll({
    stbi_load_from_memory: (buf, len, xp, yp, compp, req) => {
      const h = H();
      try {
        const img = decodePNG(new Uint8Array(h.buffer, buf, len));
        const comp = req || img.fileComp;
        const px = convert(img.rgba, img.w * img.h, comp);
        const p = h.malloc(px.length, 16);
        h.u8.set(px, p);
        h.dv.setInt32(xp, img.w, true);
        h.dv.setInt32(yp, img.h, true);
        if (compp) h.dv.setInt32(compp, img.fileComp, true);
        return p;
      } catch (e) {
        failure = String(e.message || e);
        return 0;
      }
    },
    stbi_info_from_memory: (buf, len, xp, yp, compp) => {
      const h = H(), u = new Uint8Array(h.buffer, buf, len);
      if (u[0] !== 137 || u[1] !== 80) { failure = 'not a PNG'; return false; }
      const dv = new DataView(h.buffer, buf, len);
      h.dv.setInt32(xp, dv.getUint32(16), true);
      h.dv.setInt32(yp, dv.getUint32(20), true);
      if (compp) h.dv.setInt32(compp, [1, 0, 3, 3, 2, 0, 4][u[25]] || 4, true);
      return true;
    },
    stbi_image_free: (p) => H().free(p),
    stbi_failure_reason: () => {
      if (failurePtr) H().free(failurePtr);
      failurePtr = H().newCString(failure);
      return failurePtr;
    },
    stbi_set_flip_vertically_on_load: () => {},
    stbi_write_png_to_func: (fn, ctx, w, hgt, comp, data, stride) => {
      const h = H();
      const png = encodePNG(new Uint8Array(h.buffer, data, (stride || w * comp) * hgt), w, hgt, comp, stride || w * comp);
      const p = h.malloc(png.length, 16);
      h.u8.set(png, p);
      N.callback(fn, 'v', ['p', 'p', 'i'], [ctx, p, png.length]);
      h.free(p);
      return 1;
    },
    stbir_resize_uint8_linear: (input, iw, ih, istride, output, ow, oh, ostride, layout) => {
      // bilinear resampling; channel count from stbir_pixel_layout (1..4 = STBIR_1CHANNEL..STBIR_4CHANNEL/RGBA)
      const h = H(), u = h.u8;
      const comp = layout >= 4 ? 4 : layout === 3 ? 3 : layout === 2 ? 2 : 1;
      istride = istride || iw * comp;
      ostride = ostride || ow * comp;
      for (let y = 0; y < oh; y++) {
        const sy = Math.min(ih - 1, Math.max(0, (y + 0.5) * ih / oh - 0.5)), y0 = Math.floor(sy), y1 = Math.min(ih - 1, y0 + 1), fy = sy - y0;
        for (let x = 0; x < ow; x++) {
          const sx = Math.min(iw - 1, Math.max(0, (x + 0.5) * iw / ow - 0.5)), x0 = Math.floor(sx), x1 = Math.min(iw - 1, x0 + 1), fx = sx - x0;
          for (let c = 0; c < comp; c++) {
            const a = u[input + y0 * istride + x0 * comp + c], b = u[input + y0 * istride + x1 * comp + c];
            const cc = u[input + y1 * istride + x0 * comp + c], d = u[input + y1 * istride + x1 * comp + c];
            u[output + y * ostride + x * comp + c] = Math.round((a * (1 - fx) + b * fx) * (1 - fy) + (cc * (1 - fx) + d * fx) * fy);
          }
        }
      }
      return output;
    },
  });
})();

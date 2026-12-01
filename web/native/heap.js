// Emulated native heap for LWJGL (mcport.lwjgl.BrowserMemoryBackend): one ArrayBuffer; a native address
// is a byte offset into it, 0 is NULL. Allocator: 16-byte aligned blocks with a 16-byte header;
// segregated free lists for small sizes, address-ordered coalescing free list for large ones.
//
// Growth: Chrome counts an ArrayBuffer's whole length in performance.memory.usedJSHeapSize (the F3
// "Mem:" line), so the old fixed 768 MB reservation alone put the page near 1 GB although the game
// uses ~210-230 MB of it at render distance 12. Where the browser supports resizable ArrayBuffers
// the heap starts small and grows in place up to `max`. In-place growth keeps every view valid:
// Java holds Int8Array views of the heap (TNativeHeapBuffers.wrap) and identifies heap buffers by
// `view.buffer === heap.buffer`, so the buffer can never be swapped for a bigger copy. u8/i32/f32/dv
// are length-tracking views and follow the growth. Web APIs reject views of a resizable buffer
// (TextDecoder, TextEncoder.encodeInto, GPUQueue.writeBuffer...), so utf8/utf8e copy through fixed
// buffers here and webgpu.js stages its heap uploads (G.writeFromHeap).
'use strict';
(function () {
  const HEADER = 16, MAGIC = 0x4d43484d; // 'MCHM'
  const SMALL_MAX = 4096;                 // payload sizes <= this use size classes of 16 bytes
  const PAGE = 4096;
  const MB = 1048576, GROW_ALIGN = 16 * MB;

  /** A resizable buffer of `initial` bytes that can grow to `max`, or null when that is unavailable. */
  function resizableBuffer(initial, max) {
    for (let cap = max; cap >= initial && cap >= 256 * MB; cap = Math.floor(cap / 2 / GROW_ALIGN) * GROW_ALIGN) {
      try {
        const b = new ArrayBuffer(initial, { maxByteLength: cap });
        if (b.resizable === true && b.maxByteLength === cap) return b;
        return null; // the engine ignored maxByteLength: no resizable buffers here
      } catch (e) {
        // the address-space reservation failed (32-bit browsers): try a smaller ceiling
      }
    }
    return null;
  }

  /** TextDecoder/TextEncoder front ends that accept views of a resizable heap. */
  function textCodecs(resizable) {
    const td = new TextDecoder('utf-8'), te = new TextEncoder();
    if (!resizable) return { utf8: td, utf8e: te };
    const onHeap = (v) => !!(v && v.buffer && v.buffer.resizable);
    return {
      utf8: {
        encoding: td.encoding,
        decode: (v, opts) => td.decode(onHeap(v) ? v.slice() : v, opts),
      },
      utf8e: {
        encoding: te.encoding,
        encode: (s) => te.encode(s),
        encodeInto(s, v) {
          if (!onHeap(v)) return te.encodeInto(s, v);
          const bytes = te.encode(s);
          if (bytes.length <= v.length) {
            v.set(bytes);
            return { read: String(s).length, written: bytes.length };
          }
          // truncate at a UTF-8 sequence boundary, as encodeInto does
          let n = v.length;
          while (n > 0 && (bytes[n] & 0xC0) === 0x80) n--;
          v.set(bytes.subarray(0, n));
          return { read: td.decode(bytes.subarray(0, n)).length, written: n };
        },
      },
    };
  }

  function create(buffer) {
    const resizable = buffer.resizable === true;
    const codecs = textCodecs(resizable);
    const heap = {
      buffer,
      size: buffer.byteLength,
      max: resizable ? buffer.maxByteLength : buffer.byteLength,
      resizable,
      grows: 0,
      u8: new Uint8Array(buffer),
      i32: new Int32Array(buffer),
      f32: new Float32Array(buffer),
      dv: new DataView(buffer),
      utf8: codecs.utf8,
      utf8e: codecs.utf8e,
      top: 64,            // bump pointer (first 64 bytes reserved so NULL is never handed out)
      small: [],          // small[classIndex] = array of free payload addresses
      large: [],          // sorted [{addr, size}] of free large blocks (addr = block start incl. header)
      inUse: 0,
      peak: 0,
    };

    /** Grows the buffer in place so that `end` bytes fit; false when it cannot. */
    function growTo(end) {
      if (!heap.resizable || end > heap.max) return false;
      const step = Math.max(32 * MB, heap.size >> 2);
      const fit = (n) => Math.min(heap.max, Math.ceil(n / GROW_ALIGN) * GROW_ALIGN);
      try {
        heap.buffer.resize(fit(Math.max(end, heap.size + step)));
      } catch (e) {
        // not enough memory for a full step: take only what this allocation needs
        try { heap.buffer.resize(fit(end)); } catch (e2) { return false; }
      }
      heap.size = heap.buffer.byteLength;
      heap.grows++;
      return heap.size >= end;
    }

    function header(block, size, cls, payload) {
      const dv = heap.dv;
      dv.setUint32(block, size, true);
      dv.setUint32(block + 4, MAGIC, true);
      dv.setUint32(block + 8, payload, true);
      dv.setUint32(block + 12, cls, true);
    }

    function bump(size) {
      const block = heap.top;
      if (block + size > heap.size && !growTo(block + size)) {
        throw new Error('native heap exhausted: requested ' + size + ' bytes, in use ' + heap.inUse +
          ' of ' + heap.size + (heap.resizable ? ' (max ' + heap.max + ')' : '') + ' (raise ?heapMB=)');
      }
      heap.top += size;
      return block;
    }

    function takeLarge(size) {
      const list = heap.large;
      let best = -1;
      for (let i = 0; i < list.length; i++) {
        const b = list[i];
        if (b.size >= size && (best < 0 || b.size < list[best].size)) {
          best = i;
          if (b.size === size) break;
        }
      }
      if (best < 0) return bump(size);
      const b = list[best];
      if (b.size - size >= PAGE) {
        const block = b.addr;
        b.addr += size;
        b.size -= size;
        return block;
      }
      list.splice(best, 1);
      return b.addr | 0;
    }

    function freeLarge(addr, size) {
      const list = heap.large;
      let lo = 0, hi = list.length;
      while (lo < hi) { const m = (lo + hi) >> 1; if (list[m].addr < addr) lo = m + 1; else hi = m; }
      let entry = { addr, size };
      list.splice(lo, 0, entry);
      // merge with next
      if (lo + 1 < list.length && entry.addr + entry.size === list[lo + 1].addr) {
        entry.size += list[lo + 1].size;
        list.splice(lo + 1, 1);
      }
      // merge with previous
      if (lo > 0 && list[lo - 1].addr + list[lo - 1].size === entry.addr) {
        list[lo - 1].size += entry.size;
        list.splice(lo, 1);
        entry = list[lo - 1];
        lo--;
      }
      // give the tail back to the bump allocator
      if (entry.addr + entry.size === heap.top) {
        heap.top = entry.addr;
        list.splice(lo, 1);
      }
    }

    heap.malloc = function (n, align) {
      n = Math.max(1, Math.ceil(n));
      // sizes are computed with 32-bit bit operations below; nothing near 2 GB can fit anyway
      if (n > heap.max) throw new Error('native heap exhausted: requested ' + n + ' bytes, max ' + heap.max);
      align = align > 16 ? align : 16;
      const need = n + (align > 16 ? align : 0);
      let block, size, cls;
      if (need <= SMALL_MAX) {
        cls = ((need + 15) >> 4);         // 1..256
        size = HEADER + (cls << 4);
        const free = heap.small[cls];
        block = (free && free.length) ? free.pop() - HEADER : bump(size);
      } else {
        cls = 0;
        size = (HEADER + need + PAGE - 1) & ~(PAGE - 1);
        block = takeLarge(size);
      }
      let payload = block + HEADER;
      if (align > 16) payload = (payload + align - 1) & ~(align - 1);
      header(block, size, cls, block + HEADER);
      if (payload !== block + HEADER) {
        // aligned payload: a second header right before it points back to the real block
        header(payload - HEADER, 0, 0xFFFFFFFF, block + HEADER);
      }
      heap.inUse += size;
      if (heap.inUse > heap.peak) heap.peak = heap.inUse;
      return payload;
    };

    heap.calloc = function (n) {
      const p = heap.malloc(n, 16);
      heap.u8.fill(0, p, p + Math.ceil(n));
      return p;
    };

    function blockOf(p) {
      const dv = heap.dv;
      let h = p - HEADER;
      if (dv.getUint32(h + 4, true) !== MAGIC) throw new Error('free/realloc of invalid pointer ' + p);
      if (dv.getUint32(h + 12, true) === 0xFFFFFFFF) h = dv.getUint32(h + 8, true) - HEADER;
      return h;
    }

    heap.free = function (p) {
      if (!p) return;
      const h = blockOf(p);
      const dv = heap.dv;
      const size = dv.getUint32(h, true), cls = dv.getUint32(h + 12, true);
      dv.setUint32(h + 4, 0, true); // catch double free
      heap.inUse -= size;
      if (cls) (heap.small[cls] || (heap.small[cls] = [])).push(h + HEADER);
      else freeLarge(h, size);
    };

    heap.usable = function (p) {
      const h = blockOf(p);
      return heap.dv.getUint32(h, true) - HEADER - (p - (h + HEADER));
    };

    heap.realloc = function (p, n) {
      if (!p) return heap.malloc(n, 16);
      if (!n) { heap.free(p); return 0; }
      const old = heap.usable(p);
      if (n <= old) return p;
      const q = heap.malloc(n, 16);
      heap.u8.copyWithin(q, p, p + old);
      heap.free(p);
      return q;
    };

    // C string helpers used by the JS natives
    heap.cstr = function (p) {
      if (!p) return null;
      let e = p; const u = heap.u8;
      while (u[e] !== 0) e++;
      return heap.utf8.decode(u.subarray(p, e));
    };
    heap.newCString = function (s) {
      const bytes = heap.utf8e.encode(s);
      const p = heap.malloc(bytes.length + 1, 16);
      heap.u8.set(bytes, p);
      heap.u8[p + bytes.length] = 0;
      return p;
    };
    heap.getPtr = function (a) { return heap.dv.getUint32(a, true) + heap.dv.getUint32(a + 4, true) * 4294967296; };
    heap.setPtr = function (a, v) {
      heap.dv.setUint32(a, v >>> 0, true);
      heap.dv.setUint32(a + 4, Math.floor(v / 4294967296) >>> 0, true);
    };
    heap.getI64 = function (a) { return Number(heap.dv.getBigInt64(a, true)); };
    heap.setI64 = function (a, v) { heap.dv.setBigInt64(a, BigInt(Math.trunc(v)), true); };
    return heap;
  }

  // ?heapMB=N: a fixed N MB heap (the old behaviour, for debugging). ?heapGrow=0: the old fixed
  // default. Otherwise start small and grow on demand: desktop 160 MB up to just under 2 GB
  // (Java addresses are signed 32-bit ints, so the heap stays below 2^31), Android 128 MB up to
  // 1 GB, Safari on a Mac 128 MB up to 1.5 GB, iPhone and iPad 96 MB up to 768 MB. Browsers
  // without resizable ArrayBuffers get the old fixed size.
  // Device profile, shared with the rest of the page (audio cache, defaults). iPadOS reports a
  // Mac user agent, so a "Mac" with a touch screen is an iPad. Safari (iOS and macOS) gets the
  // low-memory profile: WebKit kills a tab well before Chrome would (around 1.5 GB on many
  // iPhones), so every reservation starts small there.
  const ua = navigator.userAgent || '';
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && (navigator.maxTouchPoints || 0) > 1);
  const safari = /Safari\//.test(ua) && !/Chrome\/|Chromium\/|CriOS\/|FxiOS\/|EdgiOS\/|Edg\/|OPR\/|Android/.test(ua);
  const mobile = ios || /Android/i.test(ua);
  globalThis.__mcDevice = { ios, safari, mobile, lowMemory: mobile || safari };
  const params = new URLSearchParams(location.search);
  const fixedMB = +(params.get('heapMB') || 0);
  const legacy = (mobile ? 384 : 768) * MB;
  const initialMB = ios ? 96 : mobile || safari ? 128 : 160;
  const maxMB = ios ? 768 : mobile ? 1024 : safari ? 1536 : 2032;
  let buffer;
  if (fixedMB > 0) buffer = new ArrayBuffer(fixedMB * MB);
  else if (params.get('heapGrow') === '0') buffer = new ArrayBuffer(legacy);
  else buffer = resizableBuffer(initialMB * MB, maxMB * MB) || new ArrayBuffer(legacy);
  globalThis.__mcHeap = create(buffer);
})();

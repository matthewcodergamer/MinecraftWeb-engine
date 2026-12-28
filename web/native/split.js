/**
 * Runs the game's Wasm module when tools/wasmsplit has split it: the main module holds the code that
 * is used all the time, and the rest lies packed in one file, in small packages. The first call of a
 * packaged function loads its package, at once and without waiting, because Java cannot be paused there.
 *
 *   __mcSplit.install(file)   before TeaVM.wasmGC.load; `file` is the ArrayBuffer with the packages
 */
(function () {
  'use strict';
  const BUILTINS = { builtins: ['js-string'] };

  // ---- raw deflate, without waiting (the browser's own decompressor only works asynchronously)
  const LENGTH = [], DISTANCE = [];
  for (let i = 0, v = 3; i < 28; i++) { const x = i < 8 ? 0 : (i >> 2) - 1; LENGTH.push([v, x]); v += 1 << x; }
  LENGTH.push([258, 0]);
  for (let i = 0, v = 1; i < 30; i++) { const x = i < 4 ? 0 : (i >> 1) - 1; DISTANCE.push([v, x]); v += 1 << x; }
  const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

  /** A table indexed by the next `bits` bits: symbol * 16 + code length. */
  function table(lengths) {
    let bits = 1;
    for (const l of lengths) if (l > bits) bits = l;
    const t = new Uint16Array(1 << bits), next = [], count = new Array(17).fill(0);
    for (const l of lengths) count[l]++;
    count[0] = 0;
    for (let l = 1, code = 0; l <= 16; l++) { code = (code + count[l - 1]) << 1; next[l] = code; }
    lengths.forEach((l, symbol) => {
      if (!l) return;
      let code = next[l]++, reversed = 0;
      for (let i = 0; i < l; i++) { reversed = reversed << 1 | code & 1; code >>= 1; }
      for (let i = reversed; i < t.length; i += 1 << l) t[i] = symbol << 4 | l;
    });
    return { t, mask: t.length - 1 };
  }
  const FIXED = [table(Array.from({ length: 288 }, (_, i) => i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8)), table(new Array(30).fill(5))];

  function inflate(src, out, o) {
    let at = 0, hold = 0, have = 0, last = 0;
    const need = (n) => { while (have < n) { hold |= src[at++] << have; have += 8; } };
    const take = (n) => { need(n); const v = hold & (1 << n) - 1; hold >>>= n; have -= n; return v; };
    const symbol = (c) => { while (have < 15 && at < src.length) { hold |= src[at++] << have; have += 8; } const e = c.t[hold & c.mask]; hold >>>= e & 15; have -= e & 15; return e >> 4; };
    while (!last) {
      last = take(1);
      const kind = take(2);
      if (kind === 0) {
        hold >>>= have & 7; have -= have & 7;
        const n = take(16); take(16);
        at -= have >> 3; hold = have = 0;
        out.set(src.subarray(at, at + n), o); at += n; o += n;
        continue;
      }
      let codes = FIXED;
      if (kind === 2) {
        const nl = take(5) + 257, nd = take(5) + 1, nc = take(4) + 4, small = new Array(19).fill(0), l = [];
        for (let i = 0; i < nc; i++) small[ORDER[i]] = take(3);
        const c = table(small);
        while (l.length < nl + nd) {
          const s = symbol(c);
          if (s < 16) { l.push(s); continue; }
          const v = s === 16 ? l[l.length - 1] : 0;
          for (let n = s === 16 ? take(2) + 3 : s === 17 ? take(3) + 3 : take(7) + 11; n > 0; n--) l.push(v);
        }
        codes = [table(l.slice(0, nl)), table(l.slice(nl))];
      }
      for (;;) {
        const s = symbol(codes[0]);
        if (s < 256) { out[o++] = s; continue; }
        if (s === 256) break;
        const [lv, lx] = LENGTH[s - 257], n = lv + take(lx), [dv, dx] = DISTANCE[symbol(codes[1])], back = dv + take(dx);
        for (let i = 0; i < n; i++, o++) out[o] = out[o - back];
      }
    }
    return o;
  }

  function leb(n, bytes) { const out = []; do { const b = n & 127; n >>>= 7; out.push(n || out.length + 1 < (bytes || 0) ? b | 128 : b); } while (n || out.length < (bytes || 0)); return out; }

  function install(file) {
    const bytes = new Uint8Array(file), head = new DataView(file), count = head.getUint32(0, true);
    // entry 0 holds the types that all packages share
    const entry = (i) => { const p = 8 + i * 20, u = (k) => head.getUint32(p + 4 * k, true); return { at: u(0), packed: u(1), size: u(2), types: u(3), groups: u(4) }; };
    const stats = { packages: count, loaded: [], ms: 0, longest: 0 };
    let shared = null, imports = null, exports = null;

    function load(index) {
      const t0 = performance.now(), e = entry(index + 1), s = entry(0);
      if (!shared) { shared = new Uint8Array(s.size); inflate(bytes.subarray(s.at, s.at + s.packed), shared, 0); }
      // header, type section (shared types, then the package's own), and the rest of the package
      const groups = leb(s.groups + e.groups), section = leb(groups.length + s.size + e.types);
      const front = [0, 97, 115, 109, 1, 0, 0, 0, 1, ...section, ...groups];
      const module = new Uint8Array(front.length + s.size + e.size);
      module.set(front); module.set(shared, front.length);
      inflate(bytes.subarray(e.at, e.at + e.packed), module, front.length + s.size);
      const f = new Proxy({}, { get: (_, name) => { const i = +name; return exports['f' + (i >> 7)](i & 127); } });
      const given = Object.assign({}, imports, { f, a: exports, split: { load, table: exports['split.table'], tag: exports['teavm.javaException'] } });
      new WebAssembly.Instance(new WebAssembly.Module(module, BUILTINS), given);
      const ms = performance.now() - t0;
      stats.loaded.push([index, Math.round(t0), Math.round(ms)]); stats.ms += ms; stats.longest = Math.max(stats.longest, ms);
    }

    const original = WebAssembly.instantiate;
    WebAssembly.instantiate = async function (module, given) {
      // TeaVM first tries a tiny module of its own. (Asking the module for its imports would tell them
      // apart too, but Safari cannot list imports with the game's own types.)
      if (!(module instanceof WebAssembly.Module) || !given || !given.teavmJso) return original.apply(this, arguments);
      WebAssembly.instantiate = original;
      imports = given;
      const instance = await original.call(WebAssembly, module, Object.assign({}, given, { split: { load } }));
      exports = instance.exports;
      if (exports['split.start']) exports['split.start']();
      return instance;
    };
    self.__mcSplitStats = stats;
    return stats;
  }

  self.__mcSplit = { install, inflate };
})();

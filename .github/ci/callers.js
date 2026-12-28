// How many functions of a module are called from one place only (temporary).
const b = require('fs').readFileSync(process.argv[2]);
let p = 8;
const leb = () => { let r = 0, m = 1, c; do { c = b[p++]; r += (c & 127) * m; m *= 128; } while (c > 127); return r; };
const skip = () => { while (b[p++] > 127); };
const val = () => { const c = b[p++]; if (c === 0x63 || c === 0x64) skip(); };
let imported = 0; const bodies = [], types = [], fnames = new Map();
const kept = new Set(), refs = new Map(), calls = new Map(), caller = new Map();
const add = (m, k) => m.set(k, (m.get(k) || 0) + 1);
let codeEnd = 0;
function expr(end, me) {
  while (p < end) {
    const o = b[p++];
    if (o === 0x10 || o === 0x12) { const f = leb(); add(calls, f); caller.set(f, me); }
    else if (o === 0xd2) add(refs, leb());
    else if (o >= 0x20 && o <= 0x26 || o === 0x0c || o === 0x0d || o === 0x08 || o === 0x09 || o === 0x07 || o === 0x18 || o === 0x14 || o === 0x15 || o === 0xd5 || o === 0xd6 || o === 0x3f || o === 0x40 || o === 0x41 || o === 0x42 || o === 0xd0) skip();
    else if (o === 0x02 || o === 0x03 || o === 0x04 || o === 0x06) { if (b[p] === 0x63 || b[p] === 0x64) val(); else skip(); }
    else if (o === 0x1f) { if (b[p] === 0x63 || b[p] === 0x64) val(); else skip(); for (let n = leb(); n > 0; n--) { const k = b[p++]; if (k < 2) skip(); skip(); } }
    else if (o === 0x0e) { for (let n = leb(); n >= 0; n--) skip(); }
    else if (o === 0x11 || o === 0x13) { skip(); skip(); }
    else if (o >= 0x28 && o <= 0x3e) { const a = leb(); if (a & 64) skip(); skip(); }
    else if (o === 0x43) p += 4; else if (o === 0x44) p += 8;
    else if (o === 0x1c) { for (let n = leb(); n > 0; n--) val(); }
    else if (o === 0xfb) {
      const s = leb();
      if (s <= 1 || s === 6 || s === 7 || s >= 0x0b && s <= 0x0e || s === 0x10 || s >= 0x14 && s <= 0x17) skip();
      else if (s >= 2 && s <= 5 || s >= 8 && s <= 0x0a || s >= 0x11 && s <= 0x13) { skip(); skip(); }
      else if (s === 0x18 || s === 0x19) { p++; skip(); skip(); skip(); }
      else if (s > 0x1e) throw new Error('fb ' + s);
    } else if (o === 0xfc) {
      const s = leb();
      if (s === 8 || s === 10 || s === 12 || s === 14) { skip(); skip(); } else if (s > 7) skip();
    } else if (o === 0xfd || o === 0xfe) throw new Error('simd');
  }
}
while (p < b.length) {
  const id = b[p++], size = leb(), end = p + size;
  if (id === 2) for (let n = leb(); n > 0; n--) { let l = leb(); p += l; l = leb(); p += l; const k = b[p++]; if (k === 0) { skip(); imported++; } else if (k === 3) { val(); p++; } else if (k === 2) { const f = b[p++]; skip(); if (f & 1) skip(); } else if (k === 4) { p++; skip(); } else throw new Error('import ' + k); }
  else if (id === 7) for (let n = leb(); n > 0; n--) { const l = leb(); p += l; const k = b[p++], i = leb(); if (k === 0) kept.add(i); }
  else if (id === 8) kept.add(leb());
  else if (id === 9) for (let n = leb(); n > 0; n--) { const f = leb(); if (f === 0) { while (b[p++] !== 0x0b); } else p++; for (let m = leb(); m > 0; m--) add(refs, leb()); }
  else if (id === 10) {
    const n = leb();
    for (let i = 0; i < n; i++) {
      const s = leb(), e = p + s; bodies.push(s);
      let locals = 0; for (let g = leb(); g > 0; g--) { locals += leb(); val(); }
      expr(e, imported + i); if (p !== e) throw new Error('body ' + i);
    }
    codeEnd = p;
  } else if (id === 0) {
    let l = leb(); const nm = b.toString('latin1', p, p + l); p += l;
    if (nm === 'name') while (p < end) { const k = b[p++], m = leb(), e = p + m; if (k === 1) for (let n = leb(); n > 0; n--) { const i = leb(); l = leb(); fnames.set(i, b.toString('utf8', p, p + l)); p += l; } p = e; }
  }
  p = end;
}
const N = bodies.length;
let once = 0, onceBytes = 0, onceSmall = 0, never = 0, refd = 0, twice = 0, tiny = 0, tinyCalls = 0, onceAndRef = 0; const hist = {}; const show = [];
for (let i = 0; i < N; i++) {
  const f = i + imported, c = calls.get(f) || 0, r = refs.get(f) || 0, s = bodies[i];
  if (r) { refd++; if (c === 1) onceAndRef++; continue; }
  if (kept.has(f)) continue;
  if (!c) { never++; continue; }
  if (c === 1) { once++; onceBytes += s; if (s < 200) onceSmall++; const h = s < 20 ? 'below 20' : s < 50 ? 'below 50' : s < 100 ? 'below 100' : s < 300 ? 'below 300' : s < 1000 ? 'below 1000' : 'more'; hist[h] = (hist[h] || 0) + 1; if (once % 2500 === 0) show.push(s + ' ' + fnames.get(f) + ' <- ' + fnames.get(caller.get(f))); }
  else { if (c === 2) twice++; if (s <= 16) { tiny++; tinyCalls += c; } }
}
console.log('CALLERS functions', N, 'bytes', bodies.reduce((a, x) => a + x, 0), 'with a reference', refd, 'never called', never);
console.log('CALLERS called from one place', once, 'bytes', onceBytes, 'below 200 bytes', onceSmall, JSON.stringify(hist), '| two places', twice, '| at most 16 bytes, more places', tiny, 'calls', tinyCalls);
for (const l of show) console.log('CALLERS   ' + l.slice(0, 260));

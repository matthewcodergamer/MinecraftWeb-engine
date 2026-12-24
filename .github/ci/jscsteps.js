// jsc jscsteps.js -- module.wasm : memory after compiling, after instantiating (its start function included), with stand-in imports
const mb = () => { for (let i = 0; i < 4; i++) fullGC(); const f = MemoryFootprint(); return (f.current / 1048576).toFixed(0) + ' MB (peak ' + (f.peak / 1048576).toFixed(0) + '), JS heap ' + (gcHeapSize() / 1048576).toFixed(0) + ' MB'; };
const say = (s) => print('JSCSTEP ' + s + ': ' + mb());
const file = arguments[0]; say('empty');
let bytes = read(file, 'binary'); const size = (bytes.length / 1048576).toFixed(1); say('bytes read, ' + size + ' MB');
const wanted = [];
{ let p = 8; const leb = () => { let r = 0, s = 0, b; do { b = bytes[p++]; r |= (b & 127) << s; s += 7; } while (b & 128); return r >>> 0; };
  const str = () => { const l = leb(); let s = ''; for (let i = 0; i < l; i++) s += String.fromCharCode(bytes[p + i]); p += l; return s; };
  const type = () => { const b = bytes[p++]; if (b === 0x63 || b === 0x64) leb(); return b; };
  while (p < bytes.length) { const id = bytes[p++], size = leb(), end = p + size;
    if (id === 2) { for (let c = leb(); c > 0; c--) { const module = str(), name = str(), kind = bytes[p++]; let more; if (kind === 0) leb(); else if (kind === 2) { const f = bytes[p++]; more = { initial: leb() }; if (f & 1) more.maximum = leb(); if (f & 2) more.shared = true; } else if (kind === 3) { const v = type(); more = { value: { 127: 'i32', 126: 'i64', 125: 'f32', 124: 'f64' }[v] || 'externref', mutable: !!bytes[p++] }; } else if (kind === 4) { p++; leb(); } else throw 'import kind ' + kind; wanted.push({ module, name, kind, more }); } break; } p = end; } }
let t = Date.now(); const m = new WebAssembly.Module(bytes, { builtins: ['js-string'], importedStringConstants: "'" }); print('compiled in ' + (Date.now() - t) + ' ms'); bytes = null; say('compiled');
const thing = () => thing; let last = ''; const nothing = new Set(); const imports = {}; let n = 0;
for (const i of wanted) {
  if (i.module === "'" || i.module.startsWith('wasm:')) continue; n++;
  const o = imports[i.module] = imports[i.module] || {};
  if (i.kind === 0) o[i.name] = () => { last = i.module + '.' + i.name; return nothing.has(last) ? null : thing; };
  else if (i.kind === 2) o[i.name] = new WebAssembly.Memory(i.more);
  else if (i.kind === 3) o[i.name] = new WebAssembly.Global(i.more, i.more.value === 'externref' ? i.name : i.more.value === 'i64' ? 65536n : 65536);
  else if (i.kind === 4) o[i.name] = i.name === 'JSTag' || !WebAssembly.JSTag ? new WebAssembly.Tag({ parameters: ['externref'] }) : WebAssembly.JSTag;
}
say(n + ' stand-in imports');
let inst;
for (let k = 0; k < 40 && !inst; k++) {
  last = ''; t = Date.now();
  try { inst = new WebAssembly.Instance(m, imports); print('instantiated in ' + (Date.now() - t) + ' ms, null from ' + [...nothing]); }
  catch (e) { if (!last || nothing.has(last)) { print('INSTANTIATE FAILED at ' + last + ': ' + String(e).slice(0, 300)); break; } nothing.add(last); }
}
say('instantiated');
try { const s = memoryUsageStatistics(); const c = s.objectTypeCounts || {}; print('JSCOBJ ' + JSON.stringify(Object.fromEntries(Object.entries(s).filter(([, v]) => typeof v === 'number')))); print('JSCOBJ ' + Object.entries(c).sort((a, b) => b[1] - a[1]).slice(0, 30).map(([k, v]) => k + ' ' + v).join(', ')); } catch (e) { print('no statistics ' + e); }

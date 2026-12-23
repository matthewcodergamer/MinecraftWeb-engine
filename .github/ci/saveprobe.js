// Temporary: appended to native/saves.js. Lists what is in the storage: every region file with its chunks.
(function () {
  const S = globalThis.__mcSaves, t0 = performance.now();
  const L = (x) => console.log('[SAVEPROBE] ' + Math.round(performance.now() - t0) + ' ' + x);
  const commit = S.commit;
  S.commit = function (batch, strict) {
    L((globalThis.__mcServerWorker ? 'worker' : 'page') + ' commit strict=' + strict + ' '
      + batch.files.map((f) => f.p.replace('/minecraft/saves/', '') + ':' + f.s).join(' ')
      + ' blocks ' + batch.blocks.map((b) => b[0].split('/').slice(-3).join('/') + '#' + b[1]).slice(0, 60).join(' ') + ' removed ' + batch.remove);
    return commit.apply(S, arguments);
  };
  const fill = S.fill;
  S.fill = function (records) {
    L((globalThis.__mcServerWorker ? 'worker' : 'page') + ' reads ' + records.map((r) => r.p.replace('/minecraft/saves/', '') + ':' + r.s).join(' '));
    return fill.apply(S, arguments);
  };
  const text = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192)); return s; };
  S.dump = async function (label) {
    try {
      const records = await S.list('/minecraft/saves/', false);
      for (const r of records) L(label + ' file ' + r.p + ' ' + r.s);
      const regions = records.filter((r) => r.p.endsWith('.mca'));
      await fill(regions);
      for (const r of regions) {
        const all = new Uint8Array(r.s);
        let holes = 0;
        for (let i = 0; i * 32768 < r.s; i++) {
          const b = r.b[i];
          if (!b) { holes++; continue; }
          all.set(new Uint8Array(b.buffer || b, b.byteOffset || 0, Math.min(b.byteLength, r.s - i * 32768)), i * 32768);
        }
        const v = new DataView(all.buffer);
        const kinds = {}; let count = 0; const special = [];
        for (let i = 0; i < 1024; i++) {
          const o = r.s >= 8192 ? v.getInt32(i * 4) : 0;
          if (!o) continue;
          count++;
          const at = (o >> 8 & 0xffffff) * 4096;
          let kind;
          try {
            const length = v.getInt32(at), version = v.getUint8(at + 4);
            const body = all.subarray(at + 5, at + 4 + length);
            const stream = new Response(body).body.pipeThrough(new DecompressionStream('deflate'));
            const s = text(new Uint8Array(await new Response(stream).arrayBuffer()));
            const k = s.indexOf('Status');
            kind = k < 0 ? 'no status' : s.substr(k + 8, s.charCodeAt(k + 6) * 256 + s.charCodeAt(k + 7));
            const flags = ['diamond_block', 'emerald_block'].filter((n) => s.includes(n));
            if (flags.length || i === 0) special.push('chunk ' + i % 32 + ',' + (i >> 5) + ' ' + kind + ' v' + version + ' ' + s.length + ' bytes at ' + timestamp(v, i) + ' [' + flags + ']');
          } catch (e) { kind = 'BAD ' + e; }
          kinds[kind] = (kinds[kind] || 0) + 1;
        }
        L(label + ' region ' + r.p.split('/').slice(3).join('/') + ' size ' + r.s + ' holes ' + holes + ' chunks ' + count + ' ' + JSON.stringify(kinds) + ' ' + special.join(' | '));
      }
    } catch (e) { L(label + ' dump failed ' + (e && e.stack || e)); }
    S.dumped = label;
  };
  const timestamp = (v, i) => v.getInt32(4096 + i * 4);
})();

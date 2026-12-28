// Test help: makes every saved world look like one of an older version (DataVersion in level.dat).
// Sets __oldWorld to 'done N' or to the error. Used by oldworld.txt.
(async () => {
  const VERSION = 5000;
  const ask = (r) => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
  const through = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
  try {
    const db = await ask(indexedDB.open('mc-saves', 1));
    const files = (await ask(db.transaction('files').objectStore('files').getAll())).filter((f) => /\/saves\/[^/]+\/level\.dat$/.test(f.p));
    let changed = 0;
    for (const file of files) {
      const range = IDBKeyRange.bound([file.p], [file.p, []]);
      const parts = await ask(db.transaction('blocks').objectStore('blocks').getAll(range));
      const all = new Uint8Array(await new Blob(parts).arrayBuffer()).slice(0, file.s);
      const nbt = await through(all, new DecompressionStream('gzip'));
      // TAG_Int, length of the name, "DataVersion", then the number
      const name = [3, 0, 11, ...new TextEncoder().encode('DataVersion')];
      let was = 0;
      for (let i = 0; i + name.length + 4 <= nbt.length; i++) {
        if (name.every((b, k) => nbt[i + k] === b)) {
          const view = new DataView(nbt.buffer, i + name.length, 4);
          was = view.getInt32(0);
          view.setInt32(0, VERSION);
          changed++;
        }
      }
      const packed = await through(nbt, new CompressionStream('gzip'));
      const t = db.transaction(['files', 'blocks'], 'readwrite');
      t.objectStore('blocks').delete(range);
      for (let i = 0; i * 32768 < packed.length; i++) t.objectStore('blocks').put(packed.slice(i * 32768, (i + 1) * 32768), [file.p, i]);
      t.objectStore('files').put({ ...file, s: packed.length });
      await new Promise((ok, no) => { t.oncomplete = ok; t.onabort = () => no(t.error); });
      console.log('OLDWORLD ' + file.p + ' was ' + was + ', now ' + VERSION);
    }
    db.close();
    window.__oldWorld = changed ? 'done ' + changed : 'no DataVersion in ' + files.length + ' worlds';
  } catch (e) { window.__oldWorld = String(e); }
  console.log('OLDWORLD ' + window.__oldWorld);
})();

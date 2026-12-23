// Worlds and settings in the browser's storage (IndexedDB), on the page and in the server worker.
//
// Java keeps its files in memory (mcport.rt.fs.BrowserDisk) and hands changed 32 KiB blocks to
// commit(); one batch is one transaction, so a tab that dies in the middle leaves the last
// complete state. Two stores:
//   files   {p: path, s: size, m: modified}, key p
//   blocks  bytes, key [path, block number]
// boot() runs while the game downloads and reads what the world list and the options need.
// ?saves=0 plays without storage.
'use strict';
(function () {
  const DB = 'mc-saves';
  const LISTED = /^\/minecraft\/saves\/[^/]+\/(level\.dat|level\.dat_old|icon\.png)$/;
  const STUCK_MS = 30000;
  let off = false;
  try { off = new URLSearchParams(location.search).get('saves') === '0'; } catch (e) { /* no address */ }
  let opening = null;
  let tail = Promise.resolve();   // commits run one after the other
  const held = new Map();
  let wake = null;
  const S = globalThis.__mcSaves = {
    ok: false,
    booted: null,
    commits: 0,
    bytes: 0,
    lastError: '',

    /** Opens the database; ok says whether it worked. Never rejects. */
    async start(timeoutMs) {
      if (off || typeof indexedDB === 'undefined') return false;
      try {
        // Safari has versions whose first open never answers.
        await answered(open(), timeoutMs);
        S.ok = true;
      } catch (e) {
        S.failed('open', e);
      }
      return S.ok;
    },

    async boot() {
      if (off) return;
      if (await S.start()) {
        try {
          S.booted = await S.list('', true);
          return;
        } catch (e) {
          S.failed('read', e);
        }
      }
      // Nothing is saved in this visit. Say so once the player can read it.
      const title = setInterval(() => {
        if (!/screens\.TitleScreen/.test((globalThis.__mc && globalThis.__mc['boot-state']) || '')) return;
        clearInterval(title);
        S.tell(typeof indexedDB === 'undefined' ? 'This browser keeps no data for the site: worlds last until the page closes.'
          : 'Your saved worlds could not be opened. Reload the page before you play, or this visit will not be saved.');
      }, 1000);
    },

    /** Records of the files under a prefix; listing: with the contents the world list shows. */
    async list(prefix, listing) {
      const records = await run(['files'], 'readonly', (t) => ask(prefix
        ? t.objectStore('files').getAll(IDBKeyRange.bound(prefix, prefix + '\uffff'))
        : t.objectStore('files').getAll()));
      if (listing) await S.fill(records.filter((r) => !r.p.startsWith('/minecraft/saves/') || LISTED.test(r.p)));
      return records;
    },

    /** Reads the blocks of these records into r.b. */
    async fill(records) {
      if (!records.length) return;
      const parts = await run(['blocks'], 'readonly', (t) => {
        const store = t.objectStore('blocks');
        return Promise.all(records.map((r) => {
          const range = all(r.p);
          return Promise.all([ask(store.getAllKeys(range)), ask(store.getAll(range))]);
        }));
      });
      records.forEach((r, i) => {
        r.b = [];
        const [keys, values] = parts[i];
        keys.forEach((key, k) => { r.b[key[1]] = values[k]; });
      });
    },

    commit(batch, strict) {
      const next = tail.then(() => batch.remove.length || batch.files.length ? write(batch, strict) : undefined);
      tail = next.catch(() => {});
      return next;
    },

    /** Claims a world: false when another tab or the other side of this one keeps it. */
    lock(name, waitMs) {
      if (held.has(name) || !(navigator.locks && navigator.locks.request)) return Promise.resolve(true);
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), waitMs);
      return new Promise((resolve) => {
        navigator.locks.request('mc-world:' + name, { signal: stop.signal }, () => {
          clearTimeout(timer);
          return new Promise((release) => { held.set(name, release); resolve(true); });
        }).catch(() => resolve(false));
      });
    },

    unlock(name) {
      const release = held.get(name);
      held.delete(name);
      if (release) release();
    },

    wake() { if (wake) wake(); },

    idle(ms) {
      return new Promise((resolve) => {
        const timer = setTimeout(done, ms);
        function done() { clearTimeout(timer); if (wake === done) wake = null; resolve(); }
        wake = done;
      });
    },

    /** Logs a storage problem and, when a world is at stake, tells the player (once a minute). */
    failed(what, error) {
      const full = error && error.name === 'QuotaExceededError';
      S.lastError = what + ': ' + (error && (error.name + ' ' + error.message) || error);
      console.error('[SAVES] ' + S.lastError);
      if (what !== 'write') return;
      const now = Date.now();
      if (now - (S.toldAt || 0) < 60e3) return;
      S.toldAt = now;
      S.tell(full ? 'The world could not be saved: this device has no space left for the site.'
        : 'The world could not be saved in this browser.');
    },

    /** A message for the player, shown by the page around the game. */
    tell(text) {
      if (globalThis.__mcServerWorker) { self.postMessage({ t: 'save-error', id: 0, s: text }); return; }
      try { parent.postMessage({ source: 'mc-brain', type: 'world-error', text }, '*'); } catch (e) { /* no host page */ }
    },

    /** Asks the browser not to clear the worlds when space runs low. Firefox would show a question. */
    keep() {
      if (S.kept || !navigator.storage || !navigator.storage.persist || /firefox/i.test(navigator.userAgent)) return;
      S.kept = true;
      navigator.storage.persist().catch(() => {});
    },
  };

  function all(path) {
    return IDBKeyRange.bound([path], [path, []]);
  }

  function ask(request) {
    const answer = new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    // When a transaction dies, all its requests fail; run() reports it once.
    answer.catch(() => {});
    return answer;
  }

  function answered(promise, ms) {
    let timer;
    const late = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('no answer from the storage')), ms || 8000); });
    return Promise.race([promise, late]).finally(() => clearTimeout(timer));
  }

  function open() {
    if (opening) return opening;
    const mine = opening = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('files', { keyPath: 'p' });
        request.result.createObjectStore('blocks');
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const gone = () => { if (opening === mine) opening = null; };
        db.onclose = gone;
        db.onversionchange = () => { gone(); db.close(); };
        resolve(db);
      };
    });
    mine.catch(() => { if (opening === mine) opening = null; });
    return mine;
  }

  /**
   * One transaction. iOS drops the database connection of a page that was in the background, and
   * every later call on it fails until it is opened again, so a failure is tried twice more.
   */
  async function run(stores, mode, body, options) {
    for (let attempt = 0; ; attempt++) {
      try {
        const db = await answered(open());
        const t = db.transaction(stores, mode, options);
        let stuck;
        const finished = new Promise((resolve, reject) => {
          t.oncomplete = resolve;
          t.onabort = () => reject(t.error || new Error('transaction aborted'));
          // Aborted first, so that it cannot overwrite something newer when it wakes up after all.
          // (That is also why nothing here calls t.commit(): no abort is possible after it.)
          stuck = setTimeout(() => {
            try { t.abort(); } catch (e) { /* already over */ }
            reject(new Error('no answer from the storage'));
          }, STUCK_MS);
        });
        finished.catch(() => {});
        try {
          const result = await Promise.race([body(t), finished.then(() => new Promise(() => {}))]);
          await finished;
          return result;
        } catch (e) {
          // The transaction's own reason (such as no space left) says more than the request's.
          try { t.abort(); } catch (x) { /* already over */ }
          throw t.error || e;
        } finally {
          clearTimeout(stuck);
        }
      } catch (e) {
        if (attempt >= 2 || (e && e.name === 'QuotaExceededError')) throw e;
        const old = opening;
        opening = null;
        if (old) old.then((db) => db.close(), () => {});
        await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
      }
    }
  }

  async function write(batch, strict) {
    await run(['files', 'blocks'], 'readwrite', (t) => {
      const files = t.objectStore('files');
      const blocks = t.objectStore('blocks');
      for (const path of batch.remove) { files.delete(path); blocks.delete(all(path)); }
      for (const [path, count] of batch.trim) blocks.delete(IDBKeyRange.bound([path, count], [path, []]));
      for (const [path, i, data] of batch.blocks) blocks.put(data, [path, i]);
      for (const file of batch.files) files.put(file);
    }, { durability: strict ? 'strict' : 'relaxed' });
    S.commits++;
    for (const b of batch.blocks) S.bytes += b[2].byteLength;
    S.keep();
  }

  // The last moment a phone gives a page that is being left: write now instead of in some seconds.
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => { if (document.hidden) S.wake(); });
    addEventListener('pagehide', () => S.wake());
  }
})();

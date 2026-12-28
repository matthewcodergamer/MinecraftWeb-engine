// Downloads of the two big files, the WebAssembly module and the resource archive, as gzip.
//
// scripts/pack_downloads.py writes packed/<build>.json next to gzip copies of both files:
//   { "wasm":   { "path": "packed/<hash>.wasm.gz",   "size": <gzip bytes>, "raw": <bytes> },
//     "assets": { "path": "packed/<hash>.assets.gz", "size": <gzip bytes>, "raw": <bytes> } }
// An iPhone loads "split": { "wasm": ..., "code": ... } in place of "wasm" when it is there: the same
// module in two parts (native/split.js), of which Safari only keeps the used one ready.
// The names are content hashes, so a page only ever gets the files it was built with, and a new
// build downloads again only what changed. The bytes are unpacked while they arrive: the module
// goes straight into the browser's streaming compiler and the archive into its final buffer, so
// neither exists twice in memory (iOS kills tabs over that) and both can load side by side.
// A dropped connection continues where it stopped. The packed bytes are kept in Cache Storage.
'use strict';
(function () {
  const CACHE = 'mc-packed-v1';
  const STALL_MS = 20000;      // no bytes for this long: reconnect
  const MAX_FAILURES = 6;      // in a row, without a byte in between

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /** Resolves like `promise`, or rejects after `ms` and calls `onTimeout`. */
  function within(promise, ms, onTimeout) {
    let timer;
    return Promise.race([promise, new Promise((resolve, reject) => {
      timer = setTimeout(() => { onTimeout(); reject(new Error('no data for ' + Math.round(ms / 1000) + ' s')); }, ms);
    })]).finally(() => clearTimeout(timer));
  }

  /** The file's bytes; reconnects with a Range request after a failure. `size` is its exact length. */
  function resumable(url, size, onProgress) {
    let got = 0, failures = 0, reader = null, controller = null;
    const drop = () => { const c = controller; reader = null; controller = null; if (c) { try { c.abort(); } catch (e) { /* closed */ } } };
    async function open() {
      controller = new AbortController();
      const response = await within(fetch(url, {
        signal: controller.signal,
        headers: got ? { Range: 'bytes=' + got + '-' } : {},
      }), STALL_MS, drop);
      if (got ? response.status !== 206 : !response.ok) {
        const error = new Error('HTTP ' + response.status + ' for ' + url);
        // A missing or forbidden file stays that way; a server without Range cannot resume.
        error.fatal = (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429)
          || response.status === 200;
        throw error;
      }
      reader = response.body.getReader();
    }
    return new ReadableStream({
      async pull(out) {
        for (;;) {
          try {
            if (!reader) await open();
            const step = await within(reader.read(), STALL_MS, drop);
            if (step.done) {
              if (got !== size) throw new Error('got ' + got + ' of ' + size + ' bytes of ' + url);
              out.close();
              return;
            }
            got += step.value.length;
            if (got > size) { const e = new Error(url + ' is longer than ' + size + ' bytes'); e.fatal = true; throw e; }
            failures = 0;
            out.enqueue(step.value);
            onProgress(got, size);
            return;
          } catch (error) {
            drop();
            if (error.fatal || ++failures > MAX_FAILURES) { out.error(error); return; }
            console.warn('[DOWNLOAD] ' + error.message + '; continuing at byte ' + got);
            await sleep(Math.min(5000, 250 * 2 ** (failures - 1)));
          }
        }
      },
      cancel: drop,
    });
  }

  async function openCache() {
    if (noCache || typeof caches === 'undefined' || !caches.open) return null;
    try { return await caches.open(CACHE); } catch (e) { return null; }
  }
  let noCache = false;
  try { noCache = new URLSearchParams(location.search).get('nocache') === '1'; } catch (e) { /* not a page */ }

  /** Whether the device has room for `size` more bytes next to what the game itself stores. */
  async function hasRoom(size) {
    try {
      const estimate = await navigator.storage.estimate();
      const free = (estimate.quota || 0) - (estimate.usage || 0);
      return !(free > 0 && free < size + 128 * 1048576);
    } catch (e) { return true; }
  }

  /**
   * The unpacked bytes of a manifest entry as a stream. `saved` (in the result) settles when the
   * cache write is over; nothing waits for it.
   */
  async function open(entry, onProgress) {
    const url = new URL(entry.path, entry.base).href;
    const cache = await openCache();
    const key = new URL(entry.path, location.href).href;
    let packed = null, cached = false, saved = Promise.resolve(false);
    if (cache) {
      try {
        const hit = await cache.match(key);
        if (hit && hit.body && Number(hit.headers.get('content-length')) === entry.size) {
          packed = hit.body;
          cached = true;
          onProgress(entry.size, entry.size, true);
        }
      } catch (e) { /* download it */ }
    }
    if (!packed) {
      packed = resumable(url, entry.size, onProgress);
      if (cache && await hasRoom(entry.size)) {
        const [use, keep] = packed.tee();
        packed = use;
        saved = cache.put(key, new Response(keep, {
          headers: { 'content-type': 'application/gzip', 'content-length': String(entry.size) },
        })).then(() => true, (error) => {
          console.warn('[DOWNLOAD] not saved on this device: ' + (error && error.message || error));
          return false;
        });
      }
    }
    return { stream: packed.pipeThrough(new DecompressionStream('gzip')), cached, saved, key };
  }

  /** Drops a cached file that turned out to be unusable, so that the next attempt downloads it. */
  async function forget(entry) {
    const cache = await openCache();
    if (cache) { try { await cache.delete(new URL(entry.path, location.href).href); } catch (e) { /* gone */ } }
  }

  /**
   * Runs `use` on the entry's bytes. If that fails, `again` gets them once more: from the saved copy
   * when this download was just saved, or from the network when it was the saved copy that failed.
   */
  async function withEntry(entry, onProgress, use, again) {
    const first = await open(entry, onProgress);
    try {
      return await use(first.stream);
    } catch (error) {
      if (first.cached) await forget(entry);
      else if (!await first.saved) throw error;
      console.warn('[DOWNLOAD] ' + entry.path + ' failed (' + (error && error.message || error) + '); second attempt');
      try {
        return await (again || use)((await open(entry, onProgress)).stream);
      } catch (second) {
        await forget(entry);
        throw second;
      }
    }
  }

  /** The module, compiled as it arrives with the options TeaVM's runtime uses. */
  function compile(entry, onProgress) {
    const builtins = { builtins: ['js-string'] };
    return withEntry(entry, onProgress, (stream) => WebAssembly.compileStreaming(
      new Response(stream, { headers: { 'content-type': 'application/wasm' } }), builtins),
    // A browser that cannot stream-compile a body made by the page compiles the finished bytes.
    async (stream) => WebAssembly.compile(await collect(entry, stream), builtins));
  }

  /** The whole file in one ArrayBuffer of its exact size. */
  function buffer(entry, onProgress) {
    return withEntry(entry, onProgress, (stream) => collect(entry, stream));
  }

  async function collect(entry, stream) {
    const out = new Uint8Array(entry.raw);
    const reader = stream.getReader();
    let at = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (at + value.length > out.length) throw new Error(entry.path + ' unpacks to more than ' + entry.raw + ' bytes');
      out.set(value, at);
      at += value.length;
    }
    if (at !== entry.raw) throw new Error(entry.path + ' unpacked to ' + at + ' of ' + entry.raw + ' bytes');
    return out.buffer;
  }

  /** The build's manifest from the first base that has it; null when there is none (raw files then). */
  async function manifest(build, bases) {
    if (typeof DecompressionStream !== 'function' || typeof WebAssembly.compileStreaming !== 'function') return null;
    for (const base of bases) {
      const root = new URL(base, location.href).href;
      for (let attempt = 0; attempt < 2; attempt++) {
        const controller = new AbortController();
        try {
          const response = await within(fetch(new URL('packed/' + build + '.json', root).href, { signal: controller.signal }),
            8000, () => controller.abort());
          if (!response.ok) break;               // not published there
          const found = await response.json();
          const ios = !!(globalThis.__mcDevice && globalThis.__mcDevice.ios);
          const choice = new URLSearchParams(location.search).get('split');
          if (found.split && globalThis.__mcSplit && (choice === '1' || (ios && choice !== '0'))) {
            found.wasm = found.split.wasm;
            found.code = found.split.code;
          }
          const kinds = found.code ? ['wasm', 'assets', 'code'] : ['wasm', 'assets'];
          for (const kind of kinds) {
            const entry = found[kind];
            if (!entry || !entry.path || !(entry.size > 0) || !(entry.raw > 0)) throw new Error('bad manifest');
            entry.base = root;
          }
          prune(kinds.map((kind) => found[kind].path));
          return found;
        } catch (error) {
          console.warn('[DOWNLOAD] manifest from ' + root + ': ' + (error && error.message || error));
        }
      }
    }
    return null;
  }

  /** Forgets files of older builds. */
  async function prune(paths) {
    const cache = await openCache();
    if (cache) {
      try {
        const keep = new Set(paths.map((path) => new URL(path, location.href).href));
        for (const request of await cache.keys()) if (!keep.has(request.url)) await cache.delete(request);
      } catch (e) { /* next time */ }
    }
  }

  /** Earlier versions kept every build's unpacked module (60-112 MB each) in the page's private files. */
  async function dropOldCopies() {
    try { await (await navigator.storage.getDirectory()).removeEntry('mc-client', { recursive: true }); } catch (e) { /* none */ }
  }

  globalThis.__mcDownload = { manifest, compile, buffer, resumable, dropOldCopies, CACHE };
})();

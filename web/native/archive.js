// The game's file archive (textures, models, data packs, language tables).
//
// Loading the game reads most of it once. After that it is needed again only when a world starts and,
// a few files at a time, while playing, so once the title screen or a world is up the page gives its
// copy away: 256 KB pieces go to the browser as Blobs, which it keeps outside of this page's memory
// (that is what a phone limits), and read() fetches the piece it needs.
//
// iOS may drop such Blobs while the page is in the background. When the player comes back a piece is
// tried; if it is gone the archive is taken from the download cache again. A read in between gets the
// bytes from the server.
'use strict';
(function () {
  const PIECE = 256 * 1024;
  const RECENT = 16;       // pieces kept at hand while files are being read
  const RECENT_MS = 5000;

  /**
   * index: file name -> [offset, size] in data. again: loads the archive's bytes once more (a promise of
   * an ArrayBuffer). sources: addresses of the plain archive, whose offsets are those of data.
   */
  function open(index, data, again, sources) {
    let pieces = null;           // Blob addresses once the page's copy is gone
    const recent = new Map();    // piece number -> bytes, least recently used first
    let sweep = 0;
    let busy = false;
    const size = data.byteLength;
    const A = {
      index,
      data,                      // null once it was given away
      stats: { fetched: 0, fromServer: 0, renewed: 0 },

      /** The bytes of a file as an Int8Array. They may be shared: copy them before changing them. */
      read(offset, length) {
        if (A.data) return new Int8Array(A.data, offset, length);
        const first = Math.floor(offset / PIECE);
        const inside = offset - first * PIECE;
        if (inside + length <= PIECE) return new Int8Array(piece(first).buffer, inside, length);
        const out = new Int8Array(length);
        for (let at = 0; at < length;) {
          const n = Math.floor((offset + at) / PIECE);
          const from = offset + at - n * PIECE;
          const part = piece(n).subarray(from, Math.min(PIECE, from + length - at));
          out.set(part, at);
          at += part.length;
        }
        return out;
      },

      /** Gives the page's copy away. False when this browser cannot read it back; the copy stays then. */
      async release() {
        if (busy || !A.data) return !A.data;
        busy = true;
        try {
          const made = [];
          for (let at = 0; at < size; at += PIECE) {
            made.push(URL.createObjectURL(new Blob([new Uint8Array(A.data, at, Math.min(PIECE, size - at))])));
            if (made.length % 8 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
          }
          for (const n of [0, made.length >> 1, made.length - 1]) {
            const want = new Uint8Array(A.data, n * PIECE, Math.min(PIECE, size - n * PIECE));
            const got = fetchPiece(made[n]);
            if (!got || got.length !== want.length || got.some((b, i) => b !== want[i])) {
              made.forEach((url) => URL.revokeObjectURL(url));
              console.warn('[ARCHIVE] this browser does not read Blobs back; the archive stays in memory');
              return false;
            }
          }
          if (pieces) pieces.forEach((url) => URL.revokeObjectURL(url));
          pieces = made;
          A.data = null;
          console.log('[ARCHIVE] ' + (size / 1048576).toFixed(1) + ' MB moved out of the page');
          return true;
        } catch (e) {
          console.warn('[ARCHIVE] stays in memory: ' + (e && e.message || e));
          return false;
        } finally {
          busy = false;
        }
      },

      /** Tests one piece and loads the archive again when the browser has dropped it. */
      async check() {
        if (A.data || busy) return;
        try {
          const answer = await fetch(pieces[0]);
          if ((await answer.arrayBuffer()).byteLength === Math.min(PIECE, size)) return;
        } catch (e) { /* gone */ }
        try {
          const bytes = await again();
          if (bytes.byteLength !== size) throw new Error(bytes.byteLength + ' bytes instead of ' + size);
          A.stats.renewed++;
          A.data = bytes;
          await A.release();
        } catch (e) {
          console.warn('[ARCHIVE] could not be loaded again: ' + (e && e.message || e));
        }
      },
    };

    function piece(n) {
      let bytes = recent.get(n);
      if (bytes) {
        recent.delete(n);
      } else {
        A.stats.fetched++;
        const length = Math.min(PIECE, size - n * PIECE);
        bytes = fetchPiece(pieces[n]);
        if (!bytes || bytes.length !== length) bytes = fromServer(n * PIECE, length);
        if (recent.size >= RECENT) recent.delete(recent.keys().next().value);
      }
      recent.set(n, bytes);
      clearTimeout(sweep);
      sweep = setTimeout(() => recent.clear(), RECENT_MS);
      return bytes;
    }

    function fromServer(offset, length) {
      for (const source of sources) {
        const bytes = fetchPiece(source, 'bytes=' + offset + '-' + (offset + length - 1));
        if (bytes && bytes.length === length) {
          A.stats.fromServer++;
          return bytes;
        }
      }
      throw new Error('the game archive cannot be read any more; reload the page');
    }

    return A;
  }

  /**
   * Java reads files in the middle of its work, so this has to answer at once. A synchronous request
   * can only return text; this character set maps every byte to one character.
   */
  function fetchPiece(url, range) {
    try {
      const request = new XMLHttpRequest();
      request.open('GET', url, false);
      if (range) request.setRequestHeader('Range', range);
      request.overrideMimeType('text/plain; charset=x-user-defined');
      request.send();
      if (request.status !== (range ? 206 : 200)) return null;
      const text = request.responseText;
      const bytes = new Uint8Array(text.length);
      for (let i = 0; i < bytes.length; i++) bytes[i] = text.charCodeAt(i);
      return bytes;
    } catch (e) {
      return null;
    }
  }

  /** Waits until loading is over (the first screen or a world), then gives the page's copy away. */
  function releaseWhenLoaded(archive) {
    let loaded = 0;
    const timer = setInterval(() => {
      const boot = ' ' + ((globalThis.__mc && globalThis.__mc['boot-state']) || '');
      if (!/ overlay=null /.test(boot) || !/screens\.| level=true/.test(boot)) return;
      // Where the world runs in a worker, that one takes its files shortly after the title screen appears.
      if (++loaded < (globalThis.__mcServerLink && __mcServerLink.enabled ? 4 : 1)) return;
      clearInterval(timer);
      archive.release();
    }, 1000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) archive.check(); });
  }

  globalThis.__mcArchive = { open, releaseWhenLoaded };
})();

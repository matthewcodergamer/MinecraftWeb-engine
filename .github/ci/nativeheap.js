// Appended to heap.js by nativeheap.yml: who holds the large blocks of the native heap.
(function () {
  const h = globalThis.__mcHeap, malloc = h.malloc, free = h.free, live = new Map();
  Error.stackTraceLimit = 60;
  let small = 0;
  h.malloc = function (n, a) { const p = malloc(n, a); if (n >= 32768) live.set(p, [n, new Error().stack]); else small += n; return p; };
  h.free = function (p) { live.delete(p); return free(p); };
  h.report = function (label) {
    const groups = new Map(); let sum = 0;
    for (const [n, stack] of live.values()) {
      sum += n;
      const frames = stack.split('\n').slice(2).map((s) => (/at ([^ ]+)/.exec(s) || [])[1] || '').map((s) => s.replace(/@caller.*|\$caller.*|_\d+$/, ''))
        .filter((s) => /^(net|com|mcport)\./.test(s) && !/MemoryUtil|\.rt\.|BufferUtils|FrameLoop/.test(s)).map((s) => s.replace(/^net\.minecraft\.|^com\.mojang\./, ''));
      const seen = frames.filter((s, i) => s !== frames[i - 1]).slice(0, 7).join(' < ') || stack.split('\n').slice(2, 7).join(' | ').slice(0, 300);
      const g = groups.get(seen) || [0, 0, 0]; g[0] += n; g[1]++; g[2] = Math.max(g[2], n); groups.set(seen, g);
    }
    const mb = (n) => (n / 1048576).toFixed(1);
    console.log('NATIVE ' + label + ' in use ' + mb(h.inUse) + ' MB, size ' + mb(h.size) + ', blocks over 32 KB ' + mb(sum) + ' MB in ' + live.size);
    for (const [k, g] of [...groups].sort((a, b) => b[1][0] - a[1][0]).slice(0, 45)) console.log('NATIVE ' + label + ' ' + mb(g[0]).padStart(7) + ' MB ' + String(g[1]).padStart(5) + ' largest ' + mb(g[2]) + '  ' + k.slice(0, 420));
    return live.size;
  };
})();

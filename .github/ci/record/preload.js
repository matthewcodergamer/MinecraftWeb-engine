// Collects which functions the counting module (wasmsplit instrument) says were called, across page reloads.
try { sessionStorage.setItem('mw_play_pass', String(Date.now())); } catch (e) {}
(function () {
  if (typeof WebAssembly !== 'object' || self.__mcCalled) return;
  const original = WebAssembly.instantiate;
  WebAssembly.instantiate = function () {
    return original.apply(this, arguments).then((r) => { const x = (r.instance || r).exports; if (x && x.__called) watch(x.__called); return r; });
  };
  function watch(called) {
    let n = 0;
    try { for (;; n += 1024) called(n); } catch (e) { n = Math.max(0, n - 1024); }
    try { for (;; n++) called(n); } catch (e) { /* the end */ }
    const bits = new Uint8Array(Math.ceil(n / 8));
    try { const old = atob(sessionStorage.getItem('mw_called') || ''); for (let i = 0; i < old.length; i++) bits[i] = old.charCodeAt(i); } catch (e) { /* first */ }
    self.__mcCalled = () => {
      for (let i = 0; i < n; i++) if (called(i)) bits[i >> 3] |= 1 << (i & 7);
      let s = ''; for (const b of bits) s += String.fromCharCode(b);
      sessionStorage.setItem('mw_called', btoa(s)); return 'saved ' + n;
    };
    setInterval(self.__mcCalled, 5000);
  }
})();

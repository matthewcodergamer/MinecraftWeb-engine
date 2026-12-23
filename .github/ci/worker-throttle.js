// Test only: slows the server worker down like Chrome's CPU throttling slows the page (the browser
// refuses to throttle workers). After every task the worker spins for (rate - 1) times as long as
// the task ran, so a world in the worker costs what it would on the slower device. perf-mac.yml puts
// this in front of server-worker.js, for the old build and the new one alike.
(function (rate) {
  'use strict';
  if (!(rate > 1)) return;
  let inTask = false;
  const slowed = (f) => typeof f !== 'function' ? f : function () {
    if (inTask) return f.apply(this, arguments);
    inTask = true;
    const start = performance.now();
    try {
      return f.apply(this, arguments);
    } finally {
      // One microtask later, so that promise callbacks of this task are counted as well.
      Promise.resolve().then(() => {
        const end = performance.now() + (performance.now() - start) * (rate - 1);
        while (performance.now() < end) { /* spin */ }
        inTask = false;
      });
    }
  };
  for (const name of ['setTimeout', 'setInterval']) {
    const original = self[name];
    self[name] = function (f, ...rest) { return original.call(self, slowed(f), ...rest); };
  }
  for (const target of [MessagePort.prototype, self]) {
    let at = target, d;
    while (at && !(d = Object.getOwnPropertyDescriptor(at, 'onmessage'))) at = Object.getPrototypeOf(at);
    if (d && d.set) {
      Object.defineProperty(target, 'onmessage', { configurable: true, get: d.get, set(f) { d.set.call(this, slowed(f)); } });
    }
  }
  const add = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (type, f, options) {
    return add.call(this, type, type === 'message' ? slowed(f) : f, options);
  };
  self.__mcThrottle = rate;
})(Number('RATE'));

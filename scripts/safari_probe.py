#!/usr/bin/env python3
"""Boot the game in real Safari (safaridriver) and report how far it gets.

Usage: safari_probe.py URL [--minutes N] [--shots DIR]

Safari's WebDriver has no console log access, so the staged pages carry a small
capture script (see the safari-probe workflow) that keeps errors, rejections and
console.error/warn lines in window.__probe. This script polls that, the loader
stage (window.__mc) and feature support every few seconds, prints them, and takes
screenshots (echoed as MWIMG lines for the job log).
"""
import argparse, base64, json, os, sys, time
from selenium import webdriver

PROBE_JS = r"""
const out = { t: Math.round(performance.now()), ua: navigator.userAgent };
const f = document.getElementById('mc-brain');
const w = (f && f.contentWindow) || window;
function grab(win, tag) {
  try {
    const mc = win.__mc || {};
    out[tag] = {
      stage: mc.stage, javaStage: mc.javaStage, boot: mc['boot-state'],
      errors: (win.__probe && win.__probe.lines || []).slice(-25),
      heapMB: win.__mcHeap ? Math.round(win.__mcHeap.size / 1048576) : null,
      device: win.__mcDevice || null,
      gpu: win.__mcWebGPU ? { adapter: !!win.__mcWebGPU.adapter, device: !!win.__mcWebGPU.device, lost: !!win.__mcWebGPU.lost } : null,
      text: (win.document && win.document.body ? win.document.body.innerText : '').slice(0, 400),
    };
  } catch (e) { out[tag] = { error: String(e) }; }
}
grab(window, 'host');
if (w !== window) grab(w, 'brain');
out.gl2 = (function (g) {
  if (!g || !g.ready) return null;
  const s = g.snapshot();
  return { frame: s.frame, draws: s.draws, programs: s.programs, programErrors: s.programErrors, passes: s.passes,
    adapter: s.adapter, errors: (g.errors || []).slice(-10), gpuAvg: s.gpuAvg, intervalAvg: s.intervalAvg, perFrame: s.perFrame };
})(w.__mcWebGL2);
out.gl2warn = ((w.__probe && w.__probe.lines) || []).filter(function (l) {
  return l.indexOf('[WebGL2]') >= 0 || l.indexOf('GLSL') >= 0 || l.indexOf('Graphics:') >= 0;
}).slice(0, 60);
out.frame = (w.__mcWebGPU && w.__mcWebGPU.frame) || 0;
out.features = {
  webgpu: !!navigator.gpu,
  resizableAB: (() => { try { return new ArrayBuffer(8, { maxByteLength: 16 }).resizable === true; } catch (e) { return false; } })(),
  wasmGC: (() => { try { return WebAssembly.validate(new Uint8Array([0,97,115,109,1,0,0,0,1,5,1,95,1,127,0])); } catch (e) { return 'err ' + e; } })(),
  opfs: !!(navigator.storage && navigator.storage.getDirectory),
  offscreen: typeof OffscreenCanvas !== 'undefined',
};
return JSON.stringify(out);
"""

CANVAS_JS = """
const done = arguments[arguments.length - 1];
try {
  const f = document.getElementById('mc-brain');
  const w = (f && f.contentWindow) || window;
  const g = w.__mcWebGPU;
  if (!g || !g.captureImage || !(g.frame > 0)) { done('skip: ' + (g ? 'frame ' + g.frame : 'no renderer')); return; }
  const t = setTimeout(() => done('timeout'), 8000);
  g.captureImage('image/jpeg', 0.85).then((u) => { clearTimeout(t); done(u || 'empty'); },
    (e) => { clearTimeout(t); done('rejected: ' + (e && e.message || e)); });
} catch (e) { done('error: ' + (e && e.message || e)); }
"""

def canvas_shot(driver, name, outdir):
    """The exact presented game frame (a WebGL2 canvas is blank in page screenshots once composited)."""
    try:
        driver.set_script_timeout(20)
        url = driver.execute_async_script(CANVAS_JS)
    except Exception as exc:
        print("CANVAS shot failed:", type(exc).__name__, str(exc)[:200], flush=True)
        return
    if not (isinstance(url, str) and url.startswith("data:image/jpeg;base64,")):
        print("CANVAS shot {}: {}".format(name, str(url)[:200]), flush=True)
        return
    data = base64.b64decode(url.split(",", 1)[1])
    with open(os.path.join(outdir, name + "-canvas.jpg"), "wb") as f:
        f.write(data)
    enc = base64.b64encode(data).decode()
    print("MWIMG-BEGIN {}-canvas.jpg {}".format(name, len(data)), flush=True)
    for i in range(0, len(enc), 8000):
        print("MWIMG " + enc[i:i + 8000], flush=True)
    print("MWIMG-END {}-canvas.jpg".format(name), flush=True)

def shot(driver, name, outdir):
    canvas_shot(driver, name, outdir)
    path = os.path.join(outdir, name + ".png")
    driver.save_screenshot(path)
    try:
        from PIL import Image
        im = Image.open(path).convert("RGB")
        im.thumbnail((1280, 1280))
        jp = path[:-4] + ".jpg"
        im.save(jp, quality=80)
        data = open(jp, "rb").read()
        name = name + ".jpg"
    except Exception:
        data = open(path, "rb").read()
        name = name + ".png"
    enc = base64.b64encode(data).decode()
    print("MWIMG-BEGIN {} {}".format(name, len(data)), flush=True)
    for i in range(0, len(enc), 8000):
        print("MWIMG " + enc[i:i + 8000], flush=True)
    print("MWIMG-END {}".format(name), flush=True)

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("url")
    ap.add_argument("--minutes", type=float, default=8)
    ap.add_argument("--shots", default="build/safari")
    ap.add_argument("--tag", default="safari")
    ap.add_argument("--soak", type=float, default=0, help="seconds to keep measuring after the world is ready")
    a = ap.parse_args()
    os.makedirs(a.shots, exist_ok=True)
    driver = webdriver.Safari()
    driver.set_window_size(1440, 900)
    driver.set_script_timeout(30)
    print("SAFARI", driver.capabilities.get("browserVersion"), driver.capabilities.get("platformName"), flush=True)
    driver.get(a.url)
    end = time.time() + a.minutes * 60
    n, last_stage, next_shot = 0, None, time.time() + 20
    try:
        while time.time() < end:
            time.sleep(4)
            try:
                raw = driver.execute_script(PROBE_JS)
            except Exception as exc:
                print("PROBE error:", type(exc).__name__, str(exc)[:300], flush=True)
                continue
            info = json.loads(raw)
            brain = info.get("brain") or info.get("host") or {}
            stage = (info.get("host") or {}).get("stage"), brain.get("javaStage"), brain.get("boot")
            if n == 0 or stage != last_stage:
                print("PROBE", json.dumps(info)[:4000], flush=True)
                last_stage = stage
            else:
                print("PROBE t={} stage={} java={} host-java={} frame={} heapMB={} errors={}".format(info.get("t"), stage[0], stage[1],
                      (info.get("host") or {}).get("javaStage"), info.get("frame"), brain.get("heapMB"), len(brain.get("errors") or [])), flush=True)
            if time.time() >= next_shot:
                shot(driver, "{}-{:02d}".format(a.tag, n), a.shots)
                next_shot = time.time() + 45
            n += 1
            host = info.get("host") or {}
            if "world-level-and-player-ready" in (brain.get("javaStage"), host.get("javaStage")) or host.get("stage") == "failed":
                break
        if a.soak > 0 and (driver.execute_script(PROBE_JS) or "").find('"failed"') < 0:
            # frames per second in 5 s windows while the player stands in the new world
            shot(driver, a.tag + "-world", a.shots)
            t_end = time.time() + a.soak
            samples = []
            prev = json.loads(driver.execute_script(PROBE_JS))
            prev_t = time.time()
            while time.time() < t_end:
                time.sleep(5)
                cur = json.loads(driver.execute_script(PROBE_JS))
                now = time.time()
                fps = (cur.get("frame", 0) - prev.get("frame", 0)) / max(0.001, now - prev_t)
                samples.append(fps)
                g = cur.get("gl2") or {}
                print("SOAK {:5.1f}s fps={:.1f} gpuMs={} intervalMs={} draws={} programErrors={} perFrame={}".format(
                    a.soak - (t_end - now), fps, g.get("gpuAvg"), g.get("intervalAvg"), g.get("draws"), g.get("programErrors"),
                    json.dumps(g.get("perFrame"))), flush=True)
                prev, prev_t = cur, now
            if samples:
                print("SOAK complete: {} samples, mean {:.1f} fps".format(len(samples), sum(samples) / len(samples)), flush=True)
            info = json.loads(driver.execute_script(PROBE_JS))
            print("GL2WARN", json.dumps(((info.get("brain") or {}).get("gl2warn")) or info.get("gl2warn"))[:12000], flush=True)
        shot(driver, a.tag + "-final", a.shots)
        print("PROBE final", json.dumps(driver.execute_script(PROBE_JS)) if True else "", flush=True)
    finally:
        driver.quit()

if __name__ == "__main__":
    main()

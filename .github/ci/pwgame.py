"""Plays the game in Playwright's WebKit with the engine's own memory log on. pwgame.py URL SECONDS LABEL"""
import json, os, re, subprocess, sys, time
from playwright.sync_api import sync_playwright
url, seconds, label = sys.argv[1], float(sys.argv[2]), sys.argv[3]
sys.path.insert(0, "scripts")
PROBE = re.search(r'PROBE_JS = r"""(.*?)"""', open("scripts/safari_probe.py").read(), re.S)[1]
def pss():
    best = 0, ""
    for pid in filter(str.isdigit, os.listdir("/proc")):
        try:
            cmd = open("/proc/%s/cmdline" % pid).read()
            if "WebProcess" not in cmd: continue
            roll = open("/proc/%s/smaps_rollup" % pid).read()
            best = max(best, (int(re.search(r"^Pss_Anon:\s*(\d+)", roll, re.M)[1]) // 1024, pid))
        except (OSError, TypeError): pass
    return best
with sync_playwright() as p:
    b = p.webkit.launch(env={**os.environ, "JSC_logGC": "1", "GIGACAGE_ENABLED": os.environ.get("GIGACAGE_ENABLED", "yes")})
    page = b.new_page(viewport={"width": 414, "height": 720}, device_scale_factor=2, has_touch=True, user_agent="Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1")
    page.add_init_script("try { sessionStorage.setItem('mw_play_pass', String(Date.now())); } catch (e) {}")
    page.on("crash", lambda: print("PW CRASH", flush=True))
    page.goto(url); t0, last = time.time(), ""
    print("PW browser", b.version, page.evaluate("String(!!(window.WebAssembly && WebAssembly.JSTag)) + ' webgl2 ' + !!document.createElement('canvas').getContext('webgl2')"), flush=True)
    while time.time() - t0 < seconds:
        time.sleep(4)
        try:
            d = json.loads(page.evaluate("() => {" + PROBE + "}")); brain, host = d.get("brain") or {}, d.get("host") or {}
            s = "{} | {} | frame {} heap {} | {}".format(host.get("javaStage") or host.get("stage"), str(brain.get("boot"))[:100], d.get("frame"), brain.get("heapMB"), re.sub(r"\s+", " ", str(host.get("text")))[-80:])
            errors = (brain.get("errors") or []) + (host.get("errors") or [])
        except Exception as e: s, errors = "probe failed " + str(e)[:100], []
        mb, pid = pss()
        print("PWMEM {} {:4.0f} s: {} MB (pid {}) | {}".format(label, time.time() - t0, mb, pid, s), flush=True)
        if errors and errors[-1] != last: last = errors[-1]; print("PWERR", last[:300], flush=True)
    page.screenshot(path="build/pw-%s.png" % label); b.close()

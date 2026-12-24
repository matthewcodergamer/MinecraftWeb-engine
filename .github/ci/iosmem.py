"""Opens a page in Safari on the booted simulator and prints the memory of its processes and the page's own state."""
import json, os, re, subprocess, sys, time, urllib.parse

udid, url, seconds, label = sys.argv[1], sys.argv[2], float(sys.argv[3]), sys.argv[4]
LOG = "build/ios/server.log"
EVERY = 10 if os.path.exists("build/ocr") else 30
LOW = float(sys.argv[5]) if len(sys.argv) > 5 else 0  # from this second on, Safari is told every 20 s that memory is low

def sh(c, t=45):
    try:
        return subprocess.run(c, shell=True, capture_output=True, text=True, timeout=t).stdout
    except subprocess.TimeoutExpired:
        return ""

sh("xcrun simctl terminate %s com.apple.mobilesafari" % udid)
time.sleep(3)
skip = len(open(LOG, errors="replace").read())
before = set(re.findall(r"^\s*(\d+)", sh("ps -axo pid,command | grep 'WebKit.*WebContent' | grep -v grep"), re.M))
sh("xcrun simctl openurl %s '%s'" % (udid, url))
start = time.time()
peak, shots, seen, gone = {}, 0, {}, []
told_errors = []

def state():
    text = open(LOG, errors="replace").read()[skip:]
    found = re.findall(r"/__probe\?d=(\S+)", text)
    if not found:
        return "no state yet", len(re.findall(r'"GET /game.html', text))
    d = json.loads(urllib.parse.unquote(found[-1]))
    host, brain = d.get("host") or {}, d.get("brain") or {}
    if "failed" in (host.get("stage"), brain.get("stage"), host.get("javaStage"), brain.get("javaStage")) and not told_errors:
        told_errors.append(1)
        for tag, one in (("host", host), ("brain", brain)):
            print("FAILED {} {}: stage {} {} | {}".format(label, tag, one.get("stage"), one.get("javaStage"), re.sub(r"\s+", " ", str(one.get("text")))[:400]))
            for line in one.get("errors") or []:
                print("FAILED {} {}   {}".format(label, tag, re.sub(r"\s+", " ", line)[:500]))
        print("FAILED {} gl2 {} {} gpu {}".format(label, json.dumps(d.get("gl2"))[:500], json.dumps(d.get("gl2warn"))[:1500], json.dumps(brain.get("gpu"))), flush=True)
    return "{} | {} | {} | frame {} heap {} | {}".format(d.get("t"), host.get("javaStage") or d.get("stage"), re.sub(r"net\.minecraft\.client\.gui\.screens\.", "", str(brain.get("boot"))[:110]),
        (d.get("gl2") or {}).get("frame"), brain.get("heapMB"), re.sub(r"\s+", " ", str(host.get("text") or d.get("text") or ""))[-90:]), len(re.findall(r'"GET /(?:game|only).html', text))

def number(text):
    m = re.search(r"([\d.]+)\s*([KMG]?)B?", text)
    return float(m[1]) * {"": 1 / 1048576, "K": 1 / 1024, "M": 1, "G": 1024}[m[2]] if m else 0

last_detail, told = 0, 0
while time.time() - start < seconds:
    if LOW and time.time() - start > max(LOW, told + 20):
        told = time.time() - start
        sh('xcrun simctl spawn %s notifyutil -p org.WebKit.lowMemory' % udid)
        print('LOWMEM {} {:.0f} s: told Safari that memory is low'.format(label, told))
        time.sleep(4)
    procs = re.findall(r"^\s*(\d+)\s+(.*)$", sh("ps -axo pid,command | grep 'com.apple.WebKit' | grep -v grep"), re.M)
    row, now = [], time.time() - start
    alive = set()
    for pid, command in procs:
        kind = "page" if "WebContent" in command else "gpu" if ".GPU" in command else None
        if not kind or pid in before and kind == "page":
            continue
        alive.add(pid)
        out = sh("footprint -p %s 2>/dev/null" % pid)
        m = re.search(r"phys_footprint:\s*(.*)", out) or re.search(r"Footprint:\s*([\d.]+ [KMG]?B)", out)
        p = re.search(r"phys_footprint_peak:\s*(.*)", out)
        mb, top = number(m[1]) if m else 0, number(p[1]) if p else 0
        key = kind + " " + pid
        seen[pid] = key
        peak[key] = max(peak.get(key, 0), mb, top)
        if mb > 60 or kind == "gpu":
            row.append("{} {:.0f} (peak {:.0f})".format(key, mb, peak[key]))
        if kind == "page" and mb > last_detail + 250:
            last_detail = mb
            print("MEMDETAIL {} at {:.0f} s, {:.0f} MB:".format(label, now, mb))
            for line in [l for l in out.splitlines() if re.search(r"\d+ [KMG]?B", l)][:16]:
                print("MEMDETAIL    ", re.sub(r"\s+", " ", line)[:120])
    for pid in [p for p in seen if p not in alive and procs]:
        gone.append(seen.pop(pid))
        print("MEM {} {:.0f} s: PROCESS GONE {}".format(label, now, gone[-1]))
    s, loads = state()
    print("MEM {} {:5.0f} s: {} | page loads {} | {}".format(label, now, ", ".join(row) or "-", loads, s), flush=True)
    if int(now / EVERY) > shots:
        shots = int(now / EVERY)
        png = "build/ios/%s-%02d.png" % (label, shots)
        sh("xcrun simctl io %s screenshot %s" % (udid, png))
        if os.path.exists("build/ocr"):
            print("SCREEN {} {:.0f} s: {}".format(label, now, sh("build/ocr " + png).strip()[:400]), flush=True)
    time.sleep(2.5)
pages = {k: v for k, v in peak.items() if k.startswith("page")}
print("MEMPEAK {}: page {:.0f} MB, gpu {:.0f} MB, processes gone {}".format(label, max(pages.values(), default=0), max((v for k, v in peak.items() if k.startswith("gpu")), default=0), gone))

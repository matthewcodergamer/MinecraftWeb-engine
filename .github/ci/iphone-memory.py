"""Opens a page in Safari on the booted simulator and prints the memory of its processes and the page's own state."""
import ctypes, json, os, re, struct, subprocess, sys, time, urllib.parse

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
sh("xcrun simctl terminate %s com.apple.mobilesafari; true" % udid)
before = set(re.findall(r"^\s*(\d+)", sh("ps -axo pid,command | grep 'WebKit.*WebContent' | grep -v grep"), re.M))
sh("xcrun simctl launch %s com.apple.mobilesafari" % udid)
time.sleep(4)
sh("xcrun simctl openurl %s '%s'" % (udid, url))
start = time.time()
peak, shots, seen, gone = {}, 0, {}, []
told_errors = []
REMOTE = url.startswith("https://")

LIBPROC = ctypes.CDLL("/usr/lib/libproc.dylib") if sys.platform == "darwin" else None

def memory(pid):
    """Memory now and at most, in MB, as iOS counts it (rusage_info_v4). The footprint tool shows the same but can take a minute."""
    data = ctypes.create_string_buffer(512)
    if LIBPROC and LIBPROC.proc_pid_rusage(int(pid), 4, data) == 0:
        values = struct.unpack_from("<29Q", data.raw, 16)
        return values[7] / 1048576, values[28] / 1048576
    return 0, 0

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

told, ready = 0, 0
# A slow machine gets up to five more minutes until the game is up, or there is nothing to measure.
while time.time() - start < seconds or not ready and time.time() - start < seconds + 300 and not told_errors:
    if LOW and time.time() - start > max(LOW, told + 20):
        told = time.time() - start
        sh('xcrun simctl spawn %s notifyutil -p org.WebKit.lowMemory' % udid)
        print('LOWMEM {} {:.0f} s: told Safari that memory is low'.format(label, told))
        time.sleep(4)
    procs = re.findall(r"^\s*(\d+)\s+(.*)$", sh("ps -axo pid,command | grep 'com.apple.WebKit' | grep -v grep"), re.M)
    row, now = [], time.time() - start
    alive = set()
    for pid, command in procs:
        kind = "page" if "WebContent" in command else "gpu" if ".GPU" in command else "net" if ".Networking" in command else None
        if not kind or pid in before and kind == "page":
            continue
        alive.add(pid)
        mb, top = memory(pid)
        key = kind + " " + pid
        seen[pid] = key
        peak[key] = max(peak.get(key, 0), mb, top)
        if mb > 60 or kind in ("gpu", "net"):
            row.append("{} {:.0f} (peak {:.0f})".format(key, mb, peak[key]))
    for pid in [p for p in seen if p not in alive and procs]:
        gone.append(seen.pop(pid))
        print("MEM {} {:.0f} s: PROCESS GONE {}".format(label, now, gone[-1]))
    s, loads = state()
    print("MEM {} {:5.0f} s: {} | page loads {} | {}".format(label, now, ", ".join(row) or "-", loads, s), flush=True)
    ready = ready or (now if "screen=TitleScreen" in s or "world-level-and-player-ready" in s else 0)
    if int(now / EVERY) > shots:
        shots = int(now / EVERY)
        png = "build/ios/%s-%02d.png" % (label, shots)
        sh("xcrun simctl io %s screenshot %s" % (udid, png))
        if os.path.exists("build/ocr"):
            text = sh("build/ocr " + png).strip()
            print("SCREEN {} {:.0f} s: {}".format(label, now, text[:400]), flush=True)
            # A page of another site reports nothing: its state is what the screen says.
            if REMOTE and not ready and re.search(r"Singleplayer|Loading terrain|Generating", text):
                ready = now
    time.sleep(2.5)
for pid, key in list(seen.items()):
    if key.startswith("page") and memory(pid)[0] > 200:
        print("\n".join("MEMDETAIL " + re.sub(r"\s+", " ", l)[:120] for l in sh("footprint -p %s 2>/dev/null" % pid, 90).splitlines() if re.search(r"\d+ [KMG]?B", l))[:2500])
def who(pid, more, least):
    """The call tree of malloc_history, only its branches of at least so many MB; the number in front is the depth."""
    out, lines = sh("malloc_history %s -callTree %s 2>&1" % (pid, more), 400), 0
    print("WHO", more, "|", len(out), "characters |", re.sub(r"\s+", " ", out[:300]))
    for l in out.splitlines():
        m = re.search(r"\(([\d.]+)([KMG])\)", l)
        if m and float(m[1]) * {"K": 1 / 1024, "M": 1, "G": 1024}[m[2]] >= least and lines < 900:
            lines += 1
            depth = len(re.match(r"[\s+!:|]*", l)[0]) // 2
            print("WHO %3d %s" % (depth, re.sub(r"\s+", " ", re.sub(r" \+ [\d,]+ +\[0x.*", "", l.strip(" +!:|")))[:230]))
if os.environ.get("MODE") in ("heap", "stacks"):
    for pid, key in list(seen.items()):
        if key.startswith("page") and memory(pid)[0] > 200:
            print("HEAP environment:", re.findall(r"Malloc\w*=\S+", sh("ps eww -p %s" % pid)))
            # Every size of block, how many there are, and the class where the tool knows one.
            out = sh("heap -s -H %s 2>&1" % pid, 400)
            sizes = [(int(n) * (1024 if k else 1), int(c)) for n, k, c in re.findall(r"(\d+)(KB|)\[(\d+)\]", (re.findall(r"All zones:.*Sizes: (.*)", out) or [""])[0])]
            print("HEAP sizes: {:.0f} MB in all".format(sum(n * c for n, c in sizes) / 1048576))
            for n, c in sorted(sizes, key=lambda x: -x[0] * x[1])[:60]:
                print("HEAP size {:9d} x {:7d} = {:6.1f} MB".format(n, c, n * c / 1048576))
            for l in out.splitlines()[:400]:
                m = re.match(r"\s*(\d+)\s+(\d+)\s", l)
                if not m or int(m[2]) > 1500000:
                    print("HEAP", l.rstrip()[:170])
            if os.environ["MODE"] == "stacks":
                who(pid, "-collapseRecursion", 6)
                who(pid, "-invert -collapseRecursion", 12)
pages = {k: v for k, v in peak.items() if k.startswith("page")}
print("MEMPEAK {}: page {:.0f} MB, gpu {:.0f} MB, title or world after {:.0f} s, processes gone {}".format(label, max(pages.values(), default=0), max((v for k, v in peak.items() if k.startswith("gpu")), default=0), ready, gone))
if not ready or max(pages.values(), default=0) < 200:
    sys.exit("The game did not come up, or its memory could not be read.")

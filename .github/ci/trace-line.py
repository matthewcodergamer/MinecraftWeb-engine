"""The order of events inside some typical long gaps between two frames: main thread, compositor, viz, GPU, marks."""
import bisect, collections, gzip, json, sys

events = json.load(gzip.open(sys.argv[1]) if sys.argv[1].endswith("gz") else open(sys.argv[1]))
low, high, count = float(sys.argv[2]), float(sys.argv[3]), int(sys.argv[4])
names, procs = {}, {}
for e in events:
    if e.get("ph") == "M" and e["name"] in ("thread_name", "process_name"):
        (names if e["name"] == "thread_name" else procs)[(e["pid"], e["tid"]) if e["name"] == "thread_name" else e["pid"]] = e["args"]["name"]
timed = sorted((e for e in events if "ts" in e and e.get("ph") != "M"), key=lambda e: e["ts"])
stamps = [e["ts"] for e in timed]
marks = [e["ts"] for e in timed if str(e.get("name")).startswith("mwp")]
marks = [m for m in marks if m > marks[-1] - 24e6]  # the last 24 s: in the world
presents = collections.Counter(e["name"] for e in timed if str(e.get("name")).startswith("mw"))
print("LINE marks", dict(presents))
gaps = [(a, b) for a, b in zip(marks, marks[1:]) if low * 1000 <= b - a <= high * 1000]
print("LINE {} gaps of {:.0f}-{:.0f} ms".format(len(gaps), low, high))
page = next((e["pid"], e["tid"]) for e in timed if str(e.get("name")).startswith("mwp")) if marks else None
wanted = ("CrRendererMain", "Compositor", "VizCompositorThread", "CrGpuMain", "CrBrowserMain")
def show(a, b):
    print("LINE ---- {:.1f} ms at {:.2f} s".format((b - a) / 1000, (a - marks[0]) / 1e6))
    depth_end, out = collections.defaultdict(list), []
    for e in timed[bisect.bisect_left(stamps, a - 3000):bisect.bisect_right(stamps, b + 1000)]:
        key = e["pid"], e["tid"]
        who = names.get(key, "")
        if who not in wanted or who == "CrRendererMain" and key != page:
            continue
        at, dur = e["ts"], e.get("dur", 0)
        name = str(e["name"])
        interesting = name.startswith(("mw", "FireAnimationFrame", "TimerFire", "TimerInstall", "RequestAnimationFrame", "FunctionCall",
            "BeginFrame", "NeedsBeginFrameChanged", "ActivateLayerTree", "DrawFrame", "DroppedFrame", "Scheduler::BeginFrame", "Scheduler::On",
            "ExternalBeginFrameSource", "DisplayScheduler", "SwapBuffers", "SetNeedsBeginFrame", "V8.GC", "MajorGC", "Commit", "BeginMainThreadFrame", "ProxyMain::BeginMainFrame",
            "ProxyImpl", "VSync", "DisplayLink", "CVDisplayLink", "ImageTransportSurface"))
        if not interesting and dur < 4000:
            continue
        while depth_end[key] and depth_end[key][-1] <= at:
            depth_end[key].pop()
        if e.get("ph") == "X":
            depth_end[key].append(at + dur)
        if len(depth_end[key]) > 9:
            continue
        data = (e.get("args") or {}).get("data") or e.get("args") or {}
        extra = ",".join("{}={}".format(k, str(data[k])[:40]) for k in ("timerId", "timeout", "src_func", "functionName", "id") if isinstance(data, dict) and k in data)
        out.append("LINE {:8.2f} {:7.2f} {:<12} {} {}".format((at - a) / 1000, dur / 1000, who.replace("CrRenderer", "Page").replace("Thread", "")[:12], name[:60], extra))
    last, n = None, 0
    for line in out[:90]:
        print(line)
middle = gaps[len(gaps) // 6:: max(1, len(gaps) // count)][:count]
for a, b in middle:
    show(a, b)

"""What every thread of the browser did during the longest gaps between two presented frames."""
import bisect, collections, gzip, json, sys

events = json.load(gzip.open(sys.argv[1]) if sys.argv[1].endswith("gz") else open(sys.argv[1]))
limit = float(sys.argv[2]) if len(sys.argv) > 2 else 60
names, procs = {}, {}
for e in events:
    if e.get("ph") == "M":
        if e["name"] == "thread_name":
            names[e["pid"], e["tid"]] = e["args"]["name"]
        elif e["name"] == "process_name":
            procs[e["pid"]] = e["args"]["name"]
marks = sorted(e["ts"] for e in events if str(e.get("name")).startswith("mwp"))
marks = [m for m in marks if m > marks[-1] - 24e6]  # the last 24 s: in the world
fences = sorted(e["ts"] for e in events if e.get("name") == "mwf")
print("TRACE marks", collections.Counter(e["name"] for e in events if str(e.get("name")).startswith("mw")))
print("TRACE presents in the world:", len(marks), "span", (marks[-1] - marks[0]) / 1e6 if marks else 0, "s")
if not marks:
    sys.exit()
# complete slices per thread, B/E pairs joined
slices, open_ = collections.defaultdict(list), collections.defaultdict(list)
for e in sorted((e for e in events if e.get("ph") in "XBE" and "ts" in e), key=lambda e: e["ts"]):
    key = e["pid"], e["tid"]
    if e["ph"] == "X":
        slices[key].append((e["ts"], e.get("dur", 0), e.get("tdur"), e["name"], e.get("args") or {}))
    elif e["ph"] == "B":
        open_[key].append(e)
    elif open_[key]:
        b = open_[key].pop()
        cpu = e["tts"] - b["tts"] if "tts" in e and "tts" in b else None
        slices[key].append((b["ts"], e["ts"] - b["ts"], cpu, b["name"], b.get("args") or {}))
def label(key):
    return "{}/{}".format(procs.get(key[0], key[0]), names.get(key, key[1]))
outer, starts, slow_ones = {}, {}, {}
for key, found in slices.items():
    found.sort(key=lambda s: (s[0], -s[1]))
    top, end = [], -1
    for s in found:
        if s[0] >= end:
            top.append(s)
            end = s[0] + s[1]
    outer[key] = top
    starts[key] = [s[0] for s in top]
    slow_ones[key] = [s for s in found if s[1] > 3000]
def what(s):
    args = s[4].get("task") or s[4].get("args") or s[4]
    src = ""
    if isinstance(args, dict):
        src = args.get("posted_from") or args.get("src_func") or args.get("src") or ""
        if isinstance(src, dict):
            src = (src.get("function_name") or "") + "@" + str(src.get("file_name") or "").split("/")[-1]
    return s[3] + (":" + str(src) if src else "")
def busy(key, a, b):
    total = cpu = 0.0
    known = True
    first = max(0, bisect.bisect_left(starts[key], a) - 1)
    for ts, dur, tdur, *_ in outer[key][first:bisect.bisect_left(starts[key], b)]:
        d = min(b, ts + dur) - max(a, ts)
        if d <= 0:
            continue
        total += d
        if tdur is None:
            known = False
        elif dur:
            cpu += tdur * d / dur
    return total / 1000, cpu / 1000 if known else None
gaps = sorted(((b - a, a, b) for a, b in zip(marks, marks[1:])), reverse=True)
slow = [g for g in gaps if g[0] > limit * 1000]
print("TRACE gaps over {} ms: {} of {}, over 100: {}".format(limit, len(slow), len(gaps), sum(g[0] > 1e5 for g in gaps)))
every = collections.Counter()
span = marks[-1] - marks[0]
for i, (length, a, b) in enumerate(slow):
    rows = []
    for key in outer:
        t, c = busy(key, a, b)
        if t > 3:
            rows.append((t, c, key))
            every[label(key)] += t
    if i >= 26:
        continue
    rows.sort(key=lambda r: -r[0])
    print("TGAP {:.0f} ms at {:.1f}s fencePolls={}: {}".format(length / 1000, (a - marks[0]) / 1e6, sum(a <= f <= b for f in fences),
        "; ".join("{} {:.0f}{}".format(label(k), t, "" if c is None else "(cpu {:.0f})".format(c)) for t, c, k in rows[:8])))
    for t, c, key in rows[:5]:
        if not any(n in label(key) for n in ("Main", "Compositor", "Worker", "Gpu", "GPU")):
            continue
        inside = collections.Counter()
        for s in slow_ones[key]:
            if s[0] >= b:
                break
            d = min(b, s[0] + s[1]) - max(a, s[0])
            if d > 4000:
                inside[what(s)] += d
        print("TGAP      {}: {}".format(label(key), "; ".join("{} {:.0f}".format(n, d / 1000) for n, d in inside.most_common(9))))
print("TSUM busy ms per thread, slow frames ({:.0f} ms) | whole time ({:.0f} ms)".format(sum(g[0] for g in slow) / 1000, span / 1000))
for key in sorted(outer, key=lambda k: -busy(k, marks[0], marks[-1])[0])[:26]:
    t, c = busy(key, marks[0], marks[-1])
    print("TSUM {:7.0f} | {:7.0f} cpu {}  {}".format(every[label(key)], t, "?" if c is None else round(c), label(key)))
for name in ("CrGpuMain", "VizCompositorThread", "CrRendererMain"):
    inside = collections.Counter()
    for key in slices:
        if names.get(key) == name:
            for s in slices[key]:
                if marks[0] <= s[0] <= marks[-1]:
                    inside[what(s)] += s[1]
    print("TNAME {}: {}".format(name, "; ".join("{} {:.0f}".format(n, d / 1000) for n, d in inside.most_common(24))))
gc = collections.Counter(); most = {}
for key in slices:
    for s in slices[key]:
        if s[3].startswith(("V8.GC", "MajorGC", "MinorGC", "BlinkGC")) and marks[0] <= s[0] <= marks[-1]:
            n = names.get(key, "?") + " " + s[3]
            gc[n] += s[1]; most[n] = max(most.get(n, 0), s[1])
print("TGC " + "; ".join("{} {:.0f} (longest {:.0f})".format(n, d / 1000, most[n] / 1000) for n, d in gc.most_common(24)))

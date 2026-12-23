"""Sorts the gaps between two frames by cause: the game's own processor time, a wait for the GPU, or a machine that did not run us."""
import bisect, collections, gzip, json, sys

events = json.load(gzip.open(sys.argv[1]))
timed = sorted((e for e in events if "ts" in e and e.get("ph") != "M"), key=lambda e: e["ts"])
marks = [e for e in timed if str(e.get("name")).startswith("mwp")]
page = marks[0]["pid"], marks[0]["tid"]
marks = [e["ts"] for e in marks if e["ts"] > marks[-1]["ts"] - 24e6]
fences = [e["ts"] for e in timed if e.get("name") == "mwf"]
main = [e for e in timed if (e["pid"], e["tid"]) == page]
# thread clock samples of the page thread: (wall, cpu)
clock = sorted({(e["ts"], e["tts"]) for e in main if "tts" in e} | {(e["ts"] + e["dur"], e["tts"] + e["tdur"]) for e in main if e.get("ph") == "X" and "tts" in e and "tdur" in e})
walls = [c[0] for c in clock]
print("CAUSE clock samples", len(clock))
def cpu(at):
    i = bisect.bisect_left(walls, at)
    if i == 0 or i == len(clock):
        return clock[min(i, len(clock) - 1)][1]
    (w0, c0), (w1, c1) = clock[i - 1], clock[i]
    return c0 + (c1 - c0) * (at - w0) / max(1, w1 - w0)
tasks, end = [], -1
for e in main:
    if e.get("ph") == "X" and e["ts"] >= end and e.get("dur", 0) > 0:
        tasks.append((e["ts"], e["ts"] + e["dur"])); end = e["ts"] + e["dur"]
starts = [t[0] for t in tasks]
installs, late = {}, []
for e in main:
    data = (e.get("args") or {}).get("data") or {}
    if e["name"] == "TimerInstall":
        installs[data.get("timerId")] = e["ts"] + 1000 * data.get("timeout", 0)
    elif e["name"] == "TimerFire" and data.get("timerId") in installs:
        late.append((installs.pop(data["timerId"]), e["ts"]))
late.sort()
rows = []
for a, b in zip(marks, marks[1:]):
    wall = 0
    inside = tasks[max(0, bisect.bisect_left(starts, a) - 1):bisect.bisect_left(starts, b)]
    idle, at = [], a
    for s, e in inside:
        s, e = max(s, a), min(e, b)
        if e > s:
            wall += e - s
            if s > at: idle.append((at, s))
            at = e
    if b > at: idle.append((at, b))
    stalled = 0  # idle although a timer was due
    for s, e in idle:
        due = [d for d, f in late if d < e and f > s and f >= e - 1500]
        if due: stalled += max(0, e - max(s, min(due) + 1500))
    rows.append(((b - a) / 1000, wall / 1000, (cpu(b) - cpu(a)) / 1000, stalled / 1000, sum(a < f <= b for f in fences), (a - marks[0]) / 1e6))
for limit in (34, 50, 100):
    slow = [r for r in rows if r[0] > limit]
    kinds = collections.Counter()
    for gap, wall, used, stalled, polls, _ in slow:
        lost = max(0, wall - used) + stalled
        kinds["game work" if used > gap * 0.6 else "machine did not run us" if lost > gap * 0.4 else "GPU wait" if polls > 9 else "waiting for the display"] += 1
    print("CAUSE over {} ms: {} of {}: {}".format(limit, len(slow), len(rows), dict(kinds)))
total = sum(r[0] for r in rows)
print("CAUSE per frame: gap {:.1f} ms, page busy {:.1f}, of that processor time {:.1f}; processor time over 33 ms in {} frames, over 50 in {}, over 100 in {}, longest {:.0f}".format(
    total / len(rows), sum(r[1] for r in rows) / len(rows), sum(r[2] for r in rows) / len(rows), sum(r[2] > 33 for r in rows), sum(r[2] > 50 for r in rows), sum(r[2] > 100 for r in rows), max(r[2] for r in rows)))
for r in sorted(rows, reverse=True)[:16]:
    print("CAUSE {:5.0f} ms at {:5.1f} s: page busy {:4.0f}, processor time {:4.0f}, idle past a due timer {:4.0f}, fence polls {}".format(r[0], r[5], r[1], r[2], r[3], r[4]))

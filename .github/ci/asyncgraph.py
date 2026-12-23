#!/usr/bin/env python3
"""Temporary: what makes methods pausable? Reads the graph AsyncMethodFinder.dumpGraph wrote.

Line: id, flags (A pausing native, M has a monitor, V overridable), size, method, overridden ids, caller ids."""
import collections, gzip, re, sys

names, flags, size, over, callers = [], [], [], [], []
with gzip.open(sys.argv[1], "rt", encoding="utf-8") as f:
    for line in f:
        p = line.rstrip("\n").split("\t")
        flags.append(p[1]); size.append(int(p[2])); names.append(p[3])
        over.append([int(x) for x in p[4].split() if x[0] != "?"] if len(p) > 4 else [])
        callers.append([int(x) for x in p[5].split()] if len(p) > 5 else [])
n = len(names)
callees = [[] for _ in range(n)]
for i in range(n):
    for c in callers[i]:
        callees[c].append(i)
children = [[] for _ in range(n)]
for i in range(n):
    for o in over[i]:
        children[o].append(i)
short = lambda i: re.sub(r"\(.*", "", names[i])


# The compiler stops at the lock instruction itself: a method with a lock is not pausable for that.
stop = {i for i in range(n) if re.match(r"java\.lang\.Object\.monitor(Enter|Exit)\(Ljava/lang/Object;\)", names[i])}


def closure(seeds, without=()):
    seen = {s for s in seeds if s not in without}
    todo = list(seen)
    while todo:
        i = todo.pop()
        if i in stop:
            continue
        for c in callers[i]:
            if c not in seen and c not in without and "org.teavm.runtime.Fiber." not in names[c]:
                seen.add(c); todo.append(c)
    return seen


def family(asy):
    up = set(asy); todo = list(asy)
    while todo:
        for o in over[todo.pop()]:
            if o not in up:
                up.add(o); todo.append(o)
    fam = set(up); todo = list(up)
    while todo:
        for c in children[todo.pop()]:
            if c not in fam:
                fam.add(c); todo.append(c)
    return fam


def total(s):
    return f"{len(s)} methods, {sum(size[i] for i in s)} instructions"


A = [i for i in range(n) if "A" in flags[i]]
print(f"methods {n}, instructions {sum(size)}; natives that pause: {len(A)}")
now = closure(A)
nowf = family(now)
for i in A:
    print("  A", short(i), "callers", len(callers[i]), "| alone:", total(closure([i])))
print("pausable:", total(now), "| with overrides:", total(nowf))

pattern = re.compile(sys.argv[2])
groups = collections.defaultdict(list)
for i in range(n):
    cls = short(i).rsplit(".", 1)[0]
    if pattern.search(cls):
        groups[cls].append(i)
rows = []
for cls, ids in groups.items():
    s = sum(size[i] for i in ids) or 1
    rows.append((s, cls, sum(size[i] for i in ids if i in nowf) / s))


def path(start, inside, goal):
    """Shortest way down from a method to one that pauses by itself."""
    prev = {start: None}; todo = collections.deque([start])
    while todo:
        i = todo.popleft()
        if i in goal:
            out = []
            while i is not None:
                out.append(short(i)); i = prev[i]
            return " <- ".join(out)
        for c in callees[i]:
            if c in inside and c not in prev and i not in stop:
                prev[c] = i; todo.append(c)
    return "only an override of it pauses: " + ", ".join(short(c) for c in children[start] if c in inside)[:300]


want = re.compile(sys.argv[3])
def roots(gone, inside, top=45):
    """Shortest ways to a pause, as a tree: how much code hangs below each call."""
    towards = {}; order = []; todo = collections.deque(i for i in A if i not in gone)
    for i in todo: towards[i] = None
    while todo:
        i = todo.popleft(); order.append(i)
        if i in stop: continue
        for c in callers[i]:
            if c in inside and c not in towards and c not in gone and "org.teavm.runtime.Fiber." not in names[c]:
                towards[c] = i; todo.append(c)
    w = {i: size[i] for i in order}
    for i in reversed(order):
        if towards[i] is not None: w[towards[i]] += w[i]
    for i in sorted(order, key=lambda i: -w[i])[:top]:
        way, k = [], i
        while k is not None and len(way) < 7:
            way.append(short(k).split("net.minecraft.")[-1]); k = towards[k]
        print(f"   {w[i]:8d} {' > '.join(way)}")


# What if these did not pause? One question per line, methods by pattern; each on top of the ones before.
gone = set()
for line in sys.argv[4:]:
    add = {i for i in now if re.search(line, names[i])}
    gone |= add
    left = closure(A, gone)
    print(f"\n=== without {line} ({len(add)} methods): {total(left)}; with overrides {total(family(left))}")
    print("    they themselves call " + ", ".join(sorted({short(c) for i in add for c in callees[i] if c in left})[:12])[:600])
    roots(gone, left, 14)
left = closure(A, gone)
print("\n=== what still pauses, by the way to the pause")
roots(gone, left, 90)
leftf = family(left)
print("\nwhy some methods still pause")
for i in range(n):
    if want.search(short(i)) and i in left: print(f"* {short(i)}: {path(i, left, set(A) - gone)[:420]}")
print("\nclass: instructions, share pausable now and after")
for s, cls, a in sorted(rows, reverse=True)[:330]:
    b = sum(size[i] for i in groups[cls] if i in leftf) / s
    if a > .5: print(f"{s:7d} {a:5.0%} {b:5.0%} {cls}")

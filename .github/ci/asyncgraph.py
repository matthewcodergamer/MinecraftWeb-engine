#!/usr/bin/env python3
"""Temporary: what makes methods pausable? Reads the graph AsyncMethodFinder.dumpGraph wrote.

Line: id, flags (A pausing native, M has a monitor, V overridable), size, method, overridden ids, caller ids."""
import collections, gzip, re, sys

names, flags, size, over, callers = [], [], [], [], []
with gzip.open(sys.argv[1], "rt", encoding="utf-8") as f:
    for line in f:
        p = line.rstrip("\n").split("\t")
        flags.append(p[1]); size.append(int(p[2])); names.append(p[3])
        over.append([int(x) for x in p[4].split(",") if x] if len(p) > 4 else [])
        callers.append([int(x) for x in p[5].split(",") if x] if len(p) > 5 else [])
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


def closure(seeds):
    seen = set(seeds)
    todo = list(seeds)
    while todo:
        for c in callers[todo.pop()]:
            if c not in seen and "org.teavm.runtime.Fiber." not in names[c]:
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
M = [i for i in range(n) if "M" in flags[i]]
isenter = lambda i: re.search(r"java\.lang\.Object\.(monitorEnter|monitorEnterWait|waitForOtherThreads)", names[i])
print(f"methods {n}, instructions {sum(size)}; natives that pause: {len(A)}; methods with a monitor: {len(M)}")
for i in A:
    print("  A", short(i), "callers", len(callers[i]))
now = closure(A + M)
nowf = family(now)
A2 = [i for i in A if not isenter(i)]
late = closure(A2)
latef = family(late)
print("pausable now:", total(now), "| with families:", total(nowf))
print("without locks:", total(late), "| with families:", total(latef))

pattern = re.compile(sys.argv[2]) if len(sys.argv) > 2 else None
groups = collections.defaultdict(list)
for i in range(n):
    cls = short(i).rsplit(".", 1)[0]
    if pattern and pattern.search(cls):
        groups[cls].append(i)
print("\nclass: instructions, share pausable now, share without locks")
rows = []
for cls, ids in groups.items():
    s = sum(size[i] for i in ids) or 1
    rows.append((s, cls, sum(size[i] for i in ids if i in nowf) / s, sum(size[i] for i in ids if i in latef) / s))
for s, cls, a, b in sorted(rows, reverse=True)[:140]:
    print(f"{s:7d} {a:5.0%} {b:5.0%} {cls}")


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
            if c in inside and c not in prev:
                prev[c] = i; todo.append(c)
        if i not in inside or not callees[i]:
            for c in children[i]:
                if c in inside and c not in prev:
                    prev[c] = i; todo.append(c)
    return "by an override only"


print("\nwhy some methods pause (now, then without locks)")
want = re.compile(sys.argv[3]) if len(sys.argv) > 3 else None
goalNow, goalLate = set(A) | set(M), set(A2)
for i in range(n):
    if want and want.search(short(i)):
        print(f"* {short(i)} size {size[i]}: now {'yes' if i in nowf else 'no'}, without locks {'yes' if i in latef else 'no'}")
        if i in nowf: print("    now:", path(i, now, goalNow)[:700])
        if i in latef: print("    then:", path(i, late, goalLate)[:700])

# Which single methods carry the most: dominators of "pauses because of".
def dominators(seeds, inside):
    order, index = [], {}
    stack = [(None, iter(seeds))]; seen = set()
    post = []
    while stack:
        node, it = stack[-1]
        for c in it:
            if c in inside and c not in seen:
                seen.add(c); stack.append((c, iter(callers[c]))); break
        else:
            stack.pop(); post.append(node)
    order = post[::-1]
    index = {v: k for k, v in enumerate(order)}
    preds = collections.defaultdict(list)
    for s in seeds: preds[s].append(None)
    for v in order[1:]:
        for c in callees[v]:
            if c in index: preds[v].append(c)
    idom = {None: None}
    changed = True
    while changed:
        changed = False
        for v in order[1:]:
            new = "?"
            for p in preds[v]:
                if p in idom:
                    if new == "?": new = p
                    else:
                        a, b = p, new
                        while a != b:
                            while index[a] > index[b]: a = idom[a]
                            while index[b] > index[a]: b = idom[b]
                        new = a
            if new != "?" and idom.get(v, "!") != new:
                idom[v] = new; changed = True
    weight = {v: (size[v] if v is not None else 0) for v in order}; count = {v: 1 for v in order}
    for v in reversed(order):
        if v is not None:
            weight[idom[v]] += weight[v]; count[idom[v]] += count[v]
    return idom, weight, count


for title, seeds, inside in (("now", A + M, now), ("without locks", A2, late)):
    idom, weight, count = dominators(seeds, inside)
    print(f"\nmethods everything else pauses through, {title}")
    for v in sorted((v for v in weight if v is not None), key=lambda v: -weight[v])[:45]:
        d = idom[v]
        print(f"{weight[v]:9d} {count[v]:6d} {flags[v]:3s} {short(v)}   [below {short(d) if d is not None else 'nothing'}]")
print("\nlocks that reach the most instructions on their own")
rows = []
for m in M:
    s = closure([m]); rows.append((sum(size[i] for i in s), len(s), m))
for w, c, m in sorted(rows, reverse=True)[:60]:
    print(f"{w:9d} {c:6d} {short(m)}")

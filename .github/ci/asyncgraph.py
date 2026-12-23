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
print("\nclass: instructions, share pausable")
rows = []
for cls, ids in groups.items():
    s = sum(size[i] for i in ids) or 1
    rows.append((s, cls, sum(size[i] for i in ids if i in nowf) / s))
for s, cls, a in sorted(rows, reverse=True)[:170]:
    print(f"{s:7d} {a:5.0%} {cls}")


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


print("\nwhy some methods pause")
want = re.compile(sys.argv[3])
for i in range(n):
    if want.search(short(i)):
        print(f"* {short(i)} size {size[i]}: {'pauses' if i in now else 'by override' if i in nowf else 'no'}")
        if i in nowf: print("    ", path(i, now, set(A))[:900])


def dominators(seeds, inside):
    """What each pausing method pauses through."""
    post = []; seen = set(); stack = [(None, iter(seeds))]
    while stack:
        node, it = stack[-1]
        for c in it:
            if c in inside and c not in seen:
                seen.add(c); stack.append((c, iter(() if c in stop else callers[c]))); break
        else:
            stack.pop(); post.append(node)
    order = post[::-1]
    index = {v: k for k, v in enumerate(order)}
    preds = collections.defaultdict(list)
    for s in seeds: preds[s].append(None)
    for v in order[1:]:
        for c in callees[v]:
            if c in index and c not in stop: preds[v].append(c)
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


idom, weight, count = dominators(A, now)
print("\nmethods that everything below them pauses through")
for v in sorted((v for v in weight if v is not None), key=lambda v: -weight[v])[:110]:
    d = idom[v]
    print(f"{weight[v]:9d} {count[v]:6d} {short(v)}   [below {short(d) if d is not None else 'nothing'}]")

# What if these did not pause? One question per line, methods by pattern.
print("\nwhat if (each line on top of the ones before)")
gone = set()
for line in sys.argv[4:]:
    add = {i for i in now if re.search(line, names[i])}
    alone = family(closure(A, add))
    gone |= add
    left = family(closure(A, gone))
    print(f"- {line} ({len(add)} methods): alone leaves {total(alone)}; together {total(left)}")
if gone:
    left = family(closure(A, gone))
    print("\nshare pausable after all of that")
    for s, cls, a in sorted(rows, reverse=True)[:170]:
        print(f"{s:7d} {a:5.0%} {sum(size[i] for i in groups[cls] if i in left) / s:5.0%} {cls}")

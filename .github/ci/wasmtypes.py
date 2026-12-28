"""Counts the types of a Wasm module: method table layouts, the function types they name, and what each layout reaches."""
import collections, sys
d = open(sys.argv[1], "rb").read()
p = 8
def leb():
    global p
    r = s = 0
    while True:
        b = d[p]; p += 1
        r |= (b & 127) << s; s += 7
        if b < 128: return r
def sleb():
    global p
    r = s = 0
    while True:
        b = d[p]; p += 1
        r |= (b & 127) << s; s += 7
        if b < 128: return r - (1 << s) if b & 64 else r
def heap():
    v = sleb()
    return v if v >= 0 else None
def val():
    global p
    b = d[p]; p += 1
    return heap() if b in (0x63, 0x64) else None
types, groups, names = [], [], {}
def comp():
    global p
    b = d[p]; p += 1
    if b == 0x60: return "func", [val() for _ in range(leb())] + [val() for _ in range(leb())]
    if b == 0x5e:
        v = val(); p += 1
        return "array", [v]
    if b != 0x5f: raise ValueError(hex(b))
    f = []
    for _ in range(leb()):
        f.append(val()); p += 1
    return "struct", f
def sub(group):
    global p
    sup = []
    if d[p] in (0x50, 0x4f):
        p += 1
        sup = [leb() for _ in range(leb())]
    kind, refs = comp()
    types.append((kind, refs, sup, group))
functions = 0
while p < len(d):
    sid = d[p]; p += 1
    size = leb(); end = p + size
    if sid == 1:
        for _ in range(leb()):
            if d[p] == 0x4e:
                p += 1; n = leb(); g = len(groups); groups.append(n)
                for _ in range(n): sub(g)
            else:
                g = len(groups); groups.append(1); sub(g)
    elif sid == 3: functions = leb()
    elif sid == 0:
        n = leb(); name = d[p:p + n]; p += n
        if name == b"name":
            while p < end:
                k = d[p]; p += 1; m = leb(); e = p + m
                if k == 4:
                    for _ in range(leb()):
                        i = leb(); n = leb(); names[i] = d[p:p + n].decode("utf8", "replace"); p += n
                p = e
    p = end
print("types", len(types), collections.Counter(t[0] for t in types), "functions", functions, "| groups", len(groups), "largest", sorted(groups, reverse=True)[:8])
is_vt = [names.get(i, "").startswith("VT<") for i in range(len(types))]
print("names of types", len(names), list(names.items())[:3], "| method table layouts", sum(is_vt))
def capacity(n):
    c = 8
    while c < n * 2: c *= 2
    return c * 8
def closure(i, through):
    seen, todo = {i}, [i]
    while todo:
        kind, refs, sup, g = types[todo.pop()]
        for r in refs + sup:
            if r is not None and r not in seen:
                seen.add(r)
                if through(r): todo.append(r)
    return seen
# How far the browser may follow: only the type itself, function types too, or everything outside a group of more than one type.
rules = {"direct": lambda r: False, "functions": lambda r: types[r][0] == "func", "functions and parents": lambda r: types[r][0] == "func" or is_vt[r], "outside groups": lambda r: groups[types[r][3]] == 1}
for name, through in rules.items():
    total = collections.Counter(); big = []
    for i, (kind, refs, sup, g) in enumerate(types):
        if kind == "func": continue
        n = len(closure(i, through)); b = capacity(n)
        total["tables of methods" if is_vt[i] else kind] += b
        big.append((n, names.get(i)))
    print("RULE %-24s %s | largest %s" % (name, {k: "%.1f MB" % (v / 1048576) for k, v in total.items()}, sorted(big, key=lambda x: -x[0])[:4]))
vt = [i for i, v in enumerate(is_vt) if v]
slots = [len(types[i][1]) for i in vt]
used = {r for i in vt for r in types[i][1] if r is not None}
print("LAYOUTS", len(vt), "fields", sum(slots), "average", sum(slots) / max(1, len(vt)), "function types they name", len(used))
for lo, hi in ((0, 32), (32, 64), (64, 128), (128, 256), (256, 512), (512, 1 << 20)): print("  fields %4d-%-7d %d layouts" % (lo, hi, sum(lo <= s < hi for s in slots)))
def erased(i):
    kind, refs, sup, g = types[i]
    return (kind, tuple(r is not None for r in refs))
print("ERASED function types named by layouts:", len({erased(r) for r in used}), "| all function types", sum(t[0] == "func" for t in types), "erased", len({erased(i) for i, t in enumerate(types) if t[0] == "func"}))
own = collections.Counter()
for i in vt:
    s = types[i][2]; own[len(types[i][1]) - (len(types[s[0]][1]) if s else 0)] += 1
print("OWN fields per layout:", own.most_common(12))
print("LONGEST", sorted(((len(types[i][1]), names[i]) for i in vt), reverse=True)[:12])

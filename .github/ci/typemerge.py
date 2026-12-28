"""How many types stay when types nobody tests for may share one description; writes the result as a module of types only."""
import collections, re, sys, time
src, out = open(sys.argv[1], "rb").read(), sys.argv[2]
p = 8
def leb():
    global p
    r = s = 0
    while True:
        b = src[p]; p += 1
        r |= (b & 127) << s; s += 7
        if b < 128: return r
def sleb():
    global p
    r = s = 0
    while True:
        b = src[p]; p += 1
        r |= (b & 127) << s; s += 7
        if b < 128: return r - (1 << s) if b & 64 else r
def val():
    global p
    b = src[p]; p += 1
    return (b, sleb()) if b in (0x63, 0x64) else (b,)
def comp():
    global p
    b = src[p]; p += 1
    if b == 0x60: return ("func", tuple(val() for _ in range(leb())), tuple(val() for _ in range(leb())))
    f = []
    for _ in range(1 if b == 0x5e else leb()):
        v = val(); f.append((v, src[p])); p += 1
    return ("array" if b == 0x5e else "struct", tuple(f), ())
types, names, code = [], {}, (0, 0)
ftypes, sizes, referenced, fnames, imported = [], [], set(), {}, 0
def sub():
    global p
    open_, sup = 0x4f, ()
    if src[p] in (0x50, 0x4f):
        open_ = src[p]; p += 1
        sup = tuple(leb() for _ in range(leb()))
    types.append((open_, sup) + comp())
while p < len(src):
    sid = src[p]; p += 1; size = leb(); end = p + size
    if sid == 1:
        for _ in range(leb()):
            if src[p] == 0x4e:
                p += 1
                for _ in range(leb()): sub()
            else: sub()
    elif sid == 3: ftypes = [leb() for _ in range(leb())]
    elif sid == 2:
        for _ in range(leb()):
            n = leb(); p += n; n = leb(); p += n; k = src[p]; p += 1
            if k == 0: leb(); imported += 1
            elif k == 3: val(); p += 1
            elif k == 2:
                fl = src[p]; p += 1; leb()
                if fl & 1: leb()
            else: raise ValueError(k)
    elif sid == 9:
        for _ in range(leb()):
            fl = leb()
            if fl == 0:
                while src[p] != 0x0b: p += 1
                p += 1
            else: p += 1
            for _ in range(leb()): referenced.add(leb())
    elif sid == 10:
        code = (p, end)
        for _ in range(leb()):
            n = leb(); sizes.append(n); p += n
    elif sid == 0:
        n = leb(); name = src[p:p + n]; p += n
        while name == b"name" and p < end:
            k = src[p]; p += 1; m = leb(); e = p + m
            if k == 1:
                for _ in range(leb()):
                    i = leb(); n = leb(); fnames[i] = src[p:p + n]; p += n
            if k == 4:
                for _ in range(leb()):
                    i = leb(); n = leb(); names[i] = src[p:p + n].decode("utf8", "replace"); p += n
            p = e
    p = end
N = len(types)
where = {n: i for i, n in names.items()}
obj = where["java.lang.Object"]
# ref.test and br_on_cast; bytes that only look like one keep a type apart that could be merged
tested = set()
for m in re.finditer(rb"\xfb[\x14\x15\x18\x19]", src[code[0]:code[1]]):
    p = code[0] + m.end()
    if src[p - 1] >= 0x18:
        p += 1; leb(); sleb()
    t = sleb()
    if 0 <= t < N: tested.add(t)
structs = [i for i in range(N) if types[i][2] == "struct"]
print("types", N, "structs", len(structs), "tested or looking like it", len(tested), "of them structs", sum(types[t][2] == "struct" for t in tested))
lam = [i for i in structs if "lambda" in names.get(i, "").lower()]
print("lambda classes", len(lam), [names[i] for i in lam[:3]])
parents = {t[1][0] for t in types if t[1]}
def merge(ts, keep):
    cls = [0] * len(ts); count = 1
    while True:
        seen = {}; new = [0] * len(ts)
        ref = lambda v: (v[0], cls[v[1]] + 1000) if len(v) > 1 and v[1] >= 0 else v
        for i, (o, sup, kind, a, b) in enumerate(ts):
            if kind == "func": key = (kind, o, tuple(cls[s] for s in sup), tuple(map(ref, a)), tuple(map(ref, b)))
            else: key = (kind, o, tuple(cls[s] for s in sup), tuple((ref(v), m) for v, m in a))
            if i in keep: key = (i,)
            new[i] = seen.setdefault(key, len(seen))
        cls = new
        if len(seen) == count: return cls, count
        count = len(seen)
def write(name, ts, cls, count):
    first = {}
    for i, c in enumerate(cls): first.setdefault(c, i)
    canon = [ts[first[c]] for c in range(count)]
    rv = lambda v: (v[0], cls[v[1]]) if len(v) > 1 and v[1] >= 0 else v
    canon = [(o, tuple(cls[s] for s in sup), k, tuple(map(rv, a)) if k == "func" else tuple((rv(v), m) for v, m in a), tuple(map(rv, b))) for o, sup, k, a, b in canon]
    g = []
    for o, sup, k, a, b in canon:
        e = set(sup)
        for v in (a + b if k == "func" else [v for v, m in a]):
            if len(v) > 1 and v[1] >= 0: e.add(v[1])
        g.append(tuple(e))
    index, low, stack, on, comps, n = [None] * count, [0] * count, [], [False] * count, [], 0
    for r in range(count):
        if index[r] is not None: continue
        work = [(r, 0)]
        while work:
            v, i = work.pop()
            if i == 0:
                index[v] = low[v] = n; n += 1; stack.append(v); on[v] = True
            again = False
            es = g[v]
            while i < len(es):
                w = es[i]; i += 1
                if index[w] is None:
                    work.append((v, i)); work.append((w, 0)); again = True; break
                if on[w]: low[v] = min(low[v], index[w])
            if again: continue
            if low[v] == index[v]:
                c = []
                while True:
                    w = stack.pop(); on[w] = False; c.append(w)
                    if w == v: break
                comps.append(c)
            if work: low[work[-1][0]] = min(low[work[-1][0]], low[v])
    pos, order = {}, []
    for c in comps:                          # parents first inside a group
        inside, done = set(c), set()
        for x in sorted(c):
            chain = []
            while x in inside and x not in done:
                done.add(x); chain.append(x)
                s_ = canon[x][1]; x = s_[0] if s_ else -1
            order.extend(reversed(chain))
    for i, t in enumerate(order): pos[t] = i
    def u(n):
        o = bytearray()
        while True:
            b = n & 127; n >>= 7; o.append(b | (128 if n else 0))
            if not n: return bytes(o)
    def s(n):
        o = bytearray()
        while True:
            b = n & 127; n >>= 7
            if n == 0 and not b & 64 or n == -1 and b & 64: o.append(b); return bytes(o)
            o.append(b | 128)
    ev = lambda v: bytes([v[0]]) + (s(pos[v[1]] if v[1] >= 0 else v[1]) if len(v) > 1 else b"")
    body, at = bytearray(), 0
    for c in comps:
        if len(c) > 1: body += b"\x4e" + u(len(c))
        for _ in c:
            o, sup, k, a, b = canon[order[at]]; at += 1
            body += bytes([o]) + u(len(sup)) + b"".join(u(pos[x]) for x in sup)
            if k == "func": body += b"\x60" + u(len(a)) + b"".join(map(ev, a)) + u(len(b)) + b"".join(map(ev, b))
            else: body += (b"\x5e" if k == "array" else b"\x5f" + u(len(a))) + b"".join(ev(v) + bytes([m]) for v, m in a)
    body = u(len(comps)) + bytes(body)
    open(out + "/" + name + ".wasm", "wb").write(b"\0asm\1\0\0\0\1" + u(len(body)) + body)
    kinds = collections.Counter(t[2] for t in canon)
    print("MERGED %-26s types %6d structs %6d functions %6d | groups %d, largest %s" % (name, count, kinds["struct"], kinds["func"], len(comps), sorted((len(c) for c in comps), reverse=True)[:3]))
def erase(pick, inherited=False):
    o = []
    for i, t in enumerate(types):
        if t[2] == "struct" and pick(i):
            own = 2 if inherited else len(types[t[1][0]][3]) if t[1] else 0
            f = tuple((((v[0], obj), m) if j >= own and len(v) > 1 and v[1] >= 0 and types[v[1]][2] == "struct" else (v, m)) for j, (v, m) in enumerate(t[3]))
            t = t[:3] + (f,) + t[4:]
        o.append(t)
    return o
is_class = lambda i: not names.get(i, "").startswith("VT<") and names.get(i, "") != "org.teavm.runtime.reflect.ClassInfo" and i not in (obj, where["VT<java.lang.Object>"])
start = time.time()
lams = set(lam)
vt, info = where["VT<java.lang.Object>"], where["org.teavm.runtime.reflect.ClassInfo"]
STRUCTREF = -0x15
def swap(ts, target):
    return [t if t[2] != "struct" else t[:3] + (tuple(((v[0], STRUCTREF), m) if len(v) > 1 and v[1] == target else (v, m) for v, m in t[3]),) + t[4:] for t in ts]
def plain(ts):
    f = lambda v: (v[0], obj) if len(v) > 1 and v[1] >= 0 and types[v[1]][2] == "struct" and is_class(v[1]) else v
    return [t if t[2] != "func" else t[:3] + (tuple(map(f, t[3])), tuple(map(f, t[4]))) for t in ts]
a = swap(erase(lambda i: i in lams), vt)
print("functions", len(ftypes), len(sizes), "imported", imported, "referenced", len(referenced), "names", len(fnames))
used = {r for t in types if t[2] != "func" for v, m in t[3] if len(v) > 1 and v[1] >= 0 and types[v[1]][2] == "func" for r in [v[1]]}
for i, t in enumerate(types):
    used.update(t[1])
def signatures(ts, big):
    """Parameters of classes become plain objects in functions nothing refers to, if they are big or constructors; unused types go."""
    f = lambda v: (v[0], obj) if len(v) > 1 and v[1] >= 0 and types[v[1]][2] == "struct" and is_class(v[1]) else v
    keep, changed, n = set(), {}, 0
    for i, (t, size) in enumerate(zip(ftypes, sizes)):
        if i + imported not in referenced and (size >= big or b"<init>" in fnames.get(i + imported, b"")):
            changed[t] = 1; n += 1
        else: keep.add(t)
    out = list(ts); extra = 0
    for t in changed:
        new = ts[t][:3] + (tuple(map(f, ts[t][3])), ts[t][4])
        if t in keep: out.append(new)          # both forms exist
        else: out[t] = new
    print("signatures", big, "changed functions", n, "types changed", len(changed), "of them still needed", len(set(changed) & keep))
    return out
for name, ts in (("vt", a), ("vt-sig-all", signatures(a, 0)), ("vt-sig-60", signatures(a, 60)), ("vt-sig-120", signatures(a, 120)), ("vt-sig-250", signatures(a, 250))):
    write(name, ts, *merge(ts, tested))
print("%.0f s" % (time.time() - start))

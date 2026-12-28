"""Writes modules that hold only the types of a given module, in variants, to see what each costs in Safari's engine."""
import sys
sys.setrecursionlimit(10000)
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
    if b in (0x63, 0x64): return (b, sleb())
    return (b,)
def comp():
    global p
    b = src[p]; p += 1
    if b == 0x60: return ["func", [val() for _ in range(leb())], [val() for _ in range(leb())]]
    f = []
    for _ in range(1 if b == 0x5e else leb()):
        v = val(); f.append((v, src[p])); p += 1
    return ["array" if b == 0x5e else "struct", f]
def sub():
    global p
    kind, sup = None, []
    if src[p] in (0x50, 0x4f):
        kind = src[p]; p += 1
        sup = [leb() for _ in range(leb())]
    return [kind, sup, comp()]
groups, names = [], {}
while p < len(src):
    sid = src[p]; p += 1; size = leb(); end = p + size
    if sid == 1:
        for _ in range(leb()):
            if src[p] == 0x4e:
                p += 1; groups.append((True, [sub() for _ in range(leb())]))
            else: groups.append((False, [sub()]))
    elif sid == 0:
        n = leb(); name = src[p:p + n]; p += n
        while name == b"name" and p < end:
            k = src[p]; p += 1; m = leb(); e = p + m
            if k == 4:
                for _ in range(leb()):
                    i = leb(); n = leb(); names[i] = src[p:p + n].decode("utf8", "replace"); p += n
            p = e
    p = end
flat = [t for _, g in groups for t in g]
where = {n: i for i, n in names.items()}
funcs = {i for i, t in enumerate(flat) if t[2][0] == "func"}
obj, vt, info = where["java.lang.Object"], where["VT<java.lang.Object>"], where["org.teavm.runtime.reflect.ClassInfo"]
print("Object", obj, flat[obj], "| VT<Object>", len(flat[vt][2][1]), flat[vt][2][1][:4], "| ClassInfo", len(flat[info][2][1]), flat[info][1])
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
def write(name, field=lambda v: v, func=lambda f: f, keep=lambda i: True, super_=lambda i, x: x):
    ev = lambda v: bytes([v[0]]) + (s(v[1]) if len(v) > 1 else b"")
    body, i, n = bytearray(), 0, 0
    for many, group in groups:
        enc = bytearray()
        for kind, sup, c in group:
            if kind is not None: 
                x = super_(i, sup); enc += bytes([kind]) + u(len(x)) + b"".join(map(u, x))
            if c[0] == "func":
                a, r = func((c[1], c[2])); enc += b"\x60" + u(len(a)) + b"".join(map(ev, a)) + u(len(r)) + b"".join(map(ev, r))
            else:
                fs = [(field(v), m) for v, m in c[1]]
                enc += (b"\x5e" if c[0] == "array" else b"\x5f" + u(len(fs))) + b"".join(ev(v) + bytes([m]) for v, m in fs)
            i += 1
        body += (b"\x4e" + u(len(group)) if many else b"") + enc; n += 1
    body = u(n) + bytes(body)
    open(out + "/" + name + ".wasm", "wb").write(b"\0asm\1\0\0\0" + b"\1" + u(len(body)) + body)
ref = lambda v: len(v) > 1 and v[1] >= 0
FUNCREF, STRUCTREF, EQREF = -0x10, -0x15, -0x13
write("real")
write("empty-functions", func=lambda f: ([], []))
write("slots-funcref", field=lambda v: (0x63, FUNCREF) if ref(v) and v[1] in funcs else v)
write("no-table-type", field=lambda v: (v[0], STRUCTREF) if ref(v) and v[1] == vt else v)
write("no-class-info-type", field=lambda v: (v[0], STRUCTREF) if ref(v) and v[1] == info else v)
write("fields-eqref", field=lambda v: (v[0], EQREF) if ref(v) and v[1] not in funcs and v[1] != vt else v)
write("fields-eqref-slots-funcref", field=lambda v: (0x63, FUNCREF) if ref(v) and v[1] in funcs else (v[0], EQREF) if ref(v) and v[1] != vt else v)
write("nothing-typed", field=lambda v: (0x63, FUNCREF) if ref(v) and v[1] in funcs else (v[0], EQREF) if ref(v) else v)
write("erased-functions", func=lambda f: tuple([(v[0], obj) if ref(v) else v for v in x] for x in f))

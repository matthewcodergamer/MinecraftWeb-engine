"""Cuts a wasm module down to parts, to see what a browser spends memory on; prints facts about its types."""
import collections, sys
data = open(sys.argv[1], "rb").read(); out = sys.argv[2]
def leb(p):
    v = s = 0
    while True:
        b = data[p]; p += 1; v |= (b & 127) << s; s += 7
        if not b & 128: return v, p
def enc(v):
    r = bytearray()
    while True:
        b = v & 127; v >>= 7
        if v: r.append(b | 128)
        else: r.append(b); return bytes(r)
parts, pos = [], 8
while pos < len(data):
    sid = data[pos]; size, body = leb(pos + 1); parts.append((sid, body, body + size, pos)); pos = body + size
def section(sid, b): return bytes([sid]) + enc(len(b)) + b
code = next(p for p in parts if p[0] == 10); count, first = leb(code[1])
# types only
t = next(p for p in parts if p[0] == 1)
open(out + "/types.wasm", "wb").write(data[:8] + data[t[3]:t[2]])
# everything, but each function only traps
empty = section(10, enc(count) + b"\x03\x00\x00\x0b" * count)
open(out + "/nobody.wasm", "wb").write(data[:8] + b"".join(empty if p[0] == 10 else data[p[3]:p[2]] for p in parts))
# everything, but functions over a size only trap
for limit in (200, 2000):
    r, p, kept = bytearray(enc(count)), first, 0
    for _ in range(count):
        n, q = leb(p)
        if n <= limit: r += data[p:q + n]; kept += n
        else: r += b"\x03\x00\x00\x0b"
        p = q + n
    open(out + "/upto%d.wasm" % limit, "wb").write(data[:8] + b"".join(section(10, bytes(r)) if s[0] == 10 else data[s[3]:s[2]] for s in parts))
    print("CUT functions up to", limit, "bytes hold", kept, "bytes")
sizes, p = [], first
for _ in range(count):
    n, q = leb(p); sizes.append(n); p = q + n
for lo, hi in ((0, 16), (16, 64), (64, 256), (256, 1024), (1024, 4096), (4096, 65536), (65536, 1 << 30)):
    s = [n for n in sizes if lo <= n < hi]; print("CUT sizes %d-%d: %d functions, %d bytes" % (lo, hi, len(s), sum(s)))
# types
kinds, groups, fields, params, depth, supers = collections.Counter(), collections.Counter(), collections.Counter(), collections.Counter(), [], []
def valtype(p):
    b = data[p]; p += 1
    if b in (0x63, 0x64): _, p = leb(p)
    return p
def comp(p):
    k = data[p]; p += 1
    if k in (0x50, 0x4f):
        n, p = leb(p); s = None
        for _ in range(n): s, p = leb(p)
        return comp2(p, s, k)
    return comp2(p - 1, None, 0)
def comp2(p, s, final):
    k = data[p]; p += 1; kinds[{0x60: "func", 0x5f: "struct", 0x5e: "array"}[k]] += 1; supers.append(s); depth.append(0 if s is None else (depth[s] + 1 if s < len(depth) else 1))
    if k == 0x60:
        t = 0
        for _ in range(2):
            n, p = leb(p); t += n
            for _ in range(n): p = valtype(p)
        params[t] += 1
    elif k == 0x5f:
        n, p = leb(p); fields[n] += 1
        for _ in range(n): p = valtype(p) + 1
    else: p = valtype(p) + 1
    return p
n, p = leb(t[1])
for _ in range(n):
    if data[p] == 0x4e:
        c, p = leb(p + 1); groups[c] += 1
        for _ in range(c): p = comp(p)
    else: groups["alone"] += 1; p = comp(p)
assert p == t[2]
print("CUT types", len(supers), dict(kinds), "groups", sum(groups.values()), "largest", sorted((k for k in groups if k != "alone"), reverse=True)[:5], "alone", groups["alone"])
print("CUT struct fields total", sum(k * v for k, v in fields.items()), "largest", sorted(fields.items(), reverse=True)[:8], "| depth total", sum(depth), "max", max(depth))
big = sum(k * v for k, v in fields.items() if k >= 100); print("CUT fields in structs with 100+:", big, "structs", sum(v for k, v in fields.items() if k >= 100))

"""Size facts of a wasm module; with --names, what its functions belong to."""
import collections, re, sys
data = open(sys.argv[1], "rb").read()
def leb(p):
    v = s = 0
    while True:
        b = data[p]; p += 1; v |= (b & 127) << s; s += 7
        if not b & 128: return v, p
pos, sizes, sections, names, imports = 8, [], {}, {}, 0
while pos < len(data):
    sid = data[pos]; size, body = leb(pos + 1); end = body + size
    label = {0: "custom", 1: "types", 2: "imports", 3: "funcs", 4: "tables", 5: "memory", 6: "globals", 7: "exports", 9: "elements", 10: "code", 11: "data", 12: "datacount", 13: "tags"}.get(sid, str(sid))
    if sid == 0:
        n, p = leb(body); label = "custom:" + data[p:p + n].decode(); p += n
        if label == "custom:name" and "--names" in sys.argv:
            while p < end:
                k = data[p]; l, q = leb(p + 1)
                if k == 1:
                    c, r = leb(q)
                    for _ in range(c):
                        i, r = leb(r); n, r = leb(r); names[i] = data[r:r + n].decode("utf-8", "replace"); r += n
                p = q + l
    if sid in (1, 2): sections["#" + label], p = leb(body)
    if sid == 2:
        for _ in range(leb(body)[0]):
            for _ in range(2):
                n, p = leb(p); p += n
            k = data[p]; p += 1
            if k == 0: imports += 1; _, p = leb(p)
            elif k == 3:
                if data[p] in (0x63, 0x64): p += 1
                _, p = leb(p); p += 1
            else: break
    if sid == 10:
        c, p = leb(body)
        for _ in range(c):
            n, p = leb(p); sizes.append(n); p += n
    sections[label] = sections.get(label, 0) + size
    pos = end
print("MODINFO", sys.argv[1].split("/")[-1], "bytes", len(data), "functions", len(sizes), "code", sum(sizes), "largest", max(sizes), "| under 16 bytes:", sum(n < 16 for n in sizes), "under 64:", sum(n < 64 for n in sizes), "|", sections)
if names:
    first = min(i for i in names) if not imports else imports
    group, kind = collections.Counter(), collections.Counter(); count, kinds = collections.Counter(), collections.Counter()
    for i, n in enumerate(sizes):
        name = names.get(i + imports, "?"); cls = name.split("::")[0]
        parts = cls.split("."); g = ".".join(parts[:4]) if parts[0] == "net" and parts[1:2] == ["minecraft"] else ".".join(parts[:3])
        g = g if len(parts) > 1 else "(other)"
        group[g] += n; count[g] += 1
        k = "@caller" if "@caller" in name else "$lambda$" if "$lambda$" in name else "<clinit>" if "<clinit>" in name else "<init>" if "<init>" in name else "exported" if "$exported" in name else "method"
        kind[k] += n; kinds[k] += 1
    for k, v in kind.most_common(): print("MODKIND", k, "functions", kinds[k], "MB %.2f" % (v / 1048576))
    for g, v in group.most_common(70): print("MODGROUP %7.2f MB %7d %s" % (v / 1048576, count[g], g))

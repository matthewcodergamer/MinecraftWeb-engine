"""Which functions of a module with names are referred to (declared for ref.func), by kind, and what the types are."""
import collections, re, sys
b = open(sys.argv[1], "rb").read()
p = 8
def leb():
    global p
    r = s = 0
    while True:
        c = b[p]; p += 1; r |= (c & 127) << s; s += 7
        if c < 128: return r
secs = {}
names = {}
while p < len(b):
    i = b[p]; p += 1; n = leb(); e = p + n
    if i == 0:
        l = leb(); nm = b[p:p + l].decode(); p += l
        if nm == "name":
            while p < e:
                k = b[p]; p += 1; sz = leb(); se = p + sz
                if k == 1:
                    for _ in range(leb()):
                        ix = leb(); l = leb(); names[ix] = b[p:p + l].decode("utf8", "replace"); p += l
                p = se
    else: secs[i] = (p, e)
    p = e
refs = set()
p, e = secs[9]
for _ in range(leb()):
    f = leb()
    if f & 1 == 0 or f & 2: 
        if not f & 1 and f & 2: leb()
    if not f & 1:
        while b[p] != 0x0b: p += 1
        p += 1
    if f & 3: p += 1
    assert not f & 4, f
    for _ in range(leb()): refs.add(leb())
imports = 0
p, e = secs[2]
for _ in range(leb()):
    l = leb(); p += l; l = leb(); p += l; k = b[p]; p += 1
    if k == 0: leb(); imports += 1
    elif k == 3:
        if b[p] in (0x63, 0x64): p += 1; leb()
        else: p += 1
        p += 1
    elif k == 4: p += 1; leb()
    elif k == 2:
        f = leb(); leb()
        if f & 1: leb()
size = {}
p, e = secs[10]
n = leb()
for i in range(n):
    s = leb(); size[imports + i] = s; p += s
def kind(name):
    m = re.search(r"@[A-Za-z]\w*(?=_?\d*$)", name)
    if m: return re.sub(r"_?\d+$", "", m[0])
    if "<clinit>" in name: return "<clinit>"
    if re.search(r"\$\$Lambda|\$lambda|lambda\$", name): return "lambda"
    if "$js_body$" in name: return "js body"
    if "::" in name: return "method"
    return re.sub(r"[<\d].*", "", name)[:40]
allk, refk = collections.Counter(), collections.Counter()
allb, refb = collections.Counter(), collections.Counter()
ex = {}
for i in range(imports, imports + n):
    k = kind(names.get(i, "?")); allk[k] += 1; allb[k] += size[i]
    if i in refs: refk[k] += 1; refb[k] += size[i]
    ex.setdefault(k, names.get(i, "?"))
print("REFS functions", n, "referred to", len(refs), "names", len(names))
for k, c in allk.most_common(28): print("REFS %-28s functions %7d  %6.2f MB  referred to %7d  %6.2f MB  e.g. %s" % (k, c, allb[k] / 1048576, refk[k], refb[k] / 1048576, ex[k][:100]))
m = collections.Counter(names.get(i, "?").split("::")[-1].split("(")[0].rstrip("0123456789_") for i in refs)
print("REFS most referred method names:", ", ".join("%s %d" % x for x in m.most_common(60)))

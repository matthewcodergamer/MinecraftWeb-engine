"""Names the methods that raw module offsets of a wasm stack trace fall in: symbolize.py MODULE OFFSET..."""
import bisect
import sys

data = open(sys.argv[1], "rb").read()


def leb(i):
    r = s = 0
    while True:
        b = data[i]
        i += 1
        r |= (b & 127) << s
        s += 7
        if b < 128:
            return r, i


sections, i = [], 8
while i < len(data):
    kind = data[i]
    size, i = leb(i + 1)
    sections.append((kind, i, i + size))
    i += size
print("sections", [(k, b - a) for k, a, b in sections])
imports, names, bodies = 0, {}, []
for kind, a, b in sections:
    if kind == 10:
        n, i = leb(a)
        for _ in range(n):
            size, j = leb(i)
            bodies.append((j, j + size))
            i = j + size
    if kind == 0:
        n, i = leb(a)
        if data[i:i + n] == b"name":
            i += n
            while i < b:
                sub = data[i]
                size, i = leb(i + 1)
                if sub == 1:
                    count, j = leb(i)
                    for _ in range(count):
                        idx, j = leb(j)
                        ln, j = leb(j)
                        names[idx] = data[j:j + ln].decode("utf-8", "replace")
                        j += ln
                i += size
print("functions", len(bodies), "names", len(names))
if names:
    # Every function has a name or is a helper; imports come first in the index space.
    imports = max(0, max(names) + 1 - len(bodies))
starts = [s for s, _ in bodies]
for text in sys.argv[2:]:
    at = int(text)
    k = bisect.bisect_right(starts, at) - 1
    inside = 0 <= k < len(bodies) and at < bodies[k][1]
    print("AT", at, "function", k, "+%d" % (at - starts[k]), "of", bodies[k][1] - bodies[k][0], "inside" if inside else "OUTSIDE")
    for shift in sorted({imports, 0}):
        print("    index", k + shift, names.get(k + shift))

"""What a wat file's functions call, and which functions are largest."""
import collections, re, sys
calls, globs, sizes, kinds, fiber, names = collections.Counter(), collections.Counter(), collections.Counter(), collections.Counter(), collections.Counter(), collections.Counter()
call, glob = re.compile(r"\(call \$([^ )]*)"), re.compile(r"\(global\.get \$([^ )]*)")
other = re.compile(r"\((loop|block|if|try_table|try|br_table|br_if|br|br_on_\w+|return|call_ref|ref\.cast|struct\.set|struct\.get\w*|array\.set|array\.get\w*|local\.get|local\.set|local\.tee|ref\.func|i32\.const|i64\.const|ref\.null|unreachable|throw|drop|struct\.new\w*)\b")
where = None
def kind(n): return "@caller" if "@caller" in n else "lambda class" if "$lambda$" in n else "clinit" if "<clinit>" in n else "teavm" if n.startswith("teavm") else "method"
per = collections.defaultdict(collections.Counter)
for line in open(sys.argv[1], errors="replace"):
    if line.startswith(" (func $"): where = line[8:].split(None, 1)[0]; k = kind(where); per[k]["functions"] += 1
    elif where is None: continue
    names[where] += 1
    m = call.search(line)
    if m:
        calls[m[1]] += 1; per[k]["call"] += 1
        if "runtime.Fiber" in m[1]: fiber[where] += 1; per[k]["fiber call"] += 1
        continue
    m = glob.search(line)
    if m: globs[re.sub(r".*@", "@", m[1]) if "@" in m[1] else "field"] += 1; per[k]["global.get"] += 1; continue
    m = other.search(line)
    if m: per[k][m[1]] += 1
print("STAT calls", sum(calls.values()), "of fibers", sum(fiber.values()), "in", len(fiber), "functions")
for n, c in calls.most_common(90): print("STATCALL %8d %s" % (c, n[:150]))
for n, c in globs.most_common(12): print("STATGLOBAL %8d %s" % (c, n[:100]))
for n, c in names.most_common(25): print("STATLONG %8d lines %s" % (c, n[:150]))
for k in per: print("STATKIND", k, dict(per[k].most_common(40)))

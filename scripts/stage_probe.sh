#!/usr/bin/env bash
# Stage web/ + the downloaded wasm build into build/web for the Safari probes and
# inject the error capture script (window.__probe) into game.html and play.html.
# With --beacon, also inject a beacon that GETs /__probe?d=<state> every 5 s, so a
# browser without WebDriver (the iOS Simulator) still reports its state through
# the static server's access log.
set -euo pipefail
BEACON=0; [ "${1:-}" = "--beacon" ] && BEACON=1
mkdir -p build/web
cp -R web/. build/web/
cp artifact/* build/web/
curl -fL --retry 5 --retry-delay 3 \
  https://matthewcodergamer-minecraft-browser.static.hf.space/minecraft-java-edition-v26.3-assets.bin \
  -o build/web/minecraft-java-edition-v26.3-assets.bin
CAP='<script>(function(){var p=window.__probe={lines:[]};function add(k,a){try{p.lines.push(k+": "+Array.prototype.map.call(a,function(x){return x&&x.stack?(x.message?x.name+": "+x.message+" ":"")+x.stack:String(x)}).join(" ").slice(0,500))}catch(e){}}window.addEventListener("error",function(e){add("error",[e.message+" @"+e.filename+":"+e.lineno])});window.addEventListener("unhandledrejection",function(e){add("rejection",[e.reason])});["error","warn"].forEach(function(m){var o=console[m];console[m]=function(){add(m,arguments);return o.apply(console,arguments)}})})();</script>'
if [ "$BEACON" = 1 ]; then
  python3 - > build/web/probe_beacon.js <<'PY'
import re
src = open('scripts/safari_probe.py').read()
body = re.search(r'PROBE_JS = r"""(.*?)"""', src, re.S).group(1)
print("(function(){function probe(){" + body + "}\nsetInterval(function(){try{new Image().src='/__probe?d='+encodeURIComponent(probe());}catch(e){}},5000);})();")
PY
fi
for f in build/web/game.html build/web/play.html; do
  python3 - "$f" "$CAP" "$BEACON" <<'PY'
import sys
p, cap, beacon = sys.argv[1], sys.argv[2], sys.argv[3]
s = open(p).read()
if beacon == '1' and p.endswith('game.html'):
    cap += '<script src="probe_beacon.js"></script>'
i = s.find('<head>')
s = s[:i + 6] + cap + s[i + 6:] if i >= 0 else cap + s
open(p, 'w').write(s)
PY
done

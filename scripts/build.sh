#!/bin/bash
# Build a browser artifact from the real Minecraft client bytecode.
# TeaVM Wasm GC vtable diagnostics are compiled from tools/src before invoking TeaVM.
# usage: scripts/build.sh <EntryClass> [js|wasm]
#   e.g. scripts/build.sh mcport.M1Main js
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"

MC_DIR="${MC_DIR:-$HOME/Library/Application Support/minecraft}"
MC_VERSION="${MC_VERSION:-26.3}"
MC_JAR="$MC_DIR/versions/$MC_VERSION/$MC_VERSION.jar"
MC_JSON="$MC_DIR/versions/$MC_VERSION/$MC_VERSION.json"
JDK="${JDK:-$MC_DIR/runtime/java-runtime-epsilon/osx/java-runtime-epsilon/jre.bundle/Contents/Home}"
ENTRY="${1:?entry class}"
TARGET="${2:-js}"
OUT="$ROOT/build/web"

[ -f "$MC_JAR" ] || { echo "missing client jar: $MC_JAR" >&2; exit 1; }
"$JDK/bin/java" -version 2>&1 | head -1

# Minecraft's declared libraries (Java parts only; native jars are irrelevant in a browser).
MC_LIBS=$(python3 - "$MC_JSON" "$MC_DIR/libraries" <<'EOF'
import json, os, sys
d = json.load(open(sys.argv[1]))
out = []
for l in d["libraries"]:
    g, a, v, *cls = l["name"].split(":")
    if cls:
        continue
    # Libraries that cannot run in a browser; their call sites are ported to browser APIs instead.
    if a in ("log4j-core", "log4j-slf4j2-impl", "log4j-api", "jna", "jna-platform", "oshi-core", "msal4j", "azure-json",
             "java-objc-bridge", "text2speech", "netty-transport-classes-epoll",
             "netty-transport-classes-kqueue", "netty-transport-native-unix-common"):
        continue
    p = os.path.join(sys.argv[2], *g.split("."), a, v, f"{a}-{v}.jar")
    if os.path.exists(p):
        out.append(p)
print(":".join(out))
EOF
)

TEAVM_CP=$(ls "$ROOT"/tools/lib/*.jar | tr '\n' ':')
mkdir -p build/tools build/classes "$OUT"

"$JDK/bin/javac" -d build/tools -cp "$TEAVM_CP" $(find tools/src -name '*.java')

SRCS=$(find src/entry/java src/compat/java -name '*.java' 2>/dev/null || true)
# Compile-only signatures of TeaVM classlib extensions that live under java.* names (never given to TeaVM).
rm -rf build/stubs && mkdir -p build/stubs
"$JDK/bin/javac" --patch-module java.base=src/compat/java-stubs -d build/stubs $(find src/compat/java-stubs -name '*.java')
"$JDK/bin/javac" --patch-module java.base=build/stubs -d build/classes \
  -cp "$MC_JAR:$MC_LIBS:$TEAVM_CP" $SRCS

# Types that live in JDK packages TeaVM does not rename (javax.*) are compiled into those packages.
OVERLAY=$(find src/compat/java-base-overlay -name '*.java' 2>/dev/null || true)
[ -n "$OVERLAY" ] && "$JDK/bin/javac" --release 25 --patch-module java.base=src/compat/java-base-overlay -d build/classes $OVERLAY
# jdk.internal.event belongs to java.base and is compiled by the java.base overlay above.
# jdk.jfr.Event belongs to the separate jdk.jfr module.
JFR_OVERLAY=$(find src/compat/jdk-jfr-overlay -name '*.java' 2>/dev/null || true)
[ -n "$JFR_OVERLAY" ] && "$JDK/bin/javac" --release 25 --patch-module jdk.jfr=src/compat/jdk-jfr-overlay -d build/classes $JFR_OVERLAY
cp -R src/compat/resources/. build/classes/ 2>/dev/null || true

# Compat classes come first so they shadow the original library classes.
IFS=: read -ra LIBARR <<< "$MC_LIBS"
# TeaVM's Java class library + JS interop runtime (what replaces the JDK in the browser).
TEAVM_RT=()
for a in core classlib jso jso-apis jso-impl interop platform metaprogramming-api metaprogramming-impl extension-apis; do
  TEAVM_RT+=("$ROOT/tools/lib/teavm-$a-0.16.0.jar")
done
# TeaVM's java.util.zip is implemented on top of jzlib.
TEAVM_RT+=("$ROOT/tools/lib/jzlib-1.1.3.jar")
# The JavaScript fallback keeps the historical clientmain name because the
# split-bundle manifest and its parts are named after it. WebAssembly uses the
# production artifact names served by the Space and GitHub Pages.
if [ "$TARGET" = js ]; then
  NAME="$(echo "${ENTRY##*.}" | tr 'A-Z' 'a-z').js"
else
  NAME="minecraft-java-edition-v${MC_VERSION}.wasm"
fi
set +e
time "$JDK/bin/java" -Xss${PORT_STACK:-1g} -Xmx${PORT_HEAP:-3g} -Dport.rules="$ROOT/patches/rules.txt" -Dport.lenientLinkage=${PORT_LENIENT:-true} ${PORT_JAVA_OPTS:-} -cp "build/tools:$TEAVM_CP" PortBuilder "$TARGET" "$ENTRY" "$OUT" "$NAME" \
  "$ROOT/build/classes" "$MC_JAR" "${LIBARR[@]}" "${TEAVM_RT[@]}" 2>&1 | tee "build/$ENTRY.$TARGET.log" | tail -${PORT_LOG_LINES:-60}
BUILD_STATUS=${PIPESTATUS[0]}
set -e

# Keep the full compiler audit visible in Actions logs. The normal build output is
# intentionally compact, but tailing it previously hid the exact patch-match diagnostics.
echo "=== PORT COMPATIBILITY AUDIT ==="
grep '^SEVERE_EXACT' "build/$ENTRY.$TARGET.log" || true
grep -E 'PATCH_RULE_DIAG|PATCH_METHOD_DIAG|PATCH_RULE_MATCH net\.minecraft\.world\.attribute\.EnvironmentAttributeReader|PATCH (BODY|REDIRECT|STUB|ZERO_NATIVE) (java\.io\.Reader|java\.util\.zip\.Inflater|io\.netty\.buffer\.VarHandleByteBufferAccess|io\.netty\.util\.internal\.PlatformDependent0)|classes compiled:|^(LINK|ERROR) ' "build/$ENTRY.$TARGET.log" | tail -n 260 || true
# Every rule for the game's own classes that found its call site: one that is missing here was not applied.
grep -E '^PATCH (REDIRECT net\.minecraft\.|CONSTANT )|^(SAME_FUNCTIONS|SAME_TYPES|SHORT_TABLES|LAZY_TABLES|CLASS_HELPERS) ' "build/$ENTRY.$TARGET.log" | sort | head -n 200 || true
echo "=== END PORT COMPATIBILITY AUDIT ==="
if [ "$BUILD_STATUS" -ne 0 ]; then
  echo "TeaVM build failed with exit code $BUILD_STATUS; matching diagnostics from build/$ENTRY.$TARGET.log:"
  grep -nEi "error|exception|severe|unimplemented|failed|not found|linkage" "build/$ENTRY.$TARGET.log" | tail -n 120 || true
  echo "Last 160 unfiltered build log lines:"
  tail -n 160 "build/$ENTRY.$TARGET.log"
  echo "Reachability traces (up to 60 call-chain lines per target):"
  awk '/^WHY / { show=1; count=0 } show { print; count++; if (count >= 60) show=0 }' "build/$ENTRY.$TARGET.log" || true
fi
exit "$BUILD_STATUS"

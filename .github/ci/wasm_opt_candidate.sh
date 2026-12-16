#!/usr/bin/env bash
# Optimize the TeaVM Wasm GC module with Binaryen for speed and check that V8
# still accepts it. Usage: FLAGS="-O2" wasm_opt_candidate.sh in.wasm out.wasm
#
# Feature set: everything Binaryen knows, minus the proposals browsers do not
# ship (or ship behind flags). Enabling those lets Binaryen emit encodings that
# Chrome's validator rejects, which is how an earlier attempt failed.
set -euo pipefail
IN="$1"; OUT="$2"
mkdir -p "$(dirname "$OUT")" "$RUNNER_TEMP/binaryen"
gh release download -R WebAssembly/binaryen --pattern '*x86_64-linux.tar.gz' --dir "$RUNNER_TEMP/binaryen"
tar xzf "$RUNNER_TEMP"/binaryen/*.tar.gz -C "$RUNNER_TEMP/binaryen"
WO=$(find "$RUNNER_TEMP/binaryen" -name wasm-opt -type f | head -1)
"$WO" --version
HELP=$("$WO" --help)
FEAT="-all"
for f in custom-descriptors strings stack-switching shared-everything fp16 memory64 multimemory relaxed-simd threads \
         relaxed-atomics compact-imports call-indirect-overlong bulk-memory-opt; do
  if grep -q -- "--disable-$f" <<< "$HELP"; then FEAT="$FEAT --disable-$f"; fi
done
echo "features: $FEAT"
echo "flags: $FLAGS"
cat > "$RUNNER_TEMP/validate.mjs" <<'JS'
import fs from 'node:fs';
for (const f of process.argv.slice(2)) {
  const b = fs.readFileSync(f);
  const t = performance.now();
  let ok = false, err = '';
  try { new WebAssembly.Module(b); ok = true; } catch (e) { err = String(e.message || e).slice(0, 600); }
  console.log(`VALIDATE ${f} bytes=${b.length} ok=${ok} compileMs=${(performance.now() - t).toFixed(0)} ${err}`);
  if (!ok) process.exitCode = 1;
}
JS
node --version
node "$RUNNER_TEMP/validate.mjs" "$IN"
start=$(date +%s)
# shellcheck disable=SC2086
/usr/bin/time -v "$WO" $FEAT $FLAGS "$IN" -o "$OUT" 2> "$RUNNER_TEMP/time.txt" || { cat "$RUNNER_TEMP/time.txt" | tail -40; exit 1; }
grep -E "Maximum resident|Elapsed" "$RUNNER_TEMP/time.txt" || true
echo "WASMOPT flags=[$FLAGS] bytes $(wc -c < "$IN") -> $(wc -c < "$OUT") in $(( $(date +%s) - start ))s"
node "$RUNNER_TEMP/validate.mjs" "$OUT"

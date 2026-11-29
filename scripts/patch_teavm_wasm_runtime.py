#!/usr/bin/env python3
"""Apply browser-safe strong-reference fallbacks to TeaVM's staged Wasm-GC runtime."""
from pathlib import Path
import sys

path = Path(sys.argv[1] if len(sys.argv) > 1 else "build/web/minecraft-java-edition-v26.3.wasm-runtime.js")
source = path.read_text(encoding="utf-8")


def apply_once(source: str, label: str, original: str, replacement: str) -> str:
    original_count = source.count(original)
    replacement_count = source.count(replacement)
    if original_count == 1 and replacement_count == 0:
        source = source.replace(original, replacement)
        print(f"Patched TeaVM {label} with strong-reference fallback")
    elif original_count == 0 and replacement_count == 1:
        print(f"TeaVM {label} fallback already present")
    else:
        raise SystemExit(
            f"Expected exactly one original or patched {label} implementation; "
            f"found original={original_count}, patched={replacement_count}"
        )
    return source


# Wasm-GC values are not always valid JavaScript WeakRef targets. Preserve native
# WeakRefs where supported; if either registration or WeakRef construction fails,
# return a dereference cell that strongly retains the Java object. Java-side clear()
# still nulls the reference field; this fallback intentionally skips finalization.
source = apply_once(
    source,
    "createWeakRef",
    "createWeakRef(e,t,n){if(n!==null){r.register(e,{ref:t,queue:n})}return new WeakRef(e)}",
    "createWeakRef(e,t,n){try{if(n!==null){r.register(e,{ref:t,queue:n})}return new WeakRef(e)}catch(o){return {deref:()=>e}}}",
)

# TeaVM also emits a string-specific weak-reference helper. It needs the same
# fallback because Wasm-GC references can fail the host WeakRef target check.
source = apply_once(
    source,
    "createStringWeakRef",
    "createStringWeakRef(e,t){n.register(e,t);return new WeakRef(e)}",
    "createStringWeakRef(e,t){try{n.register(e,t);return new WeakRef(e)}catch(o){return {deref:()=>e}}}",
)

# Zero-delay fiber wake-ups without the 4 ms timer clamp.
#
# Every TeaVM green-thread resume goes through teavmAsync.offer -> setTimeout. A
# timer scheduled from inside a timer callback more than five levels deep is clamped
# to at least 4 ms by every browser, and fibers resume each other in exactly such a
# chain. So each Thread.sleep(0) / Thread.yield() hand-off cost 4 ms of idle thread
# time, which made frequent yielding (the only way background work can share the page
# thread with the render loop) look more expensive than freezing. Offers that are
# already due now go through a MessageChannel, which is never clamped; real delays
# keep using setTimeout. kill() cancels either kind. This is optional: if TeaVM's
# minified runtime changes shape, the build keeps the stock behaviour.
IMMEDIATE_PRELUDE = (
    "(function(){if(globalThis.__mcImmediate||typeof MessageChannel!==\"function\")return;"
    "var seq=0,pending=new Map(),ch=new MessageChannel();"
    "ch.port1.onmessage=function(ev){var f=pending.get(ev.data);if(f){pending.delete(ev.data);f()}};"
    "globalThis.__mcImmediate={post:function(f){var id=-(++seq);pending.set(id,f);ch.port2.postMessage(id);return id},"
    "cancel:function(id){pending.delete(id)},size:function(){return pending.size}}})();"
)
OFFER_ORIGINAL = (
    "offer(e,t,n){const r=Math.max(0,n-Date.now());return setTimeout(()=>{t(e)},r)},"
    "kill(e){clearTimeout(e)}"
)
OFFER_PATCHED = (
    "offer(e,t,n){const r=Math.max(0,n-Date.now());"
    "if(r<=0&&globalThis.__mcImmediate){return globalThis.__mcImmediate.post(()=>{t(e)})}"
    "return setTimeout(()=>{t(e)},r)},"
    "kill(e){if(typeof e===\"number\"&&e<0&&globalThis.__mcImmediate){globalThis.__mcImmediate.cancel(e)}"
    "else{clearTimeout(e)}}"
)
if source.count(OFFER_PATCHED) == 1:
    print("TeaVM zero-delay offer patch already present")
elif source.count(OFFER_ORIGINAL) == 1:
    source = source.replace(OFFER_ORIGINAL, OFFER_PATCHED)
    strict = '"use strict";'
    if source.startswith(strict):
        source = strict + IMMEDIATE_PRELUDE + source[len(strict):]
    else:
        source = IMMEDIATE_PRELUDE + source
    print("Patched TeaVM teavmAsync.offer: zero-delay wake-ups use a MessageChannel")
else:
    print("WARNING: TeaVM teavmAsync.offer not found in the expected form; zero-delay patch skipped")

path.write_text(source, encoding="utf-8")
print(f"Verified idempotent TeaVM WeakReference compatibility patch: {path}")

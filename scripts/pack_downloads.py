#!/usr/bin/env python3
"""Write the gzip downloads the page prefers (see web/native/download.js).

    python3 scripts/pack_downloads.py <play.html> <module.wasm> <assets.bin> <out-dir> [level] [--split <main.wasm> <packages>]

Creates <out-dir>/packed/<hash>.wasm.gz, <hash>.assets.gz and <build>.json, where <build> is
MC_BUILD from play.html and <hash> comes from the unpacked bytes: an archive that did not change
keeps its name, and players keep their copy of it. --split adds the same module as split by
tools/wasmsplit, which iPhones and iPads load instead (web/native/split.js).
"""
import gzip
import hashlib
import json
import re
import shutil
import sys
from pathlib import Path


def pack(source: Path, out: Path, suffix: str, level: int) -> dict:
    digest = hashlib.sha256()
    with source.open("rb") as file:
        for block in iter(lambda: file.read(1 << 20), b""):
            digest.update(block)
    target = out / f"{digest.hexdigest()[:20]}.{suffix}.gz"
    # No file name and no time in the header: the same input always gives the same bytes.
    with source.open("rb") as raw, target.open("wb") as file:
        with gzip.GzipFile(filename="", mode="wb", fileobj=file, compresslevel=level, mtime=0) as packed:
            shutil.copyfileobj(raw, packed, 1 << 20)
    entry = {"path": f"packed/{target.name}", "size": target.stat().st_size, "raw": source.stat().st_size}
    print(f"{source.name}: {entry['raw']:,} -> {entry['size']:,} bytes ({entry['size'] / entry['raw']:.0%}) {target.name}")
    return entry


def main() -> int:
    args, split = sys.argv[1:], None
    if "--split" in args:
        at = args.index("--split")
        split, args = args[at + 1:at + 3], args[:at] + args[at + 3:]
    if len(args) not in (4, 5) or split is not None and len(split) != 2:
        print(__doc__, file=sys.stderr)
        return 2
    page, wasm, assets, root = (Path(arg) for arg in args[:4])
    level = int(args[4]) if len(args) == 5 else 9
    build = re.search(r"const MC_BUILD = '([A-Za-z0-9._-]+)'", page.read_text(encoding="utf-8"))
    if not build:
        raise SystemExit(f"no MC_BUILD in {page}")
    out = root / "packed"
    out.mkdir(parents=True, exist_ok=True)
    manifest = {
        "build": build.group(1),
        "wasm": pack(wasm, out, "wasm", level),
        "assets": pack(assets, out, "assets", level),
    }
    if split:
        manifest["split"] = {"wasm": pack(Path(split[0]), out, "wasm", level), "code": pack(Path(split[1]), out, "code", level)}
    (out / f"{build.group(1)}.json").write_text(json.dumps(manifest, indent=1) + "\n", encoding="utf-8")
    print(f"wrote {out / (build.group(1) + '.json')}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

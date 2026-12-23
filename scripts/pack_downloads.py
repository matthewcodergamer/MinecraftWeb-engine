#!/usr/bin/env python3
"""Write the gzip downloads the page prefers (see web/native/download.js).

    python3 scripts/pack_downloads.py <play.html> <module.wasm> <assets.bin> <out-dir> [level]

Creates <out-dir>/packed/<hash>.wasm.gz, <hash>.assets.gz and <build>.json, where <build> is
MC_BUILD from play.html and <hash> comes from the unpacked bytes: an archive that did not change
keeps its name, and players keep their copy of it.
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
    if len(sys.argv) not in (5, 6):
        print(__doc__, file=sys.stderr)
        return 2
    page, wasm, assets, root = (Path(arg) for arg in sys.argv[1:5])
    level = int(sys.argv[5]) if len(sys.argv) == 6 else 9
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
    (out / f"{build.group(1)}.json").write_text(json.dumps(manifest, indent=1) + "\n", encoding="utf-8")
    print(f"wrote {out / (build.group(1) + '.json')}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

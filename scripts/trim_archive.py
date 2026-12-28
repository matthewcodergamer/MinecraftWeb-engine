#!/usr/bin/env python3
"""Drop what the game never reads from a packed MCRS archive, and add what it lacks.

    python3 scripts/trim_archive.py <archive.bin> [--also <archive of the build>]

A deployment starts from the archive the site already serves: that one has the languages and sounds
of a full installation, the one a CI build packs has only the jar. It was packed before
pack_resources.py left out ICU's tables for other languages, so they go here. Files the build packed
and the archive does not have are added, so a new build never misses one.
"""
from __future__ import annotations

import argparse
import json
import struct
from pathlib import Path

from pack_resources import icu_unused
from patch_panorama import MAGIC, read_archive


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--also", type=Path, help="archive of the build that is being deployed")
    args = parser.parse_args()

    index, data = read_archive(args.archive)
    before = args.archive.stat().st_size
    files = {name: data[at:at + size] for name, (at, size) in index.items() if not icu_unused(name)}
    dropped = len(index) - len(files)

    added = []
    if args.also:
        build_index, build_data = read_archive(args.also)
        added = [name for name in build_index if name not in files]
        for name in added:
            at, size = build_index[name]
            files[name] = build_data[at:at + size]

    out = bytearray()
    new_index = {}
    for name, blob in files.items():
        new_index[name] = [len(out), len(blob)]
        out.extend(blob)
    head = json.dumps(new_index, separators=(",", ":"), sort_keys=True).encode("utf-8")
    temp = args.archive.with_name(args.archive.name + ".trim-tmp")
    with temp.open("wb") as output:
        output.write(MAGIC + struct.pack("<I", len(head)) + head)
        output.write(out)
    temp.replace(args.archive)
    print(f"{args.archive.name}: {before:,} -> {args.archive.stat().st_size:,} bytes; "
          f"{dropped:,} files dropped, {len(added):,} added, {len(files):,} left")
    for name in added[:20]:
        print(f"  added {name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

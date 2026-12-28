#!/usr/bin/env python3
"""Bytes in a Chrome .heapsnapshot by class, and by the game class that holds them.

usage: heap_by_class.py file.heapsnapshot [rows]

HEAPCLASS lines: self size summed by node name. HEAPOWNER lines: every object's self size credited
to the nearest object of a game or library class on its shortest path from the GC roots, so arrays,
strings and hash nodes count for whoever keeps them. HEAPBUFFER lines: the large plain buffers.
HEAPSAFARI lines: about what the Java objects take in Safari, where a reference has 8 bytes instead of 4,
the header 16 instead of 8, and sizes go up in steps of 16; "held by" is the same credited to the owner.
"""
import json
import mmap
import re
import sys

import numpy as np


def ints(mm, start):
    """Parses the [ ... ] integer array that starts at byte `start`; returns (array, end)."""
    end = mm.find(b"]", start)
    return np.fromstring(mm[start + 1:end].decode("ascii"), dtype=np.int64, sep=","), end


def main():
    path = sys.argv[1]
    rows = int(sys.argv[2]) if len(sys.argv) > 2 else 60
    with open(path, "rb") as f:
        mm = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)
        n_at = mm.find(b'"nodes":[')
        meta = json.loads(mm[mm.find(b'"meta":') + 7:mm.find(b"},\"node_count\"", 0, n_at) + 1]) \
            if mm.find(b'},"node_count"', 0, n_at) > 0 else None
        nf = meta["node_fields"] if meta else ["type", "name", "id", "self_size", "edge_count", "detachedness"]
        ef = meta["edge_fields"] if meta else ["type", "name_or_index", "to_node"]
        nodes, end = ints(mm, n_at + 8)
        e_at = mm.find(b'"edges":[', end)
        edges, end = ints(mm, e_at + 8)
        s_at = mm.rfind(b'"strings":[')
        strings = json.loads(mm[s_at + 10:mm.rfind(b"]") + 1])
    nodes = nodes.reshape(-1, len(nf))
    edges = edges.reshape(-1, len(ef))
    name = nodes[:, nf.index("name")]
    size = nodes[:, nf.index("self_size")]
    count = nodes[:, nf.index("edge_count")]
    to = edges[:, ef.index("to_node")] // len(nf)
    n = len(nodes)
    print("HEAPCLASS total {:.1f} MB in {:,} objects, {:,} edges".format(size.sum() / 1048576, n, len(edges)))
    by = np.bincount(name, weights=size, minlength=len(strings))
    num = np.bincount(name, minlength=len(strings))
    for i in np.argsort(-by)[:rows]:
        print("HEAPCLASS {:8.1f} MB {:>10,}  {}".format(by[i] / 1048576, int(num[i]), strings[i][:110]))
    first = np.zeros(n + 1, dtype=np.int64)
    np.cumsum(count, out=first[1:])
    # One edge leads to the type; the others are references to something other than null.
    java = np.array([s.endswith("(wasm)") for s in strings])[name]
    safari = np.where(java, 16 + np.maximum(size - 8, 0) + 4 * np.maximum(count - 1, 0), 0)
    safari = np.where(java, (safari + 15) // 16 * 16, 0)
    safari = np.where(safari > 80, safari * 11 // 10, safari)
    print("HEAPSAFARI {:,} Java objects: {:.1f} MB here, about {:.1f} MB in Safari".format(int(java.sum()), size[java].sum() / 1048576, safari.sum() / 1048576))
    sb = np.bincount(name, weights=safari, minlength=len(strings))
    for i in np.argsort(-sb)[:rows]:
        print("HEAPSAFARI {:8.1f} MB {:>10,}  {}".format(sb[i] / 1048576, int(num[i]), strings[i][:110]))
    owner_name = np.array([bool(re.search(r"(?:^|[ $])(?:net|com|io|it|mcport|org)[.]", s[:200])) for s in strings])
    parent = np.full(n, -1, dtype=np.int64)
    parent[0] = 0
    order = [np.array([0])]
    frontier = order[0]
    while len(frontier):
        starts, cnt = first[frontier], count[frontier]
        total = int(cnt.sum())
        if not total:
            break
        idx = np.repeat(starts - np.concatenate(([0], np.cumsum(cnt)[:-1])), cnt) + np.arange(total)
        src = np.repeat(frontier, cnt)
        dst = to[idx]
        fresh = parent[dst] < 0
        dst, src = dst[fresh], src[fresh]
        uniq, at = np.unique(dst, return_index=True)
        parent[uniq] = src[at]
        frontier = uniq
        order.append(frontier)
    owner = np.full(n, -1, dtype=np.int64)
    for level in order:
        own = owner_name[name[level]]
        owner[level] = np.where(own, name[level], owner[parent[level]])
    ok = owner >= 0
    ob = np.bincount(owner[ok], weights=size[ok], minlength=len(strings))
    print("HEAPOWNER no game owner {:.1f} MB; unreachable {:.1f} MB".format(
        size[(owner < 0) & (parent >= 0)].sum() / 1048576, size[parent < 0].sum() / 1048576))
    for i in np.argsort(-ob)[:rows]:
        print("HEAPOWNER {:8.1f} MB  {}".format(ob[i] / 1048576, strings[i][:120]))
    so = np.bincount(owner[ok], weights=safari[ok], minlength=len(strings))
    for i in np.argsort(-so)[:rows]:
        print("HEAPSAFARI {:8.1f} MB held by {}".format(so[i] / 1048576, strings[i][:110]))
    # The large plain buffers, each with what leads to it: JavaScript objects have no game class.
    kinds = [i for i, s in enumerate(strings) if s in ("system / JSArrayBufferData", "system / ExternalStringData")]
    big = np.flatnonzero(np.isin(name, kinds) & (size > 256 * 1024))
    print("HEAPBUFFER {} buffers over 256 KB, {:.1f} MB of {:.1f} MB".format(
        len(big), size[big].sum() / 1048576, sum(by[i] for i in kinds) / 1048576))
    for i in big[np.argsort(-size[big])][:60]:
        chain, at = [], parent[i]
        while at > 0 and len(chain) < 9:
            chain.append(strings[name[at]][:40])
            at = parent[at]
        print("HEAPBUFFER {:8.2f} MB  {}".format(size[i] / 1048576, " < ".join(chain)))


if __name__ == "__main__":
    main()

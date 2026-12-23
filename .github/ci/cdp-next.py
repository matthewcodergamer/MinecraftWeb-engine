#!/usr/bin/env python3
"""Drive headless Chrome over the DevTools Protocol (no third-party deps).

usage: cdp.py <url> [--until-js EXPR] [--timeout SEC] [--screenshot out.png] [--eval EXPR]...

Streams console output with real (wall-clock) timestamps, waits until EXPR is truthy in the
page, optionally evaluates expressions and saves a screenshot. Exit code 0 if the condition
was met, 1 on timeout.
"""
import argparse
import base64
import gzip
import re
import json
import shlex
import math
import os
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time
import urllib.request
import zlib

CHROME = os.environ.get("CHROME", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")


def split_actions(raw):
    """Split a --actions string on top-level semicolons only.

    JavaScript wait expressions contain semicolons inside function bodies, so
    a plain str.split(";") turns one wait into several bogus actions. Track
    quotes and bracket depth so the separators inside a JS expression survive.
    """
    out, buf, depth, quote, escape = [], [], 0, None, False
    for ch in raw:
        if quote:
            buf.append(ch)
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == quote:
                quote = None
            continue
        if ch in "\"'`":
            quote = ch
            buf.append(ch)
        elif ch in "([{":
            depth += 1
            buf.append(ch)
        elif ch in ")]}":
            depth = max(0, depth - 1)
            buf.append(ch)
        elif ch == ";" and depth == 0:
            out.append("".join(buf))
            buf = []
        else:
            buf.append(ch)
    if buf:
        out.append("".join(buf))
    return [s.strip() for s in out if s.strip()]


class WS:
    def __init__(self, url):
        assert url.startswith("ws://")
        host_port, path = url[5:].split("/", 1)
        host, port = host_port.split(":")
        self.sock = socket.create_connection((host, int(port)))
        key = base64.b64encode(os.urandom(16)).decode()
        req = (f"GET /{path} HTTP/1.1\r\nHost: {host_port}\r\nUpgrade: websocket\r\n"
               f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n")
        self.sock.sendall(req.encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            buf += self.sock.recv(4096)
        self.rest = buf.split(b"\r\n\r\n", 1)[1]
        self.next_id = 0

    def _recv_exact(self, n):
        while len(self.rest) < n:
            chunk = self.sock.recv(1 << 20)
            if not chunk:
                raise EOFError
            self.rest += chunk
        out, self.rest = self.rest[:n], self.rest[n:]
        return out

    def send(self, obj):
        data = json.dumps(obj).encode()
        hdr = bytearray([0x81])
        n = len(data)
        if n < 126:
            hdr.append(0x80 | n)
        elif n < 65536:
            hdr.append(0x80 | 126)
            hdr += struct.pack(">H", n)
        else:
            hdr.append(0x80 | 127)
            hdr += struct.pack(">Q", n)
        mask = os.urandom(4)
        hdr += mask
        self.sock.sendall(bytes(hdr) + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def recv(self, timeout=None):
        self.sock.settimeout(timeout)
        try:
            payload = b""
            while True:
                b1, b2 = self._recv_exact(2)
                n = b2 & 0x7F
                if n == 126:
                    n = struct.unpack(">H", self._recv_exact(2))[0]
                elif n == 127:
                    n = struct.unpack(">Q", self._recv_exact(8))[0]
                payload += self._recv_exact(n)
                if b1 & 0x80:
                    break
            return json.loads(payload)
        except socket.timeout:
            return None
        finally:
            self.sock.settimeout(None)

    def call(self, method, params=None, pump=None, timeout_sec=10, session=None):
        self.next_id += 1
        mid = self.next_id
        message = {"id": mid, "method": method, "params": params or {}}
        if session:
            message["sessionId"] = session
        self.send(message)
        # A socket timeout only bounds each individual read. A steady stream of
        # console/heartbeat events would otherwise keep resetting it and let a
        # command that never replies block the whole run forever.
        deadline = time.time() + timeout_sec
        while True:
            remaining = deadline - time.time()
            if remaining <= 0:
                raise TimeoutError(method)
            msg = self.recv(remaining)
            if msg is None:
                raise TimeoutError(method)
            if msg.get("id") == mid:
                return msg
            if pump:
                pump(msg)


def png_has_visible_pixels(data):
    """True when a PNG contains at least one non-transparent pixel.

    Page.captureScreenshot returns a fully transparent image when the only
    visible content lives in the Java iframe (Chrome's software compositor does
    not include that frame in this configuration). Decode cheaply enough to
    tell the difference instead of silently shipping an empty artifact.
    """
    try:
        if not data or data[:8] != b"\x89PNG\r\n\x1a\n":
            return bool(data)
        pos = 8
        width = height = bit_depth = color_type = 0
        idat = bytearray()
        while pos + 8 <= len(data):
            length = struct.unpack(">I", data[pos:pos + 4])[0]
            ctype = data[pos + 4:pos + 8]
            body = data[pos + 8:pos + 8 + length]
            pos += 12 + length
            if ctype == b"IHDR":
                width, height, bit_depth, color_type = struct.unpack(">IIBB", body[:10])
            elif ctype == b"IDAT":
                idat += body
            elif ctype == b"IEND":
                break
        # Unknown layouts are treated as visible so a real capture is never
        # discarded just because it cannot be decoded here.
        if not width or not height or bit_depth != 8 or color_type not in (4, 6):
            return True
        channels = 4 if color_type == 6 else 2
        stride = width * channels
        raw = zlib.decompress(bytes(idat))
        if len(raw) < height * (stride + 1):
            return True
        prev = bytearray(stride)
        p = 0
        for _ in range(height):
            filt = raw[p]
            p += 1
            line = bytearray(raw[p:p + stride])
            p += stride
            for i in range(stride):
                a = line[i - channels] if i >= channels else 0
                b = prev[i]
                c = prev[i - channels] if i >= channels else 0
                if filt == 1:
                    line[i] = (line[i] + a) & 255
                elif filt == 2:
                    line[i] = (line[i] + b) & 255
                elif filt == 3:
                    line[i] = (line[i] + ((a + b) >> 1)) & 255
                elif filt == 4:
                    pa = abs(b - c)
                    pb = abs(a - c)
                    pc = abs(a + b - 2 * c)
                    pred = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                    line[i] = (line[i] + pred) & 255
            for i in range(channels - 1, stride, channels):
                if line[i] > 8:
                    return True
            prev = line
        return False
    except Exception:
        return True


def _profile_label(node):
    frame = node.get("callFrame") or {}
    name = frame.get("functionName") or "(anonymous)"
    url = frame.get("url") or ""
    line = int(frame.get("lineNumber", -1)) + 1
    short_url = url.rsplit("/", 1)[-1] if url else ""
    return name + (" ({}:{})".format(short_url, line) if short_url else "")


def summarize_cpu_profile(profile, top=35):
    """Print the hottest self and inclusive frames from a Chrome CPU profile.

    Self time finds the leaf doing the work (a Wasm helper, JSON.parse, a
    bridge call); inclusive time finds the Java frame or game phase that owns
    it. Wasm GC builds carry a name section, so most leaf names are real Java
    methods rather than wasm-function indices.
    """
    nodes = profile.get("nodes") or []
    by_id = {int(n.get("id")): n for n in nodes}
    parent = {}
    for node in nodes:
        for child in node.get("children") or []:
            parent[int(child)] = int(node.get("id"))
    self_hits = {}
    inclusive_us = {}
    samples = profile.get("samples") or []
    deltas = profile.get("timeDeltas") or []
    if samples:
        for index, node_id in enumerate(samples):
            node_id = int(node_id)
            delta = int(deltas[index]) if index < len(deltas) else 1000
            delta = max(0, delta)
            seen = set()
            while node_id in by_id and node_id not in seen:
                seen.add(node_id)
                inclusive_us[node_id] = inclusive_us.get(node_id, 0) + delta
                node_id = parent.get(node_id, 0)
            leaf = int(samples[index])
            self_hits[leaf] = self_hits.get(leaf, 0) + 1
    else:
        for node in nodes:
            hits = int(node.get("hitCount") or 0)
            if hits:
                self_hits[int(node.get("id"))] = hits
    total = sum(self_hits.values())
    if not total:
        print("PROFILE: no samples were recorded", flush=True)
        return
    sampled_ms = sum(inclusive_us.get(int(n.get("id")), 0) for n in nodes
                     if int(n.get("id")) not in parent) / 1000.0
    print("PROFILE: {} self samples across {} frames, {:.1f}ms on the main thread"
          .format(total, len(nodes), sampled_ms), flush=True)
    self_buckets = {}
    for node_id, hits in self_hits.items():
        node = by_id.get(node_id)
        if node:
            self_buckets[_profile_label(node)] = self_buckets.get(_profile_label(node), 0) + hits
    print("PROFILE self-time:", flush=True)
    for label, hits in sorted(self_buckets.items(), key=lambda item: item[1], reverse=True)[:top]:
        print("PROFILE {:5.1f}% {:6d}  {}".format(100.0 * hits / total, hits, label), flush=True)
    if inclusive_us:
        print("PROFILE inclusive (top-level phases first):", flush=True)
        roots = [n for n in nodes if int(n.get("id")) not in parent]
        ranked = sorted(inclusive_us.items(), key=lambda item: item[1], reverse=True)
        for node_id, micros in ranked[:top]:
            node = by_id.get(node_id)
            if not node:
                continue
            label = _profile_label(node)
            if node_id in [int(r.get("id")) for r in roots]:
                label = "[root] " + label
            print("PROFILE {:5.1f}% {:8.0f}ms  {}".format(
                100.0 * micros / max(1, sum(inclusive_us.get(int(r.get("id")), 0) for r in roots)),
                micros / 1000.0, label), flush=True)
        print_profile_tree(nodes, by_id, parent, inclusive_us)


def summarize_callers(profile, top=30, depth=7, chains=4):
    """Bottom-up view: for the functions with the most self time, the call chains that reach them.

    The inclusive tree shows phases; this shows who pays for a hot leaf (which entity
    tick calls a biome lookup, which packet handler throws), so a fix can go where
    the time is spent instead of where it is reported.
    """
    nodes = profile.get("nodes") or []
    by_id = {int(n.get("id")): n for n in nodes}
    parent = {}
    for node in nodes:
        for child in node.get("children") or []:
            parent[int(child)] = int(node.get("id"))
    samples = profile.get("samples") or []
    if not samples:
        return
    self_by_name, chains_by_name = {}, {}
    for node_id in samples:
        node_id = int(node_id)
        node = by_id.get(node_id)
        if not node:
            continue
        name = _profile_label(node)
        self_by_name[name] = self_by_name.get(name, 0) + 1
        chain, cur, seen = [], parent.get(node_id, 0), set()
        while cur in by_id and cur not in seen and len(chain) < depth:
            seen.add(cur)
            label = _profile_label(by_id[cur])
            label = label.split(" (")[0]
            # TeaVM fiber wrappers (X::run@caller_2) only repeat the frame below them
            if "@caller" not in label and (not chain or chain[-1] != label):
                chain.append(label)
            cur = parent.get(cur, 0)
        key = " < ".join(chain)
        bucket = chains_by_name.setdefault(name, {})
        bucket[key] = bucket.get(key, 0) + 1
    total = len(samples)
    print("PROFILE-CALLERS (self samples of each hot function, by calling chain):", flush=True)
    for name, hits in sorted(self_by_name.items(), key=lambda item: item[1], reverse=True)[:top]:
        print("PROFILE-CALLERS {:5.1f}% {}".format(100.0 * hits / total, name.split(" (")[0]), flush=True)
        for key, n in sorted(chains_by_name[name].items(), key=lambda item: item[1], reverse=True)[:chains]:
            print("PROFILE-CALLERS        {:5.1f}%   < {}".format(100.0 * n / total, key[:400]), flush=True)


def summarize_inclusive_by_name(profile, top=60):
    """Inclusive time per function name, each name counted once per sample.

    Deep call chains (world generation, spawn search) sit far below any fixed
    tree depth; this ranks every function by the share of samples it is on
    the stack for, so the owner of a slow phase shows up by name.
    """
    nodes = profile.get("nodes") or []
    by_id = {int(n.get("id")): n for n in nodes}
    parent = {}
    for node in nodes:
        for child in node.get("children") or []:
            parent[int(child)] = int(node.get("id"))
    samples = profile.get("samples") or []
    deltas = profile.get("timeDeltas") or []
    totals, grand = {}, 0
    for index, node_id in enumerate(samples):
        delta = max(0, int(deltas[index]) if index < len(deltas) else 1000)
        grand += delta
        names, node_id, seen = set(), int(node_id), set()
        while node_id in by_id and node_id not in seen:
            seen.add(node_id)
            names.add(_profile_label(by_id[node_id]))
            node_id = parent.get(node_id, 0)
        for name in names:
            totals[name] = totals.get(name, 0) + delta
    if not grand:
        return
    print("PROFILE-NAME inclusive by function ({:.1f}s sampled):".format(grand / 1e6), flush=True)
    for name, micros in sorted(totals.items(), key=lambda item: item[1], reverse=True)[:top]:
        print("PROFILE-NAME {:5.1f}% {:8.0f}ms  {}".format(100.0 * micros / grand, micros / 1000.0, name),
              flush=True)


GAP_NOISE = re.compile(r"^\((root|anonymous|program|idle|garbage)|js-to-wasm|wasm-to-js|TeaVM|org\.teavm\.runtime|@caller|"
                       r"^java\.lang\.Thread|ForkJoin|\$lambda\$|CompletableFuture|wasm-runtime\.js|\$exported\$|^finish$|onmessage")


def summarize_gaps(profile, marks, top=60):
    """What the page did during its longest gaps between two presented frames.

    marks holds page times (ms): present = presented frames, fence = polls that found the GPU not done
    yet, pipe = [start, ms] of createPipeline calls, stall = [at, ms] when a separate idle thread did
    not run either (the machine itself was busy or paused), visible = when the world appeared, cal = when
    mwCalibrate started, which ties the profile's clock to the page's.
    """
    nodes = profile.get("nodes") or []
    by_id = {int(n["id"]): n for n in nodes}
    parent = {int(c): int(n["id"]) for n in nodes for c in n.get("children") or []}
    names = {i: (n.get("callFrame") or {}).get("functionName") or "(anonymous)" for i, n in by_id.items()}
    at, times = 0, []
    for delta in profile.get("timeDeltas") or []:
        at += delta
        times.append(at / 1000.0)
    samples = [int(s) for s in profile.get("samples") or []]
    cal = next((t for t, s in zip(times, samples) if names.get(s) == "mwCalibrate"), None)
    if cal is None:
        print("GAPS: no calibration sample", flush=True)
        return
    shift = marks["cal"] - cal
    times = [t + shift for t in times]
    present = marks["present"]
    visible = marks.get("visible") or present[0]
    gaps = sorted(((b - a, a, b) for a, b in zip(present, present[1:]) if a >= visible), reverse=True)
    print("GAPS after the world is visible: {} frames, over100={} over50={} (time asleep on the GPU, stalls of the "
          "whole machine and work per gap below)".format(len(gaps), sum(g[0] > 100 for g in gaps),
                                                          sum(g[0] > 50 for g in gaps)), flush=True)
    total = {}
    for index, (length, a, b) in enumerate(g for g in gaps if g[0] > 50):
        idle, gc, leafs, incl = 0.0, 0.0, {}, {}
        previous = None
        for t, s in zip(times, samples):
            if t < a:
                previous = t
                continue
            if t > b:
                break
            d = t - (previous if previous is not None and previous > a else a)
            previous = t
            leaf = names.get(s, "?")
            if leaf == "(idle)":
                idle += d
                continue
            if leaf == "(garbage collector)":
                gc += d
            leafs[leaf] = leafs.get(leaf, 0) + d
            seen, cur = set(), s
            while cur in by_id:
                n = names[cur]
                if n not in seen and not GAP_NOISE.search(n):
                    seen.add(n)
                    incl[n] = incl.get(n, 0) + d
                cur = parent.get(cur, 0)
        for n, d in incl.items():
            total[n] = total.get(n, 0) + d
        if index >= top:
            continue
        polls = [t for t in marks["fence"] if a <= t <= b]
        waited = sum(min(y - x, 12) for x, y in zip(polls, polls[1:]))
        pipes = [p for p in marks["pipe"] if a <= p[0] <= b]
        stalls = [s for s in marks["stall"] if a - 5 <= s[0] <= b + 5]
        print("GAP {:4.0f} ms at {:5.1f}s: idle={:.0f} gpuWait={:.0f} gc={:.0f} pipelines={}({:.0f}ms) machineStall={:.0f}".format(
            length, (a - visible) / 1000, idle, waited, gc, len(pipes), sum(p[1] for p in pipes), sum(s[1] for s in stalls)), flush=True)
        made = {}
        for t, kind, amount in marks.get("gpu") or []:
            if kind == "done" and t <= b and t + amount >= a:
                made["submit done after"] = max(made.get("submit done after", 0), round(amount))
            elif a <= t <= b and kind != "done":
                n, sum_, most = made.get(kind) or (0, 0, 0)
                made[kind] = (n + 1, sum_ + amount, max(most, amount))
        print("GAP      gpu: " + "; ".join(k + (" {}ms".format(v) if isinstance(v, int) else " {}x {:.0f} KiB (largest {:.0f})".format(
            v[0], v[1] / 1024, v[2] / 1024)) for k, v in made.items()), flush=True)
        if index >= 24:
            continue
        print("GAP      in: " + "; ".join("{} {:.0f}".format(n.split(".")[-1], d)
              for n, d in sorted(incl.items(), key=lambda x: -x[1])[:14]), flush=True)
        print("GAP      self: " + "; ".join("{} {:.0f}".format(n.split(".")[-1], d)
              for n, d in sorted(leafs.items(), key=lambda x: -x[1])[:7]), flush=True)
    print("GAPS over 50 ms, all together:", flush=True)
    for n, d in sorted(total.items(), key=lambda x: -x[1])[:60]:
        print("GAPSUM {:7.0f} ms  {}".format(d, n), flush=True)


def summarize_heap_sample(profile, top=45):
    """Live bytes per allocating function from a sampling heap profile.

    Self = bytes allocated directly in that function and still alive when the
    sample stopped; inclusive = bytes allocated anywhere below it (each name
    counted once per path), which names the Java phase that owns the memory.
    """
    selfs, incl, total = {}, {}, 0

    def walk(node, names):
        nonlocal total
        frame = node.get("callFrame") or {}
        name = frame.get("functionName") or "(anonymous)"
        url = (frame.get("url") or "").rsplit("/", 1)[-1]
        label = name + (" ({})".format(url) if url and not url[0].isdigit() else "")
        size = int(node.get("selfSize") or 0)
        total += size
        selfs[label] = selfs.get(label, 0) + size
        path = names | {label}
        for n in path:
            incl[n] = incl.get(n, 0) + size
        for child in node.get("children") or []:
            walk(child, path)

    head = profile.get("head")
    if not head:
        print("HEAP: empty sample", flush=True)
        return
    import sys
    sys.setrecursionlimit(max(10000, sys.getrecursionlimit()))
    walk(head, frozenset())
    print("HEAP live sampled {:.1f} MB".format(total / 1048576.0), flush=True)
    for label, size in sorted(selfs.items(), key=lambda item: item[1], reverse=True)[:top]:
        print("HEAP self {:7.1f} MB {:5.1f}%  {}".format(size / 1048576.0, 100.0 * size / max(1, total), label),
              flush=True)
    for label, size in sorted(incl.items(), key=lambda item: item[1], reverse=True)[:top * 2]:
        print("HEAP incl {:7.1f} MB {:5.1f}%  {}".format(size / 1048576.0, 100.0 * size / max(1, total), label),
              flush=True)


def print_profile_tree(nodes, by_id, parent, inclusive_us,
                       anchors=(("org.teavm.runtime.Fiber::start_0", 6),
                                ("net.minecraft.client.Minecraft::runTick", 9),
                                ("net.minecraft.server.MinecraftServer::tickChildren", 9)),
                       min_pct=0.4):
    """Top-down tree under the game's main phases, merged by function name.

    The flat inclusive list says a phase is hot; the tree says which of its
    callees owns the time (client tick vs. rendering vs. server entities).
    """
    children = {}
    for node in nodes:
        children[int(node.get("id"))] = [int(c) for c in (node.get("children") or [])]
    total = sum(inclusive_us.get(int(n.get("id")), 0) for n in nodes if int(n.get("id")) not in parent)
    if not total:
        return

    def label(node_id):
        return _profile_label(by_id[node_id]).split(" (")[0]

    def walk(ids, depth, prefix, max_depth):
        merged = {}
        for node_id in ids:
            for child in children.get(node_id, ()):
                merged.setdefault(label(child), []).append(child)
        ranked = sorted(merged.items(), key=lambda kv: sum(inclusive_us.get(c, 0) for c in kv[1]), reverse=True)
        for name, group in ranked:
            micros = sum(inclusive_us.get(c, 0) for c in group)
            pct = 100.0 * micros / total
            if pct < min_pct:
                break
            print("PROFILE-TREE {:5.1f}% {}{}".format(pct, prefix, name), flush=True)
            if depth < max_depth:
                walk(group, depth + 1, prefix + "  ", max_depth)

    for anchor, max_depth in anchors:
        tops = []
        for node in nodes:
            node_id = int(node.get("id"))
            if label(node_id) != anchor:
                continue
            up, nested = parent.get(node_id), False
            while up is not None:
                if label(up) == anchor:
                    nested = True
                    break
                up = parent.get(up)
            if not nested:
                tops.append(node_id)
        if not tops:
            continue
        micros = sum(inclusive_us.get(t, 0) for t in tops)
        print("PROFILE-TREE {:5.1f}% {}".format(100.0 * micros / total, anchor), flush=True)
        walk(tops, 1, "  ", max_depth)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("url")
    ap.add_argument("--until-js", default="window.__mc && /complete|failed/.test(window.__mc.stage)")
    ap.add_argument("--timeout", type=float, default=600)
    ap.add_argument("--screenshot")
    ap.add_argument("--eval", action="append", default=[])
    ap.add_argument("--screencast", default="",
                    help="Directory: record the whole page (HTML loader included) as CDP screencast JPEG "
                         "frames with wall-clock timestamps (frames.txt) from before navigation until "
                         "a castoff action or caststop shot step")
    ap.add_argument("--preload-js", help="JavaScript evaluated in every new document before page scripts")
    ap.add_argument("--assert-js", action="append", default=[], help="JavaScript expression that must be truthy after the wait condition")
    ap.add_argument("--viewport", help="emulate a CSS viewport, e.g. 414x896")
    ap.add_argument("--dpr", type=float, default=2.0, help="device scale factor for --viewport")
    ap.add_argument("--touch", action="store_true",
                    help="with --viewport: emulate an iPhone's touch screen and user agent")
    ap.add_argument("--pad-check", action="store_true",
                    help="after the soak, play with a simulated Xbox controller and report what it did")
    ap.add_argument("--touch-check", action="store_true",
                    help="after the soak, play with the on-screen touch controls and report what they did")
    ap.add_argument("--gpu", action="store_true", help="use the real GPU instead of SwiftShader")
    ap.add_argument("--quiet", action="store_true", help="do not stream console output")
    ap.add_argument("--state-every", type=float, default=15.0,
                    help="log a compact page/Java state snapshot every N seconds (0 disables)")
    ap.add_argument("--actions", default="",
                    help="semicolon-separated UI actions executed before the wait condition: "
                         "click=Label[@ScreenSubstring]; cycle=LabelPrefix|TargetSubstring; shot=path.png")
    ap.add_argument("--actions-timeout", type=float, default=1500.0,
                    help="maximum seconds to finish all --actions (default 1500)")
    ap.add_argument("--action-settle", type=float, default=0.8,
                    help="seconds to wait after a click before the next action (default 0.8)")
    ap.add_argument("--soak-seconds", type=float, default=0.0,
                    help="after the wait condition and assertions, keep the page alive for N seconds "
                         "while sampling FPS and memory to catch Chrome 'Aw Snap' renderer crashes")
    ap.add_argument("--fps-window", type=float, default=5.0,
                    help="seconds per FPS sample during --soak-seconds (default 5)")
    ap.add_argument("--min-fps", type=float, default=0.0,
                    help="fail if every soak FPS sample is below this value (0 disables; use on real GPUs)")
    ap.add_argument("--soak-screenshot", default="build/soak_end.png",
                    help="screenshot captured at the end of the soak (default build/soak_end.png)")
    ap.add_argument("--heap-snapshot",
                    help="after the soak, write a V8 heap snapshot here (read it with scripts/heap_by_class.py)")
    ap.add_argument("--cpu-profile",
                    help="after the soak, sample the renderer's main thread and write a Chrome CPU profile JSON here")
    ap.add_argument("--cpu-profile-seconds", type=float, default=20.0,
                    help="duration of the CPU profile in seconds (default 20)")
    ap.add_argument("--shader-pack",
                    help="after the checks: write every shader this run compiled to this .bin.gz file "
                         "(web/native/shaders.js, exportPack)")
    ap.add_argument("--shots",
                    help="after the wait condition: ';'-separated steps run in the game, e.g. "
                         "'cmd=/time set 1000;key=F1;wait=3;shot=forest-morning'. cmd= types a chat "
                         "command (the world needs commands=1), key= presses F1/F2/F5/Escape/Enter, "
                         "wait= sleeps seconds, shot= saves build/shots/NAME.png and echoes it to the log")
    ap.add_argument("--load-profile",
                    help="CPU-profile world loading: start when --load-profile-start-js turns true, stop at "
                         "--load-profile-stop-js (or the max), and write a Chrome CPU profile JSON here")
    ap.add_argument("--load-profile-start-js",
                    default="window.__mc && /world-create-request-accepted|fresh-world-create-enter|"
                            "world-preset-dimensions-enter/.test(String(window.__mc.javaStage || ''))")
    ap.add_argument("--load-profile-stop-js",
                    default="window.__mc && /world-start-call-return|world-level-and-player-ready/"
                            ".test(String(window.__mc.javaStage || ''))")
    ap.add_argument("--load-profile-max-seconds", type=float, default=300.0)
    ap.add_argument("--boot-profile",
                    help="CPU-profile the boot from page start until --boot-profile-stop-js (Chrome CPU profile JSON)")
    ap.add_argument("--boot-profile-stop-js",
                    default="document.body && document.body.classList.contains('java-ui')")
    ap.add_argument("--boot-heap-sample",
                    help="sample heap allocations over the same boot window and write the sampling profile here; "
                         "prints the live bytes per allocating function (HEAP lines)")
    ap.add_argument("--alloc-profile",
                    help="with --cpu-profile: also sample every allocation (collected or not) over the same window "
                         "and write it here; the HEAP lines then rank functions by allocation volume")
    ap.add_argument("--load-profile-interval", type=int, default=2000,
                    help="sampling interval for --load-profile in microseconds (default 2000)")
    ap.add_argument("--cpu-profile-interval", type=int, default=1000,
                    help="CPU profile sampling interval in microseconds (default 1000)")
    ap.add_argument("--window-size", default="1280,720",
                    help="browser window size in CSS pixels, e.g. 1440,900 (default 1280,720)")
    ap.add_argument("--cpu-throttle", type=float, default=0.0,
                    help="Chrome DevTools CPU slowdown factor for the page (e.g. 2 emulates a CPU "
                         "half as fast; 0 or 1 disables)")
    ap.add_argument("--emulate-focus", action="store_true",
                    help="keep the page focused (Emulation.setFocusEmulationEnabled) so Java's "
                         "pause-on-lost-focus never opens the pause menu during measurements")
    ap.add_argument("--walk-seconds", type=float, default=0.0,
                    help="after the soak, hold W (walk forward) for N seconds and sample FPS; "
                         "this streams new chunks in, the worst case for stutter")
    a = ap.parse_args()
    # Extra performance evidence for perf/* branches (or MW_PERF_DIAG=1): screenshots
    # are echoed into the job log as base64 (artifact downloads are not always
    # reachable), presented-frame intervals are histogrammed, and a second soak runs
    # with a pinned tiny framebuffer so the software rasterizer stops being the
    # bottleneck and the number reflects the Java/JS frame cost, as on a laptop GPU.
    perf_diag = (os.environ.get("GITHUB_REF_NAME", "").startswith("perf/")
                 or os.environ.get("MW_PERF_DIAG") == "1")

    actions = []
    for raw in split_actions(a.actions or ""):
        raw = raw.strip()
        if not raw:
            continue
        kind, _, value = raw.partition("=")
        kind = kind.strip().lower()
        if kind in ("click", "cycle", "shot", "wait", "pause", "castoff"):
            actions.append({"kind": kind, "value": value.strip(), "clicks": 0, "done": False,
                            "last_raw": "", "next_click_at": 0.0})
        else:
            raise SystemExit("unknown --actions step: " + raw)

    profile = tempfile.mkdtemp()
    port = 9300 + os.getpid() % 500
    headless = os.environ.get("CHROME_HEADLESS", "1") != "0"
    args = [CHROME]
    if headless:
        args.append("--headless=new")
    args += [f"--remote-debugging-port={port}", f"--user-data-dir={profile}",
             "--no-proxy-server",
             "--no-first-run", "--window-size=" + a.window_size.replace("x", ","),
             "--enable-unsafe-webgpu", "about:blank"]
    # Chrome refuses to start as root with its sandbox enabled. GitHub's runner
    # is non-root, so this only affects local/container verification.
    if hasattr(os, "geteuid") and os.geteuid() == 0:
        args.insert(1, "--no-sandbox")
    if not a.gpu:
        # GitHub-hosted Linux runners have no physical GPU; explicitly select
        # SwiftShader's Vulkan backend for WebGPU as well as ANGLE for WebGL.
        args[1:1] = [
            "--enable-features=Vulkan",
            "--use-vulkan=swiftshader",
            "--disable-vulkan-surface",
            "--use-angle=swiftshader",
        ]
    # shlex: a flag value may hold spaces, e.g. --host-resolver-rules="MAP host 127.0.0.1".
    extra_flags = shlex.split(os.environ.get("CHROME_FLAGS", ""))
    if extra_flags:
        args[1:1] = extra_flags
    chrome = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    ok = False
    crashed = {"flag": False, "reason": ""}
    browser_errors = []
    browser_console = []
    os.makedirs("build", exist_ok=True)
    # Keep both diagnostics files open in append mode. CI can kill the job at
    # any moment; rewriting the whole log on every console event used to leave
    # an empty file behind when the process died mid-write.
    console_file = open(os.path.join("build", "browser_console.log"), "w", encoding="utf-8", buffering=1)
    error_file = open(os.path.join("build", "browser_error.txt"), "w", encoding="utf-8", buffering=1)
    error_count = 0

    def record(line):
        browser_console.append(line)
        # A long session emits tens of thousands of console lines. Keep the
        # in-memory copy bounded; the file on disk remains complete.
        if len(browser_console) > 20000:
            del browser_console[:10000]
        console_file.write(line + "\n")
        console_file.flush()

    def flush_diagnostics():
        try:
            console_file.flush()
            error_file.flush()
        except Exception:
            pass

    def handle_cancel(signum, frame):
        flush_diagnostics()
        os._exit(128 + signum)

    signal.signal(signal.SIGTERM, handle_cancel)
    signal.signal(signal.SIGINT, handle_cancel)

    try:
        page = None
        for _ in range(600):
            try:
                tabs = json.load(urllib.request.urlopen(f"http://127.0.0.1:{port}/json"))
                page = next(t for t in tabs if t["type"] == "page")
                break
            except Exception:
                time.sleep(0.1)
        if page is None:
            raise SystemExit("Chrome did not start (DevTools endpoint unreachable)")
        ws = WS(page["webSocketDebuggerUrl"])
        t0 = time.time()

        def save_browser_error(message):
            nonlocal error_count
            message = str(message).strip()[:12000]
            if message and message not in browser_errors:
                browser_errors.append(message)
                error_count += 1
                error_file.write(message + "\n\n")
                error_file.flush()

        shot_failures = []  # failed expect steps of --shots
        chat_feed = []  # in-game chat lines ("[CHAT] ...") for --shots goto= steps

        cast = {"on": False, "n": 0, "index": None}

        heap_out = {"file": None}

        def pump(msg):
            m = msg.get("method")
            if m == "HeapProfiler.addHeapSnapshotChunk":
                if heap_out["file"]:
                    heap_out["file"].write(msg["params"]["chunk"])
                return
            if m == "Page.screencastFrame":
                params = msg.get("params", {})
                try:
                    ws.next_id += 1
                    ws.send({"id": ws.next_id, "method": "Page.screencastFrameAck",
                             "params": {"sessionId": params.get("sessionId")}})
                except Exception:
                    pass
                if cast["on"] and cast["index"] is not None:
                    cast["n"] += 1
                    name = "f{:06d}.jpg".format(cast["n"])
                    with open(os.path.join(a.screencast, name), "wb") as handle:
                        handle.write(base64.b64decode(params.get("data", "")))
                    ts = params.get("metadata", {}).get("timestamp") or time.time()
                    cast["index"].write("{} {:.4f}\n".format(name, float(ts)))
                    cast["index"].flush()
                return
            if m == "Inspector.targetCrashed":
                crashed["flag"] = True
                crashed["reason"] = "Chrome renderer crashed (Inspector.targetCrashed) - Aw Snap"
                save_browser_error(crashed["reason"])
                record("{:7.2f}s CRASH: {}".format(time.time() - t0, crashed["reason"]))
                if not a.quiet:
                    print("CRASH: " + crashed["reason"], flush=True)
                return
            if m == "Inspector.detached":
                reason = str(msg.get("params", {}).get("reason", ""))
                if reason and reason != "target_closed":
                    crashed["flag"] = True
                    crashed["reason"] = "Chrome detached the page: " + reason
                    save_browser_error(crashed["reason"])
                    record("{:7.2f}s CRASH: {}".format(time.time() - t0, crashed["reason"]))
                    if not a.quiet:
                        print("CRASH: " + crashed["reason"], flush=True)
                return
            if m == "Runtime.consoleAPICalled":
                params = msg["params"]
                message = " ".join(str(x.get("value", x.get("description", ""))) for x in params["args"])
                if params.get("type") == "error" or any(token in message.lower() for token in ("webassembly.compile", "compileerror", "br_on_cast", "global.set")):
                    save_browser_error("console." + params.get("type", "log") + ": " + message)
                if "[CHAT]" in message and len(chat_feed) < 5000:
                    chat_feed.append(message)
                console_line = "{:7.2f}s console.{}: {}".format(time.time() - t0, params["type"], message)
                record(console_line)
                if not a.quiet:
                    print(console_line[:12000], flush=True)
            elif m == "Runtime.exceptionThrown":
                d = msg["params"]["exceptionDetails"]
                detail = d.get("exception", {}).get("description", d.get("text", "Unknown page exception"))
                save_browser_error("Uncaught browser exception: " + detail)
                exception_line = "{:7.2f}s EXCEPTION: {}".format(time.time() - t0, detail)
                record(exception_line)
                if not a.quiet:
                    print(exception_line[:12000], flush=True)
            elif m == "Network.responseReceived":
                response = msg.get("params", {}).get("response", {})
                status = int(response.get("status", 0) or 0)
                if status >= 400:
                    detail = "HTTP {} {} ({})".format(status, response.get("url", ""), response.get("statusText", ""))
                    failed_requests.append(detail)
                    record("{:7.2f}s NETWORK: {}".format(time.time() - t0, detail))
                    save_browser_error(detail)
            elif m == "Network.loadingFailed":
                params = msg.get("params", {})
                detail = "Network load failed: {} ({})".format(params.get("errorText", ""), params.get("requestId", ""))
                failed_requests.append(detail)
                record("{:7.2f}s NETWORK: {}".format(time.time() - t0, detail))
                save_browser_error(detail)
            elif m == "Log.entryAdded":
                entry = msg.get("params", {}).get("entry", {})
                message = entry.get("text", "")
                record("{:7.2f}s chrome.{}: {}".format(
                    time.time() - t0, entry.get("level", "log"), message))
                if entry.get("level") == "error" or any(token in message.lower() for token in ("webassembly.compile", "compileerror", "br_on_cast", "global.set")):
                    save_browser_error("Chrome log: " + message)
            flush_diagnostics()

        failed_requests = []
        ws.call("Runtime.enable", pump=pump)
        ws.call("Page.enable", pump=pump)
        ws.call("Inspector.enable", pump=pump)
        ws.call("Log.enable", pump=pump)
        ws.call("Network.enable", pump=pump)
        # Automated browsers must never request ads: impressions from test runners and
        # recorders are invalid traffic and get the AdSense account limited.
        ws.call("Network.setBlockedURLs", {"urls": [
            "*googlesyndication.com*", "*doubleclick.net*", "*googleadservices.com*",
            "*adtrafficquality.google*", "*fundingchoicesmessages.google.com*", "*adservice.google.*"]}, pump=pump)
        # This timer is deliberately installed before page scripts. Its console events
        # are delivered by CDP without Runtime.evaluate polling: if the renderer's main
        # thread is monopolized, heartbeat ticks stop; when it yields, queued ticks resume.
        heartbeat_js = """(() => {
            // addScriptToEvaluateOnNewDocument runs in every frame. Only the top-level
            // page should emit diagnostics; otherwise iframe churn floods CDP/logs.
            if (window !== window.top || window.__cdpHeartbeatInstalled) return;
            window.__cdpHeartbeatInstalled = true;
            const started = Date.now();
            let tick = 0;
            console.log("[CDP_HEARTBEAT] installed");
            const timer = setInterval(() => {
                console.log("[CDP_HEARTBEAT] tick=" + (++tick) +
                    " elapsed_ms=" + (Date.now() - started));
                if (tick >= 90) clearInterval(timer);
            }, 2000);
        })();"""
        ws.call("Page.addScriptToEvaluateOnNewDocument", {"source": heartbeat_js}, pump=pump)
        if a.preload_js:
            ws.call("Page.addScriptToEvaluateOnNewDocument", {"source": a.preload_js}, pump=pump)
        if a.viewport:
            width, height = (int(part) for part in a.viewport.lower().split("x", 1))
            ws.call("Emulation.setDeviceMetricsOverride", {
                "width": width,
                "height": height,
                "deviceScaleFactor": a.dpr,
                # Phone-sized viewports (the touch tests) emulate a mobile layout; a
                # desktop-sized one (promo screenshots at 1920x1080) stays desktop.
                "mobile": width < 900,
            }, pump=pump)
        if a.touch:
            ws.call("Emulation.setTouchEmulationEnabled", {"enabled": True, "maxTouchPoints": 5}, pump=pump)
            ws.call("Emulation.setUserAgentOverride", {
                "userAgent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 "
                             "(KHTML, like Gecko) Version/26.5 Mobile/15E148 Safari/604.1",
                "platform": "iPhone"}, pump=pump)
        if a.emulate_focus:
            ws.call("Emulation.setFocusEmulationEnabled", {"enabled": True}, pump=pump)
        if a.cpu_throttle and a.cpu_throttle > 1.0:
            # Applies to the renderer main thread, which runs the whole game (the
            # same-origin Java iframe shares it); the GPU process is unaffected.
            ws.call("Emulation.setCPUThrottlingRate", {"rate": float(a.cpu_throttle)}, pump=pump)
            print("CPU throttle: {}x slower main thread".format(a.cpu_throttle), flush=True)
        # The first navigation spawns a renderer for the page's site; on a cold
        # macOS VM that alone can take longer than the default 10 s command limit.
        if a.screencast:
            os.makedirs(a.screencast, exist_ok=True)
            cast["index"] = open(os.path.join(a.screencast, "frames.txt"), "w")
            cast["on"] = True
            ws.call("Page.startScreencast", {"format": "jpeg", "quality": 88, "everyNthFrame": 1},
                    pump=pump, timeout_sec=30)
            print("SCREENCAST start {:.4f}".format(time.time()), flush=True)
        ws.call("Page.navigate", {"url": a.url}, pump=pump, timeout_sec=120)
        fail_js = """(() => {
            const top = window.__mc || {};
            const bridge = (window.mcBridge && window.mcBridge.state) || {};
            const frame = document.getElementById('mc-brain');
            const brain = (frame && frame.contentWindow && frame.contentWindow.__mc) || {};
            return top.stage === 'failed' || !!top.error || !!brain.error || !!bridge.error
                || !!window.__mcBodyError;
        })()"""
        state_js = """(() => {
            const f = document.getElementById('mc-brain');
            const w = f && f.contentWindow;
            const b = (w && w.__mc) || {};
            const top = window.__mc || {};
            const bridge = (window.mcBridge && window.mcBridge.state) || {};
            const canvas = w && w.__mcSDL && w.__mcSDL.canvas;
            const gpu = w && w.__mcWebGPU;
            const frames = (w && w.__mcFrames) || {};
            let bodySections = -1;
            try { if (bridge.module && bridge.module.java_section_count) bodySections = Number(bridge.module.java_section_count()) || 0; } catch (e) {}
            const st = gpu && gpu.stats;
            return JSON.stringify({t:Math.round(performance.now()),stage:top.stage||'',javaStage:top.javaStage||b.javaStage||'',iframeStage:b.stage||'',boot:b['boot-state']||'',buttons:b['screen-buttons']||'',crash:b['crash-report']||'',error:b.error||bridge.error||'',bodyReady:!!window.__mcBodyReady,frame:Number(gpu&&gpu.frame)||0,fps:Number(frames.fps)||0,workMs:Number((frames.workAvg||0).toFixed(2)),canvas:canvas?canvas.width+'x'+canvas.height:'',sections:bridge.sections||0,bodySections,draws:st?st.draws:-1,passes:st?st.passes:-1,bindGroups:st?st.bindGroups:-1,pipelines:st?st.pipelines:-1,liveBuffers:st?st.liveBuffers:-1,liveTextures:st?st.liveTextures:-1,liveViews:st?st.liveViews:-1,livePipelines:st?st.livePipelines:-1,planTotal:gpu?gpu.planTotal:-1,objSlots:gpu?gpu.obj.length:-1,transientMB:st?Math.round(st.transientBytes/1048576):-1,transientChunks:st?st.transientChunks:-1,heapMB:performance.memory?Math.round(performance.memory.usedJSHeapSize/1048576):-1,lost:gpu&&gpu.lost?String(gpu.lost.message||'lost'):'',queue:w&&w.__mcSDL&&w.__mcSDL.queue?w.__mcSDL.queue.length:-1});
        })()"""
        find_button_js = """(() => {
            const f = document.getElementById('mc-brain');
            const w = f && f.contentWindow;
            const b = (w && w.__mc) || {};
            const raw = String(b['screen-buttons'] || '');
            if (!raw) return null;
            const spec = %s;
            let label = spec, screen = '';
            const at = spec.indexOf('@');
            if (at >= 0) { label = spec.slice(0, at); screen = spec.slice(at + 1); }
            const head = raw.split(' | ')[0];
            const sm = /screen=([^\\s]+)/.exec(head);
            if (screen && !(sm && sm[1].indexOf(screen) >= 0)) return null;
            const winM = / window=(\\d+)x(\\d+)/.exec(head);
            const guiM = / gui=(\\d+)x(\\d+)/.exec(head);
            if (!winM || !guiM) return null;
            const W = +winM[1], H = +winM[2], GW = +guiM[1], GH = +guiM[2];
            const prefix = label.endsWith('*');
            const want = prefix ? label.slice(0, -1) : label;
            for (const part of raw.split(' | ').slice(1)) {
                const i = part.lastIndexOf('@');
                if (i < 0) continue;
                const name = part.slice(0, i);
                if (prefix ? !name.startsWith(want) : name !== want) continue;
                const nums = part.slice(i + 1).split(',').map(Number);
                if (nums.length < 4) continue;
                return { label: name, screen: sm ? sm[1] : '',
                    x: (nums[0] + nums[2] / 2) * W / GW,
                    y: (nums[1] + nums[3] / 2) * H / GH, raw };
            }
            return null;
        })()"""
        actions_done = False
        actions_failed = False
        actions_deadline = time.time() + a.actions_timeout
        action_hold_until = 0.0

        def js_value(expr, timeout_sec=20):
            r = ws.call("Runtime.evaluate", {"expression": expr, "returnByValue": True},
                        pump=pump, timeout_sec=timeout_sec)
            return r.get("result", {}).get("result", {}).get("value")

        def js_await(expr, timeout_sec=30):
            r = ws.call("Runtime.evaluate", {"expression": expr, "returnByValue": True, "awaitPromise": True},
                        pump=pump, timeout_sec=timeout_sec)
            return r.get("result", {}).get("result", {}).get("value")

        # The exact presented frame, copied out of the canvas texture by the WebGPU layer
        # (G.captureImage). canvas.toDataURL can return parts of two frames on a WebGPU
        # canvas, so it is only the fallback when the layer has no capture or times out.
        frame_capture_js = """(async () => {
            const f = document.getElementById('mc-brain');
            const w = (f && f.contentWindow) || window;
            const g = w.__mcWebGPU;
            if (!g || !g.captureImage) return '';
            const timeout = new Promise((resolve) => setTimeout(() => resolve(''), 8000));
            try { return await Promise.race([g.captureImage('image/jpeg', 0.92), timeout]); } catch (e) { return ''; }
        })()"""

        iframe_canvas_js = """(() => {
            const f = document.getElementById('mc-brain');
            const w = f && f.contentWindow;
            if (!w) return '';
            const c = (w.__mcSDL && w.__mcSDL.canvas) || w.document.querySelector('canvas');
            if (!c || !c.width || !c.height) return '';
            try { return c.toDataURL('image/png'); } catch (e) { return ''; }
        })()"""

        top_canvas_js = """(() => {
            const c = document.getElementById('mc-canvas');
            if (!c || !c.width || !c.height) return '';
            try { return c.toDataURL('image/png'); } catch (e) { return ''; }
        })()"""

        # Page.captureScreenshot omits accelerated canvas layers in this headless
        # configuration (the image comes back transparent), but canvas.toDataURL
        # returns their pixels. Draw the captured DOM (HUD/buttons) over the Rust
        # canvas to get one truthful image of the renderer-only path.
        composite_js = """(async () => {
            const src = window.__mcTopShot || '';
            if (!src) return '';
            const top = new Image();
            top.src = src;
            try { await top.decode(); } catch (e) { return ''; }
            const c = document.getElementById('mc-canvas');
            if (!c || !c.width || !c.height) return '';
            const out = document.createElement('canvas');
            out.width = c.width;
            out.height = c.height;
            const ctx = out.getContext('2d');
            if (!ctx) return '';
            try {
                ctx.drawImage(c, 0, 0, out.width, out.height);
                ctx.drawImage(top, 0, 0, out.width, out.height);
                return out.toDataURL('image/png');
            } catch (e) { return ''; }
        })()"""

        def capture(path, timeout_sec=60):
            """Save the best available pixels for the current shell mode.

            In java-ui mode the top page contains only the Java iframe, and
            Page.captureScreenshot can come back fully transparent. Capture the
            Java canvas itself in that case so title/world screenshots are real
            evidence instead of empty 4 KB PNGs. The renderer-only shell has the
            Rust canvas in the top page, so composite it with the DOM overlay.
            """
            top_png = b""
            try:
                r = ws.call("Page.captureScreenshot", {"format": "png"},
                            pump=pump, timeout_sec=timeout_sec)
                top_png = base64.b64decode(r.get("result", {}).get("data") or "")
            except Exception as exc:
                print("page screenshot failed: {}: {}".format(type(exc).__name__, exc), flush=True)
            try:
                java_ui = bool(js_value(
                    "document.body.classList.contains('java-ui')", timeout_sec=10))
            except Exception:
                java_ui = False
            frame_png = b""
            # The exact presented frame first: a WebGL2 canvas reads back black outside the task
            # that drew it, and a WebGPU canvas can mix two frames.
            try:
                url = js_await(frame_capture_js.replace("'image/jpeg', 0.92", "'image/png'"),
                               timeout_sec=min(30, timeout_sec))
                if isinstance(url, str) and url.startswith("data:image/png;base64,"):
                    frame_png = base64.b64decode(url.split(",", 1)[1])
            except Exception:
                pass
            if not frame_png:
                try:
                    url = js_value(iframe_canvas_js, timeout_sec=min(30, timeout_sec))
                    if isinstance(url, str) and url.startswith("data:image/png;base64,"):
                        frame_png = base64.b64decode(url.split(",", 1)[1])
                except Exception:
                    pass
            if not java_ui:
                try:
                    url = js_value(top_canvas_js, timeout_sec=min(30, timeout_sec))
                    canvas_png = (base64.b64decode(url.split(",", 1)[1])
                                  if isinstance(url, str) and url.startswith("data:image/png;base64,")
                                  else b"")
                except Exception:
                    canvas_png = b""
                if canvas_png and png_has_visible_pixels(canvas_png):
                    if top_png:
                        try:
                            ws.call("Runtime.evaluate", {
                                "expression": "window.__mcTopShot = 'data:image/png;base64,"
                                              + base64.b64encode(top_png).decode() + "'",
                                "returnByValue": True}, pump=pump, timeout_sec=20)
                            r = ws.call("Runtime.evaluate", {
                                "expression": composite_js, "returnByValue": True,
                                "awaitPromise": True}, pump=pump, timeout_sec=60)
                            composed = r.get("result", {}).get("result", {}).get("value")
                            if (isinstance(composed, str)
                                    and composed.startswith("data:image/png;base64,")):
                                candidate = base64.b64decode(composed.split(",", 1)[1])
                                if png_has_visible_pixels(candidate):
                                    top_png = candidate
                        except Exception as exc:
                            print("canvas composite failed: {}: {}".format(
                                type(exc).__name__, exc), flush=True)
                    else:
                        top_png = canvas_png
            top_ok = bool(top_png) and png_has_visible_pixels(top_png)
            frame_ok = bool(frame_png) and png_has_visible_pixels(frame_png)
            if frame_ok and (java_ui or not top_ok):
                chosen, source = frame_png, "java-canvas"
            elif top_ok:
                chosen, source = top_png, "page"
            elif frame_ok:
                chosen, source = frame_png, "java-canvas"
            elif top_png:
                chosen, source = top_png, "page-blank"
            else:
                raise RuntimeError("no screenshot data")
            with open(path, "wb") as f:
                f.write(chosen)
            print("screenshot -> {} ({}, {} bytes{})".format(
                path, source, len(chosen),
                "" if (top_ok or frame_ok) else ", capture is transparent"), flush=True)
            if perf_diag:
                emit_image(path, chosen)
            return True

        def emit_image(path, data):
            """Echo an image into the log so it survives without artifact access."""
            name = os.path.basename(path)
            enc = base64.b64encode(data).decode()
            print("MWIMG-BEGIN {} {}".format(name, len(data)), flush=True)
            for i in range(0, len(enc), 8000):
                print("MWIMG " + enc[i:i + 8000], flush=True)
            print("MWIMG-END {}".format(name), flush=True)

        def click_at(x, y):
            try:
                ws.call("Input.dispatchMouseEvent",
                        {"type": "mouseMoved", "x": x, "y": y}, pump=pump, timeout_sec=20)
                ws.call("Input.dispatchMouseEvent",
                        {"type": "mousePressed", "x": x, "y": y, "button": "left",
                         "buttons": 1, "clickCount": 1}, pump=pump, timeout_sec=20)
                ws.call("Input.dispatchMouseEvent",
                        {"type": "mouseReleased", "x": x, "y": y, "button": "left",
                         "buttons": 0, "clickCount": 1}, pump=pump, timeout_sec=20)
                return True
            except TimeoutError as exc:
                print("input click timed out: " + str(exc), flush=True)
                return False

        soak_js = """(() => {
            const f = document.getElementById('mc-brain');
            const w = f && f.contentWindow;
            const F = (w && w.__mcFrames) || {};
            const G = w && w.__mcWebGPU;
            const S = G && G.snapshot ? G.snapshot() : null;
            return JSON.stringify({frame: S ? S.frame : (G ? G.frame : -1),
                fps: F.fps || 0, workAvg: F.workAvg || 0, phases: F.phases || null, snap: S});
        })()"""

        # Present-interval histogram: wraps the WebGPU present() the Java backend calls
        # once per frame and listens for long main-thread tasks (freezes).
        frame_stats_install_js = """(() => {
            const f = document.getElementById('mc-brain');
            const w = (f && f.contentWindow && f.contentWindow.__mcWebGPU) ? f.contentWindow : window;
            const G = w.__mcWebGPU || w.__mcGPU;
            if (!G || !G.present) return 'no-gpu';
            if (!w.__mcPresentStats) {
                const st = w.__mcPresentStats = { gaps: [], last: 0, long: 0, longMax: 0, longTotal: 0 };
                const orig = G.present;
                G.present = function () {
                    const r = orig.apply(this, arguments);
                    const now = w.performance.now();
                    if (st.last) st.gaps.push(now - st.last);
                    st.last = now;
                    return r;
                };
                try {
                    const po = new w.PerformanceObserver((list) => {
                        for (const e of list.getEntries()) {
                            st.long++; st.longTotal += e.duration;
                            if (e.duration > st.longMax) st.longMax = e.duration;
                        }
                    });
                    po.observe({ entryTypes: ['longtask'] });
                } catch (e) { st.poError = String(e); }
            }
            return 'ok';
        })()"""
        frame_stats_read_js = """(() => {
            const f = document.getElementById('mc-brain');
            const w = (f && f.contentWindow && f.contentWindow.__mcPresentStats) ? f.contentWindow : window;
            const st = w.__mcPresentStats;
            if (!st) return '';
            const g = st.gaps.slice().sort((x, y) => x - y);
            const pick = (q) => g.length ? g[Math.min(g.length - 1, Math.floor(q * (g.length - 1)))] : 0;
            const sum = g.reduce((s, x) => s + x, 0);
            const c = w.__mcSDL && w.__mcSDL.canvas;
            const out = { n: g.length, mean: g.length ? sum / g.length : 0, p50: pick(0.5), p95: pick(0.95),
                p99: pick(0.99), max: g.length ? g[g.length - 1] : 0,
                over50: g.filter((x) => x > 50).length, over100: g.filter((x) => x > 100).length,
                over250: g.filter((x) => x > 250).length, long: st.long, longMax: st.longMax,
                longTotal: st.longTotal, pacing: (w.__mcFrames || {}).pacing || '',
                workAvg: (w.__mcFrames || {}).workAvg || 0,
                canvas: c ? (c.width + 'x' + c.height) : '' };
            st.gaps = []; st.long = 0; st.longMax = 0; st.longTotal = 0;
            return JSON.stringify(out);
        })()"""

        # measure=LABEL@SECONDS@MODE: times every presented frame from inside the page, with no
        # traffic from here while it runs. MODE look starts when the world becomes visible (the
        # game captures the mouse) and looks around; walk starts at once, holds W, jumps every
        # 1.2 s and weaves left and right.
        measure_arm_js = """(function (w, label, seconds, mode) {
            const G = w.__mcWebGPU, S = w.__mcSDL, now = () => w.performance.now();
            if (!G || !G.present || !S) return 'no renderer';
            if (!w.__mwRun) {
                const orig = G.present;
                G.present = function () {
                    const r = orig.apply(this, arguments);
                    const m = w.__mwRun;
                    if (m && !m.done) m.frame(now());
                    return r;
                };
            }
            const m = w.__mwRun = { label, seconds, mode, t: [], start: 0, done: false, ax: 0, ay: 0, last: 0, jump: 0,
                turn(dx, dy) {
                    this.ax += dx / 0.15; this.ay += dy / 0.15;
                    const x = Math.trunc(this.ax), y = Math.trunc(this.ay);
                    this.ax -= x; this.ay -= y;
                    if (x || y) S.injectMouse(x, y);
                },
                frame(t) {
                    if (!this.start) {
                        if (mode === 'look' && !S.relative) return;
                        this.start = this.last = t;
                        if (mode === 'walk') S.injectKey('KeyW', true);
                    }
                    this.t.push(t);
                    if (t - this.start >= seconds * 1000) return this.finish();
                    const dt = Math.min(t - this.last, 100) / 1000, at = (t - this.start) / 1000;
                    this.last = t;
                    if (mode === 'walk') {
                        this.turn(20 * Math.cos(at * 0.5) * dt, 0);   // 40 degrees either way: around trees
                        if (at - this.jump > 1.2) {
                            this.jump = at;
                            S.injectKey('Space', true);
                            w.setTimeout(() => S.injectKey('Space', false), 120);
                        }
                    } else {
                        this.turn(20 * dt, 6 * Math.cos(at * 0.5) * dt);
                    }
                },
                finish() {
                    this.done = true;
                    if (mode === 'walk') S.injectKey('KeyW', false);
                    const t = this.t, gaps = [], end = this.start + seconds * 1000;
                    for (let i = 1; i < t.length; i++) gaps.push(t[i] - t[i - 1]);
                    // The worst full second: the fewest frames in any window of one second.
                    let worst = Infinity, worstAt = 0;
                    for (const from of t.concat(t.map((x) => x + 0.01))) {
                        if (from + 1000 > end) continue;
                        let n = 0;
                        for (let i = 0; i < t.length && t[i] < from + 1000; i++) if (t[i] >= from) n++;
                        if (n < worst) { worst = n; worstAt = from - this.start; }
                    }
                    const s = gaps.slice().sort((a, b) => a - b), pick = (q) => s[Math.floor(q * (s.length - 1))] || 0;
                    const per = [];
                    for (let k = 0; k < seconds; k += 5) {
                        per.push(Math.round(t.filter((x) => x - this.start >= k * 1000 && x - this.start < (k + 5) * 1000).length / 5));
                    }
                    const slow = s.slice(Math.floor(s.length * 0.99));
                    const c = S.canvas;
                    this.result = { average: gaps.length / ((t[t.length - 1] - t[0]) / 1000), worst, worstAt: worstAt / 1000,
                        low1: 1000 * slow.length / slow.reduce((a, b) => a + b, 0), p50: pick(0.5), p95: pick(0.95), p99: pick(0.99),
                        longest: s[s.length - 1], over34: s.filter((x) => x > 34).length, over50: s.filter((x) => x > 50).length,
                        over100: s.filter((x) => x > 100).length, frames: gaps.length, per,
                        freezes: gaps.map((g, i) => [Math.round((t[i] - this.start) / 100) / 10, Math.round(g)]).filter((x) => x[1] > 100),
                        canvas: c ? c.width + 'x' + c.height : '', defaults: String((w.__mc || {})['perf-defaults'] || ''),
                        adaptive: String((w.__mc || {})['adaptive-rd'] || '') + ' ' + String((w.__mc || {})['adaptive-scale'] || ''),
                        server: String((w.__mc || {})['boot-state'] || '').replace(/.* server=/, '').split(' ')[0] };
                },
            };
            return 'armed';
        })"""

        def print_measured(label, limit):
            """Waits for a measure= step and prints its result as one MEASURE line."""
            deadline = time.time() + limit
            raw = None
            while time.time() < deadline and not crashed["flag"]:
                pump_for(2.0)
                raw = js_value("(function (w) { const m = w && w.__mwRun; return m && m.done && m.label === %s"
                               " ? JSON.stringify(m.result) : ''; })((document.getElementById('mc-brain') || {}).contentWindow)"
                               % json.dumps(label), timeout_sec=60)
                if raw:
                    break
            if not raw:
                print("MEASURE {} unavailable after {:.0f}s".format(label, limit), flush=True)
                return False
            d = json.loads(raw)
            print("MEASURE {} lowest={} average={:.1f} longestMs={:.0f} over100={} | worstAt={:.1f}s low1%={:.1f} p50Ms={:.1f} "
                  "p95Ms={:.1f} p99Ms={:.1f} over34={} over50={} frames={} canvas={} server={}".format(
                      label, d["worst"], d["average"], d["longest"], d["over100"], d["worstAt"], d["low1"], d["p50"], d["p95"],
                      d["p99"], d["over34"], d["over50"], d["frames"], d["canvas"], d["server"]), flush=True)
            print("MEASURE {} fpsPer5s={} freezes[at s, ms]={}".format(label, d["per"], d["freezes"][:60]), flush=True)
            print("MEASURE {} defaults='{}' adaptive='{}'".format(label, d["defaults"], d["adaptive"].strip()), flush=True)
            return True

        def print_frame_stats(label):
            try:
                raw = js_value(frame_stats_read_js, timeout_sec=30)
                data = json.loads(raw) if raw else {}
            except Exception as exc:
                print("{} unavailable: {}: {}".format(label, type(exc).__name__, exc), flush=True)
                return
            if not data:
                print("{} unavailable: no present() samples".format(label), flush=True)
                return
            line = ("{} frames={} meanMs={:.1f} p50Ms={:.1f} p95Ms={:.1f} p99Ms={:.1f} maxMs={:.1f} "
                    "over50={} over100={} over250={} longTasks={} longMaxMs={:.0f} longTotalMs={:.0f} "
                    "workAvg={:.1f} pacing={} canvas={}").format(
                        label, data.get("n", 0), float(data.get("mean") or 0), float(data.get("p50") or 0),
                        float(data.get("p95") or 0), float(data.get("p99") or 0), float(data.get("max") or 0),
                        data.get("over50", 0), data.get("over100", 0), data.get("over250", 0),
                        data.get("long", 0), float(data.get("longMax") or 0), float(data.get("longTotal") or 0),
                        float(data.get("workAvg") or 0), data.get("pacing") or "-", data.get("canvas") or "-")
            record(line)
            print(line, flush=True)

        def pump_for(seconds):
            end_at = time.time() + seconds
            while time.time() < end_at and not crashed["flag"]:
                try:
                    msg = ws.recv(0.5)
                except (EOFError, OSError):
                    return False
                if msg:
                    try:
                        pump(msg)
                    except Exception:
                        pass
            return not crashed["flag"]

        def run_cpu_bound_soak(seconds=60.0, scale=0.25):
            """Same world, tiny framebuffer: SwiftShader stops being the wall.

            CI has no GPU, so the normal soak measures the software rasterizer. With the
            backing store pinned to a quarter of the window (CSS still fills the screen) the
            fill cost nearly disappears and the frame rate tracks the Java/JS frame cost,
            which is what limits a laptop with a real but slow GPU.
            """
            pin_js = ("(() => { const f = document.getElementById('mc-brain');"
                      " const w = (f && f.contentWindow) || window; w.__mcForceScale = %s;"
                      " if (w.__mcQueueResize) w.__mcQueueResize(); return true; })()")
            try:
                js_value(pin_js % scale, timeout_sec=30)
            except Exception as exc:
                print("CPUSOAK skipped: {}: {}".format(type(exc).__name__, exc), flush=True)
                return
            print("{:7.2f}s CPUSOAK start: {:.0f}s at scale {}".format(time.time() - t0, seconds, scale),
                  flush=True)
            if not pump_for(6.0):
                return
            print_frame_stats("CPUSOAK-settle")
            busy = busy_start()
            started = time.time()
            last_frame, last_at, samples = None, 0.0, []
            while time.time() - started < seconds:
                if not pump_for(a.fps_window):
                    return
                try:
                    data = json.loads(js_value(soak_js, timeout_sec=30) or "{}")
                except Exception as exc:
                    print("CPUSOAK sample failed: {}: {}".format(type(exc).__name__, exc), flush=True)
                    continue
                now = time.time()
                frame = int(data.get("frame") or 0)
                if last_frame is not None and now > last_at:
                    fps = (frame - last_frame) / (now - last_at)
                    samples.append(fps)
                    snap = data.get("snap") or {}
                    line = "CPUSOAK {:6.1f}s fps={:.1f} workMs={:.1f} gpuMs={:.1f} heapMB={}".format(
                        now - started, fps, float(data.get("workAvg") or 0),
                        float(snap.get("gpuAvg") or 0), snap.get("heapMB", -1))
                    record(line)
                    print(line, flush=True)
                last_frame, last_at = frame, now
            mean = sum(samples) / len(samples) if samples else 0.0
            print("{:7.2f}s CPUSOAK complete: {} samples, mean {:.1f} fps".format(
                time.time() - t0, len(samples), mean), flush=True)
            busy_report("CPUSOAKBUSY", busy)
            print_frame_stats("CPUSOAKSTATS")
            try:
                js_value(pin_js % 0, timeout_sec=30)
            except Exception:
                pass
            pump_for(4.0)

        def busy_start():
            try:
                return perf_metrics(), time.time()
            except Exception:
                return None, time.time()

        def busy_report(label, start):
            """Main-thread occupancy over a measurement window (all tasks in the renderer)."""
            before, began = start
            if before is None:
                return
            try:
                after = perf_metrics()
            except Exception as exc:
                print("{} unavailable: {}: {}".format(label, type(exc).__name__, exc), flush=True)
                return
            seconds = max(0.001, time.time() - began)
            task = after.get("TaskDuration", 0) - before.get("TaskDuration", 0)
            script = after.get("ScriptDuration", 0) - before.get("ScriptDuration", 0)
            line = "{} windowSec={:.1f} busyPct={:.1f} scriptPct={:.1f}".format(
                label, seconds, 100.0 * max(0.0, task) / seconds, 100.0 * max(0.0, script) / seconds)
            record(line)
            print(line, flush=True)

        def run_walk():
            """Hold W so the player walks forward and new chunks stream in.

            Standing still only measures a settled world. Walking makes the
            integrated server generate and light new chunks and the client mesh
            them while it renders, which is where stutter and missing blocks show.
            """
            if a.walk_seconds <= 0:
                return
            key = {"key": "w", "code": "KeyW", "windowsVirtualKeyCode": 87, "nativeVirtualKeyCode": 87}
            try:
                ws.call("Input.dispatchKeyEvent", dict(key, type="keyDown", text="w"),
                        pump=pump, timeout_sec=20)
            except Exception as exc:
                print("WALK skipped: {}: {}".format(type(exc).__name__, exc), flush=True)
                return
            print("{:7.2f}s WALK start: {:.0f}s holding W".format(time.time() - t0, a.walk_seconds),
                  flush=True)
            busy = busy_start()
            started = time.time()
            last_frame, last_at, samples = None, 0.0, []
            try:
                while time.time() - started < a.walk_seconds:
                    if not pump_for(a.fps_window):
                        return
                    try:
                        data = json.loads(js_value(soak_js, timeout_sec=30) or "{}")
                    except Exception as exc:
                        print("WALK sample failed: {}: {}".format(type(exc).__name__, exc), flush=True)
                        continue
                    now = time.time()
                    frame = int(data.get("frame") or 0)
                    if last_frame is not None and now > last_at:
                        fps = (frame - last_frame) / (now - last_at)
                        samples.append(fps)
                        snap = data.get("snap") or {}
                        line = "WALK {:6.1f}s fps={:.1f} workMs={:.1f} gpuMs={:.1f} heapMB={}".format(
                            now - started, fps, float(data.get("workAvg") or 0),
                            float(snap.get("gpuAvg") or 0), snap.get("heapMB", -1))
                        record(line)
                        print(line, flush=True)
                    last_frame, last_at = frame, now
            finally:
                try:
                    ws.call("Input.dispatchKeyEvent", dict(key, type="keyUp"), pump=pump, timeout_sec=20)
                except Exception:
                    pass
            mean = sum(samples) / len(samples) if samples else 0.0
            print("{:7.2f}s WALK complete: {} samples, mean {:.1f} fps".format(
                time.time() - t0, len(samples), mean), flush=True)
            busy_report("WALKBUSY", busy)
            if perf_diag:
                print_frame_stats("WALKSTATS")
            try:
                capture("build/walk_end.png")
            except Exception as exc:
                print("walk screenshot failed: {}: {}".format(type(exc).__name__, exc), flush=True)

        def run_pad_check():
            """Plays with a stand-in for navigator.getGamepads and prints PAD lines."""
            def ev(expr):
                return js_value("(() => { const w = document.getElementById('mc-brain').contentWindow; "
                                "const d = w.document; return " + expr + "; })()", timeout_sec=30)
            def screen():
                return ev("(/(?:^| )screen=(\\S+)/.exec(String((w.__mc || {})['boot-state'] || '')) || [])[1]")
            def pos():
                return json.loads(ev("JSON.stringify((e => [e.x, e.y, e.z])(w.__mcEye || {}))"))
            def press(i, hold=0.15, wait=1.2):
                # released by the page itself: a round trip through here is long enough to auto-repeat
                ev("(w.__pad.buttons[%d] = {pressed: true, value: 1}, w.setTimeout(() => {"
                   " w.__pad.buttons[%d] = {pressed: false, value: 0}; }, %d), 1)" % (i, i, int(hold * 1000)))
                pump_for(hold + wait)
            def axes(*v):
                ev("(w.__pad.axes = %s, 1)" % json.dumps(list(v)))
            def cursor():
                return json.loads(ev("JSON.stringify([w.__mcPad.cursor.x, w.__mcPad.cursor.y].map(Math.round))"))
            def shot(name):
                try:
                    capture("build/" + name)
                except Exception as exc:
                    print("pad screenshot failed: " + str(exc), flush=True)
            try:
                ev("(w.__pad = {id: 'Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)', index: 0,"
                   " connected: true, mapping: 'standard', axes: [0, 0, 0, 0],"
                   " buttons: Array.from({length: 17}, () => ({pressed: false, value: 0}))},"
                   " w.navigator.getGamepads = () => [w.__pad], 1)")
                press(4, wait=0.5)
                print("PAD active={} name={}".format(ev("w.__mcPad.active"), ev("w.__mcPad.name")), flush=True)
                axes(0, 0, 1, 0); pump_for(0.8); axes(0, 0, 0, 0); pump_for(0.5)   # turn away from the wall
                before = pos(); axes(0, -1, 0, 0); pump_for(3); axes(0, 0, 0, 0); pump_for(0.6); after = pos()
                print("PAD stick 3s moved {:.1f} blocks".format(
                    ((after[0] - before[0]) ** 2 + (after[2] - before[2]) ** 2) ** 0.5), flush=True)
                press(3)
                print("PAD Y -> screen", screen(), "java kind", ev("w.__mcPad.screen"), "targets",
                      ev("((w.__mcPad.targets || []).length - 2) / 5"), flush=True)
                path = [cursor()]
                for i in (13, 15, 13):
                    press(i, 0.1, 0.4); path.append(cursor())
                print("PAD d-pad cursor", path, flush=True)
                shot("pad_inventory.png")
                press(1); print("PAD B -> screen", screen(), flush=True)
                axes(0, 0, 0, 1); pump_for(0.5); axes(0, 0, 0, 0); pump_for(0.3)
                ev("(w.__pad.buttons[7] = {pressed: true, value: 1}, 1)"); pump_for(4)
                ev("(w.__pad.buttons[7] = {pressed: false, value: 0}, 1)"); pump_for(0.8)
                shot("pad_mined.png")
                press(9); print("PAD Menu -> screen", screen(), "targets", ev("((w.__mcPad.targets || []).length - 2) / 5"), flush=True)
                path = []
                for i in (13, 13, 12):
                    press(i, 0.1, 0.4); path.append(cursor())
                print("PAD pause menu cursor", path, flush=True)
                shot("pad_pause.png")
                press(1); print("PAD B -> screen", screen(), flush=True)
                press(15); pump_for(0.5); print("PAD chat -> screen", screen(), "keyboard",
                      ev("d.getElementById('pad-keys').classList.contains('on')"), flush=True)
                press(0, wait=0.4); shot("pad_chat.png"); press(1); print("PAD B -> screen", screen(), flush=True)
                ev("(w.navigator.getGamepads = () => [], 1)"); pump_for(1.5)
                print("PAD unplugged -> screen", screen(), flush=True)
                js_value("document.getElementById('mc-brain').contentWindow.__mcSDL.injectKey('Escape', true)")
                js_value("document.getElementById('mc-brain').contentWindow.__mcSDL.injectKey('Escape', false)")
                pump_for(1)
            except Exception as exc:
                print("PAD failed: {}: {}".format(type(exc).__name__, exc), flush=True)

        def run_touch_check():
            """Uses the Bedrock touch controls like a thumb would and prints TOUCH lines."""
            def ev(expr):
                return js_value("(() => { const w = document.getElementById('mc-brain').contentWindow; "
                                "const d = w.document; return " + expr + "; })()", timeout_sec=30)
            def center(sel, fy=0.5):
                return json.loads(ev("JSON.stringify((r => [r.x + r.width / 2, r.y + r.height * %s])"
                                     "(d.querySelector(%s).getBoundingClientRect()))" % (fy, json.dumps(sel))))
            def touch(kind, *pts, at=None):
                event = {"type": kind, "touchPoints": [{"x": x, "y": y, "id": i} for i, x, y in pts]}
                if at is not None:
                    event["timestamp"] = at
                ws.call("Input.dispatchTouchEvent", event, pump=pump, timeout_sec=30)
            def tap(x, y, hold=0.08):
                # Each call returns only when the page handled the event. Without its own times a tap on
                # a busy page is as long as the page was busy, and a long one means something else.
                start = time.time()
                touch("touchStart", (1, x, y), at=start); pump_for(hold); touch("touchEnd", at=start + hold)
            def screen():
                return ev("(/(?:^| )screen=(\\S+)/.exec(String((w.__mc || {})['boot-state'] || '')) || [])[1]")
            def pos():
                return json.loads(ev("JSON.stringify((e => [e.x, e.y, e.z, e.flags])(w.__mcEye || {}))"))
            def shot(name):
                try:
                    capture("build/" + name)
                except Exception as exc:
                    print("touch screenshot failed: " + str(exc), flush=True)
            W, H = json.loads(ev("JSON.stringify([w.innerWidth, w.innerHeight])"))
            try:
                print("TOUCH shown={} canvas={} state={}".format(ev("d.getElementById('mt').classList.contains('on')"),
                      ev("w.__mcSDL.canvas.width + 'x' + w.__mcSDL.canvas.height + ' css ' + w.innerWidth + 'x' + w.innerHeight"),
                      ev("JSON.stringify(w.__mcTouchState)")), flush=True)
                shot("touch_world.png")
                # the walk before this ended against something: turn around first (0.36 degrees a pixel)
                touch("touchStart", (1, W * .25, H * .3))
                for i in range(1, 26):
                    touch("touchMove", (1, W * .25 + i * 20, H * .3)); pump_for(0.03)
                touch("touchEnd"); pump_for(0.8)
                before = pos()
                sx, sy = center("#mt-stick")
                size = json.loads(ev("JSON.stringify(d.querySelector('#mt-stick').getBoundingClientRect().width)"))
                touch("touchStart", (1, sx, sy)); touch("touchMove", (1, sx, sy - size / 4)); pump_for(3)
                jx, jy = center("#mt .joystick [data-role=jump]")
                touch("touchStart", (1, sx, sy - size / 4), (2, jx, jy)); pump_for(0.4)
                air = pos()
                touch("touchEnd"); pump_for(0.6)
                after = pos()
                print("TOUCH stick 3s: {} -> {} moved {:.1f} blocks; y while jumping {:.2f}".format(
                    before, after, ((after[0] - before[0]) ** 2 + (after[2] - before[2]) ** 2) ** 0.5, air[1]), flush=True)
                tap(*center("#mt-inv")); pump_for(1.5)
                print("TOUCH inventory button -> screen", screen(), "close shown", ev("d.getElementById('mt-x').classList.contains('on')"), flush=True)
                shot("touch_inventory.png")
                tap(*center("#mt-x")); pump_for(1.5)
                print("TOUCH close -> screen", screen(), flush=True)
                # look down with a drag, then mine what is under the finger, away from the screen center
                touch("touchStart", (1, W * .6, H * .3))
                for i in range(12):
                    touch("touchMove", (1, W * .6, H * .3 + i * H * .03)); pump_for(0.05)
                touch("touchEnd"); pump_for(0.5)
                fx, fy = W * .42, H * .55
                touch("touchStart", (1, fx, fy)); pump_for(0.9)
                print("TOUCH hold: aim", ev("JSON.stringify(w.__mcTouchState)"), "flags", pos()[3], flush=True)
                shot("touch_mine.png")
                pump_for(3); touch("touchEnd"); pump_for(1)
                shot("touch_mined.png")
                tap(*center("#mt-pause")); pump_for(1.5)
                print("TOUCH menu button -> screen", screen(), "controls", ev("d.getElementById('mt').dataset.scheme"), flush=True)
                shot("touch_pause.png")
                js_value("document.getElementById('mc-brain').contentWindow.__mcSDL.injectKey('Escape', true)")
                js_value("document.getElementById('mc-brain').contentWindow.__mcSDL.injectKey('Escape', false)")
                pump_for(1)
            except Exception as exc:
                print("TOUCH failed: {}: {}".format(type(exc).__name__, exc), flush=True)

        def run_soak():
            """Keep the page running and sample the presented-frame rate.

            A Chrome renderer killed for memory exhaustion ("Aw Snap") closes the
            DevTools target, which raises EOFError/OSError here; Inspector events
            also mark it immediately. FPS is measured from __mcWebGPU.frame deltas,
            i.e. frames actually presented, not JS timer callbacks.
            """
            if a.soak_seconds <= 0:
                return True
            if perf_diag:
                # Frames since the first action screenshot: title -> create world -> load.
                print_frame_stats("LOADSTATS")
                try:
                    print("SOAKSTATS hook: " + str(js_value(frame_stats_install_js, timeout_sec=30)), flush=True)
                except Exception as exc:
                    print("SOAKSTATS hook failed: {}: {}".format(type(exc).__name__, exc), flush=True)
            try:
                info = js_value("""(() => {
                    const f = document.getElementById('mc-brain');
                    const w = (f && f.contentWindow) || window;
                    const G = w.__mcWebGPU || w.__mcGPU;
                    const c = w.__mcSDL && w.__mcSDL.canvas;
                    return JSON.stringify({adapter: (G && G.adapterName) || '', fallback: !!(G && G.isFallback),
                        canvas: c ? (c.width + 'x' + c.height) : '', css: w.innerWidth + 'x' + w.innerHeight,
                        dpr: w.devicePixelRatio, cores: navigator.hardwareConcurrency,
                        memGB: navigator.deviceMemory || 0, ua: navigator.userAgent});
                })()""", timeout_sec=30)
                print("ADAPTER " + str(info), flush=True)
            except Exception as exc:
                print("ADAPTER unavailable: {}: {}".format(type(exc).__name__, exc), flush=True)
            print("{:7.2f}s SOAK start: {:.0f}s".format(time.time() - t0, a.soak_seconds), flush=True)
            busy = busy_start()
            end = time.time() + a.soak_seconds
            started_at = time.time()
            last_frame = None
            last_at = 0.0
            last_sample = 0.0
            samples = []
            stalls = 0
            while time.time() < end:
                if crashed["flag"]:
                    print("SOAK CRASH: " + crashed["reason"], flush=True)
                    return False
                try:
                    msg = ws.recv(0.5)
                except (EOFError, OSError) as exc:
                    crashed["flag"] = True
                    crashed["reason"] = ("DevTools connection closed ({}): renderer likely crashed (Aw Snap)"
                                         .format(type(exc).__name__))
                    save_browser_error(crashed["reason"])
                    print("SOAK CRASH: " + crashed["reason"], flush=True)
                    return False
                if msg:
                    try:
                        pump(msg)
                    except Exception as exc:
                        print("SOAK pump error: {}: {}".format(type(exc).__name__, exc), flush=True)
                now = time.time()
                if now - last_sample < a.fps_window:
                    continue
                last_sample = now
                try:
                    value = js_value(soak_js, timeout_sec=30)
                    stalls = 0
                except TimeoutError:
                    stalls += 1
                    print("SOAK evaluate stalled ({}/3); renderer may be busy".format(stalls), flush=True)
                    if stalls < 3:
                        continue
                    crashed["flag"] = True
                    crashed["reason"] = "page stopped answering during soak (3 consecutive stalls)"
                    save_browser_error(crashed["reason"])
                    print("SOAK CRASH: " + crashed["reason"], flush=True)
                    return False
                except (EOFError, OSError) as exc:
                    crashed["flag"] = True
                    crashed["reason"] = ("page connection closed during soak ({}): renderer likely crashed"
                                         .format(type(exc).__name__))
                    save_browser_error(crashed["reason"])
                    print("SOAK CRASH: " + crashed["reason"], flush=True)
                    return False
                try:
                    data = json.loads(value) if value else {}
                except ValueError:
                    data = {}
                frame = int(data.get("frame") or 0)
                window_fps = 0.0
                if last_frame is not None and now > last_at:
                    window_fps = (frame - last_frame) / (now - last_at)
                    samples.append(window_fps)
                last_frame, last_at = frame, now
                snap = data.get("snap") or {}
                transient_mb = round((snap.get("transientBytes") or 0) / 1048576, 1)
                line = ("SOAK {:6.1f}s frame={} fps={:.1f} javaFps={:.1f} workMs={:.1f} "
                        "presentMs={:.2f} gpuMs={:.1f} heapMB={} liveTex={} liveBuf={} livePipe={} plans={} "
                        "objSlots={} transientMB={} lost={}").format(
                            now - started_at, frame, window_fps, float(data.get("fps") or 0),
                            float(data.get("workAvg") or 0), float(snap.get("presentAvg") or 0),
                            float(snap.get("gpuAvg") or 0),
                            snap.get("heapMB", -1), snap.get("liveTextures", -1),
                            snap.get("liveBuffers", -1), snap.get("livePipelines", -1),
                            snap.get("planTotal", -1), snap.get("objSlots", -1),
                            transient_mb, snap.get("lost") or "")
                record(line)
                print(line, flush=True)
                phases = data.get("phases") or {}
                counters = ("SOAKGPU {:6.1f}s bufMB={:.1f} texMB={:.1f} upMB={:.1f} "
                            "planMiss={} bindSkip={} pipeSkip={} vtxSkip={} idxSkip={} scissorSkip={} "
                            "passHit={} passMiss={} pipeMs={:.1f} shaderMs={:.1f} "
                            "submitMs={:.2f} hooksMs={:.2f} readbackMs={:.2f}").format(
                                now - started_at,
                                float(snap.get("bufferWriteMB") or 0),
                                float(snap.get("textureWriteMB") or 0),
                                float(snap.get("transientUploadMB") or 0),
                                snap.get("planMisses", -1), snap.get("bindSkips", -1),
                                snap.get("pipelineSkips", -1), snap.get("vertexSkips", -1),
                                snap.get("indexSkips", -1), snap.get("scissorSkips", -1),
                                snap.get("beginPassHits", -1), snap.get("beginPassMisses", -1),
                                float(snap.get("pipelineMs") or 0), float(snap.get("shaderMs") or 0),
                                float(phases.get("submitMs") or 0), float(phases.get("hooksMs") or 0),
                                float(phases.get("readbackMs") or 0))
                record(counters)
                print(counters, flush=True)
                if snap.get("lost"):
                    save_browser_error("WebGPU device lost during soak: " + str(snap.get("lost")))
                    return False
            measured = sum(samples) / len(samples) if samples else 0.0
            print("{:7.2f}s SOAK complete: {} samples, mean {:.1f} fps".format(
                time.time() - t0, len(samples), measured), flush=True)
            busy_report("SOAKBUSY", busy)
            if perf_diag:
                print_frame_stats("SOAKSTATS")
            if a.soak_screenshot:
                try:
                    capture(a.soak_screenshot)
                except Exception as exc:
                    print("soak screenshot failed: {}: {}".format(type(exc).__name__, exc), flush=True)
            if "smoke-world=1" not in a.url:
                run_walk()
            if perf_diag and "smoke-world=1" not in a.url:
                run_cpu_bound_soak()
            if a.touch_check:
                run_touch_check()
            if a.pad_check:
                run_pad_check()
            if a.min_fps > 0 and measured < a.min_fps:
                print("SOAK FPS FAIL: {:.1f} < {:.1f}".format(measured, a.min_fps), flush=True)
                return False
            return True

        def perf_metrics():
            """Cumulative renderer metrics, used as deltas around the profile."""
            ws.call("Performance.enable", pump=pump)
            metrics = ws.call("Performance.getMetrics", pump=pump).get("result", {}).get("metrics", [])
            return {m.get("name"): m.get("value") for m in metrics}

        def trace_all(seconds, path, during=None):
            events, ended = [], []

            def listen(msg):
                if msg.get("method") == "Tracing.dataCollected":
                    events.extend(msg["params"]["value"])
                elif msg.get("method") == "Tracing.tracingComplete":
                    ended.append(1)
                else:
                    pump(msg)
            js_value("""(function (w) {
                const G = w.__mcWebGPU; if (!G || G.mwTraced) return 0; G.mwTraced = true;
                const present = G.present, done = G.fenceDone;
                G.present = function () { const r = present.apply(this, arguments);
                    w.performance.mark(/screen=null/.test(String((w.__mc || {})['boot-state'] || '')) ? 'mwp-world' : 'mwp'); return r; };
                G.fenceDone = function (id) { const r = done.call(this, id); if (!r) w.performance.mark('mwf'); return r; };
                return 1; })(document.getElementById('mc-brain').contentWindow)""")
            print("TRACE frame marks", js_value("""(function (w) { const G = w.__mcWebGPU; return [!!G, !!(G && G.mwTraced), G && G.frame,
                String((w.__mc || {})['boot-state'] || '').slice(0, 160)].join(' ') })(document.getElementById('mc-brain').contentWindow)"""), flush=True)
            answer = ws.call("Tracing.start", {"transferMode": "ReportEvents", "traceConfig": {
                "recordMode": "recordContinuously", "traceBufferSizeInKb": 600000, "includedCategories": [
                    "toplevel", "gpu", "viz", "devtools.timeline", "blink.user_timing", "v8", "disabled-by-default-v8.gc"],
                "excludedCategories": ["*"]}}, pump=listen, timeout_sec=60)
            print("TRACE start", json.dumps(answer)[:200], flush=True)
            if during:
                during()
            end = time.time() + seconds
            while time.time() < end:
                msg = ws.recv(min(0.5, max(0.05, end - time.time())))
                if msg:
                    listen(msg)
            ws.call("Tracing.end", pump=listen, timeout_sec=120)
            end = time.time() + 240
            while not ended and time.time() < end:
                msg = ws.recv(0.5)
                if msg:
                    listen(msg)
            with open(path, "w") as f:
                json.dump(events, f)
            print("TRACE {} events, complete={}".format(len(events), bool(ended)), flush=True)

        def profile_both(seconds, label, during=None):
            """CPU profiles of the page and the server worker (a protocol session of its own)."""
            found = []

            def listen(msg):
                if msg.get("method") == "Target.attachedToTarget":
                    found.append(msg["params"])
                elif not msg.get("sessionId"):
                    pump(msg)

            def listen_for(secs):
                end = time.time() + secs
                while time.time() < end:
                    msg = ws.recv(min(0.5, max(0.05, end - time.time())))
                    if msg:
                        listen(msg)

            attach = {"waitForDebuggerOnStart": False, "flatten": True}
            sides = [("page", None)]
            marks_js = "(function (w) { %s })((document.getElementById('mc-brain') || {}).contentWindow || window)"
            try:
                ws.call("Target.setAutoAttach", dict(attach, autoAttach=True), pump=listen, timeout_sec=20)
                listen_for(1.0)
                session = next((f["sessionId"] for f in found
                                if "server-worker" in f["targetInfo"].get("url", "")), None)
                if session:
                    sides.append(("worker", session))
                else:
                    print("WPROF {}: no server worker among {}".format(
                        label, [f["targetInfo"].get("url") for f in found]), flush=True)
                for side, session in sides:
                    ws.call("Profiler.enable", pump=listen, timeout_sec=60, session=session)
                    ws.call("Profiler.setSamplingInterval", {"interval": 500}, pump=listen, timeout_sec=60, session=session)
                    ws.call("Profiler.start", pump=listen, timeout_sec=60, session=session)
                js_value(marks_js % """
                    const G = w.__mcWebGPU, now = () => w.performance.now();
                    const m = w.__mwMarks = { present: [], fence: [], pipe: [], stall: [], gpu: [], visible: 0, cal: 0 };
                    if (G && G.present && !G.mwMarked) {
                        G.mwMarked = true;
                        const present = G.present, done = G.fenceDone, pipe = G.createPipeline;
                        G.present = function () {
                            const r = present.apply(this, arguments), k = w.__mwMarks, t = now();
                            k.present.push(t);
                            if (!k.visible && w.__mcSDL && w.__mcSDL.relative) k.visible = t;
                            return r;
                        };
                        if (done) G.fenceDone = function (id) { const r = done.call(this, id); if (!r) w.__mwMarks.fence.push(now()); return r; };
                        if (pipe) G.createPipeline = function () { const t = now(), r = pipe.apply(this, arguments); w.__mwMarks.pipe.push([t, now() - t]); return r; };
                        // Memory handed to the GPU: [time, kind, bytes]; and how long each submit took to finish.
                        const mark = (proto, name, size) => { const f = proto && proto[name]; if (!f) return; proto[name] = function () {
                            const t = now(), r = f.apply(this, arguments); w.__mwMarks.gpu.push([t, name, size.apply(null, arguments) || 0]);
                            if (name === 'submit') this.onSubmittedWorkDone().then(() => w.__mwMarks.gpu.push([t, 'done', now() - t]));
                            return r; }; };
                        mark(w.GPUDevice && w.GPUDevice.prototype, 'createBuffer', (d) => d.size);
                        mark(w.GPUDevice && w.GPUDevice.prototype, 'createTexture', () => 1);
                        mark(w.GPUQueue && w.GPUQueue.prototype, 'writeBuffer', (b, o, d, s, n) => n === undefined ? d.byteLength : n * (d.BYTES_PER_ELEMENT || 1));
                        mark(w.GPUQueue && w.GPUQueue.prototype, 'writeTexture', () => 1);
                        mark(w.GPUQueue && w.GPUQueue.prototype, 'submit', (l) => l.length);
                        mark(w.GPUCommandEncoder && w.GPUCommandEncoder.prototype, 'copyBufferToBuffer', (a, b, c, d, n) => n);
                        const probe = new w.Worker(w.URL.createObjectURL(new w.Blob(["let last = performance.now(); setInterval(() => {"
                            + " const t = performance.now(); if (t - last > 40) postMessage([performance.timeOrigin + last, t - last]); last = t; }, 5)"])));
                        probe.onmessage = (e) => w.__mwMarks.stall.push([e.data[0] - w.performance.timeOrigin, e.data[1]]);
                    }
                    function mwCalibrate() { const t = now(); while (now() - t < 40) { } return t; }
                    m.cal = mwCalibrate();
                    return 1;""")
                if during:
                    during()
                listen_for(seconds)
                profiles = [(side, ws.call("Profiler.stop", pump=listen, timeout_sec=120, session=session).get(
                    "result", {}).get("profile")) for side, session in sides]
                for side, profile in profiles:
                    if not profile:
                        continue
                    print("WPROF {} {}: {:.0f}s".format(label, side, seconds), flush=True)
                    os.makedirs("build", exist_ok=True)
                    write_json(os.path.join("build", "{}-{}.cpuprofile".format(side, re.sub(r"\W+", "-", label))), profile)
                    summarize_cpu_profile(profile)
                    summarize_inclusive_by_name(profile, top=120)
                    summarize_callers(profile)
                    if side == "page":
                        marks = json.loads(js_value(marks_js % "return JSON.stringify(w.__mwMarks || null);", timeout_sec=60) or "null")
                        if marks and len(marks["present"]) > 2:
                            summarize_gaps(profile, marks)
                    print("WPROF {} {} end".format(label, side), flush=True)
            except (TimeoutError, EOFError, OSError) as exc:
                print("WPROF {} failed: {}: {}".format(label, type(exc).__name__, exc), flush=True)
            finally:
                try:
                    for side, session in sides:
                        ws.call("Profiler.disable", pump=listen, timeout_sec=20, session=session)
                    ws.call("Target.setAutoAttach", dict(attach, autoAttach=False), pump=listen, timeout_sec=20)
                except (TimeoutError, EOFError, OSError):
                    pass

        def run_cpu_profile():
            """Sample the main thread after the soak; the soak itself stays unperturbed."""
            if not a.cpu_profile:
                return
            seconds = max(1.0, a.cpu_profile_seconds)
            print("{:7.2f}s PROFILE start: {:.0f}s at {} us".format(
                time.time() - t0, seconds, a.cpu_profile_interval), flush=True)
            before = {}
            try:
                before = perf_metrics()
                ws.call("Profiler.enable", pump=pump)
                ws.call("Profiler.setSamplingInterval",
                        {"interval": max(100, int(a.cpu_profile_interval))}, pump=pump)
                ws.call("Profiler.start", pump=pump, timeout_sec=30)
            except (TimeoutError, EOFError, OSError) as exc:
                print("PROFILE unavailable: {}: {}".format(type(exc).__name__, exc), flush=True)
                return
            alloc_on = False
            if a.alloc_profile:
                # Every sampled allocation, including the ones already collected: this is the
                # allocation rate per function (what makes the heap saw-tooth), not live bytes.
                try:
                    ws.call("HeapProfiler.enable", pump=pump)
                    ws.call("HeapProfiler.startSampling", {"samplingInterval": 32768,
                            "includeObjectsCollectedByMajorGC": True, "includeObjectsCollectedByMinorGC": True},
                            pump=pump, timeout_sec=30)
                    alloc_on = True
                except (TimeoutError, EOFError, OSError) as exc:
                    print("ALLOC unavailable: {}: {}".format(type(exc).__name__, exc), flush=True)
            end = time.time() + seconds
            while time.time() < end:
                if crashed["flag"]:
                    print("PROFILE stopped: " + crashed["reason"], flush=True)
                    return
                try:
                    msg = ws.recv(0.5)
                except (EOFError, OSError) as exc:
                    print("PROFILE connection closed: {}: {}".format(type(exc).__name__, exc), flush=True)
                    return
                if msg:
                    try:
                        pump(msg)
                    except Exception as exc:
                        print("PROFILE pump error: {}: {}".format(type(exc).__name__, exc), flush=True)
            try:
                response = ws.call("Profiler.stop", pump=pump, timeout_sec=120)
                profile = response.get("result", {}).get("profile")
                if not profile:
                    print("PROFILE: Profiler.stop returned no profile", flush=True)
                    return
                directory = os.path.dirname(a.cpu_profile)
                if directory:
                    os.makedirs(directory, exist_ok=True)
                with open(a.cpu_profile, "w", encoding="utf-8") as handle:
                    json.dump(profile, handle)
                print("PROFILE -> " + a.cpu_profile, flush=True)
                summarize_cpu_profile(profile)
                summarize_inclusive_by_name(profile, top=80)
                summarize_callers(profile)
            except (TimeoutError, EOFError, OSError) as exc:
                print("PROFILE stop failed: {}: {}".format(type(exc).__name__, exc), flush=True)
                return
            if alloc_on:
                try:
                    heap = ws.call("HeapProfiler.stopSampling", pump=pump, timeout_sec=120).get(
                        "result", {}).get("profile")
                    if heap:
                        write_json(a.alloc_profile, heap)
                        print("ALLOC sample over {:.0f}s -> {} (HEAP lines = bytes allocated, collected or not)".format(
                            seconds, a.alloc_profile), flush=True)
                        summarize_heap_sample(heap)
                        print("ALLOC summary end", flush=True)
                except (TimeoutError, EOFError, OSError) as exc:
                    print("ALLOC stop failed: {}: {}".format(type(exc).__name__, exc), flush=True)
            try:
                after = perf_metrics()
                keys = ("TaskDuration", "ScriptDuration", "LayoutDuration",
                        "RecalcStyleDuration", "JSHeapUsedSize", "JSHeapTotalSize")
                window = {k: round(after.get(k, 0) - before.get(k, 0), 3) for k in keys}
                window["windowSec"] = round(seconds, 1)
                window["busyPct"] = round(100.0 * max(0.0, window["TaskDuration"]) / seconds, 1)
                window["scriptPct"] = round(100.0 * max(0.0, window["ScriptDuration"]) / seconds, 1)
                print("PERF " + json.dumps(window), flush=True)
            except (TimeoutError, EOFError, OSError) as exc:
                print("PERF metrics unavailable: {}: {}".format(type(exc).__name__, exc), flush=True)

        def stop_screencast():
            if not cast["on"]:
                return
            cast["on"] = False
            try:
                ws.call("Page.stopScreencast", pump=pump, timeout_sec=20)
            except Exception as exc:
                print("screencast stop failed: " + str(exc), flush=True)
            print("SCREENCAST stop {:.4f} ({} frames)".format(time.time(), cast["n"]), flush=True)

        def run_actions():
            nonlocal actions_done, actions_failed, action_hold_until
            if actions_done:
                return True
            if time.time() > actions_deadline:
                print("actions NOT finished within {:.0f}s".format(a.actions_timeout), flush=True)
                actions_done = True
                actions_failed = True
                return False
            if time.time() < action_hold_until:
                return False
            for act in actions:
                if act["done"]:
                    continue
                if act["kind"] == "pause":
                    # pause=SECONDS: a fixed beat between UI steps (a person reading the screen).
                    act["done"] = True
                    action_hold_until = time.time() + float(act["value"] or 1)
                    print("action pause {}s".format(act["value"]), flush=True)
                    return False
                if act["kind"] == "castoff":
                    act["done"] = True
                    stop_screencast()
                    continue
                if act["kind"] == "wait":
                    try:
                        if js_value("!!(" + act["value"] + ")"):
                            print("action wait done: " + act["value"], flush=True)
                            act["done"] = True
                            continue
                    except TimeoutError:
                        pass
                    return False
                if act["kind"] == "shot":
                    try:
                        capture(act["value"])
                        print("action screenshot -> " + act["value"], flush=True)
                        act["done"] = True
                        if perf_diag:
                            # Start the present-interval histogram at the first
                            # screenshot so world creation/loading is measured too.
                            try:
                                js_value(frame_stats_install_js, timeout_sec=20)
                            except Exception:
                                pass
                    except Exception as exc:
                        # Screenshots are evidence, not a precondition for the
                        # next UI action. A busy software-WebGPU compositor can
                        # refuse a capture request; retrying it forever would
                        # starve the actual clicks.
                        print("action screenshot failed (continuing): " + type(exc).__name__ + ": " + str(exc),
                              flush=True)
                        act["done"] = True
                    return False
                if act["kind"] == "cycle":
                    prefix, _, target = act["value"].partition("|")
                    # The action syntax already implies prefix matching: accept
                    # both "World Type" and "World Type*" so a stray star in a
                    # workflow does not turn into a literal "World Type*" match.
                    prefix = prefix.rstrip("*")
                    try:
                        raw = js_value("(() => { const f = document.getElementById('mc-brain');"
                                       " const w = f && f.contentWindow;"
                                       " return String((w && w.__mc && w.__mc['screen-buttons']) || ''); })()")
                    except TimeoutError:
                        return False
                    if target and target in str(raw or ""):
                        print("action cycle done: " + act["value"], flush=True)
                        act["done"] = True
                        continue
                    # The Java UI publishes widget text only after it renders a
                    # frame. Software WebGPU renders slowly (about ten seconds
                    # per frame on CI), so a fixed settle delay would queue
                    # several clicks into one frame and cycle straight past the
                    # requested value. Wait for screen-buttons to change after
                    # each click, with a timeout fallback in case the value
                    # repeats.
                    raw = str(raw or "")
                    now = time.time()
                    if act["clicks"] and now < act["next_click_at"]:
                        if raw == act["last_raw"]:
                            return False
                        act["next_click_at"] = 0.0
                    spec = prefix + "*"
                    try:
                        found = js_value(find_button_js % json.dumps(spec))
                    except TimeoutError:
                        return False
                    if not found:
                        # Stay quiet for the first attempts, then report why the
                        # action cannot progress instead of burning the action
                        # deadline without a single line in the log.
                        if now - act.get("last_miss", 0.0) >= 30.0:
                            print("action cycle: no button matching {!r} on {}".format(
                                spec, raw.split(" | ")[0][:120]), flush=True)
                            act["last_miss"] = now
                        return False
                    if act["clicks"] >= 16:
                        print("action cycle gave up after 16 clicks: " + act["value"], flush=True)
                        act["done"] = True
                        continue
                    if not click_at(found["x"], found["y"]):
                        return False
                    act["clicks"] += 1
                    act["last_raw"] = raw
                    act["next_click_at"] = now + 30.0
                    action_hold_until = time.time() + a.action_settle
                    print("action cycle click {}/16 {} at {:.1f},{:.1f}".format(
                        act["clicks"], found["label"], found["x"], found["y"]), flush=True)
                    return False
                # click
                try:
                    found = js_value(find_button_js % json.dumps(act["value"]))
                except TimeoutError:
                    return False
                if not found:
                    return False
                if not click_at(found["x"], found["y"]):
                    return False
                print("action click '{}' on {} at {:.1f},{:.1f}".format(
                    found["label"], found["screen"].split('.')[-1], found["x"], found["y"]),
                    flush=True)
                act["done"] = True
                action_hold_until = time.time() + a.action_settle
                return False
            actions_done = True
            return True

        def write_json(path, data):
            directory = os.path.dirname(path)
            if directory:
                os.makedirs(directory, exist_ok=True)
            with open(path, "w", encoding="utf-8") as handle:
                json.dump(data, handle)

        class ProfileWindow:
            """A CPU profile and/or heap sample between two page conditions (one poll a second)."""

            def __init__(self, name, cpu_path, heap_path, start_js, stop_js, max_seconds, interval):
                self.name, self.cpu_path, self.heap_path = name, cpu_path, heap_path
                self.start_js, self.stop_js = start_js, stop_js
                self.max_seconds, self.interval = max_seconds, interval
                self.state, self.t, self.polled = "idle", 0.0, 0.0

            def poll(self, final=False):
                if self.state == "done" or (not self.cpu_path and not self.heap_path):
                    return
                if not final and time.time() - self.polled < 1.0:
                    return
                self.polled = time.time()
                if self.state == "idle":
                    if final:
                        return
                    try:
                        if self.start_js and not js_value("!!(" + self.start_js + ")", timeout_sec=5):
                            return
                        if self.cpu_path:
                            ws.call("Profiler.enable", pump=pump)
                            ws.call("Profiler.setSamplingInterval",
                                    {"interval": max(100, int(self.interval))}, pump=pump)
                            ws.call("Profiler.start", pump=pump, timeout_sec=30)
                        if self.heap_path:
                            ws.call("HeapProfiler.enable", pump=pump)
                            ws.call("HeapProfiler.startSampling", {"samplingInterval": 65536},
                                    pump=pump, timeout_sec=30)
                    except TimeoutError:
                        return
                    except (EOFError, OSError) as exc:
                        print("{} unavailable: {}: {}".format(self.name, type(exc).__name__, exc), flush=True)
                        self.state = "done"
                        return
                    self.state, self.t = "running", time.time()
                    print("{:7.2f}s {} start".format(time.time() - t0, self.name), flush=True)
                    return
                stop = final or time.time() - self.t > self.max_seconds
                if not stop:
                    try:
                        stop = bool(js_value("!!(" + self.stop_js + ")", timeout_sec=5))
                    except TimeoutError:
                        stop = False
                if not stop:
                    return
                self.state = "done"
                took = time.time() - self.t
                if self.cpu_path:
                    try:
                        profile = ws.call("Profiler.stop", pump=pump, timeout_sec=120).get(
                            "result", {}).get("profile")
                        if profile:
                            write_json(self.cpu_path, profile)
                            print("{:7.2f}s {} stop after {:.1f}s -> {}".format(
                                time.time() - t0, self.name, took, self.cpu_path), flush=True)
                            print("{} summary follows (PROFILE lines until the next marker)".format(self.name),
                                  flush=True)
                            summarize_cpu_profile(profile)
                            summarize_inclusive_by_name(profile, top=90)
                            print("{} summary end".format(self.name), flush=True)
                        else:
                            print("{}: Profiler.stop returned no profile".format(self.name), flush=True)
                    except (TimeoutError, EOFError, OSError) as exc:
                        print("{} stop failed: {}: {}".format(self.name, type(exc).__name__, exc), flush=True)
                if self.heap_path:
                    try:
                        heap = ws.call("HeapProfiler.stopSampling", pump=pump, timeout_sec=120).get(
                            "result", {}).get("profile")
                        if heap:
                            write_json(self.heap_path, heap)
                            print("{} heap sample -> {}".format(self.name, self.heap_path), flush=True)
                            summarize_heap_sample(heap)
                    except (TimeoutError, EOFError, OSError) as exc:
                        print("{} heap stop failed: {}: {}".format(self.name, type(exc).__name__, exc),
                              flush=True)

        profile_windows = [
            ProfileWindow("BOOTPROFILE", a.boot_profile, a.boot_heap_sample, "",
                          a.boot_profile_stop_js, 600.0, a.load_profile_interval),
            ProfileWindow("LOADPROFILE", a.load_profile, None, a.load_profile_start_js,
                          a.load_profile_stop_js, a.load_profile_max_seconds, a.load_profile_interval),
        ]

        def poll_load_profile(final=False):
            for window in profile_windows:
                window.poll(final)

        deadline = time.time() + a.timeout
        last_state = 0.0
        last_action = 0.0
        while time.time() < deadline:
            poll_load_profile()
            try:
                msg = ws.recv(0.5)
            except (EOFError, OSError) as exc:
                crashed["flag"] = True
                crashed["reason"] = ("DevTools connection closed ({}): renderer likely crashed (Aw Snap)"
                                     .format(type(exc).__name__))
                save_browser_error(crashed["reason"])
                print("{:7.2f}s CRASH: {}".format(time.time() - t0, crashed["reason"]), flush=True)
                break
            if crashed["flag"]:
                print("{:7.2f}s CRASH: {}".format(time.time() - t0, crashed["reason"]), flush=True)
                break
            if msg:
                pump(msg)
                if not actions_done and time.time() - last_action >= 0.4:
                    last_action = time.time()
                    run_actions()
                continue
            if not actions_done:
                if time.time() - last_action >= 0.2:
                    last_action = time.time()
                    run_actions()
                if not actions_done:
                    try:
                        failed = ws.call("Runtime.evaluate",
                                         {"expression": fail_js, "returnByValue": True},
                                         pump=pump, timeout_sec=10)
                        if failed.get("result", {}).get("result", {}).get("value"):
                            print(f"{time.time() - t0:7.2f}s page reported failure", flush=True)
                            break
                    except TimeoutError:
                        pass
                    continue
            if a.state_every and time.time() - last_state >= a.state_every:
                last_state = time.time()
                try:
                    r = ws.call("Runtime.evaluate", {"expression": state_js, "returnByValue": True},
                                pump=pump, timeout_sec=5)
                    value = r.get("result", {}).get("result", {}).get("value")
                    line = "{:7.2f}s STATE: {}".format(time.time() - t0, value)
                    record(line)
                    print(line[:12000], flush=True)
                except TimeoutError:
                    print(f"{time.time() - t0:7.2f}s STATE: evaluate stalled; main thread may be blocked", flush=True)
            try:
                r = ws.call("Runtime.evaluate", {"expression": f"!!({a.until_js})", "returnByValue": True},
                            pump=pump, timeout_sec=10)
            except TimeoutError:
                print(f"{time.time() - t0:7.2f}s CDP evaluate stalled; main thread may be blocked", flush=True)
                continue
            if r.get("result", {}).get("result", {}).get("value"):
                ok = True
                break
            try:
                failed = ws.call("Runtime.evaluate", {"expression": fail_js, "returnByValue": True},
                                 pump=pump, timeout_sec=10)
                if failed.get("result", {}).get("result", {}).get("value"):
                    print(f"{time.time() - t0:7.2f}s page reported failure", flush=True)
                    break
            except TimeoutError:
                pass
        if actions_failed:
            ok = False
        poll_load_profile(final=True)
        print(f"{time.time() - t0:7.2f}s condition {'met' if ok else 'NOT met (timeout)'}", flush=True)
        # Capture the visible page as soon as the wait condition is met: this is the
        # only direct evidence that the real client (not just its logs) rendered.
        if a.screenshot and ok:
            try:
                capture(a.screenshot)
            except Exception as exc:
                print(f"screenshot unavailable: {type(exc).__name__}: {exc}", flush=True)
        if not ok:
            try:
                state_expr = "JSON.stringify({url:location.href,readyState:document.readyState,title:document.title,body:(document.body&&document.body.innerText||'').slice(0,4000),mc:window.__mc||null,bodyReady:window.__mcBodyReady,bodyError:window.__mcBodyError,bridge:window.mcBridge&&window.mcBridge.state?{error:window.mcBridge.state.error,sections:window.mcBridge.state.sections}:null,iframe:(()=>{const f=document.getElementById('mc-brain');return f?{src:f.src,readyState:f.contentDocument&&f.contentDocument.readyState,mc:f.contentWindow&&f.contentWindow.__mc}:null})()})"
                state_result = ws.call("Runtime.evaluate", {"expression": state_expr, "returnByValue": True}, pump=pump, timeout_sec=10)
                state_value = state_result.get("result", {}).get("result", {}).get("value")
                if state_value:
                    save_browser_error("CDP timeout page state: " + str(state_value))
                    print("timeout page state: " + str(state_value)[:8000], flush=True)
            except Exception as exc:
                save_browser_error("Could not read timeout page state: " + type(exc).__name__ + ": " + str(exc))
            diagnostic_path = a.screenshot or "cdp-timeout.png"
            try:
                capture(diagnostic_path)
                print(f"timeout screenshot -> {diagnostic_path}", flush=True)
            except Exception as exc:
                print(f"timeout screenshot unavailable: {type(exc).__name__}: {exc}", flush=True)
        if ok and a.shots:
            special = {"F1": 112, "F2": 113, "F3": 114, "F5": 116, "Escape": 27, "Enter": 13}

            def press(key_name):
                vk = special.get(key_name)
                base = {"key": key_name, "code": key_name, "windowsVirtualKeyCode": vk or 0,
                        "nativeVirtualKeyCode": vk or 0}
                ws.call("Input.dispatchKeyEvent", dict(base, type="rawKeyDown"), pump=pump, timeout_sec=20)
                time.sleep(0.06)
                ws.call("Input.dispatchKeyEvent", dict(base, type="keyUp"), pump=pump, timeout_sec=20)

            # The game maps KeyboardEvent.code to scancodes (sdl.js) and takes typed text from
            # KeyboardEvent.key, so every character needs its real US-layout code: with an empty
            # code, "/" never opened chat and the command letters fired keybinds instead (E opened
            # the inventory, P the friends list).
            punct = {" ": ("Space", 32, False), "/": ("Slash", 191, False), "?": ("Slash", 191, True),
                     "~": ("Backquote", 192, True), "`": ("Backquote", 192, False),
                     "@": ("Digit2", 50, True), "-": ("Minus", 189, False), "_": ("Minus", 189, True),
                     "=": ("Equal", 187, False), "+": ("Equal", 187, True), ".": ("Period", 190, False),
                     ",": ("Comma", 188, False), ";": ("Semicolon", 186, False), ":": ("Semicolon", 186, True),
                     "'": ("Quote", 222, False), '"': ("Quote", 222, True), "[": ("BracketLeft", 219, False),
                     "]": ("BracketRight", 221, False), "{": ("BracketLeft", 219, True),
                     "}": ("BracketRight", 221, True), "!": ("Digit1", 49, True), "#": ("Digit3", 51, True)}

            def type_char(ch):
                if "a" <= ch <= "z" or "A" <= ch <= "Z":
                    code, vk, shift = "Key" + ch.upper(), ord(ch.upper()), ch.isupper()
                elif "0" <= ch <= "9":
                    code, vk, shift = "Digit" + ch, ord(ch), False
                elif ch in punct:
                    code, vk, shift = punct[ch]
                else:
                    ws.call("Input.insertText", {"text": ch}, pump=pump, timeout_sec=20)
                    time.sleep(0.015)
                    return
                base = {"key": ch, "code": code, "windowsVirtualKeyCode": vk, "nativeVirtualKeyCode": vk,
                        "modifiers": 8 if shift else 0}
                ws.call("Input.dispatchKeyEvent", dict(base, type="keyDown", text=ch), pump=pump, timeout_sec=20)
                ws.call("Input.dispatchKeyEvent", dict(base, type="keyUp"), pump=pump, timeout_sec=20)
                time.sleep(0.02)

            brain_js = ("(function(){ var f = document.getElementById('mc-brain'); var w = f && f.contentWindow;"
                        " return w || window; })()")

            def in_game(expr, timeout_sec=20):
                """Evaluates `expr` with `w` bound to the game frame's window."""
                return js_value("(function(w){ return (" + expr + "); })(" + brain_js + ")", timeout_sec=timeout_sec)

            def screen_name():
                state = in_game("String((w.__mc || {})['boot-state'] || '')", timeout_sec=10)
                hit = re.search(r"screen=(\S+)", state if isinstance(state, str) else "")
                return hit.group(1) if hit else ""

            def wait_screen(pred, timeout):
                deadline = time.time() + timeout
                while time.time() < deadline:
                    if pred(screen_name()):
                        return True
                    pump_for(0.25)
                return False

            cmd_sent = [None]
            quiet_cmds = [False]   # command feedback is off: do not wait for replies

            def server_replies():
                """Command feedback lines so far (every command used here prints exactly one)."""
                return sum(1 for line in chat_feed if not re.search(r"\[CHAT\]\s*<[^>]+>", line))

            def run_command(text, verify=True):
                """Types a chat command. Waits for the chat screen to really open before
                typing (at a few fps, letters typed too early fired keybinds or were lost)
                and checks the chat log: a "<Player> ..." line means it went out as chat."""
                text = text.strip()
                if not text.startswith("/"):
                    text = "/" + text
                if cmd_sent[0] is None:
                    cmd_sent[0] = server_replies()   # chat lines from before the first command
                for attempt in range(3):
                    if "ChatScreen" in screen_name():
                        # Left open by an earlier try: what is in its text field is unknown.
                        press("Escape")
                        wait_screen(lambda n: "ChatScreen" not in n, 15)
                    if "ChatScreen" not in screen_name():
                        wait_screen(lambda n: n == "null", 20)
                        type_char("/")          # opens chat with the slash already typed
                        if not wait_screen(lambda n: "ChatScreen" in n, 15):
                            print("CMD chat did not open (try {}): {}".format(attempt + 1, text), flush=True)
                            continue
                        time.sleep(0.3)
                    mark = len(chat_feed)
                    for ch in text[1:]:
                        type_char(ch)
                    time.sleep(0.3)
                    press("Enter")
                    wait_screen(lambda n: "ChatScreen" not in n, 15)
                    # With command feedback turned off (clips: no chat lines in the picture) the
                    # server sends no replies to wait for.
                    if re.search(r"send_?[cC]ommand_?[fF]eedback\s+false", text):
                        quiet_cmds[0] = True
                    elif re.search(r"send_?[cC]ommand_?[fF]eedback\s+true", text):
                        quiet_cmds[0] = False
                        time.sleep(1.0)
                        cmd_sent[0] = server_replies()
                        return True
                    if quiet_cmds[0]:
                        time.sleep(0.4)
                        return True
                    # The integrated server can answer many seconds later when the client
                    # runs at a few fps; wait until every command sent so far has been
                    # answered so a reply to an earlier command is never taken for this one.
                    cmd_sent[0] += 1
                    deadline = time.time() + 60
                    as_chat = False
                    while time.time() < deadline:
                        if any(re.search(r"\[CHAT\]\s*<[^>]+>", line) for line in chat_feed[mark:]):
                            as_chat = True
                            break
                        if server_replies() >= cmd_sent[0]:
                            return True
                        pump_for(0.3)
                    if not as_chat:
                        print("CMD no reply within 60 s: " + text, flush=True)
                        cmd_sent[0] = server_replies()
                        return True
                    cmd_sent[0] -= 1
                    print("CMD went out as chat, retrying: " + text, flush=True)
                return False

            def tp_reply(text):
                """Runs a teleport command and returns the (x, y, z) the server reports, or None."""
                mark = len(chat_feed)
                run_command(text)
                deadline = time.time() + 15
                while time.time() < deadline:
                    for line in chat_feed[mark:]:
                        hit = re.search(r"Teleported .+? to (-?[\d.]+), (-?[\d.]+), (-?[\d.]+)", line)
                        if hit:
                            return tuple(float(v) for v in hit.groups())
                    pump_for(0.3)
                return None

            def surface_y(x, z, heightmap="world_surface"):
                """Height of the top block at x, z (trees and water included for world_surface)."""
                got = tp_reply("/execute positioned {:.1f} 0 {:.1f} positioned over {} run tp @s ~ ~ ~".format(x, z, heightmap))
                return got[1] if got else None

            def place_camera(x, z, o, ty_hint=None):
                """Spectator camera `back` blocks from (x, z) along `yaw`, `dy` above the target's
                surface and always clear of the ground: at least 6 blocks over its own column and
                4 over the column halfway to the target, so it never sits inside terrain or trees.
                It looks at the target `fy` above its surface. Under water (dy < 0) the camera stays
                between the sea floor and the surface."""
                yaw = float(o.get("yaw", 45))
                back = float(o.get("back", 40))
                dy = float(o.get("dy", 24))
                fy = float(o.get("fy", 4))
                cx = x + back * math.sin(math.radians(yaw))
                cz = z - back * math.cos(math.radians(yaw))
                run_command("/tp @s {:.1f} 230 {:.1f}".format(cx, cz))
                pump_for(float(o.get("preload", 6)))
                ty = surface_y(x, z)
                cy = surface_y(cx, cz)
                if ty is None or cy is None:
                    # No height answer: fall back to the old relative placement, high up.
                    run_command("/execute positioned {:.1f} 0 {:.1f} positioned over world_surface run tp @s ~ ~{:.1f} ~"
                                " facing {} ~{:.1f} {}".format(cx, cz, max(dy, 12.0), x, fy, z))
                    return True
                if dy < 0:
                    floor = surface_y(cx, cz, "ocean_floor")
                    camy = cy + dy
                    if floor is not None:
                        camy = max(min(camy, cy - 1.5), floor + 2.5)
                else:
                    my = surface_y((x + cx) / 2, (z + cz) / 2)
                    camy = max(ty + dy, cy + max(6.0, 0.4 * dy), (my if my is not None else cy) + 4.0)
                run_command("/tp @s {:.1f} {:.1f} {:.1f} facing {} {:.1f} {}".format(cx, camy, cz, x, ty + fy, z))
                print("CAMERA at {:.0f} {:.0f} {:.0f} (ground {:.0f}, target ground {:.0f}) -> {} {}".format(
                    cx, camy, cz, cy, ty, x, z), flush=True)
                return True

            def go_to(spec):
                """goto=structure:#minecraft:village@back=60,dy=30,yaw=45 (or biome:...).
                Several targets may be given as a|b|c: the first one found is used.

                Runs /locate, reads "is at [x, y, z]" from the chat log and places the camera
                with place_camera. abs=1 (the Nether, where the surface is the roof) lands on
                solid ground there with /spreadplayers instead and looks out from `dy` above it.
                """
                what, _, opts = spec.partition("@")
                o = {}
                for part in opts.split(","):
                    k, _, v = part.partition("=")
                    if k.strip():
                        o[k.strip()] = v.strip()
                found = None
                used = None
                for cand in what.split("|"):
                    kind_, _, ident = cand.strip().partition(":")
                    mark = len(chat_feed)
                    run_command("/locate {} {}".format(kind_, ident), verify=False)
                    deadline = time.time() + float(o.get("timeout", 60))
                    found = None
                    while time.time() < deadline and found is None:
                        pump_for(0.5)
                        for line in chat_feed[mark:]:
                            hit = re.search(r"is at \[(-?\d+), (~|-?\d+), (-?\d+)\]", line)
                            if hit:
                                found = hit.groups()
                                break
                            if "Could not find" in line or "There is no" in line or "Unknown" in line or "Incorrect" in line:
                                found = ()
                                break
                    if found:
                        used = cand.strip()
                        break
                if not found:
                    print("GOTO {} failed: {}".format(what, "not found" if found == () else "no chat answer"), flush=True)
                    return False
                x, y, z = int(found[0]), found[1], int(found[2])
                if o.get("abs") == "1":
                    yaw = float(o.get("yaw", 45))
                    pitch = float(o.get("pitch", 12))
                    mark = len(chat_feed)
                    run_command("/spreadplayers {} {} 0 24 under 100 false @s".format(x, z))
                    spread = any("Spread" in line for line in chat_feed[mark:])
                    if spread:
                        run_command("/tp @s ~ ~{:.1f} ~ {:.0f} {:.0f}".format(float(o.get("dy", 3)), yaw, pitch))
                    else:
                        ty = (int(y) if y != "~" else 70) + float(o.get("dy", 4))
                        run_command("/tp @s {} {:.1f} {} {:.0f} {:.0f}".format(x, ty, z, yaw, pitch))
                else:
                    place_camera(x, z, o)
                print("GOTO {} at {} {} {}".format(used, x, y, z), flush=True)
                return True

            lost = [False]   # a goto failed: skip shots until the camera is placed again
            rec_name = [None]  # the clip being recorded (rec= ... recstop)
            cmd_mark = [0]     # chat lines before the last cmd= step, for expect=

            def check(passed, what):
                """Prints the result of an expect step; a failed one fails the run."""
                print("{:7.2f}s CHECK {} {}".format(time.time() - t0, "PASS" if passed else "FAIL", what), flush=True)
                if not passed:
                    shot_failures.append(what)

            def click_button(spec):
                deadline = time.time() + 30
                found = None
                while found is None and time.time() < deadline:
                    found = js_value(find_button_js % json.dumps(spec))
                    if not found:
                        pump_for(0.5)
                check(bool(found) and bool(click_at(found["x"], found["y"])), "click " + spec)

            os.makedirs(os.path.join("build", "shots"), exist_ok=True)
            taken = 0
            for raw in a.shots.split(";"):
                kind, _, value = raw.strip().partition("=")
                kind, value = kind.strip().lower(), value.strip()
                try:
                    if kind == "caststop":
                        stop_screencast()
                    elif kind == "cmd" and value:
                        cmd_mark[0] = len(chat_feed)
                        run_command(value)
                    elif kind == "expect" and value:
                        # expect=REGEX: a chat line since the last cmd= matches within 20 s.
                        deadline = time.time() + 20
                        while not any(re.search(value, line) for line in chat_feed[cmd_mark[0]:]) and time.time() < deadline:
                            pump_for(0.3)
                        lines = chat_feed[cmd_mark[0]:]
                        check(any(re.search(value, line) for line in lines),
                              value + " <- " + " / ".join(line.split("[CHAT]")[-1].strip()[:160] for line in lines[-3:]))
                    elif kind == "until" and value:
                        # until=REGEX@@/command@@SECONDS: repeat the command until a reply matches.
                        want, command, limit = (part.strip() for part in value.split("@@"))
                        deadline = time.time() + float(limit)
                        hit = None
                        while hit is None and time.time() < deadline:
                            mark = len(chat_feed)
                            run_command(command)
                            pump_for(1.0)
                            hit = next((line for line in chat_feed[mark:] if re.search(want, line)), None)
                        check(hit is not None, command + " -> " + (hit.split("[CHAT]")[-1].strip()[:160] if hit else
                              "no '" + want + "' in " + limit + " s; last: " + " / ".join(chat_feed[-2:])[-240:]))
                    elif kind == "expectscreen" and value:
                        # expectscreen=NAME@SECONDS: the Java screen's class name contains NAME ("null": no screen).
                        want, _, limit = value.partition("@")
                        check(wait_screen(lambda n: n == "null" if want == "null" else want in n, float(limit or 30)),
                              "screen " + want + " (now " + (screen_name() or "?") + ")")
                    elif kind == "expectjs" and value:
                        # expectjs=EXPRESSION@@SECONDS: true in the game frame (w: its window) within that time.
                        expr, _, limit = value.partition("@@")
                        deadline = time.time() + float(limit or 20)
                        got = in_game(expr)
                        while not got and time.time() < deadline:
                            pump_for(0.5)
                            got = in_game(expr)
                        check(bool(got), "js " + expr[:200])
                    elif kind == "measure" and value:
                        label, secs, mode = (value.split("@") + ["look"])[:3]
                        got = js_value(measure_arm_js + "((document.getElementById('mc-brain') || {}).contentWindow, %s, %f, %s)"
                                       % (json.dumps(label), float(secs), json.dumps(mode)))
                        check(got == "armed", "measure " + label + ": " + str(got))
                    elif kind == "measured" and value:
                        # measured=LABEL@SECONDS: waits that long for the result and prints it.
                        label, _, limit = value.partition("@")
                        check(print_measured(label, float(limit or 120)), "measured " + label)
                    elif kind == "type" and value:
                        for ch in value:
                            type_char(ch)
                    elif kind == "wprof" and value:
                        # wprof=SECONDS@NAME[@STEP]: CPU profiles of the page and its server worker, at the same
                        # time. STEP (click=...) runs once both are recording.
                        secs, label, step = (value.split("@", 2) + ["", ""])[:3]
                        profile_both(float(secs), label or "worker", (lambda: click_button(step.partition("=")[2])) if step else None)
                    elif kind == "alloc" and value:
                        # alloc=DELAY,SECONDS@STEP: what allocates on the page and in the server worker during play.
                        secs, _, step = value.partition("@")
                        delay, secs = (float(v) for v in secs.split(","))
                        found = []

                        def on(msg):
                            if msg.get("method") == "Target.attachedToTarget":
                                found.append(msg["params"])
                            elif not msg.get("sessionId"):
                                pump(msg)

                        def run_for(sec):
                            end = time.time() + sec
                            while time.time() < end:
                                msg = ws.recv(0.3)
                                if msg:
                                    on(msg)
                        if step:
                            click_button(step.partition("=")[2])
                        run_for(delay)
                        ws.call("Target.setAutoAttach", {"autoAttach": True, "waitForDebuggerOnStart": False, "flatten": True}, pump=on, timeout_sec=20)
                        run_for(1)
                        sides = [("page", None)] + [("worker", f["sessionId"]) for f in found if "server-worker" in f["targetInfo"]["url"]][:1]
                        for side, session in sides:
                            ws.call("HeapProfiler.enable", pump=on, session=session, timeout_sec=30)
                            ws.call("HeapProfiler.startSampling", {"samplingInterval": 65536, "includeObjectsCollectedByMajorGC": True,
                                    "includeObjectsCollectedByMinorGC": True}, pump=on, session=session, timeout_sec=30)
                        run_for(secs)
                        for side, session in sides:
                            heap = ws.call("HeapProfiler.stopSampling", pump=on, session=session, timeout_sec=120).get("result", {}).get("profile")
                            print("ALLOC {} over {:.0f} s".format(side, secs), flush=True)
                            summarize_heap_sample(heap or {}, top=60)
                    elif kind == "trace" and value:
                        # trace=SECONDS@FILE[@STEP]: every process and thread of the browser, for trace-gaps.py.
                        secs, path, step = (value.split("@", 2) + ["", ""])[:3]
                        trace_all(float(secs), path, (lambda: click_button(step.partition("=")[2])) if step else None)
                    elif kind == "reload":
                        # A new visit of the same browser: storage stays, everything else starts over.
                        ws.call("Page.reload", {}, pump=pump, timeout_sec=30)
                        pump_for(4)
                    elif kind == "click" and value:
                        # click=Label@Screen: click a button of the Java UI, waiting up to 30 s for it.
                        click_button(value)
                    elif kind == "goto" and value:
                        lost[0] = not go_to(value)
                    elif kind == "here":
                        lost[0] = False
                    elif kind == "profile":
                        # profile=SECONDS: CPU-profile the main thread now (during gameplay), with
                        # the same PROFILE summary lines as the post-soak profile.
                        if not a.cpu_profile:
                            a.cpu_profile = "build/shot-profile.json"
                        a.cpu_profile_seconds = float(value or 15)
                        run_cpu_profile()
                    elif kind == "statsreset":
                        # Start a fresh present-interval window (frame times of what follows).
                        js_value(frame_stats_install_js, timeout_sec=30)
                        js_value(frame_stats_read_js, timeout_sec=30)
                        print("STATS reset", flush=True)
                    elif kind == "stats":
                        print_frame_stats("STATS " + (value or "window"))
                    elif kind == "smooth":
                        # smooth=MAXSEC[,FPS]: wait (off camera) until world generation around the
                        # player has drained: two 3 s windows in a row at FPS (default 30) or better.
                        parts = (value or "120").split(",")
                        limit = float(parts[0] or 120)
                        want = float(parts[1]) if len(parts) > 1 else 30.0
                        js_value(frame_stats_install_js, timeout_sec=30)
                        js_value(frame_stats_read_js, timeout_sec=30)
                        t_start, good, last = time.time(), 0, {}
                        while time.time() - t_start < limit and good < 2:
                            pump_for(3.0)
                            try:
                                last = json.loads(js_value(frame_stats_read_js, timeout_sec=30) or "{}")
                            except Exception:
                                last = {}
                            mean = float(last.get("mean") or 1e9)
                            p95 = float(last.get("p95") or 1e9)
                            good = good + 1 if (mean <= 1000.0 / want and p95 <= 1000.0 / want * 1.6) else 0
                        print("SMOOTH {:.1f}s good={} mean={:.1f} p95={:.1f}".format(
                            time.time() - t_start, good, float(last.get("mean") or 0), float(last.get("p95") or 0)), flush=True)
                    elif kind == "settle":
                        # Wait for the visible chunks to finish building: the number of chunk
                        # sections drawn per frame must hold still for 3 s (and 20 frames).
                        limit = float(value or 30)
                        t_start = time.time()
                        last, since, frames0, draws = None, None, 0, 0
                        while time.time() - t_start < limit:
                            v = in_game("(function(g){ return g ? [g.terrainDraws || 0, g.frame || 0] : null; })(w.__mcWebGPU)",
                                        timeout_sec=10)
                            now = time.time()
                            if isinstance(v, list) and len(v) == 2:
                                draws = v[0]
                                if v[0] != last:
                                    last, since, frames0 = v[0], now, v[1]
                                elif now - since >= 3.0 and v[1] - frames0 >= 20:
                                    break
                            pump_for(0.5)
                        print("SETTLE {:.1f}s ({} sections)".format(time.time() - t_start, draws), flush=True)
                    elif kind == "at" and value:
                        # at=X,Z@back=40,dy=24,yaw=45,fy=4: camera placed like goto, around X,Z (no /locate)
                        where, _, opts = value.partition("@")
                        xs, _, zs = where.partition(",")
                        o = {}
                        for part in opts.split(","):
                            k, _, v = part.partition("=")
                            if k.strip():
                                o[k.strip()] = v.strip()
                        place_camera(int(float(xs)), int(float(zs)), o)
                        lost[0] = False
                    elif kind == "fx" and value:
                        r = in_game("(function(g){ if (!g || !g.setShaders) return 'no gpu'; g.setShaders(%s);"
                                    " return 'shaders ' + g.shaders; })(w.__mcWebGPU)" % ("true" if value == "1" else "false"))
                        print("FX {}".format(r), flush=True)
                    elif kind == "tune" and value:
                        vals = [float(v) for v in value.split(",")][:4]
                        in_game("(function(g){ if (g && g.wfx) g.wfx.tune = %s; return 1; })(w.__mcWebGPU)" % json.dumps(vals))
                    elif kind == "js" and value:
                        print("JS {} => {}".format(value[:60], in_game(value)), flush=True)
                    elif kind == "key" and value:
                        press(value)
                    elif kind in ("down", "up") and value:
                        # Hold or release a key through the SDL shim (walking, sprinting, gliding).
                        in_game("(w.__mcSDL && w.__mcSDL.injectKey(%s, %s), 1)" % (json.dumps(value), "true" if kind == "down" else "false"))
                    elif kind == "tap" and value:
                        in_game("(w.__mcSDL && (w.__mcSDL.injectKey(%s, true), w.setTimeout(function(){ w.__mcSDL.injectKey(%s, false); }, 90)), 1)"
                                % (json.dumps(value), json.dumps(value)))
                    elif kind == "btn" and value:
                        # Mouse button click in the game: left (attack) or right (use: fireworks, shields).
                        # btn=right800 holds it for 800 ms (raising a shield).
                        b = 2 if value.startswith("r") else 0
                        hold = int(re.sub(r"\D", "", value) or 90)
                        in_game("(w.__mcSDL && (w.__mcSDL.injectButton(%d, true), w.setTimeout(function(){ w.__mcSDL.injectButton(%d, false); }, %d)), 1)"
                                % (b, b, hold))
                    elif kind == "pan" and value:
                        # pan=yaw_deg_per_s,pitch_deg_per_s,seconds: a smooth camera turn driven from the
                        # page's animation frames (0.15 degrees per mouse unit at default sensitivity),
                        # running while the next steps (recording, waits) go on.
                        yaw, pitch, secs = ([float(v) for v in value.split(",")] + [0, 0, 0])[:3]
                        in_game("""(function(w){
                            if (w.__mwPan) w.cancelAnimationFrame(w.__mwPan.id);
                            var st = { id: 0, t: performance.now(), end: performance.now() + %f, ax: 0, ay: 0 };
                            function f() {
                              var now = performance.now(), dt = Math.min(now - st.t, 100) / 1000;
                              st.t = now;
                              if (now > st.end) { w.__mwPan = null; return; }
                              st.ax += %f / 0.15 * dt; st.ay += %f / 0.15 * dt;
                              var dx = Math.trunc(st.ax), dy = Math.trunc(st.ay);
                              st.ax -= dx; st.ay -= dy;
                              if ((dx || dy) && w.__mcSDL) w.__mcSDL.injectMouse(dx, dy);
                              st.id = w.requestAnimationFrame(f);
                            }
                            st.id = w.requestAnimationFrame(f);
                            w.__mwPan = st;
                            return 1;
                        })(w)""" % (secs * 1000.0, yaw, pitch))
                    elif kind == "rec" and value:
                        r = in_game("JSON.stringify(w.__mcWebGPU && w.__mcWebGPU.startRecording ? w.__mcWebGPU.startRecording({ fps: 60 }) : { ok: false, error: 'no recorder' })")
                        rec_name[0] = re.sub(r"[^A-Za-z0-9_.-]+", "-", value)[:80]
                        print("REC start {} {}".format(rec_name[0], r), flush=True)
                    elif kind == "recstop":
                        name = rec_name[0] or "clip"
                        rec_name[0] = None
                        brain = "(document.getElementById('mc-brain') && document.getElementById('mc-brain').contentWindow) || window"
                        info = js_await("(async () => { const w = %s; return JSON.stringify(await w.__mcWebGPU.stopRecording()); })()" % brain,
                                        timeout_sec=60)
                        meta = json.loads(info) if isinstance(info, str) else {}
                        size = int(meta.get("size") or 0)
                        if not meta.get("ok") or not size:
                            print("VIDEO {} failed: {}".format(name, info), flush=True)
                        else:
                            ext = ".mp4" if "mp4" in str(meta.get("mime")) else ".webm"
                            os.makedirs(os.path.join("build", "videos"), exist_ok=True)
                            vpath = os.path.join("build", "videos", name + ext)
                            step = 3 * 1048576
                            with open(vpath, "wb") as handle:
                                for off in range(0, size, step):
                                    b64 = js_await("(async () => { const w = %s; return await w.__mcWebGPU.recordingChunk(%d, %d); })()"
                                                   % (brain, off, step), timeout_sec=60)
                                    handle.write(base64.b64decode(b64 or ""))
                            js_value("(function(){ const w = %s; return w.__mcWebGPU.dropRecording(); })()" % brain)
                            print("VIDEO {} {} bytes {}s {} {}".format(vpath, os.path.getsize(vpath), meta.get("seconds"),
                                  meta.get("mime"), meta.get("error") or "ok"), flush=True)
                    elif kind == "char" and value:
                        # A typed key with its real code (e opens the inventory).
                        for ch in value:
                            type_char(ch)
                    elif kind in ("os", "page") and value and not lost[0]:
                        # os: the whole screen, so a visible (CHROME_HEADLESS=0) browser window is
                        # captured with its tab strip and address bar. page: the full page through
                        # CDP, with the HTML shell on top of the game canvas.
                        safe = re.sub(r"[^A-Za-z0-9_.-]+", "-", value)[:80]
                        path = os.path.join("build", "shots", safe + ".jpg")
                        data = None
                        if kind == "os":
                            if sys.platform == "darwin":
                                subprocess.run(["osascript", "-e", 'tell application "Google Chrome" to activate'],
                                               timeout=15, capture_output=True)
                                time.sleep(0.8)
                                subprocess.run(["screencapture", "-x", "-t", "jpg", path], timeout=60, check=True)
                            else:
                                subprocess.run(["import", "-window", "root", "-quality", "90", path], timeout=60, check=True)
                            with open(path, "rb") as handle:
                                data = handle.read()
                        else:
                            r = ws.call("Page.captureScreenshot", {"format": "jpeg", "quality": 92}, pump=pump, timeout_sec=60)
                            b64 = r.get("result", {}).get("data")
                            if b64:
                                data = base64.b64decode(b64)
                                with open(path, "wb") as handle:
                                    handle.write(data)
                        if data:
                            emit_image(path, data)
                            print("SHOT {} ({} bytes, {})".format(safe, len(data), kind), flush=True)
                            taken += 1
                        else:
                            print("SHOT {} failed: no {} image".format(safe, kind), flush=True)
                    elif kind == "wait" and value:
                        time.sleep(float(value))
                    elif kind in ("shot", "os", "page") and value and lost[0]:
                        print("SHOT {} skipped: the camera is not at its target".format(value), flush=True)
                    elif kind == "shot" and value:
                        # JPEG (q 0.92) straight from the game canvas: a 1080p PNG
                        # is 3-5 MB, too big to echo many of them into a job log.
                        safe = re.sub(r"[^A-Za-z0-9_.-]+", "-", value)[:80]
                        path = os.path.join("build", "shots", safe + ".jpg")
                        url = js_await(frame_capture_js, timeout_sec=30)
                        if not (isinstance(url, str) and url.startswith("data:image/jpeg;base64,")):
                            print("SHOT {}: exact-frame capture unavailable, using canvas.toDataURL".format(safe), flush=True)
                            url = js_value(iframe_canvas_js.replace("toDataURL('image/png')",
                                                                    "toDataURL('image/jpeg', 0.92)"),
                                           timeout_sec=60)
                        if isinstance(url, str) and url.startswith("data:image/jpeg;base64,"):
                            data = base64.b64decode(url.split(",", 1)[1])
                            with open(path, "wb") as handle:
                                handle.write(data)
                            emit_image(path, data)
                            print("SHOT {} ({} bytes)".format(safe, len(data)), flush=True)
                            taken += 1
                        else:
                            print("SHOT {} failed: no canvas image".format(safe), flush=True)
                    elif kind:
                        print("SHOTS unknown step: " + raw, flush=True)
                except Exception as exc:
                    print("SHOTS step {} failed: {}: {}".format(raw, type(exc).__name__, exc), flush=True)
            print("{:7.2f}s SHOTS complete: {} screenshots".format(time.time() - t0, taken), flush=True)
        assert_ok = not shot_failures
        if shot_failures:
            print("{} failed checks: {}".format(len(shot_failures), "; ".join(shot_failures)), flush=True)
        if ok:
            for expr in a.assert_js:
                try:
                    r = ws.call("Runtime.evaluate", {"expression": f"!!({expr})", "returnByValue": True}, pump=pump)
                    passed = bool(r.get("result", {}).get("result", {}).get("value"))
                    print(f"assert {expr} => {'PASS' if passed else 'FAIL'}")
                    assert_ok = assert_ok and passed
                except (TimeoutError, EOFError, OSError) as exc:
                    print(f"assert evaluation unavailable: {type(exc).__name__}: {exc}", flush=True)
                    assert_ok = False
                    break
            if assert_ok:
                assert_ok = run_soak()
            if assert_ok and a.heap_snapshot:
                try:
                    with open(a.heap_snapshot, "w") as heap_out["file"]:
                        ws.call("HeapProfiler.takeHeapSnapshot", {"reportProgress": False, "captureNumericValue": False},
                                pump=pump, timeout_sec=1500)
                    print("heap snapshot: {:.0f} MB".format(os.path.getsize(a.heap_snapshot) / 1e6), flush=True)
                except Exception as exc:
                    print("heap snapshot failed: {}: {}".format(type(exc).__name__, exc), flush=True)
                heap_out["file"] = None
            if assert_ok:
                run_cpu_profile()
            if assert_ok and a.shader_pack:
                encoded = js_value("(() => { const bytes = document.getElementById('mc-brain').contentWindow.__mcShaders"
                                   ".exportPack(); let text = ''; for (let i = 0; i < bytes.length; i += 32768) text +="
                                   " String.fromCharCode.apply(null, bytes.subarray(i, i + 32768)); return btoa(text); })()",
                                   timeout_sec=120)
                pack = base64.b64decode(encoded or "")
                if pack[:4] != b"MWSP":
                    print("shader pack: no data", flush=True)
                    assert_ok = False
                else:
                    with open(a.shader_pack, "wb") as handle:
                        handle.write(gzip.compress(pack, 9, mtime=0))
                    print("shader pack: {:,} bytes, {:,} packed -> {}".format(
                        len(pack), os.path.getsize(a.shader_pack), a.shader_pack), flush=True)
            if assert_ok:
                for expr in a.eval:
                    try:
                        r = ws.call("Runtime.evaluate", {"expression": expr, "returnByValue": True}, pump=pump)
                        print(f"eval {expr} => {json.dumps(r.get('result', {}).get('result', {}).get('value'))[:4000]}")
                    except (TimeoutError, EOFError, OSError) as exc:
                        print(f"eval unavailable: {type(exc).__name__}: {exc}", flush=True)
                        assert_ok = False
                        break
        else:
            print("skipping post-timeout assertions/evaluations: page did not become responsive", flush=True)
            assert_ok = False
        if a.screenshot and not ok:
            print("skipping requested screenshot: page did not become responsive", flush=True)
    finally:
        flush_diagnostics()
        try:
            if error_count == 0:
                error_file.write("No Chrome compile/runtime error was captured by CDP. "
                                 "Check the smoke-test step output for timeout or assertion details.\n")
                error_file.flush()
            error_file.close()
            console_file.close()
        except Exception:
            pass
        print("Full browser console -> build/browser_console.log", flush=True)
        print("Browser diagnostics -> build/browser_error.txt", flush=True)
        chrome.kill()
        chrome.wait()
        shutil.rmtree(profile, ignore_errors=True)
    sys.exit(0 if ok and assert_ok else 1)


if __name__ == "__main__":
    main()

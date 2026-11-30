#!/usr/bin/env python3
"""Ask public Minecraft servers whether they accept this client's protocol.

Reads protocol_version from the client jar's version.json, then sends each
server the same handshake + status request the multiplayer server list sends
(no login, nothing joins). A server running ViaVersion answers with the
client's own protocol number when it supports it; otherwise it reports its
native version, which the client would show as "Outdated".

Usage:
    python3 scripts/mp_probe.py --jar client.jar host[:port] [host[:port] ...]
"""
import argparse
import json
import socket
import struct
import sys
import zipfile


def varint(n):
    out = bytearray()
    n &= 0xFFFFFFFF
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def read_varint(sock):
    n = shift = 0
    while True:
        b = sock.recv(1)
        if not b:
            raise EOFError("connection closed")
        n |= (b[0] & 0x7F) << shift
        if not b[0] & 0x80:
            return n
        shift += 7
        if shift > 35:
            raise ValueError("varint too long")


def packet(pid, payload=b""):
    body = varint(pid) + payload
    return varint(len(body)) + body


def mc_string(s):
    raw = s.encode("utf-8")
    return varint(len(raw)) + raw


def resolve(host, port):
    """SRV _minecraft._tcp first (what the client does), then the host itself."""
    try:
        import dns.resolver  # dnspython
        ans = dns.resolver.resolve("_minecraft._tcp." + host, "SRV", lifetime=5)
        best = sorted(ans, key=lambda r: (r.priority, -r.weight))[0]
        return str(best.target).rstrip("."), int(best.port), True
    except Exception:
        return host, port, False


def status(host, port, protocol, timeout=8.0):
    target, tport, srv = resolve(host, port)
    with socket.create_connection((target, tport), timeout=timeout) as sock:
        sock.settimeout(timeout)
        sock.sendall(packet(0x00, varint(protocol) + mc_string(host) + struct.pack(">H", port) + varint(1)))
        sock.sendall(packet(0x00))
        length = read_varint(sock)
        data = b""
        while len(data) < length:
            chunk = sock.recv(length - len(data))
            if not chunk:
                raise EOFError("short status packet")
            data += chunk
    # payload: varint packet id, varint string length, json
    view = memoryview(data)
    i = 0
    while view[i] & 0x80:
        i += 1
    i += 1
    strlen = 0
    shift = 0
    while True:
        b = view[i]
        i += 1
        strlen |= (b & 0x7F) << shift
        if not b & 0x80:
            break
        shift += 7
    info = json.loads(bytes(view[i:i + strlen]).decode("utf-8", "replace"))
    return target, tport, srv, info


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--jar", required=True)
    ap.add_argument("servers", nargs="+")
    a = ap.parse_args()
    with zipfile.ZipFile(a.jar) as z:
        version = json.loads(z.read("version.json"))
    protocol = int(version["protocol_version"])
    name = version.get("name") or version.get("id")
    print("client {} protocol {}".format(name, protocol), flush=True)
    rows = []
    for entry in a.servers:
        label, _, hostport = entry.partition("=")
        if not hostport:
            hostport, label = label, label
        host, _, port = hostport.partition(":")
        port = int(port or 25565)
        try:
            target, tport, srv, info = status(host, port, protocol)
            v = info.get("version") or {}
            sp = int(v.get("protocol", -1))
            players = info.get("players") or {}
            verdict = "ACCEPTS {}".format(name) if sp == protocol else "OUTDATED for {} (server speaks {})".format(
                name, v.get("name"))
            rows.append((label, host, verdict, "{}/{}".format(players.get("online", "?"), players.get("max", "?"))))
            print("PROBE {:16s} {:28s} {} | players {} | via {}:{}{}".format(
                label, host, verdict, rows[-1][3], target, tport, " (SRV)" if srv else ""), flush=True)
        except Exception as exc:
            rows.append((label, host, "NO ANSWER ({})".format(type(exc).__name__), "-"))
            print("PROBE {:16s} {:28s} no answer: {}: {}".format(label, host, type(exc).__name__, exc), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())

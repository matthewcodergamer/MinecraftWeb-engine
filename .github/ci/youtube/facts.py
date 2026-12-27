"""Prints the checked numbers of the video: official install size and what the live site downloads."""
import json
import urllib.request


def get(url, **h):
    return urllib.request.urlopen(urllib.request.Request(url, headers=dict({"User-Agent": "size-check"}, **h)), timeout=60)


def load(url):
    return json.load(get(url))


m = load("https://piston-meta.mojang.com/mc/game/version_manifest_v2.json")
v = next((x for x in m["versions"] if x["id"] == "26.3"), None)
print("FACT latest", m["latest"], "26.3 released", v and v["releaseTime"])
d = load(v["url"])
libs = sum(l["downloads"]["artifact"]["size"] for l in d["libraries"] if "artifact" in l.get("downloads", {}) and
           (not l.get("rules") or any(r["action"] == "allow" and r.get("os", {}).get("name") in (None, "windows") for r in l["rules"])))
print("FACT client.jar", d["downloads"]["client"]["size"], "libraries(windows)", libs, "assets", d["assetIndex"]["totalSize"], "java", d.get("javaVersion"))
try:
    rt = load("https://piston-meta.mojang.com/v1/products/java-runtime/2ec0cc96c44e5a76b9c8b7c39df7210883d12871/all.json")
    r = rt["windows-x64"][d["javaVersion"]["component"]][0]
    files = load(r["manifest"]["url"])["files"].values()
    print("FACT java runtime raw", sum(f["downloads"]["raw"]["size"] for f in files if "downloads" in f),
          "download", sum(f["downloads"].get("lzma", f["downloads"]["raw"])["size"] for f in files if "downloads" in f))
except Exception as e:
    print("FACT java runtime failed", e)
B = "https://matthewcodergamer-minecraft-browser.static.hf.space/"
for n in ("minecraft-java-edition-v26.3.wasm", "minecraft-java-edition-v26.3-assets.bin", "sounds.bin"):
    for enc in ("identity", "gzip, br"):
        try:
            with get(B + n, **{"Accept-Encoding": enc}) as x:
                size = 0
                while True:
                    c = x.read(1 << 20)
                    if not c:
                        break
                    size += len(c)
                print("FACT live", n, enc, "bytes", size, "encoding", x.headers.get("Content-Encoding"), "len", x.headers.get("Content-Length"))
        except Exception as e:
            print("FACT live", n, enc, e)

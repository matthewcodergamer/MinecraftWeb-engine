#!/usr/bin/env python3
"""Turn shorts-batch recordings into finished vertical YouTube Shorts.

For every scene recorded twice (NNN-<scene>-on / NNN-<scene>-off, see
shorts_plan.py) this writes three 1080x1920 30 fps H.264/AAC files:

  NNN-<scene>-shaders-on.mp4    shaders on, hook text on top, site URL at the bottom
  NNN-<scene>-shaders-off.mp4   vanilla look, same layout
  NNN-<scene>-off-vs-on.mp4     first half shaders off, wipe, second half shaders on
                                (both takes follow the same camera path, so the wipe
                                lines up)

plus shorts.csv: file, title, description, hashtags, measured FPS of the take.

A take is skipped when the log shows it ended off-world (death screen, menu) or
has too few frames. Game sound is raised (it is mixed quietly, like vanilla).
"""
import argparse, csv, json, os, re, subprocess, sys, tempfile

W, H, FPS = 1080, 1920, 30
URL_TEXT = "matthewcodergamer.github.io"
HOOKS_ON = [
    "Minecraft Java\nin a WEB BROWSER",
    "No download.\nJust a browser tab.",
    "This is Minecraft\nrunning in Chrome",
    "Real Minecraft Java\nwith shaders",
    "Minecraft 26.3\nin your browser",
]
HOOKS_OFF = [
    "Vanilla Minecraft\nin a browser tab",
    "Minecraft Java\nno install needed",
    "Click PLAY.\nThat's it.",
]
TAGS = "#minecraft #minecraftshaders #shorts #gaming #browsergame #minecraftjava"


def run(cmd):
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        sys.stderr.write(r.stderr[-1500:])
        raise subprocess.CalledProcessError(r.returncode, cmd[:4])
    return r


def duration(path):
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", path],
                       capture_output=True, text=True)
    try:
        return float(r.stdout.strip())
    except ValueError:
        return 0.0


def font():
    for f in ("/System/Library/Fonts/Supplemental/Arial Black.ttf",
              "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
              "/Library/Fonts/Arial Bold.ttf",
              "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"):
        if os.path.exists(f):
            return f
    return ""


def parse_log(path):
    stats, bad = {}, set()
    for line in open(path, errors="replace"):
        m = re.search(r"STATS (\d{3}-[\w-]+-(?:on|off)) frames=(\d+) meanMs=([0-9.]+) p50Ms=([0-9.]+) p95Ms=([0-9.]+)", line)
        if m:
            stats[m.group(1)] = {"frames": int(m.group(2)), "mean": float(m.group(3)),
                                 "p50": float(m.group(4)), "p95": float(m.group(5))}
        t = re.search(r"\[TAKESCREEN\] (\d{3}-[\w-]+-(?:on|off)) screen=(\S+)", line)
        if t and t.group(2) not in ("null", "net.minecraft.client.gui.screens.ChatScreen"):
            bad.add(t.group(1))
    return stats, bad


def text_filters(tmp, ff, hook, label, enable=None):
    """drawtext chain: two-line hook at the top, small label under it, URL at the bottom."""
    def tf(name, text):
        p = os.path.join(tmp, name)
        with open(p, "w") as h:
            h.write(text)
        return p
    hk = tf("hook-%d.txt" % abs(hash(hook)), hook)
    lb = tf("label-%d.txt" % abs(hash(label)), label)
    ur = tf("url.txt", URL_TEXT)
    fontarg = ("fontfile='%s':" % ff) if ff else ""
    en = (":enable='%s'" % enable) if enable else ""
    return [
        "drawtext=%stextfile='%s':fontsize=78:fontcolor=white:borderw=6:bordercolor=black@0.85:"
        "line_spacing=14:x=(w-text_w)/2:y=170" % (fontarg, hk),
        "drawtext=%stextfile='%s':fontsize=46:fontcolor=0xffe14d:borderw=5:bordercolor=black@0.85:"
        "x=(w-text_w)/2:y=420%s" % (fontarg, lb, en),
        "drawtext=%stextfile='%s':fontsize=44:fontcolor=white:borderw=4:bordercolor=black@0.8:"
        "box=1:boxcolor=0x1f8a3b@0.85:boxborderw=22:x=(w-text_w)/2:y=h-560" % (fontarg, ur),
    ]


BASE_V = "scale=%d:%d:force_original_aspect_ratio=increase:flags=lanczos,crop=%d:%d,fps=%d,setsar=1" % (W, H, W, H, FPS)
AUDIO = "aresample=48000:async=1000,aformat=channel_layouts=stereo,volume=18dB,alimiter=limit=0.9:attack=5:release=60"
ENC = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "19", "-pix_fmt", "yuv420p",
       "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-movflags", "+faststart"]


def has_audio(path):
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=index",
                        "-of", "csv=p=0", path], capture_output=True, text=True)
    return bool(r.stdout.strip())


def single(src, out, tmp, ff, hook, label):
    vf = ",".join([BASE_V] + text_filters(tmp, ff, hook, label) + ["format=yuv420p"])
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", src]
    if has_audio(src):
        cmd += ["-filter_complex", "[0:v]%s[v];[0:a]%s[a]" % (vf, AUDIO), "-map", "[v]", "-map", "[a]"]
    else:
        cmd += ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-filter_complex", "[0:v]%s[v]" % vf,
                "-map", "[v]", "-map", "1:a", "-shortest"]
    run(cmd + ENC + [out])


def compare(off, on, out, tmp, ff, hook):
    d = min(duration(off), duration(on))
    half = max(3.0, d / 2.0)
    xf = 0.6
    off_v = "[0:v]%s,trim=0:%.3f,setpts=PTS-STARTPTS[a]" % (BASE_V, half + xf)
    on_v = "[1:v]%s,trim=%.3f:%.3f,setpts=PTS-STARTPTS[b]" % (BASE_V, half, d)
    texts = text_filters(tmp, ff, hook, "SHADERS OFF", "lt(t,%.3f)" % (half + xf / 2)) \
        + text_filters(tmp, ff, hook, "SHADERS ON", "gte(t,%.3f)" % (half + xf / 2))[1:2]
    vchain = "[a][b]xfade=transition=wipeleft:duration=%.2f:offset=%.3f,%s,format=yuv420p[v]" % (xf, half, ",".join(texts))
    if has_audio(off) and has_audio(on):
        achain = ("[0:a]atrim=0:%.3f,asetpts=PTS-STARTPTS[x];[1:a]atrim=%.3f:%.3f,asetpts=PTS-STARTPTS[y];"
                  "[x][y]acrossfade=d=%.2f,%s[au]" % (half + xf, half, d, xf, AUDIO))
        maps = ["-map", "[v]", "-map", "[au]"]
        fc = ";".join([off_v, on_v, vchain, achain])
        run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", off, "-i", on, "-filter_complex", fc]
            + maps + ENC + [out])
    else:
        fc = ";".join([off_v, on_v, vchain])
        run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", off, "-i", on,
             "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-filter_complex", fc,
             "-map", "[v]", "-map", "2:a", "-shortest"] + ENC + [out])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--videos", required=True)
    ap.add_argument("--log", required=True)
    ap.add_argument("--plan", required=True)
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    plan = {s["id"]: s for s in json.load(open(a.plan))}
    stats, bad = parse_log(a.log)
    ff = font()
    tmp = tempfile.mkdtemp()
    files = {}
    for f in os.listdir(a.videos):
        m = re.match(r"(\d{3})-([\w-]+)-(on|off)\.(mp4|webm)$", f)
        if m:
            files.setdefault((m.group(1), m.group(2)), {})[m.group(3)] = os.path.join(a.videos, f)
    rows = []
    for (num, sid), takes in sorted(files.items()):
        sc = plan.get(sid, {"name": sid.replace("-", " ").title(), "label": ""})
        where = "%s %s" % (sc.get("name", sid), sc.get("label", ""))
        idx = int(num)
        ok = {}
        for v in ("on", "off"):
            key = "%s-%s-%s" % (num, sid, v)
            st = stats.get(key)
            if v in takes and key not in bad and st and st["frames"] >= 200:
                ok[v] = (takes[v], st)
            else:
                print("skip take %s (%s)" % (key, "off-world" if key in bad else "missing/short"), flush=True)
        jobs = []
        if "on" in ok:
            jobs.append(("shaders-on", lambda o, s=ok["on"][0]: single(s, o, tmp, ff, HOOKS_ON[idx % len(HOOKS_ON)],
                                                                   "SHADERS ON  |  " + where.upper()),
                         "Minecraft Java with shaders... in a web browser (%s)" % where.strip(), ok["on"][1]))
        if "off" in ok:
            jobs.append(("shaders-off", lambda o, s=ok["off"][0]: single(s, o, tmp, ff, HOOKS_OFF[idx % len(HOOKS_OFF)],
                                                                    "SHADERS OFF  |  " + where.upper()),
                         "Vanilla Minecraft Java running in a browser tab (%s)" % where.strip(), ok["off"][1]))
        if "on" in ok and "off" in ok:
            jobs.append(("off-vs-on", lambda o, f=ok["off"][0], n=ok["on"][0]: compare(f, n, o, tmp, ff, "Shaders OFF vs ON\nin a web browser"),
                         "Minecraft shaders OFF vs ON - running in a browser (%s)" % where.strip(), ok["on"][1]))
        for suffix, make, title, st in jobs:
            out = os.path.join(a.out, "%s-%s-%s.mp4" % (num, sid, suffix))
            try:
                make(out)
            except subprocess.CalledProcessError:
                print("FAILED %s" % out, flush=True)
                continue
            fps = 1000.0 / st["mean"] if st["mean"] else 0
            rows.append({
                "file": os.path.basename(out),
                "title": title[:95],
                "description": ("Real Minecraft Java Edition 26.3 running in a web browser, no download. "
                                "Play free: https://" + URL_TEXT + "\n" + TAGS),
                "hashtags": TAGS,
                "fps": "%.0f" % fps,
                "p95_ms": "%.0f" % st["p95"],
                "seconds": "%.1f" % duration(out),
            })
            print("SHORT %s %.1fs fps=%.0f" % (os.path.basename(out), duration(out), fps), flush=True)
    with open(os.path.join(a.out, "shorts.csv"), "w", newline="") as h:
        w = csv.DictWriter(h, fieldnames=["file", "title", "description", "hashtags", "fps", "p95_ms", "seconds"])
        w.writeheader()
        w.writerows(rows)
    print("SHORTS_DONE %d" % len(rows), flush=True)


if __name__ == "__main__":
    main()

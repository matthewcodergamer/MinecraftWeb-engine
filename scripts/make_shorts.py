#!/usr/bin/env python3
"""Turn shorts-batch recordings into finished vertical YouTube Shorts.

The plan (shorts_plan.py all) lists, for every scene, its takes (recorded as
NNN-<scene>-<take>.mp4) and the Shorts to cut from them. Each Short is a
1080x1920 30 fps H.264/AAC file named NNN-<scene>-<output>.mp4:

  single    one take, hook text on top, a label under it, site URL at the bottom
  compare   take A, a wipe at the half, take B (both follow the same camera path from
            the same marked spot, so the wipe lines up): shaders OFF vs ON, DAY vs NIGHT

plus shorts.csv: file, title, description, hashtags, measured FPS of the take.

A take is skipped when the log shows it ended off-world (death screen, menu) or
has too few frames. Game sound is raised (it is mixed quietly, like vanilla).
"""
import argparse, csv, json, os, re, subprocess, sys, tempfile
from PIL import Image, ImageDraw, ImageFont

W, H, FPS = 1080, 1920, 30
URL_TEXT = "matthewcodergamer.github.io"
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
        m = re.search(r"STATS (\d{3,4}-\S+) frames=(\d+) meanMs=([0-9.]+) p50Ms=([0-9.]+) p95Ms=([0-9.]+)", line)
        if m:
            stats[m.group(1)] = {"frames": int(m.group(2)), "mean": float(m.group(3)),
                                 "p50": float(m.group(4)), "p95": float(m.group(5))}
        t = re.search(r"\[TAKESCREEN\] (\d{3,4}-\S+) screen=(\S+)", line)
        if t and t.group(2) not in ("null", "net.minecraft.client.gui.screens.ChatScreen"):
            bad.add(t.group(1))
    return stats, bad


def make_overlay(tmp, name, hook, label, include_header=True):
    """Render captions to transparent PNGs so exports do not depend on FFmpeg drawtext."""
    from PIL import Image, ImageDraw, ImageFont
    path = os.path.join(tmp, name + ".png")
    im = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    candidates = ([font()] if font() else []) + [
        "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
    ]
    def load(size):
        for p in candidates:
            if p and os.path.exists(p):
                try: return ImageFont.truetype(p, size)
                except OSError: pass
        return ImageFont.load_default()
    def centered(text, y, f, fill, stroke=5):
        lines = text.splitlines() or [text]
        bbox = d.multiline_textbbox((0, 0), "\\n".join(lines), font=f, spacing=14, stroke_width=stroke)
        x = (W - (bbox[2] - bbox[0])) // 2
        d.multiline_text((x, y), "\\n".join(lines), font=f, fill=fill, spacing=14,
                         stroke_width=stroke, stroke_fill=(0, 0, 0, 220))
    if include_header:
        centered(hook, 170, load(78), (255, 255, 255, 255), 6)
        centered(label, 420, load(46), (255, 225, 77, 255), 5)
        url = URL_TEXT
        f = load(44)
        box = d.textbbox((0, 0), url, font=f, stroke_width=4)
        x = (W - (box[2] - box[0])) // 2
        y = H - 560
        d.rounded_rectangle((x-24, y-16, x+(box[2]-box[0])+24, y+(box[3]-box[1])+20),
                            radius=16, fill=(31, 138, 59, 220))
        d.text((x, y), url, font=f, fill=(255,255,255,255),
               stroke_width=4, stroke_fill=(0,0,0,200))
    else:
        centered(label, 420, load(46), (255, 225, 77, 255), 5)
    im.save(path)
    return path

BASE_V = "scale=%d:%d:force_original_aspect_ratio=increase:flags=lanczos,crop=%d:%d,fps=%d,setsar=1" % (W, H, W, H, FPS)
AUDIO = "aresample=48000:async=1000,aformat=channel_layouts=stereo,volume=18dB,alimiter=limit=0.9:attack=5:release=60"
ENC = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "19", "-pix_fmt", "yuv420p",
       "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-movflags", "+faststart"]


def has_audio(path):
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=index",
                        "-of", "csv=p=0", path], capture_output=True, text=True)
    return bool(r.stdout.strip())


def single(src, out, tmp, ff, hook, label):
    overlay = make_overlay(tmp, "single-overlay", hook, label)
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", src,
           "-loop", "1", "-framerate", str(FPS), "-i", overlay]
    if has_audio(src):
        fc = "[0:v]%s[base];[1:v]format=rgba[ov];[base][ov]overlay=shortest=1,format=yuv420p[v];[0:a]%s[a]" % (BASE_V, AUDIO)
        cmd += ["-filter_complex", fc, "-map", "[v]", "-map", "[a]"]
    else:
        cmd += ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
                "-filter_complex", "[0:v]%s[base];[1:v]format=rgba[ov];[base][ov]overlay=shortest=1,format=yuv420p[v]" % BASE_V,
                "-map", "[v]", "-map", "2:a", "-shortest"]
    run(cmd + ENC + [out])


def compare(off, on, out, tmp, ff, hook, label_a="SHADERS OFF", label_b="SHADERS ON"):
    d = min(duration(off), duration(on))
    half = max(3.0, d / 2.0)
    xf = 0.6
    overlay_a = make_overlay(tmp, "compare-a", hook, label_a)
    overlay_b = make_overlay(tmp, "compare-b", "", label_b, include_header=False)
    off_v = "[0:v]%s,trim=0:%.3f,setpts=PTS-STARTPTS[a]" % (BASE_V, half + xf)
    on_v = "[1:v]%s,trim=%.3f:%.3f,setpts=PTS-STARTPTS[b]" % (BASE_V, half, d)
    vchain = ("[a][b]xfade=transition=wipeleft:duration=%.2f:offset=%.3f[x];"
              "[2:v]format=rgba[oa];[3:v]format=rgba[ob];"
              "[x][oa]overlay=shortest=1[x1];"
              "[x1][ob]overlay=enable='gte(t,%.3f)':shortest=1,format=yuv420p[v]") % (xf, half, half + xf/2)
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", off, "-i", on,
           "-loop", "1", "-framerate", str(FPS), "-i", overlay_a,
           "-loop", "1", "-framerate", str(FPS), "-i", overlay_b]
    if has_audio(off) and has_audio(on):
        achain = ("[0:a]atrim=0:%.3f,asetpts=PTS-STARTPTS[x];[1:a]atrim=%.3f:%.3f,asetpts=PTS-STARTPTS[y];"
                  "[x][y]acrossfade=d=%.2f,%s[au]" % (half + xf, half, d, xf, AUDIO))
        run(cmd + ["-filter_complex", ";".join([off_v, on_v, vchain, achain]),
                   "-map", "[v]", "-map", "[au]"] + ENC + [out])
    else:
        run(cmd + ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
                   "-filter_complex", ";".join([off_v, on_v, vchain]),
                   "-map", "[v]", "-map", "4:a", "-shortest"] + ENC + [out])


def _overlay_png(path, hook, label=None, url=False):
    """Render text to RGBA with Pillow; this avoids depending on FFmpeg's optional drawtext."""
    im = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    font_path = font()
    def load(size):
        try:
            return ImageFont.truetype(font_path, size) if font_path else ImageFont.load_default()
        except OSError:
            return ImageFont.load_default()
    def centered(text, y, size, fill, stroke=5):
        fnt = load(size)
        # Wrap long hooks to keep the text within the portrait safe area.
        words, lines, line = text.split(), [], ""
        for word in words:
            candidate = (line + " " + word).strip()
            if d.textbbox((0, 0), candidate, font=fnt, stroke_width=stroke)[2] <= W - 100:
                line = candidate
            else:
                if line: lines.append(line)
                line = word
        if line: lines.append(line)
        yy = y
        for part in lines[:3]:
            box = d.textbbox((0, 0), part, font=fnt, stroke_width=stroke)
            x = (W - (box[2] - box[0])) // 2
            d.text((x, yy), part, font=fnt, fill=fill, stroke_width=stroke,
                   stroke_fill=(0, 0, 0, 225))
            yy += box[3] - box[1] + 16
    if hook:
        centered(hook, 150, 72, (255, 255, 255, 255), 6)
    if label:
        centered(label, 420, 44, (255, 225, 77, 255), 5)
    if url:
        fnt = load(40)
        box = d.textbbox((0, 0), URL_TEXT, font=fnt, stroke_width=3)
        tw, th = box[2] - box[0], box[3] - box[1]
        x, y = (W - tw) // 2, H - 560
        d.rounded_rectangle((x - 24, y - 14, x + tw + 24, y + th + 18),
                            radius=16, fill=(31, 138, 59, 220))
        d.text((x, y), URL_TEXT, font=fnt, fill=(255, 255, 255, 255),
               stroke_width=3, stroke_fill=(0, 0, 0, 200))
    im.save(path)


def _overlay_input(path):
    return ["-loop", "1", "-framerate", str(FPS), "-i", path]


def single(src, out, tmp, ff, hook, label):
    png = os.path.join(tmp, "single-overlay.png")
    _overlay_png(png, hook, label, True)
    vf = "[0:v]%s[v0];[v0][1:v]overlay=0:0:shortest=1,format=yuv420p[v]" % BASE_V
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", src] + _overlay_input(png)
    if has_audio(src):
        fc = vf + ";[0:a]%s[a]" % AUDIO
        cmd += ["-filter_complex", fc, "-map", "[v]", "-map", "[a]"]
    else:
        cmd += ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
                "-filter_complex", vf, "-map", "[v]", "-map", "2:a"]
    run(cmd + ["-shortest"] + ENC + [out])


def compare(off, on, out, tmp, ff, hook, label_a="SHADERS OFF", label_b="SHADERS ON"):
    d = min(duration(off), duration(on))
    half = max(3.0, d / 2.0)
    xf = 0.6
    static_png = os.path.join(tmp, "compare-static.png")
    a_png = os.path.join(tmp, "compare-a.png")
    b_png = os.path.join(tmp, "compare-b.png")
    _overlay_png(static_png, hook, None, True)
    _overlay_png(a_png, "", label_a, False)
    _overlay_png(b_png, "", label_b, False)
    off_v = "[0:v]%s,trim=0:%.3f,setpts=PTS-STARTPTS[a]" % (BASE_V, half + xf)
    on_v = "[1:v]%s,trim=%.3f:%.3f,setpts=PTS-STARTPTS[b]" % (BASE_V, half, d)
    chain = ("[a][b]xfade=transition=wipeleft:duration=%.2f:offset=%.3f[v0];"
             "[v0][2:v]overlay=0:0:shortest=1[v1];"
             "[v1][3:v]overlay=0:0:enable='lt(t,%.3f)'[v2];"
             "[v2][4:v]overlay=0:0:enable='gte(t,%.3f)',format=yuv420p[v]") % (
                 xf, half, half + xf / 2, half + xf / 2)
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
           "-i", off, "-i", on] + _overlay_input(static_png) + _overlay_input(a_png) + _overlay_input(b_png)
    if has_audio(off) and has_audio(on):
        achain = ("[0:a]atrim=0:%.3f,asetpts=PTS-STARTPTS[x];"
                  "[1:a]atrim=%.3f:%.3f,asetpts=PTS-STARTPTS[y];"
                  "[x][y]acrossfade=d=%.2f,%s[au]") % (half + xf, half, d, xf, AUDIO)
        fc = ";".join([off_v, on_v, chain, achain])
        cmd += ["-filter_complex", fc, "-map", "[v]", "-map", "[au]"]
    else:
        cmd += ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
                "-filter_complex", ";".join([off_v, on_v, chain]),
                "-map", "[v]", "-map", "5:a"]
    run(cmd + ["-shortest"] + ENC + [out])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--videos", required=True)
    ap.add_argument("--log", required=True)
    ap.add_argument("--plan", required=True)
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    stats, bad = parse_log(a.log)
    ff = font()
    tmp = tempfile.mkdtemp()
    present = set(os.listdir(a.videos))
    rows = []
    for sc in json.load(open(a.plan)):
        base = "%03d-%s" % (sc["index"], sc["id"])
        ok = {}
        for take in sc["takes"]:
            key = "%s-%s" % (base, take["suffix"])
            src = next((os.path.join(a.videos, key + ext) for ext in (".mp4", ".webm") if key + ext in present), None)
            if src is None:
                continue   # not recorded in this job
            st = stats.get(key)
            smooth = bool(st and st["mean"] <= 33.4 and st["p95"] <= 50.0)
            if key not in bad and st and st["frames"] >= 200 and smooth:
                ok[take["suffix"]] = (src, st)
            else:
                reason = "off-world" if key in bad else ("frame-time gate failed" if st and not smooth else "short or no stats")
                print("skip take %s (%s)" % (key, reason), flush=True)
        for o in sc["outputs"]:
            out = os.path.join(a.out, "%s-%s.mp4" % (base, o["name"]))
            try:
                if o["type"] == "single":
                    if o["take"] not in ok:
                        continue
                    src, st = ok[o["take"]]
                    single(src, out, tmp, ff, o["hook"], o["label"])
                else:
                    if o["a"] not in ok or o["b"] not in ok:
                        continue
                    st = ok[o["b"]][1]
                    compare(ok[o["a"]][0], ok[o["b"]][0], out, tmp, ff, o["hook"], o["labelA"], o["labelB"])
            except subprocess.CalledProcessError:
                print("FAILED %s" % out, flush=True)
                continue
            fps = 1000.0 / st["mean"] if st["mean"] else 0
            extra = (o.get("description") + "\n") if o.get("description") else ""
            rows.append({
                "file": os.path.basename(out),
                "title": o["title"][:95],
                "description": (extra + "Real Minecraft Java Edition 26.3 running in a web browser, no download. "
                                "Play: https://" + URL_TEXT + "\n" + TAGS),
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

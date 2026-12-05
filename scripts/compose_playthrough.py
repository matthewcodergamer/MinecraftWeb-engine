#!/usr/bin/env python3
"""Stitch the playthrough recording into one MP4.

Inputs (from scripts/cdp.py in the playthrough-video workflow):
  CAST/frames.txt + CAST/f*.jpg  CDP screencast of the whole page from navigation:
                                 the HTML loader with the WebAssembly download.
  CLIP                           the game's own recording (canvas + game sound) from the
                                 title screen through Create World to the first seconds in
                                 the world.
  PLAY                           the gameplay recording, made at half game speed
                                 (/tick rate 10) so it can play back at full speed with
                                 twice the frames.
  LOG                            cdp.log, which carries the wall-clock marks:
                                 [RECWALL] recording started, [CLICKWALL] Create New World
                                 clicked, [READYWALL] the player is in the world.

Output: one 1920x1080 30 fps H.264/AAC file:
  loader (real time, silent) -> title + menus (real time) -> world generation
  (sped up LOAD_SPEED x) -> first seconds in the world (real time) -> gameplay
  (2x back to real speed).
"""
import argparse, json, os, re, subprocess, sys, tempfile


def marks(log_path):
    out = {}
    with open(log_path, errors="replace") as handle:
        for line in handle:
            for key in ("RECWALL", "CLICKWALL", "READYWALL"):
                m = re.search(r"\[" + key + r"\]\s+([0-9.]+)", line)
                if m and key not in out:
                    out[key] = float(m.group(1))
    return out


def has_audio(path):
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries",
                        "stream=index", "-of", "json", path], capture_output=True, text=True)
    try:
        return bool(json.loads(r.stdout or "{}").get("streams"))
    except ValueError:
        return False


def duration(path):
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                        "-of", "default=nw=1:nk=1", path], capture_output=True, text=True)
    try:
        return float(r.stdout.strip())
    except ValueError:
        return 0.0


def run(cmd):
    print("+ " + " ".join(cmd[:6]) + (" ..." if len(cmd) > 6 else ""), flush=True)
    subprocess.run(cmd, check=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--cast", required=True)
    ap.add_argument("--clip", required=True)
    ap.add_argument("--play", required=True)
    ap.add_argument("--log", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--load-speed", type=float, default=4.0)
    ap.add_argument("--slow", type=float, default=2.0)
    a = ap.parse_args()

    m = marks(a.log)
    print("marks", m, flush=True)
    rec = m.get("RECWALL")
    tmp = tempfile.mkdtemp()
    W, H, FPS = 1920, 1080, 30
    norm = "scale={W}:{H}:force_original_aspect_ratio=decrease:flags=lanczos,pad={W}:{H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps={F},format=yuv420p".format(W=W, H=H, F=FPS)
    enc = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p",
           "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2"]
    parts = []

    # 1. The loader: screencast frames up to the moment the game recording starts.
    frames = []
    idx = os.path.join(a.cast, "frames.txt")
    if os.path.exists(idx):
        with open(idx) as handle:
            for line in handle:
                name, _, ts = line.strip().partition(" ")
                if name and ts:
                    frames.append((name, float(ts)))
    if rec:
        frames = [f for f in frames if f[1] <= rec + 0.05]
    if len(frames) >= 2:
        lst = os.path.join(tmp, "cast.txt")
        with open(lst, "w") as handle:
            for (name, ts), (_, nxt) in zip(frames, frames[1:] + [(None, frames[-1][1] + 1.0 / FPS)]):
                handle.write("file '{}'\nduration {:.4f}\n".format(os.path.abspath(os.path.join(a.cast, name)),
                                                                   max(0.001, nxt - ts)))
            handle.write("file '{}'\n".format(os.path.abspath(os.path.join(a.cast, frames[-1][0]))))
        loader = os.path.join(tmp, "p1.mp4")
        run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", lst,
             "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-vf", norm, "-shortest"] + enc + [loader])
        parts.append(loader)
        print("loader {:.1f}s from {} frames".format(duration(loader), len(frames)), flush=True)

    def normalize(path, name):
        """Constant 30 fps, 1080p, 48 kHz stereo, so later cuts land on real timestamps
        (MediaRecorder files are variable frame rate and their header durations drift)."""
        out = os.path.join(tmp, name)
        audio = has_audio(path)
        cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", path]
        if not audio:
            cmd += ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]
        cmd += ["-filter_complex", "[0:v]{n}[v];{a}aresample=48000:async=1000,aformat=channel_layouts=stereo[a]".format(
            n=norm, a="[0:a]" if audio else "[1:a]"), "-map", "[v]", "-map", "[a]"]
        if not audio:
            cmd += ["-shortest"]
        run(cmd + enc + [out])
        return out

    def segment(src, s0, s1, speed, name):
        out = os.path.join(tmp, name)
        tempo, sp = [], speed
        while sp > 2.0:
            tempo.append("atempo=2.0")
            sp /= 2.0
        tempo.append("atempo={:.4f}".format(sp))
        vt = "trim=start={:.3f}".format(s0) + (":end={:.3f}".format(s1) if s1 else "")
        at = "atrim=start={:.3f}".format(s0) + (":end={:.3f}".format(s1) if s1 else "")
        try:
            run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", src, "-filter_complex",
                 "[0:v]{vt},setpts=(PTS-STARTPTS)/{sp},fps=30[v];[0:a]{at},asetpts=PTS-STARTPTS,{t}[a]".format(
                     vt=vt, at=at, sp=speed, t=",".join(tempo)),
                 "-map", "[v]", "-map", "[a]"] + enc + [out])
        except subprocess.CalledProcessError:
            print("segment {} skipped".format(name), flush=True)
            return None
        if duration(out) < 0.3:
            return None
        print("segment {} {:.1f}-{} x{} -> {:.1f}s".format(name, s0, "{:.1f}".format(s1) if s1 else "end", speed, duration(out)), flush=True)
        return out

    # 2. Title, menus, world generation, first look: real time, but world generation sped up.
    clip = normalize(a.clip, "clip_n.mp4")
    clip_len = duration(clip)
    c = (m["CLICKWALL"] - rec + 1.0) if (rec and "CLICKWALL" in m) else None
    r = (m["READYWALL"] - rec) if (rec and "READYWALL" in m) else None
    if c is not None and r is not None and 0 < c < r < clip_len:
        segs = [(0.0, c, 1.0), (c, r, a.load_speed), (r, None, 1.0)]
    else:
        segs = [(0.0, None, 1.0)]
    for i, (s0, s1, speed) in enumerate(segs):
        out = segment(clip, s0, s1, speed, "p2_{}.mp4".format(i))
        if out:
            parts.append(out)

    # 3. Gameplay, recorded at 1/slow game speed: back to real speed.
    play = normalize(a.play, "play_n.mp4")
    out = segment(play, 0.0, None, a.slow, "p3.mp4")
    if out:
        parts.append(out)

    # 4. One file.
    inputs = []
    for p in parts:
        inputs += ["-i", p]
    chain = "".join("[{0}:v][{0}:a]".format(i) for i in range(len(parts)))
    run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y"] + inputs + ["-filter_complex",
         chain + "concat=n={}:v=1:a=1[v][a]".format(len(parts)), "-map", "[v]", "-map", "[a]"] + enc +
        ["-movflags", "+faststart", a.out])
    print("PLAYTHROUGH {} {:.1f}s".format(a.out, duration(a.out)), flush=True)


if __name__ == "__main__":
    sys.exit(main())

"""A small video editor: shots with smooth zooms and drawn overlays, voice, game sound and music."""
import json, os, subprocess, sys, wave
from concurrent.futures import ProcessPoolExecutor
import cv2, numpy as np
from PIL import Image, ImageDraw, ImageFont

W, H, FPS, SR = 1920, 1080, 60, 48000
Y = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TAKES, TMP = Y + '/takes/', Y + '/edit/tmp/'
os.makedirs(TMP, exist_ok=True)
cv2.setNumThreads(1)
INTER = '/usr/share/fonts'
_fonts = {}


def font(name, size):
    k = (name, size)
    if k not in _fonts:
        if name == 'mc':
            _fonts[k] = ImageFont.truetype(Y + '/edit/mc.ttf', size)
        else:
            path = subprocess.run(['fc-match', '-f', '%{file}|%{index}', name], capture_output=True, text=True).stdout.split('|')
            _fonts[k] = ImageFont.truetype(path[0], size, index=int(path[1]) & 0xffff)
    return _fonts[k]


def ease(x):
    x = min(1.0, max(0.0, x))
    return x * x * x * (x * (6 * x - 15) + 10)


def out(x):
    x = min(1.0, max(0.0, x))
    return 1 - (1 - x) ** 3


def camera(keys, t):
    """keys: [(time, centre x 0..1, centre y 0..1, zoom)], eased between."""
    if not keys:
        return .5, .5, 1.0
    if t <= keys[0][0]:
        return keys[0][1:]
    for a, b in zip(keys, keys[1:]):
        if t <= b[0]:
            e = ease((t - a[0]) / max(1e-6, b[0] - a[0]))
            z = np.exp(np.log(a[3]) + (np.log(b[3]) - np.log(a[3])) * e)
            # keep the target steady on screen while the size changes
            f = e if abs(a[3] - b[3]) < 1e-3 else (1 / a[3] - 1 / z) / (1 / a[3] - 1 / b[3])
            return a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f, z
    return keys[-1][1:]


def apply_camera(img, cam):
    cx, cy, z = cam
    if z < 1.0005 and abs(cx - .5) < 1e-4 and abs(cy - .5) < 1e-4:
        return img
    h, w = img.shape[:2]
    s = z * W / w
    hw, hh = .5 / z, .5 / z * (H / h * w / W)
    cx, cy = min(max(cx, hw), 1 - hw), min(max(cy, min(hh, .5)), max(1 - hh, .5))
    M = np.float32([[s, 0, W / 2 - cx * w * s], [0, s, H / 2 - cy * h * s]])
    return cv2.warpAffine(img, M, (W, H), flags=cv2.INTER_AREA if s < .7 else cv2.INTER_LINEAR if s < 1.6 else cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)


def blend(frame, layer, x, y, alpha=1.0, scale=1.0):
    """Puts an RGBA numpy layer (its centre at x, y) on the frame."""
    if alpha <= 0.003:
        return
    if scale != 1.0:
        layer = cv2.resize(layer, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA if scale < 1 else cv2.INTER_LINEAR)
    lh, lw = layer.shape[:2]
    fx, fy = x - lw / 2, y - lh / 2
    x0, y0 = int(np.floor(fx)), int(np.floor(fy))
    if fx != x0 or fy != y0:
        layer = cv2.warpAffine(layer, np.float32([[1, 0, fx - x0], [0, 1, fy - y0]]), (lw + 1, lh + 1))
        lh, lw = layer.shape[:2]
    ax, ay, bx, by = max(0, x0), max(0, y0), min(W, x0 + lw), min(H, y0 + lh)
    if ax >= bx or ay >= by:
        return
    p = layer[ay - y0:by - y0, ax - x0:bx - x0].astype(np.float32)
    a = p[..., 3:4] / 255 * alpha
    roi = frame[ay:by, ax:bx]
    roi[:] = (roi * (1 - a) + p[..., :3] * a + .5).astype(np.uint8)


_text = {}


def text(s, size, color=(255, 255, 255), name='Inter Display:bold', shadow=True, pad=None):
    pad = pad or int(24 + size * .25)
    k = (s, size, color, name, shadow)
    if k in _text:
        return _text[k]
    f = font(name, size)
    b, cap = f.getbbox(s), f.getbbox('H')   # same baseline for every word: height comes from a capital H
    b = (b[0], cap[1], b[2], cap[3])
    im = Image.new('RGBA', (b[2] - b[0] + 2 * pad, b[3] - b[1] + 2 * pad), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    o = (pad - b[0], pad - b[1])
    if name == 'mc' and shadow:
        q = max(2, size // 9)
        d.text((o[0] + q, o[1] + q), s, font=f, fill=tuple(c // 4 for c in color) + (255,))
    elif shadow:
        sh = Image.new('L', im.size, 0)
        ImageDraw.Draw(sh).text((o[0], o[1] + size * .04), s, font=f, fill=200)
        sh = cv2.GaussianBlur(np.array(sh), (0, 0), max(2, size * .07))
        im = Image.merge('RGBA', [Image.new('L', im.size, 0)] * 3 + [Image.fromarray(sh)])
        d = ImageDraw.Draw(im)
    d.text(o, s, font=f, fill=tuple(color) + (255,))
    a = np.array(im)[..., [2, 1, 0, 3]]
    _text[k] = a
    return a


def decode(path, start, dur, speed=1.0, size=(W, H)):
    vf = f"setpts=(PTS-STARTPTS)/{speed},fps={FPS},scale={size[0]}:{size[1]}:flags=lanczos"
    cmd = ['ffmpeg', '-v', 'error', '-ss', f'{max(0, start):.3f}', '-i', path, '-t', f'{dur + .2:.3f}', '-an', '-vf', vf, '-pix_fmt', 'bgr24', '-f', 'rawvideo', '-']
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, bufsize=size[0] * size[1] * 3)
    n, last = size[0] * size[1] * 3, None
    while True:
        b = p.stdout.read(n)
        if len(b) < n:
            break
        last = np.frombuffer(b, np.uint8).reshape(size[1], size[0], 3)
        yield last
    p.wait()
    while last is not None:   # hold the last picture if the take is short
        yield last


def render(job):
    i, s = job
    path = f"{TMP}s{i:03d}.mp4"
    n = s['frames']
    enc = subprocess.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'bgr24', '-s', f'{W}x{H}', '-r', str(FPS), '-i', '-', '-c:v', 'libx264',
                            '-preset', s.get('preset', 'fast'), '-crf', str(s.get('crf', 17)), '-pix_fmt', 'yuv420p', '-g', '120', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
                            '-vf', 'scale=out_color_matrix=bt709:out_range=tv', path], stdin=subprocess.PIPE)
    size = s.get('size', (W, H))
    src = s.get('src')
    if callable(src):
        frames = None
    elif src.endswith(('.jpg', '.png')):
        still = cv2.imread(src)
        frames = iter(lambda: still, None)
    else:
        frames = decode(src if '/' in src else TAKES + src, s.get('at', 0), n / FPS * s.get('speed', 1), s.get('speed', 1), size)
    lut = np.clip(255 * (np.arange(256) / 255) ** s['gamma'], 0, 255).astype(np.uint8) if s.get('gamma') else None
    for k in range(n):
        t = k / FPS
        img = src(t, n / FPS).copy() if callable(src) else next(frames)
        img = apply_camera(img, camera(s.get('zoom'), t))
        img = img if img.flags.writeable and img.shape == (H, W, 3) else np.ascontiguousarray(cv2.resize(img, (W, H)) if img.shape[:2] != (H, W) else img).copy()
        if lut is not None:
            img = cv2.LUT(img, lut)
        for fn in s.get('over', []):
            fn(img, t, n / FPS)
        enc.stdin.write(img.tobytes())
    enc.stdin.close()
    enc.wait()
    return path


def pcm(path, start=0, dur=None, speed=1.0, sr=SR):
    cmd = ['ffmpeg', '-v', 'error', '-ss', f'{max(0, start):.3f}', '-i', path] + (['-t', f'{dur * speed:.3f}'] if dur else []) + ['-vn', '-ac', '2', '-ar', str(sr), '-f', 'f32le', '-']
    if speed != 1:
        return np.zeros((int((dur or 0) * sr), 2), np.float32)
    b = subprocess.run(cmd, capture_output=True).stdout
    return np.frombuffer(b, np.float32).reshape(-1, 2).copy()


def write_wav(path, x):
    with wave.open(path, 'wb') as w:
        w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR)
        w.writeframes((np.clip(x, -1, 1) * 32767).astype('<i2').tobytes())

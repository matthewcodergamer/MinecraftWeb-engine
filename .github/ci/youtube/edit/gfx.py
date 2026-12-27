"""The drawn parts: number card, size chart, small tags, end card."""
import cv2, numpy as np
from PIL import Image, ImageDraw
from engine import *

BG = (26, 21, 18)      # BGR, near black
INK, DIM = (245, 245, 242), (168, 170, 172)
GREEN = (94, 197, 108)  # RGB


def card(w, h, r, color, alpha=255):
    im = Image.new('RGBA', (w * 2, h * 2), (0, 0, 0, 0))
    ImageDraw.Draw(im).rounded_rectangle((0, 0, w * 2 - 1, h * 2 - 1), r * 2, fill=color + (alpha,))
    return np.array(im.resize((w, h), Image.LANCZOS))[..., [2, 1, 0, 3]]


def left(frame, layer, x, y, alpha=1, scale=1.0):
    blend(frame, layer, x + layer.shape[1] / 2, y, alpha, scale)


def tag(s, sub=None, at=0.15, until=None, color=(255, 255, 255)):
    """A small label in the lower left, in the game's own lettering."""
    def fn(f, t, T):
        end = until or T
        a = out((t - at) / .3) * (1 - out((t - end + .25) / .25))
        if a <= 0:
            return
        l = text(s, 48, color, 'mc')
        left(f, l, 60 - 30 * (1 - a), 985 if not sub else 945, a)
        if sub:
            left(f, text(sub, 40, (200, 200, 200), 'mc'), 60 - 30 * (1 - a), 1005, a)
    return fn


def corner(s, at=0.1, until=None):
    """A note in the top right (sped up 8x)."""
    def fn(f, t, T):
        a = out((t - at) / .25) * (1 - out((t - (until or T) + .2) / .2))
        l = text(s, 40, (255, 255, 255), 'mc')
        w = l.shape[1] - 2 * 34 + 48
        blend(f, card(w, 76, 10, (12, 14, 18), 205), W - 48 - w / 2, 88, a)
        blend(f, l, W - 48 - w / 2, 90, a)
    return fn


def word(s, at, dur=None, size=230, color=(255, 255, 255), y=540, font_name='Inter Display:bold'):
    """A big word that lands with a small overshoot."""
    def fn(f, t, T):
        u = t - at
        if u < 0 or (dur and u > dur):
            return
        k = min(1, u / .22)
        sc = 1.35 - .35 * out(k) if k < 1 else 1.0 + .012 * (u - .22)
        a = min(1, u / .1) * (min(1, (dur - u) / .12) if dur else 1)
        blend(f, text(s, size, color, font_name), W / 2, y, a, sc)
    return fn


def dim(amount=.55, at=0, ramp=.35):
    def fn(f, t, T):
        a = amount * out((t - at) / ramp)
        if a > 0:
            f[:] = cv2.convertScaleAbs(f, alpha=1 - a)
    return fn


def sizes(t0, t1, t2):
    """120 MB against about 690 MB, drawn to scale. t0: first bar, t1: its second part, t2: the normal install."""
    X, FULL = 200, 1480.0
    px = FULL / 689.8
    a1, a2, b = int(57.8 * px), int(61.7 * px), int(FULL)

    def fn(t, T):
        f = np.full((H, W, 3), BG, np.uint8)
        f[:] = (f * np.linspace(1.25, .85, H)[:, None, None]).astype(np.uint8)
        left(f, text('What you download', 60, INK, 'Inter Display:semibold', False), X - 39, 170, out(t / .4))
        e0, e1, e2 = ease((t - t0) / .6), ease((t - t1) / .6), ease((t - t2) / 1.5)
        if e0 > 0:
            left(f, text('Browser version', 44, INK, 'Inter:semibold', False), X - 35, 340, out((t - t0) / .3))
            w = max(12, int(a1 * e0)); f[390:490, X:X + w] = cv2.resize(card(max(w, 24), 100, 6, GREEN)[..., :3], (w, 100)); 
        if e1 > 0:
            w = max(4, int(a2 * e1)); f[390:490, X + a1 + 3:X + a1 + 3 + w] = (74, 140, 64)
        n = 58 * e0 + 62 * e1
        if e0 > 0:
            left(f, text(f'{n:.0f} MB', 96, INK, 'Inter Display:bold', False), X + (a1 * e0 + (a2 + 3) * e1) - 16, 440)
            left(f, text('game', 32, DIM, 'Inter:medium', False), X - 32, 525, e0)
            left(f, text('textures', 32, DIM, 'Inter:medium', False), X + a1 + 3 - 32, 525, e1)
        if e2 > 0:
            left(f, text('Normal install', 44, INK, 'Inter:semibold', False), X - 35, 680, out((t - t2) / .3))
            f[730:830, X:X + max(4, int(b * e2))] = (120, 112, 108)
            left(f, text(f'about {round(689.8 * e2 / 10) * 10:.0f} MB', 96, INK, 'Inter Display:bold', False), X + 24, 780)
        left(f, text('Minecraft Java 26.3: game, libraries, assets and Java, from Mojang’s file list. Browser sounds stream in while you play.', 26, DIM, 'Inter:regular', False), X - 30, 960, out((t - t2 - .3) / .5))
        return f
    return fn


def pipeline(times):
    """Java code -> one WebAssembly file -> your browser."""
    names = ['Minecraft Java 26.3', 'One WebAssembly file', 'Your browser']
    subs = ['Mojang’s own code', '58 MB', 'nothing to install']

    def fn(t, T):
        f = np.full((H, W, 3), BG, np.uint8)
        f[:] = (f * np.linspace(1.25, .85, H)[:, None, None]).astype(np.uint8)
        xs = (350, 960, 1570)
        for i, (x, n, s, at) in enumerate(zip(xs, names, subs, times)):
            a = out((t - at) / .35)
            if a <= 0:
                continue
            blend(f, card(500, 260, 18, (38, 44, 52) if i != 1 else (34, 84, 44)), x, 540 + 30 * (1 - a), a)
            blend(f, text(n, 40, INK, 'Inter Display:bold', False), x, 510 + 30 * (1 - a), a)
            blend(f, text(s, 34, (200, 204, 208), 'Inter:medium', False), x, 580 + 30 * (1 - a), a)
            if i:
                g = out((t - at + .15) / .3)
                x0 = xs[i - 1] + 250 + 12
                cv2.arrowedLine(f, (x0, 540), (x0 + max(2, int(86 * g)), 540), (190, 190, 190), 6, cv2.LINE_AA, tipLength=.35)
        return f
    return fn


def endcard(shot_bg=None):
    def fn(f, t, T):
        a = out(t / .5)
        f[:] = cv2.convertScaleAbs(f, alpha=1 - .62 * a)
        blend(f, text('Play it: link in the description', 78, INK), W / 2, 200, a)
        blend(f, text('Not an official Minecraft product. Not approved by or associated with Mojang or Microsoft.', 28, (215, 215, 215), 'Inter:medium'), W / 2, 1015, a)
    return fn

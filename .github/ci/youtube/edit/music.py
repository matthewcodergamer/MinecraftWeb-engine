"""An original, quiet backing track and a few sound effects, all made from sine waves and noise."""
import numpy as np
from scipy.signal import butter, sosfilt
SR = 48000
rng = np.random.default_rng(7)


def lp(x, f, n=2): return sosfilt(butter(n, f, 'low', fs=SR, output='sos'), x, axis=0)
def hp(x, f, n=2): return sosfilt(butter(n, f, 'high', fs=SR, output='sos'), x, axis=0)
def hz(m): return 440 * 2 ** ((m - 69) / 12)


def keys(m, dur, vel=1.0):
    t = np.arange(int(dur * SR)) / SR
    x = sum(a * np.sin(2 * np.pi * hz(m) * k * t + .3 * k) * np.exp(-t * d) for k, a, d in ((1, 1, 1.6), (2, .35, 2.6), (3, .12, 4), (7, .03, 9)))
    return x * vel * np.minimum(1, t / .006) * np.minimum(1, (dur - t) / .05)


def add(buf, x, at, gain, pan=0.0):
    i = int(at * SR)
    x = x[:max(0, len(buf) - i)]
    buf[i:i + len(x), 0] += x * gain * np.sqrt((1 - pan) / 2)
    buf[i:i + len(x), 1] += x * gain * np.sqrt((1 + pan) / 2)


def track(seconds, drums=(), bpm=96):
    """drums: [(from, to)] seconds with a beat; the rest is chords and bass only."""
    beat = 60 / bpm; bar = 4 * beat
    buf = np.zeros((int((seconds + 4) * SR), 2)); dr = np.zeros_like(buf)
    chords = [(41, (60, 64, 67, 69)), (43, (59, 62, 67, 69)), (45, (60, 64, 67, 71)), (40, (59, 62, 64, 67)),
              (41, (60, 64, 67, 69)), (43, (59, 62, 65, 69)), (36, (60, 64, 67, 71)), (36, (60, 62, 67, 71))]
    t = np.arange(int(.35 * SR)) / SR
    kick = np.sin(2 * np.pi * (48 * t + 9 * (1 - np.exp(-t * 32)))) * np.exp(-t * 11)
    hat = hp(rng.standard_normal(int(.06 * SR)), 7500) * np.exp(-np.arange(int(.06 * SR)) / SR * 85)
    sn = hp(lp(rng.standard_normal(int(.2 * SR)), 5200), 900) * np.exp(-np.arange(int(.2 * SR)) / SR * 26)
    n = int(seconds / bar) + 1
    for b in range(n):
        t0 = b * bar; root, notes = chords[b % 8]
        for m, p in zip(notes, (-.4, -.1, .15, .4)):
            add(buf, keys(m, bar * 1.05, .55), t0 + rng.uniform(0, .012), .10, p)
            add(buf, keys(m, beat * 1.3, .4), t0 + 2.5 * beat, .07, p)
        arp = [notes[i] + 12 for i in (0, 2, 1, 3, 2, 3)]
        for i, m in enumerate(arp):
            add(buf, keys(m, beat * 1.5, .5), t0 + (i * .5 + .5) * beat, .045, (-.5, .5)[i % 2])
        tt = np.arange(int(beat * 1.7 * SR)) / SR
        bass = np.sin(2 * np.pi * hz(root) * tt) * np.exp(-tt * 1.4) * np.minimum(1, tt / .01) * np.minimum(1, (tt[-1] - tt) / .05)
        add(buf, bass, t0, .26); add(buf, bass, t0 + 2.5 * beat, .18)
        if any(a <= t0 + .01 and t0 + bar <= z + bar * .5 for a, z in drums):
            for q in (0, 1.75, 2.5): add(dr, kick, t0 + q * beat, .42)
            for q in (1, 3): add(dr, sn, t0 + q * beat, .16)
            for i in range(8): add(dr, hat, t0 + (i * .5 + (.06 if i % 2 else 0)) * beat, .05 if i % 2 else .08, .2)
    mix = lp(buf, 3800) + lp(dr, 9000)
    mix = mix[:int(seconds * SR)]
    f = int(2.5 * SR); mix[-f:] *= np.linspace(1, 0, f)[:, None] ** 1.5
    return (mix / np.abs(mix).max() * .7).astype(np.float32)


def whoosh(d=.45, up=True):
    n = int(d * SR); t = np.linspace(0, 1, n); x = rng.standard_normal((n, 2)); out = np.zeros((n, 2))
    for k in range(12):
        a, b = k * n // 12, (k + 1) * n // 12
        f = 350 + 2600 * (np.sin(np.pi * (k + .5) / 12) if up else 1 - k / 12)
        out[a:b] = sosfilt(butter(2, (f * .6, f * 1.6), 'band', fs=SR, output='sos'), x, axis=0)[a:b]
    k = np.hanning(481)[:, None]; env = np.sin(np.pi * t) ** 2
    return (out * env[:, None] / np.abs(out).max() * .5).astype(np.float32)


def pop(f=520):
    t = np.arange(int(.12 * SR)) / SR
    x = np.sin(2 * np.pi * (f * t + 160 * t * t * 4)) * np.exp(-t * 38) * np.minimum(1, t / .002)
    return (np.stack([x, x], 1) * .4).astype(np.float32)


def thud():
    t = np.arange(int(.5 * SR)) / SR
    x = np.sin(2 * np.pi * (45 * t + 6 * (1 - np.exp(-t * 25)))) * np.exp(-t * 8) + .12 * lp(rng.standard_normal(len(t)), 700) * np.exp(-t * 18)
    return (np.stack([x, x], 1) * .55).astype(np.float32)

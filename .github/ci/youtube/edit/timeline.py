"""Lays shots under the spoken lines. A beat = one or more lines with pauses, and the cuts inside it."""
import json
from engine import *
from mix import voice_line, mix
import music as M

V = json.load(open(f'{Y}/voice/voice.json'))


class Edit:
    def __init__(self):
        self.t, self.shots, self.voices, self.fx, self.words, self.marks = 0.0, [], [], [], {}, {}

    def beat(self, lines, shots, lead=0.0, tail=.18, gap=.12, name=None):
        """lines: voice keys (or (key, pause before)). shots: [(cut time or word anchor, shot)], first at 0.
        A cut is seconds from the beat's start, or 'key:n' = the start of word n of that line (+/- '.2')."""
        t0 = self.t; t = t0 + lead
        for i, l in enumerate(lines):
            k, pause = l if isinstance(l, tuple) else (l, gap if i else 0)
            x, off, d = voice_line(k)
            t += pause
            self.voices.append((t, x))
            self.words[k] = [t] + [(t + w[1] - off) for w in V[k]['words'] if any(c.isalnum() for c in w[0])] + [t + d]
            t += d
        end = t + tail
        cuts = [t0 + self.when(c, t0) for c, _ in shots]
        for (a, (_, s)), b in zip(zip(cuts, shots), cuts[1:] + [end]):
            self.shots.append(dict(s, t0=a, t1=b))
        self.t = end
        if name:
            self.marks[name] = t0
        return self

    def when(self, c, t0):
        if not isinstance(c, str):
            return c
        k, _, r = c.partition(':')
        n, _, d = r.partition('+') if '+' in r else r.partition('-') if '-' in r[1:] else (r, '', '0')
        sign = -1 if '-' in r[1:] else 1
        return self.words[k][int(n)] + sign * float(d or 0) - t0

    def at(self, c):
        return self.when(c, 0)

    def finish(self):
        f = 0
        for s in self.shots:
            a = round(s['t0'] * FPS); b = round(s['t1'] * FPS)
            s['start'], s['frames'] = a / FPS, max(1, b - a)
        return self


def rel(e, c, s):
    """Zoom key times may be given as word anchors: turned into seconds within the shot."""
    z = s.get('zoom')
    return z


def resolve(e):
    for s in e.shots:
        for key in ('zoom',):
            if s.get(key):
                s[key] = [((e.at(k[0]) - s['t0']) if isinstance(k[0], str) else k[0],) + tuple(k[1:]) for k in s[key]]
        s['over'] = [f(e, s) if getattr(f, 'late', False) else f for f in s.get('over', [])]
    return e


def late(fn):
    """An overlay built once its shot's times are known: late(lambda e, s: tag(...))."""
    def g(e, s): return fn(e, s)
    g.late = True
    return g

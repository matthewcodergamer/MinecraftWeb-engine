"""Sound: voice lines, game sound under them, music, effects; ends at -14 LUFS."""
import json, subprocess
import numpy as np
from scipy.signal import butter, sosfilt, resample_poly
import soundfile as sf
import music as M
from engine import *


def voice_line(key):
    """One line at 48 kHz without the silence around it: (samples, trimmed start, seconds)."""
    x, sr = sf.read(f'{Y}/voice/{key}.wav')
    x = resample_poly(x, 2, 1)
    x = sosfilt(butter(2, 75, 'high', fs=SR, output='sos'), x)
    env = np.convolve(np.abs(x), np.ones(480) / 480, 'same')
    on = np.where(env > .006)[0]
    a, b = max(0, on[0] - int(.03 * SR)), min(len(x), on[-1] + int(.09 * SR))
    x = x[a:b]
    # Gentle compression, then a fixed loudness for every line.
    e = np.sqrt(np.convolve(x * x, np.ones(1440) / 1440, 'same')) + 1e-6
    g = np.minimum(1, (.11 / e) ** .45)
    x = x * g
    lo = sosfilt(butter(1, 220, 'low', fs=SR, output='sos'), x); hi = sosfilt(butter(1, 5200, 'high', fs=SR, output='sos'), x)
    x = x + .12 * lo + .28 * hi
    loud = np.sqrt(np.mean(x[np.abs(x) > .01] ** 2))
    x = x * (.135 / loud)
    f = int(.008 * SR); x[:f] *= np.linspace(0, 1, f); x[-f:] *= np.linspace(1, 0, f)
    return x.astype(np.float32), a / SR, len(x) / SR


def duck(gain_at, n, voice, depth_db, attack=.12, release=.35):
    env = np.zeros(n, np.float32)
    for s, d in voice:
        env[int(max(0, s - attack) * SR):int((s + d) * SR)] = 1
    k = int(release * SR); step = 480
    e = env[::step].copy(); r = step / k
    for i in range(1, len(e)):
        e[i] = max(e[i], e[i - 1] - r)
    for i in range(len(e) - 2, -1, -1):
        e[i] = max(e[i], e[i + 1] - step / (attack * SR))
    g = np.interp(np.arange(n), np.arange(len(e)) * step, 10 ** (-depth_db * e / 20))
    return g[:, None].astype(np.float32) * gain_at


def mix(total, shots, voices, effects, music_db=-21, beats=(), quiet=(), with_voice=True):
    n = int(total * SR) + 1
    game, vo, fx = (np.zeros((n, 2), np.float32) for _ in range(3))
    spans = []
    for s in shots:
        g = s.get('sound', 1.0)
        if not g or callable(s['src']) or s['src'].endswith(('.jpg', '.png')) or s.get('speed', 1) != 1:
            continue
        x = pcm(TAKES + s['src'] if '/' not in s['src'] else s['src'], s.get('at', 0), s['frames'] / FPS) * g
        i = int(s['start'] * SR); x = x[:n - i]
        f = min(int(.03 * SR), len(x) // 2)
        if f:
            x[:f] *= np.linspace(0, 1, f)[:, None]; x[-f:] *= np.linspace(1, 0, f)[:, None]
        game[i:i + len(x)] += x
    for start, x in voices:
        i = int(start * SR); y = x[:max(0, n - i)]; vo[i:i + len(y)] += y[:, None]; spans.append((start, len(x) / SR))
    for at, x, g in effects:
        i = max(0, int(at * SR)); y = x[:max(0, n - i)] * g; fx[i:i + len(y)] += y
    mus = M.track(total, beats)[:n]; mus = np.pad(mus, ((0, n - len(mus)), (0, 0)))
    for a, b in quiet:   # the music steps back for a moment
        i, j = int(a * SR), int(b * SR); f = int(.4 * SR)
        e = np.ones(n, np.float32); e[i:j] = 0; e[max(0, i - f):i] = np.linspace(1, 0, min(f, i)); e[j:j + f] = np.linspace(0, 1, f)[:max(0, n - j)]
        mus = mus * e[:, None]
    v = spans if with_voice else []
    out_ = duck(game, n, v, 8) * 1.0 + duck(mus, n, v, 6) * 10 ** (music_db / 20) + fx * .55 + (vo if with_voice else 0)
    # Soft limiter, then two-pass loudness to YouTube's level.
    out_ = np.tanh(out_ * 1.05) / 1.05
    name = TMP + ('mix.wav' if with_voice else 'mix_novoice.wav')
    write_wav(name, out_)
    m = subprocess.run(['ffmpeg', '-hide_banner', '-i', name, '-af', 'loudnorm=I=-14:TP=-1.2:LRA=9:print_format=json', '-f', 'null', '-'], capture_output=True, text=True).stderr
    j = json.loads(m[m.rindex('{'):])
    final = name.replace('.wav', '_final.wav')
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', name, '-af', f"loudnorm=I=-14:TP=-1.2:LRA=9:measured_I={j['input_i']}:measured_TP={j['input_tp']}:measured_LRA={j['input_lra']}:measured_thresh={j['input_thresh']}:offset={j['target_offset']}:linear=true", '-ar', str(SR), final], check=True)
    return final

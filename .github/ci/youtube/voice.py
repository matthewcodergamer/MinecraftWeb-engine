import json, os, sys
import numpy as np, soundfile as sf
from kokoro import KPipeline
spec = json.load(open(sys.argv[1])); os.makedirs('voice', exist_ok=True)
pipe = KPipeline(lang_code='a', repo_id='hexgrad/Kokoro-82M'); out = {}
for key, text in spec['lines']:
    audio, words, off = [], [], 0.0
    for r in pipe(text, voice=spec['voice'], speed=spec['speed']):
        a = r.audio.numpy()
        for t in r.tokens or []:
            if t.start_ts is not None: words.append([t.text, round(off + t.start_ts, 3), round(off + t.end_ts, 3)])
        audio.append(a); off += len(a) / 24000
    a = np.concatenate(audio); sf.write(f'voice/{key}.wav', a, 24000)
    out[key] = {'text': text, 'seconds': round(len(a) / 24000, 3), 'words': words}; print('VOICE', key, out[key]['seconds'], flush=True)
json.dump(out, open('voice/voice.json', 'w'))

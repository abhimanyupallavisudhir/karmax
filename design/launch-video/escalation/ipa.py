#!/usr/bin/env python3
"""How a take really says "tavya": a phoneme recogniser's IPA (facebook/wav2vec2-lv-60-espeak-cv-ft),
for the whole take and for the word between "built" and "the" (Whisper finds it). Whisper alone
can't hear /tʌvjə/ from /tuːvjə/ ("Tuvia" either way); this can.
Usage: ipa.py TAKE.mp3 [TAKE2.wav …] [--json OUT.json] [--at START END (s, film/narration time; one file)]"""
import json, subprocess, sys
import numpy as np, torch
from transformers import AutoProcessor, AutoModelForCTC

SR = 16000
import argparse
ap = argparse.ArgumentParser(); ap.add_argument('files', nargs='+'); ap.add_argument('--json'); ap.add_argument('--at', nargs=2, type=float)
opt = ap.parse_args(); files, out, at = opt.files, opt.json, opt.at

def decode(path):
    raw = subprocess.run(['ffmpeg', '-loglevel', 'error', '-i', path, '-ac', '1', '-ar', str(SR), '-f', 'f32le', '-'], capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.float32).copy()

proc = AutoProcessor.from_pretrained('facebook/wav2vec2-lv-60-espeak-cv-ft')
model = AutoModelForCTC.from_pretrained('facebook/wav2vec2-lv-60-espeak-cv-ft').eval()
def ipa(x):
    with torch.no_grad():
        logits = model(proc(x, sampling_rate=SR, return_tensors='pt').input_values).logits
    return proc.batch_decode(torch.argmax(logits, -1))[0]

asr = None
def name_window(path, x):
    """The span of the word after "built" (the name), padded 60 ms each side."""
    global asr
    if asr is None:
        from faster_whisper import WhisperModel
        asr = WhisperModel('small.en', device='cpu', compute_type='int8')
    segs, _ = asr.transcribe(path, word_timestamps=True, beam_size=5)
    words = [w for s in segs for w in s.words]
    for i, w in enumerate(words[:-1]):
        if w.word.strip().lower().startswith('built'):
            nxt = words[i + 1]
            j = i + 1
            # The name can come out as two words ("Tuv yuh"): take everything up to "the".
            while j + 1 < len(words) and not words[j + 1].word.strip().lower().startswith('the'): j += 1
            return max(0, nxt.start - 0.06), words[j].end + 0.06, ''.join(words[k].word for k in range(i + 1, j + 1)).strip()
    return None

rows = []
for f in files:
    x = decode(f)
    row = {'file': f, 'ipa': ipa(x)}
    win = (at[0], at[1], '') if at else name_window(f, x)
    if win:
        a, b, heard = win
        row.update({'name_ipa': ipa(x[int(a * SR):int(b * SR)]), 'whisper': heard, 'window': [round(a, 2), round(b, 2)]})
    rows.append(row)
    print(f"{f}\n  name: {row.get('name_ipa', '?')}   (Whisper: {row.get('whisper', '?')})\n  all:  {row['ipa']}", flush=True)
if out: json.dump(rows, open(out, 'w'), ensure_ascii=False, indent=1)

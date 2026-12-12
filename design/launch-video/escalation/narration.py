#!/usr/bin/env python3
"""The narration track, assembled from one take per sentence (voice/Lnn.mp3, made with generate:
microsoft/mai-voice-2.1, voice en-IN-Dhruv: an Indian-English voice that reads Devanagari "तव्य" as
/tʌvjə/, TUV-yuh, with the dental t; ../escalation/pronunciation/ has the shoot-out), and the timeline it drives.

Each take is cut to its speech (-40 dB below its peak, 40 ms kept either side), sped up TEMPO× with
rubberband (pitch and formants kept; the payoff keeps its own pace), then laid end to end with the gaps
below (the jokes' beats included). The payoff is one sentence: its comma after "Congratulations" is held
to PAYOFF_BEAT. Whisper (small.en) then times every word of the result.
  → narration.wav (48 kHz mono, -16 LUFS), narration.mp3, narration.json:
    {duration, lines: [{id, text, start, end, words: [{w, start, end}]}]}
The film's voiceless ending (the "Built with tavya" grid, the end card) is the timeline's, after the last line.
Usage: narration.py OUTDIR"""
import json, os, subprocess, sys
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = sys.argv[1] if len(sys.argv) > 1 else '/tmp/demo/esc'
SR, TEMPO, LEAD, TAIL, PAYOFF_BEAT = 48000, 1.12, 0.4, 0.0, 0.2
MODEL, VOICE = 'microsoft/mai-voice-2.1', 'en-IN-Dhruv:MAI-Voice-2.1'
# id, what is said (as the TTS was asked: "tavya" in Devanagari, ".env" spelled out), the gap after it (s).
LINES = [
    ('L01', "Give an AI a computer and a browser, and you've got an agent.", 0.20),
    ('L02', "But you don't want to hold your laptop open, babysitting Claude Code all day.", 0.26),
    ('L03', "So you move agents to cloud computers, in parallel — like Claude Code on the web, Codex, Devin, Cursor, or Paperclip.", 0.26),
    ('L04', "But most workspaces stop at code.", 0.20),
    ('L05', "You've got dot E N V secrets, huge datasets and databases, and videos.", 0.20),
    ('L06', "So you make it like Google Drive — except agents run straight on it.", 0.26),
    ('L07', "But real work needs logins, and money.", 0.20),
    ('L08', "So you add a password vault agents use without seeing, their own inbox, and a card with a hard budget.", 0.26),
    ('L09', "But half the internet blocks cloud servers.", 0.20),
    ('L10', "So you build a residential relay, routing agents right through your own computer's IP.", 0.26),
    ('L11', "Great. Except now you're stuck creating and reviewing tasks all day.", 0.20),
    ('L12', "Wait — agents can do that too.", 0.20),
    ('L13', "So they message each other, spawn sub-tasks, review work, and approve requests through an Authorizer.", 0.26),
    ('L14', "Of course, every model has quirks.", 0.20),
    ('L15', "Some are a little too eager to please.", 0.35),
    ('L16', "And some are a bit... well, Reddit.", 0.45),
    ('L17', "So you let different models check each other's work.", 0.26),
    ('L18', "Now trigger tasks from dependencies, schedules, or webhooks — like package updates, or breaking news — and your project runs itself.", 0.20),
    ('L19', "Add a shared wiki for agent memory, built-in image, video, and voice generation with no extra keys, and your human teammates.", 0.50),
    ('L20', "Congratulations — you just built तव्य, the best agent workspace for all your work!", 0.0),  # one breath: no beat before the name
]

def decode(path):
    raw = subprocess.run(['ffmpeg', '-loglevel', 'error', '-i', path, '-ac', '1', '-ar', str(SR), '-f', 'f32le', '-'], capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.float32).copy()

def speech(x):
    hop = SR // 100
    env = np.array([np.sqrt(np.mean(x[i:i + hop] ** 2) + 1e-12) for i in range(0, len(x), hop)])
    db = 20 * np.log10(env); on = np.where(db > db.max() - 40)[0]
    a, b = max(0, on[0] * hop - int(0.04 * SR)), min(len(x), (on[-1] + 1) * hop + int(0.04 * SR))
    y = x[a:b].copy(); f = int(0.008 * SR); y[:f] *= np.linspace(0, 1, f); y[-f:] *= np.linspace(1, 0, f)
    return y

SLOW = {'L20'}  # the payoff at its natural pace: the name stays crisp

def stretch(x, tempo):
    if tempo == 1: return x
    p = subprocess.run(['ffmpeg', '-loglevel', 'error', '-f', 'f32le', '-ar', str(SR), '-ac', '1', '-i', '-', '-af',
                        f'rubberband=tempo={tempo}:pitchq=quality:formant=preserved:transients=crisp', '-f', 'f32le', '-'],
                       input=x.tobytes(), capture_output=True, check=True)
    return np.frombuffer(p.stdout, np.float32).copy()

def tighten(x, beat):
    """Holds every pause inside a take (below -35 dB of its peak for over `beat` s) to `beat` s."""
    hop = SR // 100
    env = np.array([np.sqrt(np.mean(x[i:i + hop] ** 2) + 1e-12) for i in range(0, len(x), hop)])
    quiet = 20 * np.log10(env) < 20 * np.log10(env.max()) - 35
    keep, i, f = np.ones(len(x), bool), 0, int(0.01 * SR)
    while i < len(quiet):
        j = i
        while j < len(quiet) and quiet[j]: j += 1
        if j > i and i > 0 and j < len(quiet) and (j - i) * hop > beat * SR:
            a, b = i * hop + int(beat * SR / 2), j * hop - int(beat * SR / 2)
            keep[a:b] = False
        i = j + 1
    y = x[keep].copy()
    return y

os.makedirs(OUT, exist_ok=True)
parts, lines, t = [np.zeros(int(LEAD * SR), np.float32)], [], LEAD
for id_, text, gap in LINES:
    y = speech(decode(os.path.join(HERE, 'voice', f'{id_}.mp3')))
    if id_ == 'L20': y = tighten(y, PAYOFF_BEAT)
    y = stretch(y, 1 if id_ in SLOW else TEMPO)
    lines.append({'id': id_, 'text': text, 'start': round(t, 3), 'end': round(t + len(y) / SR, 3)})
    parts += [y, np.zeros(int(gap * SR), np.float32)]; t += len(y) / SR + gap
parts.append(np.zeros(int(TAIL * SR), np.float32))
voice = np.concatenate(parts)
import pyloudnorm
meter = pyloudnorm.Meter(SR)
voice *= 10 ** ((-16 - meter.integrated_loudness(voice)) / 20)
import soundfile
soundfile.write(f'{OUT}/narration.wav', voice, SR, subtype='PCM_24')
subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-i', f'{OUT}/narration.wav', '-c:a', 'libmp3lame', '-b:a', '128k', f'{OUT}/narration.mp3'], check=True)

# Every word's time, for cuts that land on syllables.
from faster_whisper import WhisperModel
asr = WhisperModel('small.en', device='cpu', compute_type='int8')
segs, _ = asr.transcribe(f'{OUT}/narration.wav', word_timestamps=True, beam_size=5)
words = [{'w': w.word.strip(), 'start': round(w.start, 3), 'end': round(w.end, 3)} for s in segs for w in s.words]
for line in lines:
    line['words'] = [w for w in words if line['start'] - 0.15 <= (w['start'] + w['end']) / 2 <= line['end'] + 0.15]
duration = len(voice) / SR
json.dump({'duration': round(duration, 3), 'tempo': TEMPO, 'model': MODEL, 'voice': VOICE, 'lines': lines}, open(f'{OUT}/narration.json', 'w'), indent=1)
print(f'narration {duration:.2f} s, {len(words)} words; transcript:')
print(' '.join(w['w'] for w in words))

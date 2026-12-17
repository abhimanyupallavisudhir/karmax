#!/usr/bin/env python3
"""The escalation cut's sound: the narration over a synthesized score (no samples, nothing licensed),
the score ducked under the voice, with UI accents where the picture asks for them; mastered for the web.

    python3 mix.py OUT.wav RENDER.json NARRATION.wav NARRATION.json [STATS.json]

RENDER.json is render.cjs's (scenes, sfx [[t, kind]], swells [[from, to]], duration).
- Score: ~121 BPM in D major (Dmaj9 – Bm9 – Gmaj9 – A6sus, the first cut's harmony, ../first-cut/music.py),
  a soft pad and sub, a plucked 8th-note arpeggio, a light kick, a closed hat and a rim on 2 and 4:
  minimal and rhythmic, under a voice.
- Ducking: while a line is spoken (narration.json's times, with 80 ms before and 150 ms after) the score
  sits DUCK_DB below where it rests, so its loudness is ~20 dB under the voice's; it comes back up only
  in the swells (the beat after "…well, Reddit.", the proofs after "Congratulations.", the end card), never in the
  short gaps between sentences (no pumping). Gain moves are 120 ms (down) and 300 ms (up) ramps.
- Accents: click, pop, tick, whoosh, a muted buzz (the 403), chimes (the Authorizer, the relay, the end).
- Master: integrated loudness -14 LUFS, true peak ≤ -1 dBTP (a 4× oversampled lookahead limiter).
"""
import json, sys
import numpy as np
import pyloudnorm
import soundfile
from scipy.signal import butter, sosfilt, resample_poly

SR = 48000
out, render_json, narr_wav, narr_json = sys.argv[1:5]
stats_path = sys.argv[5] if len(sys.argv) > 5 else None
R = json.load(open(render_json)); NJ = json.load(open(narr_json))
duration = R['duration']
N = int(SR * duration)
rng = np.random.default_rng(7)
# Put the resolution exactly on the final card. The gallery gets ten beats.
end_card = R['scenes'][-1][0]
BEAT = end_card / 176
BAR = 4 * BEAT
midi = lambda m: 440 * 2 ** ((m - 69) / 12)
lp = lambda x, f, o=2: sosfilt(butter(o, f, 'low', fs=SR, output='sos'), x)
hp = lambda x, f, o=2: sosfilt(butter(o, f, 'high', fs=SR, output='sos'), x)
bp = lambda x, a, b, o=2: sosfilt(butter(o, [a, b], 'band', fs=SR, output='sos'), x)

def buf(): return np.zeros((N + SR, 2))
def add(dst, sig, t0, gain=1.0, pan=0.0):
    i = int(t0 * SR)
    if i >= N or i + len(sig) <= 0: return
    if i < 0: sig, i = sig[-i:], 0
    sig = sig[: N + SR - i]
    dst[i:i + len(sig), 0] += sig * gain * (1 - max(pan, 0))
    dst[i:i + len(sig), 1] += sig * gain * (1 + min(pan, 0))
def env(n, a, r, sustain=1.0):
    e = np.ones(n) * sustain
    na, nr = max(1, int(a * SR)), int(r * SR)
    e[:na] = np.linspace(0, sustain, na)
    if nr: e[-nr:] *= np.linspace(1, 0, nr)
    return e

# ── the score ──
CHORDS = [[50, 57, 61, 64, 66, 69], [47, 54, 57, 61, 62, 66], [43, 50, 54, 57, 59, 62], [45, 52, 54, 57, 59, 64]]
ROOTS = [38, 35, 31, 33]
def saw(f, n, detune):
    t = np.arange(n) / SR; x = np.zeros(n)
    for d in (-detune, 0, detune):
        ff = f * (1 + d)
        for h in range(1, int(5000 // ff) + 1): x += np.sin(2 * np.pi * ff * h * t + h * 0.37) / h
    return x / 3
music = buf()
t = 0.0; ci = 0
while t < end_card - 0.001:
    n = int(2 * BAR * SR) + int(0.8 * SR); chord = CHORDS[ci % 4]
    for k, m in enumerate(chord):
        for side, det in ((-0.6, 0.0035), (0.6, 0.0045)):
            add(music, lp(saw(midi(m), n, det), 700 + 400 * (k / len(chord)), 4) * env(n, 0.9, 0.9), t, 0.026, side)
    add(music, np.sin(2 * np.pi * midi(ROOTS[ci % 4]) * np.arange(n) / SR) * env(n, 0.5, 0.8), t, 0.09)
    t += 2 * BAR; ci += 1
def pluck(f, n=int(0.5 * SR), bright=0.5):
    tt = np.arange(n) / SR
    return sum(np.sin(2 * np.pi * f * h * tt) / h ** (1.6 - bright) for h in (1, 2, 3, 4)) * np.exp(-tt * 8) * env(n, 0.004, 0.06)
ARP = [0, 2, 3, 5, 4, 2, 3, 1]
k = 0; t = 0.0
while t < end_card - 0.001:
    chord = CHORDS[int(t // (2 * BAR)) % 4]
    add(music, pluck(midi(chord[ARP[k % 8] % len(chord)] + 12), bright=min(1.0, 0.3 + t / duration)), t, 0.06, 0.35 if k % 2 else -0.35)
    t += BEAT / 2; k += 1
def kick():
    n = int(0.3 * SR); tt = np.arange(n) / SR
    return np.sin(2 * np.pi * np.cumsum(52 + 80 * np.exp(-tt * 30)) / SR) * np.exp(-tt * 10)
def hat(n=int(0.05 * SR)): return hp(rng.standard_normal(n), 8000) * np.exp(-np.arange(n) / SR * 80)
def rim():
    n = int(0.08 * SR); tt = np.arange(n) / SR
    return (bp(rng.standard_normal(n), 1500, 4500) * 0.6 + np.sin(2 * np.pi * 820 * tt)) * np.exp(-tt * 55)
beat0 = R['scenes'][1][0] if len(R['scenes']) > 1 else 8.0
b = 0; t = 0.0
while t < end_card - 0.001:
    if t >= beat0 - 0.01:
        if b % 2 == 0: add(music, kick(), t, 0.38)
        else: add(music, rim(), t, 0.05, 0.1)
        add(music, hat(), t + BEAT / 2, 0.045, 0.25)
        # A syncopated pickup on the way into the next bar.
        if b % 4 == 3 and t > 24: add(music, kick(), t + BEAT * 0.75, 0.18)
    t += BEAT; b += 1
# A little answering melody in the space vacated by the voice.
for beat, note in [(0,74), (1.5,76), (2,78), (3,81), (4.5,78), (6,76), (7.5,73), (8,69), (9,73)]:
    add(music, pluck(midi(note), bright=0.6), end_card + (beat-10)*BEAT, 0.14)
for c, _ in R['scenes'][1:-1]:  # a breath of air into each new step
    n = int(0.5 * SR)
    add(music, lp(hp(rng.standard_normal(n), 1200), 6000) * np.linspace(0, 1, n) ** 2.4, c - 0.5, 0.02)
n = int(6.0 * SR)  # the end: the tonic rings out under the card
for m in [50, 57, 62, 66, 69, 74]:
    tt = np.arange(n) / SR
    add(music, np.sin(2 * np.pi * midi(m) * tt) * np.exp(-tt * 0.6) * env(n, 0.02, 1.5), end_card, 0.045)
music = music[:N]
music[: int(0.4 * SR)] *= np.linspace(0, 1, int(0.4 * SR))[:, None]
music[-int(1.8 * SR):] *= (np.linspace(1, 0, int(1.8 * SR)) ** 1.5)[:, None]

# ── accents ──
def tone(f, n, decay, a=0.002): tt = np.arange(n) / SR; return np.sin(2 * np.pi * f * tt) * np.exp(-tt * decay) * env(n, a, 0.01)
def bell(fs, n, decay): return sum(tone(f, n, decay * (1 + i * 0.6)) / (1 + i) for i, f in enumerate(fs))
SOUNDS = {
    'click': (lambda: hp(rng.standard_normal(int(0.012 * SR)), 2500) * np.exp(-np.arange(int(0.012 * SR)) / SR * 400), 0.10),
    'pop': (lambda: (lambda tt: np.sin(2 * np.pi * np.cumsum(900 - 500 * (tt / tt[-1])) / SR) * np.exp(-tt * 30))(np.arange(int(0.09 * SR)) / SR), 0.11),
    'tick': (lambda: tone(2400, int(0.04 * SR), 160), 0.05),
    'whoosh': (lambda: bp(rng.standard_normal(int(0.32 * SR)), 500, 5000) * np.sin(np.linspace(0, np.pi, int(0.32 * SR))) ** 2, 0.05),
    'buzz': (lambda: lp(np.sign(np.sin(2 * np.pi * 116 * np.arange(int(0.3 * SR)) / SR)), 700, 4) * env(int(0.3 * SR), 0.01, 0.12), 0.10),
    'chime': (lambda: bell([1318.5, 1975.5, 2637.0], int(1.4 * SR), 3.2), 0.07),
    'chime-soft': (lambda: bell([1174.7, 1760.0], int(1.0 * SR), 4.0), 0.05),
    'chime-end': (lambda: bell([587.3, 880.0, 1174.7, 1480.0, 1760.0], int(3.0 * SR), 1.3), 0.07),
}
accents = buf()
for t0, kind in R['sfx']:
    make, g = SOUNDS[kind]
    add(accents, make(), t0, g, 0.0)
accents = accents[:N]

# ── the voice, and the score ducked under it ──
voice, sr = soundfile.read(narr_wav, dtype='float64')
assert sr == SR, sr
voice = np.pad(voice, (0, max(0, N - len(voice))))[:N]
meter = pyloudnorm.Meter(SR)
REST_LUFS, DUCK_DB = -24.0, -8.5   # the score where nobody speaks; how far it drops under a line
SWELL_DB = 3.0                      # …and how far above its rest it rises in the swells
music *= 10 ** ((REST_LUFS - meter.integrated_loudness(music)) / 20)
target = np.zeros(N)                # gain in dB, before smoothing
speaking = np.zeros(N, bool)
for l in NJ['lines']:
    speaking[int((l['start'] - 0.08) * SR): int((l['end'] + 0.15) * SR)] = True
# Short gaps between lines stay ducked; only the swells open.
target[:] = DUCK_DB
first = NJ['lines'][0]['start']
target[: int((first - 0.08) * SR)] = 0
for a, b in R['swells']:
    target[int(a * SR + 0.15 * SR): int(b * SR - 0.08 * SR)] = SWELL_DB
target[speaking] = DUCK_DB
# Ramps: 120 ms down, 300 ms up (one-pole followers on the dB curve, at 1 kHz).
step = SR // 1000
coarse = target[::step]
sm = np.empty_like(coarse); g = coarse[0]
down, up = 1 - np.exp(-1 / 120), 1 - np.exp(-1 / 300)
for i, v in enumerate(coarse):
    g += (v - g) * (down if v < g else up); sm[i] = g
gain_db = np.repeat(sm, step)[:N]
gain_db = np.pad(gain_db, (0, N - len(gain_db)), mode='edge')
ducked = music * (10 ** (gain_db / 20))[:, None]

mix = ducked + accents + voice[:, None]
# Master: -14 LUFS integrated, then a 4×-oversampled lookahead limiter for ≤ -1 dBTP.
mix *= 10 ** ((-14.0 - meter.integrated_loudness(mix)) / 20)
def true_peak(x): return 20 * np.log10(np.max(np.abs(resample_poly(x, 4, 1, axis=0))) + 1e-12)
ceiling = 10 ** (-3.0 / 20)
up4 = np.abs(resample_poly(mix, 4, 1, axis=0)).max(axis=1)
peak = up4.reshape(-1, 4).max(axis=1)[:N]
need = np.minimum(1.0, ceiling / np.maximum(peak, 1e-9))
look = int(0.005 * SR)
from scipy.ndimage import minimum_filter1d
need = minimum_filter1d(need, size=2 * look + 1)
gl = np.empty_like(need); g = 1.0; rel = 1 - np.exp(-1 / (0.08 * SR))
for i, v in enumerate(need):
    g = v if v < g else g + (v - g) * rel; gl[i] = g
mix *= gl[:, None]
for _ in range(2):  # the limiter took a little loudness: give it back, re-limited
    lufs = meter.integrated_loudness(mix)
    if abs(lufs + 14) < 0.15: break
    mix *= 10 ** ((-14.0 - lufs) / 20)
    mix = np.clip(mix, -ceiling, ceiling) if true_peak(mix) > -3.0 else mix
soundfile.write(out, mix.astype(np.float32), SR, subtype='PCM_24')

# What the reviewer asked for: loudness, true peak, the ducking, the beats.
def short_term(x, a, b): seg = x[int(a * SR): int(b * SR)]; return meter.integrated_loudness(seg) if len(seg) > SR * 0.5 else None
lines = NJ['lines']
speech_lufs = np.mean([v for l in lines if (v := short_term(voice, l['start'], l['end'])) is not None])
bed_under = np.mean([v for l in lines if (v := short_term(ducked.mean(axis=1), l['start'], l['end'])) is not None])
swell_bed = [short_term(ducked.mean(axis=1), a, b) for a, b in R['swells']]
stats = {
    'integrated_lufs': round(meter.integrated_loudness(mix), 2), 'true_peak_dbtp': round(true_peak(mix), 2),
    'voice_lufs_while_speaking': round(float(speech_lufs), 1), 'score_lufs_under_speech': round(float(bed_under), 1),
    'ducking_db_below_speech': round(float(speech_lufs - bed_under), 1),
    'score_lufs_in_swells': [round(v, 1) if v is not None else None for v in swell_bed],
    'tts': {'model': NJ.get('model'), 'voice': NJ.get('voice'), 'tempo': NJ.get('tempo')},
    'beats': [{'id': l['id'], 'start': l['start'], 'end': l['end']} for l in lines],
    'duration': round(duration, 3),
}
json.dump(stats, open(stats_path or out + '.stats.json', 'w'), indent=1)
print(json.dumps({k: v for k, v in stats.items() if k != 'beats'}))

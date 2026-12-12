# Audio report: escalation v2, Version A (2026-12-12)

Both cuts share one mix (`mix.py`; the numbers below are `make.sh`'s `*.audio.json`, landscape and portrait identical).

| | Landscape | Portrait | Target |
|---|---|---|---|
| Integrated loudness | -14.04 LUFS | -14.04 LUFS | −14 LUFS |
| True peak | -1.2 dBTP | -1.2 dBTP | ≤ −1 dBTP |
| Voice while speaking | -15.7 LUFS | -15.7 LUFS | |
| Score under speech | -37.1 LUFS | -37.1 LUFS | |
| **Score ducked below speech** | **21.4 dB** | **21.4 dB** | 18–22 dB |
| Score in the swells (Reddit beat · grid · end card) | [None, -22.4, -28.0] | [None, -22.4, -28.0] | the grid +5 dB over rest |
| Duration | 86.018 s | 86.018 s | |

The first swell (0.45 s after "…well, Reddit.") is shorter than the meter's 0.5 s minimum, so it has no reading.

**Voice:** `microsoft/mai-voice-2.1`, `en-IN-Dhruv:MAI-Voice-2.1`, tempo 1.12× (the payoff at its own pace).
Standalone narration: `narration.mp3` (77.7 s, −16 LUFS).

## The ending, voiceless

| Beat | From | To | |
|---|---|---|---|
| 9A payoff (voiced) | 73.36 s | 78.12 s | "Congratulations — you just built tavya, the best agent workspace for all your work." The comma after "Congratulations" is held to 0.2 s of silence. |
| 9B "Built with tavya" grid | 78.12 s | 83.12 s | 5.0 s of score alone, +5 dB over rest, with a whoosh and four ticks as the cards land. |
| 9C end card | 83.12 s | 86.02 s | The drums stop, the D-major tonic rings out, a 1.8 s fade. Poster at 85.02 s. |

## "tavya" in the mix (wav2vec2 phoneme IPA, `ipa.py`)

| Source | The payoff, as heard |
|---|---|
| The take (`voice/L20.mp3`, given `तव्य`) | …bɪlt **ðʌvjɚ** ðə bɛst… |
| `narration.wav` (trimmed, at −16 LUFS) | …bɪlt **tʌvjɚ** ðə bɛst… |
| The final mix (master and web encode) | …bɪlt **ðʌvɚ** ðə bɛst… |

The short /ʌ/ (TUV-) and the dental t̪ (written /ð/ by an English-trained model) hold in every source. In the
mastered mix the recogniser no longer separates the /j/ glide from the final vowel. The score isn't the cause:
ducking it a further 20 dB under the payoff gives the same reading. It's the same take, mastered 2 dB louder
and limited. Every other voice in the shoot-out (`pronunciation/`) said /tɑː/ or /tæ/ for the first vowel.

## Web encodes (`../workspace/web.sh`, PRESET=veryslow, X264=aq-mode=3, VKBPS=760, AAC 96k, two-pass)

| Cut | Size | SSIM vs master | fps |
|---|---|---|---|
| `web/media/tavya-launch.mp4` (1920×1080) | 9.47 MB | 0.9919 | 60 |
| `web/media/tavya-launch-portrait.mp4` (1080×1350) | 9.46 MB | 0.9902 | 60 |

## OCR privacy sweep (every 0.25 s, both web encodes)

0 banned hits in 344 frames per cut. The Pramāṇa credit was read 71 times (landscape) and 76 times (portrait),
all between 78.50 s and 83.25 s, inside the grid's allowed window (78.07–83.72 s).

    python3 ../workspace/ocr-sweep.py web/media/tavya-launch.mp4 0.25 4 --render landscape.render.json
    python3 ../workspace/ocr-sweep.py web/media/tavya-launch-portrait.mp4 0.25 4 --render portrait.render.json

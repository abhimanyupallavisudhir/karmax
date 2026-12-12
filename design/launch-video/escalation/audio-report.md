# Version B · Listening notes

**Chris, ElevenLabs eleven-v4, reading तव्य.** I heard a short vowel like the one in
“love,” followed by a single connected “vyuh.” The softer release suits the next phrase.
Whisper small.en transcribed the assembled line as “Congratulations! You just built Tuvya,
the best agent workspace for all your work.” The separate phoneme check
(facebook/wav2vec2-lv-60-espeak-cv-ft) returned /tʌvjɐ/ on the full take and again on
the mixed payoff. The isolated comparison returned /tʌvjə/. This agrees with what I heard.
The word starts around 79.30 s. No credits are spoken.

## The comparison MP3, in order

Each voice reads the name twice, first in Devanagari and then as “tavya” for Microsoft
and Speechify, or “Tuhhv yuh” for ElevenLabs.

| Voice | What I heard |
|---|---|
| Speechify simba-3.5 · ankit | “TV” on the first pass. The second has a brighter, wider vowel. |
| ElevenLabs eleven-multilingual-v2 · chris | The first is close but the glide is faint. The second splits into extra sounds. |
| ElevenLabs eleven-v4 · chris | Clear short vowel and glide on the first. The respelling works here too. |
| Microsoft MAI-Voice-2.1 · en-IN-Dhruv | Strong consonants and compact first reading. The Latin spelling lengthens the vowel. |
| Microsoft MAI-Voice-2.1 · en-IN-Priya | Very clear first reading. More deliberate, with a long pause and an extra syllable on the second. |
| Microsoft MAI-Voice-2.1 · hi-IN-Arjun | The ending sounds closer to “yeh.” The second stretches to three syllables. |
| Microsoft MAI-Voice-2.1 · hi-IN-Dhruv | Good first reading, lower and more measured. Long “ah” on the second. |

I also played the full payoff with v4 Brian, Daniel and both Chris spellings. Brian’s
weight made the line feel like an announcement. Daniel left more space after the first
word. Chris kept the same wry lift as “Wait” earlier in the film. I used one take and
removed 230 ms after “Congratulations” and 250 ms after the name, leaving about 50 ms
and 180 ms respectively. There is no cut to another performance.

Sarvam’s dashboard redirected to a login blocked by Cloudflare (403). The browser reported
the relay offline. I could not verify signup or a phone requirement. The fal request for
google/gemini-3.8-flash-tts with Charon, तव्य and an explicit “love ya” cue was declined
for exhausted balance. Neither service returned audio.

## Rhythm

I listened to both [the bridge short](https://www.youtube.com/shorts/yMQUnOIXP2s)
and [the air conditioner short](https://www.youtube.com/shorts/S5EKuvc09cQ) in full.
The bridge narrator gives the absurd consequences the same matter-of-fact delivery as
the engineering. The second film keeps the music running through successive problems
and leaves a little room just before the reveal. Here the ordinary joins are 100–160 ms,
the two character reactions get 350 and 450 ms, and the breath before the reveal gets
480 ms. The score is synthesized locally. No reference audio is in the film.

## Mix and timing

I checked the edited narration and the complete mix by ear. The five logo pops stay
behind the names, the relay click is short, and “well, Reddit” has space to land.
The new melody enters after “work.” The stereo master measured −14.03 LUFS integrated
and −2.71 dBTP with 4× oversampling. Mean line loudness before mastering was −16.1 LUFS
for the voice and −35.7 LUFS for the folded-down score, a 19.6 dB difference.

| Picture | Start (s) |
|---|---:|
| Laptop | 0.000 |
| Cloud computers | 7.274 |
| Files | 14.537 |
| Vault | 25.163 |
| Relay | 34.069 |
| Agents managing tasks | 41.243 |
| Model quirks | 52.318 |
| Cross-review | 60.285 |
| Triggers | 62.856 |
| Payoff | 77.479 |
| Four proofs | 82.439 |
| End card begins dissolving in | 87.439 |
| End card fully visible | 87.759 |
| End | 90.539 |

## Delivery checks

Both web copies have 5,432 frames at 60 fps. I listened to the full AAC mix, including
the change to music alone. The two final AAC streams have the same SHA-256 as the track
I checked. FFmpeg measured **−14.00 LUFS integrated, −1.78 dBTP** on both deliveries.
The extra limiter headroom and 0.15 dB web gain account for AAC overshoot and loudness loss.

| Delivery | Bytes | SSIM vs corresponding master | OCR every 250 ms |
|---|---:|---:|---:|
| 1920 × 1080 | 9,225,025 | 0.992098 | 363 frames, 0 banned hits |
| 1080 × 1350 | 9,192,813 | 0.990573 | 363 frames, 0 banned hits |

Only the gallery can show the public credit, from 82.439 s until its dissolve finishes
at 87.759 s. The window in gallery-window.json is the allow array from both renders.

# Version B · tavya.io listening notes

**ElevenLabs eleven-v4 · Chris.** The domain starts at 79.72 s. I hear “TUV-yuh dot
eye-oh” as a single name, with the short vowel in “love” and a quick glide into the
second syllable. The music stays low until the last “work.” The proof grid and end
card have no narration.

## Domain comparison

The attached domain-compare.mp3 presents four unedited takes in this order.

| Prompt fragment | Listening notes |
|---|---|
| तव्य.io | Clear letters with plenty of room around “eye-oh.” A little extra vowel in the name. |
| तव्य dot I O | The letters come out cleanly. The middle of the name still stretches. |
| तव्य dot eye oh | The suffix flows, but the name sounds closer to three syllables. |
| तव्य, dot eye oh | The shortest, clearest “vyuh.” This is the take in the film. |

I listened to seven payoff takes and one new Step 8 reading. For the payoff I used
one performance at its original speed. I shortened three quiet intervals by 260,
220 and 330 ms, leaving about 50 ms after “Congratulations,” 52 ms before “dot”
and 188 ms after the domain. All the spoken sounds are from that same recording.

On both the chosen take and the mixed line, wav2vec2
(facebook/wav2vec2-lv-60-espeak-cv-ft) returned /tʌvjə dɑːt aɪ oʊ/. It heard
/tʌviɐ/ on the first three. Whisper small.en spelled the name “Tovya.io” on
the mix and recognized the rest of the sentence. It also transcribed the updated
Step 8 line, including “and your project runs autonomously.” The last word starts
at 69.34 s. Its final syllables clear the next line about shared memory.

## Original voice selection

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
word. Chris kept the same wry lift as “Wait” earlier in the film.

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
and −2.77 dBTP with 4× oversampling. Mean line loudness before mastering was −16.1 LUFS
for the voice and −35.8 LUFS for the folded-down score, a 19.7 dB difference.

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
| Payoff | 77.798 |
| Four proofs | 83.578 |
| End card begins dissolving in | 88.578 |
| End card fully visible | 88.898 |
| End | 91.678 |

## Delivery checks

The intermediate master uses lossless ALAC. On this mix two successive AAC encodes
pushed “eye-oh” to −0.17 dBTP. Encoding once at 96 kb/s with 0.12 dB gain preserved
the articulation and kept the peak below the delivery limit.

The corner mark stays 34 px from the top and 52 px from the right in landscape,
38 px and 44 px in portrait. Across all 4,673 frames of its appearance in each
layout, the closest visible header, browser, cartoon or speech bubble was 80 px
away in landscape and 54 px away in portrait. It fades out with Step 8.
The credit window runs from 83.578 s through the dissolve ending at 88.898 s.

Both web films have 5,501 frames at 60 fps. I listened through the final AAC audio.
The two streams are byte-identical and both measure **−14.00 LUFS integrated and
−1.71 dBTP**. The domain is clear above the score, and the music carries the last
eight seconds without another spoken line.

| Web copy | Bytes | SSIM vs master | OCR every 250 ms |
|---|---:|---:|---:|
| 1920 × 1080 | 9,237,156 | 0.991773 | 367 samples, 0 banned hits |
| 1080 × 1350 | 9,197,498 | 0.990362 | 367 samples, 0 banned hits |

The first comparison paired adjacent frames after small rounding errors accumulated
at the master’s segment boundaries. I rejoined the original segments using their
exact frame counts, without re-encoding. FFmpeg’s standard SSIM comparison then
matched the frame-by-frame comparison to six decimal places in both layouts.
The web copies already had exact 60 fps timestamps and stayed unchanged.

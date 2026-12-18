# Version B · tavya.io listening notes

**ElevenLabs eleven-v4 · Chris.** The domain starts at 81.14 s. I hear “TUV-yuh dot
eye-oh” as a single name, with the short vowel in “love” and a quick glide into the
second syllable. The music stays low until the last “work.” The proof grid and end
card have no narration.

## Step 4

Chris reads the full line in a single new take. I heard a clean break after
“seeing” and a little lift on “confirmation emails.” In the mix the click lands on
“seeing,” leaving the email phrase clear. The inbox opens at 31.08 s. The outline
starts to appear at 32.08 s, 120 ms before “receiving,” and holds through “emails.”
At 34.20 s the focus shifts to the card. The final “budget” clears the next cut.

## Domain comparison

The original pronunciation comparison used these four takes. The last one remains in this cut.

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
at 70.82 s. Its final syllables clear the next line about shared memory.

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
and −2.78 dBTP with 4× oversampling. Mean line loudness before mastering was −16.1 LUFS
for the voice and −35.7 LUFS for the folded-down score, a 19.6 dB difference.

| Picture | Start (s) |
|---|---:|
| Laptop | 0.000 |
| Cloud computers | 7.274 |
| Files | 14.537 |
| Vault | 25.163 |
| Relay | 35.552 |
| Agents managing tasks | 42.726 |
| Model quirks | 53.801 |
| Cross-review | 61.768 |
| Triggers | 64.339 |
| Payoff | 79.281 |
| Four proofs | 85.061 |
| End card begins dissolving in | 90.061 |
| End card fully visible | 90.381 |
| End | 93.161 |

## Original delivery checks before the handle update

The master keeps the stereo track lossless in ALAC. The web copies encode it
once to 96 kb/s AAC with 0.13 dB gain. The public credit window runs from
85.061 s through the dissolve ending at 90.381 s. The homepage gives way to
the chapter at 86.728 s and the charts at 88.394 s.

Both web cuts contain 5,590 frames at 60 fps. I listened to the complete decoded
mix and verified that the AAC streams match byte for byte. The new inbox phrase
is clear over the score, with a short pause before “and a card.”

| Web cut | Bytes | SSIM vs. master | Integrated LUFS | True peak (dBTP) | Banned hits / OCR samples |
|---|---:|---:|---:|---:|---:|
| 1920×1080 | 9,247,929 | 0.991810 | −14.00 | −1.73 | 0 / 373 |
| 1080×1350 | 9,225,994 | 0.990416 | −14.00 | −1.73 | 0 / 373 |

OCR sampled both MP4s every 0.25 s. Only the public Pramāṇa credit was
allowed in the grid window. I checked the three tile views at 85.90, 87.56
and 89.23 s and the highlighted confirmation at 32.70 s in both encodes.

## Pramāṇa credit update

The caption was rendered over the previous web cuts to retain the exact screenshots
and transitions. Before compression, every pixel outside the caption rectangle matched
the previous cut. Only the two 250-frame groups containing the grid were re-encoded
in each film. All other decoded frames, including Step 4 and the poster frame, match.
The AAC packets and timestamps are identical to the previous delivery.

| Web cut | Bytes | SSIM over 500 frames vs. lossless caption edit | Full SSIM vs. previous cut | LUFS | dBTP |
|---|---:|---:|---:|---:|---:|
| 1920×1080 | 9,440,260 | 0.998623 | 0.999661 | −14.00 | −1.73 |
| 1080×1350 | 9,426,096 | 0.996870 | 0.999458 | −14.00 | −1.73 |

The quarter-second OCR sweep found zero banned hits in 373 frames per cut.
The full handle matched the credit rule only during the grid. The standalone
name still failed the privacy check, as did the handle outside that window.

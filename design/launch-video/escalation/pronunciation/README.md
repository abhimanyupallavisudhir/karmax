# "tavya" = तव्य (/tʌvjə/, TUV-yuh): the TTS shoot-out (2026-12-12)

`tavya-pronunciation-compare.mp3` (2:20): each candidate saying the film's payoff, *"Congratulations — you just
built tavya, the best agent workspace for all your work."*, after a spoken label (1–11, in the order below).

**Chosen: Microsoft MAI-Voice-2.1, `en-IN-Dhruv`, given the Devanagari `तव्य`** (take 5). It's an Indian-English
voice made for English, and it reads तव्य the way Hindi does: a short /ʌ/, then /vj/, with a dental t̪, which an
English-trained recogniser sometimes writes as /ð/. It said /tʌvjə/ in 3 takes out of 3, and again in the final mix.

## How they were judged

- **The name:** `../ipa.py` runs a phoneme recogniser (`facebook/wav2vec2-lv-60-espeak-cv-ft`, IPA output) over the
  whole take. The column below is the name as it hears it. Whisper can't tell these apart ("Tavia" for all of them).
  A final /ɚ/ is that English-trained model's habit for a final schwa.
- **The English:** a 47-word passage from the film (the five products, ".env", the Reddit joke). For each voice:
  Whisper's word error rate against the script, the pace, and the pitch range (p5–p95, in semitones) as a measure
  of liveliness.

| # | Model · voice | Input | The name, as heard (IPA) | Verdict |
|---|---|---|---|---|
| 1 | ElevenLabs v4 · chris | "Tuhhv yuh" | tʌvjə | Right vowels, but an American aspirated t. The cut on master. |
| 2 | ElevenLabs v4 · chris | तव्य | tʌvjɐ, then dʌviə | Unreliable: the second take lost the /j/. |
| 3 | ElevenLabs multilingual v2 · chris | तव्य | tævjə | ✗ "TAV-yuh", as in "tab". |
| 4 | MAI-Voice-2.1 · en-IN-Dhruv | "tavya" | tɑːvjɚ | ✗ "TAHV-yuh". |
| **5** | **MAI-Voice-2.1 · en-IN-Dhruv** | **तव्य** | **ðʌvjɚ (t̪), tʌvjɚ, tʌvjɚ** | **✓ Chosen.** |
| 6 | MAI-Voice-2.1 · en-IN-Priya | तव्य | tʌvɚ | ✗ No /j/. |
| 7 | MAI-Voice-2.1 · hi-IN-Arjun | तव्य | tʌvjɚ, tʌvə, tʌvɐ | ✗ Drops the /j/ in 2 of 3. |
| 8 | MAI-Voice-2.1 · hi-IN-Dhruv | तव्य | tʌvjɚ, tʌvjᵻ | ✓ name, but a flat read (see below). |
| 9 | Speechify Simba 3.5 · ankit (arun the same) | "tavya" | tɑːvjɐ | ✗ "TAH-vya". |
| 10 | AssemblyAI TTS 1.1 · aai-shubham | "tavya" | tɑːbjəl | ✗ |
| 11 | Deepgram Flux · flux-deepak-en | "tavya" | ɑːvjɐ | ✗ |

| English passage | Pace | Word errors | Pitch range |
|---|---|---|---|
| ElevenLabs v4 · chris | 149 wpm | 6% | 14.2 st |
| **MAI en-IN-Dhruv** | **138 wpm** | **8%** | **11.7 st** |
| MAI en-IN-Priya | 133 wpm | 4% | 11.4 st |
| MAI hi-IN-Arjun | 112 wpm | 4% | 14.3 st |
| MAI hi-IN-Dhruv | 127 wpm | 12% | 7.5 st |

Dhruv's word errors are Whisper writing his "Claude" (/klɔːd/) as "cloud" and his ".env" as "dot envy". The film
spells it "dot E N V" for him, which Whisper then hears as ".env". The other errors are proper nouns (Codex, Devin)
that Whisper also gets wrong from chris. Style instructions ("brisk, punchy…") made MAI flatter (8.6 st) and
less clear (15% errors), so the takes have none. Arjun was the liveliest, but slow (112 wpm would make the film
about 1:45) and he drops the /j/. Hindi-Dhruv says the name right but reads monotone.

## What couldn't be tested, and why

- **Sarvam Bulbul (v2/v3):** its sign-up (`indus.sarvam.ai`, reached from `dashboard.sarvam.ai`) answers a cloud
  computer with a Cloudflare 403, and the owner's browsing relay was offline. The API needs a key
  (`invalid_api_key_error` without one), and the docs give free credits to "verified" users only. Per the brief,
  we didn't block on it.
- **Gemini 3.8 Flash TTS and Kokoro Hindi (fal):** fal answered "User is locked. Reason: Exhausted balance". Through
  OpenRouter, Gemini returns only WAV/PCM, and `generate` asks for MP3 ("response_format mp3 is not supported").

Cost of the shoot-out and the film's 25 takes: under $0.30 of OpenRouter credit.

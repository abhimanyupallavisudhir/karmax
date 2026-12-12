# Launch film — the narrated escalation cut (December 2026, 1:29, dark; landscape and portrait)

`../ESCALATION-BRIEF.md`'s film: "Congratulations, you just built tavya". It starts from the simplest
premise (give an AI a computer and a browser) and climbs eight steps, each one a wall that existing
tools stop at, until the only thing left to say is the name. The voice tells the story and times the
picture. Each step also has a short headline, so the film works muted (the landing autoplays it
muted). Look and parts are the workspace cut's (`../workspace`: dark stage, Inter, headlines whose
words arrive one by one with a gold phrase, a browser window with a camera); console screens come
from the same clone. 60 fps, 1920×1080 and 1080×1350.

| Step | Narration (times in `narration.json`) | On screen |
| --- | --- | --- |
| 1 | "Give an AI a computer and a browser… babysitting Claude Code all day." | Cartoon: a tired developer holding a laptop lid open; he nods off and jerks awake. "Give an AI *a computer.*" → "Don't *babysit it* all day." |
| 2 | "…cloud computers, in parallel — like Claude Code on the web, Codex, Devin, Cursor, or Paperclip." | Five cloud computers are up as the step lands; each logo lights just before its name. |
| 3 | "…stop at code. You've got .env secrets, huge datasets, papers… like Google Drive…" | Files: the .env's secrets in place, the versioned data mounts, then the Drive's photos and the agent that sorted them. |
| 4 | "…logins, and money… a vault agents use without seeing, their own inbox, and a card…" | The vault's Blind use / Agent sees columns; "Use flights/united without seeing it?" → Allow for this task; the mailbox and the card within budget. |
| 5 | "…half the internet blocks cloud servers… a residential relay…" | A 403 for datacenter IPs; on "build", the desktop app's **Route agents' browsing through this computer**, switched on at "residential"; on "routing", Profile → My computer online; from "own", the page opens ("You're in") and holds. |
| 6 | "…stuck creating and reviewing tasks… Wait — agents can do that too…" | tavya's own task list; `message_agent`, the follow-up that waits on another task, "Approved by the Authorizer". |
| 7 | "Every model has quirks. Some are a little too eager to please… and some are a bit… well, Reddit." | Cartoons in the same room: Gemini ("Absolutely! Brilliant point!!") and Claude ("Well, actually…"), each sheepish in the beat after; then the model picker and the cross-model review. |
| 8 | "…trigger tasks from dependencies, schedules, or webhooks… a shared wiki, built-in… media… your human teammates." | Automations (after a task, a nightly schedule, webhooks), each ringed as it is named; the wiki (~1.8 s, from the line's start to "image"); generate's gallery; People & authorization, the stamp "AGPL-3.0 · Open source · Self-host or cloud". |
| 9 | "Congratulations." (then 2.8 s of score) | Built with tavya, credited on screen only: tavya itself (by Abhimanyu & tavya's own agents), **Pramāṇa — by my X.com mutual Niṣāda** (indike.org/pramana; ~1.8 s, the others ~1.05 s), Research paper (so-arena) (by Abhimanyu · experiments, figures & LaTeX), Drive & Photos (personal albums sorted by an agent). |
| — | "You just built tavya — the best agent workspace for all your work." | The mark and wordmark land on the name; "The *best* agent workspace for all your work.", tavya.io, "Open source · Free $5 trial". |

## Make it

```bash
# Once: the clone's inputs and the clone (as the workspace cut; needs KARMAX_TOKEN)
./inputs.sh && bash ../workspace/build.sh
(cd ../../.. && python3 design/launch-video/workspace/shipped.py origin/master)
bash capture.sh /tmp/demo/ws-assets                    # every console screen (~8 min); args 2/3 re-shoot some
PAPER=/tmp/demo/src/so-arena.pdf bash ../workspace/extras.sh /tmp/demo/ws-assets
./make.sh out.mp4 --workers 6                          # landscape (~45 min on 8 CPU); --stills 6,30 for frames
./make.sh portrait.mp4 --portrait --workers 6          # portrait (1080×1350)
VKBPS=720 ../workspace/web.sh out.mp4 ../../../web/media/tavya-launch                 # the landing's encode + poster
VKBPS=720 ../workspace/web.sh portrait.mp4 ../../../web/media/tavya-launch-portrait
../workspace/contact.sh out.mp4 sheet.png 2.5          # a frame every 2.5 s
../workspace/ocr-sweep.py out.mp4 0.25 4 --render out.render.json   # nothing banned on screen; the Pramāṇa credit only on its slide
```

`make.sh` runs `prep.sh` (narration, cartoon frames, logos), `render.cjs` (frames; it also writes the
cuts, the sound cues, the swells and the OCR allow-window), `mix.py` (the sound) and muxes the result.
It also writes `out.audio.json`: loudness, true peak, how far the score sits under the voice, and the beats.

## The voice

`narration.py` assembles `voice/L01–L21.mp3`, one take per sentence, all made with `generate`:
`elevenlabs/eleven-v4`, voice `chris`. Chris won an A/B test against `brian` (who read ".env" as
"dotty envy") and `daniel` (slower). Google's Gemini 3.8 Flash TTS was the planned backup, but it can't
be used through `generate`: the tool asks for MP3, and that provider only returns WAV/PCM. Each take
is trimmed to its speech and sped up 1.15× with rubberband (pitch and formants kept; the last two
lines stay at their own pace, so "Tuhhv yuh" stays crisp). The takes are then laid end to end with
designed gaps: 0.20 s within a step, 0.26 s between steps, 0.35 s and 0.45 s around the jokes, and
2.8 s after "Congratulations." for the proofs; 2.2 s of end card after the last word. Whisper times every
word, and the timeline cuts on those words.

- **"tavya" = TUV-yuh.** Spelled "Tuvya", "Tuv-yuh", "Tuhvya" or "Tuvvya", Eleven v4 says /tuːv/
  ("TOOV"), and v4 ignores SSML phoneme tags. "Tuhhv yuh" gives /tʌvjə/ in three takes out of three.
  This was checked with a phoneme recogniser (`facebook/wav2vec2-lv-60-espeak-cv-ft`, IPA output), on
  the take and again in the final mix. Whisper alone can't hear the difference ("Tuvia" either way).
- **Length.** The brief's script is 248 words, about 93 s of speech at its own 155–165 wpm, so its
  70–82 s target can't be met without cutting beats. Four lines were tightened (the vault, the agents,
  "check each other's work", the wiki line). With the tempo and the pauses, the film runs 1:29
  (89.2 s): 78.8 s of it is speech, so ~1:22–1:25 would need cutting lines or a faster read.

## The cartoons

`cartoons/*.jpg` are Google Nano Banana 3 stills on a near-black stage: the developer first, then
Gemini and Claude made with the developer's picture as the style reference (same room, desk,
laptop, mug and light). `cartoons/*.mp4` are Veo 3.1 Fast animations of them (image to video,
6 s, no sound). Every clip was checked frame by frame:
- the developer: clean throughout (he nods off, jerks awake, droops again);
- Gemini: clean except a red-mouthed frame around 3.0 s, so the film plays only 0.25–1.75 s (eager,
  back and forth) and 3.25 s on (sheepish);
- Claude: the first try smeared a hand, and so did the second (first and last frames given, the last
  `cartoons/claude-sheepish.jpg`) around 1.0 s. The film plays only 0–0.75 s (the smug glasses-push,
  back and forth) and 3.2 s on (sheepish).
The speech bubbles are the stage's own text, never drawn by the image model; Claude's sits left of his
head, clear of the ⇧ # ✱ his clip draws on his right, and goes as he turns sheepish. Each cartoon is
masked by an oval that reaches nothing at every edge of its box (`closest-side`), so the cartoon's
own dark melts into the stage with no seam.

Steps dissolve into each other (0.22 s: the next fades in over the last, which fades out under it),
so the stage is never empty between them.

`generate` saves a video only if the tool's response is under 2 MiB, and a 1080p clip is larger. So
the clips were collected from the gateway (`GET /api/organizations/<org>/generations/<job>/content`).

## Staged, and why

The workspace cut's staging applies to its screens (model-name pins, the curated picker, the
Authorizer's decision record, durations; `../workspace/README.md`). Added here:
- **The relay switch** belongs to the desktop app's shell (`desktop/src/plugins/relay.cjs`), which a
  browser doesn't have. `capture-extra.cjs` stands in for the shell with a bridge of the same shape
  as `desktop/src/preload.cjs`. Turning the switch on starts a real `tavya relay` against the clone,
  so Profile → Personal → My computer shows what the server really sees.
- **The 403 page and its "You're in"** are drawn on the stage: no real site is named as blocking anyone.
- **The automations** are one Task store item (Update dependencies) and three of our own. "Fix
  errors in deployment" is our own because the store's "Fix reported errors" series row would show its
  title template (`Fix: {{summary ?? "an error"}}`) instead of a title.
- **Five cloud computers** are a drawing; the logos are the products' own marks (Claude and Cursor
  from Simple Icons, OpenAI's for Codex, Devin's favicon, Paperclip's GitHub mark), named
  as the narration names them.

## Privacy

What must never be shown is listed in the private wiki page `ops/launch-video`, and `ocr-sweep.py`
checks for all of it (plus the owner's surname). The one exception is the owner's on-screen credit
on the Pramāṇa slide. `render.cjs` records that slide's time window, and `--render` allows that
credit there and nowhere else. The AGPL stamp names no repository URL, because the URL carries the
owner's surname.

## Web encodes and checks (final, 2026-12-11)

`../workspace/web.sh` with `PRESET=veryslow X264=aq-mode=3 VKBPS=695` (two-pass, AAC 96k, +faststart):

| Cut | File | Size | SSIM vs master |
|---|---|---|---|
| Landscape 1920×1080, 60 fps, 1:29 | `web/media/tavya-launch.mp4` | 9.11 MB | 0.9922 |
| Portrait 1080×1350, 60 fps, 1:29 | `web/media/tavya-launch-portrait.mp4` | 9.09 MB | 0.9909 |

The stage has no film grain: at a 9.5 MB cap, a 5% grain cost about 0.005 SSIM and didn't survive the
web encode anyway. Sound: −14.0 LUFS integrated, −1.05 dBTP, with the score 21.3 dB under the voice
while it speaks (`out.audio.json`).

OCR sweep (every 0.25 s, both cuts, 0 hits):

    python3 ../workspace/ocr-sweep.py web/media/tavya-launch.mp4 0.25 4 --render out/landscape.render.json
    python3 ../workspace/ocr-sweep.py web/media/tavya-launch-portrait.mp4 0.25 4 --render out/portrait.render.json

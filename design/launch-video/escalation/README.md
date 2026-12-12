# Launch film — the narrated escalation cut (December 2026, 1:26, dark; landscape and portrait)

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
| 3 | "…stop at code. You've got dot-env secrets, huge datasets and databases, and videos… like Google Drive…" | Each ringed as it is said: the .env's secrets in place; thesis's versioned `data/` (the run logs and `questions.jsonl`, then `runs.sqlite`); a video in the Drive; then the Drive's photos and the agent that sorted them. |
| 4 | "…logins, and money… a password vault agents use without seeing, their own inbox, and a card…" | The vault's Blind use / Agent sees columns; "Use flights/united without seeing it?" → Allow for this task; the mailbox and the card within budget. |
| 5 | "…half the internet blocks cloud servers… a residential relay…" | A 403 for datacenter IPs; on "build", the desktop app's **Route agents' browsing through this computer**, switched on at "residential"; on "routing", Profile → My computer online; from "own", the page opens ("You're in") and holds. |
| 6 | "…stuck creating and reviewing tasks… Wait — agents can do that too…" | tavya's own task list; `message_agent`, the follow-up that waits on another task, "Approved by the Authorizer". |
| 7 | "Every model has quirks. Some are a little too eager to please… and some are a bit… well, Reddit." | Cartoons in the same room: Gemini ("Absolutely! Brilliant point!!") and Claude ("Well, actually…"), each sheepish in the beat after; then the model picker and the cross-model review. |
| 8 | "…trigger tasks from dependencies, schedules, or webhooks… a shared wiki for agent memory, built-in image, video, and voice generation… your human teammates." | Automations (after a task, a nightly schedule, webhooks), each ringed as it is named; the wiki ("A wiki for *agent memory.*", from the line's start to "image"); generate's gallery ("Image, video, voice: *built in.*"); People & authorization, the stamp "AGPL-3.0 · Open source · Self-host or cloud". |
| 9A | "Congratulations — you just built tavya, the best agent workspace for all your work." (one breath) | The mark lands on "Congratulations", the wordmark on "tavya", "The *best* agent workspace for all your work." on "the best…". |
| 9B | — (voiceless, 5.0 s; the score swells) | **Built with tavya**, a 62 px (portrait 76 px) display headline over a 2×2 grid, all four at once, credited on screen only: tavya itself (by Abhimanyu: its shipped task list), **Pramāṇa (by my X.com mutual Niṣāda · indike.org/pramana)**, This video (scripted, voiced & rendered by tavya agents: this film's own task, its Review player open on Step 1), Drive & Photos (personal albums sorted by an agent: a Drive photo, with the agent's "Sorted your 35 photos into 6 albums" inset). |
| 9C | — (2.9 s; the score resolves) | The end card again, now with the gold **tavya.io** pill and "Open source · Free $5 trial". The poster (`POSTER`, 1 s before the end, before its fade). |

## Make it

```bash
# Once: the clone's inputs and the clone (as the workspace cut; needs KARMAX_TOKEN)
./inputs.sh && bash ../workspace/build.sh
(cd ../../.. && python3 design/launch-video/workspace/shipped.py origin/master)
bash capture.sh /tmp/demo/ws-assets                    # every console screen (~9 min); args 2/3 re-shoot some
                                                       # (capture-extra.cjs also makes this film's own task: film-review, film-player)
PAPER=/tmp/demo/src/so-arena.pdf bash ../workspace/extras.sh /tmp/demo/ws-assets
./make.sh out.mp4 --workers 7                          # landscape (~20 min on 8 CPU); --stills 6,30 for frames
./make.sh portrait.mp4 --portrait --workers 7          # portrait (1080×1350)
PRESET=veryslow X264=aq-mode=3 VKBPS=760 RENDER=out.render.json ../workspace/web.sh out.mp4 ../../../web/media/tavya-launch   # the landing's encode + poster (POSTER)
PRESET=veryslow X264=aq-mode=3 VKBPS=760 RENDER=portrait.render.json ../workspace/web.sh portrait.mp4 ../../../web/media/tavya-launch-portrait
../workspace/contact.sh out.mp4 sheet.png 2.5          # a frame every 2.5 s
../workspace/ocr-sweep.py out.mp4 0.25 4 --render out.render.json   # nothing banned on screen; the Pramāṇa credit only on the grid
python3 ipa.py /tmp/demo/ws-assets/esc/narration.wav --at 74.6 75.9 # how the mix says "tavya" (IPA)
```

`make.sh` runs `prep.sh` (narration, cartoon frames, logos), `render.cjs` (frames; it also writes the
cuts, the sound cues, the swells and the OCR allow-window), `mix.py` (the sound) and muxes the result.
It also writes `out.audio.json`: loudness, true peak, how far the score sits under the voice, and the beats.

## The voice

`narration.py` assembles `voice/L01–L20.mp3`, one take per sentence, all made with `generate`:
`microsoft/mai-voice-2.1`, voice `en-IN-Dhruv`, an Indian-English narrator. It was picked in a shoot-out of
eleven Indian-aware voices (`pronunciation/`, with the comparison clip and every reading in IPA); the cut
before this one was ElevenLabs v4 `chris`. Each take is trimmed to its speech and sped up 1.12× with
rubberband (pitch and formants kept). The payoff stays at its own pace, and its comma after
"Congratulations" is held to 0.2 s, so it's one breath. The takes are then laid end to end with designed
gaps: 0.20 s within a step, 0.26 s between steps, 0.35 s and 0.45 s around the jokes, 0.5 s before the
payoff. Whisper times every word, and the timeline cuts on those words. The ending is the timeline's:
0.4 s on the payoff card after its last word, 5.0 s of the voiceless grid, 2.9 s of end card.

- **"tavya" = तव्य, TUV-yuh.** The take is given the Devanagari `तव्य`. Given the Latin "tavya", the same
  voice says /tɑːvjə/ ("TAH-vya"). This was checked with a phoneme recogniser
  (`facebook/wav2vec2-lv-60-espeak-cv-ft`, IPA output; `ipa.py`), on the take and again in the final mix
  (/…bɪlt tʌvjɚ ðə bɛst…/). Whisper alone can't hear the difference ("Tavya" either way).
- **The rest of the script, for this voice:** ".env" is written "dot E N V" (otherwise "dot envy"). L15 ends
  on a full stop, because "please…" made it add a "dot". Whisper writes his "Reddit" as "read it", but the
  phoneme recogniser hears /ɹɛdɪt/. His "Claude" is /klɔːd/, the usual Indian-English reading.
- **Length.** 77.7 s of narration (241 words, about 157 wpm after the tempo) and 8.3 s of voiceless ending:
  1:26 (86.0 s).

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
- **This video's task** (`capture-extra.cjs`, `filmTask`) is the clone's mock agent acting out this
  film's real pipeline (the takes, the cartoons, the render, the sweep), with "Worked 2 h 40 min".
  Its Review holds the landing's current film, the one this cut replaces, and the player is paused on
  its Step 1. The clone's tavya project runs that task on a local copy of its repository, because
  worktree worlds can't take a tavya-hosted URL.
- **Five cloud computers** are a drawing; the logos are the products' own marks (Claude and Cursor
  from Simple Icons, OpenAI's for Codex, Devin's favicon, Paperclip's GitHub mark), named
  as the narration names them.

## Privacy

What must never be shown is listed in the private wiki page `ops/launch-video`, and `ocr-sweep.py`
checks for all of it (plus the owner's surname). The one exception is the owner's on-screen credit
on the grid's Pramāṇa card. `render.cjs` records the grid's time window (its first frame to the end of
its dissolve into the end card), and `--render` allows that credit there and nowhere else. The AGPL stamp names no repository URL, because the URL carries the
owner's surname.

## Web encodes and checks (final, 2026-12-12)

`../workspace/web.sh` with `PRESET=veryslow X264=aq-mode=3 VKBPS=760 RENDER=…render.json` (two-pass, AAC 96k,
+faststart; the poster is the render's `POSTER`, the final end card):

| Cut | File | Size | SSIM vs master |
|---|---|---|---|
| Landscape 1920×1080, 60 fps, 1:26 | `web/media/tavya-launch.mp4` | 9.47 MB | 0.9919 |
| Portrait 1080×1350, 60 fps, 1:26 | `web/media/tavya-launch-portrait.mp4` | 9.46 MB | 0.9902 |

Sound: −14.0 LUFS integrated, −1.2 dBTP, the score 21.4 dB under the voice while it speaks; details and the
IPA of "tavya" in the mix are in `audio-report.md`. OCR sweep (every 0.25 s, both cuts): 0 hits, the Pramāṇa
credit only inside the grid's window.

    python3 ../workspace/ocr-sweep.py web/media/tavya-launch.mp4 0.25 4 --render out/landscape.render.json
    python3 ../workspace/ocr-sweep.py web/media/tavya-launch-portrait.mp4 0.25 4 --render out/portrait.render.json

`logos/paperclip.png` is force-added (the repository ignores `design/**/*.png`; the cut before this one
had lost it, which left the Paperclip tile blank).

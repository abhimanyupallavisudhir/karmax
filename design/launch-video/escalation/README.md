# Launch film — the narrated escalation cut (Version B, December 2026, 1:33, dark; landscape and portrait)

`../ESCALATION-BRIEF.md`'s film: "Congratulations, you just built tavya.io". It starts from the simplest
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
| 3 | "…stop at code. You've got .env secrets, huge datasets and databases, and videos… like Google Drive…" | Files: the .env's secrets in place, the versioned data mounts, then the Drive's photos and the agent that sorted them. |
| 4 | "…logins, and money… a password vault agents use without seeing, their own inbox for receiving confirmation emails, and a card…" | The vault's Blind use / Agent sees columns; "Use flights/united without seeing it?" → Allow for this task; the check_agent_mail result highlighted on “receiving confirmation emails,” then the booking within budget. |
| 5 | "…half the internet blocks cloud servers… a residential relay…" | A 403 for datacenter IPs; on "build", the desktop app's **Route agents' browsing through this computer**, switched on at "residential"; on "routing", Profile → My computer online; from "own", the page opens ("You're in") and holds. |
| 6 | "…stuck creating and reviewing tasks… Wait — agents can do that too…" | tavya's own task list; `message_agent`, the follow-up that waits on another task, "Approved by the Authorizer". |
| 7 | "Every model has quirks. Some are a little too eager to please… and some are a bit… well, Reddit." | Cartoons in the same room: Gemini ("Absolutely! Brilliant point!!") and Claude ("Well, actually…"), each sheepish in the beat after; then the model picker and the cross-model review. |
| 8 | "…trigger tasks from dependencies, schedules, or webhooks… and your project runs autonomously. Add a shared wiki for agent memory, built-in… media… your human teammates." | Automations (after a task, a nightly schedule, webhooks), each ringed as it is named; the wiki (~2.4 s, from the line's start to "image"); generate's gallery; People & authorization, the stamp "AGPL-3.0 · Open source · Self-host or cloud". |
| 9A | "Congratulations — you just built tavya.io, the best agent workspace for all your work." | The mark and tagline, with a gold italic accent on "best". |
| 9B | Music alone | All four proofs together for five seconds, then a 320 ms dissolve. The player is a staged Review strip around an actual frame of this render (5 s, prepared by prep.sh). |
| 9C | Music alone | The same lockup with a single gold “Open source · Free $5 trial” pill, fully visible for 2.78 s. |

The corner mark stays fixed across Steps 1–8 and fades as the centered wordmark appears.
It stays off on the proof grid, which has its own gold domain headline.

## Make it

```bash
# Once: the clone's inputs and the clone (as the workspace cut; needs KARMAX_TOKEN)
./inputs.sh && bash ../workspace/build.sh
(cd ../../.. && python3 design/launch-video/workspace/shipped.py origin/master)
bash capture.sh /tmp/demo/ws-assets                    # every console screen (~8 min); args 2/3 re-shoot some
node pramana.cjs /tmp/demo/ws-assets                  # public homepage, chapter 1.1 and Lab
./make.sh out.mp4 --workers 6                          # landscape (~45 min on 8 CPU); --stills 6,30 for frames
./make.sh portrait.mp4 --portrait --workers 6          # portrait (1080×1350)
GAIN_DB=0.13 VKBPS=670 X264=aq-mode=3 bash ../workspace/web.sh out.mp4 ../../../web/media/tavya-launch                 # the landing's encode + poster
GAIN_DB=0.13 VKBPS=670 X264=aq-mode=3 bash ../workspace/web.sh portrait.mp4 ../../../web/media/tavya-launch-portrait
../workspace/contact.sh out.mp4 sheet.png 2.5          # a frame every 2.5 s
../workspace/ocr-sweep.py out.mp4 0.25 4 --render out.render.json   # nothing banned on screen; the Pramāṇa credit only on its slide
```

`make.sh` runs `prep.sh` (narration, cartoon frames, logos), `render.cjs` (frames; it also writes the
cuts, the sound cues, the swells and the OCR allow-window), `mix.py` (the sound) and muxes the result.
The master uses lossless ALAC to avoid encoding the voice twice before web delivery.
It also writes `out.audio.json`: loudness, true peak, how far the score sits under the voice, and the beats.

### Pramāṇa tile

The [homepage](https://indike.org/pramana/), [Arthaśāstra 1.1](https://indike.org/pramana/in.niti.artha.kautilya.1.1)
and [Lab](https://indike.org/pramana/lab) each get a third of the five-second grid.
The chapter shows transliterated Sanskrit and its date. For Lab, the capture script
groups the default word and text counts by century from 2000 BCE to 1000 CE.
It compacts the controls and hides unused options so both live charts and their axes
fit. The grid and credit stay in place during the 160 ms dissolves.

## The voice and score

Twenty ElevenLabs v4 Chris takes. See [audio-report.md](audio-report.md) for the auditions,
reference listening and delivery checks. L20 uses “तव्य, dot eye oh” in synthesis and “tavya.io”
in the transcript. Three rests are shortened in narration.py before assembly. Keep
the take and edit points together. The other lines run at 1.16× with pitch and formants
preserved. Whisper small.en times the cuts, including the 'scene' homophone for 'seeing'.
The score puts 176 beats before the final card. Its plucks and drums share a clock, with
a second plucked line answering the voice over the gallery.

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
checks for all of it (plus the owner's surname). The one exception is the Pramāṇa attribution, including the
full handle `@real_mahalingam` beside the [Twitter bird](https://github.com/simple-icons/simple-icons/blob/9.21.0/icons/twitter.svg).
`render.cjs` records that slide's time window, and `--render` allows that
credit there and nowhere else. The AGPL stamp names no repository URL, because the URL carries the
owner's surname.

## Verification

Compare the web copies with the renders using FFmpeg's ssim filter. Run the sweep on
each web copy with its own render JSON. The private wiki checkout is required.

To recheck the shipped films from this directory without rendering again, use the
saved gallery window. For new edits use each new render JSON instead.

```bash
for film in ../../../web/media/tavya-launch{,-portrait}.mp4; do
  python3 ../workspace/ocr-sweep.py "$film" 0.25 6 --render gallery-window.json || exit 1
done
```

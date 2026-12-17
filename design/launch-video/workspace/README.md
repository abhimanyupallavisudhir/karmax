# Launch film — workspace cut (December 2026, 1:04, dark; landscape and portrait)

The competitor-first film `BRIEF.md` (one folder up) asks for: it assumes cloud agent
workspaces are the norm, names the wall they hit, shows the five things only tavya combines,
then what has been built with tavya. Same look as the final cut (`../final`: dark stage, Inter,
headlines whose words arrive one by one with a gold phrase, a browser window with a camera)
and its score (`../first-cut/music.py`, timed to these cuts). 60 fps, 1920×1080 and 1080×1350.

| # | Time | Scene | On screen |
| --- | --- | --- | --- |
| 0 | 0:00–0:04.6 | Hook | "Cloud agents write code, open PRs, run on schedules." → "Until the work *leaves Git.*", four walls land: One vendor's models · No .env, no data · No logins, no card · Only you |
| 1 | 0:04.6–0:11.6 | Only on tavya 1/5: "Any model. *They check each other.*" | the model picker (Claude Opus 5.5, Codex GPT-6.2-Sol, OpenCode Gemini 4 Neon / DeepSeek V4.1 / Kimi K2.5), then a task where Codex builds rate limiting and Claude reviews it, sends it back over a spoofable header, and confirms the fix |
| 2 | 0:11.6–0:18.6 | 2/5: "Real logins. A card. *Its own inbox.*" | the vault's Blind use / Agent sees columns; "Use "flights/united" without seeing it?" → Allow for this task; booked on the card within budget, browsing through your own connection, the confirmation in the task's own mailbox |
| 3 | 0:18.6–0:25.6 | 3/5: "Not just Git. *All your files.*" | a project's Files (a repository with two versioned data mounts), its .env's secrets in place, then a task's Review gallery of what `generate` made (cover, narration, clip) |
| 4 | 0:25.6–0:32.6 | 4/5: "Agents that *run the company.*" | an agent finds the task that built the limiter and asks its agent (`message_agent`), creates a follow-up that starts after it, a request "Approved by the Authorizer", the project wiki |
| 5 | 0:32.6–0:39.2 | 5/5: "Your team. Your cloud. *Open source.*" | People & authorization (members, invitations, a team), Connect a computer (E2B, Daytona, Fly.io, Hetzner, AWS, Google Cloud, Agent37), AGPL-3.0 |
| 6 | 0:39.2–0:44.2 | Built with *tavya.* — "This entire platform" | tavya's own task list (production titles), the desktop app |
| 7 | 0:44.2–0:49.0 | — Pramāṇa | indike.org/pramana: home and timeline (the public site only) |
| 8 | 0:49.0–0:53.8 | — Research | the so-arena paper: title page (author line left blank) and three pages of figures |
| 9 | 0:53.8–0:58.8 | — Drive and Photos | a photo in the Drive project's Files, an agent that sorted the albums |
| 10 | 0:58.8–1:04.4 | Close | mark, "The *best* agent workspace for all your work.", tavya.io, "Open source · Free $5 trial" |

## Make it

```bash
# Inputs in /tmp/demo (once): the paper, the photos, production's task lists.
curl -H "Authorization: Bearer $KARMAX_TOKEN" -o /tmp/demo/src/so-arena.pdf \
  "$KARMAX_GATEWAY_URL/api/projects/<thesis>/files/raw?path=so-arena/docs/paper/main.pdf"
python3 ../fetch.py   # or just its photos part: /tmp/demo/photos-original + photo-albums.json
python3 fetch.py      # tavya's and thesis's task lists, private ones dropped (needs KARMAX_TOKEN)
bash build.sh                             # the clone → /tmp/demo/pristine.tgz (~5 min)
python3 shipped.py                        # from karmax: which tasks reached master (Built with tavya lists only these)
bash capture.sh /tmp/demo/ws-assets       # every console screen (~6 min); 'regex' re-shoots some
PAPER=/tmp/demo/src/so-arena.pdf ./extras.sh /tmp/demo/ws-assets   # paper pages, Pramāṇa, desktop app
./make.sh out.mp4 --workers 6                       # landscape; --stills 6,30 for single frames
./make.sh portrait.mp4 --portrait --workers 6       # portrait (1080×1350)
./web.sh out.mp4 ../../../web/media/tavya-launch                    # the landing's encode and poster
./web.sh portrait.mp4 ../../../web/media/tavya-launch-portrait
./contact.sh out.mp4 sheet.png                      # a frame every 3 s, to check every scene
./ocr-sweep.py out.mp4 0.25                         # no banned words on screen (tesseract), every 0.25 s
```

## How the console screens are made

`build.sh` makes a scratch tavya (`KARMAX_AGENT_PROVIDER=mock`, an emptied environment, dummy
keys): the owner (first name only), six projects, production's task lists for tavya and
thesis (`fetch.py`, filtered through the private wiki's list, `../private.py`), repositories
tavya hosts (the Files tab reads them; one commit of each tree), versioned data and a `.env`
pushed by the real CLI, the scrubbed project wiki, a test card and dummy vault logins.
`capture.cjs` then runs the film's tasks through the real product, with the mock agent acting
out `script.py`: the Reviewer really sends the rate limiter back and confirms the fix, the
vault approval really resumes the flight, the follow-up task really waits on its dependency.
Each screen is a 2× still at 1440×900, with the boxes the camera and overlays aim at in
`shots.json`.

Staged, and why:
- **Model names on messages.** The conversation labels speakers by role (Agent, Reviewer); the
  film pins "Codex · GPT-6.2-Sol" and "Claude · Opus 5.5" beside them, the models picked for
  the task. Every agent in a take is the mock.
- **The model picker** is curated to five rows (the full list scrolls), and OpenCode's
  OpenRouter models are added to its catalogue as a person with an OpenRouter key sees them.
- **The Authorizer's decision** is a request record served to the console (the shape
  `src/platform/avatar-decisions.ts` gives it), not a decide task that ran.
- **Durations** ("Worked 6 min") replace the mock's seconds.
- **The generated media** are real (`assets/`: the cover by Gemini 3.1 Flash Image and the
  narration by ElevenLabs Flash v2.5, both through `generate`); the clip is ffmpeg of the two,
  because `generate` could not return a video (the tool's response exceeded 2 MiB, three tries).
- Task worlds in the clone are local worktrees, which take a path, not a tavya-hosted URL:
  thesis and acme-app run their tasks on local repositories, and thesis's hosted repository is
  attached again before its Files are shot.

- **What is kept off camera:** a review with no code changes ("No file changes detected"), the owner's
  role selector (the clone's owner is the installation's first user, whose global role is "God"; a
  customer's owner never has it), and in "Built with tavya" every task that did not reach master
  (the clone marks all of them done) or whose title reports a bug, a stall or an incident.

What must never be shown is listed in the private wiki page `ops/launch-video`.

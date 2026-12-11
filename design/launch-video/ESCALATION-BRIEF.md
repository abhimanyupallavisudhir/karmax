# Launch Video Brief — "Congratulations, You Built tavya" (Narrated Escalation Cut)

## 1. Concept & Creative Direction
Build the **dream narrated launch film** for **tavya** (`tavya.io`) in the viral first-principles escalation format (the "Irish round tower" / *"Congratulations, you just invented X"* explainer style):
- Start from the simplest premise anyone understands (even non-programmers) and escalate step by step through every real-world wall until the viewer arrives inevitably at **tavya**.
- **Why this format wins:**
  1. **Accessible to everyone** (no Git/bash jargon prerequisite at the hook) while hitting every hardcore technical differentiator by the end.
  2. **Competitor positioning feels inevitable, not petty:** Claude Projects, Codex, Devin, Cursor, and Paperclip appear naturally at Step 2 as the baseline — then the film keeps escalating 7 more steps past where they stop.
  3. **Voiceover + custom animated cartoons + real tavya UI:** Combines a crisp, deadpan-witty narrated voiceover, cohesive dark-stage animated cartoon vignettes (for the laptop-babysitting hook and the sheepish Gemini / Claude model-quirks gag), and ultra-legible real tavya UI captures + "Built with tavya" proof.
  4. **Works muted AND with sound:** Because the landing page autoplays muted until clicked, every beat MUST carry crisp, concise kinetic headlines/captions synced to the narration so the story lands cleanly on mute and becomes 10× punchier with sound.

## 2. Deliverables & Target Specs
Produce **both** cuts from one unified timeline (`design/launch-video/escalation/`), reusing the proven dark-stage craft and privacy/OCR hygiene of `design/launch-video/workspace/`:
- **Landscape (1920×1080, 60 fps, H.264 + AAC):** `web/media/tavya-launch.mp4` and poster `web/media/tavya-launch-poster.jpg`
- **Portrait (1080×1350, 60 fps, H.264 + AAC):** `web/media/tavya-launch-portrait.mp4` and poster `web/media/tavya-launch-portrait-poster.jpg`
- **Target duration:** **~70–82 seconds** (`1:10`–`1:22`), driven by natural, unhurried narration pacing (~155–165 wpm with crisp 0.3–0.5s beats around jokes and the final punchline).
- **Target web encode weight:** **~7.5–9.5 MB per cut** (x264 two-pass `slower`, 96–128k AAC, SSIM ≥ 0.975 against lossless/master; never bloated 20 MB files, never blurry text).
- Update `LANDING_FILM.length` in `web/app.js`, `src/gateway/public-pages.ts`, `tests/landing-page.test.ts`, and `tests/public-pages.test.ts` to match the final `M:SS` length, and update `design/launch-video/README.md` + wiki `ops/launch-video`.

## 3. Voice Narration & Audio Engineering (CRITICAL)
### Model & Voice Selection
Use `generate(kind: "speech")` on `org_personal` credit. Top December 2026 TTS models available directly via `/api/generation-models?kind=speech`:
1. **Primary choice:** **`elevenlabs/eleven-v4`** (#1–2 on Artificial Analysis Speech Arena, 91.7% pronunciation accuracy, studio-grade natural inflection and timing). Test voices **`chris`**, **`brian`**, and **`daniel`** (or `adam`) — pick whichever delivers the sharpest, warmest, slightly dry/deadpan YouTube-explainer cadence (think *Half as Interesting* / *Kurzgesagt* / *Linear*, NEVER cheesy radio-announcer or overly excited AI hype!).
2. **Backup / A/B check:** **`google/gemini-3.8-flash-tts`** (Design Arena #1; supports natural-language `instructions`, voices `Charon`, `Puck`, `Orus`).

### Pronunciation & Timing Rules
- **"tavya" MUST be pronounced `"TUV-yuh"`** (rhymes with *"love-yuh"*, Sanskrit *-tavya*; NEVER *"TAH-vyah"* or *"TAVE-yuh"*). Pass phonetic spelling `"Tuvya"` (or `"Tuv-yuh"`) in the TTS text while displaying `"tavya"` on screen.
- **Verify pronunciation & clarity programmatically:** Run an ASR transcription check or inspect waveforms/silences on every generated line. Regenerate any line with weird inflection, rushed words, robotic cadence, or mispronounced `"tavya"` / `"Claude"` / `".env"` / `"Authorizer"`.
- **Voice-driven timeline:** Generate the narration beat-by-beat (or full take split cleanly with exact word/beat timestamps via `ffprobe`/energy detection) so **every single visual cut lands on the exact syllable** of the voiceover — zero drift, zero dead air, zero talking over the wrong screen.
- **Mix & music ducking:** Keep a subtle, modern, rhythmic minimal-electronic / percussive explainer bed (refined from `first-cut/music.py` or generated/arranged cleanly) ducked **-18 to -22 dB below speech** during narration, swelling cleanly during the 0.4s comedic pause after *"well, Reddit"* and during the final *"Congratulations… tavya"* reveal. Add subtle, tasteful UI/transition accents (soft click/pop on approvals & relay toggle, muted red buzz on `403`, warm chime on Authorizer approval and final mark). Loudness-normalize the final master to broadcast web standard (~`-14 LUFS`, true peak `≤ -1 dBTP`).

## 4. Narration Script & Exact 9-Beat Storyboard
*(Fine-tune minor phrasing only where needed for spoken rhythm; preserve every beat, joke, and causal step.)*

### Beat 1 — Hook: Babysitting the Laptop (~0:00–0:06)
- **Narration:** *"Give an AI a computer and a browser, and you've got an agent. But you don't want to hold your laptop open babysitting Claude Code all day."*
- **On-screen headline:** `Give an AI a computer.` → `Don't babysit it all day.`
- **Visual:** **Custom animated cartoon vignette #1** on `#0d0c13` dark stage: a tired developer slumped at a desk propping open a glowing laptop with one hand, terminal text (`claude`) scrolling endlessly, warm coffee mug steaming, eyelids drooping. (Animated smoothly for ~3.5–4s via `generate` image-to-video or crisp multi-frame sprite animation — zero creepy AI morphing!)

### Beat 2 — Cloud Baseline (~0:06–0:13)
- **Narration:** *"So you move agents to cloud computers in parallel — like Claude Projects, Codex, Devin, Cursor, or Paperclip."*
- **On-screen headline:** `Run them in the cloud, in parallel.`
- **Visual:** Clean, tasteful dark-stage graphic showing parallel cloud boxes spinning up with crisp, clean vector/SVG logos + labels for **Claude Projects**, **Codex**, **Devin**, **Cursor**, and **Paperclip** — framed cleanly as Step 2 of the ladder (respectful, never snarky).

### Beat 3 — Beyond Code: "Like Google Drive, with agents" (~0:13–0:22)
- **Narration:** *"But most workspaces stop at code. You've got `.env` secrets, huge datasets, papers, and videos. So you make it like Google Drive — except agents run straight on it."*
- **On-screen headline:** `Beyond code.` / `Like Google Drive, except agents run straight on it.`
- **Visual:** Real tavya **Files** screen showing repos, versioned `data` mounts (`datasets`, `docs`, `Photos`), and `.env` secrets written back in place, plus a crisp beat of the Drive/Photos agent sorting photos into albums (reusing clean `workspace/` captures).

### Beat 4 — Real-World Agency: Vault, Mailbox, Card (~0:22–0:32)
- **Narration:** *"But real work needs logins and money. So you add a password vault agents fill blindly without looking, their own inbox to sign up for accounts, and a payment card with a hard budget."*
- **On-screen headline:** `Blind-use vault. Agent inbox. Budgeted card.`
- **Visual:** Real tavya **Vault** (zoom on `Blind use: auto / Agent sees: ask`, plus 1Password/Bitwarden/pass support) → **United flight approval card** (`Use "flights/united" without seeing it?` → click `Allow for this task`) → `fill_credential`, `request_spend`, `fill_payment_card`, `check_agent_mail` (`United Airlines: Your trip confirmation — K7Q2XD`, `$14 under budget`).

### Beat 5 — Residential Relay (~0:32–0:38)
- **Narration:** *"But half the internet blocks cloud servers. So you build a residential relay — routing agents right through your own computer's IP."*
- **On-screen headline:** `Cloud IPs get blocked.` → `Route through your own computer.`
- **Visual:** Brief crisp `403 Access Denied / Datacenter IP blocked` flash → smooth cut to the **real tavya desktop app / Profile → My computer** toggling **"Route agents' browsing through this computer"** ON (green connected badge) → the blocked page loads cleanly! (Capture the real toggle from the desktop app or Profile → Personal → My computer UI — verify exact live label in `web/app.js` / `desktop/`!)

### Beat 6 — Agents Managing Agents + Authorizer (~0:38–0:46)
- **Narration:** *"Great — except now you're stuck creating and reviewing tasks all day. Wait: agents can do that too. So you let them message each other, spawn sub-tasks, review work, and approve requests through an Authorizer."*
- **On-screen headline:** `Agents create, review & approve.`
- **Visual:** Real tavya **`message_agent`** (finding the agent that implemented the limiter and asking it), follow-up task `#3 After 1 task`, and the crisp **`Approved by the Authorizer`** decision card (`cloudflare.com · Allowed for this task` — NO `"No file changes detected."`!).

### Beat 7 — Cross-Model Comedy Beat + Verification (~0:46–0:57)
- **Narration:** *"Of course, every model has quirks. Some are a little too eager to please… [0.35s beat] and some are a bit, well, Reddit. [0.45s beat] So you let different models work together — and check each other's work."*
- **On-screen headline:** `Every model has quirks.` → `Let them check each other.`
- **Visual:**
  1. **Custom animated cartoon #2 (same art style & dark room as Beat 1!):** Cute sheepish cartoon **Gemini** (friendly glowing blue-violet four-pointed star character) grinning overly eagerly with sparkling eyes and double thumbs-up beside a tiny bubble `"Absolutely! Brilliant point!!"`, then glancing sideways looking sheepish.
  2. **Custom animated cartoon #3 (same art style & room!):** Cute sheepish cartoon **Claude** (warm terracotta sunburst character) pushing up tiny round glasses with an earnest *"Well, actually…"* expression beside tiny upvote/markdown icons, then shrinking slightly looking sheepish.
  3. Snap straight into the **real tavya model picker** (empty `harness:model:effort` placeholder above **Claude Opus 5.5, Codex GPT-6.2-Sol, OpenCode Gemini 4 Neon, DeepSeek V4.1, Kimi K2.5**) and the **real cross-model review** where **Codex** writes the rate limiter and **Claude Opus 5.5** catches the spoofable header bug (`Sent back: one edge case` → fixed → `Confirmed`).

### Beat 8 — Autonomous Projects, Wiki, Built-in Media & Teams (~0:57–1:08)
- **Narration:** *"Now trigger tasks from dependencies, schedules, or webhooks — like package updates or breaking news — and your project runs itself. Add a shared wiki for memory, built-in image, video, and voice generation with no extra keys, and invite your human teammates."*
- **On-screen headline:** `Triggers. Shared wiki. Built-in media. Your team.`
- **Visual:** Crisp 4-beat montage (cleanly paced, ~2.5s each):
  1. Event/schedule/dependency automations (`Fix errors in deployment`, `Update dependencies`, `Nightly dream`) + **Project Wiki** tree.
  2. Real **`generate`** Review gallery (generated cover, narration, clip).
  3. **People & authorization** (`Abhimanyu · Owner` — NO `"God"` role! — teammates + `@team:research`) + **Connect a computer** (AWS, GCP, Hetzner, Fly, E2B, Daytona) + `AGPL-3.0`.

### Beat 9 — The Payoff: "Congratulations, you just built tavya" + Built With tavya (~1:08–1:18)
- **Narration:** *"Congratulations. You just built **tavya** — the **best** agent workspace for all your work."*
- **Visual:**
  - On *"Congratulations. You just built…"*: rapid, kinetic 4-card proof flash of **Built with tavya** — show creators properly **on the slides (on-screen text ONLY, NOT spoken in voiceover)**:
    1. **tavya itself** (shipped feature list + desktop app)
    2. **Pramāṇa** (`indike.org/pramana`, public site only) — explicitly credited on-screen as **"by my X.com mutual Niṣāda"** (on the slide, NOT in the voiceover; allowlist this intentional credit in `ocr-sweep.py` while keeping `nisada` filtered from console task lists!)
    3. **Research paper** (`so-arena` paper with figures; author line blanked or first-name only per `ops/launch-video` — no surname)
    4. **Drive & Photos** (clean stock photos + album-sorting agent)
  - Resolving cleanly into the iconic evergreen end card: tavya mark + **`tavya`** + **`The *best* agent workspace for all your work.`** (`best` in gold italic) + gold `tavya.io` pill + `Open source · Free $5 trial`.

## 5. Cartoon / Animation Art Direction (CRITICAL FOR QUALITY)
- **Unified art style across all 3 cartoon vignettes** (Laptop Guy, Sheepish Gemini, Sheepish Claude):
  - Generate with **`google/gemini-nano-banana-3`** (2K, dark `#0d0c13` background or transparent PNG) or **`openai/gpt-image-2.6-sunburst`**.
  - Pass Vignette 1 as `references` (`role: "reference"`) when generating Vignettes 2 & 3 so line weight, shading, color palette (deep charcoal `#0d0c13`, warm gold/amber highlights, soft indigo rim light, expressive flat-editorial cartoon shapes) match **100% seamlessly**!
  - **Animation:** Animate each cartoon vignette smoothly using `generate(kind: "video")` (e.g., `bytedance/seedance-2.5`, `google/veo-3.1-fast`, or `provider: "fal"` `kling/v4/image-to-video` / `bytedance/seedance-2.5/image-to-video`) with `references: [{ path: ..., role: "first_frame" }]` — **ALWAYS visually inspect extracted frames of every generated video clip!** If any AI video clip shows morphing artifacts, mangled hands, or distorted faces, regenerate with a tighter prompt OR animate cleanly from 2–3 consistent key-pose illustrations with crisp CSS/canvas motion (easing, blink, eyebrow shift, speech-bubble pop, terminal scroll) — clean intentional animation ALWAYS beats uncanny AI morphing!

## 6. Hard Privacy, Naming & QA Gates (MANDATORY)
1. **Zero banned strings anywhere in either cut:** Run `ocr-sweep.py` every 0.25 s across BOTH final MP4s checking for: `"No file changes"`, `"Failed"`, `"Cancelled"`, `"Avatār"`, `"Avatar"`, `"God"`, `"My files"`, `"Pallavi"`, `"Sudhir"`, and every regex in private wiki `ops/launch-video`. Must return **0 hits**.
2. **Reuse proven clean sources:**
   - `tavya` shipped list via `shipped.py` (only merged features, no bug/incident/dropped titles).
   - Pramāṇa ONLY from public `https://indike.org/pramana`.
   - `so-arena` paper from `thesis` (`so-arena/docs/paper/main.pdf`) with author line cleanly blanked.
   - Drive & Photos using clean aesthetic stock photos (zero personal photos).
   - Use **"Authorizer"** everywhere (never `"Avatār"`).
3. **Portrait legibility (`1080×1350`):** Every console screen AND every cartoon vignette must be framed natively for 4:5 portrait — ZERO clipped headings (`"eople & authorization"`), ZERO microscopic desktop text!
4. **Tests & Lint:** Run `tests/landing-page.test.ts`, `tests/public-pages.test.ts`, `web/docs.browser.test.cjs`, and `npm run lint` — all must pass.
5. **Required `create_review_info` attachments for `#1337`'s review:**
   - Landscape MP4 (`karmax/web/media/tavya-launch.mp4`)
   - Portrait MP4 (`karmax/web/media/tavya-launch-portrait.mp4`)
   - Both posters (`tavya-launch-poster.jpg`, `tavya-launch-portrait-poster.jpg`)
   - Standalone narration audio (`narration.mp3`) + full mixed audio stats (LUFS, ducking dB, beat timestamps, TTS model & voice used, ASR transcript verifying `"tavya"` = `"TUV-yuh"`)
   - Full keyframe contact sheets for BOTH landscape and portrait (every 2.5 s)
   - Full-resolution close-up stills of ALL 3 cartoon scenes (Laptop Guy, Sheepish Gemini, Sheepish Claude), the Competitor Logos beat, and the Residential Relay toggle beat
   - OCR sweep verification command (`ocr-sweep.py` on both cuts).

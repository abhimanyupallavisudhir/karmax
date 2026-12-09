# Launch Video Brief — Competitor-First Cut (December 2026)

## 1. Objective & Deliverables
Produce the new flagship launch film for **tavya** (`tavya.io`), replacing the old 1:02 feature-tour cut with a tight, high-impact **60–70 second** film that assumes cloud agent workspaces are already the norm and proves why tavya is ahead of every alternative.

Deliver **both** formats from one timeline/stage (reusing and upgrading the pipeline in `design/launch-video/final/`):
- **Landscape (1920×1080, 60 fps H.264 + audio):** `web/media/tavya-launch.mp4` and poster `web/media/tavya-launch-poster.jpg`
- **Portrait (1080×1350, 60 fps H.264 + audio):** `web/media/tavya-launch-portrait.mp4` and poster `web/media/tavya-launch-portrait-poster.jpg`

If the final duration changes from `1:02`, update `LANDING_FILM.length` in `web/app.js`, `src/gateway/public-pages.ts`, `tests/landing-page.test.ts`, and `tests/public-pages.test.ts` so every test passes.

## 2. Core Narrative & Positioning
- **Category:** **Agent workspace** (platforms like Claude Projects, Codex Cloud, Warp Factories, Paperclip).
- **Headline / Tagline:** **`The best agent workspace for all your work.`** (italicize *best* on title/end cards, matching the landing hero).
- **Core thesis:** Do **not** waste runtime explaining basics every competitor already ships (cloud VM per task, prompts, schedules, basic PRs). Assume agent workspaces are the norm — then immediately show the walls every other platform hits, the five capabilities only tavya combines, and undeniable **"Built with tavya"** proof.
- **No petty/unreadable comparison tables in video:** Do not cram a 6×15 grid into 1080p. Show the contrast visually through crisp headlines and zoomed, real product UI.
- **Drop legacy weak spots:**
  - No 3-second blank logo intro (hook immediately in frame 1–4s).
  - No `"No file changes detected."` in Review, no `"Failed"` log rows, no `Cancelled` internal debug tickets, no `claude`-filtered model picker.
  - No anonymous initial-only quotes (`N.H.`, `D.A.`, `R.S.`) and no dating end-card line (`"Open to everyone, starting today."`).

## 3. Exact 4-Beat Structure (60–70 seconds total)

### Beat 1 — The 4-second Hook (0:00–0:04)
- Assume the norm, name the ceiling: *"Cloud agents write code, open PRs, run on schedules. Until the work leaves Git."*
- Fast, crisp visual beat showing the wall other workspaces hit: single vendor lock-in, missing `.env`/data, no real logins/wallets, private single-user silos.

### Beat 2 — Five "Only on tavya" Power Cuts (~28–32s, ~5–6s each)
Zoom into clean, legible, real tavya UI (light or dark, consistent with `design/launch-video/final/` dark stage aesthetic):
1. **Any model + cross-model verification:** Model picker showing **Claude Opus 5.5 + Codex `gpt-6.2-sol` + OpenCode (`gemini-4-neon`, `deepseek-v4.1`, `kimi-k2.5`)** together, plus multi-model collaboration/review in one conversation (e.g., one model implementing while Claude Opus 5.5 reviews and catches an edge case).
2. **Real-world agency (beyond basic MCP):** Blind-use **Vault** (`Blind use: auto` / `Agent sees: ask`, live 1Password/Bitwarden/pass) $\rightarrow$ **United flight approval card** (`Use "flights/united" without seeing it?`) with budgeted payment card + dedicated **agent mailbox** + your own browser / residential IP relay.
3. **Beyond Git + built-in media ("Like Google Drive, with agents"):** Project **Files** holding repos, `.env` in place, versioned datasets/databases, docs and photos — *"Like Google Drive, except agents run straight on it"* — plus built-in **`generate`** creating images, video, and speech on one credit.
4. **Full autonomy, inter-agent collaboration & shared wiki memory:** Agents creating/messaging/reviewing/confirming tasks for other agents (`"find the agent that implemented this and ask it"`), tasks triggered by dependencies/hooks/schedules, an **Avatār** approving a request within budget, and **shared Git-backed wikis** agents read and update — durable on Temporal.
5. **Teams, BYO cloud & open source:** Shared multi-player workspace permissions (humans and agents under one permission engine), bring your own cloud (AWS, GCP, Hetzner, Fly, E2B, Daytona), AGPL-3.0 open source.

### Beat 3 — "Built with tavya" Proof Montage (~16–20s, ~4–5s each)
Show sheer real-world scale visually — **do not quote vanity project/commit counts**, let the artifacts speak for themselves:
1. **tavya itself:** Real console, desktop app (`web/media/download/desktop-*.webp`), PR landing / review flow — *"This entire platform."*
2. **Niṣāda's Pramāṇa:** Capture crisp visuals from **`https://indike.org/pramana`** (owner confirmed permission from Niṣāda to showcase Pramāṇa).
3. **OversightArena & Scalable Oversight Paper:** Capture real compiled pages and key empirical figures from the **`lvpm` / `so-arena` paper** (`so-arena/docs/paper/main.pdf`: *"Does Training Against Debate Reward Honesty? Empirical Incentive Compatibility of Oversight Protocols on Conceptual Reasoning"*, 18 figures, PSRO self-play equilibria, 20-agent × 9-judge panel). *(Note: if your sub-task token lacks read access to `proj_mupwdgwr07bc69c651`, raise/request read access to `proj_mupwdgwr07bc69c651` and `proj_mtc2alsy06bd448e6d`, or inspect via the parent.)* Backup papers in `thesis`: `marketic-agents-paper/main.pdf` and `phd-thesis/main.pdf`.
4. **Google Drive & Photos replacement:** Show a clean Files view of personal documents/photos/media with an agent organizing or acting straight on them — *"Even your Google Drive and Photos — with agents built in."*

### Beat 4 — Evergreen Close (~4s)
- tavya mark + **`The best agent workspace for all your work.`**
- Clean subline: `tavya.io · Open source · Free $5 trial`
- No date-stamping text (`"starting today"`), no anonymous initials quotes.

## 4. Production, Privacy & Review Requirements
- **Pipeline:** Study `design/launch-video/README.md` and `design/launch-video/final/README.md`. Keep the dark high-contrast look, crisp Inter typography (`web/fonts/`), smooth camera framing, and clean audio/music bed (regenerate or refine the score/voiceover so pacing matches the new 4-beat timeline cleanly).
- **Portrait legibility:** Every console UI shot in `1080×1350` must be zoomed cleanly so text is actually readable on a phone screen (never tiny unreadable desktop full-width frames).
- **Privacy:** Check private wiki `ops/launch-video` (if accessible) and never show friends' private projects, real personal credentials, or private personal photos. Use clean demo/public assets only.
- **Verification & Review artifacts (REQUIRED for parent review):**
  1. Run all relevant tests (`tests/landing-page.test.ts`, `tests/public-pages.test.ts`, `web/docs.browser.test.cjs`, `npm run lint`).
  2. Generate keyframe contact sheets (1 grid PNG for landscape, 1 grid PNG for portrait, showing every scene at ~3–4s intervals) and **visually inspect them yourself** before raising to Review — verify zero clipped text, zero broken frames, zero `"No file changes detected"`, zero unreadable crops.
  3. Attach via `create_review_info`:
     - `web/media/tavya-launch.mp4` (Landscape cut)
     - `web/media/tavya-launch-portrait.mp4` (Portrait cut)
     - Both posters (`tavya-launch-poster.jpg`, `tavya-launch-portrait-poster.jpg`)
     - Both keyframe contact sheets so I (your parent agent) can review every beat thoroughly before confirming.


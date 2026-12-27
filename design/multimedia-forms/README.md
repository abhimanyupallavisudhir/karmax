# Multimedia agent forms — design

Task [#1693](https://tavya.io/personal/tavya/tasks/1693). Screens (in `shots/`, not committed: `design/**/*.png` is ignored) are rendered by
[shoot.cjs](shoot.cjs) from the form JSON in it, through the real console (`web/`) with a scripted
`/api`. `old-*` shots are the same forms in master's console (an old client).

## What the agent writes

One fence, as today. New pieces only:

```form
{"label": "Which card should runners share after a 5K?",
 "options": [{"label": "Splits", "media": "cards/splits.png"},
             {"label": "Sunrise", "media": "cards/sunrise.png", "recommended": true}]}
```

| Piece | Form JSON | Notes |
|---|---|---|
| Media option | `options[].media`: a world path or an `https://` URL | image, video, audio, PDF, Markdown, HTML; label defaults to the file name |
| Recommended | `options[].recommended: true`, or a label ending "(Recommended)" | the suffix is stripped, so today's habit keeps working |
| Media in the question | a **string** in `fields`: Markdown, e.g. `"![Sign-ups](charts/signups.png)"` | placed where it sits among the fields |
| Photo / file answer | `type: "photo"` (images, camera on phones) or `"file"` with `accept: image\|video\|audio\|pdf\|any` | up to 5 files per field |
| Voice answer | `type: "voice"` | recorded in the browser; transcript from tavya's dictation |
| Mark a spot | `type: "spot"`, `media`: an image | up to 5 numbered marks; answer is `x,y` in % of the image |
| Draft to approve | `type: "draft"`, `default`: the text (Markdown) | shown rendered; *Looks good* or *Edit* inline |

Aliases: `image`/`upload` → file, `audio`/`recording` → voice, `mark`/`point` → spot.

## How it answers

The reply stays one message headed `> Re: Question · form:<msg>:<n>`, one `- Label: value` line
per field, so the agent, old consoles and `answersForm` read it as today.

- Choice: the option's label (media options too).
- Photo/file: `- Photo of the box: .karmax-injection/answers/<msg>-<n>/photo.jpg` (several: `photo-2.jpg`, …).
- Voice: `- What happened?: “the box arrived crushed…” (.karmax-injection/answers/<msg>-<n>/note.webm, 0:42)`.
- Spot: `- Where: (62%, 41%), (30%, 70%) from the top left of shots/checkout.png`.
- Draft: `- Reply to Leo: approved as drafted`, or `- Reply to Leo: edited` followed by the edited text, indented.

**Where answers are kept.** Uploads are stored as reply files (the store behind `/api/files`), and
written into the asking task's world at the start of its next turn, like today's message
attachments (`materializeFileAttachments`), so answering works while the computer is asleep. The
path is under `.karmax-injection/`, which every repository of the world already excludes from Git;
a new `.tavya/` folder would show up in `git status` of single-repository worlds.

## Hold to talk (the reference scene)

Every open decision card (an agent message holding one live form) gets a bar under it:
**Hold to talk** (Space, or press and hold; a tap toggles on touch). While held: a red bar
*Release to send* with a waveform and timer, the live transcript as a caption, **Cancel** (Esc)
and **Edit** (R: stop and put the transcript in the message box). Release sends the transcript as
the answer to that question (and the recording, as a voice answer). It uses the console's existing
dictation engines (native, browser, or tavya's `/api/speech/transcriptions`); no new speech
service. Chips under the title: urgency (only high/critical), project, ask kind — all existing.

## Keys

`1`–`9` pick the options of the live form in view (they take precedence over the footer buttons'
`task.slot.N` while a form is in view); ⌘/Ctrl+Enter sends; Space holds to talk; Esc cancels; R
edits. Key caps show only with a fine pointer.

## Limits (parser refuses past these, with a clear message)

| | Limit |
|---|---|
| Fields / blocks per form | 20 / 10 |
| Text of a block | 4,000 characters |
| Draft text | 20,000 characters |
| Media references per form | 12 |
| Each media file (snapshotted) | 25 MiB; all together 60 MiB |
| Files per file field | 5 |
| Each uploaded file | 25 MiB; one answer 8 files, 50 MiB (today's message limits) |
| Voice answer | 5 minutes; transcribed in ≤ 25 s phrases as dictation does |
| Marks per spot field | 5 |

## Safety

- **Agent media**: saved when the ask is posted (#1629's artifact storage, kept per message text), so
  the ask shows what the agent showed even after the file changes. An `https://` URL is fetched
  once through the SSRF-guarded fetch, so viewers never contact the agent's server (no tracking,
  no hotlink breakage). Served only from the user-content origin via signed URLs, `sandbox`ed
  iframes for HTML, never inline on tavya.io. The form JSON never carries a URL the page loads.
- **Uploads** are typed by their bytes (magic numbers), not their name or the browser's type; a
  file that is not what the field accepts is refused. Not virus-scanned (see trade-offs).
- `save` is unchanged: a form with `save` may not hold photo/voice/spot fields, and files never go
  to `save` routes. Secret fields are unchanged.
- A media reference the viewer may not read, or that failed to snapshot, shows the same neutral
  "unavailable" tile either way.

## Same form everywhere, and fallbacks

Conversation, Needs you, For you, the Status card and phones all render the same `renderForm`.
Phones: cards become a swipeable row; the hold-to-talk bar sticks to the bottom.

Fallbacks: master's console (an old tab before reload) shows media options as plain label buttons,
skips blocks, shows a draft as a prefilled text field and photo/voice/spot as text fields — still
answerable (`old-*` shots). Email and push say the form's question (its title or first label) and
link to the task; the CLI's history shows the fence as text. Push and email carry the first image as a thumbnail where the
platform allows: Web Push (`image`) and Android (FCM `notification.image`); email via the delivery
envelope.

## Proposals from Decision Inbox (not built)

1. A per-ask **"why this matters / cost of waiting"** line next to the urgency chip.
2. **Undo send** for a few seconds after a one-click answer.
3. Reply **by voice from a push notification** (Android quick reply).

## Trade-offs

- Uploads are typed by content but **not virus-scanned**; tavya has no scanner today, and the
  files only reach the asking task's sandbox.
- Pictures, clips, audio and PDFs an agent shows are typed by their bytes; Markdown, HTML and text
  by their name (served sandboxed with `nosniff`, so a wrong name only fails to show).
- An old open tab degrades (above) until it reloads; the Outdated chip asks it to.
- iOS push needs a notification service extension for images; until then iOS shows text only.
- Answers live under `.karmax-injection/answers/`, not `.tavya/answers/`, to stay out of Git
  without new exclude rules.
- The decision card adds a box and a bar to the conversation only for a live single-form ask;
  answered asks return to the plain message.
- A notification's picture shows on a lock screen, and its signed link works for 7 days (an email
  is often read late).
- Photos reach the agent as files at the named path, not as images in its prompt.

Built as designed; the living description is the wiki page `features/form-media`.

# Select text → Copy (Markdown) / Screenshot (branded card) — design

Owner request of 16 Dec 2026, task #1501. Mockups were drawn on the real console (fake API) by
`node design/selection-share/mockup.cjs`. In each one, only the menu and the card are new.

| | Light | Dark |
|---|---|---|
| 1. Menu beside a selection (hovering Screenshot) | ![](mockups/1-menu-light.png) | ![](mockups/1-menu-dark.png) |
| 2. The card (the PNG that is copied) | ![](mockups/2-card-light.png) | ![](mockups/2-card-dark.png) |
| 3. After Screenshot: copied ✓, Download beside it | ![](mockups/3-copied-light.png) | ![](mockups/3-copied-dark.png) |
| 4. A selection across two messages | ![](mockups/4-card-two-messages-light.png) | ![](mockups/4-card-two-messages-dark.png) |
| 5. A file in Files (code view) | ![](mockups/5-card-file-light.png) | ![](mockups/5-card-file-dark.png) |
| 6. Phone: the OS's own callout above, ours under the end handle | ![](mockups/6-phone-light.png) | ![](mockups/6-phone-dark.png) |

## Where it works

It works on a task's conversation and on Files. In the conversation, **anything** can be selected: messages, and
everything between them (#1682): tool groups ("Worked 4 min · 3 steps"), their steps, tavya's notes and automatic
follow-ups, the computer's setup, the line where a fork began, system notes, queued messages, the wait line, the
error, request and review cards. A selection may hold only such items, or run across several messages and what lies
between. On Files it works on the Preview of a Markdown file and the code view of any text
file.

**Previewed documents (#1910, 2 Jan 2027).** The same menu, with the same behaviour, works wherever tavya shows a
human-readable file or document:

| Surface | Opened from | Copy | Card footer |
|---|---|---|---|
| File viewer (`showArtifactViewer`, `.artifact-reader-content`): Markdown | Review info (Artifacts), Status-card attachments, message and form attachments, the Review gallery, Files' Artifacts gallery, a Files preview (Space) | whole → its exact source; part → Markdown | the file's name · where it is from: the task (`project · #num title`), a gallery item's own task, or in Files `project · branch · commit` |
| File viewer: text and code (`pre.reader-code`) | the same | a fence in the file's language, lines counted | headed by its path and lines; where it is from |
| File viewer: a bookmarked message | Files' Artifacts gallery | as a Markdown file | who · when, then its task |
| Memory page (`#wiki-pane .wiki-md`): a page, the Index's "In every prompt" entries and table of contents | Memory | as a Markdown file | the page's name · `project · Memory` |
| A task's working memory (`#agent-notes .notes-body`) | its task page | as a Markdown file | Working memory · the task |
| Files (`#files-body`), as before | Files, Keep on this device | as before | a Markdown file now names itself: `README.md · main · a1b2c3d`, project |

Not on: images, PDFs, video and audio in the viewer (nothing new); a web page in the viewer (its own frame); a draft's
Preview in the Memory editor (not a page yet); the Status card (not a document); diffs; the public pages (docs,
changelog), which are tavya's own site rather than someone's file.

**One mechanism.** A surface is added to `installSelectionMenu`'s `areas` and `roots`, and says what it shows by
stamping `tavyaSource` (`{ text, name, path, lang, title, when, from }`) on the element it renders into
(`documentSurface` reads it; the working memory is read from the page's state). The menu is not forked.

**In a dialog.** The file viewer is a modal `<dialog>`: the top layer, with everything outside it inert. A menu on
`<body>` would sit under it and take no clicks. So the menu and the image go inside the open dialog the selection is in
(`layerOf`). The menu stays inside the visible box of the area it serves (`boundsOf`): below the last line, else above
the first, else at the area's edge, never over the viewer's own toolbar (in the conversation, never over the composer).
Esc dismisses the menu and is cancelled, so the viewer stays open; a second Esc closes the viewer. The viewer leaves
alone keys pressed in the menu or the image: ← → move between the menu's buttons and do not step to the next file.
If Back closes the viewer while the image shows, the image goes with it.

Mock-up for social media (the owner’s report, all of its item 2, drawn by the shipped code, 2×; the text is `social-report.md`): `node design/selection-share/social-card.cjs`; `PASSAGE=split` cuts it at item boundaries into the fewest cards no taller than 4:5, "1/3" in the footer (PNGs are not tracked).

## The menu

- **When it appears:** after a pointer selection ends (on `pointerup`, never during a drag), or once a keyboard selection
  (Shift+arrows) has settled for 300 ms. Both ends of the selection must lie in the same content area (the
  conversation thread, or the open file). The selection needs ≥ 2 non-space characters; a double-clicked word counts.
- **When it never appears:** in inputs, textareas, `contenteditable`, the composer, or any editor (wiki, file editing);
  for a select-all of the page; for a selection that starts or ends outside a content area.
- **Where it sits:** next to the selection's *focus*, the point where the pointer let go. For a downward selection it goes just
  below the last line, centred on where the selection ends. For an upward selection it goes just above the first line. It flips to stay
  on screen and moves with the content when it scrolls.
- **What it holds:** two icon buttons, 32 px (44 px on touch), with no words. Their tooltips are *Copy as Markdown* and *Copy as image*.
  Copy turns into a ✓ for a moment. Screenshot opens the image large (below).
- **Dismissing it:** Esc (the selection stays), clicking elsewhere, or changing or collapsing the selection.
- **Keyboard:** while the menu shows, **Tab** moves focus into it (`role="toolbar"`). ←/→ move between buttons,
  Enter acts, and Esc returns focus to where it was. Screen readers hear the aria-labels.
- **Ctrl/Cmd+C keeps its normal behaviour. It should *not* copy Markdown.** A page's copy is a contract: people
  paste into search boxes, email, terminals and spreadsheets, where `**`, `|---|` and `$\sqrt{…}$` are noise. The
  browser already puts formatted HTML on the clipboard for rich editors. Markdown is one click away (or Tab, Enter).
  Hijacking the shortcut would surprise the majority so that a minority saves one click.

## Copy: from a DOM selection to Markdown

**Whole message or file selected → the exact source**, byte for byte. This covers the common "copy this answer" case.

**Part of one → the selection's DOM is turned back into Markdown.** The selection is cut to each rendered root it touches
(`Range` ∩ root). The cut fragment is serialized with its ancestors as context, so a cut-off list item stays an item
of a list with the same number and depth, and a half-selected code block stays fenced with its language. The
renderer (`web/markdown.js`, our own) stamps onto the DOM the little it does not keep already:

| Construct | Where its source comes from |
|---|---|
| Math `$…$`, `$$…$$`, `\(…\)`, `\[…\]` | `data-tex` on the math span, holding the TeX exactly as written. A formula is atomic: any overlap copies all of it. |
| Code fence | Its info string (`ts`, `json title=x`) in `data-info`. A partial block copies the selected lines, fenced. |
| Lists | Marker (`-`/`*`/`+`, `.`/`)`) in `data-marker`. `start` gives the number, so a selection starting at item 2 copies `2.`. Nesting is kept as indentation. |
| Tables | Header row and alignment row are always included, then the selected rows (cells cut to the selection). Inside a single cell, just that cell's text. |
| Links / images / local links | `href`, `src`, `data-md-src`, `data-md-local`. A partly selected link keeps `[part](url)`. |
| Bold, italic, strike, inline code | The element itself (`**`, `*`, `~~`, backticks). Partial emphasis keeps its markers. |
| Task links (`#12`), `[[wiki]]` references added after rendering | Their text, as written. |

**Why not source offsets on every block?** The renderer is a regex pipeline, so offsets are fragile. A
half-selected bold span or table cell has no well-defined source range, so the DOM is needed anyway. Message bodies are also
post-processed after rendering (task links, forms, wiki refs). Serializing the DOM is one mechanism for every
surface, and it is testable by one invariant: **copying a whole rendered message by the DOM path re-renders to
identical HTML** (tests run it over every fixture). The trade-off: a *partial* copy is normalized
(`__bold__` comes out as `**bold**`), so it renders the same but is not byte-identical. Escaping is minimal: a
character is backslash-escaped only if re-rendering would otherwise change the text (e.g. a literal `*a*`).

**Across several messages:** each message's part, in order, under a line saying who said it and when. A message's
header and buttons are never copied:

```
**You** · 16 Dec 14:02

Why does Hedge get vanishing regret?

**Agent** · 16 Dec 14:03

After $T$ rounds the regret is at most $\sqrt{2T\ln K}$…
```

**Between messages (#1682):** the console names what an *item* is (`items: '.thread > *'`) and what of it is a control
(`chrome`). One walk over the selection, in page order, yields both kinds of part: a rendered root (a message, as above)
or an item's selected text nodes. An item copies as **the text a reader sees of it**: each line as it shows, the fields
of a row joined by ` · ` (a flex row), preformatted output fenced, escaped only where Markdown would change it. Never
copied: buttons, fields and button-like links, icons (`aria-hidden`, SVG), images, a disclosure's own "Details"
toggle, text for screen readers, anything `user-select: none`, and anything not drawn (`checkVisibility`), which is
what a **closed group holds**. So a closed tool group copies as its line; opened by the reader, its steps' lines come
along. Nothing is opened or loaded to copy: a group whose steps were never read (they load lazily) copies as its line,
and its "Show N earlier steps" control is not text. The trade-off: what you copy is what you see, not what the group
contains; open it first to copy its steps.

```
**Agent** · Dec 21, 2026, 10:01 AM

Looking into it.

Worked 4 min · 3 steps
npm test -- login · completed · 10:02:00 AM

**Agent** · Dec 21, 2026, 10:09 AM

Fixed: the `session` cookie was *missing*.

Review · Check the login page
```

A group's line (`.fold-head`) is selectable now (it was `user-select: none`); a drag that ends on it selects instead
of opening or closing it, and so loads nothing.

**text/html** (for Docs, Notion, Word, Gmail): the copied Markdown rendered by the same renderer, with classes
stripped. It is plain semantic HTML (`h2`, `ol start`, `pre`, `table`, `a`). Math is its TeX source; rich editors
cannot take MathJax SVG.

**Files:** Markdown Preview works as above (the file is the source). The code view copies a fence in the file's language
holding the selected lines (fenced as `ts` for a TypeScript file), and its HTML is the highlighted block.

Example (mockup 1, a selection from the middle of item 2 into the middle of the code block):

```markdown
2. Update every weight multiplicatively by $e^{-\eta \ell}$.
3. Sample an expert in proportion to its weight.
```

followed by a `ts` fence holding the two selected lines of code (`export function hedge(…) {` and `const w = losses[0].map(() => 1);`).

## Screenshot: the card

- **What it shows:** the selection itself, re-rendered from the copied Markdown inside the card. It is not a crop of the page,
  so there is no surrounding UI, no other message and no selection highlight. Partial list numbers stay, math is
  typeset, and code is highlighted. What lies between messages is drawn **as the page draws it**: the same walk's
  text nodes, copied out of the page with their elements (icons included, controls, hidden parts, links, ids and
  data removed) inside a bare copy of the thread, so the conversation's own styles apply. A closed group is its line.
- **Frame:** a card (16 px radius, hairline edge, soft shadow) on a soft gradient in the brand's colours, with a 28 px margin.
  Width fits the content between 380 and 640 CSS px, the measure prose reads best at. A table may widen the card to
  its natural width, up to 960 px, rather than wrap every header (one that fits in 640 px does not widen it, prose
  beside it or not); past 960 px its cells wrap. An image cannot scroll, so a card always holds all of what it shows:
  long code lines wrap, and what cannot wrap (a row of short values, a long formula) widens the card to fit
  (`fitCard`). A table's wrapper drops the page's inline-size containment in the card, or the table would add nothing
  to the card's width (29 Dec 2026: a table selected alone came out 380 px wide, its right-hand columns cut off; before
  and after: `node design/selection-share/table-card.cjs`). It is drawn at 2× (or devicePixelRatio if higher), so it
  stays crisp in Slack and on Retina screens.
- **Footer, left:** *who · when* (the message's author(s) and date; for a file, its name, and in Files its branch and
  short commit). Under it the source: *project · #num title* (a Memory page: *project · Memory*). For code, its path and
  line range head the card instead. A line too long for the card ends at a colon (a title's subtitle goes:
  *xatra · #64 Early Sātavāhana–Khāravela–Śuṅga chronology*), else after the last whole word that fits, with "…"
  (`shortenLine`). A CSS ellipsis cut mid-word ("side-…").
- **Footer, right:** the brand lockup, the installation's mark plus **tavya.io**. A self-hosted install shows its own
  name. On a dark card the mark has a 1 px hairline ring (30 % white), as an app icon has on a dark home screen: its
  dark tile sank into the card. The mark itself is unchanged.
- **Privacy:** only what was selected, plus the source line. There are no URLs, tokens, e-mail addresses or avatars. "You"
  becomes the person's display name, since "You" means nothing to whoever receives the image. Same-origin images in
  the selection are embedded. A cross-origin image that forbids it shows its alt text, because a browser cannot draw it.
- **Light/dark:** follows the page's current theme (the Appearance choice, or the system's).
- **Size limit:** the card is 380–640 CSS px wide (960 for a table; wider only for what cannot wrap). Past 4 000 CSS px of selected content, the card is cut
  there with a fade and keeps its footer. Copy has no limit. It is drawn at 2× (3× on a 3× screen), but never past
  16 M pixels: Safari draws no canvas over 16 777 216 pixels, so a tall card on a 3× iPhone is drawn at about 2.3×
  (`cardScale`).

## After Screenshot: the image, large (#1682)

A modal overlay shows the card at the size it was drawn for (never wider than the window; a tall one scrolls), under
one line that says what happened:

| Outcome | Says | Actions |
|---|---|---|
| The clipboard write resolved | **✓ Copied** (large, green) | Download, × |
| The browser refused the write (permission, focus) | **Couldn’t copy** | **Download** (focused), Share on a phone, × |
| The browser has no image clipboard (no `ClipboardItem`, or `ClipboardItem.supports('image/png')` is false) | **Can’t copy images here** | **Share** on a phone (focused), Download, × |

"Copied" is shown only after `navigator.clipboard.write` resolved, never before. It closes on ×, Esc or a click on
the backdrop (pressed and released there: a drag from inside out does not close it). The focus moves into it (Tab
stays inside) and returns to where it was, or, if that is gone or hidden by a repaint meanwhile, to the conversation.
It is a `.modal-overlay` on `<body>`, which the console's shortcuts already treat as a modal: `u`, `j`/`k`, `i` do
nothing behind it. The page's selection and the toolbar stay. At 390 px it fits the screen, its actions become 44 px icons.

Screenshots of it (1280×800 and 390 px; toolbar on a cross-item selection, Copied, can't copy) are made by
`SHOTS=design/selection-share/shots node web/selection-overlay.browser.test.cjs` (design PNGs are not tracked; the PR
shows them).

## How the image is made (client-side; no server round trip; works offline)

It uses the vendored **modern-screenshot 4.7.0** (MIT, 29 KB, a maintained fork of html-to-image), loaded from
`/vendor` the first time someone takes a screenshot. It clones the card, inlines computed styles, embeds fonts and
images as data URLs, wraps the result in SVG `<foreignObject>`, draws that onto a canvas, and exports a PNG. Nothing leaves
the browser.

| Content | Fidelity |
|---|---|
| Math | tavya typesets with **MathJax (SVG output)**, not KaTeX. SVG is drawn exactly. MathJax's shared glyph cache (`<use href="#MJX-…">`) is copied into each formula before capture, so glyphs survive the clone. With math typesetting off, the TeX shows as text, as on the page. |
| Code | highlight.js (already vendored for Files), same palette as Files. Exact. |
| Fonts | Inter is self-hosted and embedded, so it is identical. Monospace and emoji use the system's, as the page does. |
| Images | Same-origin ones are embedded. Cross-origin ones show their alt text (see above). |

The time to render will be measured on the shipped feature and reported in the PR.

## Clipboard support

| Browser | Copy (Markdown + HTML) | Screenshot (PNG) |
|---|---|---|
| Chrome / Edge (current), desktop and Android | `clipboard.write([ClipboardItem({text/plain, text/html})])` | `ClipboardItem({'image/png': promise})`: the write starts in the click, and the PNG renders inside the promise |
| Safari ≥ 13.1, macOS and iOS | same | **must** call `clipboard.write` synchronously in the gesture with a `ClipboardItem` holding a `Promise<Blob>`. The design does exactly this for every browser, so there is one code path. |
| Firefox ≥ 127 | same | same |
| Chrome on Android | same | `ClipboardItem` exists; where the write is refused the overlay says *Couldn’t copy* and offers Share and Download |
| Older Firefox / no `ClipboardItem` | `execCommand('copy')` with a one-off `copy` event setting both types (works everywhere) | No image clipboard: the overlay says *Can’t copy images here* and offers Download (Share on a phone) |

A failure (permission refused, unfocused document) is never silent and never says Copied. These outcomes are
tested in Chromium by making the write fail and by taking image support away; real Safari and Firefox were not run.

## Phones

iOS and Android draw their own callout (Copy · Look Up · Share) above the selection, with handles at both ends. We never
suppress it: no `preventDefault` on touch or selection, and no `contextmenu` blocking. Ours appears once the selection
settles (`selectionchange` debounced 500 ms, after `touchend`). It sits **below the end handle**, with 28 px clearance so the
handle stays grabbable, away from where the OS draws. It flips above the start only when there is no room below.
Touch targets are 44 px.

## Tests

- **Selection → Markdown unit tests:** in Chromium (they need real `Range`s), on real rendered messages with math,
  code, tables, partial lists, nested lists, links, emphasis and task links. There are partial, whole and cross-message cases,
  plus the round-trip invariant over every fixture.
- **Browser test of the menu** on the fake console: drag-select → menu; Esc and click-away dismiss it; a tiny selection, a selection
  in the composer or a select-all → no menu; Tab → menu → Enter copies; the clipboard holds Markdown and HTML; Screenshot puts
  a PNG on the clipboard and offers Download; light and dark; a phone viewport.
- **Items between messages** (`web/selection-items.browser.test.cjs`): what Copy gives for each kind of item alone, for
  message → group → card → message, for a group alone, closed, opened and partly selected, and that copying opens and
  loads nothing; a long card is cut at 4 000 px.
- **The overlay** (`web/selection-overlay.browser.test.cjs`): Copied, refused and unsupported; ×, Esc and the backdrop
  close it, the focus returns and Tab stays inside; a phone at 390 px with Share.
- **Previewed documents** (`web/selection-reader.browser.test.cjs`): in the file viewer the menu and the image show
  inside the dialog and take clicks, Esc dismisses the menu and not the viewer, ← → in the menu do not step files,
  the menu never covers the viewer's toolbar; exact source, a sublist item of a loose list, a text file as code with
  its lines, no menu over an image; Memory and the working memory; the footers. `SHOTS=dir`: light and dark, 1280 and
  390 px.
- Screenshots are not tracked: `SHOTS=<dir> node web/selection-reader.browser.test.cjs` draws the menu and the card in
  the viewer; `node design/selection-share/social-card.cjs [dir]` draws the social cards.

## Decisions taken (say if you want otherwise)

1. Conversation code blocks with a language get highlight.js colouring **on the page too**, so the card looks like the page
   as asked. Today only Files colours code.
2. "You" in the card is the person's name.
3. Memory pages and the working memory have it since #1910; the Status card does not (it is not a document).

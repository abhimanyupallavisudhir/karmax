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

It works on a task's conversation (message bodies) and on Files: the Preview of a Markdown file and the code view of any text
file. The mechanism keys off rendered Markdown roots (`.msg-text.md`) and the Files code view, so the wiki, Notes and
the Status card could turn it on later with one line each. They are not part of this change.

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
  Copy turns into a ✓ for a moment. After Screenshot, the menu becomes a thumbnail of the card with a ✓ and a
  **Download** button beside it. On a phone, Download is **Share** (the system share sheet: Save Image, Messages, …).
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

**Across several messages:** each message's part, in order, under a line saying who said it and when. Steps, buttons and
message headers in between are skipped:

```
**You** · 16 Dec 14:02

Why does Hedge get vanishing regret?

**Agent** · 16 Dec 14:03

After $T$ rounds the regret is at most $\sqrt{2T\ln K}$…
```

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
  typeset, and code is highlighted.
- **Frame:** a card (16 px radius, hairline edge, soft shadow) on a soft gradient in the brand's colours, with a 28 px margin.
  Width fits the content between 380 and 640 CSS px. Long code lines wrap, because an image cannot scroll. It is drawn at
  2× (or devicePixelRatio if higher), so it stays crisp in Slack and on Retina screens.
- **Footer, left:** *who · when* (the message's author(s) and date; for a file, its branch and short commit). Under it
  the source: *project · #num title*. For a file, its path and line range head the card instead.
- **Footer, right:** the brand lockup, the installation's mark plus **tavya.io**. A self-hosted install shows its own
  name.
- **Privacy:** only what was selected, plus the source line. There are no URLs, tokens, e-mail addresses or avatars. "You"
  becomes the person's display name, since "You" means nothing to whoever receives the image. Same-origin images in
  the selection are embedded. A cross-origin image that forbids it shows its alt text, because a browser cannot draw it.
- **Light/dark:** follows the page's current theme (the Appearance choice, or the system's).
- **Size limit:** a card taller than 4 000 CSS px is cut with a fade. Copy has no limit.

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
| Older Firefox / no `ClipboardItem` | `execCommand('copy')` with a one-off `copy` event setting both types (works everywhere) | No image clipboard: the card still shows, with Download, and the tooltip says the image wasn't copied |

A failure (permission refused, unfocused document) is never silent: there is no ✓, and the tooltip says *Couldn't copy, so
download it instead*.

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
- Screenshots of the shipped feature go in the PR.

## Decisions taken (say if you want otherwise)

1. Conversation code blocks with a language get highlight.js colouring **on the page too**, so the card looks like the page
   as asked. Today only Files colours code.
2. "You" in the card is the person's name.
3. Wiki, Notes and Status are left for later (the same code, with one line each to turn on).

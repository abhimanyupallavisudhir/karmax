# Console memory: attaching photos and Screenshot cards, before and after #1878

Measured 2026-12-30 by `benchmarks/console-memory.sh` (`benchmarks/console-memory.cjs`). It runs the shipped
console against the fake API in Chromium (Playwright 1.63, headless), on a 240-message conversation of tables, code, math and
photos. **Before** is master's `web/app.js` and `web/selection-share.js`, **after** is this change. Each figure is the
median of 2 runs, in MiB above the tab's memory just before the action. *Renderer* and *GPU* are the
peak resident memory of the tab's renderer and the GPU process, sampled every 10 ms from `/proc`. Headless Chromium
rasterises in software, so most picture memory shows in the renderer; with GPU rasterisation, as on most phones, a
decoded picture is also held in the GPU process. *Kept* is what the renderer still held after a garbage collection.

![Peak renderer growth, before and after](console-memory-2026-12-30.svg)

## Phone (412×915 CSS px at 2.625×, Android Chrome's user agent): attach a photo, send the message

| Photo attached | Renderer peak, before | after | GPU peak, before | after | Renderer kept, before | after | Sent as, before | after |
|---|--:|--:|--:|--:|--:|--:|---|---|
| no photo (text only) | 36 | 34 | 2 | 3 | -16 | -15 | — | — |
| 12 MP JPEG, 3.1 MB | 265 | 43 | 5 | 3 | 189 | -9 | picture | picture |
| 12.5 MP JPEG, 6.2 MB | 286 | 124 | 4 | 3 | 178 | 18 | picture | picture |
| 50 MP JPEG, 24 MB | 760 | 159 | 2 | 4 | 226 | 64 | file | picture |
| 108 MP JPEG, 23 MB | 1518 | 155 | 2 | 4 | 396 | 58 | file | picture |
| iPhone HEIC, 2.9 MB | 36 | 35 | 3 | 3 | -14 | -14 | picture | picture |
| 3 photos at once (12, 12.5, 50 MP) | 994 | 231 | 3 | 4 | 479 | 94 | picture | picture |

## Screenshot of a selection

Laptop (1536×864 at 1.25×):

| Selection | Renderer peak, before | after | GPU peak, before | after | Time, before | after | Card |
|---|--:|--:|--:|--:|--:|--:|--:|
| a table | 149 | 90 | 37 | 39 | 0.6 s | 0.4 s | 1920×1036 |
| 4 messages (table, code) | 333 | 320 | 42 | 40 | 1.8 s | 2.3 s | 1920×6704 |
| the last 30 messages | 571 | 338 | 38 | 40 | 7.3 s | 2.7 s | 1920×8313 |
| the whole conversation (240) | 1222 | 445 | 38 | 38 | 22.3 s | 3.7 s | 1920×8313 |

Phone:

| Selection | Renderer peak, before | after | GPU peak, before | after | Time, before | after | Card |
|---|--:|--:|--:|--:|--:|--:|--:|
| a table | 176 | 115 | 17 | 15 | 0.5 s | 0.5 s | 2520×1360 |
| 4 messages (table, code) | 410 | 342 | 18 | 18 | 1.9 s | 2.5 s | 2140×7474 |
| the last 30 messages | 608 | 341 | 17 | 19 | 6.1 s | 2.7 s | 1922×8322 |
| the whole conversation (240) | 1231 | 449 | 18 | 18 | 21.0 s | 3.8 s | 1922×8322 |

Before, the cost grew with the selection: it was all laid out, copied node by node with its computed styles, and drawn.
After, it stops growing at about a card's height. What a full card still costs is mostly its raster: 16 million pixels
at most, 64 MB for each copy (the SVG's image, the canvas, the PNG shown). Before, a card made of whole messages showed
their cited pictures as alt text (fixed here), so after, such a card draws the pictures. That is why 4 messages take
about half a second longer.

## Out of memory: the same runs in a memory-capped container

The Playwright image under `docker run --memory=…` (no swap). The whole browser shares the cap, and the kernel
OOM-kills the largest process, the tab's renderer: Chrome's "Aw, Snap!". *Peak* is the container's cgroup
`memory.peak`, which counts reclaimable page cache too.

| Flow | Container memory | Before | After |
|---|--:|---|---|
| phone, attach 12 MP JPEG, 3.1 MB | 480 MiB | **2/3 crashed** (OOM-killed) | 3/3 finished, peak 426 MiB |
| laptop, Screenshot of the last 30 messages | 850 MiB | **3/3 crashed** (OOM-killed) | 3/3 finished, peak 850 MiB |
| phone, attach 12 MP JPEG, 3.1 MB | 4 GB (no pressure) | 1/1 finished, peak 685 MiB | 1/1 finished, peak 458 MiB |
| laptop, Screenshot of the last 30 messages | 4 GB (no pressure) | 1/1 finished, peak 1306 MiB | 1/1 finished, peak 1037 MiB |

## Photos

Real camera files from Wikimedia Commons and libheif's examples: an iPhone 14 Pro Max photo (4032×3024), a moto g52 photo
(4080×3072), an OM System OM-1 photo (8160×6120), a Galaxy S21 Ultra 108 MP photo (12000×9000), and an iPhone HEIC.
They are not in the repository. Any camera files of those sizes serve: `PHOTOS=<folder> benchmarks/console-memory.sh`.

// The landing's "Built with tavya.io" pictures (web/media/landing/built-*.webp), 12:5 like the
// launch film's closing gallery (design/launch-video/escalation, step 9B):
//   tavya, photos: stills of that gallery, from the landing's own film (web/media/tavya-launch.mp4, 88 s);
//   pramana: Pramāṇa's public home page (indike.org/pramana), at 2×;
//   research: page 5 of the public so-arena paper (Figure 2), rendered by pdf.js at 3×.
// Run from the repository: node design/landing-v3/built.cjs   (needs the network for Pramāṇa, the paper and pdf.js)
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');

const WEB = path.resolve(__dirname, '../../web');
const OUT = path.join(WEB, 'media/landing');
const PAPER = 'https://raw.githubusercontent.com/abhimanyupallavisudhir/so-arena/HEAD/docs/paper/main.pdf';
const PDFJS = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build';

/** A crop of a PNG (data URL), encoded as WebP. */
const crop = (page, png, [x, y, w, h]) => page.evaluate(async ([src, x, y, w, h]) => {
  const img = new Image(); img.src = src; await img.decode();
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  c.getContext('2d').drawImage(img, x, y, w, h, 0, 0, w, h);
  return c.toDataURL('image/webp', 0.88);
}, [png, x, y, w, h]);
const save = (name, dataUrl) => {
  fs.writeFileSync(path.join(OUT, `built-${name}.webp`), Buffer.from(dataUrl.split(',')[1], 'base64'));
  console.log(`built-${name}.webp`);
};

(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    // The film's gallery: a blob URL, so the video can seek without range requests.
    const page = await browser.newPage();
    await page.route('http://built.test/**', (route) => {
      const { pathname } = new URL(route.request().url());
      return pathname === '/' ? route.fulfill({ contentType: 'text/html', body: '<body></body>' }) : route.fulfill({ path: path.join(WEB, pathname) });
    });
    await page.goto('http://built.test/');
    const frame = await page.evaluate(async () => {
      const video = document.createElement('video');
      video.muted = true;
      video.src = URL.createObjectURL(await (await fetch('/media/tavya-launch.mp4')).blob());
      await new Promise((resolve) => { video.onloadeddata = resolve; });
      video.currentTime = 88;
      await new Promise((resolve) => { video.onseeked = resolve; });
      await new Promise((resolve) => setTimeout(resolve, 400));
      const c = document.createElement('canvas'); c.width = video.videoWidth; c.height = video.videoHeight;
      c.getContext('2d').drawImage(video, 0, 0);
      return c.toDataURL('image/png');
    });
    // Inside each tile's rounded corners.
    save('tavya', await crop(page, frame, [173, 160, 752, 292]));
    save('photos', await crop(page, frame, [994, 588, 752, 310]));

    // The paper's Figure 2.
    const paper = await page.evaluate(async ([pdfjs, url]) => {
      const lib = await import(`${pdfjs}/pdf.min.mjs`);
      lib.GlobalWorkerOptions.workerSrc = `${pdfjs}/pdf.worker.min.mjs`;
      const doc = await lib.getDocument(url).promise;
      const pdfPage = await doc.getPage(5);
      const viewport = pdfPage.getViewport({ scale: 3 });
      const c = document.createElement('canvas'); c.width = viewport.width; c.height = viewport.height;
      await pdfPage.render({ canvasContext: c.getContext('2d'), viewport }).promise;
      return c.toDataURL('image/png');
    }, [PDFJS, PAPER]);
    save('research', await crop(page, paper, [150, 190, 1540, 640]));

    // Pramāṇa's home page, its name down to the corpus's numbers.
    const site = await browser.newPage({ viewport: { width: 1100, height: 900 }, deviceScaleFactor: 2 });
    await site.goto('https://indike.org/pramana/', { waitUntil: 'networkidle', timeout: 90_000 });
    await site.evaluate(() => document.fonts.ready);
    const home = `data:image/png;base64,${(await site.screenshot()).toString('base64')}`;
    save('pramana', await crop(page, home, [12, 190, 1540, 640]));
  } finally {
    await browser.close();
  }
})();

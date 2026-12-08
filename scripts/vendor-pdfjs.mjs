#!/usr/bin/env node
// Vendor pdf.js into web/vendor/pdfjs/ (the console has no build step).
//
//   npm pack pdfjs-dist@<version> && mkdir pkg && tar xzf pdfjs-dist-<version>.tgz -C pkg
//   node scripts/vendor-pdfjs.mjs pkg/package
//
// The legacy build: the modern one calls built-ins (Map#getOrInsertComputed,
// Math.sumPrecise, Promise.try, RegExp.escape…) that the phone apps' WebViews
// and browsers a year old lack; the legacy one carries polyfills for them.
// Copies the library and its worker (already minified), minifies the viewer
// component (web/pdf_viewer.mjs: virtualised pages, text and link layers, find),
// keeps only the parts of its stylesheet that layer we use (pages, text layer,
// annotation layer) with CSS nesting flattened for older browsers, and copies
// the files the worker reads on demand: WASM image decoders, CMaps for CJK text
// and the standard fonts. web/pdf-view.js loads all of it only when a PDF opens.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

const source = path.resolve(process.argv[2] || '');
const pkg = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
if (pkg.name !== 'pdfjs-dist') throw new Error(`${source} is not an unpacked pdfjs-dist package`);
const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'vendor', 'pdfjs');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const copy = (from, to = from) => {
  fs.mkdirSync(path.dirname(path.join(out, to)), { recursive: true });
  fs.copyFileSync(path.join(source, from), path.join(out, to));
};

copy('legacy/build/pdf.min.mjs', 'pdf.min.mjs');
copy('legacy/build/pdf.worker.min.mjs', 'pdf.worker.min.mjs');
copy('LICENSE');

const viewer = await transform(fs.readFileSync(path.join(source, 'legacy/web/pdf_viewer.mjs'), 'utf8'),
  { minify: true, format: 'esm', target: 'es2022', legalComments: 'inline' });
fs.writeFileSync(path.join(out, 'pdf_viewer.min.mjs'), viewer.code);

// The stylesheet's top-level rules for the layers PDFViewer draws; the rest
// (Mozilla's toolbar, sidebar, dialogs, editors, XFA forms) is not used.
const css = fs.readFileSync(path.join(source, 'web/pdf_viewer.css'), 'utf8');
const blocks = [];
for (let at = 0; at < css.length;) {
  const open = css.indexOf('{', at);
  if (open < 0) break;
  let depth = 0, end = open;
  for (; end < css.length; end++) {
    if (css[end] === '{') depth++;
    else if (css[end] === '}' && --depth === 0) break;
  }
  blocks.push({ selector: css.slice(at, open).replace(/\/\*[\s\S]*?\*\//g, '').trim(), text: css.slice(at, end + 1) });
  at = end + 1;
}
const KEEP = /^(?:\.textLayer\b|\.textLayerImages\b|\.annotationLayer\b|\.pdfViewer\b(?!.*(?:scrollHorizontal|scrollWrapped|singlePageView))|\[data-main-rotation=)/;
const kept = blocks.filter((block) => KEEP.test(block.selector) && !/loadingIcon/.test(block.selector)).map((block) => block.text.trim());
const styles = await transform(`/* pdf.js ${pkg.version} (Apache-2.0), web/pdf_viewer.css: pages, text and annotation layers. */\n${kept.join('\n')}`,
  { loader: 'css', minify: true, target: ['chrome100', 'safari15', 'firefox100'], legalComments: 'inline' });
fs.writeFileSync(path.join(out, 'pdf_viewer.css'), styles.code);

for (const file of ['openjpeg.wasm', 'jbig2.wasm', 'qcms_bg.wasm', 'openjpeg_nowasm_fallback.js', 'jbig2_nowasm_fallback.js', 'LICENSE_OPENJPEG', 'LICENSE_PDFJS_OPENJPEG', 'LICENSE_JBIG2', 'LICENSE_PDFJS_JBIG2', 'LICENSE_QCMS', 'LICENSE_PDFJS_QCMS'])
  copy(`wasm/${file}`);
for (const dir of ['cmaps', 'standard_fonts', 'iccs'])
  for (const file of fs.readdirSync(path.join(source, dir))) copy(`${dir}/${file}`);
// A note's or attachment's icon on the page (imageResourcesPath).
for (const file of fs.readdirSync(path.join(source, 'web/images')).filter((name) => name.startsWith('annotation-')))
  copy(`web/images/${file}`, `images/${file}`);

fs.writeFileSync(path.join(out, 'README.md'), `pdf.js ${pkg.version}, from the npm package pdfjs-dist@${pkg.version}, vendored by scripts/vendor-pdfjs.mjs:
the legacy build (polyfilled for older browsers and WebViews): legacy/build/pdf.min.mjs and pdf.worker.min.mjs unmodified,
legacy/web/pdf_viewer.mjs minified, the page/text/annotation-layer rules of
web/pdf_viewer.css, the WASM image decoders (and their JS fallbacks), CMaps, ICC profile, standard fonts and annotation icons. Apache-2.0 (LICENSE; the
decoders' and fonts' own licenses beside them). Used by web/pdf-view.js; loaded only when a PDF is shown.
`);
const size = (dir) => fs.readdirSync(dir, { withFileTypes: true }).reduce((sum, entry) =>
  sum + (entry.isDirectory() ? size(path.join(dir, entry.name)) : fs.statSync(path.join(dir, entry.name)).size), 0);
console.log(`pdf.js ${pkg.version} → ${path.relative(process.cwd(), out)} (${(size(out) / 1024 / 1024).toFixed(1)} MB)`);

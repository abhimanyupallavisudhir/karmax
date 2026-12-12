pdf.js 6.5.438, from the npm package pdfjs-dist@6.5.438, vendored by scripts/vendor-pdfjs.mjs:
the legacy build (polyfilled for older browsers and WebViews): legacy/build/pdf.min.mjs and pdf.worker.min.mjs unmodified,
legacy/web/pdf_viewer.mjs minified, the page/text/annotation-layer rules of
web/pdf_viewer.css, the WASM image decoders (and their JS fallbacks), CMaps, ICC profile, standard fonts and annotation icons. Apache-2.0 (LICENSE; the
decoders' and fonts' own licenses beside them). Used by web/pdf-view.js; loaded only when a PDF is shown.

// The structural CSS the viewer needs to work at all: page boxes, canvases, PDF.js's text layer (from pdf_viewer.css,
// which defines --total-scale-factor only under .pdfViewer; the viewer sets it on .hs-pages), and the overlay layer.
// Looks (shadows, gaps, background) belong to the UI's styles, which can override these with :where()-low specificity.
export const VIEWER_CSS = `
:where(.hs-pages) { display: flex; flex-direction: column; align-items: center; gap: var(--hs-page-gap, 16px);
  padding: var(--hs-page-gap, 16px); box-sizing: border-box; min-width: min-content; }
.hs-page { position: relative; flex: none; background: #fff; color-scheme: only light; --scale-round-x: 1px; --scale-round-y: 1px;
  width: calc(var(--page-w) * var(--total-scale-factor) * 1px); height: calc(var(--page-h) * var(--total-scale-factor) * 1px); }
:where(.hs-page) { box-shadow: 0 1px 3px rgba(0, 0, 0, .18); }
.hs-page > canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; pointer-events: none; }
.hs-overlay { position: absolute; inset: 0; z-index: 2; pointer-events: none; }
.hs-page .textLayer { position: absolute; inset: 0; overflow: clip; opacity: 1; line-height: 1; text-align: initial;
  letter-spacing: normal; word-spacing: normal; -webkit-text-size-adjust: none; text-size-adjust: none;
  forced-color-adjust: none; transform-origin: 0 0; z-index: 1; color-scheme: only light;
  --min-font-size: 1; --text-scale-factor: calc(var(--total-scale-factor) * var(--min-font-size));
  --min-font-size-inv: calc(1 / var(--min-font-size)); }
:where(.hs-page .textLayer) { -webkit-user-select: none; user-select: none; cursor: inherit; }
.hs-page .textLayer span, .hs-page .textLayer br { color: transparent; position: absolute; white-space: pre;
  transform-origin: 0% 0%; cursor: inherit; }
.hs-page .textLayer > :not(.markedContent), .hs-page .textLayer .markedContent span:not(.markedContent) {
  z-index: 1; --font-height: 0; font-size: calc(var(--text-scale-factor) * var(--font-height));
  --scale-x: 1; --rotate: 0deg;
  transform: rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv)); }
.hs-page .textLayer .markedContent { display: contents; }
.hs-page .textLayer ::selection { background: rgba(11, 99, 206, .25); color: transparent; }
`;

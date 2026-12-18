// Browser side of the D6 check (bundled by run.ts). It opens a PDF in the real viewer and, for each quote, does what
// the app does: a note at the quote's spot gets its nearby text, the quote is placed on the page with that text as the
// hint, and the viewer turns the text offsets into rectangles. Those are compared with the rectangles Chrome measured.
import type { Box, NoteContext } from '../../../src/protocol/types.ts';
import { indexPage, placeQuote } from '../../../src/core/anchor.ts';
import { nearbyText } from '../../../src/core/nearby.ts';
import { loadPdf, mergeLines, mountPdfView, type PdfView } from '../../../src/pdf/viewer.ts';

export interface Target { id: number; page: number; quote: string; rects: Box[] }
export interface Outcome {
  id: number; ok: boolean; why: string; quote: string; page: number;
  /** The worst true line's best IoU with one of the viewer's rectangles. */
  iou: number;
  tier: 1 | 2 | null; ambiguous: boolean; hint: string; truth: Box[]; got: Box[];
}

const scroller = document.getElementById('scroller') as HTMLDivElement;
let view: PdfView | null = null;

async function open(url: string, zoom: number | 'fit-width' = 1.5): Promise<PdfView> {
  if (view) { const d = view.doc; view.destroy(); await d.destroy(); }
  const doc = await loadPdf({ url });
  view = mountPdfView(scroller, doc, { zoom });
  return view;
}

const area = (b: Box) => Math.max(0, b.w) * Math.max(0, b.h);
function overlap(a: Box, b: Box): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}
const iou = (a: Box, b: Box) => { const i = overlap(a, b); return i / (area(a) + area(b) - i || 1); };

/** Chrome gives a rectangle per line fragment; join the ones on the same line, as the viewer does. */
function truthLines(rects: Box[]): Box[] {
  return mergeLines(rects.map(r => ({ l: r.x, t: r.y, r: r.x + r.w, b: r.y + r.h })))
    .map(r => ({ x: r.l, y: r.t, w: r.r - r.l, h: r.b - r.t }));
}

/** A quote lands right when every true line has one of ours over it (IoU ≥ 0.5) and every one of ours sits on a true line. */
function judge(truth: Box[], got: Box[]): string {
  if (got.length === 0) return 'no rectangles';
  for (const t of truth) {
    const best = Math.max(0, ...got.map(g => iou(t, g)));
    if (best < 0.5) return `a line matched at IoU ${best.toFixed(2)}`;
  }
  for (const g of got) {
    const on = truth.reduce((s, t) => s + overlap(g, t), 0) / (area(g) || 1);
    if (on < 0.5) return `an extra rectangle (${(on * 100).toFixed(0)}% on the quote)`;
  }
  return '';
}

async function d6(url: string, targets: Target[]): Promise<Outcome[]> {
  const v = await open(url);
  const out: Outcome[] = [];
  for (const t of targets) {
    const truth = truthLines(t.rects);
    const first = truth[0]!;
    const items = await v.doc.pageItems(t.page);
    // The note: a pin in the middle of the first line of the quote, as someone pointing at it would place it.
    const ctx: NoteContext = nearbyText(items, { x: first.x + first.w / 2, y: first.y + first.h / 2 });
    const hint = ctx.kind === 'none' ? null : [ctx.start, ctx.end] as const;
    const placed = placeQuote(indexPage(items.text), t.quote, hint);
    const base = { id: t.id, quote: t.quote, page: t.page, hint: ctx.text, truth };
    if (!placed) { out.push({ ...base, ok: false, why: 'quote not found', tier: null, ambiguous: false, got: [], iou: 0 }); continue; }
    const got = await v.rangeRects(t.page, placed.start, placed.end);
    const why = judge(truth, got);
    const worst = Math.min(...truth.map(tl => Math.max(0, ...got.map(g => iou(tl, g)))));
    out.push({ ...base, ok: why === '', why, tier: placed.tier, ambiguous: placed.ambiguous, got, iou: worst });
  }
  return out;
}

/** Scrolls through the whole document the way a fast trackpad would and records how long each frame took. */
async function scroll(url: string): Promise<Record<string, number>> {
  const v = await open(url, 'fit-width');
  const overflowX = v.scroller.scrollWidth - v.scroller.clientWidth; // fit-width must not need a sideways scroll
  let rendered = 0;
  v.on('rendered', () => { rendered++; });
  await waitFor(() => rendered >= 2, 5000);
  const frames: number[] = [];
  let maxCanvases = 0;
  const sc = v.scroller;
  const step = 120; // px per frame: about 7,000 px a second
  await new Promise<void>(resolve => {
    let last = performance.now();
    const tick = (now: number) => {
      frames.push(now - last);
      last = now;
      maxCanvases = Math.max(maxCanvases, sc.querySelectorAll('canvas').length);
      if (sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 1) { resolve(); return; }
      sc.scrollTop += step;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  const lastPage = v.page;
  // Stop at a few places and check the pages in view are drawn soon after.
  const waits: number[] = [];
  for (const p of [37, 120, 199, 3]) {
    v.scrollTo(p);
    const t0 = performance.now();
    await waitFor(() => !!v.pageBox(p).querySelector('canvas'), 5000);
    waits.push(performance.now() - t0);
  }
  // Zoom in and out at the end of a long document.
  v.scrollTo(150);
  const z0 = performance.now();
  v.zoomIn(); v.zoomIn(); v.zoomOut();
  const zoomMs = (performance.now() - z0) / 3;
  const pageAfterZoom = v.page;
  await new Promise(r => setTimeout(r, 1500));
  frames.shift();
  const sorted = [...frames].sort((a, b) => a - b);
  const q = (f: number) => sorted[Math.min(sorted.length - 1, Math.floor(f * sorted.length))]!;
  return {
    frames: frames.length, medianMs: q(0.5), p95Ms: q(0.95), maxMs: sorted[sorted.length - 1]!,
    over50ms: frames.filter(f => f > 50).length, maxCanvases, lastPage, drawnWithinMs: Math.max(...waits),
    zoomStepMs: zoomMs, pageAfterZoom, overflowX, canvasesAfter: sc.querySelectorAll('canvas').length,
  };
}

/** The fixture: text.json built in the browser, each agent quote's rectangles, and a crop for each pinned note. */
async function fixture(url: string, quotes: { page: number; quote: string }[], pins: { page: number; anchor: { x: number; y: number } }[]) {
  const v = await open(url);
  const text = await v.doc.textFile(v.doc.sha256);
  const quotesOut = [];
  for (const q of quotes) {
    const items = await v.doc.pageItems(q.page);
    const placed = placeQuote(indexPage(items.text), q.quote, null);
    const got = placed ? await v.rangeRects(q.page, placed.start, placed.end) : [];
    quotesOut.push({ quote: q.quote, found: !!placed, rects: got });
  }
  const crops = [];
  for (const p of pins) {
    const png = await v.doc.renderCrop(p.page, p.anchor);
    const img = new Image();
    img.src = `data:image/png;base64,${png}`;
    await img.decode();
    crops.push({ bytes: Math.round(png.length * 0.75), w: img.naturalWidth, h: img.naturalHeight, png });
  }
  return { sha256: v.doc.sha256, text, quotes: quotesOut, crops };
}

/** Draws the true lines (green) and the viewer's rectangles (red) on one page, for a screenshot. */
async function show(url: string, outcomes: Outcome[], page: number): Promise<void> {
  const v = await open(url, 1);
  v.scrollTo(page);
  await waitFor(() => !!v.pageBox(page).querySelector('canvas'), 5000);
  const layer = v.overlay(page);
  const draw = (b: Box, color: string) => {
    const d = document.createElement('div');
    Object.assign(d.style, { position: 'absolute', left: `${b.x * 100}%`, top: `${b.y * 100}%`, width: `${b.w * 100}%`, height: `${b.h * 100}%`, outline: `1px solid ${color}`, background: `${color}22` });
    layer.append(d);
  };
  for (const o of outcomes.filter(x => x.page === page)) { o.truth.forEach(b => draw(b, '#00a000')); o.got.forEach(b => draw(b, '#e00000')); }
  v.scrollTo(page);
}

function waitFor(ok: () => boolean, ms: number): Promise<void> {
  const t0 = performance.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      if (ok()) resolve();
      else if (performance.now() - t0 > ms) reject(new Error('timed out'));
      else setTimeout(check, 16);
    };
    check();
  });
}

Object.assign(window, { d6, scroll, fixture, show });
document.body.dataset.ready = '1';

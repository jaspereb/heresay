// The PDF viewer: loads a PDF with PDF.js 6.5.438 (legacy build), draws pages lazily into one vertical scroll, builds
// an invisible text layer for a page when text on it must be measured, and maps between the screen, page fractions and
// page-text offsets (ARCHITECTURE §4 "PDF.js").
//
//   const doc = await loadPdf({ url: host.pdfUrl('current') });
//   const view = mountPdfView(document.querySelector('.canvas')!, doc);
//   view.on('page', ({ page }) => …);
//   const pin = view.overlay(2);   // put pins, boxes and redlines here, positioned with % of the page
import * as pdfjs from 'pdfjs-dist';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist';
import type { Anchor, Box, Point, TextFile } from '../protocol/types.ts';
import type { PageItems } from '../core/nearby.ts';
import type { StoreDoc } from '../core/store.ts';
import { renderCrop } from './crops.ts';
import { mergeLines } from './lines.ts';
import { TextIndex, type PageText } from './textindex.ts';
import { VIEWER_CSS } from './viewer-css.ts';

// ------------------------------------------------------------------------------------------------ the published API

/** Why a PDF couldn't be opened. The UI shows "Heresay can't open "x.pdf". It may be damaged or password-protected."
 *  for 'damaged' and 'password', and "This PDF is too large for Heresay." for 'too-large'. */
export class PdfError extends Error {
  readonly code: 'damaged' | 'password' | 'too-large';
  constructor(code: 'damaged' | 'password' | 'too-large', message: string) {
    super(message);
    this.name = 'PdfError';
    this.code = code;
  }
}

/** Over this, warn "This PDF is large and may be slow." */
export const LARGE_PDF_BYTES = 100 * 1024 * 1024;
/** Over this, refuse: "This PDF is too large for Heresay." */
export const MAX_PDF_BYTES = 500 * 1024 * 1024;

/** An open PDF. Also what the store needs (StoreDoc). */
export interface PdfDoc extends StoreDoc {
  readonly pageCount: number;
  /** SHA-256 of the PDF's bytes, lowercase hex. */
  readonly sha256: string;
  readonly byteLength: number;
  /** A page's size in points, after /Rotate. Known for every page once loadPdf() resolves. */
  pageSize(page: number): { w: number; h: number };
  /** A page's text (text.json's `text`) and its text items' boxes. Cached. */
  pageItems(page: number): Promise<PageItems>;
  /** text.json for this PDF (PROTOCOL.md §4). */
  textFile(sha256?: string): Promise<TextFile>;
  /** A crop of the area around a note, base64 PNG (§9.5). */
  renderCrop(page: number, anchor: Anchor): Promise<string>;
  /** Frees the document. Unmount every view of it first. */
  destroy(): Promise<void>;
}

export interface PdfViewEvents {
  /** The page most in view changed ("2 of 6"). */
  page: { page: number };
  zoom: { zoom: number };
  /** A page's canvas is drawn. Nothing needs measuring again: rangeRects() works on any page at any time, and its page
   *  fractions stay right at every zoom. */
  rendered: { page: number };
}

export type Zoom = number | 'fit-width';

export interface PdfView {
  readonly doc: PdfDoc;
  /** The scrolling element given to mountPdfView. */
  readonly scroller: HTMLElement;
  /** 1 = 100% (one PDF point is 96/72 CSS pixels). */
  readonly zoom: number;
  readonly minZoom: number;
  readonly maxZoom: number;
  /** The page most in view, 1-based. */
  readonly page: number;
  /** Sets the zoom, keeping the spot in the middle of the window still. 'fit-width' fills the scroller's width. */
  setZoom(zoom: Zoom): void;
  /** ⌘+ / ⌘− : the next step up or down. */
  zoomIn(): void;
  zoomOut(): void;
  /** ⌘0: Actual Size (100%). */
  zoomReset(): void;
  /** Page n's box (the white paper): canvas, then the text layer once one is built, then overlay(n) on top. */
  pageBox(page: number): HTMLElement;
  /** An empty layer over page n, the page's exact size, for pins, boxes and redlines. Position children with
   *  percentages of the page (page fractions × 100%), so zooming needs no maths. Pointer events pass through it to
   *  the page except on children that set pointer-events. */
  overlay(page: number): HTMLElement;
  /** The page and page fractions under a viewport point (e.g. a click's clientX/clientY), or null between pages.
   *  Fractions are clamped to 0–1. */
  pointAt(clientX: number, clientY: number): { page: number; x: number; y: number } | null;
  /** Page fractions to a viewport rectangle (for placing popovers outside the page). */
  clientRect(page: number, box: Box | Point): DOMRect;
  /** Scrolls a page, or a spot on it, into view. */
  scrollTo(page: number, at?: Point | Box, opts?: { block?: 'start' | 'center' | 'nearest'; smooth?: boolean }): void;
  /** The rectangles (page fractions, one per line) covering page-text offsets [start, end) on a page: where to draw a
   *  redline. Builds the page's text layer the first time. Empty when the range has no visible text. */
  rangeRects(page: number, start: number, end: number): Promise<Box[]>;
  on<E extends keyof PdfViewEvents>(event: E, cb: (data: PdfViewEvents[E]) => void): () => void;
  /** Removes everything from the scroller and stops listening. */
  destroy(): void;
}

export interface MountOptions {
  /** Starting zoom. Default 'fit-width', capped at 125%. */
  zoom?: Zoom;
  /** Pixels between pages and around them. Default: the --hs-page-gap CSS property (16px unless the app's CSS sets
   *  it). Padding the app's CSS gives .hs-pages is respected by fit-width. */
  gap?: number;
}


export { mergeLines, type Edges } from './lines.ts';

// ------------------------------------------------------------------------------------------------ implementation

const CSS_PER_PT = 96 / 72;
const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];
const DEFAULT_FIT_CAP = 1.25;
/** Most canvases kept drawn at once; pages far from view give theirs back. */
const MAX_CANVASES = 12;
/** Largest canvas, in pixels (WebKit refuses canvases over about 16.7 million). */
const MAX_CANVAS_PIXELS = 16_000_000;
/** Limits for what PDF.js itself decodes and draws (a hostile PDF can ask for huge images or patterns): images up
 *  to 32 megapixels, and no canvas of its own (patterns, masks, groups) over 64 megapixels. */
export const PDFJS_LIMITS = { maxImageSize: 32 * 1024 * 1024, canvasMaxAreaInBytes: 64 * 1024 * 1024 * 4 } as const;

let workerSet = false;
const asset = (rel: string) => new URL(rel, import.meta.url).href;

function setupWorker(): void {
  if (workerSet) return;
  // A real module worker from the same origin (spike approach A); no blob: URLs.
  pdfjs.GlobalWorkerOptions.workerSrc = asset('./pdfjs/pdf.worker.min.mjs');
  workerSet = true;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/** Opens a PDF from the host's URL (fetched, never passed to PDF.js as a URL) or from bytes. Throws PdfError. */
export async function loadPdf(source: { url: string } | { data: Uint8Array }): Promise<PdfDoc> {
  let bytes: Uint8Array;
  if ('url' in source) {
    let res: Response;
    try { res = await fetch(source.url); } catch (e) { throw new PdfError('damaged', `Couldn't read the PDF: ${String(e)}`); }
    if (!res.ok) throw new PdfError('damaged', `Couldn't read the PDF (${res.status})`);
    const len = Number(res.headers.get('Content-Length') ?? 0);
    if (len > MAX_PDF_BYTES) throw new PdfError('too-large', 'This PDF is too large for Heresay.');
    bytes = new Uint8Array(await res.arrayBuffer());
  } else {
    bytes = source.data;
  }
  if (bytes.byteLength > MAX_PDF_BYTES) throw new PdfError('too-large', 'This PDF is too large for Heresay.');
  const sha256 = await sha256Hex(bytes);
  const byteLength = bytes.byteLength;
  setupWorker();
  const task = pdfjs.getDocument({
    data: bytes.slice(), // PDF.js hands the buffer to its worker
    enableXfa: false,
    cMapUrl: asset('./pdfjs/cmaps/'),
    cMapPacked: true,
    standardFontDataUrl: asset('./pdfjs/standard_fonts/'),
    wasmUrl: asset('./pdfjs/wasm/'),
    iccUrl: asset('./pdfjs/iccs/'),
    ...PDFJS_LIMITS,
  });
  let pdf: PDFDocumentProxy;
  try {
    pdf = await task.promise;
  } catch (e) {
    await task.destroy().catch(() => {});
    const name = (e as { name?: string })?.name;
    if (name === 'PasswordException') throw new PdfError('password', 'This PDF is password-protected.');
    throw new PdfError('damaged', `This PDF can't be read: ${(e as Error)?.message ?? String(e)}`);
  }
  const sizes = await Promise.all(Array.from({ length: pdf.numPages }, async (_, i) => {
    const vp = (await pdf.getPage(i + 1)).getViewport({ scale: 1 });
    return { w: vp.width, h: vp.height };
  }));
  return new Doc(task, pdf, sha256, byteLength, sizes);
}

class Doc implements PdfDoc {
  readonly pageCount: number;
  readonly #task: PDFDocumentLoadingTask;
  readonly pdf: PDFDocumentProxy;
  readonly text: TextIndex;
  readonly #sizes: { w: number; h: number }[];
  readonly sha256: string;
  readonly byteLength: number;

  constructor(task: PDFDocumentLoadingTask, pdf: PDFDocumentProxy, sha256: string, byteLength: number, sizes: { w: number; h: number }[]) {
    this.#task = task;
    this.pdf = pdf;
    this.pageCount = pdf.numPages;
    this.sha256 = sha256;
    this.byteLength = byteLength;
    this.#sizes = sizes;
    this.text = new TextIndex(pdf, pdfjs.version);
  }
  pageSize(page: number): { w: number; h: number } {
    const s = this.#sizes[page - 1];
    if (!s) throw new RangeError(`no page ${page}`);
    return { ...s };
  }
  pageItems(page: number): Promise<PageText> { return this.text.page(page); }
  textFile(sha256: string = this.sha256): Promise<TextFile> { return this.text.textFile(sha256); }
  async renderCrop(page: number, anchor: Anchor): Promise<string> { return renderCrop(await this.pdf.getPage(page), anchor); }
  async destroy(): Promise<void> { await this.#task.destroy(); }
}

interface PageState {
  n: number;
  box: HTMLDivElement;
  overlay: HTMLDivElement;
  canvas: HTMLCanvasElement | null;
  /** The zoom the canvas was drawn at. */
  drawnAt: number;
  rendering: RenderTask | null;
  textLayer: Promise<HTMLElement[]> | null;
  near: boolean;
}

let sheet: CSSStyleSheet | null = null;
function addStyles(): void {
  if (sheet || typeof document === 'undefined') return;
  sheet = new CSSStyleSheet();
  sheet.replaceSync(VIEWER_CSS);
  document.adoptedStyleSheets = [sheet, ...document.adoptedStyleSheets];
}

/** Draws `doc` into `scroller` (which must be a scrolling block, e.g. overflow: auto) and returns the view. */
export function mountPdfView(scroller: HTMLElement, doc: PdfDoc, opts: MountOptions = {}): PdfView {
  if (!(doc instanceof Doc)) throw new TypeError('mountPdfView needs a PdfDoc from loadPdf()');
  return new View(scroller, doc, opts);
}

class View implements PdfView {
  readonly doc: Doc;
  readonly scroller: HTMLElement;
  readonly minZoom = ZOOM_STEPS[0]!;
  readonly maxZoom = ZOOM_STEPS[ZOOM_STEPS.length - 1]!;
  #zoom = 1;
  #fit: number | null = null; // the fit-width cap while following the window's width, else null
  #page = 1;
  #wrap: HTMLDivElement;
  #pages: PageState[] = [];
  #io: IntersectionObserver;
  #ro: ResizeObserver;
  #queue = new Set<number>();
  #pumping = false;
  #redraw: ReturnType<typeof setTimeout> | null = null;
  #scrollRaf = 0;
  #listeners = new Map<string, Set<(d: never) => void>>();
  #destroyed = false;
  #onScroll = () => {
    if (this.#scrollRaf) return;
    this.#scrollRaf = requestAnimationFrame(() => { this.#scrollRaf = 0; this.#track(); });
  };

  constructor(scroller: HTMLElement, doc: Doc, opts: MountOptions) {
    addStyles();
    this.doc = doc;
    this.scroller = scroller;
    this.#wrap = document.createElement('div');
    this.#wrap.className = 'hs-pages';
    if (opts.gap !== undefined) this.#wrap.style.setProperty('--hs-page-gap', `${opts.gap}px`);
    for (let n = 1; n <= doc.pageCount; n++) {
      const box = document.createElement('div');
      box.className = 'hs-page';
      box.dataset.page = String(n);
      // The box's size follows the zoom through CSS (viewer-css.ts), so zooming changes one property, not 2 per page.
      const size = doc.pageSize(n);
      box.style.setProperty('--page-w', String(size.w));
      box.style.setProperty('--page-h', String(size.h));
      const overlay = document.createElement('div');
      overlay.className = 'hs-overlay';
      box.append(overlay);
      this.#wrap.append(box);
      this.#pages.push({ n, box, overlay, canvas: null, drawnAt: 0, rendering: null, textLayer: null, near: false });
    }
    scroller.replaceChildren(this.#wrap);
    const z = opts.zoom ?? 'fit-width';
    if (z === 'fit-width') this.#fit = opts.zoom === undefined ? DEFAULT_FIT_CAP : this.maxZoom;
    this.#applyZoom(z === 'fit-width' ? this.#fitZoom(this.#fit!) : z);
    this.#io = new IntersectionObserver(entries => {
      for (const e of entries) {
        const p = this.#pages[Number((e.target as HTMLElement).dataset.page) - 1];
        if (!p) continue;
        p.near = e.isIntersecting;
        if (p.near) this.#want(p.n);
        else p.rendering?.cancel(); // scrolled past before it finished drawing
      }
      this.#pump();
    }, { root: scroller, rootMargin: '100% 0px' });
    for (const p of this.#pages) this.#io.observe(p.box);
    this.#ro = new ResizeObserver(() => { if (this.#fit !== null) this.#applyZoom(this.#fitZoom(this.#fit), true); });
    this.#ro.observe(scroller);
    scroller.addEventListener('scroll', this.#onScroll, { passive: true });
    this.#track();
  }

  get zoom(): number { return this.#zoom; }
  get page(): number { return this.#page; }

  // ---------------------------------------------------------------- zoom

  #fitZoom(cap: number): number {
    // The page list's own padding, whatever the app's CSS made it.
    const cs = getComputedStyle(this.#wrap);
    const avail = this.scroller.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
    let widest = 0;
    for (let n = 1; n <= this.doc.pageCount; n++) widest = Math.max(widest, this.doc.pageSize(n).w);
    if (avail <= 0 || widest <= 0) return 1;
    return Math.max(this.minZoom, Math.min(cap, avail / (widest * CSS_PER_PT)));
  }

  setZoom(zoom: Zoom): void {
    if (zoom === 'fit-width') { this.#fit = this.maxZoom; this.#applyZoom(this.#fitZoom(this.#fit), true); return; }
    this.#fit = null;
    this.#applyZoom(zoom, true);
  }
  zoomIn(): void { this.setZoom(ZOOM_STEPS.find(s => s > this.#zoom + 1e-3) ?? this.maxZoom); }
  zoomOut(): void { this.setZoom([...ZOOM_STEPS].reverse().find(s => s < this.#zoom - 1e-3) ?? this.minZoom); }
  zoomReset(): void { this.setZoom(1); }

  #applyZoom(z: number, keepCentre = false): void {
    z = Math.min(this.maxZoom, Math.max(this.minZoom, Math.round(z * 1000) / 1000));
    if (Math.abs(z - this.#zoom) < 1e-4 && this.#wrap.style.getPropertyValue('--total-scale-factor')) return;
    const sc = this.scroller;
    const centre = keepCentre ? this.#centrePoint() : null;
    this.#zoom = z;
    this.#wrap.style.setProperty('--total-scale-factor', String(z * CSS_PER_PT));
    if (centre) {
      const r = this.clientRect(centre.page, { x: centre.x, y: centre.y });
      const sr = sc.getBoundingClientRect();
      sc.scrollTop += r.top - (sr.top + sc.clientHeight / 2);
      sc.scrollLeft += r.left - (sr.left + sc.clientWidth / 2);
    }
    // Sharp canvases at the new size, once the zooming stops; until then the old ones stretch.
    if (this.#redraw) clearTimeout(this.#redraw);
    this.#redraw = setTimeout(() => {
      this.#redraw = null;
      for (const p of this.#pages) if (p.near && p.canvas && p.drawnAt !== this.#zoom) this.#want(p.n);
      this.#pump();
    }, 150);
    this.#emit('zoom', { zoom: z });
    this.#track();
  }

  #centrePoint(): { page: number; x: number; y: number } | null {
    const r = this.scroller.getBoundingClientRect();
    const cx = r.left + this.scroller.clientWidth / 2;
    const cy = r.top + this.scroller.clientHeight / 2;
    const hit = this.pointAt(cx, cy);
    if (hit) return hit;
    const box = this.#pages[this.#page - 1]?.box.getBoundingClientRect();
    if (!box || box.width === 0) return null;
    return { page: this.#page, x: (cx - box.left) / box.width, y: (cy - box.top) / box.height };
  }

  // ---------------------------------------------------------------- drawing

  #want(n: number): void { this.#queue.add(n); }

  async #pump(): Promise<void> {
    if (this.#pumping) return;
    this.#pumping = true;
    try {
      while (this.#queue.size > 0 && !this.#destroyed) {
        // Nearest the page in view first.
        const n = [...this.#queue].sort((a, b) => Math.abs(a - this.#page) - Math.abs(b - this.#page))[0]!;
        this.#queue.delete(n);
        const p = this.#pages[n - 1]!;
        if (!p.near) continue;
        await this.#draw(p).catch(e => {
          if ((e as { name?: string })?.name !== 'RenderingCancelledException') console.warn(`Heresay: page ${n} didn't draw`, e);
        });
        this.#release();
      }
    } finally {
      this.#pumping = false;
    }
  }

  async #draw(p: PageState): Promise<void> {
    const zoom = this.#zoom;
    if (p.canvas && p.drawnAt === zoom) return;
    const page: PDFPageProxy = await this.doc.pdf.getPage(p.n);
    const vp = page.getViewport({ scale: zoom * CSS_PER_PT });
    let dpr = window.devicePixelRatio || 1;
    if (vp.width * vp.height * dpr * dpr > MAX_CANVAS_PIXELS) dpr = Math.sqrt(MAX_CANVAS_PIXELS / (vp.width * vp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(vp.width * dpr);
    canvas.height = Math.floor(vp.height * dpr);
    canvas.setAttribute('aria-hidden', 'true');
    const task = page.render({ canvas, viewport: vp, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined });
    p.rendering?.cancel();
    p.rendering = task;
    try {
      await task.promise;
    } finally {
      if (p.rendering === task) p.rendering = null;
    }
    if (this.#destroyed || !p.near) { canvas.width = canvas.height = 0; return; }
    // Swap only once drawn, so zooming never flashes white.
    if (p.canvas) { p.canvas.width = p.canvas.height = 0; p.canvas.replaceWith(canvas); }
    else p.box.prepend(canvas);
    p.canvas = canvas;
    p.drawnAt = zoom;
    this.#emit('rendered', { page: p.n });
  }

  /** Gives back canvases of pages far from view, keeping at most MAX_CANVASES. */
  #release(): void {
    const drawn = this.#pages.filter(p => p.canvas && !p.near);
    const total = this.#pages.filter(p => p.canvas).length;
    let extra = total - MAX_CANVASES;
    drawn.sort((a, b) => Math.abs(b.n - this.#page) - Math.abs(a.n - this.#page));
    for (const p of drawn) {
      if (extra <= 0) break;
      p.canvas!.width = p.canvas!.height = 0;
      p.canvas!.remove();
      p.canvas = null;
      p.drawnAt = 0;
      extra--;
    }
  }

  /** The page's text layer: built once, when rangeRects() first needs it (it is invisible and only used to measure
   *  text), from the same TextContent as text.json, and scaled by CSS from then on. */
  #textLayer(p: PageState): Promise<HTMLElement[]> {
    if (!p.textLayer) {
      p.textLayer = (async () => {
        const [page, text] = await Promise.all([this.doc.pdf.getPage(p.n), this.doc.pageItems(p.n)]);
        const div = document.createElement('div');
        div.className = 'textLayer';
        div.setAttribute('aria-hidden', 'true');
        // Built at the current zoom (so PDF.js measures text at a real size); later zooms scale it with CSS.
        const viewport = page.getViewport({ scale: this.#zoom * CSS_PER_PT });
        const layer = new pdfjs.TextLayer({ textContentSource: text.content as never, container: div, viewport });
        await layer.render();
        p.overlay.before(div);
        return layer.textDivs;
      })();
      p.textLayer.catch(() => { p.textLayer = null; });
    }
    return p.textLayer;
  }

  // ---------------------------------------------------------------- geometry

  pageBox(page: number): HTMLElement { return this.#state(page).box; }
  overlay(page: number): HTMLElement { return this.#state(page).overlay; }

  #state(page: number): PageState {
    const p = this.#pages[page - 1];
    if (!p) throw new RangeError(`no page ${page}`);
    return p;
  }

  pointAt(clientX: number, clientY: number): { page: number; x: number; y: number } | null {
    // Pages near the one in view first; fall back to all.
    const order = [this.#page, this.#page + 1, this.#page - 1, this.#page + 2, this.#page - 2].filter(n => n >= 1 && n <= this.#pages.length);
    const tried = new Set<number>();
    for (const n of [...order, ...this.#pages.map(p => p.n)]) {
      if (tried.has(n)) continue;
      tried.add(n);
      const r = this.#pages[n - 1]!.box.getBoundingClientRect();
      if (clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom && r.width > 0) {
        const c = (v: number) => Math.min(1, Math.max(0, v));
        return { page: n, x: c((clientX - r.left) / r.width), y: c((clientY - r.top) / r.height) };
      }
    }
    return null;
  }

  clientRect(page: number, at: Box | Point): DOMRect {
    const r = this.#state(page).box.getBoundingClientRect();
    const w = 'w' in at ? at.w : 0;
    const h = 'h' in at ? at.h : 0;
    return new DOMRect(r.left + at.x * r.width, r.top + at.y * r.height, w * r.width, h * r.height);
  }

  scrollTo(page: number, at?: Point | Box, opts: { block?: 'start' | 'center' | 'nearest'; smooth?: boolean } = {}): void {
    const p = this.#state(page);
    const sc = this.scroller;
    const sr = sc.getBoundingClientRect();
    const br = p.box.getBoundingClientRect();
    const block = opts.block ?? (at ? 'center' : 'start');
    const y = at ? at.y + ('h' in at ? at.h / 2 : 0) : 0;
    const targetY = br.top - sr.top + sc.scrollTop + y * br.height;
    let top: number;
    const gap = parseFloat(getComputedStyle(this.#wrap).rowGap) || 16;
    if (block === 'start') top = targetY - (at ? gap * 2 : gap);
    else if (block === 'center') top = targetY - sc.clientHeight / 2;
    else {
      const view = targetY - sc.scrollTop;
      top = view < gap * 2 ? targetY - gap * 2 : view > sc.clientHeight - gap * 2 ? targetY - sc.clientHeight + gap * 2 : sc.scrollTop;
    }
    let left = sc.scrollLeft;
    if (at) {
      const x = at.x + ('w' in at ? at.w / 2 : 0);
      const targetX = br.left - sr.left + sc.scrollLeft + x * br.width;
      if (targetX < sc.scrollLeft || targetX > sc.scrollLeft + sc.clientWidth) left = targetX - sc.clientWidth / 2;
    }
    sc.scrollTo({ top: Math.max(0, top), left: Math.max(0, left), behavior: opts.smooth ? 'smooth' : 'auto' });
    this.#track();
  }

  async rangeRects(page: number, start: number, end: number): Promise<Box[]> {
    if (end <= start) return [];
    const p = this.#state(page);
    const [divs, text] = await Promise.all([this.#textLayer(p), this.doc.pageItems(page)]);
    const box = p.box.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) return [];
    const range = document.createRange();
    const rects: { l: number; t: number; r: number; b: number }[] = [];
    text.spans.forEach(([s, e], k) => {
      if (e <= start || s >= end) return;
      const div = divs[k];
      const node = div?.firstChild;
      if (!div || !div.isConnected || !node || node.nodeType !== Node.TEXT_NODE) return;
      const len = (node as Text).length;
      range.setStart(node, Math.min(len, Math.max(0, start - s)));
      range.setEnd(node, Math.min(len, Math.max(0, end - s)));
      for (const r of range.getClientRects()) {
        if (r.width < 0.5 || r.height < 0.5) continue;
        rects.push({ l: r.left, t: r.top, r: r.right, b: r.bottom });
      }
    });
    return mergeLines(rects).map(r => ({
      x: (r.l - box.left) / box.width, y: (r.t - box.top) / box.height,
      w: (r.r - r.l) / box.width, h: (r.b - r.t) / box.height,
    }));
  }

  // ---------------------------------------------------------------- page tracking and events

  #track(): void {
    const sc = this.scroller;
    const sr = sc.getBoundingClientRect();
    let best = this.#page;
    let bestSeen = -1;
    // Pages are in order, so a binary search finds the first one that reaches the view.
    let lo = 0, hi = this.#pages.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.#pages[mid]!.box.getBoundingClientRect().bottom < sr.top) lo = mid + 1; else hi = mid;
    }
    for (let i = lo; i < this.#pages.length; i++) {
      const r = this.#pages[i]!.box.getBoundingClientRect();
      if (r.top > sr.bottom) break;
      const seen = Math.min(r.bottom, sr.bottom) - Math.max(r.top, sr.top);
      if (seen > bestSeen + 0.5) { bestSeen = seen; best = i + 1; }
    }
    if (best !== this.#page) {
      this.#page = best;
      this.#emit('page', { page: best });
    }
  }

  on<E extends keyof PdfViewEvents>(e: E, cb: (d: PdfViewEvents[E]) => void): () => void {
    let set = this.#listeners.get(e);
    if (!set) this.#listeners.set(e, (set = new Set()));
    const fn = cb as (d: never) => void;
    set.add(fn);
    return () => { set.delete(fn); };
  }

  #emit<E extends keyof PdfViewEvents>(e: E, d: PdfViewEvents[E]): void {
    for (const cb of this.#listeners.get(e) ?? []) (cb as (x: PdfViewEvents[E]) => void)(d);
  }

  destroy(): void {
    this.#destroyed = true;
    this.#io.disconnect();
    this.#ro.disconnect();
    this.scroller.removeEventListener('scroll', this.#onScroll);
    if (this.#scrollRaf) cancelAnimationFrame(this.#scrollRaf);
    if (this.#redraw) clearTimeout(this.#redraw);
    for (const p of this.#pages) {
      p.rendering?.cancel();
      if (p.canvas) p.canvas.width = p.canvas.height = 0;
    }
    this.#listeners.clear();
    this.#wrap.remove();
  }
}

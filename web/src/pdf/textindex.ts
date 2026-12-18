// Page text from PDF.js (PROTOCOL.md §4): text.json, and each text item's place in the text and its box on the page.
// Works in the browser and in Node (tests), on a PDFDocumentProxy from either build of pdfjs-dist.
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import type { TextFile } from '../protocol/types.ts';
import type { PageItems, TextItemBox } from '../core/nearby.ts';

/** The parts of a PDF.js TextItem used here. */
interface RawItem { str: string; transform: number[]; width: number; height: number; hasEOL: boolean }
/** PDF.js TextContent, kept as it came so the text layer is built from exactly the same items. */
export interface RawContent { items: unknown[]; styles: Record<string, unknown>; lang?: string | null }

export interface PageText extends PageItems {
  /** The TextContent the items came from: pass it to PDF.js TextLayer as `textContentSource`. */
  content: RawContent;
  /** For each item with `str` (the text layer's textDivs, in order): its [start, end) in `text`. */
  spans: [number, number][];
}

const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
const round2 = (v: number) => Math.round(v * 100) / 100;

const isTextItem = (it: unknown): it is RawItem => typeof it === 'object' && it !== null && typeof (it as RawItem).str === 'string';

/** Extracts one page: getTextContent() with default options, item strs joined, "\n" after each hasEOL (§4). */
export async function extractPage(page: PDFPageProxy): Promise<PageText> {
  const vp = page.getViewport({ scale: 1 });
  const content = (await page.getTextContent()) as unknown as RawContent;
  let text = '';
  const items: TextItemBox[] = [];
  const spans: [number, number][] = [];
  for (const it of content.items) {
    if (!isTextItem(it)) continue;
    const str = it.str.replace(CONTROL, ' ');
    const start = text.length;
    const end = start + str.length;
    spans.push([start, end]);
    const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = it.transform;
    // The item's box in user space: along the baseline for `width`, up for `height`.
    const ul = Math.hypot(a, b) || 1;
    const vl = Math.hypot(c, d) || 1;
    const ux = a / ul, uy = b / ul, vx = c / vl, vy = d / vl;
    const corners = [
      [e, f], [e + it.width * ux, f + it.width * uy], [e + it.height * vx, f + it.height * vy],
      [e + it.width * ux + it.height * vx, f + it.width * uy + it.height * vy],
    ].map(([x, y]) => vp.convertToViewportPoint(x!, y!));
    const xs = corners.map(p => p[0]!);
    const ys = corners.map(p => p[1]!);
    items.push({ str, start, end, x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) });
    text += str + (it.hasEOL ? '\n' : '');
  }
  return { n: page.pageNumber, w: round2(vp.width), h: round2(vp.height), text, items, content, spans };
}

/** Page text for a whole document, extracted once per page and cached. */
export class TextIndex {
  #pdf: PDFDocumentProxy;
  #pages = new Map<number, Promise<PageText>>();
  readonly extractor: string;

  constructor(pdf: PDFDocumentProxy, pdfjsVersion: string) {
    this.#pdf = pdf;
    this.extractor = `pdfjs-dist ${pdfjsVersion}`;
  }

  page(n: number): Promise<PageText> {
    let p = this.#pages.get(n);
    if (!p) {
      p = this.#pdf.getPage(n).then(extractPage);
      p.catch(() => this.#pages.delete(n));
      this.#pages.set(n, p);
    }
    return p;
  }

  /** text.json (§4). */
  async textFile(sha256: string): Promise<TextFile> {
    const pages: TextFile['pages'] = [];
    for (let n = 1; n <= this.#pdf.numPages; n++) {
      const p = await this.page(n);
      pages.push({ n, w: p.w, h: p.h, text: p.text });
    }
    return { format: 1, pdfSha256: sha256, extractor: this.extractor, pages };
  }
}

// Nearby text (PROTOCOL.md §9.4): the line, table row or boxed text under a note, so the agent knows what "this" means.
// Pure: works on a page's text and its text items' boxes, which pdf/textindex.ts builds from PDF.js.
import type { Anchor, Box, NoteContext } from '../protocol/types.ts';
import { LIMITS } from '../protocol/types.ts';

/** One PDF.js text item: its place in the page text and its box in points (top-left origin, after /Rotate). */
export interface TextItemBox {
  str: string;
  /** [start, end) of `str` in the page text (UTF-16). */
  start: number;
  end: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** A page's text (exactly text.json's `text`) and its items. `w` and `h` are in points. */
export interface PageItems {
  n: number;
  w: number;
  h: number;
  text: string;
  items: TextItemBox[];
}

const HIT_GROW = 2;
const NEAREST = 36;
const BAND = 0.6;
const CELL_GAP = 3;

export const NO_CONTEXT: NoteContext = { kind: 'none', text: '', start: 0, end: 0, before: '', after: '' };

const isBox = (a: Anchor): a is Box => 'w' in a;
const visible = (it: TextItemBox) => it.str.trim() !== '' && it.end > it.start;

/** The nearby text for a pin or a box at page fractions `anchor` (§9.4). */
export function nearbyText(page: PageItems, anchor: Anchor): NoteContext {
  const items = page.items.filter(visible);
  if (items.length === 0) return { ...NO_CONTEXT };
  if (isBox(anchor)) return boxContext(page, items, anchor);
  const px = anchor.x * page.w;
  const py = anchor.y * page.h;
  const hit = hitItem(items, px, py);
  if (!hit) return { ...NO_CONTEXT };

  const band = bandAround(items, hit);
  const row = rowCells(page, band);
  if (row) return withAround(page, { kind: 'row', text: row.text, start: row.start, end: row.end });

  // A sentence around the click: the character under it, then Intl.Segmenter on the page text with line breaks read as
  // spaces (same length, so offsets don't move).
  const frac = hit.x1 > hit.x0 ? Math.min(1, Math.max(0, (px - hit.x0) / (hit.x1 - hit.x0))) : 0;
  const at = Math.min(hit.end - 1, hit.start + Math.floor(frac * (hit.end - hit.start)));
  const [s, e] = sentenceAt(page.text, at);
  return withAround(page, { kind: 'sentence', text: page.text.slice(s, e), start: s, end: e });
}

function hitItem(items: TextItemBox[], px: number, py: number): TextItemBox | null {
  let best: TextItemBox | null = null;
  let bestArea = Infinity;
  for (const it of items) {
    if (px >= it.x0 - HIT_GROW && px <= it.x1 + HIT_GROW && py >= it.y0 - HIT_GROW && py <= it.y1 + HIT_GROW) {
      const area = (it.x1 - it.x0) * (it.y1 - it.y0);
      if (area < bestArea) { best = it; bestArea = area; }
    }
  }
  if (best) return best;
  let bestD = NEAREST;
  for (const it of items) {
    const dx = Math.max(it.x0 - px, 0, px - it.x1);
    const dy = Math.max(it.y0 - py, 0, py - it.y1);
    const d = Math.hypot(dx, dy);
    if (d <= bestD) { best = it; bestD = d; }
  }
  return best;
}

/** Items on the hit's line: vertical centre within 0.6 × the hit's height, and joined to the hit in the text order (so
 *  the other column of a two-column page isn't read as the next cell of a table). Sorted by x. */
function bandAround(items: TextItemBox[], hit: TextItemBox): TextItemBox[] {
  const cy = (hit.y0 + hit.y1) / 2;
  const tol = BAND * (hit.y1 - hit.y0);
  const band = items.filter(it => Math.abs((it.y0 + it.y1) / 2 - cy) <= tol).sort((a, b) => a.start - b.start);
  const k = band.indexOf(hit);
  let lo = k;
  let hi = k;
  const joined = (a: TextItemBox, b: TextItemBox) => b.start - a.end <= 2;
  while (lo > 0 && joined(band[lo - 1]!, band[lo]!)) lo--;
  while (hi < band.length - 1 && joined(band[hi]!, band[hi + 1]!)) hi++;
  return band.slice(lo, hi + 1).sort((a, b) => a.x0 - b.x0);
}

/** A table row when any gap on the line is wider than 3 × the median character width: cells joined by " | ". */
function rowCells(page: PageItems, band: TextItemBox[]): { text: string; start: number; end: number } | null {
  if (band.length < 2) return null;
  const widths = band.map(i => (i.x1 - i.x0) / Math.max(1, i.str.length)).sort((a, b) => a - b);
  const charW = widths[widths.length >> 1]!;
  const cells: [number, number][] = [];
  let wide = false;
  band.forEach((it, k) => {
    const gap = k === 0 ? 0 : it.x0 - band[k - 1]!.x1;
    if (k === 0 || gap > CELL_GAP * charW) {
      if (k > 0) wide = true;
      cells.push([it.start, it.end]);
    } else {
      const last = cells[cells.length - 1]!;
      last[0] = Math.min(last[0], it.start);
      last[1] = Math.max(last[1], it.end);
    }
  });
  if (!wide) return null;
  const text = cells.map(([s, e]) => page.text.slice(s, e).trim()).filter(Boolean).join(' | ');
  const start = Math.min(...band.map(i => i.start));
  const end = Math.max(...band.map(i => i.end));
  return { text: text.slice(0, noSplitEnd(text, LIMITS.sentenceContext)), start, end };
}

let sentenceSegmenter: Intl.Segmenter | null = null;
const typicalCache = new Map<string, number>();

/** The median length of a page's lines of 15 characters or more (0 when there are too few to tell). */
function typicalLine(text: string): number {
  let v = typicalCache.get(text);
  if (v === undefined) {
    const lens = text.split('\n').map(l => l.trim().length).filter(n => n >= 15).sort((a, b) => a - b);
    v = lens.length >= 3 ? lens[lens.length >> 1]! : 0;
    if (typicalCache.size > 50) typicalCache.clear();
    typicalCache.set(text, v);
  }
  return v;
}

/** The sentence holding offset `at`, trimmed, at most 300 characters (a window around `at` when longer). */
export function sentenceAt(text: string, at: number): [number, number] {
  sentenceSegmenter ??= new Intl.Segmenter(undefined, { granularity: 'sentence' });
  const flat = text.replace(/[\n\r\p{Zl}\p{Zp}]/gu, ' ');
  const seg = sentenceSegmenter.segment(flat).containing(Math.max(0, Math.min(at, flat.length - 1)));
  let s = seg ? seg.index : 0;
  let e = seg ? seg.index + seg.segment.length : flat.length;
  // PDF text has a line break after every line, so headings ("3. Who will benefit") run into the next sentence. A short
  // line with no closing punctuation, followed by a capital or a digit, ends a sentence too.
  const typical = typicalLine(text);
  if (typical > 0) {
    for (let p = text.indexOf('\n', s); p !== -1 && p < e; p = text.indexOf('\n', p + 1)) {
      const lineStart = text.lastIndexOf('\n', p - 1) + 1;
      const line = text.slice(Math.max(lineStart, s), p).trim();
      if (line.length === 0 || line.length >= 0.6 * typical || /[,;:\-]$/.test(line)) continue;
      if (!/^\s*[\p{Lu}\p{N}]/u.test(text.slice(p + 1, p + 3))) continue;
      if (at > p) s = p + 1;
      else { e = p; break; }
    }
  }
  while (s < e && /\s/.test(flat[s]!)) s++;
  while (e > s && /\s/.test(flat[e - 1]!)) e--;
  const max = LIMITS.sentenceContext;
  if (e - s > max) {
    // Keep a window around the click, cut at spaces where possible.
    let ws = Math.max(s, Math.min(at - (max >> 1), e - max));
    let we = Math.min(e, ws + max);
    const sp = flat.indexOf(' ', ws);
    if (ws > s && sp !== -1 && sp < at && sp + 1 < we) ws = sp + 1;
    const lp = flat.lastIndexOf(' ', we);
    if (we < e && lp > at && lp > ws) we = lp;
    s = ws;
    e = we;
    while (e > s && /\s/.test(flat[e - 1]!)) e--;
  }
  return [noSplitStart(text, s), noSplitEnd(text, e)];
}

function boxContext(page: PageItems, items: TextItemBox[], box: Box): NoteContext {
  const bx0 = box.x * page.w, by0 = box.y * page.h, bx1 = (box.x + box.w) * page.w, by1 = (box.y + box.h) * page.h;
  const inside = items.filter(it => {
    const cx = (it.x0 + it.x1) / 2, cy = (it.y0 + it.y1) / 2;
    return cx >= bx0 && cx <= bx1 && cy >= by0 && cy <= by1;
  });
  if (inside.length === 0) return { ...NO_CONTEXT, kind: 'box' };
  const start = Math.min(...inside.map(i => i.start));
  let end = Math.max(...inside.map(i => i.end));
  if (end - start > LIMITS.boxContext) end = noSplitEnd(page.text, start + LIMITS.boxContext);
  return withAround(page, { kind: 'box', text: page.text.slice(start, end), start, end });
}

function withAround(page: PageItems, c: Omit<NoteContext, 'before' | 'after'>): NoteContext {
  const n = LIMITS.contextAround;
  const b0 = noSplitStart(page.text, Math.max(0, c.start - n));
  const a1 = noSplitEnd(page.text, Math.min(page.text.length, c.end + n));
  return { ...c, before: page.text.slice(b0, c.start), after: page.text.slice(c.end, a1) };
}

const isLow = (s: string, i: number) => { const c = s.charCodeAt(i); return c >= 0xdc00 && c <= 0xdfff; };
/** Moves a start offset forward off the second half of a surrogate pair. */
function noSplitStart(s: string, i: number): number { return i > 0 && i < s.length && isLow(s, i) ? i + 1 : i; }
/** Moves an end offset back off the middle of a surrogate pair. */
function noSplitEnd(s: string, i: number): number { return i > 0 && i < s.length && isLow(s, i) ? i - 1 : i; }

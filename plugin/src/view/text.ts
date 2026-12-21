// The words on a PDF page, and where each one sits, so an edit's "find" text can be located and boxed.

export interface Item {
  str: string;
  x: number; // left of the text, PDF units
  y: number; // baseline, PDF units
  w: number; // width, PDF units
  h: number; // font size, PDF units
  eol: boolean;
  family: string; // 'serif' | 'sans-serif' | 'monospace'
}

export interface PageText {
  items: Item[];
  /** The page's text with single spaces, for people and for read_page. */
  display: string;
  /** For each character of display: which item and which character in it (-1 for a space that Heresay added). */
  map: { item: number; idx: number }[];
}

/** A box on the page in PDF units: left, bottom, right, top. */
export type Box = [number, number, number, number];

export interface Match {
  start: number; // index into display
  end: number; // exclusive
}

const LIGATURES: Record<string, string> = { 'ﬀ': 'ff', 'ﬁ': 'fi', 'ﬂ': 'fl', 'ﬃ': 'ffi', 'ﬄ': 'ffl', 'ﬅ': 'st', 'ﬆ': 'st' };

/** One character as Heresay compares it: same letters, straight quotes, plain dashes. */
function fold(ch: string): string {
  if (LIGATURES[ch]) return LIGATURES[ch]!;
  switch (ch) {
    case '‘': case '’': case '‚': case '′': return "'";
    case '“': case '”': case '„': case '″': return '"';
    case '–': case '—': case '‑': case '‐': case '−': return '-';
    case '…': return '...';
    case '\u00ad': return '';
    default: return ch;
  }
}

export function buildPageText(items: Item[]): PageText {
  let display = '';
  const map: PageText['map'] = [];
  const space = () => {
    if (display.length && display[display.length - 1] !== ' ') { display += ' '; map.push({ item: -1, idx: -1 }); }
  };
  let prev: Item | undefined;
  items.forEach((it, i) => {
    if (prev && it.str && !prev.eol) {
      const sameLine = Math.abs(it.y - prev.y) < Math.max(it.h, prev.h) * 0.5;
      const gap = it.x - (prev.x + prev.w);
      if (!sameLine || gap > Math.max(it.h, 1) * 0.15) space();
    }
    for (let k = 0; k < it.str.length; k++) {
      const ch = it.str[k]!;
      if (/\s/.test(ch)) { space(); continue; }
      display += ch;
      map.push({ item: i, idx: k });
    }
    if (it.eol) space();
    if (it.str) prev = it;
  });
  return { items, display: display.trim() === display ? display : display.replace(/ $/, ''), map };
}

/** Text with no spaces, folded for comparison, and where each of its characters came from in display. */
function squash(display: string, dropLineHyphens: boolean, lower: boolean): { s: string; from: number[] } {
  let s = '';
  const from: number[] = [];
  for (let i = 0; i < display.length; i++) {
    const ch = display[i]!;
    if (ch === ' ') continue;
    if (dropLineHyphens && (ch === '-' || ch === '\u00ad') && display[i + 1] === ' ') continue;
    let f = fold(ch);
    if (lower) f = f.toLowerCase();
    for (const c of f) { s += c; from.push(i); }
  }
  return { s, from };
}

function squashNeedle(t: string, lower: boolean): string {
  let s = '';
  for (const ch of t) {
    if (/\s/.test(ch)) continue;
    const f = fold(ch);
    s += lower ? f.toLowerCase() : f;
  }
  return s;
}

/** Every place on the page where `find` appears, ignoring spacing, quote styles and line-end hyphens. */
export function findAll(page: PageText, find: string): Match[] {
  for (const lower of [false, true]) {
    const needle = squashNeedle(find, lower);
    if (!needle) return [];
    for (const dropHyphens of [false, true]) {
      const { s, from } = squash(page.display, dropHyphens, lower);
      const out: Match[] = [];
      let at = s.indexOf(needle);
      while (at !== -1) {
        out.push({ start: from[at]!, end: from[at + needle.length - 1]! + 1 });
        at = s.indexOf(needle, at + 1);
      }
      if (out.length) return out;
    }
  }
  return [];
}

/** The boxes, one per line, that cover display[start, end). */
/** How wide a piece of text is, in any unit, for the font family given. Set by the screen; even widths if not. */
let measure: (text: string, family: string) => number = (t) => t.length;
export function setMeasure(fn: (text: string, family: string) => number): void { measure = fn; }

/** How far along an item its k-th character starts, from 0 to 1. */
function along(it: Item, k: number): number {
  if (k <= 0) return 0;
  if (k >= it.str.length) return 1;
  const all = measure(it.str, it.family);
  return all > 0 ? measure(it.str.slice(0, k), it.family) / all : k / it.str.length;
}

export function boxesFor(page: PageText, m: Match): { boxes: Box[]; size: number; family: string } {
  const spans = new Map<number, [number, number]>();
  for (let i = m.start; i < m.end; i++) {
    const p = page.map[i];
    if (!p || p.item < 0) continue;
    const s = spans.get(p.item);
    if (!s) spans.set(p.item, [p.idx, p.idx]);
    else { s[0] = Math.min(s[0], p.idx); s[1] = Math.max(s[1], p.idx); }
  }
  const raw: { box: Box; y: number; h: number; family: string }[] = [];
  for (const [i, [a, b]] of spans) {
    const it = page.items[i]!;
    const x0 = it.x + it.w * along(it, a);
    const x1 = it.x + it.w * along(it, b + 1);
    raw.push({ box: [x0, it.y - it.h * 0.25, x1, it.y + it.h * 0.85], y: it.y, h: it.h, family: it.family });
  }
  // Join the pieces that share a line.
  const lines: { box: Box; y: number; h: number }[] = [];
  for (const r of raw) {
    const line = lines.find((l) => Math.abs(l.y - r.y) < Math.max(l.h, r.h) * 0.5);
    if (line) {
      line.box = [Math.min(line.box[0], r.box[0]), Math.min(line.box[1], r.box[1]), Math.max(line.box[2], r.box[2]), Math.max(line.box[3], r.box[3])];
      line.h = Math.max(line.h, r.h);
    } else {
      lines.push({ box: [...r.box] as Box, y: r.y, h: r.h });
    }
  }
  lines.sort((p, q) => q.y - p.y); // top line first (PDF y grows upwards)
  const size = raw.length ? raw.reduce((t, r) => t + r.h, 0) / raw.length : 10;
  const families = raw.map((r) => r.family);
  const family = families.sort((p, q) => families.filter((f) => f === q).length - families.filter((f) => f === p).length)[0] ?? 'sans-serif';
  return { boxes: lines.map((l) => l.box), size, family };
}

/** The display index nearest to a point on the page (PDF units). */
export function nearestIndex(page: PageText, x: number, y: number): number {
  let best = -1;
  let bestD = Infinity;
  page.items.forEach((it, i) => {
    if (!it.str.trim()) return;
    const dx = x < it.x ? it.x - x : x > it.x + it.w ? x - (it.x + it.w) : 0;
    const top = it.y + it.h * 0.85;
    const bottom = it.y - it.h * 0.25;
    const dy = y < bottom ? bottom - y : y > top ? y - top : 0;
    const d = dx * dx + dy * dy * 4; // a line above or below is further away than a word beside
    if (d < bestD) { bestD = d; best = i; }
  });
  if (best < 0) return -1;
  const it = page.items[best]!;
  const frac = it.w > 0 ? Math.min(Math.max((x - it.x) / it.w, 0), 1) : 0;
  const k = Math.floor(frac * Math.max(it.str.length - 1, 0));
  const idx = page.map.findIndex((p) => p.item === best && p.idx >= k);
  return idx >= 0 ? idx : page.map.findIndex((p) => p.item === best);
}

/** The whole line of text at a display index (the pieces of one line that sit close together). */
export function lineAt(page: PageText, at: number): string {
  const p = page.map[at];
  if (!p || p.item < 0) return '';
  const it = page.items[p.item]!;
  const same = page.items
    .filter((o) => o.str.trim() && Math.abs(o.y - it.y) < Math.max(o.h, it.h) * 0.5)
    .sort((a, b) => a.x - b.x);
  // Keep only the run of pieces around the clicked one, so a second column isn't joined on.
  let i = same.indexOf(it);
  if (i < 0) return it.str.trim();
  let a = i;
  while (a > 0 && same[a]!.x - (same[a - 1]!.x + same[a - 1]!.w) < it.h * 2.5) a--;
  let b = i;
  while (b < same.length - 1 && same[b + 1]!.x - (same[b]!.x + same[b]!.w) < it.h * 2.5) b++;
  return same.slice(a, b + 1).map((o) => o.str).join(' ').replace(/\s+/g, ' ').trim();
}

/** The words around a display index: the sentence when it's short, else about `max` characters, cut at whole words. */
export function contextAround(page: PageText, at: number, max = 320): string {
  const t = page.display;
  if (at < 0 || !t) return '';
  const isEnd = (i: number) => /[.!?]/.test(t[i] ?? '') && (t[i + 1] === ' ' || i + 1 >= t.length);
  let a = at;
  while (a > 0 && at - a < max / 2 && !isEnd(a - 1)) a--;
  let b = at;
  while (b < t.length && b - a < max && !isEnd(b)) b++;
  if (b < t.length) b++;
  const cutStart = a > 0 && !isEnd(a - 1);
  const cutEnd = b < t.length && !isEnd(b - 1);
  if (cutStart) { const sp = t.indexOf(' ', a); if (sp > 0 && sp < at) a = sp + 1; }
  if (cutEnd) { const sp = t.lastIndexOf(' ', b); if (sp > at) b = sp; }
  let out = t.slice(a, b).trim();
  if (cutStart) out = '…' + out;
  if (cutEnd) out += '…';
  return out;
}

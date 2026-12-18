// Finding a quote on a page (PROTOCOL.md §9.2, protocol/vectors/anchor.json), and mapping offsets inside a found quote
// to offsets in the page text (for drawing the word diff on the page).
import type { DiffHunk, QuoteResult } from '../protocol/types.ts';
import { LIMITS } from '../protocol/types.ts';
import { codePoints, tier1, tier2, type Normalized } from './normalize.ts';

/** A page's text with both tiers, built once and reused. */
export interface PageIndex {
  raw: string;
  t1: Normalized;
  readonly t2: Normalized;
}

const cache = new Map<string, PageIndex>();
const CACHE_MAX = 600;

/** The normalised forms of a page's text, cached (a 200-page document twice fits). */
export function indexPage(raw: string): PageIndex {
  const hit = cache.get(raw);
  if (hit) {
    cache.delete(raw);
    cache.set(raw, hit);
    return hit;
  }
  let t2: Normalized | null = null;
  const idx: PageIndex = { raw, t1: tier1(raw), get t2() { return (t2 ??= tier2(raw)); } };
  cache.set(raw, idx);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  return idx;
}

/** Every position of `needle` in `hay`, overlapping matches included. */
function positions(hay: string, needle: string): number[] {
  const out: number[] = [];
  if (!needle) return out;
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + 1)) out.push(i);
  return out;
}

export interface Matches {
  tier: 1 | 2;
  /** Source ranges [start, end) in the page text. */
  ranges: [number, number][];
  /** Normalised start of each match, in the tier's text. */
  at: number[];
  /** The quote's normalised length in that tier. */
  length: number;
}

/** Tier 1 matches, or tier 2 when tier 1 finds none (steps 1–2 of §9.2). Null when neither finds anything. */
export function findAll(page: PageIndex | string, quote: string): Matches | null {
  const p = typeof page === 'string' ? indexPage(page) : page;
  const q1 = tier1(quote).text;
  const at1 = positions(p.t1.text, q1);
  if (at1.length > 0) return toMatches(1, p.t1, at1, q1.length);
  const q2 = tier2(quote).text;
  const at2 = positions(p.t2.text, q2);
  if (at2.length > 0) return toMatches(2, p.t2, at2, q2.length);
  return null;
}

function toMatches(tier: 1 | 2, n: Normalized, at: number[], length: number): Matches {
  return { tier, at, length, ranges: at.map(a => [n.rawStart[a]!, n.rawEnd[a + length - 1]!] as [number, number]) };
}

/** True when the quote is long enough to look for (3 code points after tier 1). */
export const quoteLongEnough = (quote: string): boolean => codePoints(tier1(quote).text) >= LIMITS.quoteMinCodePoints;

/**
 * Finds `quote` on page `page` (1-based) of `pages` (§9.2). `hint` is the note's context [start, end) on that page, or
 * null. Returns the vectors' QuoteResult.
 */
export function findQuote(pages: readonly (string | PageIndex)[], page: number, quote: string, hint: readonly [number, number] | null): QuoteResult {
  if (!quoteLongEnough(quote)) return { result: 'QUOTE_TOO_SHORT' };
  const here = pages[page - 1];
  const m = here === undefined ? null : findAll(here, quote);
  if (!m) {
    const otherPages: number[] = [];
    pages.forEach((p, i) => { if (i !== page - 1 && findAll(p, quote)) otherPages.push(i + 1); });
    return { result: 'QUOTE_NOT_FOUND', otherPages };
  }
  const pick = settle(m.ranges, hint);
  if (pick !== null) return { result: 'found', tier: m.tier, start: m.ranges[pick]![0], end: m.ranges[pick]![1] };
  return { result: 'QUOTE_AMBIGUOUS', tier: m.tier, matches: m.ranges.map(r => [r[0], r[1]]) };
}

/** Steps 2–3 of §9.2: the one match, or the one wholly inside the hint. */
function settle(ranges: [number, number][], hint: readonly [number, number] | null): number | null {
  if (ranges.length === 1) return 0;
  if (!hint) return null;
  const inside = ranges.map((r, i) => (hint[0] <= r[0] && r[1] <= hint[1] ? i : -1)).filter(i => i >= 0);
  return inside.length === 1 ? inside[0]! : null;
}

/** Where a quote lands for drawing: the settled match, or the first one (flagged) when the hint doesn't settle it. */
export interface Placed {
  start: number;
  end: number;
  ambiguous: boolean;
  /** For mapping offsets inside the quote to the page (see quoteToPage). */
  tier: 1 | 2;
  normStart: number;
}

export function placeQuote(page: PageIndex | string, quote: string, hint: readonly [number, number] | null): Placed | null {
  if (!quoteLongEnough(quote)) return null;
  const m = findAll(page, quote);
  if (!m) return null;
  const pick = settle(m.ranges, hint);
  const k = pick ?? 0;
  return { start: m.ranges[k]![0], end: m.ranges[k]![1], ambiguous: pick === null, tier: m.tier, normStart: m.at[k]! };
}

/**
 * Maps word-diff hunks (offsets in the quote) to offsets in the page text, through the normalised match: the quote's
 * normalised text equals the page's at `placed.normStart`, character for character. A struck range that holds no
 * normalised character (only spaces or, at tier 2, only punctuation) becomes a caret.
 */
export function quoteToPage(page: PageIndex | string, quote: string, placed: Placed, hunks: readonly DiffHunk[]): DiffHunk[] {
  const p = typeof page === 'string' ? indexPage(page) : page;
  const pn = placed.tier === 1 ? p.t1 : p.t2;
  const qn = placed.tier === 1 ? tier1(quote) : tier2(quote);
  const len = qn.text.length;
  const caretAt = (q: number): number => {
    // The first normalised quote character at or after source offset q.
    let i = 0;
    while (i < len && qn.rawStart[i]! < q) i++;
    if (i < len) return pn.rawStart[placed.normStart + i]!;
    return len > 0 ? pn.rawEnd[placed.normStart + len - 1]! : placed.end;
  };
  return hunks.map(h => {
    let i = -1;
    let j = -1;
    for (let k = 0; k < len; k++) {
      if (qn.rawStart[k]! >= h.start && qn.rawEnd[k]! <= h.end) {
        if (i < 0) i = k;
        j = k;
      }
    }
    if (i < 0 || h.start === h.end) {
      const at = caretAt(h.start);
      return { start: at, end: at, insert: h.insert };
    }
    return { start: pn.rawStart[placed.normStart + i]!, end: pn.rawEnd[placed.normStart + j]!, insert: h.insert };
  });
}

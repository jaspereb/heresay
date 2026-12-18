// Text normalisation for finding quotes (PROTOCOL.md §9.1, protocol/vectors/normalize.json).
// Every UTF-16 code unit of the output remembers the source range [start, end) of the grapheme cluster it came from,
// so a match in normalised text maps back to the page text.

export interface Normalized {
  text: string;
  /** For each code unit of `text`: the start of its source range. */
  rawStart: number[];
  /** For each code unit of `text`: the end of its source range. */
  rawEnd: number[];
}

/** One processed cluster (or one collapsed whitespace run) of tier-1 text. */
interface Unit { s: string; start: number; end: number }

const QUOTE1 = /[\u2018\u2019\u201A\u201B\u2032]/g;
const QUOTE2 = /[\u201C\u201D\u201E\u201F\u2033]/g;
const DASH = /[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g;
const DROP = /[\u00AD\u200B-\u200D\u2060\uFEFF]/g;
const LETTER_FIRST = /^\p{L}/u;
const WHITE = /^\p{White_Space}$/u;
const KEEP2 = /[\p{L}\p{N}]/u;

let graphemes: Intl.Segmenter | null = null;

function units1(src: string): Unit[] {
  graphemes ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  // Steps 1–3, per cluster: NFKC, then the quote and dash map, then the drop set.
  const raw: Unit[] = [];
  for (const { segment, index } of graphemes.segment(src)) {
    const s = segment.normalize('NFKC').replace(QUOTE1, "'").replace(QUOTE2, '"').replace(DASH, '-').replace(DROP, '');
    if (s !== '') raw.push({ s, start: index, end: index + segment.length });
  }
  // Step 4: a line-end hyphen between letters goes, with its newline.
  const joined: Unit[] = [];
  for (let i = 0; i < raw.length; i++) {
    const u = raw[i]!;
    if (u.s === '-' && raw[i + 1]?.s === '\n' && i > 0 && LETTER_FIRST.test(raw[i - 1]!.s) && LETTER_FIRST.test(raw[i + 2]?.s ?? '')) {
      i++;
      continue;
    }
    joined.push(u);
  }
  // Step 5, per code point: each whitespace run becomes one space mapped to the whole run; both ends are trimmed.
  const out: Unit[] = [];
  let run: { start: number; end: number } | null = null;
  const flush = () => {
    if (run && out.length > 0) out.push({ s: ' ', start: run.start, end: run.end });
    run = null;
  };
  for (const u of joined) {
    let buf = '';
    for (const cp of u.s) {
      if (WHITE.test(cp)) {
        if (buf) { out.push({ s: buf, start: u.start, end: u.end }); buf = ''; }
        if (run) run.end = u.end; else run = { start: u.start, end: u.end };
      } else {
        if (run) flush();
        buf += cp;
      }
    }
    if (buf) out.push({ s: buf, start: u.start, end: u.end });
  }
  // A trailing run is dropped (trim); a leading one never got in because `out` was empty.
  return out;
}

function build(units: Unit[]): Normalized {
  let text = '';
  const rawStart: number[] = [];
  const rawEnd: number[] = [];
  for (const u of units) {
    text += u.s;
    for (let k = 0; k < u.s.length; k++) { rawStart.push(u.start); rawEnd.push(u.end); }
  }
  return { text, rawStart, rawEnd };
}

/** Tier 1: NFKC, straight quotes, hyphens, invisibles dropped, line-end hyphens rejoined, whitespace collapsed. */
export function tier1(src: string): Normalized {
  return build(units1(src));
}

/** Tier 2: tier 1, each cluster lowercased with the default mapping, keeping only letters and digits. */
export function tier2(src: string): Normalized {
  const out: Unit[] = [];
  for (const u of units1(src)) {
    let s = '';
    for (const cp of u.s.toLowerCase()) if (KEEP2.test(cp)) s += cp;
    if (s) out.push({ s, start: u.start, end: u.end });
  }
  return build(out);
}

export function normalize(src: string, tier: 1 | 2): Normalized {
  return tier === 1 ? tier1(src) : tier2(src);
}

/** Maps a match [a, b) in normalised text back to the source: start of a's cluster to the end of (b − 1)'s. */
export function mapBack(n: Normalized, a: number, b: number): [number, number] {
  if (b <= a) {
    const at = a < n.rawStart.length ? n.rawStart[a]! : (n.rawEnd[n.rawEnd.length - 1] ?? 0);
    return [at, at];
  }
  return [n.rawStart[a]!, n.rawEnd[b - 1]!];
}

/** The number of code points in a string. */
export const codePoints = (s: string): number => {
  let n = 0;
  for (const _ of s) n++;
  return n;
};

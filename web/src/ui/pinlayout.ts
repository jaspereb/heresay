// Where a pin note's parts go (SPEC §4.2 as revised by the design review, D1): the number in the page margin beside
// the clicked line, 6 px outside the text, and a short mark under the line with a notch at the exact spot. Pure: page
// fractions and pixel sizes in, CSS positions out (percentages of the page plus pixels, so they hold at any zoom).
import type { Box, Point } from '../protocol/types.ts';

/** Head: an 18 px number in a 24 px target, 6 px outside the text; heads that would touch stack outwards. */
export const HEAD = 18, HIT = 24, OUTSIDE = 6, STACK = 22;
/** Mark: 14 × 2 px, 2 px under the line (less when the next line is closer), with a notch up to the line at the click. */
export const MARK_W = 14, MARK_H = 2, MARK_GAP = 2;
/** How far (px) a click may be above or below a line, or past either end of it, and still be on it. */
export const ON_LINE = 3, PAST_END = HIT;
/** Flag (no room in either margin): a 16 px number standing on the line, its corner at the click. */
export const FLAG = 16;

export interface PinInput {
  id: string;
  at: Point;
  /** The rectangles of the note's own nearby text (its sentence or table row), one per line; may be empty. */
  own: Box[];
}

interface Css { left: string; top: string }
export type PinPlan =
  | { kind: 'tear'; headBox: Box }
  | {
    kind: 'margin' | 'flag';
    side: 'l' | 'r' | null;
    /** The 24 px button's top-left corner. */
    head: Css;
    /** The visible number, page fractions at this size. */
    headBox: Box;
    mark: Css & { bar: number; notch: number };
    markBox: Box;
    link: (Css & { width: string }) | null;
  };

const pct = (f: number) => `${(f * 100).toFixed(4)}%`;
const calc = (f: number, px: number) => (Math.abs(px) < 0.005 ? pct(f) : `calc(${pct(f)} ${px < 0 ? '-' : '+'} ${Math.abs(+px.toFixed(2))}px)`);

/** Lays out the pin notes of one page whose size on screen is `W` × `H` px. `lines` are the page's lines of text. */
export function layoutPage(pins: PinInput[], lines: Box[], W: number, H: number): Map<string, PinPlan> {
  const out = new Map<string, PinPlan>();
  const tear = (p: PinInput): PinPlan => ({ kind: 'tear', headBox: { x: p.at.x - HIT / W, y: p.at.y - HIT / H, w: HIT / W, h: HIT / H } });
  const textLines = lines.filter((r) => r.w > 0 && r.h > 0);
  if (!textLines.length || !W || !H) { for (const p of pins) out.set(p.id, tear(p)); return out; }
  const blockL = Math.min(...textLines.map((r) => r.x));
  const blockR = Math.max(...textLines.map((r) => r.x + r.w));
  const room = { l: blockL * W, r: (1 - blockR) * W };
  const placed: Record<'l' | 'r', { k: number; top: number; bottom: number }[]> = { l: [], r: [] };

  const lineAt = (rs: Box[], at: Point): Box | null => {
    const x = at.x * W, y = at.y * H;
    let best: Box | null = null, bestD = Infinity;
    for (const r of rs) {
      const l = r.x * W, rt = (r.x + r.w) * W, t = r.y * H, b = (r.y + r.h) * H;
      if (x < l - PAST_END || x > rt + PAST_END || y < t - ON_LINE || y > b + ON_LINE) continue;
      const d = Math.abs(y - (t + b) / 2);
      if (d < bestD) { best = r; bestD = d; }
    }
    return best;
  };

  const order = [...pins].sort((a, b) => a.at.y - b.at.y || a.at.x - b.at.x);
  for (const p of order) {
    const line = lineAt(p.own, p.at) ?? lineAt(textLines, p.at);
    if (!line) { out.set(p.id, tear(p)); continue; }
    const ax = p.at.x * W;
    const top = line.y * H, bottom = (line.y + line.h) * H;
    // The next line down under the mark: the mark sits in the gap and never touches its letters.
    let nextTop = Infinity;
    for (const r of textLines) {
      const t = r.y * H;
      if (t <= (top + bottom) / 2 || r.x * W > ax + MARK_W / 2 || (r.x + r.w) * W < ax - MARK_W / 2) continue;
      nextTop = Math.min(nextTop, t);
    }
    const gap = nextTop - bottom;
    let bar = MARK_H, offset = MARK_GAP;
    if (gap < 2 * MARK_GAP + MARK_H) {
      bar = gap >= 2.5 ? MARK_H : 1.5;
      offset = Math.min(MARK_GAP, Math.max(0.5, (gap - bar) / 2));
    }
    const mark = { left: calc(p.at.x, -MARK_W / 2), top: calc(line.y + line.h, offset), bar, notch: offset };
    const markBox: Box = { x: p.at.x - MARK_W / 2 / W, y: line.y + line.h, w: MARK_W / W, h: (offset + bar) / H };
    // The number's sharp corner meets the link, level with the mark.
    const linkY = bottom + offset + bar / 2;
    const bodyTop = linkY + 1 - HEAD;

    const want: 'l' | 'r' = p.at.x < (blockL + blockR) / 2 ? 'l' : 'r';
    let side: 'l' | 'r' | null = null, k = 0;
    for (const s of [want, want === 'l' ? 'r' : 'l'] as const) {
      let kk = 0;
      while (placed[s].some((q) => q.k === kk && bodyTop < q.bottom + 2 && bodyTop + HEAD > q.top - 2)) kk++;
      if (room[s] >= OUTSIDE + HEAD + kk * STACK) { side = s; k = kk; break; }
    }

    if (!side) {
      // No room beside the text: a small flag standing on the line, its corner at the click.
      const bodyLeft = ax - 1, bodyBottom = top - 2;
      out.set(p.id, {
        kind: 'flag', side: null,
        head: { left: calc(p.at.x, -1), top: calc(line.y, -2 - HIT) },
        headBox: { x: bodyLeft / W, y: (bodyBottom - FLAG) / H, w: FLAG / W, h: FLAG / H },
        mark, markBox, link: null,
      });
      continue;
    }
    placed[side].push({ k, top: bodyTop, bottom: bodyTop + HEAD });
    const out6 = OUTSIDE + k * STACK;
    const bodyLeft = side === 'l' ? blockL * W - out6 - HEAD : blockR * W + out6;
    const head = {
      left: side === 'l' ? calc(blockL, -(out6 + HEAD + (HIT - HEAD) / 2)) : calc(blockR, out6 - (HIT - HEAD) / 2),
      top: calc(line.y + line.h, offset + bar / 2 + 1 - HEAD - (HIT - HEAD) / 2),
    };
    const linkTop = calc(line.y + line.h, offset + bar / 2 - 0.5);
    let link: (Css & { width: string }) | null = null;
    if (side === 'l' && ax - MARK_W / 2 > bodyLeft + HEAD) {
      link = { left: calc(blockL, -out6), top: linkTop, width: calc(p.at.x - blockL, out6 - MARK_W / 2) };
    } else if (side === 'r' && ax + MARK_W / 2 < bodyLeft) {
      link = { left: calc(p.at.x, MARK_W / 2), top: linkTop, width: calc(blockR - p.at.x, out6 - MARK_W / 2) };
    }
    out.set(p.id, {
      kind: 'margin', side, head,
      headBox: { x: bodyLeft / W, y: bodyTop / H, w: HEAD / W, h: HEAD / H },
      mark, markBox, link,
    });
  }
  return out;
}

// Joining the rectangles a DOM Range gives for some text into one rectangle per line, for redlines.

/** Joins rectangles into one per line: rectangles that overlap vertically by more than half the smaller one's height
 *  are on one line, and pieces of a line join when the gap between them is under 1.5 line heights (so a line in
 *  another column, or another table cell far along the row, stays separate). Order doesn't matter: letter-spaced
 *  text arrives one letter at a time, in any order. */
export interface Edges { l: number; t: number; r: number; b: number }
export function mergeLines(rects: readonly Edges[]): Edges[] {
  const rows: Edges[][] = [];
  const box = (rs: Edges[]) => ({ t: Math.min(...rs.map(r => r.t)), b: Math.max(...rs.map(r => r.b)) });
  for (const r of [...rects].sort((a, b) => (a.t + a.b) - (b.t + b.b))) {
    const row = rows[rows.length - 1];
    const rb = row ? box(row) : null;
    if (row && rb && Math.min(rb.b, r.b) - Math.max(rb.t, r.t) > 0.5 * Math.min(rb.b - rb.t, r.b - r.t)) row.push(r);
    else rows.push([r]);
  }
  const out: Edges[] = [];
  for (const row of rows) {
    const h = box(row).b - box(row).t;
    let cur: Edges | null = null;
    for (const r of row.sort((a, b) => a.l - b.l)) {
      if (cur && r.l <= cur.r + 1.5 * h) {
        cur.r = Math.max(cur.r, r.r); cur.t = Math.min(cur.t, r.t); cur.b = Math.max(cur.b, r.b);
      } else {
        cur = { ...r };
        out.push(cur);
      }
    }
  }
  return out.sort((a, b) => a.t - b.t || a.l - b.l);
}

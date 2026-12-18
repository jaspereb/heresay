// The word diff between a change's quote and its replacement (PROTOCOL.md §9.3, protocol/vectors/diff.json).
import type { DiffHunk } from '../protocol/types.ts';

interface Token { s: string; start: number; end: number }

const WHITE = /\p{White_Space}/u;
const WORD = /[\p{L}\p{M}\p{N}]/u;

function isCjk(cp: number): boolean {
  return (cp >= 0x3040 && cp <= 0x30ff) || (cp >= 0x31f0 && cp <= 0x31ff) || (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xff66 && cp <= 0xff9f) ||
    (cp >= 0x20000 && cp <= 0x3ffff);
}

type Kind = 'space' | 'word' | 'alone';

/** Tokens over code points: whitespace runs, runs of letters, marks and digits (each CJK character alone), and every
 *  other code point alone. */
export function tokenize(text: string): Token[] {
  const out: Token[] = [];
  let cur: (Token & { kind: Kind }) | null = null;
  let at = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    const kind: Kind = WHITE.test(ch) ? 'space' : WORD.test(ch) && !isCjk(cp) ? 'word' : 'alone';
    if (cur && kind !== 'alone' && cur.kind === kind) {
      cur.s += ch;
      cur.end += ch.length;
    } else {
      if (cur) out.push({ s: cur.s, start: cur.start, end: cur.end });
      cur = { s: ch, start: at, end: at + ch.length, kind };
    }
    at += ch.length;
  }
  if (cur) out.push({ s: cur.s, start: cur.start, end: cur.end });
  return out;
}

type Op = { op: 'keep'; a: Token; b: Token } | { op: 'del'; a: Token } | { op: 'ins'; b: Token; at: number };

/** Hunks that turn `oldText` into `newText`: strike old [start, end), show `insert` after it. */
export function wordDiff(oldText: string, newText: string): DiffHunk[] {
  const a = tokenize(oldText);
  const b = tokenize(newText);
  const n = a.length;
  const m = b.length;
  // L[i][j]: LCS length of a[i..] and b[j..], row-major in one typed array.
  const W = m + 1;
  const big = Math.max(n, m) >= 0xffff;
  const L = big ? new Uint32Array((n + 1) * W) : new Uint16Array((n + 1) * W);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      L[i * W + j] = a[i]!.s === b[j]!.s ? L[(i + 1) * W + j + 1]! + 1 : Math.max(L[(i + 1) * W + j]!, L[i * W + j + 1]!);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i]!.s === b[j]!.s) { ops.push({ op: 'keep', a: a[i]!, b: b[j]! }); i++; j++; }
    else if (i < n && (j >= m || L[(i + 1) * W + j]! >= L[i * W + j + 1]!)) { ops.push({ op: 'del', a: a[i]! }); i++; }
    else { ops.push({ op: 'ins', b: b[j]!, at: i < n ? a[i]!.start : oldText.length }); j++; }
  }

  // Group edits into hunks; a run of kept whitespace between two edits joins them.
  const hunks: DiffHunk[] = [];
  let k = 0;
  while (k < ops.length) {
    if (ops[k]!.op === 'keep') { k++; continue; }
    let start = -1;
    let end = -1;
    let insert = '';
    let pos = -1;
    let last = k;
    for (let t = k; t < ops.length; t++) {
      const o = ops[t]!;
      if (o.op === 'keep') {
        // Look ahead: only whitespace kept, then another edit?
        let u = t;
        while (u < ops.length && ops[u]!.op === 'keep' && WHITE.test((ops[u] as { a: Token }).a.s)) u++;
        if (u > t && u < ops.length && ops[u]!.op !== 'keep') {
          for (let v = t; v < u; v++) {
            const kept = ops[v] as { a: Token; b: Token };
            if (start < 0) start = kept.a.start;
            end = kept.a.end;
            insert += kept.b.s;
          }
          t = u - 1;
          continue;
        }
        break;
      }
      if (o.op === 'del') {
        if (start < 0) start = o.a.start;
        end = o.a.end;
      } else {
        if (pos < 0) pos = o.at;
        insert += o.b.s;
      }
      last = t;
    }
    if (start < 0) { start = pos; end = pos; }
    hunks.push({ start, end, insert });
    k = last + 1;
  }
  return hunks;
}

/** Applies hunks to the old text (for tests and the sidebar's "after" text). */
export function applyHunks(oldText: string, hunks: readonly DiffHunk[]): string {
  let out = '';
  let at = 0;
  for (const h of hunks) { out += oldText.slice(at, h.start) + h.insert; at = h.end; }
  return out + oldText.slice(at);
}

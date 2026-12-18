// Starting the next round (PROTOCOL.md §7): which notes carry over, moving them to their text on the new PDF, their
// earlier threads, and the Check list.
import type {
  Anchor, AgentFile, Box, Change, CheckItem, EarlierItem, Message, Note, NotesFile, Point, TextFile,
} from '../protocol/types.ts';
import { CARRIED_STATUSES, LIMITS, isQuoteChange } from '../protocol/types.ts';
import { findAll, indexPage } from './anchor.ts';
import { tier2 } from './normalize.ts';
import { nearbyText, NO_CONTEXT, type PageItems } from './nearby.ts';
import { indexAgent, noteStatus, type AgentIndex } from './status.ts';

/** What preparing a round needs from a PDF. */
export interface RoundDoc {
  readonly pageCount: number;
  pageItems(page: number): Promise<PageItems>;
}

const clip = (s: string) => (s.length > LIMITS.text ? s.slice(0, LIMITS.text - 1) + '…' : s);

/** The thread of a note, oldest first, as `earlier` items (§3): replies, then the agent's items per rev. */
export function threadAsEarlier(note: Note, round: number, idx: AgentIndex, decisions: NotesFile['decisions']): EarlierItem[] {
  type Row = { rev: number; order: number; item: EarlierItem };
  const rows: Row[] = [];
  note.replies.forEach((r, k) => rows.push({ rev: r.rev, order: k, item: { round, from: 'you', text: clip(r.text) } }));
  (idx.changes.get(note.id) ?? []).forEach((c, k) => rows.push({ rev: c.rev, order: 1000 + k, item: { round, from: 'agent', kind: 'change', text: clip(changeText(c, decisions[c.id]?.verdict ?? null)) } }));
  (idx.messages.get(note.id) ?? []).forEach((m: Message, k) => rows.push({ rev: m.rev, order: 100_000 + k, item: { round, from: 'agent', kind: m.kind, text: clip(m.text) } }));
  rows.sort((a, b) => a.rev - b.rev || a.order - b.order);
  return rows.map(r => r.item);
}

/** A change as one line of text, e.g. `Replace "12 March" with "14 March" (accepted)`. */
export function changeText(c: Change, verdict: 'accepted' | 'rejected' | null): string {
  const v = verdict ?? 'not decided';
  if (isQuoteChange(c)) return c.replacement === '' ? `Delete "${c.quote}" (${v})` : `Replace "${c.quote}" with "${c.replacement}" (${v})`;
  return `${c.describe} (${v})`;
}

/** The Check list (§7): an accepted text change is found if its replacement occurs on its page or a neighbour of the
 *  new text; an accepted deletion is found if the quote now occurs fewer times on that page. */
export function buildCheck(prev: NotesFile, idx: AgentIndex, oldText: TextFile, newText: TextFile): CheckItem[] {
  const deleted = new Set(prev.notes.filter(n => n.deleted).map(n => n.id));
  const out: CheckItem[] = [];
  for (const [noteId, list] of idx.changes) {
    if (deleted.has(noteId)) continue;
    for (const c of list) {
      if (!isQuoteChange(c) || prev.decisions[c.id]?.verdict !== 'accepted') continue;
      let found = false;
      if (c.replacement === '') {
        const before = countTier2(oldText.pages[c.page - 1]?.text, c.quote);
        const after = countTier2(newText.pages[c.page - 1]?.text, c.quote);
        found = after < before;
      } else {
        for (const p of [c.page, c.page - 1, c.page + 1]) {
          const t = newText.pages[p - 1]?.text;
          if (t !== undefined && findAll(t, c.replacement)) { found = true; break; }
        }
      }
      out.push({ change: c.id, page: c.page, quote: c.quote, replacement: c.replacement, found });
    }
  }
  // File order of the agent's changes.
  const order = new Map(idx.allChanges.map((c, k) => [c.id, k]));
  return out.sort((a, b) => (order.get(a.change) ?? 0) - (order.get(b.change) ?? 0));
}

/** How many times a quote occurs on a page at tier 2, overlapping matches included. */
function countTier2(page: string | undefined, quote: string): number {
  const q = tier2(quote).text;
  if (page === undefined || q === '') return 0;
  const hay = indexPage(page).t2.text;
  let n = 0;
  for (let i = hay.indexOf(q); i !== -1; i = hay.indexOf(q, i + 1)) n++;
  return n;
}

function spanBox(items: PageItems, start: number, end: number): { x0: number; y0: number; x1: number; y1: number } | null {
  const hit = items.items.filter(it => it.end > start && it.start < end && it.str.trim() !== '');
  if (hit.length === 0) return null;
  return {
    x0: Math.min(...hit.map(i => i.x0)) / items.w, y0: Math.min(...hit.map(i => i.y0)) / items.h,
    x1: Math.max(...hit.map(i => i.x1)) / items.w, y1: Math.max(...hit.map(i => i.y1)) / items.h,
  };
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const round4 = (v: number) => Math.round(v * 10000) / 10000;

/** Moves a point from one box to another, keeping its place relative to the box. */
function mapPoint(p: Point, from: { x0: number; y0: number; x1: number; y1: number }, to: { x0: number; y0: number; x1: number; y1: number }): Point {
  const sx = from.x1 - from.x0 > 1e-4 ? (to.x1 - to.x0) / (from.x1 - from.x0) : 1;
  const sy = from.y1 - from.y0 > 1e-4 ? (to.y1 - to.y0) / (from.y1 - from.y0) : 1;
  return { x: round4(clamp01(to.x0 + (p.x - from.x0) * sx)), y: round4(clamp01(to.y0 + (p.y - from.y0) * sy)) };
}

/**
 * Moves a carried note to its text on the new PDF (§7): its `context.text` is looked for on the same page, then on every
 * page in order. When several places match, the one nearest its old offset wins. If the text is gone, the note keeps its
 * spot with anchorStale.
 */
export async function moveToNewText(note: Note, oldDoc: RoundDoc, newDoc: RoundDoc, newText: TextFile): Promise<Note> {
  const out: Note = structuredClone(note);
  delete out.anchorStale;
  if (note.page === null || note.anchor === null) return out;
  const stale = () => {
    out.page = Math.min(note.page!, newDoc.pageCount);
    out.anchorStale = true;
    return out;
  };
  const ctx = note.context;
  if (!ctx || ctx.kind === 'none' || ctx.text.trim() === '') return stale();
  const order = [note.page, ...newText.pages.map(p => p.n).filter(n => n !== note.page)];
  for (const p of order) {
    const t = newText.pages[p - 1]?.text;
    if (t === undefined) continue;
    const m = findAll(t, ctx.text);
    if (!m) continue;
    let best = m.ranges[0]!;
    if (p === note.page) for (const r of m.ranges) if (Math.abs(r[0] - ctx.start) < Math.abs(best[0] - ctx.start)) best = r;
    const [oldItems, newItems] = await Promise.all([oldDoc.pageItems(note.page), newDoc.pageItems(p)]);
    const from = spanBox(oldItems, ctx.start, ctx.end);
    const to = spanBox(newItems, best[0], best[1]);
    if (!from || !to) return stale();
    let anchor: Anchor;
    if ('w' in note.anchor) {
      const a = note.anchor as Box;
      const tl = mapPoint({ x: a.x, y: a.y }, from, to);
      const br = mapPoint({ x: a.x + a.w, y: a.y + a.h }, from, to);
      anchor = { x: tl.x, y: tl.y, w: round4(Math.max(0, br.x - tl.x)), h: round4(Math.max(0, br.y - tl.y)) };
    } else {
      anchor = mapPoint(note.anchor as Point, from, to);
    }
    out.page = p;
    out.anchor = anchor;
    out.context = nearbyText(newItems, anchor);
    return out;
  }
  return stale();
}

export interface PreparedRound { notes: NotesFile; text: TextFile; carried: number }

/** Builds round N+1's notes.json and text.json (§7 step 1). */
export async function prepareRound(args: {
  notes: NotesFile;
  agent: AgentFile | null;
  oldText: TextFile;
  oldDoc: RoundDoc;
  newDoc: RoundDoc;
  newText: TextFile;
  app: string;
}): Promise<PreparedRound> {
  const { notes, agent, oldText, oldDoc, newDoc, newText } = args;
  const round = notes.round.n;
  const idx = indexAgent(round, notes.notes, agent, oldText.pages.length);
  const carried: Note[] = [];
  for (const n of notes.notes) {
    const status = noteStatus(n, idx, notes.send, notes.decisions);
    if (!CARRIED_STATUSES.includes(status)) continue;
    const moved = await moveToNewText(n, oldDoc, newDoc, newText);
    moved.sentRev = 0;
    moved.crop = null;
    moved.earlier = [...n.earlier, ...threadAsEarlier(n, round, idx, notes.decisions)];
    moved.replies = [];
    if (moved.page !== null && moved.context === null) moved.context = { ...NO_CONTEXT };
    carried.push(moved);
  }
  const next: NotesFile = {
    format: 1,
    app: args.app,
    review: { ...notes.review },
    round: { n: round + 1, pdfSha256: newText.pdfSha256 },
    send: notes.send ? { seq: notes.send.seq, next: 'answer' } : null,
    nextNumber: notes.nextNumber,
    notes: carried,
    decisions: {},
    check: buildCheck(notes, idx, oldText, newText),
  };
  return { notes: next, text: newText, carried: carried.length };
}

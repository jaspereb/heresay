// Note statuses (PROTOCOL.md §6, protocol/vectors/status.json) and the checks that decide which agent items count (§8).
import type {
  AgentFile, Change, Decision, Message, Note, NoteStatus, SendInfo,
} from '../protocol/types.ts';
import { FORBIDDEN_CONTROL, ID, LIMITS } from '../protocol/types.ts';

/** The note fields status reads. */
export type StatusNote = Pick<Note, 'id' | 'number' | 'rev' | 'sentRev' | 'deleted'>;

export interface BadAgentItem { id: string | null; reason: string }

/** The agent's valid items, grouped by note id, plus the ones that were skipped. */
export interface AgentIndex {
  /** False when there is no agent.json, or it is for another round. */
  usable: boolean;
  changes: Map<string, Change[]>;
  messages: Map<string, Message[]>;
  /** Every valid change, in file order. */
  allChanges: Change[];
  finished: { send: number; summary: string } | null;
  bad: BadAgentItem[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => Number.isInteger(v);
const okText = (v: unknown, max: number = LIMITS.text): v is string => typeof v === 'string' && v.length <= max && !FORBIDDEN_CONTROL.test(v);
const isFraction = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;

/**
 * Sorts the agent's items into valid ones by note, and bad ones (§8): unknown note, rev above the note's sentRev, bad
 * or repeated id, neither quote nor describe, or over a limit. `pageCount` (when known) also checks pages.
 * An agent file for another round counts as no file.
 */
export function indexAgent(round: number, notes: readonly StatusNote[], agent: AgentFile | null, pageCount?: number): AgentIndex {
  const idx: AgentIndex = { usable: false, changes: new Map(), messages: new Map(), allChanges: [], finished: null, bad: [] };
  if (!agent || agent.round !== round) return idx;
  idx.usable = true;
  const byNumber = new Map<number, StatusNote>();
  const byId = new Map<string, StatusNote>();
  for (const n of notes) { byNumber.set(n.number, n); byId.set(n.id, n); }
  const seen = new Set<string>();
  const f = agent.finished;
  if (isObj(f) && isInt(f.send)) idx.finished = { send: f.send, summary: typeof f.summary === 'string' ? f.summary : '' };

  const common = (it: unknown, pattern: RegExp, what: string): { id: string; note: StatusNote } | null => {
    const What = what === 'change' ? 'Change' : 'Message';
    if (!isObj(it)) { idx.bad.push({ id: null, reason: `A ${what} isn't an object.` }); return null; }
    const id = typeof it.id === 'string' && pattern.test(it.id) ? it.id : null;
    if (!id) {
      const shown = typeof it.id === 'string' ? `"${it.id.slice(0, 40)}"` : 'none';
      idx.bad.push({ id: null, reason: `A ${what} has a bad id (${shown}).` });
      return null;
    }
    if (seen.has(id)) { idx.bad.push({ id, reason: `The id ${id} is used twice; the first one counts.` }); return null; }
    seen.add(id);
    const ref = it.note;
    const note = typeof ref === 'number' ? byNumber.get(ref) : typeof ref === 'string' ? byId.get(ref) : undefined;
    if (!note) {
      const shown = typeof ref === 'number' || typeof ref === 'string' ? String(ref).slice(0, 40) : '(none)';
      idx.bad.push({ id, reason: `${What} ${id} names note ${shown}, which doesn't exist.` });
      return null;
    }
    if (!isInt(it.rev) || it.rev < 1 || it.rev > note.sentRev) {
      idx.bad.push({ id, reason: note.sentRev === 0
        ? `${What} ${id} is about note ${note.number}, which wasn't sent.`
        : `${What} ${id} answers a version of note ${note.number} that wasn't sent.` });
      return null;
    }
    return { id, note };
  };
  const pageOk = (p: unknown) => isInt(p) && p >= 1 && (pageCount === undefined || p <= pageCount);

  for (const c of Array.isArray(agent.changes) ? agent.changes : []) {
    const ok = common(c, ID.change, 'change');
    if (!ok) continue;
    const ch = c as unknown as Record<string, unknown>;
    const hasQuote = 'quote' in ch;
    const hasDescribe = 'describe' in ch;
    let reason: string | null = null;
    if (hasQuote === hasDescribe) reason = hasQuote ? 'has both a quote and a description' : 'has neither a quote nor a description';
    else if (hasQuote) {
      if (!okText(ch.quote) || (ch.quote as string).length < 1) reason = 'has a quote that is too long or not text';
      else if (!okText(ch.replacement, LIMITS.replacement)) reason = 'has a replacement that is missing, too long or not text';
      else if (!pageOk(ch.page)) reason = 'names a page that doesn\'t exist';
    } else {
      if (!okText(ch.describe) || (ch.describe as string).trim() === '') reason = 'has a description that is empty, too long or not text';
      else if (ch.page != null && !pageOk(ch.page)) reason = 'names a page that doesn\'t exist';
      else if (ch.area != null && !(isObj(ch.area) && ['x', 'y', 'w', 'h'].every(k => isFraction((ch.area as Record<string, unknown>)[k])))) reason = 'has an area outside the page';
    }
    if (!reason && ch.why != null && !okText(ch.why)) reason = 'has a "why" that is too long or not text';
    if (!reason && idx.allChanges.length >= LIMITS.changesPerRound) reason = `is over the limit of ${LIMITS.changesPerRound} changes a round`;
    if (reason) { idx.bad.push({ id: ok.id, reason: `Change ${ok.id} ${reason}.` }); continue; }
    const list = idx.changes.get(ok.note.id) ?? [];
    list.push(c);
    idx.changes.set(ok.note.id, list);
    idx.allChanges.push(c);
  }
  for (const m of Array.isArray(agent.messages) ? agent.messages : []) {
    const ok = common(m, ID.message, 'message');
    if (!ok) continue;
    const msg = m as unknown as Record<string, unknown>;
    let reason: string | null = null;
    if (msg.kind !== 'answer' && msg.kind !== 'question' && msg.kind !== 'decline') reason = 'has an unknown kind';
    else if (!okText(msg.text) || (msg.text as string).trim() === '') reason = 'has text that is empty, too long or not text';
    if (reason) { idx.bad.push({ id: ok.id, reason: `Message ${ok.id} ${reason}.` }); continue; }
    const list = idx.messages.get(ok.note.id) ?? [];
    list.push(m);
    idx.messages.set(ok.note.id, list);
  }
  return idx;
}

/** A note's status (§6), from its revs, the send block, the decisions and the agent's valid items. */
export function noteStatus(note: StatusNote, idx: AgentIndex, send: SendInfo | null, decisions: Record<string, Decision>): NoteStatus {
  if (note.deleted) return 'hidden';
  if (note.sentRev === 0 || note.rev > note.sentRev) return 'draft';
  const changes = idx.changes.get(note.id) ?? [];
  const messages = idx.messages.get(note.id) ?? [];
  const latestChanges = changes.filter(c => c.rev === note.sentRev);
  const latestMessages = messages.filter(m => m.rev === note.sentRev);
  if (latestChanges.length === 0 && latestMessages.length === 0) {
    return idx.finished && send && idx.finished.send >= send.seq ? 'no-reply' : 'waiting';
  }
  if (latestMessages.some(m => m.kind === 'question')) return 'question';
  if (changes.some(c => !decisions[c.id])) return 'to-review';
  if (latestChanges.length > 0) return 'decided';
  if (latestMessages.some(m => m.kind === 'decline')) return 'declined';
  return 'answered';
}

/** Statuses where the pin shows "needs you" and J/K stop. */
export const NEEDS_YOU: ReadonlySet<NoteStatus> = new Set<NoteStatus>(['no-reply', 'question', 'to-review']);

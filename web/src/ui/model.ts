// Pure helpers that turn the store's state into what the UI shows: status words, pin looks, the J/K order, labels.
// No DOM here, so web/test/ui tests it with node --test.
import type { ChangeView, NoteView, StoreState } from '../core/store.ts';
import type { DiffHunk } from '../protocol/types.ts';
import { COPY, decidedWord, toReviewWord } from './copy.ts';

export type Tone = 'blue' | 'grey' | 'amber' | 'red' | 'done' | 'green' | 'rec';
export type PinLook = 'yours' | 'waiting' | 'needs' | 'done';

export interface StatusWord { text: string; tone: Tone }

/** The sidebar's status word for a note (SPEC §4.5), with the recording and transcription states on top. */
export function statusWord(v: NoteView, now = Date.now(), recordingSince: number | null = null): StatusWord {
  const n = v.note;
  if (v.recording) {
    const s = recordingSince !== null ? Math.max(0, Math.floor((now - recordingSince) / 1000)) : 0;
    return { text: `${COPY.recording} ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`, tone: 'rec' };
  }
  if (v.status === 'draft') {
    if (n.transcript.state === 'pending' && n.audio) return { text: COPY.transcribing, tone: 'grey' };
    return { text: COPY.status.draft, tone: 'blue' };
  }
  switch (v.status) {
    case 'waiting': return { text: COPY.status.waiting, tone: 'grey' };
    case 'no-reply': return { text: COPY.status['no-reply'], tone: 'amber' };
    case 'question': return { text: COPY.status.question, tone: 'amber' };
    case 'to-review': return { text: toReviewWord(v.undecided), tone: 'red' };
    case 'answered': return { text: COPY.status.answered, tone: 'done' };
    case 'declined': {
      const d = [...v.thread].reverse().find((t) => t.kind === 'decline');
      const reason = d && 'message' in d ? d.message.text : '';
      return { text: reason ? `Declined: ${reason}` : 'Declined', tone: 'done' };
    }
    case 'decided': {
      const acc = v.changes.filter((c) => c.verdict === 'accepted').length;
      const rej = v.changes.filter((c) => c.verdict === 'rejected').length;
      if (!acc && rej) return { text: COPY.rejectedKept, tone: 'done' };
      return { text: decidedWord(acc, rej), tone: 'done' };
    }
    default: return { text: '', tone: 'grey' };
  }
}

export function pinLook(v: NoteView): PinLook {
  switch (v.status) {
    case 'draft': return 'yours';
    case 'waiting': return 'waiting';
    case 'no-reply': case 'question': case 'to-review': return 'needs';
    default: return 'done';
  }
}

/** The badge on a "needs you" pin: amber "?" for a question, red count for changes, amber "!" for no reply. */
export function pinBadge(v: NoteView): { text: string; tone: 'amber' | 'red' } | null {
  if (v.status === 'question') return { text: '?', tone: 'amber' };
  if (v.status === 'to-review') return { text: String(v.undecided), tone: 'red' };
  if (v.status === 'no-reply') return { text: '!', tone: 'amber' };
  return null;
}

export function noteText(v: NoteView): string {
  return v.note.transcript.text.trim();
}

/** VoiceOver label for a pin or a row: "Note 2, page 2: Is the volunteer number right? Question for you." */
export function noteLabel(v: NoteView): string {
  const where = v.note.page === null ? 'whole document' : `page ${v.note.page}`;
  const text = noteText(v) || (v.recording ? 'recording' : 'no text yet');
  const word = statusWord(v).text;
  return `Note ${v.number}, ${where}: ${text}${/[.?!]$/.test(text) ? '' : '.'} ${word}.`;
}

/** "Proposed change for note 1: replace 12 March 2027 with 14 March 2027. Accept. Reject." */
export function changeLabel(c: ChangeView): string {
  const verdict = c.verdict === 'accepted' ? ' Accepted.' : c.verdict === 'rejected' ? ' Rejected.' : ' Accept. Reject.';
  if (c.kind === 'describe') return `Proposed change for note ${c.number}: ${'describe' in c.change ? c.change.describe : ''}.${verdict}`;
  const q = 'quote' in c.change ? c.change : null;
  if (!q) return `Proposed change for note ${c.number}.${verdict}`;
  const parts = c.quoteHunks.map((hk) => {
    const removed = q.quote.slice(hk.start, hk.end).trim();
    const added = hk.insert.trim();
    if (removed && added) return `replace ${removed} with ${added}`;
    if (removed) return `delete ${removed}`;
    return `insert ${added}`;
  });
  return `Proposed change for note ${c.number}: ${parts.join(', ') || `replace ${q.quote} with ${q.replacement}`}.${verdict}`;
}

// ---------------------------------------------------------------- J/K: items that need you, in page order

export type ReviewItem =
  | { kind: 'change'; noteId: string; changeId: string }
  | { kind: 'note'; noteId: string };

export function reviewItems(state: StoreState): ReviewItem[] {
  const out: ReviewItem[] = [];
  for (const v of state.notes) {
    if (v.status === 'question' || v.status === 'no-reply') out.push({ kind: 'note', noteId: v.id });
    for (const c of v.changes) if (c.verdict === null) out.push({ kind: 'change', noteId: v.id, changeId: c.id });
  }
  return out;
}

export function sameItem(a: ReviewItem | null, b: ReviewItem | null): boolean {
  if (!a || !b) return a === b;
  return a.kind === b.kind && a.noteId === b.noteId && (a.kind === 'note' || a.changeId === (b as { changeId: string }).changeId);
}

/** The next (or previous) item after `cur`; wraps around. */
export function stepItem(items: ReviewItem[], cur: ReviewItem | null, dir: 1 | -1, order: string[]): ReviewItem | null {
  if (!items.length) return null;
  if (!cur) return dir === 1 ? items[0]! : items[items.length - 1]!;
  const i = items.findIndex((it) => sameItem(it, cur));
  if (i >= 0) return items[(i + dir + items.length) % items.length]!;
  // the current item was just decided: go to the first one after its note (or before it), in display order
  const pos = order.indexOf(cur.noteId);
  if (dir === 1) return items.find((it) => order.indexOf(it.noteId) >= pos) ?? items[0]!;
  return [...items].reverse().find((it) => order.indexOf(it.noteId) <= pos) ?? items[items.length - 1]!;
}

/** "‹ 2 of 5 ›": the position of the current note among the notes that need you. */
export function reviewPosition(state: StoreState, noteId: string | null): { index: number; total: number } {
  const needs = state.notes.filter((v) => v.needsYou);
  const i = noteId ? needs.findIndex((v) => v.id === noteId) : -1;
  return { index: i + 1, total: needs.length };
}

/** True once the agent has replied to anything: the header switches from "Notes 12" to "5 to review · 12 done". */
export function hasReplies(state: StoreState): boolean {
  return state.counts.needsYou + state.counts.done > 0 || state.changes.length > 0;
}

// ---------------------------------------------------------------- text of a change

export interface DiffPiece { text: string; kind: 'same' | 'del' | 'ins' }

/** Splits `old` by hunks into kept, struck and inserted pieces. */
export function diffPieces(old: string, hunks: readonly DiffHunk[]): DiffPiece[] {
  const out: DiffPiece[] = [];
  let at = 0;
  for (const hk of [...hunks].sort((a, b) => a.start - b.start)) {
    if (hk.start > at) out.push({ text: old.slice(at, hk.start), kind: 'same' });
    if (hk.end > hk.start) out.push({ text: old.slice(hk.start, hk.end), kind: 'del' });
    if (hk.insert) out.push({ text: hk.insert, kind: 'ins' });
    at = Math.max(at, hk.end);
  }
  if (at < old.length) out.push({ text: old.slice(at), kind: 'same' });
  return out;
}

/** The words a red label shows for one hunk: the inserted text, cut at 60 characters with "…". */
export function labelText(insert: string, max = 60): string {
  const t = insert.replace(/\s+/g, ' ').trim();
  const chars = [...t];
  return chars.length <= max ? t : `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}


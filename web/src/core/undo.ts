// Undo and redo for the actions SPEC §4.3 lists: add, edit, move, re-record, delete, accept, reject, accept/reject all.
// An entry holds the before and after state of the notes and decisions it touched; the store applies them.
import type { ChangeId, Decision, Note, NoteId } from '../protocol/types.ts';

/** The parts of a note that undo restores. Replies and the send state are never undone. */
export type NoteContent = Pick<Note, 'rev' | 'deleted' | 'page' | 'anchor' | 'context' | 'transcript' | 'audio'> & { anchorStale?: boolean };

export interface Snapshot {
  notes: Map<NoteId, NoteContent>;
  decisions: Map<ChangeId, Decision | null>;
}

export interface UndoEntry {
  label: string;
  before: Snapshot;
  after: Snapshot;
}

export const emptySnapshot = (): Snapshot => ({ notes: new Map(), decisions: new Map() });

export function contentOf(n: Note): NoteContent {
  const c: NoteContent = structuredClone({
    rev: n.rev, deleted: n.deleted, page: n.page, anchor: n.anchor, context: n.context, transcript: n.transcript, audio: n.audio,
  });
  if (n.anchorStale) c.anchorStale = true;
  return c;
}

const LIMIT = 200;

export class UndoStack {
  #done: UndoEntry[] = [];
  #undone: UndoEntry[] = [];

  push(entry: UndoEntry): void {
    this.#done.push(entry);
    if (this.#done.length > LIMIT) this.#done.shift();
    this.#undone = [];
  }
  /** The entry to undo (moved to the redo list), or null. */
  undo(): UndoEntry | null {
    const e = this.#done.pop() ?? null;
    if (e) this.#undone.push(e);
    return e;
  }
  redo(): UndoEntry | null {
    const e = this.#undone.pop() ?? null;
    if (e) this.#done.push(e);
    return e;
  }
  get canUndo(): boolean { return this.#done.length > 0; }
  get canRedo(): boolean { return this.#undone.length > 0; }
  get undoLabel(): string | null { return this.#done.at(-1)?.label ?? null; }
  get redoLabel(): string | null { return this.#undone.at(-1)?.label ?? null; }
  clear(): void { this.#done = []; this.#undone = []; }
  /** Calls fn on every note snapshot in every entry (to fill in a transcript or context that arrived later). */
  patchNotes(fn: (id: NoteId, c: NoteContent) => void): void {
    for (const e of [...this.#done, ...this.#undone]) {
      for (const s of [e.before, e.after]) for (const [id, c] of s.notes) fn(id, c);
    }
  }
}

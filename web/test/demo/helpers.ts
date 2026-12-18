// Shared helpers for the demo tests: the demo state as the site serves it, and small edits a UI would make.
import { readFileSync } from 'node:fs';
import type { NotesFile, Note, Reply } from '../../src/protocol/types.ts';
import type { DemoState } from '../../src/host/demo.ts';
import type { DemoScript } from '../../src/host/demo-agent.ts';
import { readJson, repo } from '../lib/repo.ts';

export const script = (): DemoScript => {
  const { about: _about, ...s } = readJson<DemoScript & { about: string }>('samples/riverbend/agent-script.json');
  return s;
};

/** samples/riverbend/demo/state.json plus the script: what sample/demo.json holds on the site. */
export const demoState = (): DemoState => {
  const { about: _about, ...s } = readJson<DemoState & { about: string }>('samples/riverbend/demo/state.json');
  return { ...s, script: script() };
};

export const samplePdf = (file: string): Buffer =>
  readFileSync(repo(file === 'v1.pdf' || file === 'v2.pdf' ? `samples/riverbend/${file}` : `samples/riverbend/demo/${file}`));

export const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Send to agent: every note with news goes out (sentRev = rev), and send.seq goes up. */
export function send(notes: NotesFile, next: 'answer' | 'apply' = 'answer'): NotesFile {
  const n = clone(notes);
  if (next === 'answer') for (const note of n.notes) if (!note.deleted && note.rev > note.sentRev) note.sentRev = note.rev;
  n.send = { seq: (n.send?.seq ?? 0) + 1, next };
  return n;
}

export function reply(notes: NotesFile, number: number, text: string): NotesFile {
  const n = clone(notes);
  const note = n.notes.find((x) => x.number === number)!;
  note.rev += 1;
  note.replies.push({ id: `u-reply00${note.rev}`, rev: note.rev, text, audio: null } satisfies Reply);
  return n;
}

export function addNote(notes: NotesFile, text: string): NotesFile {
  const n = clone(notes);
  const number = n.nextNumber++;
  n.notes.push({
    id: `n-visit0r${number}`, number, rev: 1, sentRev: 0, deleted: false, page: 2, anchor: { x: 0.3, y: 0.4 },
    context: { kind: 'none', text: '', start: 0, end: 0, before: '', after: '' },
    transcript: { text, state: 'done', edited: true, engine: null, locale: null },
    audio: null, crop: null, replies: [], earlier: [],
  } satisfies Note);
  return n;
}

export function decide(notes: NotesFile, verdicts: Record<string, 'accepted' | 'rejected'>): NotesFile {
  const n = clone(notes);
  for (const [id, verdict] of Object.entries(verdicts)) n.decisions[id] = { verdict };
  return n;
}

// The pure helpers behind the UI: status words, pins, VoiceOver labels, J/K order, diff pieces and SPEC copy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChangeView, NoteView, StoreState, ThreadItem } from '../../src/core/store.ts';
import type { Note, NoteStatus, QuoteChange } from '../../src/protocol/types.ts';
import {
  changeLabel, diffPieces, hasReplies, labelText, noteLabel, pinBadge, pinLook, reviewItems, reviewPosition, statusWord, stepItem,
} from '../../src/ui/model.ts';
import {
  agentDisplayName, checkSummary, makeVersionLabel, makeVersionSecond, pageHeader, pasteInstruction, repliedToast, reviewCounts,
  sendLabel, startRoundLabel, stillTranscribingBeforeVersion, subtitle, undecidedWarning, waitingForVersion,
  waitingForVersionButton, waitingLine,
} from '../../src/ui/copy.ts';
import { ago, ellipsize, formatDuration, plural } from '../../src/ui/dom.ts';

function note(over: Partial<Note> = {}): Note {
  return {
    id: 'n-00000001', number: 1, rev: 1, sentRev: 0, deleted: false, page: 1, anchor: { x: 0.5, y: 0.5 }, context: null,
    transcript: { text: 'Fix the date', state: 'done', edited: false, engine: null, locale: null },
    audio: null, crop: null, replies: [], earlier: [], ...over,
  };
}

function change(over: Partial<ChangeView> = {}, quote = '12 March 2027', replacement = '14 March 2027'): ChangeView {
  const c: QuoteChange = { id: 'c-00000001', note: 1, rev: 1, page: 1, quote, replacement };
  return {
    id: c.id, change: c, noteId: 'n-00000001', number: 1, verdict: null, kind: 'quote', page: 1, at: { start: 10, end: 23 },
    flag: null, hunks: [{ start: 10, end: 12, insert: '14' }], quoteHunks: [{ start: 0, end: 2, insert: '14' }], area: null, ...over,
  };
}

function view(status: NoteStatus, over: Partial<NoteView> = {}, n: Partial<Note> = {}): NoteView {
  const nt = note(n);
  return { id: nt.id, number: nt.number, note: nt, status, needsYou: ['no-reply', 'question', 'to-review'].includes(status),
    thread: [], changes: [], undecided: 0, recording: false, ...over };
}

function state(notes: NoteView[]): StoreState {
  const changes = notes.flatMap((v) => v.changes);
  const needsYou = notes.filter((v) => v.needsYou).length;
  const done = notes.filter((v) => ['decided', 'answered', 'declined'].includes(v.status)).length;
  return {
    notes, byId: new Map(notes.map((v) => [v.id, v])), changes,
    counts: { total: notes.length, needsYou, done } as StoreState['counts'],
  } as unknown as StoreState;
}

test('status words follow SPEC §4.5', () => {
  assert.deepEqual(statusWord(view('draft')), { text: 'Not sent', tone: 'blue' });
  assert.equal(statusWord(view('draft', {}, { audio: { id: 'n-00000001', durationMs: 4000, silent: false }, transcript: { text: '', state: 'pending', edited: false, engine: null, locale: null } })).text, 'Transcribing…');
  assert.equal(statusWord(view('waiting')).text, 'With your agent');
  assert.equal(statusWord(view('no-reply')).text, 'No reply');
  assert.equal(statusWord(view('question')).text, 'Question for you');
  assert.equal(statusWord(view('to-review', { undecided: 1 })).text, '1 change to review');
  assert.equal(statusWord(view('to-review', { undecided: 3 })).text, '3 changes to review');
  assert.equal(statusWord(view('answered')).text, 'Answered');
  const rejected = change({ verdict: 'rejected' });
  assert.equal(statusWord(view('decided', { changes: [rejected] })).text, 'Rejected · original kept');
  const accepted = change({ verdict: 'accepted' });
  assert.equal(statusWord(view('decided', { changes: [accepted] })).text, 'Accepted');
  const decline: ThreadItem = { from: 'agent', kind: 'decline', rev: 1, message: { id: 'm-00000001', note: 1, rev: 1, kind: 'decline', text: 'The source says 40' } };
  assert.equal(statusWord(view('declined', { thread: [decline] })).text, 'Declined: The source says 40');
  const rec = statusWord(view('draft', { recording: true }), 65_000, 0);
  assert.deepEqual(rec, { text: 'Recording 1:05', tone: 'rec' });
});

test('pins: look and badge', () => {
  assert.equal(pinLook(view('draft')), 'yours');
  assert.equal(pinLook(view('waiting')), 'waiting');
  assert.equal(pinLook(view('question')), 'needs');
  assert.equal(pinLook(view('decided')), 'done');
  assert.deepEqual(pinBadge(view('question')), { text: '?', tone: 'amber' });
  assert.deepEqual(pinBadge(view('to-review', { undecided: 2 })), { text: '2', tone: 'red' });
  assert.deepEqual(pinBadge(view('no-reply')), { text: '!', tone: 'amber' });
  assert.equal(pinBadge(view('answered')), null);
});

test('VoiceOver labels match SPEC §9', () => {
  const v = view('question', {}, { number: 2, page: 2, transcript: { text: 'Is the volunteer number right?', state: 'done', edited: false, engine: null, locale: null } });
  assert.equal(noteLabel(v), 'Note 2, page 2: Is the volunteer number right? Question for you.');
  const c = change({}, '12 March 2027', '14 March 2027');
  c.quoteHunks = [{ start: 0, end: 13, insert: '14 March 2027' }];
  assert.equal(changeLabel(c), 'Proposed change for note 1: replace 12 March 2027 with 14 March 2027. Accept. Reject.');
  assert.match(changeLabel({ ...c, verdict: 'accepted' }), /Accepted\.$/);
});

test('J/K walks questions and undecided changes in page order, and wraps', () => {
  const a = view('to-review', { undecided: 2, changes: [change({ id: 'c-a1' }), change({ id: 'c-a2' })] }, { id: 'n-a', number: 1 });
  const b = view('waiting', {}, { id: 'n-b', number: 2 });
  const c = view('question', {}, { id: 'n-c', number: 3 });
  const s = state([a, b, c]);
  const items = reviewItems(s);
  assert.deepEqual(items.map((i) => (i.kind === 'change' ? i.changeId : i.noteId)), ['c-a1', 'c-a2', 'n-c']);
  const order = s.notes.map((v) => v.id);
  assert.deepEqual(stepItem(items, null, 1, order), items[0]);
  assert.deepEqual(stepItem(items, null, -1, order), items[2]);
  assert.deepEqual(stepItem(items, items[2]!, 1, order), items[0]);
  assert.deepEqual(stepItem(items, items[0]!, -1, order), items[2]);
  // a just-decided change is no longer in the list: J goes to the next item after its note
  const left = items.filter((i) => !(i.kind === 'change' && i.changeId === 'c-a1'));
  assert.deepEqual(stepItem(left, { kind: 'change', noteId: 'n-a', changeId: 'c-a1' }, 1, order), left[0]);
  assert.equal(stepItem([], null, 1, order), null);
  assert.deepEqual(reviewPosition(s, 'n-c'), { index: 2, total: 2 });
  assert.equal(hasReplies(s), true);
  assert.equal(hasReplies(state([view('draft')])), false);
});

test('diff pieces split a quote into kept, struck and inserted text', () => {
  assert.deepEqual(diffPieces('due 12 March', [{ start: 4, end: 6, insert: '14' }]), [
    { text: 'due ', kind: 'same' }, { text: '12', kind: 'del' }, { text: '14', kind: 'ins' }, { text: ' March', kind: 'same' },
  ]);
  assert.deepEqual(diffPieces('abc', [{ start: 3, end: 3, insert: 'd' }]), [{ text: 'abc', kind: 'same' }, { text: 'd', kind: 'ins' }]);
  assert.equal(labelText('a'.repeat(80)).length, 60);
  assert.ok(labelText('a'.repeat(80)).endsWith('…'));
  assert.equal(labelText('  two\n words '), 'two words');
});

test('SPEC copy builders', () => {
  assert.equal(sendLabel(5, 0, false), 'Send 5 notes to agent');
  assert.equal(sendLabel(1, 0, false), 'Send 1 note to agent');
  assert.equal(sendLabel(2, 1, false), 'Send 2 notes and 1 reply to agent');
  assert.equal(sendLabel(4, 0, true), 'Send 4 notes to demo agent');
  assert.equal(pasteInstruction('Claude Desktop'), 'Paste it into Claude Desktop (⌘V) and press Return. Replies will appear here.');
  assert.equal(makeVersionLabel(2), 'Make version 2');
  assert.match(makeVersionSecond(3), /^3 accepted changes/);
  assert.match(undecidedWarning(2, 2), /2 changes/);
  assert.match(waitingForVersion(2), /version 2/);
  assert.match(waitingLine(5), /5 notes/);
  assert.match(repliedToast('Claude Code', 2, 1, 0, 0), /^Claude Code replied/);
  assert.equal(checkSummary(3, 0), 'Changes you accepted: 3 found');
  assert.equal(checkSummary(2, 1), 'Changes you accepted: 2 found · 1 not found');
  assert.equal(checkSummary(2, 0, 1), 'Changes you accepted: 2 found · 1 to check by eye');
  assert.equal(checkSummary(0, 0, 2), 'Changes you accepted: 2 to check by eye');
  assert.equal(pageHeader(2, 3), 'Page 2 · 3 notes');
  assert.equal(reviewCounts(5, 12), '5 to review · 12 done');
  // "version" everywhere the user reads it (D8); none for nothing (D11); one change, one note (D9).
  assert.equal(subtitle(1, 3, 'Saved'), 'Version 1 · 3 notes · Saved');
  assert.equal(subtitle(2, 0, 'Saved'), 'Version 2 · No notes yet');
  assert.equal(sendLabel(0, 0, false), 'Send to agent');
  assert.equal(sendLabel(0, 0, true), 'Send to demo agent');
  assert.equal(startRoundLabel(2), 'Review version 2');
  assert.equal(undecidedWarning(1, 2), '1 change is still undecided. It won\'t be in version 2. Its note moves to version 2 as an unsent note.');
  assert.equal(undecidedWarning(3, 2), '3 changes are still undecided. They won\'t be in version 2. Their notes move to version 2 as unsent notes.');
  assert.equal(waitingForVersionButton(3), 'Waiting for version 3…');
  assert.equal(stillTranscribingBeforeVersion(0, 1), '1 reply is still being transcribed. Try again when the words arrive.');
  assert.equal(stillTranscribingBeforeVersion(2, 1), '2 notes and 1 reply are still being transcribed. Try again when the words arrive.');
});

test('agent names are shown safely and short (R13)', () => {
  assert.equal(agentDisplayName('Claude Code'), 'Claude Code');
  assert.equal(agentDisplayName('  Two\n  lines  '), 'Two lines');
  const long = agentDisplayName('An agent with a name far longer than anybody should ever need');
  assert.equal(long.length, 40);
  assert.ok(long.endsWith('…'));
  assert.notEqual(agentDisplayName('a\u202Eevil'), 'a\u202Eevil');
});

test('small formatters', () => {
  assert.equal(formatDuration(65_400), '1:05');
  assert.equal(plural(1, 'reply', 'replies'), '1 reply');
  assert.equal(plural(2, 'reply', 'replies'), '2 replies');
  assert.equal(ago(0, 10_000), 'just now');
  assert.equal(ago(0, 120_000), '2 min ago');
  assert.equal(ellipsize('abcdef', 4), 'abc…');
});

test('Connect shows the Claude Code command with the path on its own line (D14)', async () => {
  const { pathOnOwnLine } = await import('../../src/ui/connect.ts');
  const cmd = 'claude mcp add --transport stdio --scope user heresay -- "/Applications/Heresay.app/Contents/MacOS/heresay-mcp"';
  assert.equal(pathOnOwnLine(cmd), 'claude mcp add --transport stdio --scope user heresay -- \\\n  "/Applications/Heresay.app/Contents/MacOS/heresay-mcp"');
  assert.equal(pathOnOwnLine('no separator'), 'no separator');
});

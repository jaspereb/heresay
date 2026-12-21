// The store: autosave, notes, recording, undo, hand-offs, agent replies, statuses and rounds, on the fixture PDF.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { AgentFile, NotesFile, TextFile } from '../../src/protocol/types.ts';
import { ID } from '../../src/protocol/types.ts';
import { openStore, type Store, type StoreDoc } from '../../src/core/store.ts';
import { validate, type Schema } from '../lib/schema-lite.ts';
import { fixture, readJson } from '../lib/repo.ts';
import { fakeHost, realDoc, session, tick, type FakeHost } from './fake.ts';

const notesSchema = readJson<Schema>('protocol/schema/notes.schema.json');
const textSchema = readJson<Schema>('protocol/schema/text.schema.json');
const doc = await realDoc('protocol/fixtures/riverbend.pdf');
const fx = (name: string) => readFileSync(fixture(name), 'utf8');
const saved = (h: FakeHost) => JSON.parse(h.files.get('notes')!) as NotesFile;

async function fresh(files: Record<string, string> = {}, extra: Partial<Parameters<typeof openStore>[0]> = {}): Promise<{ h: FakeHost; s: Store }> {
  const h = fakeHost(files);
  const s = await openStore({ host: h, session: session({ pdfSha256: doc.sha256 }), doc, agentRetryMs: 5, ...extra });
  await tick(0);
  return { h, s };
}

/** The fixture folder, as the host would serve it. */
const fixtureFiles = () => ({ notes: fx('notes.json'), agent: fx('agent.json'), text: fx('text.json') });

test('a new review gets notes.json and text.json, both valid', async () => {
  const { h, s } = await fresh();
  await s.flush();
  const n = saved(h);
  assert.deepEqual(validate(notesSchema, n), []);
  assert.match(n.review.id, ID.review);
  assert.equal(n.review.pdf, '../riverbend.pdf');
  assert.equal(n.app, 'Heresay 9.9.9');
  assert.equal(n.round.pdfSha256, doc.sha256);
  const t = JSON.parse(h.files.get('text')!) as TextFile;
  assert.deepEqual(validate(textSchema, t), []);
  assert.deepEqual(t, readJson('protocol/fixtures/riverbend.heresay/text.json'));
  assert.equal(s.state.hasText, true);
  s.destroy();
});

test('a click saves the pin with its nearby text within 200 ms', async () => {
  const { h, s } = await fresh();
  await s.flush();
  h.writes.length = 0;
  const t0 = performance.now();
  const { id, number, audioId } = s.addNote({ page: 1, anchor: { x: 0.7276, y: 0.3348 } }, { record: true });
  assert.equal(number, 1);
  assert.match(audioId!, ID.noteAudio);
  await tick(210);
  const w = h.writes.find(x => x.name === 'notes');
  assert.ok(w && w.at - t0 < 200, `saved after ${w ? Math.round(w.at - t0) : '∞'} ms`);
  const note = saved(h).notes.find(n => n.id === id)!;
  assert.equal(note.context?.kind, 'sentence');
  assert.equal(note.context?.text, 'Construction starts on 12 March 2027 and\nfinishes by 30 June 2027.');
  assert.equal(note.transcript.state, 'pending');
  assert.equal(s.state.byId.get(id)?.recording, true);
  assert.equal(s.state.counts.draft, 1);
  assert.deepEqual(validate(notesSchema, saved(h)), []);
  s.destroy();
});

test('recording: the take is attached, transcribed, and the words arrive as an event', async () => {
  const { h, s } = await fresh();
  const { id, audioId } = s.addNote({ page: 1, anchor: { x: 0.14, y: 0.42 } }, { record: true });
  s.recorded({ audioId: audioId!, durationMs: 2400, peakDbfs: -12, silent: false });
  s.recorded({ audioId: audioId!, durationMs: 2400, peakDbfs: -12, silent: false }); // twice is fine
  await tick(0);
  assert.deepEqual(h.transcribed, [audioId]);
  assert.equal(s.state.byId.get(id)?.recording, false);
  assert.equal(s.state.toSend.transcribing, 1);
  h.emit('transcript', { audioId: audioId!, text: ' Is the volunteer number right? ', engine: 'SpeechTranscriber', locale: 'en-US' });
  const n = s.state.byId.get(id)!.note;
  assert.equal(n.transcript.text, 'Is the volunteer number right?');
  assert.equal(n.transcript.state, 'done');
  assert.equal(n.transcript.engine, 'SpeechTranscriber');
  assert.equal(n.audio?.durationMs, 2400);
  assert.equal(s.state.toSend.transcribing, 0);
  // A failed transcription leaves the note for typing.
  const b = s.addNote({ page: null }, { record: true });
  s.recorded({ audioId: b.audioId!, durationMs: 900, peakDbfs: -20, silent: false });
  h.emit('transcript', { audioId: b.audioId!, text: null, engine: '', locale: '', error: 'no-model' });
  assert.equal(s.state.byId.get(b.id)!.note.transcript.state, 'failed');
  // A silent take isn't transcribed.
  const c = s.addNote({ page: null }, { record: true });
  s.recorded({ audioId: c.audioId!, durationMs: 4200, peakDbfs: -70, silent: true });
  assert.equal(h.transcribed.includes(c.audioId!), false);
  assert.equal(s.state.byId.get(c.id)!.note.audio?.silent, true);
  assert.equal(s.state.toSend.empty, 2);
  s.destroy();
});

test('esc on a re-record keeps the old take; a finished re-record is one undo step', async () => {
  const { h, s } = await fresh();
  const { id, audioId } = s.addNote({ page: 1, anchor: { x: 0.14, y: 0.42 } }, { record: true });
  s.recorded({ audioId: audioId!, durationMs: 2000, peakDbfs: -12, silent: false });
  h.emit('transcript', { audioId: audioId!, text: 'First take.', engine: 'E', locale: 'en-US' });
  const second = s.beginRetake(id);
  assert.equal(second, `${id}-2`);
  assert.equal(s.state.byId.get(id)!.recording, true);
  s.recordingCancelled(second);
  assert.equal(s.state.byId.get(id)!.note.audio?.id, audioId);
  assert.equal(s.state.byId.get(id)!.note.transcript.text, 'First take.');
  const third = s.beginRetake(id);
  assert.equal(third, `${id}-3`, 'a take id is never reused');
  s.recorded({ audioId: third, durationMs: 3000, peakDbfs: -12, silent: false });
  h.emit('transcript', { audioId: third, text: 'Second thoughts.', engine: 'E', locale: 'en-US' });
  assert.equal(s.state.byId.get(id)!.note.transcript.text, 'Second thoughts.');
  assert.equal(s.state.undoLabel, 'Re-record note 1');
  s.undo();
  assert.equal(s.state.byId.get(id)!.note.audio?.id, audioId);
  assert.equal(s.state.byId.get(id)!.note.transcript.text, 'First take.');
  s.redo();
  assert.equal(s.state.byId.get(id)!.note.audio?.id, third);
  assert.equal(s.state.byId.get(id)!.note.transcript.text, 'Second thoughts.', 'redo has the words that arrived later');
  s.destroy();
});

test('edit, move, delete and add are undoable; numbers are never reused', async () => {
  const { h, s } = await fresh();
  const a = s.addNote({ page: 1, anchor: { x: 0.7276, y: 0.3348 } }, { text: 'Date moved.' });
  const b = s.addNote({ page: null }, { text: 'Spelling.' });
  s.setText(a.id, 'The date moved to the 14th.');
  assert.equal(s.state.byId.get(a.id)!.note.transcript.text, 'The date moved to the 14th.');
  s.move(a.id, { x: 0.1408, y: 0.4212 });
  assert.equal(s.state.byId.get(a.id)!.note.context?.text, 'Our 85 volunteers gave 3,400 hours last year.');
  s.deleteNote(b.id);
  assert.equal(s.state.byId.has(b.id), false);
  assert.equal(s.state.undoLabel, 'Delete note 2');
  s.undo();
  assert.equal(s.state.byId.has(b.id), true);
  s.undo();
  assert.equal(s.state.byId.get(a.id)!.note.context?.text.startsWith('Construction starts'), true);
  s.undo();
  assert.equal(s.state.byId.get(a.id)!.note.transcript.text, 'Date moved.');
  s.redo();
  s.redo();
  assert.equal(s.state.byId.get(a.id)!.note.anchor?.x, 0.1408);
  s.deleteNote(b.id);
  const c = s.addNote({ page: null }, { text: 'Third.' });
  assert.equal(c.number, 3);
  s.undo(); // the add
  assert.equal(s.state.byId.has(c.id), false);
  assert.equal(s.addNote({ page: null }, { text: 'Fourth.' }).number, 4);
  await s.flush();
  assert.equal(saved(h).nextNumber, 5);
  assert.equal(saved(h).notes.find(n => n.id === b.id)?.deleted, true, 'a deleted note stays in the file');
  s.destroy();
});

test('send: crops, revs, the send block and the message; then the agent replies', async () => {
  const { h, s } = await fresh();
  assert.equal(s.state.agent.caughtUp, true, 'nothing sent, nothing to wait for');
  const a = s.addNote({ page: 1, anchor: { x: 0.7276, y: 0.3348 } }, { text: 'The build day moved to the 14th.' });
  const b = s.addNote({ page: null }, { text: 'Use the full name.' });
  assert.deepEqual(s.state.toSend, { notes: 2, replies: 0, transcribing: 0, empty: 0 });
  const out = await s.send();
  assert.equal(out.notes, 2);
  assert.equal(out.copied, true);
  assert.equal(h.copied[0], out.message);
  assert.match(out.message, /^I left voice notes on "\/Volumes\/Example\/Grants\/riverbend.pdf" in Heresay\./);
  assert.match(out.message, /read "\/Volumes\/Example\/Grants\/riverbend.heresay\/AGENT-INSTRUCTIONS.md"/);
  const n = saved(h);
  assert.deepEqual(n.send, { seq: 1, next: 'answer' });
  assert.equal(n.notes.find(x => x.id === a.id)!.sentRev, 1);
  assert.equal(n.notes.find(x => x.id === a.id)!.crop, `crops/${a.id}.png`);
  assert.equal(n.notes.find(x => x.id === b.id)!.crop, null, 'a whole-document note has no crop');
  assert.ok(h.crops.has(a.id));
  assert.equal(s.state.counts.waiting, 2);
  assert.equal(s.state.agent.caughtUp, false);
  await assert.rejects(s.send(), /Nothing new to send/);

  const replied: unknown[] = [];
  s.on('replied', d => replied.push(d));
  const agent: AgentFile = {
    format: 1, round: 1, agent: { name: 'Claude Code' },
    changes: [{ id: 'r1-c1', note: 1, rev: 1, page: 1, quote: 'Construction starts on 12 March 2027', replacement: 'Construction starts on 14 March 2027', why: 'You said so.' }],
    messages: [{ id: 'r1-m1', note: 2, rev: 1, kind: 'question', text: 'Which full name?' }],
    finished: { send: 1, summary: '1 change, 1 question' },
  };
  h.files.set('agent', JSON.stringify(agent));
  h.emit('agentChanged', {});
  await tick(5);
  assert.deepEqual(replied, [{ name: 'Claude Code', changes: 1, questions: 1, answers: 0, declines: 0 }]);
  const st = s.state;
  assert.equal(st.agent.name, 'Claude Code');
  assert.equal(st.agent.caughtUp, true);
  assert.equal(st.byId.get(a.id)!.status, 'to-review');
  assert.equal(st.byId.get(b.id)!.status, 'question');
  assert.equal(st.counts.needsYou, 2);
  const ch = st.byId.get(a.id)!.changes[0]!;
  const page1 = (await doc.pageItems(1)).text;
  assert.equal(page1.slice(ch.at!.start, ch.at!.end), 'Construction starts on 12 March 2027');
  assert.equal(ch.hunks.length, 1);
  assert.equal(page1.slice(ch.hunks[0]!.start, ch.hunks[0]!.end), '12');
  assert.equal(ch.hunks[0]!.insert, '14');
  assert.equal(st.byId.get(a.id)!.thread[0]?.kind, 'change');

  // Decide, undo, decide all.
  s.decide('r1-c1', 'accepted');
  assert.equal(s.state.byId.get(a.id)!.status, 'decided');
  assert.equal(s.state.accepted, 1);
  s.undo();
  assert.equal(s.state.byId.get(a.id)!.status, 'to-review');
  assert.equal(s.decideAll('rejected'), 1);
  assert.equal(s.state.byId.get(a.id)!.changes[0]!.verdict, 'rejected');
  s.undo();
  assert.equal(s.state.undecided, 1);

  // A reply makes the note "Not sent" again and goes with the next Send.
  s.addReply(b.id, { text: 'The Millbrook Neighbourhood Fund.' });
  assert.equal(s.state.byId.get(b.id)!.status, 'draft');
  assert.deepEqual(s.state.toSend, { notes: 0, replies: 1, transcribing: 0, empty: 0 });
  const thread = s.state.byId.get(b.id)!.thread;
  assert.deepEqual(thread.map(t => `${t.from}:${t.kind}:${t.rev}`), ['agent:question:1', 'you:reply:2']);
  const second = await s.send();
  assert.equal(second.replies, 1);
  assert.equal(s.state.byId.get(b.id)!.status, 'waiting');
  assert.equal(saved(h).notes.find(x => x.id === b.id)!.sentRev, 2);
  s.destroy();
});

test('editing a sent note makes it "Not sent"; undo puts it back', async () => {
  const { s } = await fresh();
  const a = s.addNote({ page: 1, anchor: { x: 0.7276, y: 0.3348 } }, { text: 'Date.' });
  await s.send();
  assert.equal(s.state.byId.get(a.id)!.status, 'waiting');
  s.setText(a.id, 'Date, again.');
  assert.equal(s.state.byId.get(a.id)!.note.rev, 2);
  assert.equal(s.state.byId.get(a.id)!.status, 'draft');
  s.setText(a.id, 'Date, a third time.');
  assert.equal(s.state.byId.get(a.id)!.note.rev, 2, 'one new rev per Send');
  s.undo();
  s.undo();
  assert.equal(s.state.byId.get(a.id)!.note.rev, 1);
  assert.equal(s.state.byId.get(a.id)!.status, 'waiting');
  s.destroy();
});

test('the fixture opens with the statuses PROTOCOL describes', async () => {
  const { s } = await fresh(fixtureFiles());
  const st = s.state;
  const by = (k: number) => st.notes.find(n => n.number === k)!;
  assert.deepEqual(st.notes.map(n => [n.number, n.status]), [
    [5, 'declined'], [3, 'answered'], [1, 'decided'], [2, 'to-review'], [4, 'decided'], [6, 'draft'],
  ].sort((x, y) => st.notes.findIndex(n => n.number === x[0]) - st.notes.findIndex(n => n.number === y[0])));
  assert.equal(st.notes[0]!.number, 5, 'whole-document notes come first');
  assert.equal(by(2).changes[0]!.flag, null);
  assert.equal(by(4).changes[0]!.kind, 'describe');
  assert.ok(by(4).changes[0]!.area);
  assert.deepEqual(by(2).thread.map(t => `${t.from}:${t.kind}:${t.rev}`), ['agent:question:1', 'you:reply:2', 'agent:change:2']);
  assert.equal(st.badItems.length, 0);
  assert.equal(st.counts.total, 6);
  assert.equal(st.accepted, 1);
  assert.match(s.changeList(), /1\. Page 1, note 1: replace "Construction starts on 12 March 2027" with "Construction starts on 14 March 2027"/);
  s.destroy();
});

test('a broken agent.json is retried, then reported with its line; bad items are listed', async () => {
  const files = fixtureFiles();
  const { h, s } = await fresh(files);
  const errors: unknown[] = [];
  s.on('agentError', e => errors.push(e));
  h.files.set('agent', '{\n  "format": 1,\n  "round": 1,\n  "changes": [\n    {"id": "r1-c1",}\n  ]\n}');
  h.emit('agentChanged', {});
  await tick(60);
  const e = s.state.agentError;
  if (e?.kind !== 'parse') throw new Error(`expected a parse error, got ${JSON.stringify(e)}`);
  assert.equal(e.line, 5);
  assert.match(e.fixRequest, /^Your agent.json has a mistake: line 5: .+\. Run heresay-mcp check and fix it\.$/);
  assert.equal(errors.length, 1);
  assert.equal(s.state.notes.find(n => n.number === 1)!.status, 'decided', 'the last good copy is still shown');

  const bad = JSON.parse(files.agent) as AgentFile;
  bad.changes!.push({ id: 'r1-c9', note: 9, rev: 1, page: 1, quote: 'abc', replacement: 'x' });
  bad.messages!.push({ id: 'r1-m1', note: 1, rev: 1, kind: 'answer', text: 'Repeated id.' });
  bad.messages!.push({ id: 'r1-m8', note: 6, rev: 1, kind: 'answer', text: 'Note 6 was never sent.' });
  h.files.set('agent', JSON.stringify(bad));
  await s.reloadAgent();
  assert.equal(s.state.agentError, null);
  assert.deepEqual(s.state.badItems.map(b => b.reason), [
    "Change r1-c9 names note 9, which doesn't exist.",
    'The id r1-m1 is used twice; the first one counts.',
    "Message r1-m8 is about note 6, which wasn't sent.",
  ]);
  h.files.set('agent', JSON.stringify({ ...bad, round: 2 }));
  await s.reloadAgent();
  const later: Store['state'] = s.state;
  assert.equal(later.agentError?.kind, 'round');
  s.destroy();
});

test('R2: undoing an edit after Send makes the note "Not sent" again', async () => {
  const { s } = await fresh();
  const a = s.addNote({ page: null }, { text: 'First words.' });
  s.setText(a.id, 'Better words.');
  await s.send();
  assert.equal(s.state.byId.get(a.id)!.status, 'waiting');
  s.undo();
  const v = s.state.byId.get(a.id)!;
  assert.equal(v.note.transcript.text, 'First words.');
  assert.equal(v.status, 'draft', 'the agent has "Better words.", so the change must be sent');
  assert.equal(v.note.rev, 2);
  s.destroy();
});

test('R14: undoing a note typed over while its words were on their way brings back the words', async () => {
  const { h, s } = await fresh();
  const { id, audioId } = s.addNote({ page: null }, { record: true });
  s.recorded({ audioId: audioId!, durationMs: 2000, peakDbfs: -12, silent: false });
  s.setText(id, 'Typed while waiting.');
  h.emit('transcript', { audioId: audioId!, text: 'The spoken words.', engine: 'E', locale: 'en-US' });
  assert.equal(s.state.byId.get(id)!.note.transcript.text, 'Typed while waiting.', 'typed words win');
  s.undo();
  const t = s.state.byId.get(id)!.note.transcript;
  assert.equal(t.state, 'done', 'not "Transcribing…" for ever');
  assert.equal(t.text, 'The spoken words.');
  s.destroy();
});

test('R10: a Send whose save fails sends nothing and can be tried again', async () => {
  const { h, s } = await fresh();
  const a = s.addNote({ page: null }, { text: 'Kept for later.' });
  await s.flush();
  h.failWrites = 'E_IO: disk full';
  await assert.rejects(s.send(), /E_IO/);
  assert.deepEqual(h.copied, [], 'no message to paste');
  assert.equal(s.state.byId.get(a.id)!.note.sentRev, 0);
  assert.equal(s.state.byId.get(a.id)!.status, 'draft');
  assert.equal(s.state.send, null);
  assert.equal(s.state.agent.caughtUp, true, 'nothing is waiting for the agent');
  assert.deepEqual(s.state.toSend, { notes: 1, replies: 0, transcribing: 0, empty: 0 });
  h.failWrites = null;
  const out = await s.send();
  assert.equal(out.notes, 1);
  assert.deepEqual(saved(h).send, { seq: 1, next: 'answer' });
  assert.equal(saved(h).notes[0]!.sentRev, 1);
  s.destroy();
});

test('R10: Make next version whose save fails is not waiting for a version', async () => {
  const { h, s } = await fresh(fixtureFiles());
  const before = s.state.send;
  h.failWrites = 'E_IO: disk full';
  await assert.rejects(s.makeNextVersion(), /E_IO/);
  assert.deepEqual(s.state.send, before);
  assert.deepEqual(h.copied, []);
  s.destroy();
});

test('R11: the next version waits while a note or a spoken reply is still being transcribed', async () => {
  const { h, s } = await fresh(fixtureFiles());
  const q = s.state.notes.find(v => v.number === 2)!;
  const { audioId } = s.addReply(q.id, { record: true });
  s.recorded({ audioId: audioId!, durationMs: 1500, peakDbfs: -12, silent: false });
  assert.deepEqual(s.transcribing(), { notes: 0, replies: 1 });
  await assert.rejects(s.startNextRound({ ...doc, sha256: 'b'.repeat(64) }), /E_TRANSCRIBING/);
  assert.equal(h.startRoundArgs, null, 'nothing was started');
  h.emit('transcript', { audioId: audioId!, text: 'Yes, 58.', engine: 'E', locale: 'en-US' });
  assert.deepEqual(s.transcribing(), { notes: 0, replies: 0 });
  s.destroy();
});

test('R12: removing a reply never marks a note edited before a reload as sent', async () => {
  const { h, s } = await fresh();
  const a = s.addNote({ page: null }, { text: 'Version one.' });
  await s.send();
  s.setText(a.id, 'Version two, not sent yet.');
  await s.flush();
  s.destroy();
  // Reload: the store no longer remembers which notes this window changed.
  const s2 = await openStore({ host: h, session: session({ pdfSha256: doc.sha256 }), doc, agentRetryMs: 5 });
  await tick(0);
  assert.equal(s2.state.byId.get(a.id)!.status, 'draft');
  const { audioId } = s2.addReply(a.id, { record: true });
  s2.recordingCancelled(audioId!);
  const v = s2.state.byId.get(a.id)!;
  assert.equal(v.note.rev, 2);
  assert.equal(v.status, 'draft', 'the edit still has to be sent');
  // Within one window, a reply added and taken back leaves a sent note as it was.
  const b = s2.addNote({ page: null }, { text: 'Sent as is.' });
  await s2.send();
  const r = s2.addReply(b.id, { record: true });
  s2.recordingCancelled(r.audioId!);
  assert.equal(s2.state.byId.get(b.id)!.status, 'waiting');
  s2.destroy();
});

test('a failed save says which note, keeps everything in memory, and Try again saves it', async () => {
  const { h, s } = await fresh();
  await s.flush();
  h.failWrites = 'E_IO: disk full';
  const fails: unknown[] = [];
  s.on('saveFailed', f => fails.push(f));
  const a = s.addNote({ page: null }, { text: 'Kept.' });
  await tick(200);
  assert.deepEqual(s.state.save, { state: 'failed', message: 'E_IO: disk full', noteNumber: a.number });
  assert.equal(fails.length, 1);
  h.failWrites = null;
  await s.retrySave();
  assert.deepEqual(s.state.save, { state: 'saved' });
  assert.equal(saved(h).notes.length, 1);
  s.destroy();
});

test('a newer notes.json opens read-only and is never overwritten', async () => {
  const newer = JSON.stringify({ ...JSON.parse(fx('notes.json')), format: 2 });
  const { h, s } = await fresh({ notes: newer, text: fx('text.json') });
  assert.equal(s.state.readOnly, true);
  assert.throws(() => s.addNote({ page: null }, { text: 'x' }), /E_READ_ONLY/);
  await s.flush();
  assert.equal(h.files.get('notes'), newer);
  s.destroy();
});

test('pending transcripts are asked for again when a review opens', async () => {
  const n = JSON.parse(fx('notes.json')) as NotesFile;
  n.notes[0]!.transcript.state = 'pending';
  const { h, s } = await fresh({ notes: JSON.stringify(n), text: fx('text.json'), agent: fx('agent.json') });
  assert.deepEqual(h.transcribed, ['n-d4te1c2m-1']);
  s.destroy();
});

test('make next version, then round 2: carried notes move to their text and the Check list is filled', async () => {
  const { h, s } = await fresh(fixtureFiles());
  const out = await s.makeNextVersion();
  assert.equal(out.accepted, 1);
  assert.match(out.message, /^I've accepted changes on "\/Volumes\/Example\/Grants\/riverbend.pdf"/);
  assert.deepEqual(saved(h).send, { seq: 3, next: 'apply' });

  // Version 2: the accepted change applied (same length, so the text items keep their offsets).
  const swap = (t: string) => t.replace('Construction starts on 12 March 2027', 'Construction starts on 14 March 2027');
  const v2: StoreDoc & { sha256: string } = {
    sha256: 'a'.repeat(64),
    pageCount: doc.pageCount,
    textFile: async sha => { const t = await doc.textFile(sha); return { ...t, pages: t.pages.map(p => ({ ...p, text: swap(p.text) })) }; },
    pageItems: async n => { const p = await doc.pageItems(n); return { ...p, text: swap(p.text) }; },
    renderCrop: doc.renderCrop,
  };
  const sess = await s.startNextRound(v2);
  assert.equal(sess.round, 2);
  const n2 = JSON.parse(h.startRoundArgs!.notes) as NotesFile;
  assert.deepEqual(validate(notesSchema, n2), []);
  assert.equal(n2.round.n, 2);
  assert.equal(n2.round.pdfSha256, 'a'.repeat(64));
  assert.deepEqual(n2.send, { seq: 3, next: 'answer' });
  assert.equal(n2.nextNumber, 8);
  assert.deepEqual(n2.decisions, {});
  assert.deepEqual(n2.notes.map(n => n.number), [2, 6], 'to-review and draft notes carry; answered, declined and decided ones stay');
  const vol = n2.notes[0]!;
  assert.equal(vol.sentRev, 0);
  assert.equal(vol.rev, 2);
  assert.deepEqual(vol.replies, []);
  assert.equal(vol.crop, null);
  assert.deepEqual(vol.earlier.map(e => `${e.from}:${e.kind ?? ''}`), ['agent:question', 'you:', 'agent:change']);
  assert.equal(vol.earlier[2]!.text, 'Replace "Our 85 volunteers" with "Our 58 volunteers" (not decided)');
  assert.equal(vol.anchorStale, undefined);
  assert.equal(vol.context?.text, 'Our 85 volunteers gave 3,400 hours last year.');
  assert.deepEqual(n2.check, [{ change: 'r1-c1', page: 1, quote: 'Construction starts on 12 March 2027', replacement: 'Construction starts on 14 March 2027', found: true }]);
  // The store now shows round 2, and nothing is waiting for the agent although send.seq carried over.
  assert.equal(s.state.round, 2);
  assert.equal(s.state.agent.caughtUp, true);
  assert.equal(s.state.agent.finished, null);
  assert.deepEqual(s.state.notes.map(n => n.status), ['draft', 'draft']);
  assert.equal(s.state.check.length, 1);
  const added = s.addCheckNote('r1-c1');
  assert.equal(added.number, 8);
  assert.match(s.state.byId.get(added.id)!.note.transcript.text, /^This accepted change is missing: replace "Construction/);
  // The first Send of round 2 waits for an answer to seq 4.
  await s.send();
  assert.deepEqual(saved(h).send, { seq: 4, next: 'answer' });
  assert.equal(s.state.agent.caughtUp, false);
  s.destroy();
});

test('round 2: accepted changes with no quote are listed to check by eye, in this window only', async () => {
  const files = fixtureFiles();
  const n = JSON.parse(files.notes) as NotesFile;
  n.decisions['r1-c2'] = { verdict: 'accepted' };
  const { h, s } = await fresh({ ...files, notes: JSON.stringify(n) });
  assert.equal(s.state.checkByEye.length, 0);
  await s.makeNextVersion();
  await s.startNextRound({ ...doc, sha256: 'a'.repeat(64) });
  assert.deepEqual(s.state.checkByEye.map(c => [c.change, c.page]), [['r1-c2', 2]]);
  assert.match(s.state.checkByEye[0]!.describe, /^Add a row "Public liability insurance/);
  // notes.json's Check list keeps to quote changes (PROTOCOL.md §7).
  const n2 = JSON.parse(h.startRoundArgs!.notes) as NotesFile;
  assert.deepEqual(n2.check.map(c => c.change), ['r1-c1']);
  assert.deepEqual(validate(notesSchema, n2), []);
  s.destroy();
});

test.after(async () => { await doc.close(); });

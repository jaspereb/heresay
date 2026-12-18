// DemoHost: the in-memory host behind /demo/. It must behave like the Mac app's bridge for the files, and run the demo
// agent and the "rebuild" of version 2 on its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentFile, NotesFile, TextFile } from '../../src/protocol/types.ts';
import { createDemoHost } from '../../src/host/demo.ts';
import { decide, demoState, reply, send } from './helpers.ts';

const state = demoState();
const make = (onRound?: (n: number) => void) =>
  createDemoHost({ loadState: async () => structuredClone(state), replyDelayMs: 5, rebuildDelayMs: 5, onRound });
const next = <T>(host: ReturnType<typeof make>, e: 'agentChanged' | 'pdfChanged') =>
  new Promise<T>((resolve) => { const off = host.on(e, (d) => { off(); resolve(d as T); }); });
const rejects = async (p: Promise<unknown>, code: string) => assert.rejects(p, (e: Error) => e.message.startsWith(`${code}:`));

test('the demo opens the sample in round 1 with three unsent notes', async () => {
  const host = make();
  assert.equal(host.kind, 'demo');
  assert.deepEqual(host.caps, { record: false, connect: false, reveal: false });
  const hello = await host.hello();
  assert.equal(hello.macOS, null);
  assert.equal(hello.speech, 'unavailable');
  const session = await host.session();
  assert.equal(session?.pdfName, 'Riverbend grant application.pdf');
  assert.equal(session?.round, 1);
  assert.equal(session?.isSample, true);
  assert.equal(session?.pdfSha256, state.v1.sha256);
  assert.equal(host.pdfUrl('current'), 'sample/v1.pdf');
  const notes = JSON.parse((await host.read('notes'))!) as NotesFile;
  assert.deepEqual(notes.notes.map((n) => [n.number, n.sentRev, n.audio]), [[1, 0, null], [2, 0, null], [3, 0, null]]);
  assert.match(notes.app, /^Heresay /);
  assert.equal((JSON.parse((await host.read('text'))!) as TextFile).pdfSha256, state.v1.sha256);
  assert.equal(await host.read('agent'), null);
  assert.equal(host.readAloud, undefined, 'Node has no speechSynthesis, so no ▶');
});

test('writes are checked like the Mac bridge checks them', async () => {
  const host = make();
  const notes = JSON.parse((await host.read('notes'))!) as NotesFile;
  await rejects(host.write('notes', '{'), 'E_INVALID');
  await rejects(host.write('notes', JSON.stringify({ ...notes, format: 2 })), 'E_INVALID');
  await rejects(host.write('notes', JSON.stringify({ ...notes, round: { ...notes.round, n: 2 } })), 'E_ROUND');
  await rejects(host.write('notes', JSON.stringify({ ...notes, review: { ...notes.review, id: 'h-00000000' } })), 'E_INVALID');
  await rejects(host.write('text', JSON.stringify({ ...state.text, pdfSha256: '0'.repeat(64) })), 'E_HASH');
  await host.write('text', JSON.stringify(state.text));
  await rejects(host.record('n-abcdefgh-1'), 'E_NO_MIC');
  await rejects(host.startRound('{}', '{}'), 'E_PDF_CHANGED');
});

test('a whole demo: send, reply, accept, make version 2, start round 2', async () => {
  const rounds: number[] = [];
  const host = make((n) => rounds.push(n));
  let notes = JSON.parse((await host.read('notes'))!) as NotesFile;

  notes = send(notes);
  const replied = next(host, 'agentChanged');
  await host.write('notes', JSON.stringify(notes));
  await replied;
  let agent = JSON.parse((await host.read('agent'))!) as AgentFile;
  assert.deepEqual([agent.changes?.length, agent.messages?.[0]?.kind], [2, 'question']);

  notes = send(reply(notes, 2, '58 is right.'));
  const again = next(host, 'agentChanged');
  await host.write('notes', JSON.stringify(notes));
  await again;
  agent = JSON.parse((await host.read('agent'))!) as AgentFile;
  assert.equal(agent.changes?.length, 3);

  notes = send(decide(notes, { 'r1-c1': 'accepted', 'r1-c2': 'accepted', 'r1-c3': 'accepted' }), 'apply');
  const applied = next(host, 'agentChanged');
  const rebuilt = next<{ sha256: string }>(host, 'pdfChanged');
  await host.write('notes', JSON.stringify(notes));
  await applied;
  assert.equal(host.pdfUrl('incoming'), 'sample/no-new-version.pdf', 'version 2 appears only after the rebuild');
  const { sha256 } = await rebuilt;
  assert.equal(sha256, state.v2['date-source-v58']!.sha256);
  assert.equal(host.pdfUrl('incoming'), 'sample/v2.pdf');
  assert.equal((await host.session())?.incomingSha256, sha256);

  // Start round 2 (the UI builds these files; here a minimal version of them).
  const round2: NotesFile = { ...notes, round: { n: 2, pdfSha256: sha256 }, send: { seq: notes.send!.seq, next: 'answer' },
    notes: [], decisions: {}, check: [] };
  const text: TextFile = { ...state.text, pdfSha256: sha256 };
  await rejects(host.startRound(JSON.stringify(round2), JSON.stringify({ ...text, pdfSha256: state.v1.sha256 })), 'E_PDF_CHANGED');
  const session = await host.startRound(JSON.stringify(round2), JSON.stringify(text));
  assert.deepEqual([session.round, session.pdfSha256, session.incomingSha256], [2, sha256, null]);
  assert.deepEqual(rounds, [2]);
  assert.equal(host.pdfUrl('current'), 'sample/v2.pdf');
  assert.equal(await host.read('agent'), null, 'agent.json starts empty in a new round');
  await rejects(host.write('notes', JSON.stringify(notes)), 'E_ROUND');
});

test('a rejected change stays out of version 2', async () => {
  const host = make();
  let notes = JSON.parse((await host.read('notes'))!) as NotesFile;
  notes = send(notes);
  const replied = next(host, 'agentChanged');
  await host.write('notes', JSON.stringify(notes));
  await replied;
  notes = send(decide(notes, { 'r1-c1': 'rejected', 'r1-c2': 'accepted' }), 'apply');
  const rebuilt = next<{ sha256: string }>(host, 'pdfChanged');
  await host.write('notes', JSON.stringify(notes));
  assert.equal((await rebuilt).sha256, state.v2['source']!.sha256);
  assert.equal(host.pdfUrl('incoming'), 'sample/v2-source.pdf');
});

test('events can be unsubscribed', async () => {
  const host = make();
  let calls = 0;
  const off = host.on('agentChanged', () => { calls++; });
  off();
  const notes = send(JSON.parse((await host.read('notes'))!) as NotesFile);
  const replied = next(host, 'agentChanged');
  await host.write('notes', JSON.stringify(notes));
  await replied;
  assert.equal(calls, 0);
});

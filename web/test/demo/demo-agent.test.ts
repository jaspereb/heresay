// The demo agent's script (SPEC §10): what it says to the sample notes, to replies, to the visitor's own notes, and
// which prepared version 2 it picks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentFile, NotesFile, QuoteChange } from '../../src/protocol/types.ts';
import { pick, respond } from '../../src/host/demo-agent.ts';
import { findQuote } from '../../src/core/anchor.ts';
import { validate, type Schema } from '../lib/schema-lite.ts';
import { readJson } from '../lib/repo.ts';
import { addNote, clone, decide, demoState, reply, script, send } from './helpers.ts';

const agentSchema = readJson<Schema>('protocol/schema/agent.schema.json');
const state = demoState();
const s = script();

function turn(notes: NotesFile, prev: AgentFile | null): AgentFile {
  const t = respond(s, notes, prev);
  assert.ok(t, 'the agent replies');
  assert.deepEqual(validate(agentSchema, t.agent), [], 'agent.json matches its schema');
  return t.agent;
}
const quoteChanges = (a: AgentFile) => (a.changes ?? []).filter((c): c is QuoteChange => 'quote' in c);

test('nothing to do before the first Send', () => {
  assert.equal(respond(s, state.notes, null), null);
});

test('the first Send gets two changes and a question, each on its note', () => {
  const notes = send(state.notes);
  const a = turn(notes, null);
  assert.equal(a.agent?.name, 'Demo agent (a script, not AI)');
  assert.deepEqual(a.changes?.map((c) => [c.id, c.note, c.rev]), [['r1-c1', 1, 1], ['r1-c2', 3, 1]]);
  assert.deepEqual(a.messages?.map((m) => [m.id, m.note, m.kind]), [['r1-m1', 2, 'question']]);
  assert.deepEqual(a.finished, { send: 1, summary: '2 changes, 1 question' });
  // Every quote lands on the page, inside its note's nearby text.
  const pages = state.text.pages.map((p) => p.text);
  for (const c of quoteChanges(a)) {
    const note = notes.notes.find((n) => n.number === c.note)!;
    const found = findQuote(pages, c.page, c.quote, [note.context!.start, note.context!.end]);
    assert.equal(found.result, 'found', `${c.id}: ${JSON.stringify(found)}`);
  }
  // A second wake-up for the same Send changes nothing.
  assert.equal(respond(s, notes, a), null);
});

test('answering the question with 58 or 85 gets the matching change; anything else is asked again', () => {
  let notes = send(state.notes);
  const first = turn(notes, null);
  for (const [answer, key] of [['58 is right.', 'v58'], ['It’s eighty-five, page 2 is old.', 'v85']] as const) {
    const n = send(reply(notes, 2, answer));
    const a = turn(n, first);
    const want = s.changes.find((c) => c.key === key)!;
    const added = quoteChanges(a).at(-1)!;
    assert.deepEqual([added.id, added.note, added.rev, added.quote, added.replacement], ['r1-c3', 2, 2, want.quote, want.replacement]);
    assert.equal(a.finished?.summary, '1 change');
    assert.equal(findQuote(state.text.pages.map((p) => p.text), added.page, added.quote, null).result, 'found');
  }
  notes = send(reply(notes, 2, 'Not sure, check with the treasurer.'));
  const unsure = turn(notes, first);
  assert.deepEqual(unsure.messages?.at(-1), { id: 'r1-m2', note: 2, rev: 2, kind: 'question', text: s.answer.unclear });
  const settled = turn(send(reply(notes, 2, '58')), unsure);
  assert.equal(quoteChanges(settled).at(-1)?.replacement, 'Our 58 volunteers');
});

test('the visitor’s own notes, edited sample notes and other replies get an honest answer', () => {
  let notes = addNote(state.notes, 'Make the title shorter.');
  notes.notes[0]!.transcript.text = 'The date is wrong.';
  notes = send(notes);
  const a = turn(notes, null);
  const said = (n: number) => a.messages?.filter((m) => m.note === n).map((m) => [m.kind, m.text]);
  assert.deepEqual(said(4), [['answer', 'I’m a script, so I can’t read new notes. A real agent would reply here.']]);
  assert.deepEqual(said(1), [['answer', s.messages.changedNote]]);
  assert.equal(a.changes?.length, 1, 'only the untouched source note gets its change');

  const b = turn(send(reply(notes, 3, 'Thanks.')), a);
  assert.deepEqual(b.messages?.at(-1), { id: 'r1-m4', note: 3, rev: 2, kind: 'answer', text: s.messages.reply });
});

test('deleted and unsent notes get nothing', () => {
  const notes = clone(state.notes);
  notes.notes[0]!.deleted = true;
  const sent = send(notes);
  sent.notes[1]!.sentRev = 0;
  const a = turn(sent, null);
  assert.deepEqual([...(a.changes ?? []), ...(a.messages ?? [])].map((x) => x.note), [3]);
});

test('Make next version applies the accepted changes and picks the matching version 2', () => {
  let notes = send(state.notes);
  const first = turn(notes, null);
  notes = send(reply(notes, 2, '58'));
  const second = turn(notes, first);
  const cases: [Record<string, 'accepted' | 'rejected'>, string][] = [
    [{ 'r1-c1': 'accepted', 'r1-c2': 'accepted', 'r1-c3': 'accepted' }, 'date-source-v58'],
    [{ 'r1-c1': 'accepted', 'r1-c2': 'rejected', 'r1-c3': 'accepted' }, 'date-v58'],
    [{ 'r1-c2': 'accepted' }, 'source'],
  ];
  for (const [verdicts, key] of cases) {
    const n = send(decide(notes, verdicts), 'apply');
    const t = respond(s, n, second)!;
    assert.equal(t.version, key);
    assert.ok(state.v2[key], `a prepared version 2 exists for ${key}`);
    const accepted = Object.keys(verdicts).filter((id) => verdicts[id] === 'accepted');
    assert.deepEqual(Object.keys(t.agent.applied ?? {}).sort(), accepted.sort());
    assert.equal(t.agent.finished?.send, n.send!.seq);
    assert.match(t.agent.finished!.summary, /^Made version 2 with \d accepted changes?\.$/);
  }
  // Changes on a deleted note are never applied.
  const gone = send(decide(notes, { 'r1-c1': 'accepted', 'r1-c2': 'accepted' }), 'apply');
  gone.notes.find((x) => x.number === 1)!.deleted = true;
  assert.equal(respond(s, gone, second)?.version, 'source');
});

test('every set of changes the visitor can accept has a prepared version 2', () => {
  const keys = Object.keys(state.v2).sort();
  const want: string[] = [];
  for (const d of ['', 'date']) for (const so of ['', 'source']) for (const v of ['', 'v58', 'v85']) {
    const k = [d, so, v].filter(Boolean).join('-');
    if (k) want.push(k);
  }
  assert.deepEqual(keys, want.sort());
});

test('after round 1 the script says its part is over', () => {
  const notes = clone(state.notes);
  notes.round.n = 2;
  const a = turn(send(notes), null);
  assert.deepEqual(new Set(a.messages?.map((m) => m.text)), new Set([s.messages.laterRound]));
  assert.equal(a.changes?.length, 0);
});

test('pick() reads 58 or 85 from a reply', () => {
  assert.equal(pick('58'), 58);
  assert.equal(pick('58 is right'), 58);
  assert.equal(pick('Fifty-eight.'), 58);
  assert.equal(pick('85, page 2 is out of date'), 85);
  assert.equal(pick('58 not 85'), null);
  assert.equal(pick('no idea'), null);
  assert.equal(pick('1,858 people'), null);
  assert.equal(pick('585'), null);
});

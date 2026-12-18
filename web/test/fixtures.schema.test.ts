// Checks the protocol fixture (protocol/fixtures/riverbend.*) against the schemas and against itself,
// and that the schemas refuse what they should.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AgentFile, NotesFile, TextFile } from '../src/protocol/types.ts';
import { validate, type Schema } from './lib/schema-lite.ts';
import { fixture, readJson, repo } from './lib/repo.ts';

const schemas = {
  notes: readJson<Schema>('protocol/schema/notes.schema.json'),
  agent: readJson<Schema>('protocol/schema/agent.schema.json'),
  text: readJson<Schema>('protocol/schema/text.schema.json'),
};
const notes = readJson<NotesFile>('protocol/fixtures/riverbend.heresay/notes.json');
const agent = readJson<AgentFile>('protocol/fixtures/riverbend.heresay/agent.json');
const text = readJson<TextFile>('protocol/fixtures/riverbend.heresay/text.json');
const pdf = readFileSync(repo('protocol/fixtures/riverbend.pdf'));
const sha = createHash('sha256').update(pdf).digest('hex');

test('the fixture files validate against their schemas', () => {
  assert.deepEqual(validate(schemas.notes, notes), []);
  assert.deepEqual(validate(schemas.agent, agent), []);
  assert.deepEqual(validate(schemas.text, text), []);
});

test('the fixture PDF, its history copy, text.json and notes.json agree', () => {
  assert.equal(text.pdfSha256, sha);
  assert.equal(notes.round.pdfSha256, sha);
  assert.ok(readFileSync(fixture('history/round-1/document.pdf')).equals(pdf), 'history/round-1/document.pdf is the PDF');
  const pkg = readJson<{ dependencies: Record<string, string> }>('package.json');
  assert.equal(text.extractor, `pdfjs-dist ${pkg.dependencies['pdfjs-dist']}`);
  assert.equal(resolve(fixture('.'), notes.review.pdf), repo('protocol/fixtures/riverbend.pdf'));
  assert.equal(agent.round, notes.round.n);
  assert.ok(!existsSync(fixture('.gitignore')), 'the fixture has no .gitignore: tests check that the app writes one');
});

test('text.json is exactly what pdfjs-dist extracts from the PDF', async () => {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({ data: new Uint8Array(pdf), enableXfa: false });
  const doc = await task.promise;
  assert.equal(doc.numPages, text.pages.length);
  for (const p of text.pages) {
    const page = await doc.getPage(p.n);
    const vp = page.getViewport({ scale: 1 });
    let t = '';
    for (const it of (await page.getTextContent()).items) {
      if (!('str' in it)) continue;
      t += it.str.replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, ' ') + (it.hasEOL ? '\n' : '');
    }
    assert.equal(t, p.text, `page ${p.n} text`);
    assert.equal(Math.round(vp.width * 100) / 100, p.w);
    assert.equal(Math.round(vp.height * 100) / 100, p.h);
  }
  await task.destroy();
});

test('notes are consistent: ids, numbers, revs, nearby text, crops and audio', () => {
  const ids = new Set(notes.notes.map(n => n.id));
  assert.equal(ids.size, notes.notes.length, 'note ids are unique');
  const numbers = notes.notes.map(n => n.number);
  assert.equal(new Set(numbers).size, numbers.length, 'note numbers are unique');
  assert.ok(notes.nextNumber > Math.max(...numbers), 'nextNumber is above every number');
  for (const n of notes.notes) {
    assert.ok(n.sentRev <= n.rev, `${n.id}: sentRev <= rev`);
    for (const r of n.replies) assert.ok(r.rev >= 2 && r.rev <= n.rev, `${n.id}: reply rev`);
    if (n.page === null) {
      assert.equal(n.anchor, null); assert.equal(n.context, null); assert.equal(n.crop, null);
      continue;
    }
    const page = text.pages[n.page - 1];
    assert.ok(page, `${n.id}: page exists`);
    const c = n.context!;
    if (c.kind === 'sentence' || c.kind === 'box') assert.equal(page.text.slice(c.start, c.end), c.text, `${n.id}: context text`);
    if (c.kind !== 'none') {
      assert.equal(c.before, page.text.slice(Math.max(0, c.start - 300), c.start), `${n.id}: before`);
      assert.equal(c.after, page.text.slice(c.end, c.end + 300), `${n.id}: after`);
    }
    if (n.crop) {
      assert.equal(n.crop, `crops/${n.id}.png`);
      const png = readFileSync(fixture(n.crop));
      assert.ok(png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), `${n.id}: crop is a PNG`);
      assert.ok(png.length <= 2 * 1024 * 1024, `${n.id}: crop under 2 MB`);
    }
    if (n.audio) assert.ok(statSync(fixture(`audio/${n.audio.id}.m4a`)).size > 0, `${n.id}: audio file`);
  }
});

test("the agent's items name real notes at valid revs, and every quote is on its page once", () => {
  const byRef = (ref: number | string) => notes.notes.find(n => n.number === ref || n.id === ref);
  const items = [...(agent.changes ?? []), ...(agent.messages ?? [])];
  assert.equal(new Set(items.map(i => i.id)).size, items.length, 'item ids are unique');
  for (const it of items) {
    const n = byRef(it.note);
    assert.ok(n && !n.deleted, `${it.id}: names a note`);
    assert.ok(it.rev >= 1 && it.rev <= n.sentRev, `${it.id}: rev within the note's sentRev`);
  }
  for (const c of agent.changes ?? []) {
    if (!('quote' in c)) continue;
    const page = text.pages[c.page - 1]!.text;
    const re = new RegExp(c.quote.split(/\s+/).map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'), 'g');
    assert.equal([...page.matchAll(re)].length, 1, `${c.id}: quote found once on page ${c.page}`);
  }
  for (const id of Object.keys(notes.decisions)) assert.ok(agent.changes?.some(c => c.id === id), `decision ${id} names a change`);
});

test('the fixture AGENT-INSTRUCTIONS.md is the template, filled in', () => {
  const template = readFileSync(repo('protocol/AGENT-INSTRUCTIONS.md'), 'utf8');
  const filled = readFileSync(fixture('AGENT-INSTRUCTIONS.md'), 'utf8');
  assert.match(template, /\{\{pdfName\}\}/);
  assert.doesNotMatch(filled, /\{\{/);
  const pattern = template.split(/\{\{[a-zA-Z]+\}\}/).map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^\\n]+?');
  assert.match(filled, new RegExp(`^${pattern}$`));
});

test('the schemas refuse bad files', () => {
  const bad = <T>(schema: Schema, base: T, change: (copy: T) => void, why: string) => {
    const copy = structuredClone(base);
    change(copy);
    assert.notDeepEqual(validate(schema, copy), [], why);
  };
  type Loose = Record<string, any>;
  bad<Loose>(schemas.notes, notes, c => { c.extra = 1; }, 'unknown top-level key in notes.json');
  bad<Loose>(schemas.notes, notes, c => { c.format = 2; }, 'notes.json format 2');
  bad<Loose>(schemas.notes, notes, c => { c.notes[0].id = 'n-ABCDEFGH'; }, 'bad note id');
  bad<Loose>(schemas.notes, notes, c => { c.notes[0].transcript.text = 'bell\u0007'; }, 'control character');
  bad<Loose>(schemas.notes, notes, c => { c.notes[0].anchor = { x: 1.5, y: 0 }; }, 'anchor outside the page');
  bad<Loose>(schemas.notes, notes, c => { c.notes[0].anchor = { x: 0.1, y: 0.1, w: 0.2 }; }, 'box without h');
  bad<Loose>(schemas.notes, notes, c => { c.decisions['r1-c1'] = { verdict: 'maybe' }; }, 'bad verdict');
  bad<Loose>(schemas.notes, notes, c => { c.decisions['c1'] = { verdict: 'accepted' }; }, 'bad change id in decisions');
  bad<Loose>(schemas.notes, notes, c => { delete c.notes[0].crop; }, 'missing nullable field');
  bad<Loose>(schemas.agent, agent, c => { c.changes[0].describe = 'both'; }, 'quote and describe together');
  bad<Loose>(schemas.agent, agent, c => { delete c.changes[0].quote; }, 'replacement without quote');
  bad<Loose>(schemas.agent, agent, c => { c.changes[0] = { id: 'r1-c9', note: 1, rev: 1, page: 1 }; }, 'neither quote nor describe');
  bad<Loose>(schemas.agent, agent, c => { c.changes[0].quote = 'ab'; }, 'quote under 3 characters');
  bad<Loose>(schemas.agent, agent, c => { c.changes[0].replacement = 'x'.repeat(10_001); }, 'replacement over 10,000');
  bad<Loose>(schemas.agent, agent, c => { c.messages[0].kind = 'status'; }, 'bad message kind');
  bad<Loose>(schemas.agent, agent, c => { c.messages[0].id = 'r1-c1'; }, 'message with a change id');
  bad<Loose>(schemas.agent, agent, c => { c.messages[0].note = 0; }, 'note number 0');
  bad<Loose>(schemas.agent, agent, c => { delete c.round; }, 'no round');
  bad<Loose>(schemas.agent, agent, c => { c.applied = { 'r1-c1': { reason: 'x' } }; }, 'applied without ok');
  bad<Loose>(schemas.text, text, c => { c.pages[0].text = 'a\u0000b'; }, 'NUL in page text');
  bad<Loose>(schemas.text, text, c => { c.pdfSha256 = 'abc'; }, 'short hash');
  // And an agent.json with only the required fields, plus unknown keys, is fine.
  assert.deepEqual(validate(schemas.agent, { format: 1, round: 1, note: 'readers ignore unknown keys' }), []);
});

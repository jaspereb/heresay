// Runs protocol/vectors/check.json (68 cases, written from Swift's Check.report) against web/src/core/check.ts, plus
// cases of our own for the edges the vectors don't name. check.json's lines must be exactly heresay-mcp check's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { NotesFile, TextFile } from '../../src/protocol/types.ts';
import { readJson } from '../lib/repo.ts';
import type { VectorFile } from '../lib/vectors.ts';
import { checkReport, closestPassages, finish, printable, utf8Body, type PdfState } from '../../src/core/check.ts';

interface CheckCase {
  id: string; name: string;
  input: { notes: NotesFile; text: TextFile | null; agent?: string | null; agentBase64?: string; pdf: PdfState };
  expect: { code: 0 | 1; lines: string[] };
}

const vectors = readJson<VectorFile<CheckCase>>('protocol/vectors/check.json');

for (const c of vectors.cases) {
  test(`${c.id}: ${c.name}`, () => {
    const { notes, text, agent, agentBase64, pdf } = c.input;
    const bytes = agentBase64 !== undefined ? new Uint8Array(Buffer.from(agentBase64, 'base64'))
      : agent == null ? null : new TextEncoder().encode(agent);
    assert.deepEqual(checkReport(notes, text, bytes, pdf), c.expect);
  });
}

test('the vectors cover what check.json needs: at least 60 cases, every code, every pdf state', () => {
  assert.ok(vectors.cases.length >= 60);
  assert.deepEqual(new Set(vectors.cases.map(c => c.expect.code)), new Set([0, 1]));
  assert.deepEqual(new Set(vectors.cases.map(c => c.input.pdf)), new Set(['unchanged', 'rebuilt', 'missing']));
});

test('printable: control, separator and format characters', () => {
  assert.equal(printable('a\r\nb\rc\nd\te'), 'a b c d e');
  assert.equal(printable('x\u0007y\u0085z'), 'x y z');
  assert.equal(printable('l\u2028p\u2029q'), 'l p q');
  assert.equal(printable('bi\u202Edi\u200Bzw\u00ADs'), 'bidizws');
  assert.equal(printable('emoji 🌱 and é stay'), 'emoji 🌱 and é stay');
});

test('finish: 1,000 lines stay; 1,001 become 999 and "…and 2 more."', () => {
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}`);
  assert.equal(finish(lines(1000), 1).lines.length, 1000);
  const cut = finish(lines(1001), 1).lines;
  assert.equal(cut.length, 1000);
  assert.equal(cut[998], 'line 998');
  assert.equal(cut[999], '…and 2 more.');
});

test('utf8Body: a byte order mark is skipped; UTF-16, NUL and bad bytes are refused', () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  assert.deepEqual(utf8Body(new Uint8Array([0xef, 0xbb, 0xbf, ...enc('{}')])), enc('{}'));
  assert.equal(utf8Body(new Uint8Array([0xff, 0xfe, 0x7b, 0x00, 0x7d, 0x00])), null);
  assert.equal(utf8Body(new Uint8Array([0x7b, 0x00, 0x7d, 0x00])), null);
  assert.equal(utf8Body(new Uint8Array([0x7b, 0xe9, 0x7d])), null);
  assert.equal(utf8Body(new Uint8Array([0xed, 0xa0, 0x80])), null, 'an encoded surrogate is not UTF-8');
});

test('closestPassages: suggests the near miss, keeps the page text, and nothing when nothing is close', () => {
  const page = 'Construction starts on 12 March 2027 and\nfinishes by 30 June 2027.';
  assert.deepEqual(closestPassages(page, 'Construction starts on 12 March 2028', 1), ['Construction starts on 12 March 2027']);
  assert.deepEqual(closestPassages(page, 'Zebras enjoy quantum physics lectures', 1), []);
  assert.deepEqual(closestPassages(page, 'ab', 1), [], 'too short to suggest anything');
});

test('a big agent.json is refused before it is read', () => {
  const notes = vectors.cases.find(c => c.input.notes.send)!.input.notes;
  const big = new Uint8Array(5 * 1024 * 1024 + 1).fill(0x20);
  assert.deepEqual(checkReport(notes, null, big, 'unchanged'),
    { code: 1, lines: ["agent.json is larger than 5 MB. Remove what you don't need from it."] });
});

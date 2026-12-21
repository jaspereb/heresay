// Runs protocol/vectors/validate.json (written from Swift's ReviewFolder.validate and validateRoundStart) against
// web/src/core/validate.ts: the same answer, code and message for every case.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readJson } from '../lib/repo.ts';
import type { VectorFile } from '../lib/vectors.ts';
import { ProtocolError, validateRoundStart, validateWrite } from '../../src/core/validate.ts';

interface ValidateCase {
  id: string; name: string;
  input: { file: 'notes' | 'text' | 'round'; json?: string; notes?: string; text?: string;
    current: { round: number; reviewId: string; pdfSha256: string } };
  expect: { ok: true } | { code: string; message: string };
}

const vectors = readJson<VectorFile<ValidateCase>>('protocol/vectors/validate.json');

function run(c: ValidateCase): ValidateCase['expect'] {
  const { file, json, notes, text, current } = c.input;
  try {
    if (file === 'round') validateRoundStart(notes!, text!, current.round, current.reviewId);
    else validateWrite(file, json!, { round: current.round, reviewId: current.reviewId, sha: current.pdfSha256 });
    return { ok: true };
  } catch (e) {
    assert.ok(e instanceof ProtocolError, `not a ProtocolError: ${String(e)}`);
    return { code: e.code, message: e.text };
  }
}

for (const c of vectors.cases) {
  test(`${c.id}: ${c.name}`, () => assert.deepEqual(run(c), c.expect));
}

test('the vectors hold every file kind and every error code', () => {
  assert.deepEqual(new Set(vectors.cases.map(c => c.input.file)), new Set(['notes', 'text', 'round']));
  const codes = new Set(vectors.cases.map(c => ('code' in c.expect ? c.expect.code : 'ok')));
  for (const code of ['ok', 'E_INVALID', 'E_ROUND', 'E_HASH']) assert.ok(codes.has(code), code);
});

test('E_TOO_LARGE counts UTF-8 bytes (the vectors leave it out to stay small)', () => {
  const facts = { round: 1, reviewId: 'h-7rvb2k4q', sha: 'a'.repeat(64) };
  const big = `{"x":"${'é'.repeat(2.7 * 1024 * 1024)}"}`; // under 5 MB in UTF-16 units, over it in UTF-8
  assert.throws(() => validateWrite('notes', big, facts), /^Error: E_TOO_LARGE: notes\.json is over the size limit$|E_TOO_LARGE: notes.json is over the size limit/);
  assert.throws(() => validateWrite('agent', '{}', facts), /E_INVALID: agent.json belongs to the agent/);
});

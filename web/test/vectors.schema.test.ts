// Checks that every shared vector file is well-formed: fields present, ids unique, enough cases.
// The vectors themselves are run by W1's tests (web/test/core) and by `swift test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { anchorVectors, diffVectors, normalizeVectors, statusVectors, type VectorFile } from './lib/vectors.ts';

const STATUSES = ['hidden', 'draft', 'waiting', 'no-reply', 'question', 'to-review', 'decided', 'declined', 'answered'];
const isInt = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
const isRange = (v: unknown): boolean => Array.isArray(v) && v.length === 2 && isInt(v[0]) && isInt(v[1]) && v[0] <= v[1];

function common<C extends { id: string; name: string }>(file: VectorFile<C>, prefix: string, min: number): void {
  assert.equal(typeof file.about, 'string');
  assert.equal(typeof file.fields, 'object');
  assert.ok(Array.isArray(file.cases));
  assert.ok(file.cases.length >= min, `${prefix}: ${file.cases.length} cases, need at least ${min}`);
  const ids = new Set<string>();
  const names = new Set<string>();
  file.cases.forEach((c, i) => {
    assert.equal(c.id, `${prefix}-${String(i + 1).padStart(2, '0')}`, `${prefix} case ${i + 1}: id`);
    assert.ok(!ids.has(c.id), `${c.id}: id repeated`);
    ids.add(c.id);
    assert.ok(typeof c.name === 'string' && c.name.length > 0, `${c.id}: name`);
    assert.ok(!names.has(c.name), `${c.id}: name repeated`);
    names.add(c.name);
  });
}

test('normalize.json is well-formed', () => {
  const f = normalizeVectors();
  common(f, 'normalize', 40);
  for (const c of f.cases) {
    for (const k of ['input', 'tier1', 'tier2'] as const) assert.equal(typeof c[k], 'string', `${c.id}: ${k}`);
    assert.equal(c.tier1, c.tier1.trim(), `${c.id}: tier1 is trimmed`);
    assert.doesNotMatch(c.tier1, /\s\s|[\n\t]/, `${c.id}: tier1 has no whitespace runs`);
    assert.match(c.tier2, /^[\p{L}\p{N}]*$/u, `${c.id}: tier2 holds only letters and digits`);
    for (const s of c.spans ?? []) {
      assert.ok(s.tier === 1 || s.tier === 2, `${c.id}: span tier`);
      assert.ok(isRange(s.out) && isRange(s.raw), `${c.id}: span ranges`);
      assert.ok(s.out[1] <= (s.tier === 1 ? c.tier1 : c.tier2).length, `${c.id}: span out inside the output`);
      assert.ok(s.raw[1] <= c.input.length, `${c.id}: span raw inside the input`);
    }
  }
});

test('anchor.json is well-formed', () => {
  const f = anchorVectors();
  common(f, 'anchor', 20);
  let byHint = 0;
  for (const c of f.cases) {
    assert.ok(Array.isArray(c.pages) && c.pages.length > 0 && c.pages.every(p => typeof p === 'string'), `${c.id}: pages`);
    assert.ok(Number.isInteger(c.page) && c.page >= 1 && c.page <= c.pages.length, `${c.id}: page`);
    assert.equal(typeof c.quote, 'string', `${c.id}: quote`);
    assert.ok(c.hint === null || isRange(c.hint), `${c.id}: hint`);
    const text = c.pages[c.page - 1]!;
    const e = c.expect;
    switch (e.result) {
      case 'found':
        assert.ok(e.tier === 1 || e.tier === 2, `${c.id}: tier`);
        assert.ok(isRange([e.start, e.end]) && e.end <= text.length && e.start < e.end, `${c.id}: found range`);
        if (c.hint) byHint++;
        break;
      case 'QUOTE_AMBIGUOUS':
        assert.ok(e.matches.length >= 2 && e.matches.every(m => isRange(m) && m[1] <= text.length), `${c.id}: matches`);
        break;
      case 'QUOTE_NOT_FOUND':
        assert.ok(e.otherPages.every(p => Number.isInteger(p) && p !== c.page && p <= c.pages.length), `${c.id}: otherPages`);
        break;
      case 'QUOTE_TOO_SHORT':
        break;
      default:
        assert.fail(`${c.id}: unknown result ${JSON.stringify(e)}`);
    }
  }
  assert.ok(byHint >= 2, 'at least two duplicates settled by the hint span');
});

test('status.json is well-formed and covers every status', () => {
  const f = statusVectors();
  common(f, 'status', 15);
  const seen = new Set<string>();
  for (const c of f.cases) {
    const { round, note, send, decisions, agent } = c.input;
    assert.ok(Number.isInteger(round) && round >= 1, `${c.id}: round`);
    assert.match(note.id, /^n-[0-9a-z]{8}$/, `${c.id}: note.id`);
    for (const k of ['number', 'rev', 'sentRev'] as const) assert.ok(isInt(note[k]), `${c.id}: note.${k}`);
    assert.ok(note.sentRev <= note.rev, `${c.id}: sentRev is never above rev`);
    assert.equal(typeof note.deleted, 'boolean', `${c.id}: note.deleted`);
    assert.ok(send === null || (isInt(send.seq) && (send.next === 'answer' || send.next === 'apply')), `${c.id}: send`);
    assert.equal(typeof decisions, 'object', `${c.id}: decisions`);
    assert.ok(agent === null || Number.isInteger(agent.round), `${c.id}: agent`);
    assert.ok(STATUSES.includes(c.expect), `${c.id}: expect ${c.expect}`);
    seen.add(c.expect);
  }
  assert.deepEqual([...seen].sort(), [...STATUSES].sort(), 'every status appears at least once');
});

test('diff.json is well-formed', () => {
  const f = diffVectors();
  common(f, 'diff', 10);
  for (const c of f.cases) {
    assert.equal(typeof c.old, 'string', `${c.id}: old`);
    assert.equal(typeof c.new, 'string', `${c.id}: new`);
    let last = -1;
    for (const h of c.hunks) {
      assert.ok(isRange([h.start, h.end]) && h.end <= c.old.length, `${c.id}: hunk range`);
      assert.ok(h.start > last, `${c.id}: hunks in order and apart`);
      last = h.end;
      assert.equal(typeof h.insert, 'string', `${c.id}: insert`);
      assert.ok(h.start < h.end || h.insert.length > 0, `${c.id}: a hunk changes something`);
    }
    // Applying the hunks to old must give new.
    let out = '';
    let at = 0;
    for (const h of c.hunks) { out += c.old.slice(at, h.start) + h.insert; at = h.end; }
    out += c.old.slice(at);
    assert.equal(out, c.new, `${c.id}: hunks turn old into new`);
  }
});

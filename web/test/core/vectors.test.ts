// Runs every case in protocol/vectors/*.json against web/src/core (PROTOCOL.md §6, §9.1–9.3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { anchorVectors, diffVectors, normalizeVectors, statusVectors } from '../lib/vectors.ts';
import { mapBack, tier1, tier2 } from '../../src/core/normalize.ts';
import { findQuote } from '../../src/core/anchor.ts';
import { applyHunks, wordDiff } from '../../src/core/diff.ts';
import { indexAgent, noteStatus } from '../../src/core/status.ts';

const esc = (s: string) => JSON.stringify(s).replace(/[\u007f-\uFFFF]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

for (const c of normalizeVectors().cases) {
  test(`${c.id}: ${c.name}`, () => {
    const t1 = tier1(c.input);
    const t2 = tier2(c.input);
    assert.equal(t1.text, c.tier1, `tier 1 of ${esc(c.input)}`);
    assert.equal(t2.text, c.tier2, `tier 2 of ${esc(c.input)}`);
    assert.equal(t1.rawStart.length, t1.text.length);
    assert.equal(t2.rawEnd.length, t2.text.length);
    for (const s of c.spans ?? []) {
      const n = s.tier === 1 ? t1 : t2;
      assert.deepEqual(mapBack(n, s.out[0], s.out[1]), s.raw, `tier ${s.tier} [${s.out}] maps back`);
    }
  });
}

for (const c of anchorVectors().cases) {
  test(`${c.id}: ${c.name}`, () => {
    assert.deepEqual(findQuote(c.pages, c.page, c.quote, c.hint), c.expect);
  });
}

for (const c of diffVectors().cases) {
  test(`${c.id}: ${c.name}`, () => {
    const hunks = wordDiff(c.old, c.new);
    assert.deepEqual(hunks, c.hunks);
    assert.equal(applyHunks(c.old, hunks), c.new);
  });
}

for (const c of statusVectors().cases) {
  test(`${c.id}: ${c.name}`, () => {
    const { round, note, send, decisions, agent } = c.input;
    const idx = indexAgent(round, [note], agent);
    assert.equal(noteStatus(note, idx, send, decisions), c.expect);
  });
}

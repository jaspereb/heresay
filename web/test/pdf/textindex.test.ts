// text.json and nearby text against the protocol fixture: the app's own extraction must reproduce fixtures/riverbend.heresay.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { NotesFile, TextFile } from '../../src/protocol/types.ts';
import { TextIndex } from '../../src/pdf/textindex.ts';
import { nearbyText } from '../../src/core/nearby.ts';
import { readJson, repo } from '../lib/repo.ts';

const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
const bytes = readFileSync(repo('protocol/fixtures/riverbend.pdf'));
const sha = createHash('sha256').update(bytes).digest('hex');
const task = pdfjs.getDocument({ data: new Uint8Array(bytes), enableXfa: false });
const pdf = await task.promise;
const index = new TextIndex(pdf, pdfjs.version);
const text = readJson<TextFile>('protocol/fixtures/riverbend.heresay/text.json');
const notes = readJson<NotesFile>('protocol/fixtures/riverbend.heresay/notes.json');

test('text.json built by the app matches the fixture exactly', async () => {
  assert.deepEqual(await index.textFile(sha), text);
});

test('every text item knows its place in the page text', async () => {
  for (let n = 1; n <= pdf.numPages; n++) {
    const p = await index.page(n);
    assert.equal(p.items.length, p.spans.length);
    for (const it of p.items) {
      assert.equal(p.text.slice(it.start, it.end), it.str);
      if (it.str.trim() === '') continue;
      assert.ok(it.x0 <= it.x1 && it.y0 <= it.y1 && it.x1 <= p.w + 1 && it.y1 <= p.h + 1, `item "${it.str}" is on the page`);
    }
  }
});

test('nearby text for the fixture notes matches what the fixture recorded', async () => {
  let checked = 0;
  for (const n of notes.notes) {
    if (n.page === null || !n.anchor || !n.context || n.context.kind === 'none') continue;
    const page = await index.page(n.page);
    const got = nearbyText(page, n.anchor);
    assert.deepEqual(got, n.context, `note ${n.number} (${n.context.kind})`);
    checked++;
  }
  assert.ok(checked >= 4, `checked ${checked} notes`);
});

test('a click far from any text has no nearby text, and a box with nothing inside has none either', async () => {
  const page = await index.page(1);
  assert.equal(nearbyText(page, { x: 0.5, y: 0.995 }).kind, 'none');
  const box = nearbyText(page, { x: 0.001, y: 0.99, w: 0.002, h: 0.005 });
  assert.equal(box.kind, 'box');
  assert.equal(box.text, '');
});

test.after(async () => { await task.destroy(); });

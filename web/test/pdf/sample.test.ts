// The browser demo's sample (samples/riverbend, made by scripts/make-sample.mjs) against the real anchoring code:
// every scripted quote is found where the script says, each note's pin gets the sentence the script expects, and every
// version 2 passes the round-2 steps (accepted changes found for the Check list, carried notes found again).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { findAll, findQuote } from '../../src/core/anchor.ts';
import { nearbyText } from '../../src/core/nearby.ts';
import { TextIndex, type PageText } from '../../src/pdf/textindex.ts';
import { repo } from '../lib/repo.ts';

interface Script {
  notes: { key: string; number: number; page: number; pin: string; sentence: string; reply: { changes?: string[] } }[];
  answer: { note: string; if58: string; if85: string };
  changes: { key: string; page: number; quote: string; replacement: string }[];
}
const script = JSON.parse(readFileSync(repo('samples/riverbend/agent-script.json'), 'utf8')) as Script;
const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');

async function pagesOf(rel: string): Promise<PageText[]> {
  const task = pdfjs.getDocument({ data: new Uint8Array(readFileSync(repo(rel))), enableXfa: false });
  const pdf = await task.promise;
  const idx = new TextIndex(pdf, pdfjs.version);
  const pages = await Promise.all(Array.from({ length: pdf.numPages }, (_, i) => idx.page(i + 1)));
  await task.destroy();
  return pages;
}
const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
/** The changes that belong to a note: its own, or for the volunteers note, both possible answers. */
const changesOf = (key: string) => key === script.answer.note ? [script.answer.if58, script.answer.if85]
  : script.notes.find(n => n.key === key)?.reply.changes ?? [];

const v1 = await pagesOf('samples/riverbend/v1.pdf');

test('every scripted quote is found, once, on its page of v1.pdf', () => {
  assert.ok(script.changes.length >= 4);
  for (const c of script.changes) {
    const r = findQuote(v1.map(p => p.text), c.page, c.quote, null);
    assert.equal(r.result, 'found', `"${c.quote}" on page ${c.page}: ${JSON.stringify(r)}`);
  }
});

test("each note's pin gets the sentence the script expects", () => {
  for (const n of script.notes) {
    const page = v1[n.page - 1]!;
    const at = page.text.indexOf(n.pin);
    assert.ok(at >= 0, `"${n.pin}" is on page ${n.page}`);
    const item = page.items.find(i => i.start <= at && at < i.end)!;
    const mid = (at + n.pin.length / 2 - item.start) / (item.end - item.start);
    const anchor = { x: (item.x0 + (item.x1 - item.x0) * mid) / page.w, y: (item.y0 + item.y1) / 2 / page.h };
    const ctx = nearbyText(page, anchor);
    assert.equal(ctx.kind, 'sentence');
    assert.equal(flat(ctx.text), n.sentence);
  }
});

const variants = ['samples/riverbend/v2.pdf', ...readdirSync(repo('samples/riverbend/demo')).filter(f => /^v2-.+\.pdf$/.test(f)).map(f => `samples/riverbend/demo/${f}`)];

for (const rel of variants) {
  const keys = rel.endsWith('/v2.pdf') ? ['date', 'source', 'v58'] : rel.replace(/^.*\/v2-|\.pdf$/g, '').split('-');
  test(`${rel.split('/').pop()}: accepted changes are found, carried notes find their sentence`, async () => {
    const v2 = await pagesOf(rel);
    for (const c of script.changes) {
      const near = [c.page - 1, c.page, c.page + 1].filter(p => p >= 1 && p <= v2.length).map(p => v2[p - 1]!.text);
      const hit = (s: string) => near.some(t => (findAll(t, s)?.ranges.length ?? 0) > 0);
      if (keys.includes(c.key)) assert.ok(hit(c.replacement), `${c.key}: "${c.replacement}" is in version 2`);
      else assert.ok(hit(c.quote), `${c.key} wasn't applied: "${c.quote}" is still there`);
    }
    // A note whose change wasn't applied carries into round 2 and must find its sentence again (PROTOCOL §7).
    for (const n of script.notes) {
      if (changesOf(n.key).some(k => keys.includes(k) && k !== script.answer.if85)) continue;
      const found = v2.some(p => (findAll(p.text, n.sentence)?.ranges.length ?? 0) > 0);
      assert.ok(found, `note ${n.number}'s sentence "${n.sentence}" is in version 2`);
    }
  });
}

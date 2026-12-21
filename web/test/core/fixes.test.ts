// The review fixes in web/src/core (team/v2/reviews BUGS-2.md §5 and SECURITY-2.md §2): each of these failed before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readJson } from '../lib/repo.ts';
import type { VectorFile } from '../lib/vectors.ts';
import type { NotesFile, TextFile } from '../../src/protocol/types.ts';
import { decodeNotesLenient, decodeTextLenient, validateNotes, validateText } from '../../src/core/validate.ts';
import { nearbyText, type PageItems } from '../../src/core/nearby.ts';
import { CLOSEST_BUDGET, checkReport } from '../../src/core/check.ts';

interface ValidateCase { id: string; input: { file: string; json: string }; expect: { ok: boolean } }
const cases = readJson<VectorFile<ValidateCase>>('protocol/vectors/validate.json').cases;
const notesJson = cases[0]!.input.json;
const textJson = cases.find(c => c.input.file === 'text' && c.expect.ok)!.input.json;
const notesWith = (f: (n: NotesFile) => void) => { const n = JSON.parse(notesJson) as NotesFile; f(n); return JSON.stringify(n); };
const textWith = (s: string) => {
  const t = JSON.parse(textJson) as TextFile;
  if (t.pages.length) t.pages[0]!.text += s; else t.pages.push({ n: 1, w: 1, h: 1, text: s });
  return JSON.stringify(t);
};

test('BUGS 5: an unpaired surrogate is "not valid JSON", as Swift says; a pair is fine', () => {
  const lone = notesWith(n => { n.notes[0]!.context!.text = 'row \ud835'; });
  assert.match(lone, /\\ud835/, 'JSON.stringify escapes it');
  assert.throws(() => validateNotes(lone), /^Error: notes\.json is not valid JSON$/);
  assert.throws(() => validateNotes(notesWith(n => { n.notes[0]!.transcript.text = 'ab\udc00'; })), /not valid JSON/);
  assert.throws(() => validateText(textWith('\ud835')), /^Error: text\.json is not valid JSON$/);
  assert.throws(() => decodeNotesLenient(lone), /^Error: notes\.json is not valid JSON$/);
  assert.equal(decodeTextLenient(textWith('\ud835')), null);
  // A raw one in the string (never from a file read as UTF-8, but the page could pass one).
  assert.throws(() => validateNotes(notesJson.replace('"Heresay ', '"Heresay\ud835 ')), /not valid JSON/);
  // Escaped and raw pairs, and an escaped backslash before "ud835", are fine.
  validateNotes(notesWith(n => { n.notes[0]!.context!.text = 'x 𝑥 \ud835\udc65'; }));
  validateNotes(notesWith(n => { n.notes[0]!.transcript.text = 'a\\ud835'; }));
  validateText(textWith('𝑥'));
});

test('BUGS 5: a table row longer than 300 characters is never cut inside a surrogate pair', () => {
  const b = `${'b'.repeat(290)}𝑥 tail`; // the row text is "Cell A | " (9) + b: 𝑥 starts at 299
  const text = `Cell A ${b}`;
  const page: PageItems = {
    n: 1, w: 1000, h: 800, text,
    items: [
      { str: 'Cell A', start: 0, end: 6, x0: 0, y0: 100, x1: 100, y1: 112 },
      { str: b, start: 7, end: 7 + b.length, x0: 400, y0: 100, x1: 1000, y1: 112 },
    ],
  };
  const ctx = nearbyText(page, { x: 0.05, y: 106 / 800 });
  assert.equal(ctx.kind, 'row');
  assert.ok(ctx.text.isWellFormed(), 'no half of a pair');
  assert.equal(ctx.text.length, 299);
  validateNotes(notesWith(n => { n.notes[0]!.context = ctx; }));
});

/** notes.json with a sent note, and agent.json with `quotes` as changes on page 1. */
function checkWith(pageText: string, quotes: string[]) {
  const sha = 'c0ffee0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
  const notes = notesWith(n => {
    n.round = { n: 1, pdfSha256: sha };
    n.send = { seq: 1, next: 'answer' };
    n.notes = [{ ...n.notes[0]!, number: 1, rev: 1, sentRev: 1, deleted: false, page: 1 }];
    n.nextNumber = 2;
  });
  const text: TextFile = { format: 1, pdfSha256: sha, extractor: 'test', pages: [{ n: 1, w: 600, h: 800, text: pageText }] };
  const changes = quotes.map((q, i) => ({ id: `r1-c${i + 1}`, note: 1, rev: 1, page: 1, quote: q, replacement: `${q}!` }));
  const agent = JSON.stringify({ format: 1, round: 1, agent: { name: 'A' }, changes, messages: [] });
  return checkReport(JSON.parse(notes) as NotesFile, text, new TextEncoder().encode(agent), 'unchanged');
}

test('SECURITY 2: "Closest:" hints stop at a fixed budget, so a hostile agent.json can\'t freeze the page', () => {
  // 138,000 characters of page and 400-character quotes that aren't on it: about 220 ms each without the budget.
  const words = ['river', 'garden', 'budget', 'volunteer', 'shed', 'tank', 'cedar', 'spring'];
  let page = '';
  for (let i = 0; page.length < 138_000; i++) page += `${words[i % 8]} ${words[(i * 5 + 3) % 8]} ${i % 97}. `;
  const quote = (k: number) => `zq${k} ${page.slice(1000 * k, 1000 * k + 396)}`.slice(0, 400);
  const quotes = Array.from({ length: 20 }, (_, k) => quote(k));
  assert.ok(quotes[0]!.length * page.length > CLOSEST_BUDGET, 'one such quote is over the budget');
  const t0 = performance.now();
  const out = checkWith(page, quotes);
  const ms = performance.now() - t0;
  assert.ok(ms < 1500, `took ${ms.toFixed(0)} ms`);
  assert.equal(out.lines.filter(l => l.includes('quote not found')).length, 20);
  assert.ok(out.lines.every(l => !l.includes('Closest:')));

  // A normal page: the hint is there for each of many quotes, as heresay-mcp gives it.
  const small = 'Construction starts on 12 March 2027 and\nfinishes by 30 June 2027. Our 85 volunteers gave 3,400 hours.';
  const near = checkWith(small, Array.from({ length: 30 }, () => 'Our 58 volunteers'));
  assert.equal(near.lines.filter(l => l.includes('Closest: "Our 85 volunteers"')).length, 30);
});

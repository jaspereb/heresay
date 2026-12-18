// The sample (samples/riverbend): the PDFs, the demo's starting state made from them, and version 2.
// Rebuild with: node scripts/make-sample.mjs --print
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { TextFile } from '../../src/protocol/types.ts';
import { findAll, findQuote } from '../../src/core/anchor.ts';
import { validate, type Schema } from '../lib/schema-lite.ts';
import { readJson, repo } from '../lib/repo.ts';
import { demoState, samplePdf, script } from './helpers.ts';

const state = demoState();
const s = script();
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');

async function pageTexts(bytes: Buffer): Promise<string[]> {
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), enableXfa: false });
  const doc = await task.promise;
  const out: string[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const tc = await (await doc.getPage(n)).getTextContent();
    let text = '';
    for (const it of tc.items) if ('str' in it) text += it.str.replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, ' ') + (it.hasEOL ? '\n' : '');
    out.push(text);
  }
  await task.destroy();
  return out;
}

test('the starting notes and text validate against the schemas', () => {
  assert.deepEqual(validate(readJson<Schema>('protocol/schema/notes.schema.json'), state.notes), []);
  assert.deepEqual(validate(readJson<Schema>('protocol/schema/text.schema.json'), state.text), []);
  assert.equal(state.notes.round.pdfSha256, state.v1.sha256);
  assert.equal(state.text.pdfSha256, state.v1.sha256);
});

test('every PDF matches its hash in state.json', () => {
  assert.equal(sha(samplePdf('v1.pdf')), state.v1.sha256);
  for (const [key, v] of Object.entries(state.v2)) assert.equal(sha(samplePdf(v.file)), v.sha256, key);
});

test('text.json is exactly what pdfjs-dist extracts from v1.pdf', async () => {
  const texts = await pageTexts(samplePdf('v1.pdf'));
  assert.deepEqual(texts, state.text.pages.map((p) => p.text));
  const pkg = readJson<{ dependencies: Record<string, string> }>('package.json');
  assert.equal(state.text.extractor, `pdfjs-dist ${pkg.dependencies['pdfjs-dist']}`);
});

test('each sample note sits on its sentence, and the sentence is the page text there', () => {
  for (const n of state.notes.notes) {
    const page = state.text.pages[n.page! - 1]!.text;
    const c = n.context!;
    assert.equal(page.slice(c.start, c.end), c.text);
    assert.equal(page.slice(Math.max(0, c.start - 300), c.start), c.before);
    assert.equal(page.slice(c.end, c.end + 300), c.after);
    const sn = s.notes.find((x) => x.number === n.number)!;
    assert.equal(n.transcript.text, sn.text);
    assert.equal(findQuote(state.text.pages.map((p) => p.text), n.page!, sn.pin, [c.start, c.end]).result, 'found');
  }
});

test('every scripted quote is found once on its page of version 1 by the anchoring code', () => {
  const pages = state.text.pages.map((p) => p.text);
  for (const c of s.changes) {
    const r = findQuote(pages, c.page, c.quote, null);
    assert.equal(r.result, 'found', `${c.key}: ${JSON.stringify(r)}`);
    if (r.result === 'found') assert.equal(r.tier, 1, `${c.key} matches without falling back to tier 2`);
  }
});

test('each version 2 holds exactly the accepted changes', async () => {
  for (const [key, v] of Object.entries(state.v2)) {
    const pages = await pageTexts(samplePdf(v.file));
    assert.equal(pages.length, 2, key);
    for (const c of s.changes) {
      const applied = key.split('-').includes(c.key);
      assert.equal(findAll(pages[c.page - 1]!, c.replacement) !== null, applied, `${v.file}: ${c.key} new text`);
      // The old text is gone, unless the change only adds words (then the new text contains the old).
      if (applied && findAll(c.replacement, c.quote) === null) {
        assert.equal(findAll(pages[c.page - 1]!, c.quote), null, `${v.file}: ${c.key} old text is gone`);
      }
    }
  }
});

test('the PDFs embed their fonts cleanly and carry no personal details', () => {
  for (const file of ['v1.pdf', ...Object.values(state.v2).map((v) => v.file)]) {
    const raw = samplePdf(file).toString('latin1');
    assert.doesNotMatch(raw, /\/Subtype\s*\/Type3/, `${file}: no Type 3 (synthesised) fonts`);
    const descriptors = raw.match(/\/Type\s*\/FontDescriptor\b/g)?.length ?? 0;
    const embedded = raw.match(/\/FontFile2\s/g)?.length ?? 0;
    assert.ok(descriptors > 0 && descriptors === embedded, `${file}: every font is an embedded TrueType subset`);
    assert.match(raw, /\/BaseFont\s*\/[A-Z]{6}\+Lato-/, `${file}: the fonts are Lato subsets`);
    assert.doesNotMatch(raw, /\/Users\/|\/home\/|file:\/\//, `${file}: no local paths`);
    assert.match(raw, /\/Title\s*\(Riverbend grant application\)/, `${file}: the title is the sample's`);
  }
});

test('v2.html is v1.html with the three changes of the canonical version 2', () => {
  let html = readFileSync(repo('samples/riverbend/v1.html'), 'utf8')
    .replace('It is the source of v1.pdf.', 'It is the source of v2.pdf (version 1 with the accepted changes).');
  for (const key of ['date', 'source', 'v58']) {
    const [from, to] = s.changes.find((c) => c.key === key)!.html;
    html = html.replace(from, to);
  }
  assert.equal(readFileSync(repo('samples/riverbend/v2.html'), 'utf8'), html);
  assert.equal(state.v2['date-source-v58']?.file, 'v2.pdf');
});

test('the script and the starting state agree', () => {
  assert.deepEqual(state.notes.notes.map((n) => n.number), s.notes.map((n) => n.number));
  assert.equal(state.notes.nextNumber, s.notes.length + 1);
  const t: TextFile = state.text;
  assert.equal(t.pages.length, 2);
});

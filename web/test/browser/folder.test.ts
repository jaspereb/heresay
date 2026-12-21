// The notes folder in the browser (web/src/host/browser/folder.ts): made exactly as the Mac app makes it, opened with
// the Mac's repairs, and written through the browser's swap file with "file in use" retries.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BrowserFolder, folderNameFor } from '../../src/host/browser/folder.ts';
import { Backups } from '../../src/host/browser/backup.ts';
import { writeBytes } from '../../src/host/browser/fsutil.ts';
import { AGENT_INSTRUCTIONS_TEMPLATE, browserFill } from '../../src/core/instructions.ts';
import { decodeNotesLenient, encodeNotes } from '../../src/core/validate.ts';
import { memoryRoot } from '../fsa-shim/memory.ts';
import { repo } from '../lib/repo.ts';
import { FAST_RETRY, PDF, listAll, putPdf, readAt, sha256, writeAt } from './helpers.ts';

const options = (backups: Backups | null = null) => ({
  appName: 'Heresay 2.0.0', backups, identity: 'k/review.heresay', write: FAST_RETRY, now: () => Date.UTC(2027, 2, 12, 9, 30, 5),
});

test('the folder name is the PDF name without .pdf (any case), plus .heresay', () => {
  assert.equal(folderNameFor('review.pdf'), 'review.heresay');
  assert.equal(folderNameFor('Grant Application.PDF'), 'Grant Application.heresay');
  assert.equal(folderNameFor('notes'), 'notes.heresay');
});

test('a new folder holds what the Mac app makes, and notes.json is written as Swift writes it', async () => {
  const project = memoryRoot('my-project');
  await putPdf(project, 'grants/review.pdf');
  const pdfDir = await project.getDirectoryHandle('grants');
  const folder = await BrowserFolder.open(pdfDir, 'review.pdf', options());
  assert.equal(folder.name, 'review.heresay');
  assert.deepEqual(await listAll(folder.dir), ['.gitignore', 'AGENT-INSTRUCTIONS.md', 'history/round-1/document.pdf', 'notes.json']);
  assert.equal(await readAt(folder.dir, '.gitignore'), '*\n');
  assert.equal(await readAt(folder.dir, 'AGENT-INSTRUCTIONS.md'), browserFill(AGENT_INSTRUCTIONS_TEMPLATE, 'review.pdf'));
  const sha = await sha256(PDF);
  const notes = await readAt(folder.dir, 'notes.json');
  assert.match(folder.reviewId, /^h-[0-9a-z]{8}$/);
  assert.equal(notes, `{"format":1,"app":"Heresay 2.0.0","review":{"id":"${folder.reviewId}","pdf":"../review.pdf"},` +
    `"round":{"n":1,"pdfSha256":"${sha}"},"send":null,"nextNumber":1,"notes":[],"decisions":{},"check":[]}`);
  assert.equal(folder.round, 1);
  assert.equal(folder.roundSha, sha);
});

test('encodeNotes writes the keys in Swift\'s order, null where Swift writes null, nothing where it leaves a key out', () => {
  const src = readFileSync(repo('protocol/fixtures/riverbend.heresay/notes.json'), 'utf8');
  const out = encodeNotes(decodeNotesLenient(src).notes);
  assert.deepEqual(JSON.parse(out), JSON.parse(src), 'the same document');
  const keys = Object.keys(JSON.parse(out));
  assert.deepEqual(keys, ['format', 'app', 'review', 'round', 'send', 'nextNumber', 'notes', 'decisions', 'check']);
  assert.ok(!out.includes('\\/'), 'slashes are not escaped');
});

test('opening again keeps the review, and puts back .gitignore and the instructions if they changed', async () => {
  const project = memoryRoot('p');
  await putPdf(project, 'review.pdf');
  const first = await BrowserFolder.open(project, 'review.pdf', options());
  project.put('review.heresay/AGENT-INSTRUCTIONS.md', 'stale');
  project.drop('review.heresay/.gitignore');
  const again = await BrowserFolder.open(project, 'review.pdf', options());
  assert.equal(again.reviewId, first.reviewId);
  assert.equal(project.text('review.heresay/.gitignore'), '*\n');
  assert.equal(project.text('review.heresay/AGENT-INSTRUCTIONS.md'), browserFill(AGENT_INSTRUCTIONS_TEMPLATE, 'review.pdf'));
});

test('a PDF renamed with its folder gets review.pdf pointed at it again', async () => {
  const project = memoryRoot('p');
  await putPdf(project, 'old.pdf');
  await BrowserFolder.open(project, 'old.pdf', options());
  // As if the user renamed both: copy everything under the new names.
  for (const rel of project.list()) {
    const to = rel.replace(/^old\.heresay\//, 'new.heresay/').replace(/^old\.pdf$/, 'new.pdf');
    project.put(to, project.get(rel)!);
  }
  const folder = await BrowserFolder.open(project, 'new.pdf', options());
  assert.equal(JSON.parse(project.text('new.heresay/notes.json')!).review.pdf, '../new.pdf');
  assert.equal(folder.name, 'new.heresay');
});

test('a damaged notes.json is put aside and the backup\'s copy restored; with no backup, opening refuses', async () => {
  const project = memoryRoot('p');
  const opfs = memoryRoot('opfs');
  const backups = new Backups(async () => opfs);
  await putPdf(project, 'review.pdf');
  const folder = await BrowserFolder.open(project, 'review.pdf', options(backups));
  await folder.backup();
  const good = project.text('review.heresay/notes.json');
  project.put('review.heresay/notes.json', '{"format":1,"app":');
  const again = await BrowserFolder.open(project, 'review.pdf', options(backups));
  assert.equal(again.restoredBrokenNotes, 'notes.broken-20270312-093005.json');
  assert.equal(project.text('review.heresay/notes.json'), good);
  assert.equal(project.text('review.heresay/notes.broken-20270312-093005.json'), '{"format":1,"app":');

  const lone = memoryRoot('q');
  await putPdf(lone, 'review.pdf');
  await BrowserFolder.open(lone, 'review.pdf', options());
  lone.put('review.heresay/notes.json', 'nope');
  await assert.rejects(BrowserFolder.open(lone, 'review.pdf', options()), /^Error: E_INVALID: notes.json is damaged and there is no backup of it$/);
});

test('notes from a newer Heresay open read-only and refuse writes', async () => {
  const project = memoryRoot('p');
  await putPdf(project, 'review.pdf');
  await BrowserFolder.open(project, 'review.pdf', options());
  const notes = JSON.parse(project.text('review.heresay/notes.json')!);
  project.put('review.heresay/notes.json', JSON.stringify({ ...notes, format: 2, extra: { future: true } }));
  const folder = await BrowserFolder.open(project, 'review.pdf', options());
  assert.equal(folder.readOnly, true);
  await assert.rejects(folder.write('notes', '{}'), /E_READ_ONLY/);
  await assert.rejects(folder.writeCrop('n-aaaaaaaa', 'iVBORw0KGgo='), /E_READ_ONLY/);
  project.put('review.heresay/notes.json', JSON.stringify({ format: 3 }));
  await assert.rejects(BrowserFolder.open(project, 'review.pdf', options()), /E_READ_ONLY: these notes are from a newer Heresay/);
});

test('a staging that never finished (no round.json) is thrown away at open', async () => {
  const project = memoryRoot('p');
  await putPdf(project, 'review.pdf');
  await BrowserFolder.open(project, 'review.pdf', options());
  project.put('review.heresay/.next/document.pdf', 'half');
  project.put('review.heresay/.next/notes.json', '{}');
  const folder = await BrowserFolder.open(project, 'review.pdf', options());
  assert.equal(folder.round, 1);
  assert.ok(!project.list().some(f => f.startsWith('review.heresay/.next/')));
});

test('writes are checked as Swift checks them, then written whole', async () => {
  const project = memoryRoot('p');
  await putPdf(project, 'review.pdf');
  const folder = await BrowserFolder.open(project, 'review.pdf', options());
  const notes = JSON.parse(project.text('review.heresay/notes.json')!);
  await assert.rejects(folder.write('notes', JSON.stringify({ ...notes, round: { ...notes.round, n: 2 } })),
    /^Error: E_ROUND: notes.json is for round 2, not 1$/);
  await assert.rejects(folder.write('notes', JSON.stringify({ ...notes, extra: 1 })), /^Error: E_INVALID: notes.json: unknown key extra$/);
  await assert.rejects(folder.write('text', JSON.stringify({ format: 1, pdfSha256: 'a'.repeat(64), extractor: 'x', pages: [] })),
    /^Error: E_HASH: text.json is for another version of the PDF$/);
  await folder.write('notes', JSON.stringify({ ...notes, nextNumber: 2 }));
  assert.equal(JSON.parse((await folder.read('notes'))!).nextNumber, 2);
  assert.ok(!project.list().some(f => f.endsWith('.crswap')), 'no swap file left behind');
});

test('"file in use" on close is tried again after a wait; after 3 retries it is E_IO; lost access is E_NO_ACCESS at once', async () => {
  const project = memoryRoot('p');
  await putPdf(project, 'review.pdf');
  const folder = await BrowserFolder.open(project, 'review.pdf', options());
  const notes = JSON.parse(project.text('review.heresay/notes.json')!);

  project.control.closeFailures = 3;
  await folder.write('notes', JSON.stringify({ ...notes, nextNumber: 5 }));
  assert.equal(JSON.parse(project.text('review.heresay/notes.json')!).nextNumber, 5);
  assert.equal(project.control.closeFailures, 0);

  project.control.closeFailures = 4;
  await assert.rejects(folder.write('notes', JSON.stringify({ ...notes, nextNumber: 6 })), /^Error: E_IO: couldn't save notes.json: NoModificationAllowedError/);
  assert.equal(JSON.parse(project.text('review.heresay/notes.json')!).nextNumber, 5, 'the old file stays');
  assert.ok(!project.list().some(f => f.endsWith('.crswap')), 'each failed try drops its swap file');

  project.control.closeFailures = 0;
  project.control.revoked = true;
  const t0 = Date.now();
  await assert.rejects(folder.write('notes', JSON.stringify({ ...notes, nextNumber: 7 })), /^Error: E_NO_ACCESS: /);
  assert.ok(Date.now() - t0 < 50, 'no retries when access is gone');
});

test('the real waits are 200, 400 and 800 ms', async () => {
  const project = memoryRoot('p');
  project.control.closeFailures = 3;
  const t0 = Date.now();
  await writeBytes(project, 'x.json', '{}');
  const took = Date.now() - t0;
  assert.ok(took >= 1390 && took < 2500, `took ${took} ms`);
});

test('crops: the id, the size, base64 and the PNG signature are checked', async () => {
  const project = memoryRoot('p');
  await putPdf(project, 'review.pdf');
  const folder = await BrowserFolder.open(project, 'review.pdf', options());
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString('base64');
  await folder.writeCrop('n-d4te1c2m', png);
  assert.equal(project.get('review.heresay/crops/n-d4te1c2m.png')!.length, 11);
  await assert.rejects(folder.writeCrop('../x', png), /E_INVALID: bad note id/);
  await assert.rejects(folder.writeCrop('n-d4te1c2m', 'not base64!'), /E_INVALID: the crop is not base64/);
  await assert.rejects(folder.writeCrop('n-d4te1c2m', Buffer.from('GIF89a').toString('base64')), /E_INVALID: the crop is not a PNG/);
  await assert.rejects(folder.writeCrop('n-d4te1c2m', 'A'.repeat(3 * 1024 * 1024 + 4)), /E_TOO_LARGE: the crop is too large/);
});

test('agent.json: a byte order mark is dropped; UTF-16 is refused with the check\'s sentence', async () => {
  const project = memoryRoot('p');
  await putPdf(project, 'review.pdf');
  const folder = await BrowserFolder.open(project, 'review.pdf', options());
  project.put('review.heresay/agent.json', new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('{"a":1}')]));
  assert.equal(await folder.read('agent'), '{"a":1}');
  project.put('review.heresay/agent.json', new Uint8Array([0xff, 0xfe, 0x7b, 0x00, 0x7d, 0x00]));
  await assert.rejects(folder.read('agent'), /^Error: E_INVALID: agent.json isn't UTF-8. Write it as UTF-8 \(in PowerShell: Set-Content -Encoding utf8\).$/);
  assert.equal(await folder.read('text'), null);
});

test('swap files the app left are removed; anything else\'s stay', async () => {
  const project = memoryRoot('p');
  await putPdf(project, 'review.pdf');
  const folder = await BrowserFolder.open(project, 'review.pdf', options());
  for (const f of ['notes.json.crswap', 'notes.json.1.crswap', 'check.json.crswap', 'agent.json.crswap', 'crops/n-aaaaaaaa.png.crswap',
    'audio/n-aaaaaaaa-1.m4a.2.crswap', 'audio/u-aaaaaaaa.webm.crswap', 'history/round-1/notes.json.crswap', 'other.txt.crswap']) {
    await writeAt(folder.dir, f, 'x');
  }
  const removed = await folder.removeSwapLeftovers();
  assert.deepEqual(removed.sort(), ['audio/n-aaaaaaaa-1.m4a.2.crswap', 'audio/u-aaaaaaaa.webm.crswap', 'check.json.crswap',
    'crops/n-aaaaaaaa.png.crswap', 'notes.json.1.crswap', 'notes.json.crswap']);
  const left = (await listAll(folder.dir)).filter(f => f.endsWith('.crswap'));
  assert.deepEqual(left, ['agent.json.crswap', 'history/round-1/notes.json.crswap', 'other.txt.crswap']);
});

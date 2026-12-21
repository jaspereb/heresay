// Starting a round in the browser (web/src/host/browser/rounds.ts): every move is copy then remove, so the page can
// close at any step. Each test stops the round start after 0, 1, 2, … changes, opens the folder again, and checks that
// it is either the old round untouched or the new round complete, never anything in between.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FsDir } from '../../src/host/browser/contracts.ts';
import { BrowserFolder } from '../../src/host/browser/folder.ts';
import { AGENT_INSTRUCTIONS_TEMPLATE, browserFill } from '../../src/core/instructions.ts';
import { diskRoot } from '../fsa-shim/disk.ts';
import { memoryRoot } from '../fsa-shim/memory.ts';
import { FAST_RETRY, Killed, PDF, PDF2, faulty, listAll, putPdf, readAt, sha256, writeAt } from './helpers.ts';

const options = { appName: 'Heresay 2.0.0', backups: null, identity: 'k/review.heresay', write: FAST_RETRY };
const AGENT = '{"format":1,"round":1,"agent":{"name":"Test agent"},"changes":[],"messages":[]}';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]);

/** A round-1 review with text.json, agent.json, a crop, a recording and a check.json; the PDF then rebuilt. */
async function roundOne(project: FsDir) {
  await putPdf(project, 'review.pdf');
  const folder = await BrowserFolder.open(project, 'review.pdf', options);
  const sha1 = folder.roundSha;
  const notes1 = JSON.parse((await folder.read('notes'))!);
  const text1 = JSON.stringify({ format: 1, pdfSha256: sha1, extractor: 'test', pages: [{ n: 1, w: 600, h: 800, text: 'Round one text.' }] });
  await folder.write('text', text1);
  await folder.write('notes', JSON.stringify({ ...notes1, send: { seq: 1, next: 'apply' } }));
  await writeAt(folder.dir, 'agent.json', AGENT);
  await writeAt(folder.dir, 'crops/n-d4te1c2m.png', PNG);
  await writeAt(folder.dir, 'audio/n-d4te1c2m-1.webm', 'tone');
  await writeAt(folder.dir, 'check.json', '{"format":1}');
  await putPdf(project, 'review.pdf', PDF2);
  const sha2 = await sha256(PDF2);
  const notes2 = JSON.stringify({ ...notes1, round: { n: 2, pdfSha256: sha2 }, send: null });
  const text2 = JSON.stringify({ format: 1, pdfSha256: sha2, extractor: 'test', pages: [{ n: 1, w: 600, h: 800, text: 'Round two text.' }] });
  const before = { notes: (await readAt(folder.dir, 'notes.json'))!, text: text1 };
  return { folder, sha1, sha2, notes2, text2, before };
}

const visible = async (dir: FsDir) => (await listAll(dir)).filter(f => !f.endsWith('.crswap'));

async function assertRoundOne(dir: FsDir, before: { notes: string; text: string }) {
  assert.equal(await readAt(dir, 'notes.json'), before.notes);
  assert.equal(await readAt(dir, 'text.json'), before.text);
  assert.equal(await readAt(dir, 'agent.json'), AGENT);
  assert.deepEqual(await visible(dir), ['.gitignore', 'AGENT-INSTRUCTIONS.md', 'agent.json', 'audio/n-d4te1c2m-1.webm', 'check.json',
    'crops/n-d4te1c2m.png', 'history/round-1/document.pdf', 'notes.json', 'text.json']);
}

async function assertRoundTwo(dir: FsDir, r: { notes2: string; text2: string; before: { notes: string; text: string } }) {
  assert.equal(await readAt(dir, 'notes.json'), r.notes2);
  assert.equal(await readAt(dir, 'text.json'), r.text2);
  assert.equal(await readAt(dir, 'history/round-1/notes.json'), r.before.notes);
  assert.equal(await readAt(dir, 'history/round-1/text.json'), r.before.text);
  assert.equal(await readAt(dir, 'history/round-1/agent.json'), AGENT);
  assert.equal(await readAt(dir, 'AGENT-INSTRUCTIONS.md'), browserFill(AGENT_INSTRUCTIONS_TEMPLATE, 'review.pdf'));
  assert.deepEqual(await visible(dir), ['.gitignore', 'AGENT-INSTRUCTIONS.md', 'audio/n-d4te1c2m-1.webm', 'history/round-1/agent.json',
    'history/round-1/crops/n-d4te1c2m.png', 'history/round-1/document.pdf', 'history/round-1/notes.json', 'history/round-1/text.json',
    'history/round-2/document.pdf', 'notes.json', 'text.json']);
}

test('a round start files round 1 away and starts round 2, as the Mac does', async () => {
  const project = memoryRoot('p');
  const r = await roundOne(project);
  await r.folder.startRound(r.notes2, r.text2);
  assert.equal(r.folder.round, 2);
  assert.equal(r.folder.roundSha, r.sha2);
  await assertRoundTwo(r.folder.dir, r);
  assert.deepEqual(project.get('review.heresay/history/round-2/document.pdf'), PDF2);
  assert.deepEqual(project.get('review.heresay/history/round-1/document.pdf'), PDF);
});

test('the PDF changing again during the start is E_PDF_CHANGED, and round 1 stays as it was', async () => {
  const project = memoryRoot('p');
  const r = await roundOne(project);
  await putPdf(project, 'review.pdf', new Uint8Array([...PDF2, 1]));
  await assert.rejects(r.folder.startRound(r.notes2, r.text2), /^Error: E_PDF_CHANGED: the PDF changed again; try once it has finished building$/);
  await assertRoundOne(r.folder.dir, r.before);
  assert.equal(r.folder.round, 1);
});

test('the new round\'s files are checked first (E_ROUND, E_HASH)', async () => {
  const project = memoryRoot('p');
  const r = await roundOne(project);
  const three = r.notes2.replace('"n":2', '"n":3');
  await assert.rejects(r.folder.startRound(three, r.text2), /^Error: E_ROUND: the new notes.json must be round 2$/);
  await assert.rejects(r.folder.startRound(r.notes2, r.text2.replace(r.sha2, r.sha1)), /^Error: E_HASH: notes.json and text.json name different PDFs$/);
  await assertRoundOne(r.folder.dir, r.before);
});

async function killAtEveryStep(make: (n: number) => Promise<{ project: FsDir; cleanup?: () => void }>) {
  let finished = false;
  const outcomes: string[] = [];
  for (let k = 0; !finished && k < 200; k++) {
    const { project, cleanup } = await make(k);
    try {
      const r = await roundOne(project);
      const budget = { left: Infinity, used: 0 };
      const wrapped = faulty(project, budget);
      const folder = await BrowserFolder.open(wrapped, 'review.pdf', options);
      budget.left = k;
      try {
        await folder.startRound(r.notes2, r.text2);
        finished = true;
      } catch (e) {
        if (!(e instanceof Killed) && !(e instanceof Error && /killed/.test(e.message))) throw e;
      }
      // The next open finishes (or throws away) what was left.
      const again = await BrowserFolder.open(project, 'review.pdf', options);
      if (again.round === 2) {
        await assertRoundTwo(again.dir, r);
        outcomes.push('2');
      } else {
        await assertRoundOne(again.dir, r.before);
        outcomes.push('1');
        // And a second try then works.
        await again.startRound(r.notes2, r.text2);
        await assertRoundTwo(again.dir, r);
      }
    } finally {
      cleanup?.();
    }
  }
  assert.ok(finished, 'the round start finished once given enough steps');
  assert.ok(outcomes.length > 20, `stopped at ${outcomes.length} points`);
  assert.ok(outcomes.includes('1') && outcomes.includes('2'), 'some stops left round 1, later ones finished round 2');
  assert.equal(outcomes.lastIndexOf('1') < outcomes.indexOf('2'), true, 'once round.json is written, every stop finishes round 2');
  return outcomes;
}

test('a round start stopped after any step is finished (or undone) at the next open: in memory', async () => {
  await killAtEveryStep(async () => ({ project: memoryRoot('p') }));
});

test('a round start stopped after any step is finished (or undone) at the next open: on a real disk', async () => {
  await killAtEveryStep(async (k) => {
    const dir = mkdtempSync(join(tmpdir(), `heresay-round-${k}-`));
    return { project: diskRoot(dir), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  });
});

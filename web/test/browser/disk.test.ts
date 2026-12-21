// The browser host on a real disk, through the Node shim (web/test/fsa-shim/disk.ts):
// - check.json follows an agent's write within 1.5 s (the agent here is plain node:fs, writing in place as many do);
// - check.json's lines and ok are exactly what `heresay-mcp check` prints for the same folder, for every fixture and a
//   set of made-up situations (on a Mac with dist/Heresay.app built; skipped elsewhere).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCheck, PdfStateCache, type CheckFile } from '../../src/host/browser/checker.ts';
import { diskDir, diskFile, diskRoot } from '../fsa-shim/disk.ts';
import { repo } from '../lib/repo.ts';
import { openReview, rig, sha256, sleep } from './helpers.ts';

const HELPER = repo('dist/Heresay.app/Contents/MacOS/heresay-mcp');
const haveHelper = process.platform === 'darwin' && existsSync(HELPER);

test('check.json names each new agent.json within 1.5 s, on a real disk', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'heresay-disk-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(repo('protocol/fixtures/riverbend.pdf'), join(dir, 'my-project', 'review.pdf'), { recursive: true });
  const project = diskRoot(join(dir, 'my-project'));
  const r = rig({ project });
  t.after(() => r.host.dispose());
  await openReview(r, diskFile(project, 'review.pdf'));
  const folder = join(dir, 'my-project', 'review.heresay');
  assert.ok(existsSync(join(folder, 'check.json')), 'written at open');

  const times: number[] = [];
  for (let i = 0; i < 4; i++) {
    const body = JSON.stringify({ format: 1, round: 1, agent: { name: `Agent ${i}` }, changes: [], messages: [] });
    await sleep(300 + 170 * i); // land at different points of the poll's second
    const t0 = Date.now();
    writeFileSync(join(folder, 'agent.json'), body); // in place, not atomic, as many agents write
    const want = await sha256(body);
    for (;;) {
      const c = JSON.parse(readFileSync(join(folder, 'check.json'), 'utf8')) as CheckFile;
      if (c.agentSha256 === want) break;
      if (Date.now() - t0 > 3000) assert.fail(`no check.json for write ${i}`);
      await sleep(10);
    }
    times.push(Date.now() - t0);
  }
  assert.ok(times.every(ms => ms < 1500), `check.json within 1.5 s: ${times.join(', ')} ms`);
});

// ---------------------------------------------------------------- the same lines as heresay-mcp check

/** `stamp`: the agentStamp check.json must carry (left out: not checked). */
interface Case { name: string; edit?: (folder: string, pdf: string) => void; stamp?: string | null }
const json = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
const put = (p: string, v: unknown) => writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v, null, 2));
const editAgent = (f: (a: Record<string, unknown>) => void) => (folder: string) => {
  const a = json(join(folder, 'agent.json'));
  f(a);
  put(join(folder, 'agent.json'), a);
};
const toApply = (folder: string) => {
  const n = json(join(folder, 'notes.json'));
  n.send = { seq: 3, next: 'apply' };
  put(join(folder, 'notes.json'), n);
};

const CASES: Case[] = [
  { name: 'the Mac-made fixture as it is' },
  { name: 'no agent.json', edit: (f) => rmSync(join(f, 'agent.json')) },
  { name: 'a comma before }', edit: (f) => put(join(f, 'agent.json'), readFileSync(join(f, 'agent.json'), 'utf8').replace(/\n\s*\]\n\}\s*$/, '\n  ],\n}\n')) },
  { name: 'single quotes', edit: (f) => put(join(f, 'agent.json'), "{'format': 1}") },
  { name: 'an empty file', edit: (f) => put(join(f, 'agent.json'), '') },
  { name: 'a list', edit: (f) => put(join(f, 'agent.json'), '[1, 2]') },
  { name: 'an accented letter before a mistake', edit: (f) => put(join(f, 'agent.json'), '{"agent": {"name": "Zoë"}, "x": tru}') },
  { name: 'agent.json for another round', edit: editAgent(a => { a.round = 2; }) },
  { name: 'format 2 and no round', edit: editAgent(a => { a.format = 2; delete a.round; }) },
  { name: 'no messages: sent notes without replies', edit: editAgent(a => { a.messages = []; delete a.finished; }) },
  { name: 'a quote not on the page', edit: editAgent(a => { (a.changes as { quote?: string }[])[0]!.quote = 'Construction begins on 12 March 2027'; }) },
  { name: 'a quote on the other page', edit: editAgent(a => { (a.changes as { page?: number }[])[0]!.page = 2; }) },
  { name: 'a short quote and the same replacement', edit: editAgent(a => {
    const c = (a.changes as { quote?: string; replacement?: string }[])[0]!;
    c.quote = 'On';
    c.replacement = 'On';
  }) },
  { name: 'bad ids, an unknown note and a rev too high', edit: editAgent(a => {
    const cs = a.changes as Record<string, unknown>[];
    cs[0]!.id = 'c1';
    cs[1]!.note = 99;
    cs[2]!.rev = 7;
  }) },
  { name: 'changes and messages that are not lists', edit: editAgent(a => { a.changes = {}; a.messages = 'none'; }) },
  { name: 'an agent with an empty name', edit: editAgent(a => { a.agent = { name: '  ' }; }) },
  { name: 'no text.json', edit: (f) => rmSync(join(f, 'text.json')) },
  { name: 'apply: no results yet, PDF not rebuilt', edit: (f) => toApply(f) },
  { name: 'apply: results, PDF rebuilt', edit: (f, pdf) => {
    toApply(f);
    editAgent(a => { a.applied = { 'r1-c1': { ok: true } }; a.finished = { send: 3, summary: 'Applied.' }; })(f);
    writeFileSync(pdf, Buffer.concat([readFileSync(pdf), Buffer.from('\n% rebuilt\n')]));
  } },
  { name: 'apply: results, PDF missing', edit: (f, pdf) => {
    toApply(f);
    editAgent(a => { a.applied = { 'r1-c1': { ok: false, reason: 'The source has no such line.' }, 'r1-c9': { ok: true } }; })(f);
    rmSync(pdf);
  } },
  // agent.json's "stamp" is the browser's alone (PROTOCOL.md §13.2): heresay-mcp ignores it, so the lines don't change.
  { name: 'a stamp', edit: editAgent(a => { a.stamp = '7'; }), stamp: '7' },
  { name: 'a stamp beside a mistake', edit: editAgent(a => { a.stamp = '2026-12-21T10:00:00Z'; a.messages = []; }),
    stamp: '2026-12-21T10:00:00Z' },
  { name: 'a stamp that is a number', edit: editAgent(a => { a.stamp = 7; }), stamp: null },
  { name: 'a stamp with a line break', edit: editAgent(a => { a.stamp = '1\n2'; }), stamp: null },
  { name: 'a stamp of 65 characters', edit: editAgent(a => { a.stamp = 'x'.repeat(65); }), stamp: null },
  { name: 'an empty stamp', edit: editAgent(a => { a.stamp = ''; }), stamp: null },
  { name: 'a stamp in a broken file', edit: (f) => put(join(f, 'agent.json'), '{"format": 1, "round": 1, "stamp": "3",}'), stamp: null },
];

/** Every fixture folder in protocol/fixtures that has a PDF beside it. */
function fixtures(): { folder: string; pdf: string }[] {
  const base = repo('protocol/fixtures');
  return readdirSync(base).filter(n => n.endsWith('.heresay')).map(n => {
    const ref: string = json(join(base, n, 'notes.json')).review.pdf;
    return { folder: join(base, n), pdf: join(base, n, ref) };
  }).filter(f => existsSync(f.pdf));
}

function helperCheck(folder: string): { code: number; lines: string[] } {
  try {
    const out = execFileSync(HELPER, ['check', folder], { encoding: 'utf8', timeout: 30_000 });
    return { code: 0, lines: out.split('\n').filter(l => l !== '') };
  } catch (e) {
    const err = e as { status?: number; stdout?: string };
    return { code: err.status ?? -1, lines: (err.stdout ?? '').split('\n').filter(l => l !== '') };
  }
}

async function browserCheck(folder: string, pdf: string): Promise<CheckFile | null> {
  const parent = diskRoot(join(folder, '..'));
  const pdfPath = join(folder, json(join(folder, 'notes.json')).review.pdf);
  const pdfParent = diskRoot(join(pdfPath, '..'));
  return buildCheck({
    folder: async () => diskDir(parent, folder.split('/').pop()!),
    pdf: () => ({ dir: pdfParent, name: pdfPath.split('/').pop()! }),
    writable: () => true,
  }, 'Heresay 2.0.0', new PdfStateCache()).then(c => { void pdf; return c; });
}

test('check.json says exactly what heresay-mcp check says, for every fixture and every made-up case', { skip: !haveHelper && 'needs dist/Heresay.app on a Mac' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'heresay-cross-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runs: { name: string; folder: string; pdf: string; stamp?: string | null }[] = [];
  for (const f of fixtures()) runs.push({ name: `fixture ${f.folder.split('/').pop()}`, folder: f.folder, pdf: f.pdf });
  const base = fixtures().find(f => f.folder.endsWith('riverbend.heresay'))!;
  CASES.forEach((c, i) => {
    const root = join(dir, `case-${i}`);
    const folder = join(root, 'riverbend.heresay');
    cpSync(base.folder, folder, { recursive: true });
    cpSync(base.pdf, join(root, 'riverbend.pdf'));
    c.edit?.(folder, join(root, 'riverbend.pdf'));
    runs.push({ name: c.name, folder, pdf: join(root, 'riverbend.pdf'), stamp: c.stamp });
  });
  const failures: string[] = [];
  for (const run of runs) {
    const mac = helperCheck(run.folder);
    const browser = await browserCheck(run.folder, run.pdf);
    assert.ok(browser, `${run.name}: no check`);
    const same = mac.code === (browser.ok ? 0 : 1) && JSON.stringify(mac.lines) === JSON.stringify(browser.lines);
    if (run.stamp !== undefined && browser.agentStamp !== run.stamp) failures.push(`${run.name}: agentStamp ${browser.agentStamp}`);
    if (!same) failures.push(`${run.name}\n  heresay-mcp (${mac.code}): ${JSON.stringify(mac.lines)}\n  check.json (ok ${browser.ok}): ${JSON.stringify(browser.lines)}`);
  }
  assert.equal(runs.length >= CASES.length + 1, true);
  assert.deepEqual(failures, []);
});

// The review fixes (team/v2/reviews BUGS-2.md and SECURITY-2.md, W-A's part), one test each: every one of these failed
// before its fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BrowserFolder } from '../../src/host/browser/folder.ts';
import { Backups } from '../../src/host/browser/backup.ts';
import { PollCore } from '../../src/host/browser/poll.ts';
import { memoryHandleStore } from '../../src/host/browser/handles.ts';
import { agentStampOf, type CheckFile } from '../../src/host/browser/checker.ts';
import { readJson } from '../lib/repo.ts';
import { validate, type Schema } from '../lib/schema-lite.ts';
import type { FsDir, FsEntry, FsFile } from '../../src/host/browser/contracts.ts';
import { memoryRoot, MemDir } from '../fsa-shim/memory.ts';
import {
  FAST_RETRY, PDF, PDF2, openReview, putPdf, readAt, rig, sha256, sleep, until, writeAt,
} from './helpers.ts';

const options = { appName: 'Heresay 2.0.0', backups: null, identity: 'k/review.heresay', write: FAST_RETRY };
type Remove = (this: MemDir, n: string, o?: { recursive?: boolean }) => Promise<void>;
const proto = MemDir.prototype as unknown as { removeEntry: Remove };

/** Runs `fn` with MemDir.removeEntry replaced by `patch(original)`. */
async function withRemove<T>(patch: (orig: Remove) => Remove, fn: () => Promise<T>): Promise<T> {
  const orig = proto.removeEntry;
  proto.removeEntry = patch(orig);
  try { return await fn(); } finally { proto.removeEntry = orig; }
}

async function roundOneFolder() {
  const project = memoryRoot('p');
  await putPdf(project, 'review.pdf');
  const folder = await BrowserFolder.open(project, 'review.pdf', options);
  const notes1 = JSON.parse((await folder.read('notes'))!);
  await folder.write('text', JSON.stringify({ format: 1, pdfSha256: folder.roundSha, extractor: 't', pages: [{ n: 1, w: 1, h: 1, text: 'one' }] }));
  await writeAt(folder.dir, 'check.json', '{"format":1}');
  await putPdf(project, 'review.pdf', PDF2);
  const sha2 = await sha256(PDF2);
  const notes2 = JSON.stringify({ ...notes1, round: { n: 2, pdfSha256: sha2 }, send: null });
  const text2 = JSON.stringify({ format: 1, pdfSha256: sha2, extractor: 't', pages: [{ n: 1, w: 1, h: 1, text: 'two' }] });
  return { project, folder, notes1, notes2, text2 };
}

// ---------------------------------------------------------------- BUGS 1, 2

test('BUGS 1: a step after the new notes.json lands that fails (check.json in use) no longer fails the round start', async () => {
  const { folder, notes1, notes2, text2 } = await roundOneFolder();
  await withRemove((orig) => async function (n, o) {
    if (n === 'check.json') throw new DOMException('in use', 'NoModificationAllowedError');
    return orig.call(this, n, o);
  }, () => folder.startRound(notes2, text2));
  assert.equal(folder.round, 2);
  await assert.rejects(folder.write('notes', JSON.stringify(notes1)), /^Error: E_ROUND/);
  assert.equal(JSON.parse((await readAt(folder.dir, 'notes.json'))!).round.n, 2);
});

test('BUGS 1: a round start that fails once notes.json has landed takes the round from the disk', async () => {
  const { folder, notes1, notes2, text2 } = await roundOneFolder();
  // The new notes.json is copied in, but removing the staged copy fails.
  let next: MemDir | null = null;
  await assert.rejects(withRemove((orig) => async function (n, o) {
    if (n === 'notes.json' && this.name === '.next') { next = this; throw new DOMException('in use', 'NoModificationAllowedError'); }
    return orig.call(this, n, o);
  }, () => folder.startRound(notes2, text2)), /^Error: E_IO/);
  assert.ok(next);
  assert.equal(JSON.parse((await readAt(folder.dir, 'notes.json'))!).round.n, 2);
  assert.equal(folder.round, 2, 'the open folder follows the disk');
  await assert.rejects(folder.write('notes', JSON.stringify(notes1)), /^Error: E_ROUND/);
});

test('BUGS 2: a notes save made while the round start runs waits for it, then fails E_ROUND', async () => {
  const { folder, notes1, notes2, text2 } = await roundOneFolder();
  let late: Promise<void> | null = null;
  await withRemove((orig) => async function (n, o) {
    if (n === 'check.json' && !late) late = folder.write('notes', JSON.stringify({ ...notes1, nextNumber: 7 }));
    return orig.call(this, n, o);
  }, () => folder.startRound(notes2, text2));
  assert.ok(late);
  await assert.rejects(late!, /^Error: E_ROUND/);
  const disk = JSON.parse((await readAt(folder.dir, 'notes.json'))!);
  assert.deepEqual([folder.round, disk.round.n], [2, 2]);
});

// ---------------------------------------------------------------- BUGS 3

test('BUGS 3: a PDF rebuilt while the round start finishes is reported in the session and by pdfChanged', async (t) => {
  const r = rig();
  t.after(() => r.host.dispose());
  await openReview(r, await putPdf(r.project, 'grants/review.pdf'));
  const notes = JSON.parse((await r.host.read('notes'))!);
  await putPdf(r.project, 'grants/review.pdf', PDF2);
  const sha2 = await sha256(PDF2);
  const PDF3 = new Uint8Array([...PDF2, ...new TextEncoder().encode('\n% version 3\n')]);
  const sha3 = await sha256(PDF3);
  await until(async () => (await r.host.session())!.incomingSha256 === sha2, 4000, 'version 2 reported');
  const seen: string[] = [];
  r.host.on('pdfChanged', (d) => seen.push(d.sha256));
  let fired = false;
  const s2 = await withRemove((orig) => async function (n, o) {
    if (n === 'check.json' && !fired) { fired = true; await putPdf(r.project, 'grants/review.pdf', PDF3); }
    return orig.call(this, n, o);
  }, async () => {
    await writeAt(r.project, 'grants/review.heresay/check.json', '{}');
    return r.host.startRound(JSON.stringify({ ...notes, round: { n: 2, pdfSha256: sha2 } }),
      JSON.stringify({ format: 1, pdfSha256: sha2, extractor: 'test', pages: [] }));
  });
  assert.ok(fired);
  assert.equal(s2.round, 2);
  assert.equal(s2.incomingSha256, sha3);
  await sleep(2500);
  assert.deepEqual(seen, [sha3], 'reported once');
});

// ---------------------------------------------------------------- BUGS 4

function promptOnly(d: FsDir): FsDir {
  return new Proxy(d, {
    get(target, prop) {
      if (prop === 'queryPermission') return async () => 'prompt';
      const v = (target as unknown as Record<string | symbol, unknown>)[prop];
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

test('BUGS 4: a folder deleted while closed comes back from its backup when the PDF is reached through another folder', async (t) => {
  const r = rig();
  t.after(() => r.host.dispose());
  const grants = await r.project.getDirectoryHandle('grants', { create: true });
  const pdf = await putPdf(r.project, 'grants/review.pdf');
  await openReview(r, pdf, grants);
  const oldId = JSON.parse((await r.host.read('notes'))!).review.id;
  await until(() => r.opfs.list().some(f => f.endsWith('/notes.json')), 3000, 'the backup');
  r.host.dispose();
  const r2 = r.another('');
  t.after(() => r2.host.dispose());
  const other = await putPdf(r.project, 'other/x.pdf');
  r2.pickers.pdfs.push(other);
  const o = (await r2.host.browser!.pickPdf())!;
  r2.pickers.folders.push(r.project);
  assert.equal(await r2.host.browser!.chooseFolder(o), 'open');
  r2.host.dispose();
  await grants.removeEntry('review.heresay', { recursive: true });
  for (const root of await r.handles.roots()) {
    if (root.name === 'grants') await r.handles.putRoot({ ...root, handle: promptOnly(root.handle) });
  }
  const r3 = r.another('');
  t.after(() => r3.host.dispose());
  r3.pickers.pdfs.push(pdf);
  const o3 = (await r3.host.browser!.pickPdf())!;
  r3.page.search = `?r=${o3.key}`;
  const s3 = (await r3.host.session())!;
  assert.equal(s3.folderPath, 'my-project/grants/review.heresay');
  assert.equal(JSON.parse((await r3.host.read('notes'))!).review.id, oldId);
});

// ---------------------------------------------------------------- BUGS 6

test('BUGS 6: writing text.json redoes check.json', async (t) => {
  const r = rig();
  t.after(() => r.host.dispose());
  const { session } = await openReview(r, await putPdf(r.project, 'grants/review.pdf'));
  const notes = JSON.parse((await r.host.read('notes'))!);
  const note = {
    id: 'n-d4te1c2m', number: 1, rev: 1, sentRev: 1, deleted: false, page: 1, anchor: { x: 0.5, y: 0.5 }, context: null,
    transcript: { text: 'Shorter.', state: 'done', edited: true, engine: null, locale: null }, audio: null, crop: null, replies: [], earlier: [],
  };
  await r.host.write('notes', JSON.stringify({ ...notes, nextNumber: 2, notes: [note], send: { seq: 1, next: 'answer' } }));
  await writeAt(r.project, 'grants/review.heresay/agent.json', JSON.stringify({ format: 1, round: 1, agent: { name: 'A' },
    changes: [{ id: 'r1-c1', note: 1, rev: 1, page: 1, quote: 'Riverbend', replacement: 'River bend' }], messages: [] }));
  const check = async () => JSON.parse((await readAt(r.project, 'grants/review.heresay/check.json'))!) as { lines: string[] };
  await until(async () => (await check()).lines.some(l => l.includes("can't check quotes")), 4000, 'the text.json line');
  await sleep(1500);
  await r.host.settled();
  assert.ok((await check()).lines.some(l => l.includes("can't check quotes")), 'settled on the text.json line');
  await r.host.write('text', JSON.stringify({ format: 1, pdfSha256: session.pdfSha256, extractor: 'test',
    pages: [{ n: 1, w: 600, h: 800, text: 'Riverbend grant application' }] }));
  await until(async () => !(await check()).lines.some(l => l.includes("can't check quotes")), 3000, 'check.json redone');
});

// ---------------------------------------------------------------- BUGS 7

test('BUGS 7: a second window under another record key is "busy" before it touches the folder', async (t) => {
  const r = rig();
  t.after(() => r.host.dispose());
  const { opening } = await openReview(r, await putPdf(r.project, 'grants/review.pdf'));
  // Window A is staging a round start: .next/ holds notes.json, round.json not yet written.
  await writeAt(r.project, 'grants/review.heresay/.next/notes.json', '{}');
  const record = (await r.handles.review(opening.key))!;
  await r.handles.putReview({ ...record, key: 'zzzzzzzzzzzz' });
  const b = r.another('?r=zzzzzzzzzzzz');
  t.after(() => b.host.dispose());
  assert.equal(await b.host.session(), null);
  assert.equal((await b.host.browser!.current())!.need, 'busy');
  assert.equal(await readAt(r.project, 'grants/review.heresay/.next/notes.json'), '{}', 'B left A\'s staging alone');
});

// ---------------------------------------------------------------- BUGS 10

test('BUGS 10: a PDF read that fails is tried again at the next poll', async () => {
  const project = memoryRoot('p');
  await putPdf(project, 'review.pdf');
  project.put('review.heresay/notes.json', '{}');
  let failReads = 0;
  const flaky: FsDir = new Proxy(project as FsDir, {
    get(target, prop) {
      if (prop === 'getFileHandle') {
        return async (name: string, o?: { create?: boolean }) => {
          const f = await target.getFileHandle(name, o);
          if (name !== 'review.pdf') return f;
          return new Proxy(f, {
            get(ft, fp) {
              if (fp === 'getFile') {
                return async () => {
                  const file = await ft.getFile();
                  if (failReads <= 0) return file;
                  return new Proxy(file, {
                    get(x, k) {
                      if (k === 'arrayBuffer') return async () => { failReads--; throw new DOMException('locked', 'NotReadableError'); };
                      const v = (x as unknown as Record<string | symbol, unknown>)[k];
                      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(x) : v;
                    },
                  });
                };
              }
              const v = (ft as unknown as Record<string | symbol, unknown>)[fp];
              return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(ft) : v;
            },
          }) as FsFile;
        };
      }
      const v = (target as unknown as Record<string | symbol, unknown>)[prop];
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
  const core = new PollCore({ pdfDir: flaky, pdfName: 'review.pdf', folderName: 'review.heresay' });
  await core.resync();
  project.put('review.pdf', PDF2);
  assert.deepEqual(await core.poll(), []);
  failReads = 1;
  assert.deepEqual(await core.poll(), [], 'the read failed');
  assert.deepEqual(await core.poll(), [{ type: 'pdf', sha: await sha256(PDF2) }], 'tried again');
});

// ---------------------------------------------------------------- small notes

test('swap files left under history/ are removed at open; other files are not', async () => {
  const project = memoryRoot('p');
  await putPdf(project, 'review.pdf');
  (await BrowserFolder.open(project, 'review.pdf', options));
  for (const f of ['history/round-1/document.pdf.crswap', 'history/round-1/agent.json.1.crswap', 'history/round-1/crops/n-aaaaaaaa.png.crswap', 'history/round-1/keep.crswap']) {
    project.put(`review.heresay/${f}`, 'half');
  }
  const folder = await BrowserFolder.open(project, 'review.pdf', options);
  const removed = await folder.removeSwapLeftovers();
  assert.deepEqual(removed.sort(), ['history/round-1/agent.json.1.crswap', 'history/round-1/crops/n-aaaaaaaa.png.crswap', 'history/round-1/document.pdf.crswap']);
  assert.ok(project.get('review.heresay/history/round-1/keep.crswap'));
});

test('a folder deleted with no backup to restore from is made again, and folderRestored lets the page rewrite it', async (t) => {
  const r = rig({ env: { opfs: null } });
  t.after(() => r.host.dispose());
  await openReview(r, await putPdf(r.project, 'grants/review.pdf'));
  const notes = JSON.parse((await r.host.read('notes'))!);
  let restored = 0;
  r.host.on('folderRestored', () => { restored++; });
  (r.project as MemDir).drop('grants/review.heresay');
  await until(() => restored, 4000, 'folderRestored');
  await r.host.write('notes', JSON.stringify(notes));
  assert.equal(JSON.parse((await readAt(r.project, 'grants/review.heresay/notes.json'))!).review.id, notes.review.id);
  assert.ok(await readAt(r.project, 'grants/review.heresay/AGENT-INSTRUCTIONS.md'));
  assert.deepEqual((r.project as MemDir).get('grants/review.heresay/history/round-1/document.pdf'), PDF);
});

// ---------------------------------------------------------------- SECURITY 4, 5, 7, 2

/** A folder whose `name` is a link to `target`: invisible to reads and listings; create follows it (the suspected
 *  Chrome behaviour). */
function withLink(dir: MemDir, name: string, target: FsDir): FsDir {
  return new Proxy(dir as FsDir, {
    get(t, prop) {
      if (prop === 'getDirectoryHandle') {
        return async (n: string, o?: { create?: boolean }) => {
          if (n !== name) return t.getDirectoryHandle(n, o);
          if (o?.create) return target;
          throw new DOMException('not found', 'NotFoundError');
        };
      }
      if (prop === 'getFileHandle') {
        return async (n: string, o?: { create?: boolean }) => {
          if (n === name) throw new DOMException('not found', 'NotFoundError');
          return t.getFileHandle(n, o);
        };
      }
      const v = (t as unknown as Record<string | symbol, unknown>)[prop];
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
}

test('SECURITY 4: a notes folder that is a link to elsewhere is refused, and nothing is written there', async () => {
  const project = memoryRoot('p');
  await putPdf(project, 'review.pdf');
  const elsewhere = memoryRoot('elsewhere');
  await assert.rejects(BrowserFolder.open(withLink(project, 'review.heresay', elsewhere), 'review.pdf', options),
    /^Error: E_IO: review\.heresay isn't an ordinary folder/);
  assert.deepEqual(elsewhere.list(), []);
});

test('SECURITY 5: opening and starting a round never delete a folder with its contents, and move only crops', async () => {
  const { project, folder, notes2, text2 } = await roundOneFolder();
  for (const f of ['crops/n-aaaaaaaa.png', 'crops/notes.txt', 'crops/sub/deep.txt']) project.put(`review.heresay/${f}`, 'x');
  const recursive: string[] = [];
  await withRemove((orig) => async function (n, o) {
    if (o?.recursive) recursive.push(n);
    return orig.call(this, n, o);
  }, async () => {
    await folder.startRound(notes2, text2);
    project.put('review.heresay/.next/notes.json', '{}');
    project.put('review.heresay/.next/elsewhere/x.txt', 'x');
    await BrowserFolder.open(project, 'review.pdf', options);
  });
  assert.deepEqual(recursive, []);
  assert.ok(project.get('review.heresay/history/round-1/crops/n-aaaaaaaa.png'));
  assert.ok(project.get('review.heresay/crops/notes.txt'), 'not a crop: left where it was');
  assert.ok(project.get('review.heresay/crops/sub/deep.txt'));
  assert.equal(project.get('review.heresay/.next/notes.json'), null, 'known staging files removed');
  assert.ok(project.get('review.heresay/.next/elsewhere/x.txt'), 'anything else left alone');
});

test('SECURITY 7: Forget removes the review and, when no other review uses it, its allowed folder', async (t) => {
  const r = rig();
  t.after(() => r.host.dispose());
  const a = (await openReview(r, await putPdf(r.project, 'grants/a.pdf'))).opening;
  r.pickers.pdfs.push(await putPdf(r.project, 'grants/b.pdf'));
  const b = (await r.host.browser!.pickPdf())!;
  await r.host.browser!.forget(a.key);
  assert.equal((await r.handles.roots()).length, 1, 'b still uses it');
  assert.equal(await r.handles.review(a.key), null);
  await r.host.browser!.forget(b.key);
  assert.deepEqual(await r.handles.roots(), []);
  assert.equal((memoryHandleStore() as { deleteRoot?: unknown }).deleteRoot !== undefined, true);
});

test('SECURITY 2: backups hold only the protocol\'s own files, and a file over the cap is skipped and reported once', async () => {
  const project = memoryRoot('p');
  const opfs = memoryRoot('opfs');
  const logs: string[] = [];
  const backups = new Backups(async () => opfs, (m) => logs.push(m), { maxFileBytes: 300_000 });
  await putPdf(project, 'review.pdf');
  const folder = await BrowserFolder.open(project, 'review.pdf', { ...options, backups });
  for (const f of ['agent.json', 'audio/n-aaaaaaaa-1.webm', 'audio/notes.txt', 'build/out.bin', 'node_modules/x/index.js', 'notes.json.bak', 'history/round-1/extra.txt']) {
    project.put(`review.heresay/${f}`, 'x');
  }
  project.put('review.heresay/audio/n-bbbbbbbb-1.m4a', new Uint8Array(400_000));
  await folder.backup();
  await folder.backup();
  const files = opfs.list().map(f => f.replace(/^backups\/[^/]+\//, ''));
  assert.deepEqual(files, ['.backup.json', '.gitignore', 'AGENT-INSTRUCTIONS.md', 'agent.json', 'audio/n-aaaaaaaa-1.webm', 'history/round-1/document.pdf', 'notes.json']);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /audio\/n-bbbbbbbb-1\.m4a/);
});

// ---------------------------------------------------------------- E2E-2 §1: agent.json's stamp, echoed in check.json

test('E2E-2 1: agentStampOf takes a valid "stamp" and treats anything else as none', () => {
  const enc = (v: unknown) => new TextEncoder().encode(typeof v === 'string' ? v : JSON.stringify(v));
  const base = { format: 1, round: 1 };
  assert.equal(agentStampOf(enc({ ...base, stamp: '1' })), '1');
  assert.equal(agentStampOf(enc({ ...base, stamp: '2026-12-21 10:00 · run 2' })), '2026-12-21 10:00 · run 2');
  assert.equal(agentStampOf(enc({ ...base, stamp: '🌱'.repeat(64) })), '🌱'.repeat(64), '64 characters, not 64 code units');
  assert.equal(agentStampOf(new Uint8Array([0xef, 0xbb, 0xbf, ...enc({ ...base, stamp: 'b' })])), 'b', 'after a byte order mark');
  for (const stamp of [undefined, null, 7, true, ['1'], { v: 1 }, '', 'x'.repeat(65), '1\n2', 'a\tb', 'x\u0085', 'bi\u202Edi',
    'l\u2028p', '\ud835']) {
    assert.equal(agentStampOf(enc({ ...base, stamp })), null, JSON.stringify(stamp));
  }
  assert.equal(agentStampOf(enc('{"format": 1, "stamp": "3",}')), null, 'not JSON');
  assert.equal(agentStampOf(enc('["stamp"]')), null);
  assert.equal(agentStampOf(enc('{"agent": {"stamp": "nested"}}')), null, 'top level only');
  assert.equal(agentStampOf(new Uint8Array([0xff, 0xfe, 0x7b, 0x00, 0x7d, 0x00])), null, 'UTF-16');
  assert.equal(agentStampOf(null), null);
  const big = JSON.stringify({ ...base, stamp: 'big', pad: 'x'.repeat(5 * 1024 * 1024) });
  assert.equal(agentStampOf(enc(big)), null, 'over 5 MB');
});

test('E2E-2 1: check.json echoes the stamp of the agent.json it checked, and validates against its schema', async (t) => {
  const r = rig();
  t.after(() => r.host.dispose());
  await openReview(r, await putPdf(r.project, 'grants/review.pdf'));
  const read = async () => JSON.parse((await readAt(r.project, 'grants/review.heresay/check.json'))!) as CheckFile;
  const checkSchema = readJson<Schema>('protocol/schema/check.schema.json');
  const agentSchema = readJson<Schema>('protocol/schema/agent.schema.json');
  assert.equal((await read()).agentStamp, null, 'no agent.json');
  assert.deepEqual(validate(checkSchema, await read()), []);

  const agent = { format: 1, round: 1, stamp: '1', agent: { name: 'A' }, changes: [], messages: [] };
  assert.deepEqual(validate(agentSchema, agent), []);
  await writeAt(r.project, 'grants/review.heresay/agent.json', JSON.stringify(agent));
  const c1 = await until(async () => { const c = await read(); return c.agentStamp === '1' ? c : null; }, 4000, 'stamp 1');
  assert.equal(c1.agentSha256, await sha256(JSON.stringify(agent)));
  assert.deepEqual(validate(checkSchema, c1), []);

  await writeAt(r.project, 'grants/review.heresay/agent.json', JSON.stringify({ ...agent, stamp: 2 }));
  const c2 = await until(async () => { const c = await read(); return c.agentSha256 !== c1.agentSha256 ? c : null; }, 4000, 'the next check');
  assert.equal(c2.agentStamp, null, 'a stamp that is not a string is no stamp');
  assert.deepEqual([c2.ok, c2.lines], [c1.ok, c1.lines], 'and changes nothing else');
  assert.deepEqual(validate(checkSchema, c2), []);
  assert.notDeepEqual(validate(checkSchema, { ...c2, agentStamp: 'x'.repeat(65) }), [], 'the schema stays strict');
});

void ({} as FsEntry);

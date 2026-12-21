// Web Locks (one window per review) and backups in the origin's private file system.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ReviewLocks, holdLock, memoryLocks, type LockManagerLike } from '../../src/host/browser/locks.ts';
import { Backups, backupName } from '../../src/host/browser/backup.ts';
import { BrowserFolder } from '../../src/host/browser/folder.ts';
import type { FsDir } from '../../src/host/browser/contracts.ts';
import { memoryRoot } from '../fsa-shim/memory.ts';
import { FAST_RETRY, putPdf, sha256, writeAt } from './helpers.ts';

const managers: [string, () => LockManagerLike][] = [['memoryLocks', () => memoryLocks()]];
const nav = (globalThis as { navigator?: { locks?: LockManagerLike } }).navigator;
if (nav?.locks) managers.push(['navigator.locks', () => nav.locks!]);

for (const [name, make] of managers) {
  test(`locks (${name}): held until released, refused meanwhile, free again after`, async () => {
    const locks = make();
    const lockName = `heresay:review:test${Math.random().toString(36).slice(2, 10)}`;
    const release = await holdLock(lockName, locks);
    assert.ok(release);
    assert.equal(await holdLock(lockName, locks), null);
    release();
    await new Promise(r => setTimeout(r, 10));
    const again = await holdLock(lockName, locks);
    assert.ok(again);
    again();
  });

  test(`ReviewLocks (${name}): the key and the review id, all released together`, async () => {
    const locks = make();
    const a = new ReviewLocks(locks), b = new ReviewLocks(locks);
    const key = Math.random().toString(36).slice(2, 14).padEnd(12, '0');
    const id = `h-${Math.random().toString(36).slice(2, 10).padEnd(8, '0')}`;
    assert.equal(await a.takeKey(key), true);
    assert.equal(await a.takeReviewId(id), true);
    assert.equal(await b.takeKey(key), false);
    assert.equal(await b.takeReviewId(id), false);
    a.releaseAll();
    await new Promise(r => setTimeout(r, 10));
    assert.equal(await b.takeKey(key), true);
    assert.equal(await b.takeReviewId(id), true);
    b.releaseAll();
  });
}

test('backups: named <review id>-<8 hex of the identity>; never from a review id that isn\'t one', async () => {
  assert.equal(await backupName('h-7rvb2k4q', 'k/x.heresay'), `h-7rvb2k4q-${(await sha256('k/x.heresay')).slice(0, 8)}`);
  assert.equal(await backupName('../../etc', 'k/x.heresay'), null);
});

test('a backup mirrors the folder minus crops, .next, check.json and swap files, and drops files that went', async () => {
  const project = memoryRoot('p');
  const opfs = memoryRoot('opfs');
  const backups = new Backups(async () => opfs);
  await putPdf(project, 'review.pdf');
  const folder = await BrowserFolder.open(project, 'review.pdf', { appName: 'Heresay 2.0.0', backups, identity: 'k/review.heresay', write: FAST_RETRY });
  for (const f of ['agent.json', 'crops/n-aaaaaaaa.png', 'audio/n-aaaaaaaa-1.webm', 'check.json', '.next/round.json', 'notes.json.crswap', 'text.json']) {
    await writeAt(folder.dir, f, 'x');
  }
  await folder.backup();
  const name = (await backupName(folder.reviewId, 'k/review.heresay'))!;
  const files = opfs.list().map(f => f.slice(`backups/${name}/`.length));
  assert.deepEqual(files, ['.backup.json', '.gitignore', 'AGENT-INSTRUCTIONS.md', 'agent.json', 'audio/n-aaaaaaaa-1.webm',
    'history/round-1/document.pdf', 'notes.json', 'text.json']);
  const record = JSON.parse(opfs.text(`backups/${name}/.backup.json`)!);
  assert.equal(record.folder, 'k/review.heresay');
  assert.equal(record.pdf, 'review.pdf');
  assert.match(record.files['notes.json'], /^\d+:\d+$/);

  project.drop('review.heresay/agent.json');
  project.drop('review.heresay/text.json');
  await folder.backup();
  assert.ok(!opfs.list().some(f => f.endsWith('/agent.json') || f.endsWith('/text.json')), 'mirrored top files go when they go');

  // A folder half deleted (notes.json missing): the backup isn't touched.
  project.drop('review.heresay/notes.json');
  await folder.backup();
  assert.ok(opfs.list().some(f => f.endsWith(`${name}/notes.json`)));
  assert.equal((await backups.find('k/review.heresay'))?.name, name);
  assert.equal(await backups.find('other/review.heresay'), null);
});

test('a full origin storage turns backups off for the session and says so once', async () => {
  const project = memoryRoot('p');
  const logs: string[] = [];
  const full = memoryRoot('opfs');
  const quota: FsDir = {
    kind: 'directory', name: 'opfs', isSameEntry: (o) => full.isSameEntry(o), queryPermission: (o) => full.queryPermission(o),
    requestPermission: (o) => full.requestPermission(o), getFileHandle: (n, o) => full.getFileHandle(n, o),
    getDirectoryHandle: async () => { throw new DOMException('full', 'QuotaExceededError'); },
    removeEntry: (n, o) => full.removeEntry(n, o), entries: () => full.entries(), resolve: (o) => full.resolve(o),
  };
  const backups = new Backups(async () => quota, (m) => logs.push(m));
  await putPdf(project, 'review.pdf');
  const folder = await BrowserFolder.open(project, 'review.pdf', { appName: 'Heresay 2.0.0', backups, identity: 'k/r', write: FAST_RETRY });
  await folder.backup();
  await folder.backup();
  assert.equal(backups.off, true);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /backups are off/);
});

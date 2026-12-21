// Watching files (web/src/host/browser/poll.ts): agent.json changes, the folder disappearing, and a new PDF only once
// it has held still for two polls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PollCore, Poller, type PollEvent } from '../../src/host/browser/poll.ts';
import { memoryRoot } from '../fsa-shim/memory.ts';
import { PDF, PDF2, sha256, sleep, until } from './helpers.ts';

async function setup() {
  const project = memoryRoot('p');
  project.put('review.pdf', PDF);
  project.put('review.heresay/notes.json', '{}');
  const core = new PollCore({ pdfDir: project, pdfName: 'review.pdf', folderName: 'review.heresay' });
  await core.resync();
  return { project, core };
}

test('what is there at the start counts as seen', async () => {
  const { project, core } = await setup();
  project.put('review.heresay/agent.json', '{}');
  const again = new PollCore({ pdfDir: project, pdfName: 'review.pdf', folderName: 'review.heresay' });
  await again.resync();
  assert.deepEqual(await again.poll(), []);
  assert.deepEqual(await core.poll(), [{ type: 'agent' }], 'the first core saw agent.json appear');
});

test('agent.json created, changed and removed are each reported once', async () => {
  const { project, core } = await setup();
  project.put('review.heresay/agent.json', '{"a":1}');
  assert.deepEqual(await core.poll(), [{ type: 'agent' }]);
  assert.deepEqual(await core.poll(), []);
  project.put('review.heresay/agent.json', '{"a":2}');
  assert.deepEqual(await core.poll(), [{ type: 'agent' }]);
  project.drop('review.heresay/agent.json');
  assert.deepEqual(await core.poll(), [{ type: 'agent' }]);
  assert.deepEqual(await core.poll(), []);
});

test('a new PDF is hashed only once its stamp holds for two polls, and only once', async () => {
  const { project, core } = await setup();
  project.put('review.pdf', PDF2.slice(0, 1000)); // the build is half way
  assert.deepEqual(await core.poll(), [], 'first sight of the new stamp');
  project.put('review.pdf', PDF2); // still writing
  assert.deepEqual(await core.poll(), [], 'the stamp moved again');
  assert.deepEqual(await core.poll(), [{ type: 'pdf', sha: await sha256(PDF2) }], 'held still for two polls');
  assert.deepEqual(await core.poll(), [], 'not again for the same stamp');
});

test('a PDF that goes missing and comes back is hashed again', async () => {
  const { project, core } = await setup();
  project.drop('review.pdf');
  assert.deepEqual(await core.poll(), []);
  assert.deepEqual(await core.poll(), []);
  project.put('review.pdf', PDF);
  assert.deepEqual(await core.poll(), []);
  assert.deepEqual(await core.poll(), [{ type: 'pdf', sha: await sha256(PDF) }]);
});

test('the folder or notes.json gone is reported; a staged round start is not "gone"', async () => {
  const { project, core } = await setup();
  project.drop('review.heresay/notes.json');
  assert.deepEqual(await core.poll(), [{ type: 'gone' }]);
  project.put('review.heresay/.next/round.json', '{"from":1,"to":2}');
  assert.deepEqual(await core.poll(), []);
  project.drop('review.heresay');
  assert.deepEqual(await core.poll(), [{ type: 'gone' }]);
});

test('swap files never count as a change', async () => {
  const { project, core } = await setup();
  project.put('review.heresay/agent.json.crswap', 'half');
  project.put('review.pdf.crswap', 'half');
  assert.deepEqual(await core.poll(), []);
  assert.deepEqual(await core.poll(), []);
});

test('the Poller polls on the page every interval, pauses, and polls at once when asked', async () => {
  const { project } = await setup();
  const seen: PollEvent[] = [];
  const poller = new Poller({ pdfDir: project, pdfName: 'review.pdf', folderName: 'review.heresay' }, (e) => seen.push(...e), { interval: 30 });
  await poller.start();
  assert.equal(poller.inWorker, false);
  try {
    project.put('review.heresay/agent.json', '{}');
    await until(() => seen.length > 0, 2000, 'a poll');
    assert.deepEqual(seen, [{ type: 'agent' }]);
    await poller.pause();
    project.put('review.heresay/agent.json', '{"b":1}');
    await sleep(100);
    assert.equal(seen.length, 1, 'nothing while paused');
    await poller.resume();
    await sleep(100);
    assert.equal(seen.length, 1, 'resume starts from the files as they are');
    project.put('review.heresay/agent.json', '{"b":2}');
    await poller.pollNow();
    assert.equal(seen.length, 2);
  } finally {
    poller.stop();
  }
});

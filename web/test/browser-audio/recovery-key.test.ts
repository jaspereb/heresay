// A take cut off by a closed page comes back whatever record opens its review next (BUGS-2 finding 8): the real
// AudioCapture (on Node fakes of the microphone and recorder) behind BrowserHost, with W-A's test rig.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAudioCapture } from '../../src/host/browser/audio.ts';
import type { AudioCapture } from '../../src/host/browser/contracts.ts';
import { openReview, putPdf, readAt, rig, sleep, until, type Rig } from '../browser/helpers.ts';
import { FakeRecorder, Recorder, fakeMic, memoryTakes, type MemoryTakes } from './node-fakes.ts';

/** Puts a real AudioCapture, keeping its chunks in `takes`, behind a rig's BrowserHost. */
function realCapture(r: Rig, takes: MemoryTakes): AudioCapture {
  const mic = fakeMic();
  const audio = createAudioCapture({ getUserMedia: (c) => mic.getUserMedia(c), Recorder, AudioContext: null, takes, decode: null });
  Object.assign(r.audio, {
    start: audio.start.bind(audio), stop: audio.stop.bind(audio), cancel: audio.cancel.bind(audio),
    leftovers: audio.leftovers.bind(audio), clear: audio.clear.bind(audio),
  });
  return audio;
}

test('a take cut off before the review was removed from Recent comes back when the PDF is opened again', async (t) => {
  FakeRecorder.reset();
  const takes = memoryTakes();
  const r = rig();
  const first = realCapture(r, takes);
  const pdf = await putPdf(r.project, 'grants/review.pdf');
  const { opening } = await openReview(r, pdf);

  await r.host.record('n-aaaaaaaa-1');
  const rec = FakeRecorder.instances[FakeRecorder.instances.length - 1]!;
  for (let i = 0; i < 3; i++) rec.tick();
  await sleep(20);
  r.host.dispose(); // the page closes mid-take: no stop
  t.after(() => first.cancel());

  const later = r.another('');
  t.after(() => later.host.dispose());
  realCapture(later, takes);
  await later.host.browser!.forget(opening.key); // ✕ on the Recent row
  const { opening: again } = await openReview(later, pdf);
  assert.notEqual(again.key, opening.key, 'a new record for the same review');

  const got: { audioId: string; reason: string }[] = [];
  later.host.on('recordingStopped', (d) => got.push({ audioId: d.recording.audioId, reason: d.reason }));
  await until(() => got.length, 2000, 'the recovered take');
  assert.deepEqual(got, [{ audioId: 'n-aaaaaaaa-1', reason: 'closing' }]);
  assert.equal(await readAt(later.project, 'grants/review.heresay/audio/n-aaaaaaaa-1.m4a'), 'c0c1c2');
  assert.equal(takes.rows.size, 0, 'its chunks are cleared once the file is written');
});

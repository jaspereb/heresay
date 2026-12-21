// fakeSpeech(), the stand-in the test app gives BrowserHost: it must behave like the real Speech's contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FAKE_TRANSCRIPT, fakeSpeech } from './fakes.ts';
import { FakeTrack, asTrack } from './node-fakes.ts';

const track = () => asTrack(new FakeTrack());

test('ready: a take with sound gives the fixed words; a silent take gives none', async () => {
  const s = fakeSpeech();
  assert.equal(await s.status(), 'ready');
  s.listen('a-take0001', track());
  assert.deepEqual(await s.finish('a-take0001', true), { text: FAKE_TRANSCRIPT, locale: 'en-US' });
  s.listen('a-take0002', track());
  assert.deepEqual(await s.finish('a-take0002', false), { text: null, locale: 'en-US' });
  assert.deepEqual(await s.transcribeFile(new Uint8Array([1]), 'm4a'), { text: FAKE_TRANSCRIPT, locale: 'en-US' });
});

test('needs-download → downloading → ready on install(), and takes before then say no-model', async () => {
  const s = fakeSpeech({ status: 'needs-download', installMs: 20, transcript: 'Typed words.' });
  const seen: string[] = [];
  s.onStatus((st) => seen.push(st));
  s.listen('a-take0003', track());
  assert.deepEqual(await s.finish('a-take0003', true), { text: null, locale: 'en-US', error: 'no-model' });
  await s.install();
  assert.equal(await s.status(), 'downloading');
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(seen, ['downloading', 'ready']);
  assert.deepEqual(await s.transcribeFile(new Uint8Array([1]), 'webm'), { text: 'Typed words.', locale: 'en-US' });
});

test('unavailable: no words, error unavailable; set() moves the status by hand', async () => {
  const s = fakeSpeech({ status: 'unavailable' });
  s.listen('a-take0004', track());
  assert.equal((await s.finish('a-take0004', true)).error, 'unavailable');
  await s.install();
  assert.equal(await s.status(), 'unavailable', 'nothing to download');
  const seen: [string, string | undefined][] = [];
  s.onStatus((st, r) => seen.push([st, r]));
  s.set('ready');
  assert.deepEqual(seen, [['ready', undefined]]);
});

test('an empty transcript: two takes with sound turn speech off with reason no-words', async () => {
  const s = fakeSpeech({ transcript: '' });
  const seen: [string, string | undefined][] = [];
  s.onStatus((st, r) => seen.push([st, r]));
  for (const id of ['a-take0005', 'a-take0006']) { s.listen(id, track()); await s.finish(id, true); }
  assert.deepEqual(seen, [['unavailable', 'no-words']]);
  assert.equal(await s.status(), 'unavailable');
});

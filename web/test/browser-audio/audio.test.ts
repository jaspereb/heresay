// The browser's AudioCapture (web/src/host/browser/audio.ts) and take recovery (takes.ts), on fakes of
// getUserMedia, MediaRecorder, AudioContext and the chunk store. The real browser is in capture.spec.ts.
import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { createAudioCapture, judgeSilence, measure, micError, pickFormat, type AudioDeps, type Decode } from '../../src/host/browser/audio.ts';
import { TAKE_EXPIRY_MS, extFor, joinLeftovers, upgradeAppDb } from '../../src/host/browser/takes.ts';
import { IDB_STORES, TAKE_CAP_MS } from '../../src/host/browser/names.ts';
import { FakeMeterContext, FakeRecorder, Recorder, fakeMic, flush, memoryTakes, type FakeTrack, type MemoryTakes } from './node-fakes.ts';

let clock = 0;
let wall = 1_700_000_000_000;
const now = () => clock;

/** Moves the clock and the mocked timers on, in 50 ms steps, letting promises run between. */
async function advance(ms: number, step = 50): Promise<void> {
  for (let left = ms; left > 0; left -= step) {
    const d = Math.min(step, left);
    clock += d;
    wall += d;
    mock.timers.tick(d);
    await flush(2);
  }
}

/** A decoder that hears `amplitude` in every take (0.3 ≈ −13 dBFS; 0.002 ≈ −57 dBFS, below the silence line). */
const decodesTo = (amplitude: number): Decode => async () => {
  const data = new Float32Array(4800).map((_, i) => amplitude * Math.sin(i / 5));
  return { sampleRate: 48_000, getChannelData: () => data };
};
const undecodable: Decode = async () => { throw new Error('EncodingError'); };

function setup(over: Partial<AudioDeps> = {}) {
  const mic = fakeMic();
  const takes = memoryTakes();
  const audio = createAudioCapture({
    getUserMedia: (c) => mic.getUserMedia(c), Recorder, AudioContext: FakeMeterContext, takes, now,
    wallClock: () => wall, decode: decodesTo(0.3), ...over,
  });
  const rec = () => FakeRecorder.instances[FakeRecorder.instances.length - 1]!;
  const track = () => mic.streams[mic.streams.length - 1]!.tracks[0]!;
  return { mic, takes, audio, rec, track };
}

/** Records `seconds` of chunks, one per timeslice. */
async function record(rec: () => FakeRecorder, seconds: number): Promise<void> {
  for (let i = 0; i < seconds; i++) { await advance(1000); rec().tick(); await flush(); }
}

const text = (b: Uint8Array) => new TextDecoder().decode(b);

beforeEach(() => {
  clock = 0;
  FakeRecorder.reset();
  FakeMeterContext.reset();
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
});
afterEach(() => mock.timers.reset());

test('AAC is asked for by name first, then Opus in WebM; plain audio/mp4 is never asked for', () => {
  const asked: string[] = [];
  assert.equal(pickFormat((t) => { asked.push(t); return true; })?.ext, 'm4a');
  assert.deepEqual(asked, ['audio/mp4;codecs=mp4a.40.2']);
  assert.equal(pickFormat((t) => t === 'audio/webm;codecs=opus')?.ext, 'webm');
  assert.equal(pickFormat(() => false), null);
  assert.equal(pickFormat(() => { throw new Error('old browser'); }), null);
  assert.equal(extFor('audio/mp4;codecs=mp4a.40.2'), 'm4a');
  assert.equal(extFor('audio/webm;codecs=opus'), 'webm');
  assert.equal(extFor('audio/ogg;codecs=opus'), null);
});

test('getUserMedia failures become the error codes the UI knows', () => {
  const err = (name: string) => Object.assign(new Error('x'), { name });
  assert.match(micError(err('NotAllowedError')), /^E_MIC_DENIED: /);
  assert.match(micError(err('SecurityError')), /^E_MIC_DENIED: /);
  assert.match(micError(err('NotFoundError')), /^E_NO_MIC: /);
  assert.match(micError(err('OverconstrainedError')), /^E_NO_MIC: /);
  assert.match(micError(new TypeError('no mediaDevices')), /^E_NO_MIC: /);
  assert.match(micError(err('NotReadableError')), /^E_BUSY: /);
  assert.match(micError('weird'), /^E_NO_MIC: /);
});

test('the level is RMS in dBFS to 0.1, with −160 for silence', () => {
  assert.deepEqual(measure(new Float32Array(100)), { dbfs: -160, peak: 0 });
  const full = new Float32Array(1000).fill(1);
  assert.deepEqual(measure(full), { dbfs: 0, peak: 1 });
  const half = new Float32Array(1000).map((_, i) => (i % 2 ? 0.5 : -0.5));
  assert.equal(measure(half).dbfs, -6);
  assert.equal(measure(half).peak, 0.5);
});

test('a take: one mic, the same track for speech, chunks saved as they come, joined in order at stop', async () => {
  const { mic, takes, audio, rec, track } = setup();
  const t = await audio.start('a-take0001', 'reviewkey001');
  assert.equal(mic.calls.length, 1);
  assert.deepEqual(mic.calls[0], { audio: { channelCount: 1 } });
  assert.equal(t, track(), 'start() resolves with the track the recorder records');
  assert.equal(rec().stream.tracks[0], track());
  assert.deepEqual(rec().options, { mimeType: 'audio/mp4;codecs=mp4a.40.2', audioBitsPerSecond: 64_000 });
  assert.equal(rec().timeslice, 1000);

  await record(rec, 3);
  assert.deepEqual([...takes.rows.keys()].sort(), ['a-take0001#0', 'a-take0001#1', 'a-take0001#2']);
  const c1 = takes.rows.get('a-take0001#1')!.chunk;
  assert.equal(c1.reviewKey, 'reviewkey001');
  assert.equal(c1.mime, 'audio/mp4;codecs=mp4a.40.2');
  assert.equal(c1.at, 2000);
  assert.equal(c1.startedAt, wall - 3000);

  await advance(400);
  const done = await audio.stop();
  assert.equal(done.audioId, 'a-take0001');
  assert.equal(done.ext, 'm4a');
  assert.equal(text(done.bytes), 'c0c1c2c3', 'every chunk, the last one included, in order');
  assert.equal(done.recording.durationMs, 3400);
  assert.equal(done.recording.silent, false);
  assert.ok(done.recording.peakDbfs > -12 && done.recording.peakDbfs < 0);
  assert.equal(takes.rows.size, 4, 'the chunks stay until the file is written');
  await advance(100);
  assert.equal(track().readyState, 'ended', 'the microphone is let go');
  assert.ok(FakeMeterContext.instances.every((c) => c.closed));
  await audio.clear('a-take0001');
  assert.equal(takes.rows.size, 0);
  await assert.rejects(audio.stop(), /^Error: E_NOT_RECORDING: /);
});

test('WebM when the browser has no AAC encoder', async () => {
  FakeRecorder.supported = new Set(['audio/webm;codecs=opus']);
  const { audio, rec } = setup();
  await audio.start('a-take0002', 'reviewkey001');
  await record(rec, 1);
  const done = await audio.stop();
  assert.equal(done.ext, 'webm');
  assert.equal(rec().options.mimeType, 'audio/webm;codecs=opus');
});

test('a browser that records neither format never opens the microphone', async () => {
  FakeRecorder.supported = new Set();
  const { mic, audio } = setup();
  await assert.rejects(audio.start('a-take0003', 'reviewkey001'), /^Error: E_UNSUPPORTED: /);
  assert.equal(mic.calls.length, 0);
});

test('a blocked microphone: E_MIC_DENIED, and nothing is left recording', async () => {
  const { mic, audio } = setup();
  mic.failNext = 'NotAllowedError';
  await assert.rejects(audio.start('a-take0004', 'reviewkey001'), /^Error: E_MIC_DENIED: /);
  assert.equal(FakeRecorder.instances.length, 0);
  await assert.rejects(audio.stop(), /E_NOT_RECORDING/);
  mic.failNext = 'NotReadableError';
  await assert.rejects(audio.start('a-take0004', 'reviewkey001'), /^Error: E_BUSY: /);
  await audio.start('a-take0004', 'reviewkey001'); // and the next try works
});

test('one take at a time', async () => {
  const { audio } = setup();
  await audio.start('a-take0005', 'reviewkey001');
  await assert.rejects(audio.start('a-take0006', 'reviewkey001'), /^Error: E_BUSY: /);
  await audio.stop();
  await audio.start('a-take0006', 'reviewkey001');
});

test('levels 20 times a second with the microphone name, and the silence rule', async () => {
  const { audio } = setup();
  const levels: { dbfs: number; device?: string }[] = [];
  const off = audio.onLevel((dbfs, device) => levels.push({ dbfs, device }));
  await audio.start('a-take0007', 'reviewkey001');
  await advance(1000);
  assert.equal(levels.length, 20);
  assert.equal(levels[0]!.device, 'Test Microphone');
  assert.ok(levels.every((l) => l.dbfs > -45));
  await audio.stop();
  await advance(500);
  assert.equal(levels.length, 20, 'no levels after the take');
  off();

  FakeMeterContext.amplitude = 0.002; // about −57 dBFS: below the line
  const q = setup({ decode: decodesTo(0.002) });
  await q.audio.start('a-take0008', 'reviewkey001');
  await advance(2000);
  const quiet = await q.audio.stop();
  assert.equal(quiet.recording.silent, true);
  assert.ok(quiet.recording.peakDbfs < -45);
});

test('a take the meter heard nothing in (a hidden window\'s slowed timer) is not silent when its audio has sound', async () => {
  FakeMeterContext.amplitude = 0; // every sample the slowed meter took fell in a pause
  const loud = setup({ decode: decodesTo(0.3) });
  await loud.audio.start('a-hidden01', 'reviewkey001');
  await record(loud.rec, 2);
  const r = await loud.audio.stop();
  assert.equal(r.recording.silent, false, 'judged on the recorded audio, which no timer can starve');
  assert.ok(r.recording.peakDbfs > -20);

  const quiet = setup({ decode: decodesTo(0.002) });
  await quiet.audio.start('a-hidden02', 'reviewkey001');
  await record(quiet.rec, 2);
  assert.equal((await quiet.audio.stop()).recording.silent, true, 'really silent stays silent');

  for (const decode of [undecodable, null]) {
    const unsure = setup({ decode });
    await unsure.audio.start('a-hidden03', 'reviewkey001');
    await record(unsure.rec, 2);
    assert.equal((await unsure.audio.stop()).recording.silent, false, 'unsure: never silent');
  }
});

test('judgeSilence: the meter hearing sound settles it without decoding', async () => {
  let decoded = 0;
  const spy: Decode = async (b) => { decoded++; return decodesTo(0)(b); };
  assert.deepEqual(await judgeSilence(new Uint8Array([1]), { peakDbfs: -10, heard: true }, spy), { silent: false, peakDbfs: -10 });
  assert.equal(decoded, 0);
  assert.equal((await judgeSilence(new Uint8Array([1]), { peakDbfs: -70, heard: false }, spy)).silent, true);
  assert.equal(decoded, 1);
  assert.equal((await judgeSilence(new Uint8Array(0), null, spy)).silent, false, 'no bytes: not silent');
});

test('without a level meter or a decoder no take is called silent', async () => {
  const { audio } = setup({ AudioContext: null, decode: null });
  const levels: number[] = [];
  audio.onLevel((d) => levels.push(d));
  await audio.start('a-take0009', 'reviewkey001');
  await advance(1000);
  const done = await audio.stop();
  assert.equal(levels.length, 0);
  assert.equal(done.recording.silent, false);
});

test('the 5:00 cap stops the take by itself, and stop() gives exactly 5:00', async () => {
  const { audio, rec, track } = setup();
  const ended: string[] = [];
  audio.onEnded((r) => ended.push(r));
  await audio.start('a-take0010', 'reviewkey001');
  await advance(TAKE_CAP_MS - 50, 1000);
  assert.deepEqual(ended, []);
  await advance(100);
  assert.deepEqual(ended, ['cap']);
  assert.equal(rec().state, 'inactive');
  await advance(50);
  assert.equal(track().readyState, 'ended');
  const done = await audio.stop();
  assert.equal(done.recording.durationMs, TAKE_CAP_MS);
});

test('a microphone that goes away ends the take with reason device', async () => {
  const { audio, rec, track } = setup();
  const ended: string[] = [];
  audio.onEnded((r) => ended.push(r));
  await audio.start('a-take0011', 'reviewkey001');
  await record(rec, 2);
  (track() as FakeTrack).unplug();
  assert.deepEqual(ended, ['device']);
  await advance(1000);
  const done = await audio.stop();
  assert.equal(done.recording.durationMs, 2000);
  assert.equal(text(done.bytes), 'c0c1c2');
});

test('cancel throws the take away, chunks included', async () => {
  const { audio, rec, takes, track } = setup();
  await audio.start('a-take0012', 'reviewkey001');
  await record(rec, 2);
  assert.equal(takes.rows.size, 2);
  await audio.cancel();
  await advance(100);
  assert.equal(takes.rows.size, 0);
  assert.equal(track().readyState, 'ended');
  await assert.rejects(audio.stop(), /E_NOT_RECORDING/);
  await audio.cancel(); // nothing to cancel: fine
});

test('stop or cancel while the browser still asks for the microphone waits for the answer', async () => {
  const { mic, audio, track } = setup();
  mic.hold = true;
  const started = audio.start('a-take0013', 'reviewkey001');
  const cancelled = audio.cancel();
  await flush();
  mic.release();
  await started;
  await cancelled;
  await advance(100);
  assert.equal(track().readyState, 'ended', 'the late microphone is let go at once');
  await assert.rejects(audio.stop(), /E_NOT_RECORDING/);
});

test('a chunk that can\'t be saved costs only the recovery, never the take', async () => {
  const { audio, rec, takes } = setup();
  takes.failPuts = true;
  await audio.start('a-take0014', 'reviewkey001');
  await record(rec, 2);
  const done = await audio.stop();
  assert.equal(text(done.bytes), 'c0c1c2');
});

test('a page closed mid-take: the next page joins its chunks back into a take', async () => {
  const takes: MemoryTakes = memoryTakes();
  const first = setup({ takes });
  await first.audio.start('a-lost0001', 'reviewkey001');
  await record(first.rec, 3); // …and the page closes: no stop()

  const other = setup({ takes });
  await other.audio.start('a-other001', 'reviewkey002'); // another review's take, recording in another window
  await record(other.rec, 1);

  const next = setup({ takes });
  const found = await next.audio.leftovers('reviewkey001');
  assert.equal(found.length, 1);
  assert.equal(found[0]!.audioId, 'a-lost0001');
  assert.equal(found[0]!.ext, 'm4a');
  assert.equal(text(found[0]!.bytes), 'c0c1c2');
  assert.equal(found[0]!.recording.durationMs, 3000);
  assert.equal(found[0]!.recording.silent, false);
  await next.audio.clear('a-lost0001');
  assert.deepEqual(await next.audio.leftovers('reviewkey001'), []);
  assert.equal((await next.audio.leftovers('reviewkey002')).length, 1);
});

test('leftovers skip the take this page is recording, drop headless ones, and come oldest first', async () => {
  const takes = memoryTakes();
  const chunk = (startedAt: number, at: number, heard = true) =>
    ({ reviewKey: 'reviewkey001', mime: 'audio/webm;codecs=opus', blob: new Blob(['x']), startedAt, at, peakDbfs: heard ? -6 : -70, heard });
  await takes.put('a-newer001', 0, chunk(2000, 1000));
  await takes.put('a-older001', 1, chunk(1000, 2000, false));
  await takes.put('a-older001', 0, chunk(1000, 1000, false));
  await takes.put('a-nohead01', 1, chunk(500, 2000)); // its first chunk never got saved
  const found = await joinLeftovers(takes, 'reviewkey001', undefined, { now: 3000 });
  assert.deepEqual(found.map((t) => t.audioId), ['a-older001', 'a-newer001']);
  assert.equal(found[0]!.ext, 'webm');
  assert.equal(found[0]!.recording.silent, true, 'by the meter, when no judge is given');
  assert.equal(found[0]!.recording.durationMs, 2000);
  assert.ok(![...takes.rows.values()].some((r) => r.audioId === 'a-nohead01'), 'unplayable chunks are deleted');

  const { audio, rec } = setup({ takes });
  await audio.start('a-live0001', 'reviewkey001');
  await record(rec, 1);
  assert.ok(!(await audio.leftovers('reviewkey001')).some((t) => t.audioId === 'a-live0001'));
});

test('a recovered take the meter heard nothing in is judged on its audio too', async () => {
  const takes = memoryTakes();
  await takes.put('a-hidden04', 0, { reviewKey: 'h-review01', mime: 'audio/mp4;codecs=mp4a.40.2', blob: new Blob(['x']),
    startedAt: wall, at: 2000, peakDbfs: -90, heard: false });
  const { audio } = setup({ takes, decode: decodesTo(0.3) });
  const [t] = await audio.leftovers('h-review01');
  assert.equal(t!.recording.silent, false);
});

test('chunks nobody recovered in 30 days are deleted, whatever their review; newer ones stay', async () => {
  const takes = memoryTakes();
  const chunk = (reviewKey: string, startedAt: number) =>
    ({ reviewKey, mime: 'audio/mp4;codecs=mp4a.40.2', blob: new Blob(['x']), startedAt, at: 1000, peakDbfs: -6, heard: true });
  await takes.put('a-stale001', 0, chunk('h-gone0001', wall - TAKE_EXPIRY_MS - 1));   // a review never opened again
  await takes.put('a-stale002', 0, chunk('h-review01', wall - TAKE_EXPIRY_MS - 1));
  await takes.put('a-fresh001', 0, chunk('h-other001', wall - TAKE_EXPIRY_MS + 60_000)); // another review's, still young
  const { audio } = setup({ takes });
  assert.deepEqual(await audio.leftovers('h-review01'), []);
  assert.deepEqual([...takes.rows.values()].map((r) => r.audioId), ['a-fresh001']);
  assert.equal((await audio.leftovers('h-other001')).length, 1);
});

test('upgradeAppDb makes all four stores with out-of-line keys, and keeps ones that exist', () => {
  const made: { name: string; options: unknown }[] = [];
  const names = new Set<string>(['meta']);
  const db = {
    objectStoreNames: { contains: (n: string) => names.has(n) } as unknown as DOMStringList,
    createObjectStore: ((name: string, options?: unknown) => { made.push({ name, options }); names.add(name); return {}; }) as unknown as IDBDatabase['createObjectStore'],
  };
  upgradeAppDb(db);
  assert.deepEqual(made, [
    { name: IDB_STORES.roots, options: undefined },
    { name: IDB_STORES.reviews, options: undefined },
    { name: IDB_STORES.takes, options: undefined },
  ]);
  assert.deepEqual([...names].sort(), ['meta', 'reviews', 'roots', 'takes']);
  upgradeAppDb(db);
  assert.equal(made.length, 3, 'running it again changes nothing');
});

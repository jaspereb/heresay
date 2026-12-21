// The browser's on-device Speech (web/src/host/browser/speech.ts), on a fake SpeechRecognition that records every
// start() breaking the two rules: a recogniser only starts with processLocally set, and only on a track.
import { after, afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createSpeech, listenOn, localRecognizer, type SpeechDeps } from '../../src/host/browser/speech.ts';
import type { SpeechStatus } from '../../src/host/host.ts';
import { repo } from '../lib/repo.ts';
import { FakeFileContext, FakeRecognizer, FakeTrack, asTrack, fakeSR, flush, violations, type FakeSR } from './node-fakes.ts';

let clock = 0;
async function advance(ms: number, step = 100): Promise<void> {
  for (let left = ms; left > 0; left -= step) {
    const d = Math.min(step, left);
    clock += d;
    mock.timers.tick(d);
    await flush(3);
  }
}

function setup(SR: FakeSR | null, over: Partial<SpeechDeps> = {}) {
  const speech = createSpeech({ recognizer: SR, languages: () => ['en-AU', 'en'], AudioContext: FakeFileContext, now: () => clock, ...over });
  const events: [SpeechStatus, string | undefined][] = [];
  speech.onStatus((s, r) => events.push([s, r]));
  return { speech, events };
}
const last = (SR: FakeSR): FakeRecognizer => SR.instances[SR.instances.length - 1]!;
/** The recogniser listening to a take: the newest one that started. */
const live = (SR: FakeSR): FakeRecognizer => [...SR.instances].reverse().find((r) => r.started.length > 0)!;

beforeEach(() => {
  clock = 0;
  FakeFileContext.reset();
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
});
afterEach(() => mock.timers.reset());
after(() => assert.deepEqual(violations, [], 'no recogniser ever started without processLocally or without a track'));

test('status: what available() says for the first of the user\'s languages the browser can do', async () => {
  const cases: [Record<string, string>, SpeechStatus][] = [
    [{ 'en-AU': 'available' }, 'ready'],
    [{ 'en-AU': 'downloadable' }, 'needs-download'],
    [{ 'en-AU': 'downloading' }, 'downloading'],
    [{ 'en-AU': 'unavailable', en: 'downloadable' }, 'needs-download'],
    [{ 'en-AU': 'unavailable', en: 'unavailable' }, 'unavailable'],
    [{}, 'unavailable'],
  ];
  for (const [answers, want] of cases) {
    const SR = fakeSR({ answers });
    assert.equal(await setup(SR).speech.status(), want, JSON.stringify(answers));
  }
  assert.equal(await setup(null).speech.status(), 'unavailable', 'no recogniser at all');
  assert.equal(await setup(fakeSR({ hasProcessLocally: false })).speech.status(), 'unavailable', 'a browser without on-device speech');
  assert.equal(await setup(fakeSR({ hasAvailable: false })).speech.status(), 'unavailable');
  assert.equal(await setup(fakeSR({ ignoresLocal: true })).speech.status(), 'unavailable', 'a recogniser that would use a server');
});

test('a recogniser that won\'t keep processLocally is never started, whatever the caller does', () => {
  const SR = fakeSR({ ignoresLocal: true });
  assert.throws(() => localRecognizer(SR, 'en-AU'), /E_UNSUPPORTED/);
  const r = new SR();
  assert.throws(() => listenOn(r, asTrack(new FakeTrack())), /E_UNSUPPORTED/);
  assert.equal((r as FakeRecognizer).started.length, 0);
});

test('a recogniser never starts without a live audio track', () => {
  const SR = fakeSR();
  const r = localRecognizer(SR, 'en-AU');
  for (const t of [null, undefined]) assert.throws(() => listenOn(r, t), /E_UNSUPPORTED/);
  const ended = new FakeTrack();
  ended.stop();
  assert.throws(() => listenOn(r, asTrack(ended)), /E_UNSUPPORTED/);
  assert.throws(() => listenOn(r, { kind: 'video', readyState: 'live' } as unknown as MediaStreamTrack), /E_UNSUPPORTED/);
  assert.equal((r as unknown as FakeRecognizer).started.length, 0);
});

test('listen(…, no track) starts nothing', async () => {
  const SR = fakeSR();
  const { speech } = setup(SR);
  await speech.status();
  speech.listen('a-take0001', undefined as unknown as MediaStreamTrack);
  speech.listen('a-take0002', null as unknown as MediaStreamTrack);
  assert.ok(SR.instances.every((r) => r.started.length === 0));
  const res = await speech.finish('a-take0001', true);
  assert.equal(res.text, null);
});

test('speech.ts starts a recogniser in one place only: listenOn()', () => {
  const src = readFileSync(repo('web/src/host/browser/speech.ts'), 'utf8');
  const starts = src.split('\n').filter((l) => /\.start\(/.test(l) && !l.trim().startsWith('//') && !l.trim().startsWith('*'));
  assert.deepEqual(starts.map((l) => l.trim()), ['r.start(track);', 'source.start(ac.currentTime + FILE_LEAD_S);'],
    'r.start(track) in listenOn, and the silent player of a saved recording');
  const fn = src.slice(src.indexOf('export function listenOn'), src.indexOf('r.start(track);'));
  assert.match(fn, /processLocally !== true/);
  assert.match(fn, /readyState !== 'live'/);
  assert.equal((src.match(/processLocally = true/g) ?? []).length, 1, 'one place sets it: localRecognizer()');
  assert.doesNotMatch(src, /processLocally\s*=\s*false/);
});

test('a take: the recogniser hears the recorder\'s own track, and finish() gives its words', async () => {
  const SR = fakeSR();
  const { speech } = setup(SR);
  assert.equal(await speech.status(), 'ready');
  const track = new FakeTrack();
  speech.listen('a-take0003', asTrack(track));
  const r = live(SR);
  assert.equal(r.started[0], asTrack(track));
  assert.equal(r.processLocally, true);
  assert.equal(r.continuous, true);
  assert.equal(r.lang, 'en-AU');
  r.say('Change the date', true);
  r.say('to the twelfth', false);
  const res = await speech.finish('a-take0003', true);
  assert.deepEqual(res, { text: 'Change the date to the twelfth', locale: 'en-AU' });
  assert.equal(r.stopped, 1);
});

test('after a long pause the recogniser restarts on the same track, until the take ends', async () => {
  const SR = fakeSR();
  const { speech } = setup(SR);
  await speech.status();
  const track = new FakeTrack();
  speech.listen('a-take0004', asTrack(track));
  live(SR).say('First part.');
  live(SR).onerror?.({ error: 'no-speech' });
  live(SR).end();
  await flush();
  const started = SR.instances.filter((r) => r.started.length > 0);
  assert.equal(started.length, 2, 'restarted');
  assert.equal(started[1]!.started[0], asTrack(track));
  live(SR).say('Second part.');
  track.stop(); // the recorder lets the mic go
  live(SR).end();
  await flush();
  assert.equal(SR.instances.filter((r) => r.started.length > 0).length, 2, 'no restart on an ended track');
  const res = await speech.finish('a-take0004', true);
  assert.equal(res.text, 'First part. Second part.');
});

test('finish() waits 5 s at most for the recogniser, then keeps what it heard', async () => {
  const SR = fakeSR({ endsOnStop: false });
  const { speech } = setup(SR);
  await speech.status();
  speech.listen('a-take0005', asTrack(new FakeTrack()));
  live(SR).say('Half a sent', false);
  let res: unknown = null;
  void speech.finish('a-take0005', true).then((r) => { res = r; });
  await advance(4900);
  assert.equal(res, null);
  await advance(200);
  assert.deepEqual(res, { text: 'Half a sent', locale: 'en-AU' });
  assert.equal(live(SR).aborted, 1);
});

test('when speech isn\'t ready, listen() makes no recogniser and finish() says why', async () => {
  for (const [answer, error] of [['downloadable', 'no-model'], ['downloading', 'no-model'], ['unavailable', 'unavailable']] as const) {
    const SR = fakeSR({ answers: { 'en-AU': answer } });
    const { speech } = setup(SR);
    await speech.status();
    const made = SR.instances.length;
    speech.listen('a-take0006', asTrack(new FakeTrack()));
    assert.equal(SR.instances.length, made);
    assert.deepEqual(await speech.finish('a-take0006', true), { text: null, locale: answer === 'unavailable' ? 'en-AU' : 'en-AU', error });
  }
});

test('network, service-not-allowed or language-not-supported: speech is off, and nothing retries', async () => {
  for (const err of ['network', 'service-not-allowed', 'language-not-supported']) {
    const SR = fakeSR();
    const { speech, events } = setup(SR);
    await speech.status();
    speech.listen('a-take0007', asTrack(new FakeTrack()));
    live(SR).fail(err);
    await flush();
    assert.equal(SR.instances.filter((r) => r.started.length > 0).length, 1, `${err}: no retry`);
    assert.deepEqual(events, [['unavailable', undefined]]);
    assert.deepEqual(await speech.finish('a-take0007', true), { text: null, locale: 'en-AU', error: 'unavailable' });
    assert.equal(await speech.status(), 'unavailable');
    speech.listen('a-take0008', asTrack(new FakeTrack()));
    assert.equal(SR.instances.filter((r) => r.started.length > 0).length, 1, `${err}: later takes don't start`);
  }
});

test('other errors fail only that take', async () => {
  const SR = fakeSR();
  const { speech, events } = setup(SR);
  await speech.status();
  speech.listen('a-take0009', asTrack(new FakeTrack()));
  live(SR).fail('audio-capture');
  assert.deepEqual(await speech.finish('a-take0009', false), { text: null, locale: 'en-AU', error: 'failed' });
  assert.deepEqual(events, []);
  assert.equal(await speech.status(), 'ready');
});

test('two takes in a row with sound and no words turn speech off until reload; silent takes don\'t count', async () => {
  const SR = fakeSR();
  const { speech, events } = setup(SR);
  await speech.status();
  const take = async (id: string, words: string | null, heard: boolean) => {
    speech.listen(id, asTrack(new FakeTrack()));
    if (words) live(SR).say(words);
    return speech.finish(id, heard);
  };
  assert.deepEqual(await take('a-take0010', null, true), { text: null, locale: 'en-AU' });
  await take('a-take0011', 'Words.', true); // resets
  await take('a-take0012', null, true);
  await take('a-take0013', null, false); // silent: neither counts nor resets
  assert.deepEqual(events, []);
  await take('a-take0014', null, true);
  assert.deepEqual(events, [['unavailable', 'no-words']]);
  assert.equal(await speech.status(), 'unavailable');
  const before = SR.instances.length;
  speech.listen('a-take0015', asTrack(new FakeTrack()));
  assert.equal(SR.instances.length, before);
});

test('install: asks for this language on this computer at once, then downloading, then ready', async () => {
  const SR = fakeSR({ answers: { 'en-AU': 'downloadable' }, installResult: null });
  const { speech, events } = setup(SR);
  assert.equal(await speech.status(), 'needs-download');
  const p = speech.install();
  assert.deepEqual(SR.installs, [{ langs: ['en-AU'], processLocally: true }], 'install() is called before anything waits');
  await p;
  assert.deepEqual(events, [['downloading', undefined]]);
  SR.config.answers['en-AU'] = 'downloading';
  await advance(5000);
  assert.equal(await speech.status(), 'downloading');
  SR.config.answers['en-AU'] = 'available';
  await advance(5000);
  assert.deepEqual(events, [['downloading', undefined], ['ready', undefined]]);
  assert.equal(await speech.status(), 'ready');
  SR.resolveInstall(true);
  await flush();
  assert.equal(events.length, 2);
});

test('install: a refused or failed download goes back to needs-download', async () => {
  const SR = fakeSR({ answers: { 'en-AU': 'downloadable' }, installResult: false });
  const { speech, events } = setup(SR);
  await speech.status();
  await speech.install();
  await flush();
  assert.deepEqual(events, [['downloading', undefined], ['needs-download', undefined]]);
  await advance(10_000);
  assert.equal(events.length, 2, 'stops watching');
});

test('install: gives up watching after 30 minutes', async () => {
  const SR = fakeSR({ answers: { 'en-AU': 'downloading' }, installResult: null });
  const { speech, events } = setup(SR);
  assert.equal(await speech.status(), 'downloading', 'a download another window started');
  await advance(30 * 60_000, 5000);
  assert.deepEqual(events, [['needs-download', undefined]]);
});

test('transcribeFile plays the recording into a track, never the speakers, and listens to it', async () => {
  const SR = fakeSR();
  const { speech } = setup(SR);
  await speech.status();
  const p = speech.transcribeFile(new Uint8Array([1, 2, 3]), 'm4a');
  await flush();
  const ctx = FakeFileContext.instances[0]!;
  const r = live(SR);
  assert.equal(r.started[0], asTrack(ctx.tracks[0]!), 'the player\'s own track');
  assert.deepEqual(ctx.connections, [ctx.dest], 'connected to the track only');
  r.say('Spoken earlier.');
  await advance(4000);
  assert.deepEqual(await p, { text: 'Spoken earlier.', locale: 'en-AU' });
  assert.equal(ctx.closed, true);
  assert.equal(ctx.tracks[0]!.readyState, 'ended');
});

test('transcribeFile: one at a time', async () => {
  const SR = fakeSR();
  const { speech } = setup(SR);
  await speech.status();
  const a = speech.transcribeFile(new Uint8Array([1]), 'm4a');
  const b = speech.transcribeFile(new Uint8Array([2]), 'webm');
  await flush();
  assert.equal(FakeFileContext.instances.length, 1);
  live(SR).say('One.');
  await advance(4000);
  assert.equal((await a).text, 'One.');
  await flush();
  assert.equal(FakeFileContext.instances.length, 2);
  live(SR).say('Two.');
  await advance(4000);
  assert.equal((await b).text, 'Two.');
});

test('transcribeFile without the speech pack, or with a file that won\'t decode', async () => {
  const SR = fakeSR({ answers: { 'en-AU': 'downloadable' } });
  assert.deepEqual(await setup(SR).speech.transcribeFile(new Uint8Array([1]), 'm4a'), { text: null, locale: 'en-AU', error: 'no-model' });
  assert.equal(FakeFileContext.instances.length, 0);
  FakeFileContext.failDecode = true;
  assert.deepEqual(await setup(fakeSR()).speech.transcribeFile(new Uint8Array([1]), 'm4a'), { text: null, locale: 'en-AU', error: 'failed' });
  assert.equal(await setup(null).speech.transcribeFile(new Uint8Array([1]), 'm4a').then((r) => r.error), 'unavailable');
});

test('cancel stops listening and keeps no words', async () => {
  const SR = fakeSR();
  const { speech } = setup(SR);
  await speech.status();
  speech.listen('a-take0016', asTrack(new FakeTrack()));
  live(SR).say('Never mind.');
  speech.cancel('a-take0016');
  await flush();
  assert.equal(last(SR).aborted, 1);
  assert.equal((await speech.finish('a-take0016', true)).text, null);
});

// The browser-audio test page: the real AudioCapture and Speech on Chromium's fake microphone, driven from
// capture.spec.ts through window.harness. Counts every getUserMedia call, so a test can see that one take opens the
// microphone once and that speech never opens it.
import { createAudioCapture, type MeterContext, type RecorderClass } from '../../../src/host/browser/audio.ts';
import { idbHandleStore } from '../../../src/host/browser/handles.ts';
import { createSpeech, type RecognizerClass } from '../../../src/host/browser/speech.ts';
import { idbTakeStore, openAppDb } from '../../../src/host/browser/takes.ts';
import type { AudioCapture } from '../../../src/host/browser/contracts.ts';
import { fakeAudio } from '../fakes.ts';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let micOpened = 0;
const media = navigator.mediaDevices;
const realGum = media.getUserMedia.bind(media);
media.getUserMedia = (c?: MediaStreamConstraints) => { micOpened++; return realGum(c); };

/** A MediaRecorder that has no AAC encoder (Windows N editions, Linux Chromium). */
class NoAac extends MediaRecorder {
  static override isTypeSupported(t: string): boolean { return !t.startsWith('audio/mp4') && MediaRecorder.isTypeSupported(t); }
}

const chunksOf = async (audioId: string) => (await idbTakeStore().all()).filter((c) => c.audioId === audioId).length;

function signature(b: Uint8Array): 'ftyp' | 'ebml' | 'other' {
  if (b.length >= 8 && String.fromCharCode(...b.slice(4, 8)) === 'ftyp') return 'ftyp';
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'ebml';
  return 'other';
}

async function decodedMs(b: Uint8Array): Promise<number> {
  const buf = await new OfflineAudioContext(1, 1, 48_000).decodeAudioData(b.slice().buffer);
  return Math.round(buf.duration * 1000);
}

let n = 0;
const newId = () => `a-test${String(++n).padStart(4, '0')}`;
const kept: AudioCapture[] = []; // abandoned takes stay referenced until the page closes

/** A level meter that only ever reads silence: what a hidden window's slowed timer can see when every sample it
 *  takes falls in a pause (BUGS-2 finding 9). */
class DeafMeter implements MeterContext {
  readonly state = 'running';
  async resume(): Promise<void> {}
  async close(): Promise<void> {}
  createMediaStreamSource() { return { connect: () => undefined, disconnect: () => {} }; }
  createAnalyser() { return { fftSize: 2048, getFloatTimeDomainData: (a: Float32Array<ArrayBuffer>) => { a.fill(0); } }; }
}

interface TakeOptions { ms: number; capMs?: number; webm?: boolean; unplugAfter?: number; fake?: boolean; deafMeter?: boolean }

async function take(o: TakeOptions) {
  const audio = o.fake ? fakeAudio({ capMs: o.capMs })
    : createAudioCapture({ capMs: o.capMs, Recorder: o.webm ? (NoAac as unknown as RecorderClass) : undefined,
      AudioContext: o.deafMeter ? DeafMeter : undefined });
  const levels: { dbfs: number; device?: string }[] = [];
  const ended: string[] = [];
  audio.onLevel((dbfs, device) => levels.push({ dbfs, device }));
  audio.onEnded((r) => ended.push(r));
  const id = newId();
  const opened = micOpened;
  const track = await audio.start(id, 'reviewkey001');
  const t0 = performance.now();
  if (o.unplugAfter !== undefined) {
    await sleep(o.unplugAfter);
    track.dispatchEvent(new Event('ended')); // what the browser sends when the microphone is unplugged
  }
  await sleep(o.ms - (o.unplugAfter ?? 0));
  const levelSeconds = (Math.min(performance.now(), t0 + (o.capMs ?? Infinity), t0 + (o.unplugAfter ?? Infinity)) - t0) / 1000;
  const whileRecording = await chunksOf(id);
  const done = await audio.stop();
  await sleep(100);
  const trackState = track.readyState;
  await audio.clear(id);
  return {
    ext: done.ext, bytes: done.bytes.length, signature: signature(done.bytes), durationMs: done.recording.durationMs,
    decodedMs: await decodedMs(done.bytes), silent: done.recording.silent, peakDbfs: done.recording.peakDbfs,
    levels: levels.length, levelHz: levels.length / levelSeconds, device: levels.find((l) => l.device)?.device ?? null,
    loudLevels: levels.filter((l) => l.dbfs > -45).length, whileRecording, afterClear: await chunksOf(id),
    ended, trackState, trackLabel: track.label, micOpened: micOpened - opened,
  };
}

/** Starts a take and leaves it recording; the test then closes the page. */
async function abandon(reviewKey: string, ms: number) {
  const audio = createAudioCapture();
  kept.push(audio);
  const id = newId();
  await audio.start(id, reviewKey);
  await sleep(ms);
  return { audioId: id, chunks: await chunksOf(id) };
}

async function recover(reviewKey: string) {
  const audio = createAudioCapture();
  const found = await audio.leftovers(reviewKey);
  const takes = [];
  for (const t of found) {
    takes.push({ audioId: t.audioId, ext: t.ext, signature: signature(t.bytes), durationMs: t.recording.durationMs,
      decodedMs: await decodedMs(t.bytes), silent: t.recording.silent });
    await audio.clear(t.audioId);
  }
  return { takes, again: (await audio.leftovers(reviewKey)).length };
}

async function dbShape() {
  const db = await openAppDb();
  const names = [...db.objectStoreNames];
  const tx = db.transaction(names, 'readonly');
  const shape = names.map((name) => {
    const s = tx.objectStore(name);
    return { name, keyPath: s.keyPath, autoIncrement: s.autoIncrement, indexes: s.indexNames.length };
  });
  db.close();
  return shape;
}

/** What the real recogniser did: each start() with what it was given, and each event. */
const heard: string[] = [];

/** Another window deletes the app's database (the site's data cleared) while this one holds connections to it:
 *  both stores let go, the delete goes through, and both work again on their next use (BUGS-2 finding 11). */
async function dbDeletedElsewhere() {
  const takes = idbTakeStore();
  const handles = idbHandleStore();
  const chunk = (n: number) => ({ reviewKey: 'h-review09', mime: 'audio/mp4;codecs=mp4a.40.2', blob: new Blob([`c${n}`]),
    startedAt: Date.now(), at: 1000, peakDbfs: -6, heard: true });
  await takes.put('a-dbtest01', 0, chunk(0));
  await handles.setMeta('dbtest', 1);
  const deleted = await new Promise<string>((resolve) => {
    const req = indexedDB.deleteDatabase('heresay-app');
    req.onsuccess = () => resolve('deleted');
    req.onerror = () => resolve(`error ${req.error?.name}`);
    req.onblocked = () => resolve('blocked'); // a connection that didn't let go
  });
  const after: string[] = [];
  try { await takes.put('a-dbtest01', 1, chunk(1)); after.push('put ok'); } catch (e) { after.push(`put ${String(e)}`); }
  try { after.push(`meta ${String(await handles.meta('dbtest'))}`); } catch (e) { after.push(`meta ${String(e)}`); }
  const left = (await takes.all()).map((c) => `${c.audioId}#${c.seq}`);
  return { deleted, after, left };
}

/** The browser's recogniser, or one that claims its speech pack is installed, so the real start(track) runs. */
function recognizer(forceReady: boolean): RecognizerClass | undefined {
  if (!forceReady) return undefined;
  const g = globalThis as unknown as Record<string, unknown>;
  const Base = (g['SpeechRecognition'] ?? g['webkitSpeechRecognition']) as new () => EventTarget & {
    processLocally: boolean; start(t: MediaStreamTrack): void };
  class Forced extends Base {
    static available(): Promise<string> { return Promise.resolve('available'); }
    constructor() {
      super();
      for (const e of ['start', 'audiostart', 'end']) this.addEventListener(e, () => heard.push(e));
      this.addEventListener('error', (e) => heard.push(`error:${(e as Event & { error: string }).error}`));
    }
    override start(track: MediaStreamTrack): void {
      heard.push(`start(${track instanceof MediaStreamTrack ? 'track' : 'nothing'}, processLocally ${this.processLocally})`);
      super.start(track);
    }
  }
  return Forced as unknown as RecognizerClass;
}

async function speechStatus() {
  return createSpeech().status();
}

async function speechOnTake(forceReady: boolean) {
  const speech = createSpeech({ recognizer: recognizer(forceReady) });
  const statuses: string[] = [];
  speech.onStatus((s, r) => statuses.push(r ? `${s}:${r}` : s));
  const before = await speech.status();
  const audio = createAudioCapture();
  const opened = micOpened;
  const id = newId();
  const track = await audio.start(id, 'reviewkey002');
  speech.listen(id, track);
  await sleep(2000);
  const done = await audio.stop();
  const t = performance.now();
  const result = await speech.finish(id, !done.recording.silent);
  const finishMs = Math.round(performance.now() - t);
  await audio.clear(id);
  return { before, after: await speech.status(), statuses, result, finishMs, micOpened: micOpened - opened, heard: heard.splice(0) };
}

async function speechOnFile(forceReady: boolean) {
  const audio = createAudioCapture();
  const id = newId();
  await audio.start(id, 'reviewkey003');
  await sleep(2000);
  const done = await audio.stop();
  await audio.clear(id);
  const speech = createSpeech({ recognizer: recognizer(forceReady) });
  const statuses: string[] = [];
  speech.onStatus((s, r) => statuses.push(r ? `${s}:${r}` : s));
  const opened = micOpened;
  const t = performance.now();
  const result = await speech.transcribeFile(done.bytes, done.ext);
  return { result, ms: Math.round(performance.now() - t), statuses, micOpened: micOpened - opened, heard: heard.splice(0) };
}

/** fakeAudio({denied}) refuses like a blocked microphone. */
async function fakeDenied(): Promise<string> {
  try { await fakeAudio({ denied: true }).start(newId(), 'reviewkey004'); return 'started'; } catch (e) { return String(e instanceof Error ? e.message : e); }
}

const harness = { take, abandon, recover, dbShape, dbDeletedElsewhere, speechStatus, speechOnTake, speechOnFile, fakeDenied,
  canAac: () => MediaRecorder.isTypeSupported('audio/mp4;codecs=mp4a.40.2') };
declare global { interface Window { harness: typeof harness; activated: boolean } }
window.harness = harness;
document.getElementById('activate')!.addEventListener('click', () => { window.activated = true; });

// ---- The hand check, for a person in a real window (never run by the tests) ----
const out = document.getElementById('out')!;
const say = (line: string) => { out.textContent += `${line}\n`; };
const handSpeech = createSpeech();
handSpeech.onStatus((s, r) => say(`speech: ${s}${r ? ` (${r})` : ''}`));
void handSpeech.status().then((s) => say(`speech: ${s}`));
document.getElementById('download')!.addEventListener('click', () => { void handSpeech.install(); });
document.getElementById('record')!.addEventListener('click', async () => {
  const audio = createAudioCapture();
  const id = newId();
  try {
    const track = await audio.start(id, 'handcheck001');
    handSpeech.listen(id, track);
    say('recording 5 s: say a sentence');
    await sleep(5000);
    const done = await audio.stop();
    await audio.clear(id);
    const live = await handSpeech.finish(id, !done.recording.silent);
    say(`${done.ext}, ${done.recording.durationMs} ms, silent ${done.recording.silent}`);
    say(`while recording: ${JSON.stringify(live)}`);
    say(`from the saved file: ${JSON.stringify(await handSpeech.transcribeFile(done.bytes, done.ext))}`);
  } catch (e) {
    say(String(e instanceof Error ? e.message : e));
  }
});

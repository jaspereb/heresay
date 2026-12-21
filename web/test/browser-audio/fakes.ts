// Stand-ins for the browser app's recording and speech, for the test app only: web/src/entry-browser-test.ts passes
// them to BrowserHost (BrowserHostDeps.audio, .speech). Never built into the real app.
//
// - fakeAudio(): the real AudioCapture (MediaRecorder, the level meter, chunks in IndexedDB, recovery), fed by a
//   synthetic microphone: a tone made in an AudioContext. It never calls getUserMedia, so it needs no fake-device
//   flags and can never open a real microphone. Like the real UI, start a take from a click: an AudioContext made
//   before the page's first click stays suspended (or launch with --autoplay-policy=no-user-gesture-required).
// - fakeSpeech(): deterministic words and status changes; no recogniser at all.
import type { SpeechStatus } from '../../src/host/host.ts';
import type { AudioCapture, AudioExt, Speech, SpeechResult } from '../../src/host/browser/contracts.ts';
import { createAudioCapture } from '../../src/host/browser/audio.ts';

export interface FakeAudioOptions {
  /** getUserMedia says no: start() rejects "E_MIC_DENIED: …". */
  denied?: boolean;
  /** The synthetic microphone hears nothing, so the take is silent. */
  silent?: boolean;
  /** The take cap, in ms (default 5:00). */
  capMs?: number;
}

/** A synthetic microphone: a 220 Hz hum that swells and fades three times a second, from an AudioContext. Stopping
 *  its track also closes the context. */
async function syntheticMic(silent: boolean): Promise<MediaStream> {
  const ac = new AudioContext();
  await ac.resume().catch(() => {});
  const tone = ac.createOscillator();
  tone.frequency.value = 220;
  const level = ac.createGain();
  level.gain.value = silent ? 0 : 0.25;
  const wobble = ac.createOscillator();
  wobble.frequency.value = 3;
  const depth = ac.createGain();
  depth.gain.value = silent ? 0 : 0.2;
  wobble.connect(depth).connect(level.gain);
  const dest = ac.createMediaStreamDestination();
  tone.connect(level).connect(dest);
  tone.start();
  wobble.start();
  const track = dest.stream.getAudioTracks()[0]!;
  const stop = track.stop.bind(track);
  track.stop = () => { stop(); void ac.close().catch(() => {}); };
  return dest.stream;
}

export function fakeAudio(o: FakeAudioOptions = {}): AudioCapture {
  return createAudioCapture({
    getUserMedia: async () => {
      if (o.denied) throw new DOMException('The microphone is blocked (fake).', 'NotAllowedError');
      return syntheticMic(!!o.silent);
    },
    capMs: o.capMs,
  });
}

export interface FakeSpeechOptions {
  /** Where speech starts (default 'ready'). install() moves 'needs-download' → 'downloading' → 'ready'. */
  status?: SpeechStatus;
  /** The words every take with sound gives (default below). '' gives no words, so two takes with sound turn speech
   *  off with reason 'no-words', as the real one does. */
  transcript?: string;
  /** How long the fake download takes, in ms (default 300). */
  installMs?: number;
  locale?: string;
}
export interface FakeSpeech extends Speech {
  /** Moves the status by hand and tells the listeners, e.g. set('unavailable'). */
  set(s: SpeechStatus, reason?: 'no-words'): void;
}

export const FAKE_TRANSCRIPT = 'Please make this sentence shorter.';

export function fakeSpeech(o: FakeSpeechOptions = {}): FakeSpeech {
  let status: SpeechStatus = o.status ?? 'ready';
  const locale = o.locale ?? 'en-US';
  const words = o.transcript ?? FAKE_TRANSCRIPT;
  const listening = new Set<string>();
  const cbs = new Set<(s: SpeechStatus, reason?: 'no-words') => void>();
  let noWords = 0;
  const set = (s: SpeechStatus, reason?: 'no-words') => {
    status = s;
    for (const cb of cbs) cb(s, reason);
  };
  const missing = (): SpeechResult['error'] => (status === 'needs-download' || status === 'downloading' ? 'no-model' : 'unavailable');
  const result = (heard: boolean): SpeechResult => {
    if (!heard) return { text: null, locale };
    if (words !== '') { noWords = 0; return { text: words, locale }; }
    if (++noWords >= 2 && status === 'ready') set('unavailable', 'no-words');
    return { text: null, locale };
  };
  return {
    set,
    status: async () => status,
    install: async () => {
      if (status !== 'needs-download') return;
      set('downloading');
      setTimeout(() => { if (status === 'downloading') set('ready'); }, o.installMs ?? 300);
    },
    onStatus: (cb) => { cbs.add(cb); return () => { cbs.delete(cb); }; },
    listen: (audioId: string, _track: MediaStreamTrack) => { if (status === 'ready') listening.add(audioId); },
    finish: async (audioId: string, heardSound: boolean) => {
      if (!listening.delete(audioId)) return { text: null, locale, error: missing() };
      return result(heardSound);
    },
    cancel: (audioId: string) => { listening.delete(audioId); },
    transcribeFile: async (_bytes: Uint8Array, _ext: AudioExt) => (status === 'ready' ? result(true) : { text: null, locale, error: missing() }),
  };
}

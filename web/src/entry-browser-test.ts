// esbuild entry for the browser app's TEST build only (dist/test-app/app/, `build-web.mjs --test-app`; ARCH-2 §16.1).
// The real BrowserHost with OPFS pickers (W-A's testDeps) and W-C's fake microphone and speech, so Playwright can run
// every flow headless with no folder picker and no microphone. Never built into dist/site.
// window.__test: the test sets { audio, speech } options before the page loads (addInitScript); this adds the control
// that queues picker answers and reads and writes the private file system as the agent would.
import { bootBrowser } from './main.ts';
import { BrowserHost } from './host/browser/host.ts';
import { testControl, testDeps, type TestControl } from '../test/browser/test-deps.ts';
import { fakeAudio, fakeSpeech, type FakeAudioOptions, type FakeSpeech, type FakeSpeechOptions } from '../test/browser-audio/fakes.ts';

interface TestOptions { audio?: FakeAudioOptions; speech?: FakeSpeechOptions }
type TestWindow = Window & { __test?: TestOptions & Partial<TestControl> & { speechFake?: FakeSpeech } };

const w = window as TestWindow;
const opts: TestOptions = { audio: w.__test?.audio, speech: w.__test?.speech };
const speech = fakeSpeech(opts.speech);
w.__test = { ...testControl(), ...opts, speechFake: speech };

bootBrowser(() => new BrowserHost({ ...testDeps(), audio: fakeAudio(opts.audio), speech }));

// The page for the OPFS tests (web/test/browser/pw/*.spec.ts), bundled by setup.ts: the real BrowserHost with the
// test app's dependencies (testDeps(): pickers over the origin's private file system and the real IndexedDB handle
// store) and W-C's fake recorder and speech, everything else real: Web Locks, the poll worker, FileSystemObserver
// when there is one, backups in OPFS. It is what web/src/entry-browser-test.ts builds, without the UI.
import { BrowserHost } from '../../../src/host/browser/host.ts';
import { testControl, testDeps } from '../test-deps.ts';
import { fakeAudio, fakeSpeech } from '../../browser-audio/fakes.ts';
import type {} from './harness.ts';

const workers: string[] = [];
const RealWorker = window.Worker;
window.Worker = class extends RealWorker {
  constructor(url: string | URL, o?: WorkerOptions) {
    super(url, o);
    workers.push(String(url));
  }
} as typeof Worker;

const host = new BrowserHost({ ...testDeps(), audio: fakeAudio(), speech: fakeSpeech() });
const events: [string, unknown][] = [];
for (const e of ['agentChanged', 'pdfChanged', 'folderRestored', 'recordingStopped', 'transcript', 'speech', 'level'] as const) {
  if (e === 'level') continue;
  host.on(e, (d: unknown) => events.push([e, d]));
}
const control = testControl();

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const sha256 = async (data: string | Uint8Array) =>
  hex(await crypto.subtle.digest('SHA-256', (typeof data === 'string' ? new TextEncoder().encode(data) : data) as Uint8Array<ArrayBuffer>));

window.opfs = {
  host, control, events, workers, sha256,
  fetchBytes: async (path) => new Uint8Array(await (await fetch(path)).arrayBuffer()),
  async timeUntilCheck(path, sha, limitMs) {
    const t0 = performance.now();
    while (performance.now() - t0 < limitMs) {
      const text = await control.read(path);
      if (text) {
        try { if (JSON.parse(text).agentSha256 === sha) return Math.round(performance.now() - t0); } catch { /* half written */ }
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    return -1;
  },
};
window.opfsReady = true;

// poll-worker.js (ARCH-2 §9): runs PollCore every second off the page, where timers aren't slowed when the window is
// hidden or covered. The page posts the PDF's folder handle (real handles can be posted to a worker) and gets back
// what each poll found. Only BrowserHost starts it, and only with real browser handles.
import { PollCore, type FromWorker, type ToWorker } from './poll.ts';

interface WorkerScope {
  onmessage: ((e: MessageEvent<ToWorker>) => void) | null;
  postMessage(m: FromWorker): void;
  close(): void;
}
const scope = self as unknown as WorkerScope;

let core: PollCore | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let paused = false;
let busy = false;
let again = false;

async function poll(): Promise<void> {
  if (!core || paused) return;
  if (busy) { again = true; return; }
  busy = true;
  try {
    do {
      again = false;
      const events = await core.poll();
      if (events.length && !paused) scope.postMessage({ type: 'events', events });
    } while (again && !paused);
  } catch (e) {
    scope.postMessage({ type: 'error', message: e instanceof Error ? e.message : String(e) });
  } finally {
    busy = false;
  }
}

scope.onmessage = (e) => {
  const m = e.data;
  switch (m.type) {
    case 'start':
      core = new PollCore({ pdfDir: m.pdfDir, pdfName: m.pdfName, folderName: m.folderName });
      void core.resync().then(() => { timer = setInterval(() => void poll(), m.interval); });
      break;
    case 'poll': void poll(); break;
    case 'resync': void core?.resync(); break;
    case 'pause': paused = true; break;
    case 'resume': paused = false; break;
    case 'stop':
      if (timer) clearInterval(timer);
      core = null;
      scope.close();
      break;
  }
};

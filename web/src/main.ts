// The web UI's entry point, shared by the Mac app, the demo and the browser app: startApp(host) shows the start screen
// when the window has no document, else the review. The browser app's start screen and opening steps are in
// ui/browser-start.ts.
import type { Hello, Host } from './host/host.ts';
import { PdfError } from './pdf/viewer.ts';
import { h } from './ui/dom.ts';
import { COPY } from './ui/copy.ts';
import { mountAnnouncer, prefs } from './ui/feedback.ts';
import { startScreen } from './ui/start.ts';
import { ReviewApp } from './ui/app.ts';
import { useKeys } from './ui/keys.ts';
import { framedScreen, startBrowserApp } from './ui/browser-start.ts';

export async function startApp(host: Host): Promise<void> {
  const root = document.getElementById('app') ?? document.body;
  const live = h('div');
  document.body.append(live);
  mountAnnouncer(live);
  document.documentElement.classList.add(`host-${host.kind}`);
  // Ctrl keys (Windows, Linux) are wider than ⌘: app.css lays the big buttons out for them.
  if (!useKeys(host.kind).mac) document.documentElement.classList.add('keys-pc');
  root.replaceChildren(h('div.loading', { role: 'status' }, 'Opening…'));

  let hello: Hello;
  try {
    hello = await host.hello();
  } catch {
    hello = { version: __HERESAY_VERSION__, macOS: null, locale: navigator.language, speech: 'unavailable', firstRun: false, claudeDesktopInstalled: false };
  }
  prefs.init(host, hello.prefs);
  if (host.kind === 'browser' && host.browser) { await startBrowserApp(host, host.browser, hello, root); return; }

  let app: ReviewApp | null = null;
  const showStart = async (error?: { text: string; retry: boolean }) => {
    let notInApps = false;
    if (host.kind === 'mac') {
      try { notInApps = !(await host.connectInfo()).canConnect; } catch { notInApps = false; }
    }
    root.replaceChildren(startScreen(host, { version: hello.version, notInApps, error, afterOpen: () => void open() }));
    document.documentElement.dataset.state = 'ready';
  };

  const open = async (): Promise<void> => {
    const session = await host.session().catch(() => null);
    if (!session) { await showStart(); return; }
    try {
      app?.destroy();
      app = await ReviewApp.open(host, hello, session, root);
    } catch (e) {
      const name = session.pdfName;
      if (e instanceof PdfError) {
        await showStart(e.code === 'too-large' ? { text: COPY.tooLarge, retry: true } : { text: COPY.cantOpen(name), retry: true });
      } else {
        await showStart({ text: COPY.cantOpen(name), retry: true });
      }
      document.documentElement.dataset.state = 'error';
    }
  };

  // The Mac app may load a document into this window after Open… or Open the sample.
  host.on('menu', ({ command }) => { if (command === 'reload' || (command === 'opened' && !app)) void open(); });
  await open();
}

/** The browser app's start (entry-browser.ts and its test entry). Inside another site's frame it refuses to run before
 *  the host exists, so nothing touches IndexedDB or a folder handle (ARCH-2 §13.1). The host is made synchronously,
 *  before any await: its pickers take launchQueue's files (File Explorer's Open with) at once. */
export function bootBrowser(createHost: () => Host): void {
  let framed: boolean;
  try { framed = window.self !== window.top; } catch { framed = true; }
  if (framed) {
    const root = document.getElementById('app') ?? document.body;
    document.documentElement.classList.add('host-browser');
    root.replaceChildren(framedScreen());
    document.documentElement.dataset.state = 'ready';
    return;
  }
  void startApp(createHost());
}

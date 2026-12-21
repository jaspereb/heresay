// esbuild entry for the browser app (dist/site/app/app.js, ARCH-2 §15). Inside another site's frame it shows only
// "Open Heresay in its own tab." and touches nothing; otherwise it makes the BrowserHost at once, before any await, so
// the host's pickers take launchQueue's files (File Explorer's Open with), and then starts the UI.
import { bootBrowser } from './main.ts';
import { BrowserHost } from './host/browser/host.ts';

bootBrowser(() => new BrowserHost());

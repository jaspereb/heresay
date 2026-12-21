// The UI tests' page: the browser app's own start (bootBrowser: frame check, then the host, then the UI) on the stub
// host. The test sets window.stubConfig before the page's scripts run.
import { bootBrowser } from '../../src/main.ts';
import { createStubBrowserHost } from './stub-host.ts';

bootBrowser(() => createStubBrowserHost(window.stubConfig ?? {}));

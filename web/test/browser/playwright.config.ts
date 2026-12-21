// BrowserHost in real headless Chromium on the origin's private file system (W-A): the IndexedDB handle store, Web
// Locks, the poll worker, backups, a round start stopped by closing the page. A fresh temporary profile per test, no
// network beyond the local test server.
//
//   node_modules/.bin/playwright test -c web/test/browser
//
// PORT (default 5121) is the test page's port. PW_CHANNELS: the installed browsers to run in, one project each, as in
// the root playwright.config.ts (e.g. "chrome,msedge" on Windows CI). Unset or empty: Playwright's own Chromium
// ('chromium', full Chromium in new headless): npx playwright install chromium.
import { defineConfig, devices } from '@playwright/test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const port = Number(process.env['PORT'] ?? 5121);
const env = process.env;
const listed = (env['PW_CHANNELS'] ?? '').split(',').map((c) => c.trim()).filter(Boolean);
const channels = listed.length > 0 ? listed : ['chromium'];
const args = ['--autoplay-policy=no-user-gesture-required', '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1'];

export default defineConfig({
  testDir: 'pw',
  testMatch: '*.spec.ts',
  globalSetup: './pw/setup.ts',
  timeout: 60_000,
  workers: 1, // one server, one origin: tests share its storage, so they run one at a time
  forbidOnly: !!env['CI'],
  reporter: env['CI'] ? 'github' : 'list',
  outputDir: join(env['HERESAY_TEST_TMP'] ?? tmpdir(), 'heresay-browser-opfs', 'results'),
  use: { baseURL: `http://127.0.0.1:${port}`, headless: true },
  projects: channels.map((channel) => ({
    name: channel,
    use: { ...devices['Desktop Chrome'], channel, headless: true, launchOptions: { args } },
  })),
});

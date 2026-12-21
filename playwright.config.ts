// End-to-end tests. Build first: node scripts/build-web.mjs --site --test-app. Browsers: npx playwright install chromium webkit.
//  - chromium, webkit: the real web UI on the built demo (dist/site/demo/), web/e2e/*.spec.ts.
//  - app-chromium, app-<channel>: the browser app (2.0) on the REAL BrowserHost, from the test build (dist/test-app,
//    entry-browser-test.ts: OPFS pickers, fake microphone and speech), web/e2e/app/*.spec.ts.
//  - ui-chromium: the browser app's UI on a stub host for what the test build can't reach (install prompt, update,
//    clipboard refused, lost access…), web/e2e/browser/*.spec.ts. web/e2e/browser/build.mjs builds it into STUB_APP_OUT
//    (default dist/stub-app) from dist/site/demo.
// Ports: PORT (default 4173) the demo, APP_PORT (default 5122) the test app, STUB_PORT (default 5124) the stub app.
// PW_CHANNELS: the installed browsers to run app-<channel> in, e.g. "chrome,msedge" (Windows CI); "" for none. Unset:
// each of Google Chrome and Microsoft Edge that's installed. PW_CHROME_CHANNEL=chrome runs the demo projects in Chrome.
import { existsSync } from 'node:fs';
import { defineConfig, devices } from '@playwright/test';

const port = Number(process.env.PORT ?? 4173);
const appPort = Number(process.env.APP_PORT ?? 5122);
const stubPort = Number(process.env.STUB_PORT ?? 5124);
const stubOut = process.env.STUB_APP_OUT ?? 'dist/stub-app';

const INSTALLED: Record<string, string[]> = {
  chrome: ['/Applications/Google Chrome.app', '/opt/google/chrome/chrome', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'],
  msedge: ['/Applications/Microsoft Edge.app', '/opt/microsoft/msedge/msedge', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'],
};
const channels = process.env.PW_CHANNELS !== undefined
  ? process.env.PW_CHANNELS.split(',').map((c) => c.trim()).filter(Boolean)
  : Object.keys(INSTALLED).filter((c) => INSTALLED[c]!.some((p) => existsSync(p)));
const extra = channels.filter((c) => c !== 'chromium');

// The app tests never use a real microphone: the test build's fake microphone never calls getUserMedia, and Chromium's
// fake device and fake permission prompt stand behind it. Full Chromium ('chromium' channel), not the headless shell:
// the shell's page crashes when asked about on-device speech. Autoplay without a click, for the fake microphone.
const args = ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'];
const chrome = { ...devices['Desktop Chrome'], launchOptions: { args } };
const app = (channel: string) => ({
  name: `app-${channel}`, testDir: 'web/e2e/app',
  use: { ...chrome, channel, baseURL: `http://127.0.0.1:${appPort}` },
});

export default defineConfig({
  testDir: 'web/e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: 'retain-on-failure',
  },
  projects: [
    // PW_CHROME_CHANNEL=chrome uses an installed Google Chrome instead of Playwright's download (local runs only).
    { name: 'chromium', testIgnore: ['browser/**', 'app/**'], use: { ...devices['Desktop Chrome'], channel: process.env.PW_CHROME_CHANNEL } },
    { name: 'webkit', testIgnore: ['browser/**', 'app/**'], use: { ...devices['Desktop Safari'] } },
    app('chromium'),
    ...extra.map(app),
    { name: 'ui-chromium', testDir: 'web/e2e/browser', use: { ...chrome, channel: 'chromium', baseURL: `http://127.0.0.1:${stubPort}` } },
  ],
  webServer: [
    {
      command: 'node scripts/serve.mjs',
      env: { PORT: String(port) },
      url: `http://127.0.0.1:${port}/demo/`,
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
    {
      command: 'node scripts/serve.mjs --test-app',
      env: { PORT: String(appPort) },
      url: `http://127.0.0.1:${appPort}/app/`,
      reuseExistingServer: !process.env.CI,
      timeout: 30_000,
    },
    {
      command: 'node web/e2e/browser/build.mjs && node scripts/serve.mjs',
      env: { PORT: String(stubPort), SERVE_DIR: stubOut, STUB_APP_OUT: stubOut },
      url: `http://127.0.0.1:${stubPort}/app/`,
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
  ],
});

// The demo's and the site's end-to-end tests (W3), on the built site (dist/site), in Chromium and WebKit.
//   make site && node_modules/.bin/playwright test -c web/test/demo
// PORT (default 5103) and SERVE_DIR (default dist/site) choose the server; PW_CHROME_CHANNEL=chrome uses Google Chrome;
// SITE_SHOTS=<folder> saves a screenshot of every site page in light and dark.
import { defineConfig, devices } from '@playwright/test';

const port = Number(process.env.PORT ?? 5103);

export default defineConfig({
  testDir: 'e2e',
  testMatch: '*.spec.ts',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'github' : 'list',
  outputDir: process.env.PW_OUTPUT ?? '../../../test-results/demo',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], channel: process.env.PW_CHROME_CHANNEL } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
  webServer: {
    command: 'node scripts/serve.mjs',
    cwd: '../../..',
    env: { PORT: String(port), SERVE_DIR: process.env.SERVE_DIR ?? 'dist/site' },
    url: `http://127.0.0.1:${port}/demo/`,
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
});

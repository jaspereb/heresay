// Recording and speech in real Chromium browsers (W-C), headless, each with a fresh temporary profile, and a fake
// microphone that plays a synthetic WAV (scripts/make-test-audio.mjs). Never a real microphone or voice.
//
//   node_modules/.bin/playwright test -c web/test/browser-audio
//
// PORT (default 5125) is the test page's port. Projects: Playwright's Chromium (npx playwright install chromium)
// always; Google Chrome and Microsoft Edge when installed (PW_CHANNELS=chromium,chrome,msedge picks them by hand). The external network is blocked.
import { defineConfig, devices, type PlaywrightTestProject } from '@playwright/test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { WAV, WORK } from './paths.ts';

const port = Number(process.env.PORT ?? 5125);

const env = process.env;
const INSTALLED: Record<string, string[]> = {
  chrome: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/opt/google/chrome/chrome',
    ...[env['PROGRAMFILES'], env['PROGRAMFILES(X86)'], env['LOCALAPPDATA']].filter(Boolean).map((d) => join(d!, 'Google', 'Chrome', 'Application', 'chrome.exe')),
  ],
  msedge: [
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/opt/microsoft/msedge/msedge',
    ...[env['PROGRAMFILES(X86)'], env['PROGRAMFILES']].filter(Boolean).map((d) => join(d!, 'Microsoft', 'Edge', 'Application', 'msedge.exe')),
  ],
};
const channels = env['PW_CHANNELS']?.split(',').map((c) => c.trim()).filter(Boolean)
  ?? ['chromium', ...Object.keys(INSTALLED).filter((c) => INSTALLED[c]!.some((p) => existsSync(p)))];

const args = [
  '--use-fake-device-for-media-stream',
  '--use-fake-ui-for-media-stream',
  `--use-file-for-fake-audio-capture=${WAV}`,
  // nothing leaves the computer: no speech pack download, no other request
  '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
];

// 'chromium' is Playwright's full Chromium in new headless mode, not its headless shell: the shell has no speech
// service and its page crashes when asked about speech (spike, 2026-12-21).
const projects: PlaywrightTestProject[] = channels.map((c) => ({
  name: c,
  use: { ...devices['Desktop Chrome'], channel: c, headless: true, launchOptions: { args } },
}));

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  globalSetup: './setup.ts',
  timeout: 60_000,
  workers: 2,
  forbidOnly: !!env['CI'],
  reporter: env['CI'] ? 'github' : 'list',
  outputDir: join(WORK, 'results'),
  use: { baseURL: `http://127.0.0.1:${port}`, headless: true },
  projects,
});

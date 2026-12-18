#!/usr/bin/env node
// Takes the landing page's screenshots (site/assets/hero-light.jpg and hero-dark.jpg) from the built demo:
// the sample after the demo agent replied, with the first change selected. Run after `make site`:
//   node web/test/demo/capture.mjs        (PORT, default 5103; PW_CHROME_CHANNEL=chrome to use Google Chrome)
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const port = Number(process.env.PORT ?? 5103);
const server = spawn(process.execPath, [join(root, 'scripts', 'serve.mjs')], { env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((ok) => server.stdout.once('data', ok));

const browser = await chromium.launch({ channel: process.env.PW_CHROME_CHANNEL || undefined });
try {
  for (const scheme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: scheme, reducedMotion: 'reduce' });
    await page.goto(`http://127.0.0.1:${port}/demo/`);
    await page.getByTestId('send').waitFor();
    // Only the app: no demo strip, no toasts, no hint.
    await page.addStyleTag({ content: '.demo-strip, .toast, .toasts, [data-testid="hint"], .float-bottom { display: none !important; }' });
    await page.getByTestId('send').click();
    await page.getByText('Demo agent (a script, not AI) replied', { exact: false }).first().waitFor();
    await page.keyboard.press('j');
    await page.waitForTimeout(600);
    await page.mouse.move(0, 0);
    await page.screenshot({ path: join(root, 'site', 'assets', `hero-${scheme}.jpg`), type: 'jpeg', quality: 82 });
    await page.close();
    console.log(`capture: site/assets/hero-${scheme}.jpg`);
  }
} finally {
  await browser.close();
  server.kill();
}

// Opens the web UI on the pretend Mac host (web/test/ui/harness.ts), served beside the demo so it can use the demo's
// sample files and PDF.js. Bundled once per test worker.
import { expect, type Page } from '@playwright/test';
import * as esbuild from 'esbuild';
import { fileURLToPath } from 'node:url';

let bundle: Promise<string> | null = null;
function harnessJs(): Promise<string> {
  bundle ??= esbuild.build({
    entryPoints: [fileURLToPath(new URL('../test/ui/harness.ts', import.meta.url))],
    bundle: true, format: 'esm', platform: 'browser', target: 'safari18', write: false,
    define: { __HERESAY_VERSION__: '"0.1.0"' },
    plugins: [{ name: 'pdfjs', setup(b) { b.onResolve({ filter: /^pdfjs-dist(\/.*)?$/ }, () => ({ path: './pdfjs/pdf.min.mjs', external: true })); } }],
  }).then((out) => out.outputFiles[0]!.text);
  return bundle;
}

const HTML = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Heresay</title><link rel="stylesheet" href="app.css">' +
  '<script type="module" src="harness.js"></script></head><body><div id="app"></div></body></html>';

/** Opens the pretend Mac app (query: see harness.ts) and waits until it is ready. Returns the page errors seen. */
export async function openMac(page: Page, query = ''): Promise<string[]> {
  const js = await harnessJs();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/demo/harness.html*', (r) => r.fulfill({ contentType: 'text/html', body: HTML }));
  await page.route('**/demo/harness.js', (r) => r.fulfill({ contentType: 'text/javascript', body: js }));
  await page.goto(`/demo/harness.html${query}`);
  await expect(page.locator('html')).toHaveAttribute('data-state', 'ready');
  return errors;
}

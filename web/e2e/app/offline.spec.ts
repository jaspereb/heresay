// SPEC-2 §4.20 and ARCH-2 §12 on the real BrowserHost: the host registers sw.js, which caches every file app-files.json
// names; with no network, the start screen and a review (the PDF from disk, pdf.js from the cache) still open.
import { test, expect } from '@playwright/test';
import { openReview, waitForReview } from './helpers.ts';

test('the app installs its files, then opens a review with no network', async ({ page, context }) => {
  const w = await openReview(page);
  const url = page.url();
  await expect.poll(() => page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration())?.active), { timeout: 15_000 }).toBe(true);
  // No clients.claim(): this page isn't controlled until it loads again.
  await page.goto('/app/');
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  const names = await page.evaluate(() => caches.keys());
  expect(names).toEqual([expect.stringMatching(/^heresay-\d+\.\d+\.\d+.*-[0-9a-f]{8}$/)]);
  const listed = await page.evaluate(async () => Object.keys(((await (await fetch('app-files.json')).json()) as { files: Record<string, string> }).files));
  const cached = await page.evaluate(async (n) => (await (await caches.open(n)).keys()).map((r) => new URL(r.url).pathname), names[0]!);
  for (const f of listed) expect(cached).toContain(`/app/${f}`);
  expect(listed).toEqual(expect.arrayContaining(['index.html', 'app.js', 'app.css', 'poll-worker.js', 'manifest.webmanifest', 'sample/riverbend.pdf']));

  await context.setOffline(true);
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Heresay' })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Recent' }).getByRole('listitem')).toHaveCount(1);
  await page.goto(url);
  await waitForReview(page);
  await expect(page.getByRole('toolbar', { name: 'Document' })).toContainText('review.pdf');
  await context.setOffline(false);
  expect(w.offsite).toEqual([]);
});

test('the manifest and its icons', async ({ page }) => {
  await page.goto('/app/');
  const href = await page.locator('link[rel="manifest"]').getAttribute('href');
  expect(href).toBe('manifest.webmanifest');
  const m = await page.evaluate(async () => (await fetch('manifest.webmanifest')).json()) as { name: string; start_url: string; scope: string; display: string; icons: { src: string; sizes: string; purpose?: string }[]; file_handlers?: unknown[] };
  expect(m.name).toBe('Heresay');
  expect(m.display).toBe('standalone');
  for (const i of m.icons) {
    const r = await page.request.get(`/app/${i.src}`);
    expect(r.status(), i.src).toBe(200);
  }
  expect(m.icons.some((i) => i.purpose === 'maskable')).toBe(true);
});

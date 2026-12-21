// The service worker (ARCH-2 §12.3): the app opens offline, ./?r=… gets index.html, a new version waits until the
// page posts 'skipWaiting', older caches go, and a file that isn't the one app-files.json names fails the install.
// In the app, W-A's host registers sw.js; here the test does.
import { test, expect, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { KEY, openApp } from './helpers.ts';

const root = resolve(import.meta.dirname, '..', '..', '..');

async function registerAndControl(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('sw.js', { scope: './' });
    await navigator.serviceWorker.ready;
  });
  // No clients.claim(): the page that registered isn't controlled until it loads again.
  await page.reload();
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
}

test.describe('offline', () => {
  test('the start screen and a review open with no network', async ({ page, context }) => {
    await openApp(page);
    await registerAndControl(page);
    const names: string[] = await page.evaluate(() => caches.keys());
    expect(names.filter((n) => n.startsWith('heresay-'))).toHaveLength(1);
    expect(names[0]).toMatch(/^heresay-.+-[0-9a-f]{8}$/);
    const list = await page.evaluate(async () => (await (await fetch('app-files.json')).json()) as { files: Record<string, string> });
    const cached = await page.evaluate(async (name) => (await (await caches.open(name)).keys()).map((r) => new URL(r.url).pathname), names[0] ?? '');
    for (const f of Object.keys(list.files)) expect(cached).toContain(`/app/${f}`);

    await context.setOffline(true);
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'Heresay' })).toBeVisible();
    await page.goto(`/app/?r=${KEY}`);
    await expect(page.locator('.hs-page canvas').first()).toBeVisible();
    await context.setOffline(false);
  });
});

test.describe.serial('update', () => {
  // Built beside the stub app (<STUB_APP_OUT>/upd/app/) and served by the same server, so it has its own scope.
  const out = join(resolve(root, process.env.STUB_APP_OUT ?? join('dist', 'stub-app')), 'upd');
  let base = '';
  const build = (version: string) => execFileSync(process.execPath, [join(root, 'web', 'e2e', 'browser', 'build.mjs')], {
    cwd: root, env: { ...process.env, STUB_APP_OUT: out, STUB_APP_VERSION: version }, stdio: 'pipe',
  });

  test.beforeAll(({ baseURL }) => {
    base = `${baseURL}/upd/app/`;
    build('9.0.0-a');
  });

  test('a new version waits, then skipWaiting switches and old caches go', async ({ page }) => {
    await page.goto(base);
    await expect(page.locator('html')).toHaveAttribute('data-state', 'ready');
    await registerAndControl(page);
    await expect(page.getByText('Version 9.0.0-a')).toBeVisible();

    build('9.0.0-b');
    await page.evaluate(async () => { await (await navigator.serviceWorker.getRegistration())?.update(); });
    await expect.poll(() => page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.waiting?.state ?? null), { timeout: 15_000 }).toBe('installed');
    // Still the old version until the page says so.
    await page.reload();
    await expect(page.getByText('Version 9.0.0-a')).toBeVisible();

    await page.evaluate(() => new Promise<void>((done) => {
      navigator.serviceWorker.addEventListener('controllerchange', () => done(), { once: true });
      void navigator.serviceWorker.getRegistration().then((r) => r?.waiting?.postMessage('skipWaiting'));
    }));
    await page.reload();
    await expect(page.getByText('Version 9.0.0-b')).toBeVisible();
    await expect.poll(() => page.evaluate(async () => (await caches.keys()).filter((n) => n.startsWith('heresay-')))).toEqual([expect.stringMatching(/^heresay-9\.0\.0-b-/)]);
  });

  test('a file that isn’t the one app-files.json names fails the install', async ({ browser }) => {
    build('9.0.0-c');
    const css = join(out, 'app', 'app.css');
    const before = readFileSync(css, 'utf8');
    appendFileSync(css, '\n/* changed after the build */\n');
    expect(readFileSync(css, 'utf8')).not.toBe(before);
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(base);
    const state = await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.register('sw.js', { scope: './' });
      const w = reg.installing;
      if (!w) return 'no worker';
      return await new Promise<string>((done) => {
        w.addEventListener('statechange', () => { if (w.state === 'redundant' || w.state === 'activated') done(w.state); });
      });
    });
    expect(state).toBe('redundant');
    await context.close();
  });
});

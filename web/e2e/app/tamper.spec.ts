// SECURITY-2 finding 6 on the real service worker: sw.js serves only bytes with the hashes built into it. A complete
// cache another page on the address planted is never used, a changed entry in the app's own cache is fetched again
// (or fails offline), and each file's type comes from its name, not a cached header.
import { test, expect, type Page } from '@playwright/test';

const ready = async (page: Page) => {
  await page.goto('/app/');
  await expect.poll(() => page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration())?.active), { timeout: 15_000 }).toBe(true);
  await page.goto('/app/');
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
};
const hashOf = (page: Page, path: string) => page.evaluate(async (p) => {
  const r = await fetch(p);
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', await r.arrayBuffer()));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}, path);

test('planted caches and changed cache entries are never served', async ({ page, context }) => {
  await ready(page);
  const list = await page.evaluate(async () => ((await (await fetch('app-files.json')).json()) as { files: Record<string, string> }).files);
  const [name] = await page.evaluate(() => caches.keys());
  expect(name).toMatch(/^heresay-.*-[0-9a-f]{8}$/);

  // Another page's cache, newer-looking, complete, with its own index.html and app.js.
  await page.evaluate(async (n) => {
    const fake = await caches.open(n.replace(/-[0-9a-f]{8}$/, '-ffffffff'));
    await fake.put(new URL('index.html', location.href), new Response('<h1>planted</h1>', { headers: { 'Content-Type': 'text/html' } }));
    await fake.put(new URL('app.js', location.href), new Response('document.title = "planted"', { headers: { 'Content-Type': 'text/javascript' } }));
    await fake.put(new URL('__heresay-complete__', location.href), new Response('x'));
    // And the app's own cache, changed.
    const own = await caches.open(n);
    await own.put(new URL('app.js', location.href), new Response('document.title = "planted"', { headers: { 'Content-Type': 'text/javascript' } }));
    await own.put(new URL('index.html', location.href), new Response('<h1>planted</h1>', { headers: { 'Content-Type': 'text/html' } }));
  }, name!);
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Heresay' })).toBeVisible();
  expect(await page.title()).toBe('Heresay');
  expect(await hashOf(page, 'app.js')).toBe(list['app.js']);
  // The changed entries were replaced with the real files.
  const repaired = await page.evaluate(async (n) => {
    const c = await caches.open(n);
    return (await (await c.match(new URL('app.js', location.href)))!.text()).includes('planted');
  }, name!);
  expect(repaired).toBe(false);

  // Offline, a changed entry fails rather than run.
  await page.evaluate(async (n) => {
    const own = await caches.open(n);
    await own.put(new URL('app.js', location.href), new Response('document.title = "planted"', { headers: { 'Content-Type': 'text/javascript' } }));
  }, name!);
  await context.setOffline(true);
  const failed = await page.evaluate(async () => { try { await fetch('app.js'); return false; } catch { return true; } });
  expect(failed).toBe(true);
  // Unchanged files still come from the cache offline.
  expect(await hashOf(page, 'app.css')).toBe(list['app.css']);
  await context.setOffline(false);
});

test('files are served with their own types, not a cached header', async ({ page }) => {
  await ready(page);
  const types = await page.evaluate(async () => Object.fromEntries(await Promise.all(
    ['app.js', 'app.css', 'manifest.webmanifest', 'sample/riverbend.pdf', 'pdfjs/pdf.min.mjs'].map(async (p) => [p, (await fetch(p)).headers.get('Content-Type')]))));
  expect(types).toEqual({
    'app.js': 'text/javascript; charset=utf-8', 'app.css': 'text/css; charset=utf-8', 'manifest.webmanifest': 'application/manifest+json',
    'sample/riverbend.pdf': 'application/pdf', 'pdfjs/pdf.min.mjs': 'text/javascript; charset=utf-8',
  });
});

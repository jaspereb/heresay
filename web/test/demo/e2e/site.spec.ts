// The site's pages (SPEC §11): no requests to other sites, no errors, a basic accessibility check, working without
// JavaScript, and (with SITE_SHOTS=<folder>) a full-page screenshot of each in light and dark.
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const PAGES = [
  { path: '/', h1: 'Point here. Say what to change.' },
  { path: '/install/', h1: 'Opening Heresay the first time' },
  { path: '/windows/', h1: 'Heresay on Windows and Linux' },
  { path: '/licenses/', h1: 'Licences' },
];
const ADDRESS = 'https://heresay.heresay-plugin.workers.dev/mcp';
const SELF_HOST = 'https://github.com/jaspereb/heresay/tree/main/plugin#run-your-own-server';

/** Problems a reader with a screen reader or keyboard would hit. Returns a list of plain descriptions. */
async function accessibilityProblems(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    const doc = document;
    if (!doc.documentElement.lang) out.push('no lang on <html>');
    if (!doc.title.trim()) out.push('no <title>');
    if (doc.querySelectorAll('main').length !== 1) out.push('not exactly one <main>');
    if (doc.querySelectorAll('h1').length !== 1) out.push('not exactly one <h1>');
    let last = 0;
    for (const h of doc.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
      const level = Number(h.tagName[1]);
      if (last && level > last + 1) out.push(`heading skips a level: <${h.tagName.toLowerCase()}> ${h.textContent?.trim()}`);
      last = level;
    }
    for (const img of doc.querySelectorAll('img')) if (!img.hasAttribute('alt')) out.push(`image without alt: ${img.getAttribute('src')}`);
    const name = (el: Element) => (el.getAttribute('aria-label') ?? '') + (el.textContent ?? '') +
      [...el.querySelectorAll('img[alt]')].map((i) => i.getAttribute('alt')).join('');
    for (const el of doc.querySelectorAll('a[href], button, summary')) if (!name(el).trim()) out.push(`control without a name: ${el.outerHTML.slice(0, 80)}`);
    const ids = new Map<string, number>();
    for (const el of doc.querySelectorAll('[id]')) ids.set(el.id, (ids.get(el.id) ?? 0) + 1);
    for (const [id, n] of ids) if (n > 1) out.push(`duplicate id: ${id}`);
    for (const a of doc.querySelectorAll('a[href^="#"]')) {
      const id = decodeURIComponent(a.getAttribute('href')!.slice(1));
      if (id && !doc.getElementById(id)) out.push(`link to a missing anchor: #${id}`);
    }
    // Text contrast against the nearest opaque background: at least 4.5:1 (3:1 for large text).
    const rgb = (s: string) => (s.match(/[\d.]+/g) ?? []).map(Number);
    const lum = ([r, g, b]: number[]) => {
      const f = (c: number) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * f(r!) + 0.7152 * f(g!) + 0.0722 * f(b!);
    };
    const bg = (el: Element | null): number[] => {
      for (; el; el = el.parentElement) {
        const c = rgb(getComputedStyle(el).backgroundColor);
        if (c.length >= 3 && (c[3] ?? 1) > 0.9) return c;
      }
      return rgb(getComputedStyle(doc.body).backgroundColor).length ? rgb(getComputedStyle(doc.body).backgroundColor) : [255, 255, 255];
    };
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    const seen = new Set<Element>();
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const el = n.parentElement;
      if (!el || seen.has(el) || !n.textContent?.trim()) continue;
      seen.add(el);
      const st = getComputedStyle(el);
      if (st.visibility === 'hidden' || st.display === 'none' || el.closest('[hidden], details:not([open]) > :not(summary)')) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const fg = rgb(st.color), back = bg(el);
      const [a, b] = [lum(fg), lum(back)].sort((x, y) => y - x);
      const ratio = (a! + 0.05) / (b! + 0.05);
      const large = parseFloat(st.fontSize) >= 24 || (parseFloat(st.fontSize) >= 18.66 && Number(st.fontWeight) >= 700);
      if (ratio < (large ? 3 : 4.5)) out.push(`low contrast ${ratio.toFixed(2)}: "${n.textContent.trim().slice(0, 40)}"`);
    }
    return out;
  });
}

for (const { path, h1 } of PAGES) {
  test.describe(path, () => {
    for (const scheme of ['light', 'dark'] as const) {
      test(`loads only from this site, has no errors and passes the accessibility check (${scheme})`, async ({ browser, baseURL }, info) => {
        const ctx = await browser.newContext({ colorScheme: scheme, viewport: { width: 1280, height: 900 } });
        const page = await ctx.newPage();
        const urls: string[] = [];
        const errors: string[] = [];
        page.on('request', (r) => urls.push(r.url()));
        page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
        page.on('pageerror', (e) => errors.push(e.message));
        const res = await page.goto(path);
        expect(res?.status()).toBe(200);
        await page.waitForLoadState('networkidle');
        await expect(page.getByRole('heading', { level: 1 })).toHaveText(h1);
        const origin = new URL(baseURL!).origin;
        expect(urls.filter((u) => !u.startsWith('data:') && new URL(u).origin !== origin)).toEqual([]);
        expect(errors).toEqual([]);
        expect(await accessibilityProblems(page)).toEqual([]);
        // Every image loaded.
        const broken = await page.evaluate(() => [...document.images].filter((i) => !i.complete || i.naturalWidth === 0).map((i) => i.src));
        expect(broken).toEqual([]);
        if (process.env.SITE_SHOTS) {
          const name = `${info.project.name}-${path === '/' ? 'home' : path.replaceAll('/', '')}-${scheme}.png`;
          await page.screenshot({ path: join(process.env.SITE_SHOTS, name), fullPage: true });
        }
        await ctx.close();
      });
    }

    test('works without JavaScript', async ({ browser }) => {
      const ctx = await browser.newContext({ javaScriptEnabled: false });
      const page = await ctx.newPage();
      await page.goto(path);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(h1);
      await expect(page.getByRole('link', { name: 'Add to Claude', exact: true })).toHaveAttribute('href', /#add$/);
      // The Copy button needs a script, so without one it stays hidden and the address can still be selected.
      if (path === '/') {
        await expect(page.locator('#address')).toHaveText(ADDRESS);
        await expect(page.getByRole('button', { name: 'Copy' })).toBeHidden();
      }
      await ctx.close();
    });
  });
}

test('the landing page offers one way in: add Heresay to Claude', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Add Heresay to Claude' })).toHaveAttribute('href', '#add');
  const steps = page.locator('#add ol.how > li');
  await expect(steps).toHaveCount(3);
  await expect(steps.nth(0)).toContainText('Add custom connector');
  await expect(steps.nth(1)).toContainText('Open a Heresay review');
  await expect(steps.nth(2)).toContainText('Always allow');
  await expect(page.locator('#address')).toHaveText(ADDRESS);
  await expect(page.getByRole('link', { name: 'How to run your own server' })).toHaveAttribute('href', SELF_HOST);
  // None of the older ways in: no download, no browser app, no demo, no other guides.
  const hrefs = await page.locator('a[href]').evaluateAll((as) => as.map((a) => a.getAttribute('href')));
  expect(hrefs.filter((h) => /Heresay\.dmg|releases|(^|\/)(app|demo|install|windows)\/|\{\{/.test(h!))).toEqual([]);
});

test('the Copy button copies Heresay’s address', async ({ page, context }, info) => {
  const chromium = info.project.name === 'chromium';
  if (chromium) await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Copy' })).toBeVisible();
  // Found by its data attribute, since its label changes when clicked.
  const copy = page.locator('button[data-copy="address"]');
  await copy.click();
  if (chromium) {
    await expect(copy).toHaveText('Copied');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(ADDRESS);
  } else {
    // WebKit may refuse the clipboard here; then the address is selected for the reader to copy.
    await expect(copy).toHaveText(/^(Copied|Press Ctrl\+C or ⌘C)$/);
  }
  await expect(copy).toHaveText('Copy', { timeout: 5000 });
});

test('the install guide has every step, with a picture for each', async ({ page }) => {
  await page.goto('/install/');
  const steps = page.locator('ol.how > li');
  await expect(steps).toHaveCount(5);
  for (let i = 0; i < 5; i++) await expect(steps.nth(i).getByRole('img')).toHaveAttribute('alt', /\S/);
  await expect(page.locator('#connect')).toHaveText('Connect your agent');
  await expect(page.locator('#uninstall')).toBeVisible();
});

test('the licences page lists Heresay’s licence and every third-party notice', async ({ page }) => {
  await page.goto('/licenses/');
  await expect(page.locator('#heresay')).toHaveText('Heresay');
  for (const name of ['PDF.js', 'Adobe CMaps', 'Lato font, in the sample', 'qcms colour management']) {
    await expect(page.getByRole('heading', { name })).toBeVisible();
  }
  for (const f of ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md']) {
    const res = await page.request.get(`/licenses/${f}`);
    expect(res.status()).toBe(200);
  }
});

test('a missing page gets the site’s not-found page', async ({ page }) => {
  const res = await page.goto('/heresay/no-such-page/');
  expect(res?.status()).toBe(404);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('This page isn’t here');
  expect(await accessibilityProblems(page)).toEqual([]);
  await page.getByRole('link', { name: 'Go to the home page' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Point here. Say what to change.');
});

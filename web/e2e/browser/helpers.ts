// Shared steps for the browser app's UI tests (stub host, see stub-host.ts).
import { expect, type Page } from '@playwright/test';
import type { StubCall, StubConfig } from './stub-host.ts';

export const KEY = 'aaaaaaaaaaaa';

export interface Watch { errors: string[]; offsite: string[] }

/** Sets the stub's config for every load of this page, then opens `path` and waits for the UI. */
export async function openApp(page: Page, cfg: StubConfig = {}, path = '/app/'): Promise<Watch> {
  const w: Watch = { errors: [], offsite: [] };
  page.on('pageerror', (e) => w.errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') w.errors.push(m.text()); });
  page.on('request', (r) => { if (!/^(http:\/\/127\.0\.0\.1|data:|blob:)/.test(r.url())) w.offsite.push(r.url()); });
  await page.addInitScript((c) => { (window as unknown as { stubConfig: unknown }).stubConfig = c; }, cfg as unknown as Record<string, unknown>);
  await page.goto(path);
  await expect(page.locator('html')).toHaveAttribute('data-state', 'ready');
  return w;
}

/** Opens the review (./?r=…) and waits until the first page is drawn. */
export async function openReview(page: Page, cfg: StubConfig = {}): Promise<Watch> {
  const w = await openApp(page, cfg, `/app/?r=${KEY}`);
  await expect(page.locator('.hs-page canvas').first()).toBeVisible();
  await expect(page.locator('.sb-list .row')).toHaveCount(3);
  return w;
}

export async function calls(page: Page, fn?: string): Promise<StubCall[]> {
  const log = await page.evaluate(() => (window as unknown as { stubLog?: StubCall[] }).stubLog ?? []);
  return fn ? log.filter((c) => c.fn === fn) : log;
}

export const announcer = (page: Page) => page.getByTestId('announcer');
export const rows = (page: Page) => page.locator('.sb-list .row');

/** Clicks a spot on page 1, as fractions of the page. */
export async function clickPage(page: Page, x: number, y: number): Promise<void> {
  const box = await page.locator('.hs-page').first().boundingBox();
  if (!box) throw new Error('no page');
  await page.mouse.click(box.x + box.width * x, box.y + box.height * y);
}

/** The order Tab visits the focusable things inside `scope`, as role and name. */
export async function tabOrder(page: Page, scopeSelector: string, steps: number): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < steps; i++) {
    const d = await page.evaluate((sel) => {
      const a = document.activeElement as HTMLElement | null;
      if (!a || !document.querySelector(sel)?.contains(a)) return '(outside)';
      const role = a.getAttribute('role') ?? a.tagName.toLowerCase();
      const name = a.getAttribute('aria-label') ?? (a as HTMLInputElement).value ?? '';
      return `${role}:${(name || a.innerText || '').trim().replace(/\s+/g, ' ')}`;
    }, scopeSelector);
    out.push(d);
    await page.keyboard.press('Tab');
  }
  return out;
}

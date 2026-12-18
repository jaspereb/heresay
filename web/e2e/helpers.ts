// Shared steps for the end-to-end tests, which run the real web UI on the demo host (dist/site/demo/).
import { expect, type Page } from '@playwright/test';

/** Opens the demo and waits until the first page is drawn. Collects page errors and off-site requests. */
export async function openDemo(page: Page): Promise<{ errors: string[]; offsite: string[] }> {
  const errors: string[] = [];
  const offsite: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('request', (r) => { if (!/^(http:\/\/127\.0\.0\.1|data:|blob:)/.test(r.url())) offsite.push(r.url()); });
  await page.goto('/demo/');
  await expect(page.locator('html')).toHaveAttribute('data-state', 'ready');
  await expect(page.locator('.hs-page canvas').first()).toBeVisible();
  await expect(rows(page)).toHaveCount(3);
  return { errors, offsite };
}

export const rows = (page: Page) => page.locator('.sb-list .row');
/** A note's row in the sidebar, and its pin on the page; both are named "Note 4, page 1: …" for VoiceOver. */
export const row = (page: Page, n: number) => page.locator('.sb-list .row').filter({ has: page.getByRole('button', { name: new RegExp(`^Note ${n}, `) }) });
export const pin = (page: Page, n: number) => page.locator('.hs-page .pin').and(page.getByRole('button', { name: new RegExp(`^Note ${n}, `) }));
export const announcer = (page: Page) => page.getByTestId('announcer');

/** Clicks a spot on page 1, as fractions of the page. */
export async function clickPage(page: Page, x: number, y: number): Promise<void> {
  const box = await page.locator('.hs-page').first().boundingBox();
  if (!box) throw new Error('no page');
  await page.mouse.click(box.x + box.width * x, box.y + box.height * y);
}

/** Adds a typed note at a spot on page 1 and saves it with Return. */
export async function addTypedNote(page: Page, x: number, y: number, text: string): Promise<void> {
  await clickPage(page, x, y);
  const field = page.getByTestId('note-text');
  await expect(field).toBeFocused();
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
  await expect(field).not.toBeFocused();
}

/** Sends to the demo agent and waits for its reply. */
export async function sendAndWait(page: Page): Promise<void> {
  await page.getByTestId('send').click();
  await expect(page.getByTestId('waiting')).toBeVisible();
  await expect(page.locator('.toast').filter({ hasText: 'replied' })).toBeVisible({ timeout: 10_000 });
}

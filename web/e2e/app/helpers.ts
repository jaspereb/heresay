// Shared steps for the browser app's end-to-end tests on the REAL BrowserHost (dist/test-app, built from
// web/src/entry-browser-test.ts): OPFS stands in for the disk, the pickers answer from window.__test's queues, and
// W-C's fakes stand in for the microphone and speech. A test acts as the agent by writing files through window.__test.
import { expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import type { FakeAudioOptions, FakeSpeechOptions } from '../../test/browser-audio/fakes.ts';
import type { TestControl } from '../../test/browser/test-deps.ts';

const repo = new URL('../../../', import.meta.url);
export const V1 = readFileSync(new URL('samples/riverbend/v1.pdf', repo)).toString('base64');
export const V2 = readFileSync(new URL('samples/riverbend/v2.pdf', repo)).toString('base64');

/** Where the test's project lives in the private file system, and the PDF in it. */
export const PROJECT = 'projects/my-project';
export const PDF_PATH = `${PROJECT}/grants/review.pdf`;
export const NOTES_DIR = `${PROJECT}/grants/review.heresay`;
/** A spot on page 1 of the sample, on "Construction starts on 12 March 2027 …". */
export const SPOT = { x: 0.6573, y: 0.4339 };

export interface Watch { errors: string[]; offsite: string[] }
type T = TestControl & { audio?: FakeAudioOptions; speech?: FakeSpeechOptions };
declare global { interface Window { __test: T } }

/** Opens the test app at `path` with these fakes, and waits for the UI. Console errors and off-site requests are
 *  collected for the test to check. */
export async function openTestApp(page: Page, o: { audio?: FakeAudioOptions; speech?: FakeSpeechOptions } = {}, path = '/app/'): Promise<Watch> {
  const w: Watch = { errors: [], offsite: [] };
  page.on('pageerror', (e) => w.errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') w.errors.push(m.text()); });
  page.on('request', (r) => { if (!/^(http:\/\/127\.0\.0\.1|data:|blob:)/.test(r.url())) w.offsite.push(r.url()); });
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.addInitScript((opts) => { (window as unknown as { __test: unknown }).__test = opts; }, o as Record<string, unknown>);
  await page.goto(path);
  await expect(page.locator('html')).toHaveAttribute('data-state', 'ready');
  return w;
}

/** Writes the sample PDF (or another) into the private file system. */
export async function putPdf(page: Page, path = PDF_PATH, b64 = V1): Promise<void> {
  await page.evaluate(async ([p, data]) => {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    await window.__test.write(p, bytes);
  }, [path, b64] as const);
}

export const read = (page: Page, path: string) => page.evaluate((p) => window.__test.read(p), path);
export const list = (page: Page, path: string) => page.evaluate((p) => window.__test.list(p), path);
export const write = (page: Page, path: string, text: string) => page.evaluate(([p, t]) => window.__test.write(p, t), [path, text] as const);
export const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());

/** Open a PDF… → the folder sheet → Choose folder… (the project folder) → the review. */
export async function openViaPicker(page: Page, pdf = PDF_PATH, folder = PROJECT): Promise<void> {
  await page.evaluate(([p, f]) => { window.__test.pdf(p); window.__test.folder(f); }, [pdf, folder] as const);
  await page.getByRole('button', { name: 'Open a PDF…' }).click();
  await page.getByRole('dialog', { name: "Let Heresay use this PDF's folder" }).getByRole('button', { name: 'Choose folder…' }).click();
  await waitForReview(page);
}

export async function waitForReview(page: Page): Promise<void> {
  await expect(page).toHaveURL(/\?r=[0-9a-z]{12}$/);
  await expect(page.locator('html')).toHaveAttribute('data-state', 'ready');
  await expect(page.locator('.hs-page canvas').first()).toBeVisible();
}

/** Clicks a spot on page 1, as fractions of the page. */
export async function clickPage(page: Page, x: number, y: number): Promise<void> {
  const box = await page.locator('.hs-page').first().boundingBox();
  if (!box) throw new Error('no page');
  await page.mouse.click(box.x + box.width * x, box.y + box.height * y);
}

/** Pins a note, records a moment of the fake microphone (past the primer if it shows) and saves the take. */
export async function recordNote(page: Page, x = SPOT.x, y = SPOT.y): Promise<void> {
  await clickPage(page, x, y);
  const primer = page.getByRole('dialog', { name: 'Heresay uses the microphone' });
  const pill = page.locator('.rec-pill:not([hidden])');
  await expect(primer.or(pill)).toBeVisible();
  if (await primer.isVisible()) await primer.getByRole('button', { name: 'Continue' }).click();
  await expect(pill).toBeVisible();
  await page.waitForTimeout(900);
  await page.keyboard.press('Enter');
  await expect(pill).toBeHidden();
  await page.locator('body').focus();
}

export interface SavedNote { id: string; number: number; rev: number; transcript: { text: string; state: string }; audio: { id: string } | null }
export async function notesFile(page: Page): Promise<{ review: { id: string }; send: { seq: number } | null; round: { n: number }; notes: SavedNote[] }> {
  const t = await read(page, `${NOTES_DIR}/notes.json`);
  if (!t) throw new Error('notes.json is missing');
  return JSON.parse(t);
}

/** Where focus goes over `steps` presses of Tab, as "role:name", starting with the focused element. */
export async function tabOrder(page: Page, scopeSelector: string, steps: number): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < steps; i++) {
    out.push(await page.evaluate((sel) => {
      const a = document.activeElement as HTMLElement | null;
      if (!a || !document.querySelector(sel)?.contains(a)) return '(outside)';
      const role = a.getAttribute('role') ?? a.tagName.toLowerCase();
      const name = a.getAttribute('aria-label') ?? (a as HTMLInputElement).value ?? '';
      return `${role}:${(name || a.innerText || '').trim().replace(/\s+/g, ' ')}`;
    }, scopeSelector));
    await page.keyboard.press('Tab');
  }
  return out;
}

/** Opens a review of the sample PDF in the project folder. */
export async function openReview(page: Page, o: Parameters<typeof openTestApp>[1] = {}): Promise<Watch> {
  const w = await openTestApp(page, o);
  await putPdf(page);
  await openViaPicker(page);
  return w;
}

// The browser demo's 60-second script (SPEC §10), end to end on the built demo.
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';

const script = JSON.parse(readFileSync(new URL('../../../../samples/riverbend/agent-script.json', import.meta.url), 'utf8')) as {
  agent: string; messages: { newNote: string; reply: string };
};
const DOWNLOAD = 'https://github.com/jaspereb/heresay/releases/latest/download/Heresay.dmg';

/** Every request the page makes, so a test can check none leaves the site. */
function watchRequests(page: Page): string[] {
  const urls: string[] = [];
  page.on('request', (r) => urls.push(r.url()));
  return urls;
}
function expectSameOrigin(urls: string[], base: string): void {
  const origin = new URL(base).origin;
  const away = urls.filter((u) => !u.startsWith('data:') && !u.startsWith('blob:') && new URL(u).origin !== origin);
  expect(away, 'requests to other sites').toEqual([]);
  expect(urls.length).toBeGreaterThan(0);
}

async function open(page: Page): Promise<void> {
  await page.goto('/demo/');
  await expect(page.locator('html')).toHaveAttribute('data-state', 'ready');
  await expect(page.getByTestId('send')).toBeVisible();
}
const row = (page: Page, text: string) => page.getByRole('listitem').filter({ hasText: text });
/** The toast (the screen-reader announcer repeats the same words). */
const toast = (page: Page, text: string) => page.getByText(text, { exact: false }).first();
/** Collects every PDF the page loads, so a test can read the text of the version it is showing. */
function trackPdfs(page: Page): string[] {
  const urls: string[] = [];
  page.on('request', (r) => { if (new URL(r.url()).pathname.endsWith('.pdf')) urls.push(r.url()); });
  return urls;
}
/** The text of page `n` of the newest PDF the page loaded other than v1.pdf (the viewer only builds its own text layer
 * where it draws redlines, so the test reads the file itself). */
async function shownText(page: Page, pdfs: string[], n: number): Promise<string> {
  const url = pdfs.filter((u) => !u.endsWith('/v1.pdf')).at(-1);
  expect(url, 'version 2 was loaded').toBeTruthy();
  const bytes = new Uint8Array(await (await page.request.get(url!)).body());
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({ data: bytes, enableXfa: false });
  try {
    const tc = await (await (await task.promise).getPage(n)).getTextContent();
    return tc.items.map((it) => ('str' in it ? it.str + (it.hasEOL ? ' ' : '') : '')).join('').replace(/\s+/g, ' ');
  } finally { await task.destroy(); }
}

/** Opens a note's row (if closed) and accepts or rejects its open change with the buttons. */
async function decide(page: Page, noteText: string, verdict: 'Accept' | 'Reject'): Promise<void> {
  const r = row(page, noteText);
  const main = r.getByTestId('row-main');
  if ((await main.getAttribute('aria-expanded')) !== 'true') await main.click();
  await r.getByTestId('change').filter({ has: page.getByRole('button', { name: `${verdict} (${verdict[0]})` }) })
    .last().getByRole('button', { name: `${verdict} (${verdict[0]})` }).click();
}

async function answerQuestion(page: Page, text: string): Promise<void> {
  const r = row(page, 'volunteer number');
  const reply = r.getByTestId('reply');
  if (!(await reply.isVisible())) await r.getByTestId('row-main').click();
  await reply.fill(text);
  await reply.press('Enter');
  await expect(r).toContainText(text);
}

test('the 60-second demo script runs end to end', async ({ page, baseURL }) => {
  test.setTimeout(60_000);
  const requests = watchRequests(page);
  const pdfs = trackPdfs(page);
  const started = Date.now();
  await open(page);

  // 0–10 s: the sample with three unsent notes, the strip and the hint.
  await expect(page.getByText('Demo · The agent is a script, not AI · Nothing you do leaves this tab')).toBeVisible();
  await expect(page.getByTestId('hint')).toHaveText('Click the page to add your own note. Here you type; in the app you speak.');
  await expect(page.getByRole('listitem')).toHaveCount(3);
  await expect(page.getByTestId('send')).toContainText('Send 3 notes to demo agent');

  // 10–25 s: click the page and type a note. No microphone.
  const first = page.locator('.hs-page').first();
  const box = (await first.boundingBox())!;
  await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.3);
  await expect(page.getByRole('textbox', { name: 'Note 4 text' })).toBeFocused();
  await page.keyboard.type('Add how many households are on the waiting list.');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('listitem')).toHaveCount(4);

  // 25–35 s: Send to demo agent. Two redlines and a question; the visitor's own note gets the honest answer.
  await page.getByTestId('send').click();
  await expect(toast(page, `${script.agent} replied: 2 changes, 1 question, 1 answer.`)).toBeVisible({ timeout: 5_000 });
  await expect(row(page, 'waiting list')).toContainText(script.messages.newNote);
  await expect(row(page, 'Wrong date')).toContainText('1 change to review');
  await expect(row(page, 'volunteer number')).toContainText('Question for you');
  await expect(row(page, '40 percent')).toContainText('1 change to review');

  // 35–50 s: J/A through the changes, then answer the question; the script proposes the change.
  await page.keyboard.press('j');
  await page.keyboard.press('a');
  await page.keyboard.press('j');
  await page.keyboard.press('a');
  await expect(row(page, 'Wrong date')).toContainText('Accepted');
  await expect(row(page, '40 percent')).toContainText('Accepted');
  await answerQuestion(page, '58 is right.');
  await expect(page.getByTestId('send')).toContainText('Send 1 reply to demo agent');
  await page.getByTestId('send').click();
  await expect(row(page, 'volunteer number')).toContainText('1 change to review', { timeout: 5_000 });
  await page.keyboard.press('j');
  await page.keyboard.press('a');
  await expect(row(page, 'volunteer number')).toContainText('Accepted');

  // 50–60 s: Make version 2 loads the prepared version 2: banner, Review version 2, the Check list, the end card.
  await expect(page.getByTestId('make-version')).toContainText('Make version 2');
  await page.getByTestId('make-version').click();
  await expect(toast(page, 'A new version is ready.')).toBeVisible({ timeout: 5_000 });
  await page.getByRole('button', { name: 'Review version 2' }).click();
  await expect(toast(page, 'Changes you accepted: 3 found')).toBeVisible({ timeout: 10_000 });
  const v2 = await shownText(page, pdfs, 1);
  expect(v2).toContain('Construction starts on 14 March 2027');
  expect(v2).toContain('Our 58 volunteers');

  const end = page.getByRole('region', { name: 'That’s the whole loop.' });
  await expect(end).toBeVisible({ timeout: 5_000 });
  await expect(end.getByRole('link', { name: 'Download for Mac' })).toHaveAttribute('href', DOWNLOAD);
  await expect(end.getByRole('link', { name: 'Open in Edge or Chrome' })).toHaveAttribute('href', '../app/');
  // The Mac's connect help on a Mac, the browser app's on Windows and Linux.
  const mac = await page.evaluate(() => {
    const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
    return /mac/i.test(nav.userAgentData?.platform || nav.platform);
  });
  await expect(end.getByRole('link', { name: 'Connect your agent' })).toHaveAttribute('href', mac ? '../install/#connect' : '../windows/#connect');
  expect(Date.now() - started).toBeLessThan(60_000);

  expectSameOrigin(requests, baseURL!);
});

test('version 2 holds only the changes the visitor accepted', async ({ page }) => {
  const pdfs = trackPdfs(page);
  await open(page);
  await page.getByTestId('send').click();
  await expect(toast(page, `${script.agent} replied:`)).toBeVisible({ timeout: 5_000 });
  await decide(page, 'Wrong date', 'Accept');
  await decide(page, '40 percent', 'Reject');
  await answerQuestion(page, 'It should be 85.');
  await page.getByTestId('send').click();
  await expect(row(page, 'volunteer number')).toContainText('1 change to review', { timeout: 5_000 });
  await decide(page, 'volunteer number', 'Accept');

  await page.getByTestId('make-version').click();
  await expect(toast(page, 'A new version is ready.')).toBeVisible({ timeout: 5_000 });
  await page.getByRole('button', { name: 'Review version 2' }).click();
  await expect(toast(page, 'Changes you accepted: 2 found')).toBeVisible({ timeout: 10_000 });
  const v2 = await shownText(page, pdfs, 1);
  expect(v2).toContain('Construction starts on 14 March 2027');
  expect(v2).toContain('Our 85 volunteers');
  expect(v2).not.toContain('Millbrook County Health Survey');
});

test('a reload starts the demo again', async ({ page }) => {
  await open(page);
  await page.getByTestId('send').click();
  await expect(toast(page, `${script.agent} replied:`)).toBeVisible({ timeout: 5_000 });
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-state', 'ready');
  await expect(page.getByTestId('send')).toContainText('Send 3 notes to demo agent');
});

test('phones get a screenshot instead of the app', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const page = await ctx.newPage();
  await page.goto('/demo/');
  await expect(page.getByText('Open on a computer to try it.')).toBeVisible();
  await expect(page.getByRole('img')).toHaveAttribute('src', '../assets/hero-light.jpg');
  await expect(page.getByTestId('send')).toHaveCount(0);
  await page.getByRole('button', { name: 'Try it anyway' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-state', 'ready');
  await expect(page.locator('.hs-page').first()).toBeVisible();
  await ctx.close();
});

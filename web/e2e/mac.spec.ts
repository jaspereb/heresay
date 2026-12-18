// The Mac-only parts of the UI, on a pretend Mac host (web/test/ui/harness.ts) served beside the demo: the start
// screen, recording and its pill, transcripts, silence, the Connect sheet, "Message copied", menu commands, notices.
import { expect, test, type Page } from '@playwright/test';
import * as esbuild from 'esbuild';
import { fileURLToPath } from 'node:url';
import { announcer, clickPage, pin, row, rows } from './helpers.ts';

let js = '';
test.beforeAll(async () => {
  const out = await esbuild.build({
    entryPoints: [fileURLToPath(new URL('../test/ui/harness.ts', import.meta.url))],
    bundle: true, format: 'esm', platform: 'browser', target: 'safari18', write: false,
    define: { __HERESAY_VERSION__: '"0.1.0"' },
    plugins: [{ name: 'pdfjs', setup(b) { b.onResolve({ filter: /^pdfjs-dist(\/.*)?$/ }, () => ({ path: './pdfjs/pdf.min.mjs', external: true })); } }],
  });
  js = out.outputFiles[0]!.text;
});

const HTML = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Heresay</title><link rel="stylesheet" href="app.css">' +
  '<script type="module" src="harness.js"></script></head><body><div id="app"></div></body></html>';

async function openMac(page: Page, query = ''): Promise<string[]> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/demo/harness.html*', (r) => r.fulfill({ contentType: 'text/html', body: HTML }));
  await page.route('**/demo/harness.js', (r) => r.fulfill({ contentType: 'text/javascript', body: js }));
  await page.goto(`/demo/harness.html${query}`);
  await expect(page.locator('html')).toHaveAttribute('data-state', 'ready');
  return errors;
}

test('the start screen', async ({ page }) => {
  const errors = await openMac(page, '?start&apps=0');
  await expect(page.getByRole('heading', { name: 'Heresay' })).toBeVisible();
  await expect(page.getByTestId('open-pdf')).toHaveText('Open a PDF…');
  await expect(page.getByTestId('open-sample')).toHaveText('Open the sample');
  await expect(page.getByText('Or drop a PDF here')).toBeVisible();
  await expect(page.getByText('Version 0.1.0')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Move to Applications' })).toBeVisible();
  await page.getByTestId('open-sample').click();
  expect(await page.evaluate(() => window.__host.calls)).toContain('openSample');
  expect(errors).toEqual([]);
});

test('click and speak: the pin saves at once, the pill records, ↩ saves, words arrive', async ({ page }) => {
  await openMac(page);
  await clickPage(page, 0.3, 0.25);
  const pill = page.getByTestId('rec-pill');
  await expect(pill).toBeVisible();
  await expect(pill).toContainText('Recording');
  await expect(pill.locator('.num-chip')).toHaveText('4');
  await expect(pill).toContainText('↩ Save');
  await expect(rows(page)).toHaveCount(4);
  await expect(pin(page, 4)).toHaveClass(/recording/);
  await expect(row(page, 4).getByTestId('status')).toHaveText(/^Recording 0:0\d$/);
  await page.waitForTimeout(1200);
  await page.keyboard.press('Enter');
  await expect(pill).toBeHidden();
  await expect(announcer(page)).toHaveText('Note 4 saved');
  await expect(row(page, 4).locator('.row-text')).toHaveText('The budget table needs a total row.');
  await expect(row(page, 4).getByTestId('status')).toHaveText('Not sent');
});

test('clicking the next spot saves this note and starts the next', async ({ page }) => {
  await openMac(page);
  await clickPage(page, 0.3, 0.25);
  await page.waitForTimeout(1200);
  await clickPage(page, 0.6, 0.3);
  await expect(page.getByTestId('rec-pill').locator('.num-chip')).toHaveText('5');
  await expect(rows(page)).toHaveCount(5);
  await page.keyboard.press('Escape');
  await expect(rows(page)).toHaveCount(4);
  await expect(page.locator('.toast').filter({ hasText: 'Note 5 removed' })).toBeVisible();
});

test('silence turns the pill amber and names the microphone; a silent note offers Record again / Type instead', async ({ page }) => {
  await openMac(page, '?quiet');
  await clickPage(page, 0.3, 0.25);
  const pill = page.getByTestId('rec-pill');
  await expect(pill).toHaveClass(/silent/, { timeout: 6000 });
  await expect(pill).toContainText('Not hearing anything. Check the microphone (MacBook Pro Microphone).');
  await page.keyboard.press('Enter');
  await expect(row(page, 4)).toContainText("Didn't hear anything.");
  await expect(row(page, 4).getByRole('button', { name: 'Record again' })).toBeVisible();
  await expect(row(page, 4).getByRole('button', { name: 'Type instead' })).toBeVisible();
});

test('the first click shows the microphone primer once', async ({ page }) => {
  await openMac(page, '?firstRun');
  await clickPage(page, 0.3, 0.25);
  const sheet = page.getByRole('dialog');
  await expect(sheet).toContainText('Heresay records your notes with the microphone. Speech becomes text on this Mac.');
  await expect(rows(page)).toHaveCount(4);
  await sheet.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByTestId('rec-pill')).toBeVisible();
});

test('a blocked microphone says so and offers System Settings', async ({ page }) => {
  await openMac(page, '?mic=denied');
  await clickPage(page, 0.3, 0.25);
  const notice = page.locator('.notice').filter({ hasText: 'microphone' });
  await expect(notice).toBeVisible();
  await expect(page.getByTestId('note-text')).toBeFocused();
  await expect(rows(page)).toHaveCount(4);
  await notice.getByRole('button', { name: 'Open System Settings' }).click();
  expect(await page.evaluate(() => window.__host.calls)).toContain('openSettings:microphone');
});

test('Send: the Connect sheet first, then "Message copied"', async ({ page }) => {
  await openMac(page);
  await page.getByTestId('send').click();
  const connect = page.getByRole('dialog');
  await expect(connect.getByRole('tab', { name: 'Claude Desktop' })).toHaveAttribute('aria-selected', 'true');
  await expect(connect).toContainText('Add to Claude Desktop');
  await connect.getByRole('tab', { name: 'Claude Desktop' }).press('ArrowRight');
  await expect(connect.getByRole('tab', { name: 'Claude Code' })).toBeFocused();
  await expect(connect).toContainText('claude mcp add --transport stdio --scope user heresay');
  await connect.getByTestId('connect-done').click();
  const copied = page.getByRole('dialog');
  await expect(copied.getByRole('heading', { name: 'Message copied' })).toBeVisible();
  await expect(page.getByTestId('paste-instruction')).toHaveText('Paste it into Claude Code (⌘V) and press Return. Replies will appear here.');
  expect((await page.evaluate(() => window.__host.copied)).length).toBe(1);
  await copied.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByTestId('waiting')).toHaveText(/Sent 3 notes · waiting for your agent/);
  await expect(page.getByTestId('agent-pill')).toContainText('Claude Code');
  // menu commands from the Mac app's menus
  await page.evaluate(() => window.__host.emit('menu', { command: 'connect' }));
  await expect(page.getByRole('dialog').getByRole('tab', { name: 'Claude Code' })).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
});

test('an agent file with a broken line shows a notice with Copy fix request', async ({ page }) => {
  await openMac(page);
  await page.evaluate(() => window.__host.setAgent('{"format": 1, "round": 1, "changes": [ {"id": '));
  const notice = page.locator('.notice').filter({ hasText: 'Copy fix request' });
  await expect(notice).toBeVisible();
  await notice.getByRole('button', { name: 'Copy fix request' }).click();
  expect((await page.evaluate(() => window.__host.copied)).length).toBe(1);
});

test('menu commands: whole-document note, zoom, sidebar', async ({ page }) => {
  await openMac(page);
  const zoom = page.locator('.capsule.zoom .val');
  await page.evaluate(() => window.__host.emit('menu', { command: 'actualSize' }));
  await expect(zoom).toHaveText('100%');
  await page.evaluate(() => window.__host.emit('menu', { command: 'zoomIn' }));
  await expect(zoom).not.toHaveText('100%');
  await page.evaluate(() => window.__host.emit('menu', { command: 'toggleSidebar' }));
  await expect(page.locator('.sidebar')).toBeHidden();
  await page.evaluate(() => window.__host.emit('menu', { command: 'toggleSidebar' }));
  await page.evaluate(() => window.__host.emit('menu', { command: 'wholeDocumentNote' }));
  await expect(page.getByTestId('rec-pill')).toBeVisible();
  await expect(page.locator('.group-head').first()).toHaveText('Whole document');
});

// SPEC-2 §4.1–§4.7, §4.18–§4.19 on the real BrowserHost: the start screen, opening a PDF through the folder sheet, the
// blocked-folder help, the sample, drop, Open with, the recent list, a PDF that moved, and a review open twice.
import { test, expect } from '@playwright/test';
import { list, NOTES_DIR, openTestApp, openViaPicker, PDF_PATH, PROJECT, putPdf, waitForReview } from './helpers.ts';

test('the start screen, with the service worker and no errors', async ({ page }) => {
  const w = await openTestApp(page);
  await expect(page.getByRole('heading', { level: 1, name: 'Heresay' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open a PDF…', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open the sample' })).toBeVisible();
  await expect(page.getByText('Heresay is a web page that runs on this computer. It never uploads anything. Your agent sees what you send it.')).toBeVisible();
  await expect.poll(() => page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration())?.active), { timeout: 15_000 }).toBe(true);
  expect(w.errors).toEqual([]);
  expect(w.offsite).toEqual([]);
});

test('Open a PDF…: a folder that doesn’t hold it, then the project folder; the notes folder is made', async ({ page }) => {
  await openTestApp(page);
  await putPdf(page);
  await page.evaluate(([p]) => { window.__test.pdf(p); window.__test.folder('projects/elsewhere'); window.__test.folder('projects/my-project'); }, [PDF_PATH] as const);
  await page.getByRole('button', { name: 'Open a PDF…' }).click();
  const sheet = page.getByRole('dialog', { name: "Let Heresay use this PDF's folder" });
  await expect(sheet.getByText('Heresay keeps your notes in a folder next to review.pdf, so your agent can read them.', { exact: false })).toBeVisible();
  await sheet.getByRole('button', { name: 'Choose folder…' }).click();
  await expect(sheet.getByText("That folder doesn't hold review.pdf. Choose the folder it's in (the picker opens there).")).toBeVisible();
  await sheet.getByRole('button', { name: 'Choose folder…' }).click();
  await waitForReview(page);
  await expect(page.getByTestId('doc-sub')).toContainText('Version 1');
  await expect.poll(() => list(page, NOTES_DIR)).toEqual(expect.arrayContaining(['AGENT-INSTRUCTIONS.md', 'notes.json', 'text.json']));
});

test('a cancelled folder picker shows the blocked-folder help', async ({ page }) => {
  await openTestApp(page);
  await putPdf(page);
  await page.evaluate(([p]) => { window.__test.pdf(p); window.__test.folder(null); }, [PDF_PATH] as const);
  await page.getByRole('button', { name: 'Open a PDF…' }).click();
  await page.getByRole('button', { name: 'Choose folder…' }).click();
  await expect(page.getByRole('heading', { name: "Did your browser say it can't use this folder?" })).toBeVisible();
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Open a PDF…' })).toBeVisible();
});

test('the sample: choose a folder, the sample is saved there and opens', async ({ page }) => {
  await openTestApp(page);
  await page.evaluate(() => window.__test.folder('projects/samples'));
  await page.getByRole('button', { name: 'Open the sample' }).click();
  await page.getByRole('dialog', { name: 'Open the sample' }).getByRole('button', { name: 'Choose folder…' }).click();
  await waitForReview(page);
  await expect(page.locator('.toolbar')).toContainText('Riverbend grant application.pdf');
  await expect.poll(() => list(page, 'projects/samples')).toContain('Riverbend grant application.pdf');
});

test('a dropped PDF, then a PDF from Open with', async ({ page }) => {
  await openTestApp(page);
  await putPdf(page);
  await page.evaluate(([p]) => { window.__test.drop(p); window.__test.folder('projects/my-project'); }, [PDF_PATH] as const);
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array([37, 80, 68, 70])], 'review.pdf', { type: 'application/pdf' }));
    for (const type of ['dragenter', 'dragover', 'drop']) document.body.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await page.getByRole('button', { name: 'Choose folder…' }).click();
  await waitForReview(page);

  // Open with, from the start screen: the folder is already allowed, so it opens straight away.
  await page.goto('/app/');
  await expect(page.locator('html')).toHaveAttribute('data-state', 'ready');
  await putPdf(page, `${PROJECT}/grants/other.pdf`);
  await page.evaluate(() => window.__test.launch('projects/my-project/grants/other.pdf'));
  await waitForReview(page);
  await expect(page.locator('.toolbar')).toContainText('other.pdf');
});

test('recent reviews: listed, opened again, and one whose PDF moved', async ({ page }) => {
  await openTestApp(page);
  await putPdf(page);
  await openViaPicker(page);
  await page.getByTestId('more').click();
  await page.getByRole('menuitem', { name: 'Close review' }).click();
  await expect(page).toHaveURL(/\/app\/$/);
  const row = page.getByRole('list', { name: 'Recent' }).getByRole('listitem');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('review.pdf');
  await expect(row).toContainText('my-project › grants');
  await expect(row).toContainText('just now');
  await row.getByRole('button', { name: /^review\.pdf/ }).click();
  await waitForReview(page);

  await page.goto('/app/');
  await page.evaluate(([p]) => window.__test.remove(p), [PDF_PATH] as const);
  await page.reload();
  await expect(page.getByRole('listitem')).toContainText("Can't find review.pdf. It may have moved.");
  await page.getByRole('listitem').getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Recent' })).toBeHidden();
});

test('the same review in a second window says it is open elsewhere', async ({ page, context }) => {
  await openTestApp(page);
  await putPdf(page);
  await openViaPicker(page);
  const url = page.url();
  const second = await context.newPage();
  await second.goto(url);
  await expect(second.getByText('This review is already open in another Heresay window.')).toBeVisible();
  await second.close();
});

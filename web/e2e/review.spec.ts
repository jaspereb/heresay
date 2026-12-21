// The main flows of SPEC §4 and §10 on the demo host: open, add notes, send, review the red ink, reply, make version 2,
// start round 2. Runs in Chromium and WebKit.
import { expect, test } from '@playwright/test';
import { addTypedNote, announcer, clickPage, openDemo, pin, row, rows, sendAndWait } from './helpers.ts';

test('the sample opens with three unsent notes, under the CSP, with nothing off-site', async ({ page }) => {
  const { errors, offsite } = await openDemo(page);
  await expect(page.locator('.sb-title')).toContainText('Notes');
  await expect(page.locator('.sb-title .count')).toHaveText('3');
  await expect(page.getByTestId('hint')).toHaveText('Click the page to add your own note. Here you type; in the app you speak.');
  await expect(page.getByTestId('send')).toContainText('Send 3 notes to demo agent');
  await expect(page.getByTestId('doc-name')).toHaveText('Riverbend grant application.pdf');
  await expect(page.getByTestId('doc-sub')).toHaveText('Version 1 · 3 notes · Saved');
  for (const n of [1, 2, 3]) await expect(row(page, n).getByTestId('status')).toHaveText('Not sent');
  await expect(pin(page, 2)).toHaveAccessibleName('Note 2, page 1: Is the volunteer number right? Page 2 says 58. Not sent.');
  await expect(page.locator('.group-head').first()).toHaveText('Page 1 · 3 notes');
  expect(errors).toEqual([]);
  expect(offsite).toEqual([]);
});

test('click the page, type a note, edit it, delete it and undo', async ({ page }) => {
  await openDemo(page);
  await addTypedNote(page, 0.3, 0.25, 'Make the title shorter.');
  await expect(rows(page)).toHaveCount(4);
  await expect(page.getByTestId('hint')).toHaveCount(0);
  await expect(pin(page, 4)).toHaveAccessibleName('Note 4, page 1: Make the title shorter. Not sent.');
  await expect(announcer(page)).toHaveText('Note 4 saved');
  await expect(page.getByTestId('send')).toContainText('Send 4 notes to demo agent');
  // the new note sits above note 1 on the page, so it comes first in the list
  await expect(rows(page).first()).toHaveAttribute('data-status', 'draft');
  await expect(rows(page).first().getByTestId('row-main')).toHaveAccessibleName(/^Note 4, /);

  // ↩ on a selected note edits it; esc puts the old words back
  await page.getByTestId('note-text').click();
  await page.keyboard.type(' Much shorter.');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('note-text')).toHaveValue('Make the title shorter.');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('note-text')).toBeFocused();
  await page.keyboard.press('End');
  await page.keyboard.type(' Two lines at most.');
  await page.keyboard.press('Enter');
  await expect(pin(page, 4)).toHaveAccessibleName(/Make the title shorter\. Two lines at most\./);

  // ⌫ deletes the selected note, with Undo
  await page.keyboard.press('Backspace');
  await expect(rows(page)).toHaveCount(3);
  const toast = page.locator('.toast').filter({ hasText: 'Note 4 deleted' });
  await expect(toast).toBeVisible();
  await toast.getByRole('button', { name: 'Undo' }).click();
  await expect(rows(page)).toHaveCount(4);
  await expect(pin(page, 4)).toBeVisible();
});

test('an empty new note goes away on esc, with Undo; numbers are never reused', async ({ page }) => {
  await openDemo(page);
  await clickPage(page, 0.6, 0.2);
  await expect(page.getByTestId('note-text')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(rows(page)).toHaveCount(3);
  await expect(page.locator('.toast').filter({ hasText: 'Note 4 removed' })).toBeVisible();
  await addTypedNote(page, 0.6, 0.2, 'Say who the fund is.');
  await expect(pin(page, 5)).toBeVisible();
});

test('a note on the whole document', async ({ page }) => {
  await openDemo(page);
  await page.getByRole('button', { name: '+ Note on the whole document' }).click();
  await expect(page.getByTestId('note-text')).toBeFocused();
  await page.keyboard.type('Use one spelling of “neighbourhood” throughout.');
  await page.keyboard.press('Enter');
  await expect(page.locator('.group-head').first()).toHaveText('Whole document');
  await expect(rows(page).first().getByTestId('row-main')).toHaveAccessibleName(/^Note 4, whole document: /);
});

test('the whole loop: send, review red ink, reply, make version 2, start round 2', async ({ page }) => {
  await openDemo(page);
  await addTypedNote(page, 0.3, 0.25, 'Make the title shorter.');
  await sendAndWait(page);

  // counts header, statuses and pins
  await expect(page.getByTestId('review-counts')).toHaveText('3 to review · 1 done');
  await expect(row(page, 1).getByTestId('status')).toHaveText('1 change to review');
  await expect(row(page, 2).getByTestId('status')).toHaveText('Question for you');
  await expect(row(page, 4).getByTestId('status')).toHaveText('Answered');
  await expect(page.getByTestId('send')).toHaveText(/Nothing new to send/);
  await expect(page.getByTestId('send')).toBeDisabled();
  await expect(page.getByTestId('doc-sub')).toHaveText(/replied just now$/);

  // J selects the first change: one full red label, with ✓ ✕
  await page.keyboard.press('j');
  const label = page.getByTestId('red-label');
  await expect(label).toHaveCount(1);
  await expect(label).toContainText('14');
  await expect(label).toHaveAccessibleName('Proposed change for note 1: replace 12 with 14. Accept. Reject.');
  await expect(page.locator('.sb-head .pos')).toHaveText('1 of 3');

  // A accepts and moves on to the question
  await page.keyboard.press('a');
  await expect(row(page, 1).getByTestId('status')).toHaveText('Accepted');
  await expect(page.getByTestId('make-version')).toContainText('Make version 2');
  await expect(page.getByTestId('make-version')).toContainText('1 accepted change');
  await expect(row(page, 2)).toHaveClass(/open/);

  // R on the next change rejects it, with Undo (⌘Z)
  await page.keyboard.press('j');
  await page.keyboard.press('r');
  await expect(row(page, 3).getByTestId('status')).toHaveText('Rejected · original kept');
  await expect(page.locator('.toast').filter({ hasText: 'Rejected · original kept' })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(row(page, 3).getByTestId('status')).toHaveText('1 change to review');

  // answer the question in its thread and send the reply
  await pin(page, 2).click();
  await expect(row(page, 2).locator('.msg[data-kind="question"]')).toContainText('Which number is right?');
  const reply = row(page, 2).getByTestId('reply');
  await reply.click();
  await page.keyboard.type('58 is right.');
  await page.keyboard.press('Enter');
  await expect(row(page, 2).locator('.msg[data-kind="reply"]')).toContainText('58 is right.');
  await expect(row(page, 2).getByTestId('status')).toHaveText('Not sent');
  await expect(page.getByTestId('send')).toContainText('Send 1 reply to demo agent');
  await sendAndWait(page);
  await expect(row(page, 2).getByTestId('status')).toHaveText('1 change to review');
  // the toast counts only what is new in this reply
  await expect(page.locator('.toast').filter({ hasText: 'replied' })).toHaveText(/replied: 1 change\./);

  // ⇧A accepts everything left
  await page.locator('body').click({ position: { x: 5, y: 200 } }).catch(() => {});
  await page.keyboard.press('Escape');
  await page.keyboard.press('Shift+A');
  await expect(page.locator('.toast').filter({ hasText: 'Accepted 2 changes' })).toBeVisible();
  await expect(page.getByTestId('review-counts')).toHaveText('0 to review · 4 done');
  await expect(page.getByTestId('make-version')).toContainText('3 accepted changes');
  await expect(page.getByTestId('make-version')).not.toContainText('copies');

  // Make version 2 → the demo "rebuilds" → banner → Review version 2 → Check list
  await page.getByTestId('make-version').click();
  await expect(page.getByTestId('waiting')).toContainText('Waiting for version 2');
  const banner = page.locator('.notice').filter({ hasText: 'A new version is ready.' });
  await expect(banner).toBeVisible({ timeout: 10_000 });
  // The banner is now the next step, so Make version stops being the primary button.
  await expect(page.getByTestId('make-version')).not.toHaveClass(/primary/);
  await banner.getByRole('button', { name: 'Review version 2' }).click();
  await expect(page.getByTestId('doc-sub')).toHaveText(/^Version 2 · /);
  await expect(page.getByTestId('check-list')).toContainText('Changes you accepted: 3 found');
  await expect(announcer(page)).toHaveText('Reviewing version 2');
  // nothing has been sent in round 2, and round 1's toasts are gone
  await expect(page.getByTestId('waiting')).toHaveCount(0);
  await expect(page.getByTestId('doc-sub')).not.toContainText('waiting');
  await expect(page.locator('.toast')).toHaveCount(0);
});

test('zoom and page controls', async ({ page }) => {
  await openDemo(page);
  const zoom = page.locator('.capsule.zoom .val');
  const start = await zoom.textContent();
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await expect(zoom).not.toHaveText(start ?? '');
  await page.getByRole('button', { name: 'Actual size' }).click();
  await expect(zoom).toHaveText('100%');
  await page.keyboard.press('Meta+=');
  await expect(zoom).not.toHaveText('100%');
  await page.keyboard.press('Meta+0');
  await expect(zoom).toHaveText('100%');
  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(page.locator('.capsule [aria-label="Page 2 of 2"]')).toBeVisible();
  await page.getByRole('button', { name: 'Hide notes sidebar' }).click();
  await expect(page.locator('.sidebar')).toBeHidden();
  await page.getByRole('button', { name: 'Show notes sidebar' }).click();
  await expect(page.locator('.sidebar')).toBeVisible();
});

test('note text is shown as text, never as markup', async ({ page }) => {
  await openDemo(page);
  await addTypedNote(page, 0.4, 0.3, '<img src=x onerror=alert(1)> ‮gnp.exe');
  await expect(rows(page).first().locator('img')).toHaveCount(0);
  await expect(pin(page, 4)).toHaveAccessibleName(/<img src=x onerror=alert\(1\)>/);
});

test('drag to mark an area makes a box note; drag a pin to move it', async ({ page }) => {
  await openDemo(page);
  const box = (await page.locator('.hs-page').first().boundingBox())!;
  const at = (x: number, y: number) => [box.x + box.width * x, box.y + box.height * y] as const;
  await page.mouse.move(...at(0.15, 0.36));
  await page.mouse.down();
  await page.mouse.move(...at(0.3, 0.4), { steps: 5 });
  await page.mouse.move(...at(0.45, 0.44), { steps: 5 });
  await page.mouse.up();
  await expect(page.getByTestId('note-text')).toBeFocused();
  await page.keyboard.type('Make these three numbers bigger.');
  await page.keyboard.press('Enter');
  await expect(page.locator('.hs-page .box')).toHaveCount(1);
  await expect(rows(page)).toHaveCount(4);

  // drag pin 3's number a little to the left: same note, new spot (the number stays in the margin, the mark moves)
  await pin(page, 3).scrollIntoViewIfNeeded();
  const mark = (n: number) => pin(page, n).evaluate((el) => (el.closest('.note-pin')!.querySelector('.pin-mark') as HTMLElement).style.left);
  const p = (await pin(page, 3).boundingBox())!;
  const before = await mark(3);
  await page.mouse.move(p.x + p.width / 2, p.y + p.height / 2);
  await page.mouse.down();
  await page.mouse.move(p.x - 60, p.y + p.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect.poll(() => mark(3)).not.toBe(before);
  await expect(rows(page)).toHaveCount(4);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => mark(3)).toBe(before);
});

test('Make version with undecided changes asks first', async ({ page }) => {
  await openDemo(page);
  await sendAndWait(page);
  await page.keyboard.press('j');
  await page.keyboard.press('a');
  await page.getByTestId('make-version').click();
  const sheet = page.getByRole('dialog');
  await expect(sheet).toContainText('1 change is still undecided. It won\'t be in version 2. Its note moves to version 2 as an unsent note.');
  await sheet.getByRole('button', { name: 'Keep reviewing' }).click();
  await expect(sheet).toBeHidden();
  await expect(page.getByTestId('waiting')).toHaveCount(0);
  await page.getByTestId('make-version').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Make version 2' }).click();
  await expect(page.getByTestId('waiting')).toContainText('Waiting for version 2');
});

/** Makes the page think it runs on Windows or a Mac (the demo chooses its keys and links from navigator.platform). */
async function onPlatform(page: import('@playwright/test').Page, platform: 'Win32' | 'MacIntel'): Promise<void> {
  await page.addInitScript((p) => {
    Object.defineProperty(Navigator.prototype, 'platform', { get: () => p, configurable: true });
    Object.defineProperty(Navigator.prototype, 'userAgentData', { get: () => undefined, configurable: true });
  }, platform);
}

test('on Windows the demo offers the browser app and shows Ctrl keys', async ({ page }) => {
  await onPlatform(page, 'Win32');
  await openDemo(page);
  const strip = page.getByRole('note', { name: 'About this demo' });
  await expect(strip.getByRole('link', { name: 'Open in Edge or Chrome' })).toHaveAttribute('href', '../app/');
  await expect(strip.getByRole('link', { name: 'Download for Mac' })).toBeVisible();
  await expect(page.getByTestId('send').locator('kbd')).toHaveText('Ctrl+Enter');
  await expect(page.getByTestId('send')).toHaveAttribute('aria-keyshortcuts', 'Control+Enter');
  // Shift+N, as the label says (Ctrl+Shift+N is a private window in Chrome and Edge).
  await page.locator('body').focus();
  await page.keyboard.press('Shift+N');
  await expect(page.getByTestId('note-text')).toBeFocused();
});

test('on a Mac the demo is as in 1.0: ⌘ keys and only Download for Mac', async ({ page }) => {
  await onPlatform(page, 'MacIntel');
  await openDemo(page);
  const strip = page.getByRole('note', { name: 'About this demo' });
  await expect(strip.getByRole('link', { name: 'Download for Mac' })).toBeVisible();
  await expect(strip.getByRole('link', { name: 'Open in Edge or Chrome' })).toHaveCount(0);
  await expect(page.getByTestId('send').locator('kbd')).toHaveText('⌘↩');
});

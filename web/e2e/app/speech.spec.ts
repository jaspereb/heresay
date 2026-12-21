// SPEC-2 §4.11–§4.14, §5.7–§5.10 on the real BrowserHost with W-C's fake microphone and fake speech: the primer,
// words, playing a take back, silence, the microphone blocked, the speech download, no speech, speech that gives no
// words, and a take cut off when the page closed. No real microphone is ever opened.
import { test, expect } from '@playwright/test';
import { clickPage, list, notesFile, NOTES_DIR, openReview, recordNote, SPOT, waitForReview } from './helpers.ts';

const FAKE_WORDS = 'Please make this sentence shorter.';
const notices = (page: import('@playwright/test').Page) => page.getByTestId('notices');

test('primer, a take with words, and ▶ plays it back', async ({ page }) => {
  await openReview(page);
  await clickPage(page, SPOT.x, SPOT.y);
  const primer = page.getByRole('dialog', { name: 'Heresay uses the microphone' });
  await expect(primer.getByText('Heresay records your notes with the microphone. Speech becomes text on this computer.')).toBeVisible();
  await primer.getByRole('button', { name: 'Continue' }).click();
  await expect(page.locator('.rec-pill')).toBeVisible();
  await page.waitForTimeout(1200);
  await page.keyboard.press('Enter');
  const row = page.locator('.sb-list .row').first();
  await expect(row).toContainText(FAKE_WORDS);
  const play = row.getByRole('button', { name: 'Play (P)' });
  await expect(play).toHaveText(/^0:0[1-3]$/);
  await play.click();
  await expect(row.getByRole('button', { name: 'Stop' })).toBeVisible();
  await expect(row.getByRole('button', { name: 'Play (P)' })).toBeVisible({ timeout: 10_000 });
  // The second take needs no primer.
  await recordNote(page, 0.4, 0.33);
  await expect(page.locator('.sb-list .row')).toHaveCount(2);
});

test('silence: "Not hearing anything. Check your microphone."', async ({ page }) => {
  await openReview(page, { audio: { silent: true } });
  await clickPage(page, SPOT.x, SPOT.y);
  const primer = page.getByRole('dialog', { name: 'Heresay uses the microphone' });
  await primer.getByRole('button', { name: 'Continue' }).click();
  await expect(page.locator('.rec-pill')).toContainText('Not hearing anything. Check your microphone.', { timeout: 10_000 });
});

test('the microphone blocked: the long notice, no settings button', async ({ page }) => {
  await openReview(page, { audio: { denied: true } });
  await clickPage(page, SPOT.x, SPOT.y);
  const primer = page.getByRole('dialog', { name: 'Heresay uses the microphone' });
  if (await primer.isVisible()) await primer.getByRole('button', { name: 'Continue' }).click();
  const n = page.locator('.notice').filter({ hasText: 'The microphone is off for Heresay.' });
  await expect(n).toContainText('To turn it on, click the icon at the left of the address bar (or ⋯ › Site settings in the Heresay window) and allow the microphone.');
  await expect(n.getByRole('button', { name: /Settings/ })).toHaveCount(0);
  await expect(page.locator('[aria-live="assertive"]')).toContainText('Microphone blocked.');
});

test('the speech pack: Download, downloading, ready, then the waiting take gets its words', async ({ page }) => {
  await openReview(page, { speech: { status: 'needs-download', installMs: 500 } });
  const n = notices(page).locator('.notice').filter({ hasText: 'Speech needs a one-time download from your browser. Type for now, or download it.' });
  await expect(n).toBeVisible();
  await recordNote(page);
  // Waiting for the pack is not a failure: until the download starts, the take says its words come after it, or to
  // type them; the status says "Not sent", not the same words again.
  const failed = page.getByTestId('speech-failed');
  await expect(page.getByTestId('note-text')).toHaveAttribute('placeholder', 'Words appear after the speech download. Or type what you said.');
  await expect(page.locator('.sb-list .row').first().getByTestId('status')).toHaveText('Not sent');
  await expect(failed).toHaveCount(0);
  await n.getByRole('button', { name: 'Download' }).click();
  await expect(notices(page)).toContainText('Downloading speech… You can keep typing.');
  await expect(page.locator('.toast').filter({ hasText: 'Speech is ready.' })).toBeVisible();
  await expect(page.locator('.sb-list')).toContainText(FAKE_WORDS);
  await expect(failed).toHaveCount(0);
  await expect.poll(async () => (await notesFile(page)).notes[0]?.transcript.text).toBe(FAKE_WORDS);
});

test('no on-device speech: the notice, and the audio is kept', async ({ page }) => {
  await openReview(page, { speech: { status: 'unavailable' } });
  await expect(notices(page)).toContainText("Speech-to-text isn't available in this browser. Your audio is saved; type what you said.");
  await recordNote(page);
  await expect(page.getByTestId('speech-failed')).toBeVisible();
  await expect.poll(() => list(page, `${NOTES_DIR}/audio`)).toHaveLength(1);
});

test('speech that gives no words turns itself off after two takes', async ({ page }) => {
  await openReview(page, { speech: { transcript: '' } });
  await recordNote(page);
  await recordNote(page, 0.4, 0.33);
  await expect(notices(page)).toContainText("Speech isn't working in this browser right now. Your audio is saved; type what you said.");
});

test('a take cut off when the page closed comes back', async ({ page }) => {
  await openReview(page);
  const url = page.url();
  await clickPage(page, SPOT.x, SPOT.y);
  await page.getByRole('dialog', { name: 'Heresay uses the microphone' }).getByRole('button', { name: 'Continue' }).click();
  await expect(page.locator('.rec-pill')).toBeVisible();
  await page.waitForTimeout(2500);
  await page.goto('about:blank');
  await page.goto(url);
  await waitForReview(page);
  await expect(notices(page)).toContainText('Recovered a recording from last time, in note 1.', { timeout: 10_000 });
  await expect(page.locator('.sb-list .row')).toHaveCount(1);
  await expect(page.locator('.sb-list')).toContainText(FAKE_WORDS);
});

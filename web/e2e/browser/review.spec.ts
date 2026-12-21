// The review in the browser app (SPEC-2 §4.9–§4.20, §5.6–§5.13, §6.3) on the stub host.
import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { announcer, calls, clickPage, KEY, openReview, rows } from './helpers.ts';
import { browserApplyMessage, browserFixRequest, browserSendMessage } from '../../src/core/messages.ts';

const PDF = 'my-project/grants/riverbend-grant.pdf';
const FOLDER = 'my-project/grants/riverbend-grant.heresay';

/** The browser messages as PROTOCOL.md §11 writes them, filled in. */
function protocolText(which: 'Send to agent' | 'Make next version', fill: Record<string, string>): string {
  const doc = readFileSync(new URL('../../../protocol/PROTOCOL.md', import.meta.url), 'utf8');
  const at = doc.indexOf(`**${which}** copies (browser):`);
  const line = doc.slice(at).split('\n').find((l) => l.startsWith('> '));
  if (at < 0 || !line) throw new Error(`PROTOCOL.md: no browser "${which}" text`);
  return line.slice(2).replace(/\{\{(\w+)\}\}/g, (_, k: string) => fill[k] ?? `{{${k}}}`);
}

async function menu(page: Page, item: string): Promise<void> {
  await page.getByTestId('more').click();
  await page.getByRole('menuitem', { name: new RegExp(`^${item.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) }).click();
}

/** Sends, and waits for the demo agent's red ink. */
export async function sendAndGetChanges(page: Page): Promise<void> {
  await page.getByTestId('send').click();
  await expect(page.locator('.toast').filter({ hasText: 'replied' })).toBeVisible({ timeout: 10_000 });
  await page.locator('body').focus();
  await page.keyboard.press('j');
  await expect(page.getByTestId('red-label')).toHaveCount(1);
}

/** Chooses Claude Code in the Connect sheet, so Send goes straight to copying. */
async function chooseAgent(page: Page): Promise<void> {
  await page.evaluate(() => localStorage.setItem('heresay.agentChoice', JSON.stringify('code')));
}

test.describe('messages', () => {
  test('match PROTOCOL.md §11, with quoting', () => {
    const p = { pdfPath: PDF, folderPath: FOLDER, reviewId: 'h-r1verb3n' };
    const fill = { pdfPath: PDF, rootName: 'my-project', folderPath: FOLDER, reviewId: 'h-r1verb3n' };
    expect(browserSendMessage(p)).toBe(protocolText('Send to agent', fill));
    expect(browserApplyMessage(p)).toBe(protocolText('Make next version', fill));
    expect(browserFixRequest('round 2 is not this round')).toBe('Your agent.json has a mistake: round 2 is not this round. Read check.json in the notes folder and fix everything it lists.');
    const odd = browserSendMessage({ pdfPath: 'my "x"\\y/a\u2028b.pdf', folderPath: 'my "x"\\y/a b.heresay', reviewId: 'h-0000000a' });
    expect(odd).toContain('at "my \\"x\\"\\\\y/a b.pdf".');
    expect(odd).toContain('named "my \\"x\\"\\\\y"');
    expect(odd).not.toMatch(/[\u2028\n]/);
  });
});

test.describe('review window', () => {
  test('loads the PDF from bytes, shows Ctrl keys and no errors', async ({ page }) => {
    const w = await openReview(page);
    expect((await calls(page, 'pdfData')).map((c) => c.args[0])).toContain('current');
    await expect(page.getByTestId('send')).toContainText('Ctrl+Enter');
    await expect(page.getByTestId('send')).toHaveAttribute('aria-keyshortcuts', 'Control+Enter');
    await expect(page.getByRole('button', { name: 'Zoom in' })).toHaveAttribute('title', 'Zoom in (Ctrl++)');
    await expect(page.getByRole('button', { name: /notes sidebar/ })).toHaveAttribute('title', 'Toggle sidebar');
    await expect(page.getByText('Saved next to the PDF')).toBeVisible();
    expect(w.errors).toEqual([]);
    expect(w.offsite).toEqual([]);
  });

  test('the ⋯ menu lists the commands in order', async ({ page }) => {
    await openReview(page);
    const more = page.getByTestId('more');
    await expect(more).toHaveAccessibleName('More');
    await expect(more).toHaveAttribute('aria-haspopup', 'menu');
    await more.click();
    const items = page.getByRole('menuitem');
    await expect(items).toHaveText([
      /^Note on the whole document\s*Shift\+N$/, 'Copy change list', 'Connect your agent…', 'Where are my notes?',
      'Open another PDF…', 'Close review', 'Keyboard shortcuts', 'About Heresay',
    ]);
    await expect(items.nth(1)).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(items).toHaveCount(0);
    await expect(more).toBeFocused();
  });

  test('Where are my notes? names the folder and copies its path', async ({ page }) => {
    await openReview(page);
    await menu(page, 'Where are my notes?');
    const sheet = page.getByRole('dialog', { name: 'Where are my notes?' });
    await expect(sheet.getByText('Your notes are in my-project › grants › riverbend-grant.heresay, next to the PDF.')).toBeVisible();
    await sheet.getByRole('button', { name: 'Copy path' }).click();
    await expect.poll(async () => (await calls(page, 'copy')).map((c) => c.args[0])).toEqual([FOLDER]);
    await expect(announcer(page)).toContainText('Path copied');
    await expect(sheet.getByRole('button', { name: /Show in/ })).toHaveCount(0);
  });

  test('Keyboard shortcuts and About', async ({ page }) => {
    await openReview(page);
    await menu(page, 'Keyboard shortcuts');
    const keys = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
    await expect(keys.getByRole('row', { name: /Send to agent/ })).toContainText('Ctrl+Enter');
    await expect(keys.getByRole('row', { name: /Make next version/ })).toContainText('Ctrl+Shift+Enter');
    await expect(keys.getByRole('row', { name: /whole document/ })).toContainText('Shift+N');
    await expect(keys.getByRole('row', { name: /^Undo/ })).toContainText('Ctrl+Z');
    await expect(keys.getByRole('row', { name: /^Save the note/ }).locator('kbd')).toHaveText('Enter');
    await page.keyboard.press('Escape');
    await menu(page, 'About Heresay');
    const about = page.getByRole('dialog', { name: 'About Heresay' });
    await expect(about.getByText(/^Version \d/)).toBeVisible();
    await expect(about.getByRole('link', { name: 'Licences' })).toHaveAttribute('target', '_blank');
  });

  test('Open another PDF… and Close review', async ({ page }) => {
    await openReview(page);
    await menu(page, 'Open another PDF…');
    await expect.poll(async () => (await calls(page, 'newWindow')).length).toBe(1);
    await menu(page, 'Close review');
    await expect(page).toHaveURL(/\/app\/$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Heresay' })).toBeVisible();
  });

  test('Shift+N adds a note on the whole document; Ctrl+= zooms', async ({ page }) => {
    await openReview(page);
    await page.locator('body').focus();
    await page.keyboard.press('Shift+N');
    await expect(rows(page)).toHaveCount(4);
    // The browser app records it, as a pin would.
    await expect(page.locator('.rec-pill')).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(page.locator('.rec-pill')).toBeHidden();
    const zoom = page.locator('.val-btn');
    const before = await zoom.textContent();
    await page.keyboard.press('Control+Equal');
    await expect(zoom).not.toHaveText(before ?? '');
  });
});

test.describe('send and make next version', () => {
  test('the first Send opens Connect (browser tabs), then copies the PROTOCOL text and shows Message copied', async ({ page }) => {
    await openReview(page);
    await page.getByTestId('send').click();
    const connect = page.getByRole('dialog', { name: 'Connect your agent' });
    await expect(connect.getByRole('tab')).toHaveText(['Claude Code', 'Codex', 'Any agent that reads files']);
    await expect(connect.getByRole('tab', { name: 'Claude Code' })).toHaveAttribute('aria-selected', 'true');
    await expect(connect.getByText(/run\s*claude\s*\./)).toBeVisible();
    await expect(connect.getByText('On Windows, Claude Code works in PowerShell, Git Bash or WSL.', { exact: false })).toBeVisible();
    await connect.getByRole('tab', { name: 'Codex' }).click();
    await expect(connect.getByText('not yet tested')).toBeVisible();
    await connect.getByRole('tab', { name: 'Any agent that reads files' }).click();
    await expect(connect.getByText('No setup. Start your agent in the folder that holds the PDF', { exact: false })).toBeVisible();
    await expect(connect.getByText(/Claude Desktop|heresay-mcp|Add to/)).toHaveCount(0);
    await connect.getByRole('tab', { name: 'Claude Code' }).click();
    await connect.getByTestId('connect-done').click();

    const copied = page.getByRole('dialog', { name: 'Message copied' });
    await expect(copied.getByTestId('paste-instruction')).toHaveText('Paste it into your agent (Ctrl+V) and press Enter. Replies will appear here.');
    await expect(copied.getByTestId('where-tip')).toHaveText('If your agent asks where the PDF is: in File Explorer, select it and press Ctrl+Shift+C to copy its full path (on Windows 10, Shift + right-click › Copy as path).');
    const sent = (await calls(page, 'copy')).map((c) => c.args[0] as string);
    expect(sent).toEqual([protocolText('Send to agent', { pdfPath: PDF, rootName: 'my-project', folderPath: FOLDER, reviewId: 'h-r1verb3n' })]);
    expect(sent[0]).not.toMatch(/\/Users\/|[A-Z]:\\\\/);
    await copied.getByRole('button', { name: "Don't show again" }).click();
    await expect(copied).toBeHidden();
  });

  test('when the clipboard is refused, the message is shown selected', async ({ page }) => {
    await openReview(page, { copyFails: true });
    await chooseAgent(page);
    await page.reload();
    await expect(page.locator('.sb-list .row')).toHaveCount(3);
    await page.getByTestId('send').click();
    const sheet = page.getByRole('dialog', { name: 'Copy the message' });
    await expect(sheet.getByText("Heresay couldn't copy it for you. Press Ctrl+C to copy it, then paste it into your agent.")).toBeVisible();
    const field = sheet.getByTestId('copy-field');
    await expect(field).toBeFocused();
    await expect(field).toHaveAttribute('readonly', '');
    await expect(field).toHaveValue(/^I left voice notes in Heresay on the PDF at "my-project\/grants\/riverbend-grant\.pdf"/);
    const selected = await field.evaluate((t: HTMLTextAreaElement) => t.selectionEnd - t.selectionStart);
    expect(selected).toBe((await field.inputValue()).length);
  });

  test('Ctrl+Enter sends; with the sheet hidden a toast says Message copied', async ({ page }) => {
    await openReview(page);
    await page.evaluate(() => {
      localStorage.setItem('heresay.agentChoice', JSON.stringify('code'));
      localStorage.setItem('heresay.copiedSheetHidden', 'true');
    });
    await page.reload();
    await expect(rows(page)).toHaveCount(3);
    await page.locator('body').focus();
    await page.keyboard.press('Control+Enter');
    await expect(page.locator('.toast').filter({ hasText: 'Message copied' })).toBeVisible();
    expect((await calls(page, 'copy')).length).toBe(1);
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });
});

test.describe('make next version', () => {
  test('Ctrl+Shift+Enter copies the PROTOCOL apply text', async ({ page }) => {
    await openReview(page);
    await page.evaluate(() => {
      localStorage.setItem('heresay.agentChoice', JSON.stringify('code'));
      localStorage.setItem('heresay.copiedSheetHidden', 'true');
    });
    await page.reload();
    await expect(rows(page)).toHaveCount(3);
    await sendAndGetChanges(page);
    await page.locator('body').focus();
    await page.keyboard.press('Shift+A');
    await expect(page.getByTestId('make-version')).toBeEnabled();
    await expect(page.getByTestId('make-version')).toHaveAttribute('aria-keyshortcuts', 'Control+Shift+Enter');
    await page.keyboard.press('Control+Shift+Enter');
    await expect.poll(async () => (await calls(page, 'copy')).length).toBe(2);
    const last = (await calls(page, 'copy'))[1]?.args[0];
    expect(last).toBe(protocolText('Make next version', { pdfPath: PDF, rootName: 'my-project', folderPath: FOLDER, reviewId: 'h-r1verb3n' }));
  });

  test('Message copied after Make version says the version will appear; the replied toast goes on the first decision', async ({ page }) => {
    await openReview(page);
    await chooseAgent(page);
    await page.reload();
    await expect(rows(page)).toHaveCount(3);
    await page.getByTestId('send').click();
    await page.getByRole('dialog', { name: 'Message copied' }).getByRole('button', { name: 'OK' }).click();
    const replied = page.locator('.toast').filter({ hasText: 'replied' });
    await expect(replied).toBeVisible({ timeout: 10_000 });
    await page.locator('body').focus();
    await page.keyboard.press('j');
    await page.keyboard.press('a');
    await expect(replied).toHaveCount(0);
    await page.keyboard.press('Shift+A');
    await page.getByTestId('make-version').click();
    await expect(page.getByRole('dialog', { name: 'Message copied' }).getByTestId('paste-instruction'))
      .toHaveText('Paste it into your agent (Ctrl+V) and press Enter. Version 2 will appear here.');
  });

  test('at 800 px the sidebar fits, and J moves nothing sideways', async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 700 });
    await openReview(page);
    await chooseAgent(page);
    await page.evaluate(() => localStorage.setItem('heresay.copiedSheetHidden', 'true'));
    await page.reload();
    await expect(rows(page)).toHaveCount(3);
    await sendAndGetChanges(page);
    const sideways = () => page.evaluate(() => {
      const out: string[] = [];
      const sb = document.querySelector('.sidebar') as HTMLElement;
      if (sb.scrollWidth > sb.clientWidth + 1) out.push(`sidebar ${sb.scrollWidth} > ${sb.clientWidth}`);
      for (let el: Element | null = sb; el; el = el.parentElement) if (el.scrollLeft) out.push(`${el.className || el.tagName} scrollLeft ${el.scrollLeft}`);
      for (const el of document.querySelectorAll('.sidebar *')) {
        const r = el.getBoundingClientRect();
        if (r.width && r.right > window.innerWidth + 1) out.push(`${(el as HTMLElement).className} ends at ${Math.round(r.right)}`);
      }
      return out;
    });
    expect(await sideways()).toEqual([]);
    await page.keyboard.press('j');
    await page.keyboard.press('j');
    expect(await sideways()).toEqual([]);
  });
});

test.describe('recording and speech', () => {
  test('primer, recording, words', async ({ page }) => {
    await openReview(page, { firstRun: true });
    await clickPage(page, 0.3, 0.45);
    const primer = page.getByRole('dialog', { name: 'Heresay uses the microphone' });
    await expect(primer.getByText('Heresay records your notes with the microphone. Speech becomes text on this computer.')).toBeVisible();
    // Nothing records until Continue: the new note is a plain draft, not "● Recording 0:00".
    await expect(page.locator('.sb-list')).not.toContainText('Recording');
    expect((await calls(page, 'record')).length).toBe(0);
    await primer.getByRole('button', { name: 'Continue' }).click();
    await expect(page.locator('.rec-pill')).toBeVisible();
    // This computer's keys (a Windows keyboard here).
    await expect(page.locator('.rec-pill .keys')).toHaveText(/^Enter Save\s*Esc Cancel\s*or click the next spot$/);
    await page.waitForTimeout(300);
    await page.keyboard.press('Enter');
    await expect(page.locator('.sb-list')).toContainText('Change the closing date to 14 March.');
    expect((await calls(page, 'record')).length).toBe(1);
  });

  test('silence names no microphone, unless the browser gives its name', async ({ page }) => {
    await openReview(page, { silent: true });
    await clickPage(page, 0.3, 0.45);
    await expect(page.locator('.rec-pill')).toContainText('Not hearing anything. Check your microphone.', { timeout: 8000 });
  });

  test('the microphone blocked: the long notice, no settings button', async ({ page }) => {
    await openReview(page, { recordError: 'E_MIC_DENIED: blocked' });
    await clickPage(page, 0.3, 0.45);
    const n = page.locator('.notice').filter({ hasText: 'The microphone is off for Heresay.' });
    await expect(n).toContainText('To turn it on, click the icon at the left of the address bar (or ⋯ › Site settings in the Heresay window) and allow the microphone.');
    await expect(n.getByRole('button', { name: /Settings/ })).toHaveCount(0);
    await expect(page.locator('[aria-live="assertive"]')).toContainText('Microphone blocked.');
  });

  test('the speech pack: Download, downloading, ready, then the waiting notes get words', async ({ page }) => {
    await openReview(page, { speech: 'needs-download', transcript: null, speechInstallMs: 1500 });
    const n = page.locator('.notice').filter({ hasText: 'Speech needs a one-time download from your browser. Type for now, or download it.' });
    await expect(n).toBeVisible();
    expect(await calls(page, 'installSpeech')).toEqual([]);
    // A take before the pack arrives waits for it, not the failure line. Until the download starts the note says so,
    // and invites typing (the user may never download); the status doesn't say it again.
    await clickPage(page, 0.3, 0.45);
    await expect(page.locator('.rec-pill')).toBeVisible();
    await page.waitForTimeout(200);
    await page.keyboard.press('Enter');
    const after = 'Words appear after the speech download. Or type what you said.';
    const take = page.locator('.sb-list .row').filter({ has: page.getByRole('button', { name: /^Note 4, / }) });
    await expect(page.getByTestId('note-text')).toHaveAttribute('placeholder', after);
    await expect(take.getByTestId('status')).toHaveText('Not sent');
    await expect(page.getByTestId('speech-failed')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(take.locator('.row-text')).toHaveText(after);
    expect((await take.innerText()).split('Words appear after').length - 1).toBe(1);
    expect(await take.innerText()).not.toContain('Transcribing…');
    await page.evaluate(() => { if (window.stubConfig) window.stubConfig.transcript = 'Words after the download.'; });
    await n.getByRole('button', { name: 'Download' }).click();
    await expect(page.locator('.notice').filter({ hasText: 'Downloading speech… You can keep typing.' })).toBeVisible();
    // While it downloads: Transcribing… (SPEC-2 §4.10.4), once.
    await expect(take.locator('.row-text')).toHaveText('Transcribing…');
    await expect(take.getByTestId('status')).toHaveText('Not sent');
    await expect(page.locator('.toast').filter({ hasText: 'Speech is ready.' })).toBeVisible();
    await expect(page.locator('.sb-list')).toContainText('Words after the download.');
    await expect(page.getByTestId('speech-failed')).toHaveCount(0);
  });

  test('a download that ends with no speech: the waiting take invites typing', async ({ page }) => {
    await openReview(page, { speech: 'needs-download', transcript: null, speechInstall: 'unavailable' });
    await clickPage(page, 0.3, 0.45);
    await expect(page.locator('.rec-pill')).toBeVisible();
    await page.waitForTimeout(200);
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('note-text')).toHaveAttribute('placeholder', 'Words appear after the speech download. Or type what you said.');
    await page.locator('.notice').getByRole('button', { name: 'Download' }).click();
    await expect(page.getByTestId('speech-failed')).toContainText("Couldn't turn this recording into text. Type what you said.");
    await expect(page.getByTestId('note-text')).toHaveAttribute('placeholder', 'Type what should change');
    await expect(page.locator('.sb-list')).not.toContainText('Words appear after');
  });

  test('no on-device speech, and speech that gives no words', async ({ page }) => {
    await openReview(page, { speech: 'unavailable' });
    await expect(page.getByTestId('notices')).toContainText("Speech-to-text isn't available in this browser. Your audio is saved; type what you said.");
    await openReview(page, { noWords: true });
    await clickPage(page, 0.3, 0.45);
    await page.waitForTimeout(200);
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('notices')).toContainText("Speech isn't working in this browser right now. Your audio is saved; type what you said.");
  });

  test('▶ plays from a blob: URL the host gives', async ({ page }) => {
    await openReview(page);
    await clickPage(page, 0.3, 0.45);
    await page.waitForTimeout(200);
    await page.keyboard.press('Enter');
    await expect(page.locator('.sb-list')).toContainText('Change the closing date to 14 March.');
    await page.keyboard.press('p');
    await expect.poll(async () => (await calls(page, 'audioSrc')).length).toBe(1);
  });

  test('the microphone’s name loses Windows’ "Default - " and is quoted', async ({ page }) => {
    await openReview(page, { silent: true, device: 'Default - Microphone (Realtek(R) Audio)' });
    await clickPage(page, 0.3, 0.45);
    await expect(page.locator('.rec-pill')).toContainText('Not hearing anything. Check the microphone "Microphone (Realtek(R) Audio)".', { timeout: 8000 });
  });

  test('a take cut off when the page closed comes back', async ({ page }) => {
    await openReview(page, { recover: true });
    await expect(page.getByTestId('notices')).toContainText(/Recovered a recording from last time, in note \d+\./);
    await expect(rows(page).nth(2)).toContainText('Change the closing date to 14 March.');
  });
});

test.describe('the page and the folder', () => {
  test('closing with words not saved asks first (setDirty)', async ({ page }) => {
    await openReview(page);
    expect(await page.evaluate(() => window.stubDirty?.() ?? null)).toBe(false);
    await rows(page).first().getByTestId('row-main').click();
    const field = page.getByTestId('note-text');
    await field.click();
    await page.keyboard.type(' Half a thought');
    expect(await page.evaluate(() => window.stubDirty?.() ?? null)).toBe(true);
    await page.keyboard.press('Enter');
    await expect.poll(() => page.evaluate(() => window.stubDirty?.() ?? null)).toBe(false);
  });

  test('lost folder access: Allow, then the notes are saved', async ({ page }) => {
    await openReview(page, { writeError: 'E_NO_ACCESS: the browser took the folder away' });
    await page.locator('.sb-list .row').first().getByTestId('row-main').click();
    await page.getByTestId('note-text').fill('Wrong date. We start on the 14th.');
    await page.keyboard.press('Enter');
    const n = page.locator('.notice').filter({ hasText: 'Heresay lost access to the folder "my-project". Your notes are safe while this window stays open.' });
    await expect(n).toBeVisible({ timeout: 8000 });
    // The footer agrees with the toolbar.
    await expect(page.locator('.toolbar')).toContainText('Not saved');
    await expect(page.getByTestId('save-line')).toContainText('Not saved');
    await expect(page.getByTestId('save-line')).not.toContainText('Saved next to the PDF');
    await n.getByRole('button', { name: 'Allow' }).click();
    await expect(n).toBeHidden();
    await expect(announcer(page)).toContainText('Folder allowed.');
    expect((await calls(page, 'allow')).map((c) => c.args[0])).toEqual([KEY]);
  });

  test('a new version waits for Reload, and not while recording', async ({ page }) => {
    await openReview(page, { updateAfterMs: 50 });
    const n = page.locator('.notice').filter({ hasText: 'A new version of Heresay is ready.' });
    await expect(n).toBeVisible();
    await clickPage(page, 0.3, 0.45);
    await expect(page.locator('.rec-pill')).toBeVisible();
    await expect(n).toBeHidden();
    await page.keyboard.press('Enter');
    await expect(n).toBeVisible();
    await n.getByRole('button', { name: 'Reload' }).click();
    await expect.poll(async () => (await calls(page, 'applyUpdate')).length).toBe(1);
  });

  test('a PDF dropped on the review opens it here', async ({ page }) => {
    await openReview(page, { pick: { key: 'cccccccccccc', pdfName: 'plan.pdf', where: ['my-project'] } });
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array([37, 80, 68, 70])], 'plan.pdf', { type: 'application/pdf' }));
      document.body.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
      document.body.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    });
    await expect(page).toHaveURL(/\?r=cccccccccccc$/);
  });
});

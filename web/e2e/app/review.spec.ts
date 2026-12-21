// SPEC-2 §4.9–§4.17, §5.6–§5.13 on the real BrowserHost: record (fake microphone), Send with the PROTOCOL §11 text,
// the agent's reply arriving by polling, accept, Make next version, version 2; the clipboard refused; a broken reply
// file; the ⋯ menu; Where are my notes?; closing with words not saved.
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { browserApplyMessage, browserSendMessage } from '../../src/core/messages.ts';
import { clipboard, list, notesFile, NOTES_DIR, openReview, PDF_PATH, putPdf, read, recordNote, V2, write } from './helpers.ts';

const FAKE_WORDS = 'Please make this sentence shorter.';
const PDF = 'my-project/grants/review.pdf';
const FOLDER = 'my-project/grants/review.heresay';

/** The browser messages as PROTOCOL.md §11 writes them, filled in. */
function protocolText(which: 'Send to agent' | 'Make next version', fill: Record<string, string>): string {
  const doc = readFileSync(new URL('../../../protocol/PROTOCOL.md', import.meta.url), 'utf8');
  const at = doc.indexOf(`**${which}** copies (browser):`);
  const line = doc.slice(at).split('\n').find((l) => l.startsWith('> '));
  if (at < 0 || !line) throw new Error(`PROTOCOL.md: no browser "${which}" text`);
  return line.slice(2).replace(/\{\{(\w+)\}\}/g, (_, k: string) => fill[k] ?? `{{${k}}}`);
}

const agentFile = (o: Record<string, unknown>) => JSON.stringify({ format: 1, round: 1, agent: { name: 'Test agent' }, changes: [], messages: [], applied: {}, ...o });

test('record, Send, the agent replies, accept, Make next version, then version 2', async ({ page }) => {
  const w = await openReview(page);
  await recordNote(page);
  await expect(page.getByTestId('send')).toContainText('Ctrl+Enter');
  const rows = page.locator('.sb-list .row');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText(FAKE_WORDS);
  // The take's length comes from its durationMs (a WebM's own duration is NaN).
  await expect(rows.first().getByRole('button', { name: 'Play (P)' })).toHaveText(/^0:0[1-3]$/);
  await expect.poll(async () => (await notesFile(page)).notes[0]?.transcript.text).toBe(FAKE_WORDS);
  expect((await list(page, `${NOTES_DIR}/audio`)).some((f) => /\.(webm|ogg|m4a|mp4)$/.test(f))).toBe(true);

  // Send: Connect (browser tabs), then the PROTOCOL §11 text on the clipboard.
  await page.getByTestId('send').click();
  const connect = page.getByRole('dialog', { name: 'Connect your agent' });
  await expect(connect.getByRole('tab')).toHaveText(['Claude Code', 'Codex', 'Any agent that reads files']);
  await connect.getByTestId('connect-done').click();
  const copied = page.getByRole('dialog', { name: 'Message copied' });
  await expect(copied).toBeVisible();
  const reviewId = (await notesFile(page)).review.id;
  const fill = { pdfPath: PDF, rootName: 'my-project', folderPath: FOLDER, reviewId };
  expect(await clipboard(page)).toBe(protocolText('Send to agent', fill));
  expect(await clipboard(page)).toBe(browserSendMessage({ pdfPath: PDF, folderPath: FOLDER, reviewId }));
  await copied.getByRole('button', { name: 'OK' }).or(copied.getByRole('button', { name: 'Done' })).first().click();
  await expect.poll(async () => (await notesFile(page)).send?.seq).toBe(1);

  // The agent replies by writing agent.json; the host's poll picks it up.
  // A quote change, and a described one (nothing to search for in version 2).
  const box = { id: 'r1-c2', note: 1, rev: 1, page: 1, describe: 'Shade the stats boxes light green.', area: { x: 0.1, y: 0.6, w: 0.8, h: 0.1 } };
  await write(page, `${NOTES_DIR}/agent.json`, agentFile({
    changes: [{ id: 'r1-c1', note: 1, rev: 1, page: 1, quote: 'Construction starts on 12 March 2027', replacement: 'Construction starts on 14 March 2027', why: 'You said the 14th.' }, box],
    finished: { send: 1, summary: '2 changes' },
  }));
  await expect(page.locator('.toast').filter({ hasText: 'Test agent replied' })).toBeVisible({ timeout: 10_000 });
  await page.locator('body').focus();
  await page.keyboard.press('j');
  await expect(page.getByTestId('red-label')).toHaveCount(1);
  await page.keyboard.press('Shift+A');
  await expect(page.getByTestId('make-version')).toBeEnabled();
  await page.getByTestId('make-version').click();
  await expect.poll(() => clipboard(page)).toBe(protocolText('Make next version', fill));
  expect(await clipboard(page)).toBe(browserApplyMessage({ pdfPath: PDF, folderPath: FOLDER, reviewId }));
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await notesFile(page)).send?.seq).toBe(2);

  // The agent rebuilds the PDF and reports what it applied: Heresay offers version 2.
  await page.evaluate(async ([p, data]) => { await window.__test.write(p, Uint8Array.from(atob(data), (c) => c.charCodeAt(0))); }, [PDF_PATH, V2] as const);
  await write(page, `${NOTES_DIR}/agent.json`, agentFile({
    changes: [{ id: 'r1-c1', note: 1, rev: 1, page: 1, quote: 'Construction starts on 12 March 2027', replacement: 'Construction starts on 14 March 2027' }, box],
    finished: { send: 2, summary: '2 changes' }, applied: { 'r1-c1': { ok: true }, 'r1-c2': { ok: true } },
  }));
  await expect(page.getByTestId('notices').getByText('Version 2 is ready.')).toBeVisible({ timeout: 10_000 });
  await page.getByRole('button', { name: 'Review version 2' }).click();
  await expect(page.getByTestId('doc-sub')).toContainText('Version 2', { timeout: 10_000 });
  // The Check list counts the described change too, as one to check by eye.
  const check = page.getByTestId('check-list');
  await expect(check.locator('.check-head')).toHaveText('Changes you accepted: 1 found · 1 to check by eye');
  await check.locator('.check-head').click();
  await expect(check.getByTestId('check-by-eye')).toHaveText(/^Page 1: Shade the stats boxes light green\.\s*No text to look for: check it by eye$/);
  await expect.poll(() => list(page, `${NOTES_DIR}/history`)).toEqual(expect.arrayContaining([expect.stringMatching(/^round-1\/notes\.json$/)]));
  expect((await notesFile(page)).round.n).toBe(2);
  expect(w.errors).toEqual([]);
  expect(w.offsite).toEqual([]);
});

test('when the clipboard is refused, the message is shown selected', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', { value: () => Promise.reject(new DOMException('no', 'NotAllowedError')) });
    localStorage.setItem('heresay.app.agentChoice', JSON.stringify('code'));
  });
  await openReview(page);
  await recordNote(page);
  await page.getByTestId('send').click();
  const sheet = page.getByRole('dialog', { name: 'Copy the message' });
  await expect(sheet.getByText("Heresay couldn't copy it for you. Press Ctrl+C to copy it, then paste it into your agent.")).toBeVisible();
  const field = sheet.getByTestId('copy-field');
  await expect(field).toBeFocused();
  await expect(field).toHaveAttribute('readonly', '');
  await expect(field).toHaveValue(/^I left voice notes in Heresay on the PDF at "my-project\/grants\/review\.pdf"/);
  expect(await field.evaluate((t: HTMLTextAreaElement) => t.selectionEnd - t.selectionStart)).toBe((await field.inputValue()).length);
});

test('a broken reply file shows the browser fix request, and check.json lists the mistake', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('heresay.app.agentChoice', JSON.stringify('code')));
  await openReview(page);
  await recordNote(page);
  await page.getByTestId('send').click();
  await expect.poll(async () => (await notesFile(page)).send?.seq).toBe(1);
  await page.keyboard.press('Escape');
  await write(page, `${NOTES_DIR}/agent.json`, '{\n  "format": 1,\n  "round": 1,\n  "changes": [\n    {"id": "r1-c1",}\n  ]\n}');
  // The line number goes to the agent (check.json below), not into the user's notice.
  await expect(page.getByTestId('notices').getByText("Your agent's reply file has a mistake, so Heresay shows its last good version.", { exact: false })).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => read(page, `${NOTES_DIR}/check.json`), { timeout: 10_000 }).toContain('line 5');
  await page.getByRole('button', { name: 'Copy fix request' }).click();
  await expect.poll(() => clipboard(page)).toMatch(/^Your agent\.json has a mistake: line 5: .+\. Read check\.json in the notes folder and fix everything it lists\.$/);
});

test('the ⋯ menu: Where are my notes?, Keyboard shortcuts, About, Open another PDF…, a drop, Close review', async ({ page, context }) => {
  await openReview(page);
  const more = page.getByTestId('more');
  await more.click();
  await expect(page.getByRole('menuitem')).toHaveText([
    /^Note on the whole document\s*Shift\+N$/, 'Copy change list', 'Connect your agent…', 'Where are my notes?',
    'Open another PDF…', 'Close review', 'Keyboard shortcuts', 'About Heresay',
  ]);
  await page.getByRole('menuitem', { name: 'Where are my notes?' }).click();
  const where = page.getByRole('dialog', { name: 'Where are my notes?' });
  await expect(where.getByText('Your notes are in my-project › grants › review.heresay, next to the PDF.')).toBeVisible();
  await where.getByRole('button', { name: 'Copy path' }).click();
  await expect.poll(() => clipboard(page)).toBe(FOLDER);
  await page.keyboard.press('Escape');
  await expect(more).toBeFocused();

  await more.click();
  await page.getByRole('menuitem', { name: 'Keyboard shortcuts' }).click();
  await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' }).getByRole('row', { name: /Send to agent/ })).toContainText('Ctrl+Enter');
  await page.keyboard.press('Escape');
  await more.click();
  await page.getByRole('menuitem', { name: 'About Heresay' }).click();
  await expect(page.getByRole('dialog', { name: 'About Heresay' }).getByText(/^Version \d+\.\d+\.\d+/)).toBeVisible();
  await page.keyboard.press('Escape');

  // Open another PDF… opens a new window on the start screen.
  await more.click();
  const popup = context.waitForEvent('page');
  await page.getByRole('menuitem', { name: 'Open another PDF…' }).click();
  const second = await popup;
  await expect(second).toHaveURL(/\/app\/$/);
  await expect(second.getByRole('button', { name: 'Open a PDF…', exact: true })).toBeVisible();
  await second.close();

  // A PDF dropped on the review opens here; its folder is already allowed.
  await putPdf(page, 'projects/my-project/grants/other.pdf');
  await page.evaluate(() => window.__test.drop('projects/my-project/grants/other.pdf'));
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array([37, 80, 68, 70])], 'other.pdf', { type: 'application/pdf' }));
    for (const type of ['dragenter', 'dragover', 'drop']) document.body.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await expect(page.getByRole('toolbar', { name: 'Document' })).toContainText('other.pdf', { timeout: 10_000 });

  await more.click();
  await page.getByRole('menuitem', { name: 'Close review' }).click();
  await expect(page).toHaveURL(/\/app\/$/);
  await expect(page.getByRole('list', { name: 'Recent' }).getByRole('listitem')).toHaveCount(2);
});

test('closing with words not saved asks first', async ({ page }) => {
  await openReview(page);
  await recordNote(page);
  const field = page.getByTestId('note-text');
  if (!(await field.isVisible())) await page.locator('.sb-list .row').first().getByTestId('row-main').click();
  await field.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' Half a thought');
  let asked = false;
  page.on('dialog', (d) => { asked = d.type() === 'beforeunload'; void d.dismiss(); });
  await page.close({ runBeforeUnload: true });
  await expect.poll(() => asked).toBe(true);
});

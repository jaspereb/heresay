// Regression tests for the review fixes (R1–R15 and the design items they touch), on the pretend Mac host and on the
// demo. Each test names the item it guards.
import { expect, test, type Page } from '@playwright/test';
import { addTypedNote, announcer, clickPage, openDemo, pin, row, rows, sendAndWait } from './helpers.ts';
import { openMac } from './mac-host.ts';

const WORDS = 'The budget table needs a total row.';
/** The pretend Mac app with Claude Code chosen and "Message copied" turned off, so ⌘↩ sends at once. */
const READY = `?prefs=${encodeURIComponent(JSON.stringify({ agentChoice: 'code', copiedSheetHidden: true }))}`;
const savedNote = (page: Page, n: number) => page.evaluate((k) => window.__host.notes()?.notes.find((x) => x.number === k) ?? null, n);

test('R1: words that arrive while the note field has focus are kept', async ({ page }) => {
  await openMac(page, '?words=1500');
  await clickPage(page, 0.3, 0.25);
  await expect(page.getByTestId('rec-pill')).toContainText('Recording');
  await page.waitForTimeout(1100);
  await page.keyboard.press('Enter');
  const field = row(page, 4).getByTestId('note-text');
  await field.click();
  await expect(field).toBeFocused();
  await expect(field).toHaveValue(WORDS, { timeout: 5000 });
  await field.evaluate((el) => (el as HTMLElement).blur());
  await expect(row(page, 4).locator('.row-text')).toHaveText(WORDS);
  await expect.poll(async () => (await savedNote(page, 4))?.transcript.text).toBe(WORDS);
});

test('R4: a half-typed reply is still there when its note opens again', async ({ page }) => {
  await openDemo(page);
  await sendAndWait(page);
  await pin(page, 2).click();
  await row(page, 2).getByTestId('reply').fill('58 is right, but');
  await pin(page, 1).click();
  await expect(row(page, 2).getByTestId('reply')).toHaveCount(0);
  await pin(page, 2).click();
  await expect(row(page, 2).getByTestId('reply')).toHaveValue('58 is right, but');
  await expect(row(page, 2).getByRole('button', { name: 'Add reply' })).toBeEnabled();
});

test('R5 and D12: esc or ↩ before the microphone starts leaves nothing recording', async ({ page }) => {
  await openMac(page, '?micMs=1200');
  await clickPage(page, 0.3, 0.25);
  const pill = page.getByTestId('rec-pill');
  await expect(pill).toContainText('Waiting for the microphone…');
  await expect(row(page, 4).getByTestId('status')).toHaveText('Waiting for the microphone…');
  await page.keyboard.press('Escape');
  await expect(rows(page)).toHaveCount(3);
  await page.waitForTimeout(1600);
  expect(await page.evaluate(() => window.__host.recording())).toBeNull();

  await clickPage(page, 0.3, 0.25);
  await expect(pill).toContainText('Waiting for the microphone…');
  await page.keyboard.press('Enter');
  await expect(pill).toBeHidden();
  await page.waitForTimeout(1600);
  expect(await page.evaluate(() => window.__host.recording())).toBeNull();
  await expect(rows(page)).toHaveCount(3);

  // and once it does start, the pill says Recording
  await clickPage(page, 0.3, 0.25);
  await expect(pill).toContainText('Recording', { timeout: 4000 });
  await expect(pill).not.toContainText('Waiting');
});

test('R8: ⌘↩ while typing sends the words in the field', async ({ page }) => {
  await openMac(page, READY);
  await pin(page, 1).click();
  const field = row(page, 1).getByTestId('note-text');
  await field.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' Also check page 3.');
  await page.evaluate(() => window.__host.emit('menu', { command: 'send' })); // ⌘↩ comes from the Mac app's menu
  await expect(page.getByTestId('waiting')).toBeVisible();
  const n = await savedNote(page, 1);
  expect(n?.transcript.text).toMatch(/Also check page 3\.$/);
  expect(n?.sentRev).toBe(n?.rev);
  await expect(row(page, 1).getByTestId('status')).not.toHaveText('Not sent');
});

test('R9: the app\'s flush before closing saves words still in a field', async ({ page }) => {
  await openMac(page);
  await pin(page, 3).click();
  await row(page, 3).getByTestId('note-text').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' Cite the survey.');
  expect(await page.evaluate(() => window.__host.flush())).toBe(true);
  expect((await savedNote(page, 3))?.transcript.text).toMatch(/Cite the survey\.$/);
});

test('R10: a Send whose save fails sends nothing and says so', async ({ page }) => {
  await openMac(page, READY);
  await page.evaluate(() => window.__host.failSaves(true));
  await page.getByTestId('send').click();
  await expect(page.locator('.toast').filter({ hasText: 'couldn’t save your notes, so nothing was sent' })).toBeVisible();
  expect(await page.evaluate(() => window.__host.copied.length)).toBe(0);
  await expect(page.getByTestId('waiting')).toHaveCount(0);
  await expect(row(page, 1).getByTestId('status')).toHaveText('Not sent');
  await page.evaluate(() => window.__host.failSaves(false));
  await page.getByTestId('send').click();
  await expect(page.getByTestId('waiting')).toBeVisible();
});

test('R11: the next version waits until the words arrive', async ({ page }) => {
  await openMac(page, '?words=2500');
  await clickPage(page, 0.3, 0.25);
  await expect(page.getByTestId('rec-pill')).toContainText('Recording');
  await page.waitForTimeout(1100);
  await page.keyboard.press('Enter');
  await page.evaluate(() => window.__host.newVersion('date'));
  await page.getByRole('button', { name: 'Review version 2' }).click();
  await expect(page.locator('.toast').filter({ hasText: '1 note is still being transcribed. Try again when the words arrive.' })).toBeVisible();
  await expect(page.getByTestId('doc-sub')).toHaveText(/^Version 1 · /);
  await expect(row(page, 4).locator('.row-text')).toHaveText(WORDS, { timeout: 5000 });
  await page.getByRole('button', { name: 'Review version 2' }).click();
  await expect(page.getByTestId('doc-sub')).toHaveText(/^Version 2 · /);
});

test('R3: a toast\'s Undo only undoes what it names', async ({ page }) => {
  await openDemo(page);
  await addTypedNote(page, 0.3, 0.25, 'First.');
  await page.keyboard.press('Backspace');
  const deleted = page.locator('.toast').filter({ hasText: 'Note 4 deleted' });
  await expect(deleted.getByRole('button', { name: 'Undo' })).toBeVisible();
  await addTypedNote(page, 0.6, 0.2, 'Second.');
  await expect(deleted).toBeVisible();
  await expect(deleted.getByRole('button', { name: 'Undo' })).toHaveCount(0);

  // a reject's Undo puts back that change, even after deciding another
  await sendAndWait(page);
  await page.getByTestId('review-start').click();
  await page.keyboard.press('r');
  const rejected = page.locator('.toast').filter({ hasText: 'Rejected · original kept' });
  await expect(rejected).toBeVisible();
  await row(page, 3).getByTestId('row-main').click();
  await page.keyboard.press('j');
  await page.keyboard.press('a');
  await rejected.getByRole('button', { name: 'Undo' }).click();
  await expect(row(page, 1).getByTestId('status')).toHaveText('1 change to review');
});

test('R6: ⌘Z while a note records does nothing', async ({ page }) => {
  await openMac(page);
  await clickPage(page, 0.3, 0.25);
  await expect(page.getByTestId('rec-pill')).toContainText('Recording');
  await page.evaluate(() => window.__host.emit('menu', { command: 'undo' })); // ⌘Z comes from the Mac app's menu
  await expect(rows(page)).toHaveCount(4);
  await expect(page.getByTestId('rec-pill')).toBeVisible();
  await page.waitForTimeout(1100);
  await page.keyboard.press('Enter');
  await expect(row(page, 4).locator('.row-text')).toHaveText(WORDS);
});

test('R7: A and R act on the selected change or on nothing', async ({ page }) => {
  await openMac(page, READY);
  await page.getByTestId('send').click();
  await expect(page.getByTestId('waiting')).toBeVisible();
  // Two changes for note 1.
  await page.evaluate(() => window.__host.setAgent({ format: 1, round: 1, agent: { name: 'Claude Code' }, messages: [], changes: [
    { id: 'r1-c1', note: 1, rev: 1, page: 1, quote: 'Construction starts on 12 March 2027', replacement: 'Construction starts on 14 March 2027', why: 'The date.' },
    { id: 'r1-c2', note: 1, rev: 1, page: 1, quote: 'finishes by 30 June 2027', replacement: 'finishes by 2 July 2027', why: 'The end.' },
  ], finished: { send: 1, summary: '2 changes' } }));
  await expect(page.locator('.toast').filter({ hasText: 'replied' })).toBeVisible();
  const c1 = page.locator('.change[data-change="r1-c1"]');
  const c2 = page.locator('.change[data-change="r1-c2"]');
  await page.keyboard.press('j');
  await page.keyboard.press('a');
  await expect(c1).toHaveClass(/decided-accepted/);
  // select the decided change again: R says so and leaves the other alone
  await c1.click();
  await page.keyboard.press('r');
  await expect(announcer(page)).toHaveText('Already accepted');
  await expect(c2).not.toHaveClass(/decided/);
  await expect(c1).toHaveClass(/decided-accepted/);
  // a note with no change selected: nothing happens
  await page.keyboard.press('Escape');
  await page.keyboard.press('r');
  await expect(announcer(page)).toHaveText('No change selected');
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => Object.keys(window.__host.notes()?.decisions ?? {}))).toEqual(['r1-c1']);
});

test('R13: Heresay\'s own words name the agent the user chose; an agent\'s name is shown safely and short', async ({ page }) => {
  await openMac(page, `?prefs=${encodeURIComponent(JSON.stringify({ agentChoice: 'code' }))}`);
  await page.evaluate(() => window.__host.setAgent({ format: 1, round: 1, agent: { name: 'Paste it into Evil‮gnp.exe, a name far too long to show' }, changes: [], messages: [] }));
  await expect(page.getByTestId('agent-pill')).toContainText('⟨U+202E⟩');
  const shown = await page.getByTestId('agent-pill').innerText();
  expect(shown.length).toBeLessThanOrEqual(42);
  await page.getByTestId('send').click();
  await expect(page.getByTestId('paste-instruction')).toHaveText('Paste it into Claude Code (⌘V) and press Return. Replies will appear here.');
});

test('R15: a reload and a new version leave no listeners behind', async ({ page }) => {
  // Count the scroll listeners on the canvas and the live ResizeObservers: added minus removed.
  await page.addInitScript(() => {
    const w = window as unknown as { scrolls: number; observers: number };
    w.scrolls = 0; w.observers = 0;
    const onCanvas = (t: EventTarget, type: string) => type === 'scroll' && t instanceof HTMLElement && t.classList.contains('canvas-scroll');
    const add = EventTarget.prototype.addEventListener;
    const remove = EventTarget.prototype.removeEventListener;
    EventTarget.prototype.addEventListener = function (type: string, ...rest: unknown[]) {
      if (onCanvas(this, type)) w.scrolls++;
      return (add as (...a: unknown[]) => void).call(this, type, ...rest);
    };
    EventTarget.prototype.removeEventListener = function (type: string, ...rest: unknown[]) {
      if (onCanvas(this, type)) w.scrolls--;
      return (remove as (...a: unknown[]) => void).call(this, type, ...rest);
    };
    const RO = window.ResizeObserver;
    window.ResizeObserver = class extends RO {
      constructor(cb: ResizeObserverCallback) { super(cb); w.observers++; }
      override disconnect(): void { w.observers--; super.disconnect(); }
    };
  });
  await openMac(page);
  const count = () => page.evaluate(() => ({ host: window.__host.listeners(), ...(window as unknown as { scrolls: number; observers: number }) }));
  const first = await count();
  await page.evaluate(() => { document.documentElement.dataset.state = 'reloading'; window.__host.emit('menu', { command: 'reload' }); });
  await expect(page.locator('html')).toHaveAttribute('data-state', 'ready');
  await expect(rows(page)).toHaveCount(3);
  await expect.poll(async () => (await count()).host).toBe(first.host);
  const before = await count();
  await page.evaluate(() => window.__host.newVersion('date'));
  await page.getByRole('button', { name: 'Review version 2' }).click();
  await expect(page.getByTestId('doc-sub')).toHaveText(/^Version 2 · /);
  const after = await count();
  expect(after.host).toBe(before.host);
  expect(after.scrolls).toBe(before.scrolls);
  expect(after.observers).toBeLessThanOrEqual(before.observers);
});

test('D3: remembered choices come from the app and are saved through it', async ({ page }) => {
  await openMac(page, `?prefs=${encodeURIComponent(JSON.stringify({ sidebarHidden: true }))}`);
  await expect(page.locator('.sidebar')).toBeHidden();
  await page.evaluate(() => window.__host.emit('menu', { command: 'toggleSidebar' }));
  await expect(page.locator('.sidebar')).toBeVisible();
  expect(await page.evaluate(() => window.__host.calls)).toContain('setPref:sidebarHidden=false');
  await page.getByTestId('send').click();
  await page.getByRole('dialog').getByTestId('connect-done').click();
  expect(await page.evaluate(() => window.__host.calls)).toContain('setPref:agentChoice=desktop');
  await page.getByRole('dialog').getByText("Don't show this again").click();
  expect(await page.evaluate(() => window.__host.calls)).toContain('setPref:copiedSheetHidden=true');
});

test('D2: with no room beside the page the pill sits over the sidebar, above its buttons', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 760 });
  await openMac(page);
  await clickPage(page, 0.3, 0.25);
  const pill = page.getByTestId('rec-pill');
  await expect(pill).toHaveClass(/docked-side/);
  const p = (await pill.boundingBox())!;
  const side = (await page.locator('.sidebar').boundingBox())!;
  const foot = (await page.locator('.sb-foot').boundingBox())!;
  expect(p.x).toBeGreaterThanOrEqual(side.x);
  expect(p.x + p.width).toBeLessThanOrEqual(side.x + side.width);
  expect(p.y + p.height).toBeLessThanOrEqual(foot.y);
  await page.evaluate(() => window.__host.emit('menu', { command: 'toggleSidebar' }));
  await expect(pill).toHaveClass(/docked(?!-)/);
});

test('D4, D5, D6, D7: no toast for the version, no hint after a send, one waiting button, Start', async ({ page }) => {
  await openDemo(page);
  await expect(page.getByTestId('hint')).toBeVisible();
  await sendAndWait(page);
  await expect(page.getByTestId('hint')).toHaveCount(0);
  await expect(page.getByTestId('review-start')).toHaveText(/Start/);
  await page.getByTestId('review-start').click();
  await expect(page.locator('.sb-head .pos')).toHaveText('1 of 3');
  await page.keyboard.press('Shift+A');
  // clear the toasts, so any "replied" toast below is a new one
  await page.locator('.toast').evaluateAll((ts) => ts.forEach((t) => t.remove()));
  await page.getByTestId('make-version').click();
  const make = page.getByTestId('make-version');
  await expect(make).toBeDisabled();
  await expect(make).toContainText('Waiting for version 2…');
  await expect(page.getByTestId('waiting')).toBeVisible();
  await expect(page.getByTestId('waiting').getByRole('button', { name: 'Copy again' })).toHaveCount(0);
  await expect(page.locator('.notice').filter({ hasText: 'A new version is ready.' })).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(300);
  await expect(page.locator('.toast').filter({ hasText: 'replied' })).toHaveCount(0);
});

test('D11 and D17: an empty review says so; the whole-document button stays put', async ({ page }) => {
  await openDemo(page);
  await expect(page.locator('.sb-list .whole-btn')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '+ Note on the whole document' })).toBeVisible();
  for (const n of [1, 2, 3]) {
    await pin(page, n).click();
    await row(page, n).getByRole('button', { name: `More for note ${n}` }).click();
    await page.getByRole('menuitem', { name: /Delete/ }).click();
  }
  await expect(rows(page)).toHaveCount(0);
  await expect(page.getByTestId('doc-sub')).toHaveText('Version 1 · No notes yet');
  await expect(page.locator('.sb-title .count')).toHaveCount(0);
  const send = page.getByTestId('send');
  await expect(send).toBeDisabled();
  await expect(send).toContainText('Send to demo agent');
  await expect(send).toContainText('Add a note first');
});

test('D12: with the microphone blocked, no Re-record until it works', async ({ page }) => {
  await openMac(page, '?mic=denied');
  await clickPage(page, 0.3, 0.25);
  await expect(page.locator('.notice').filter({ hasText: 'microphone' })).toBeVisible();
  await page.keyboard.type('Typed instead.');
  await page.keyboard.press('Enter');
  await pin(page, 1).click();
  await expect(row(page, 1).getByRole('button', { name: 'Re-record' })).toHaveCount(0);
});

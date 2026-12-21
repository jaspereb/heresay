// SPEC-2 §10 on the real BrowserHost: the accessibility tree, where focus starts, the Tab order and the focus trap of
// the start screen and each new sheet; and Windows high contrast (forced-colors: active), screenshots included.
// Screenshots go to W_B_SHOTS when set (for a person to look at), else to the test's output folder.
import { test, expect, type Page } from '@playwright/test';
import { NOTES_DIR, openReview, openTestApp, PDF_PATH, putPdf, recordNote, tabOrder, waitForReview, write } from './helpers.ts';

/** Tab from the focused element `n` times and back to it: the sheet keeps focus inside. */
async function trapped(page: Page, n: number): Promise<void> {
  const order = await tabOrder(page, '.sheet', n + 1);
  expect(order.filter((x) => x === '(outside)')).toEqual([]);
  expect(order[n]).toBe(order[0]);
}

async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.W_B_SHOTS;
  await page.screenshot({ animations: 'disabled', path: dir ? `${dir}/real-${name}.png` : test.info().outputPath(`real-${name}.png`) });
}

test('start screen: tree and Tab order, with a recent review', async ({ page }) => {
  await openTestApp(page);
  await putPdf(page);
  await page.evaluate(([p]) => { window.__test.pdf(p); window.__test.folder('projects/my-project'); }, [PDF_PATH] as const);
  await page.getByRole('button', { name: 'Open a PDF…' }).click();
  await page.getByRole('button', { name: 'Choose folder…' }).click();
  await waitForReview(page);
  await page.goto('/app/');
  await expect(page.locator('main')).toMatchAriaSnapshot(`
    - main "Heresay":
      - heading "Heresay" [level=1]
      - button "Open a PDF…"
      - button "Open the sample"
      - region "Recent":
        - heading "Recent" [level=2]
        - list "Recent":
          - listitem:
            - button /review\\.pdf my-project › grants just now/
            - 'button "Remove from this list: review.pdf"'
      - paragraph: Heresay is a web page that runs on this computer. It never uploads anything. Your agent sees what you send it.
      - paragraph:
        - link "Licences"
        - link "Privacy"
  `);
  await page.keyboard.press('Tab');
  expect(await tabOrder(page, 'main', 6)).toEqual([
    'button:Open a PDF…', 'button:Open the sample', 'button:review.pdf my-project › grants just now',
    'button:Remove from this list: review.pdf', 'a:Licences', 'a:Privacy',
  ]);
});

test('folder sheet, the blocked-folder sheet and the sample sheet: tree, focus, trap, focus back', async ({ page }) => {
  await openTestApp(page);
  await putPdf(page);
  await page.evaluate(([p]) => { window.__test.pdf(p); window.__test.folder(null); }, [PDF_PATH] as const);
  const open = page.getByRole('button', { name: 'Open a PDF…' });
  await open.click();
  const sheet = page.getByRole('dialog');
  await expect(sheet).toMatchAriaSnapshot(`
    - dialog "Let Heresay use this PDF's folder":
      - heading "Let Heresay use this PDF's folder" [level=2]
      - paragraph: /^Heresay keeps your notes in a folder next to review\\.pdf/
      - paragraph: Heresay can only use folders you choose. You can remove access in your browser's site settings.
      - button "Cancel"
      - button "Choose folder…"
  `);
  await expect(sheet.getByRole('button', { name: 'Choose folder…' })).toBeFocused();
  await trapped(page, 2);
  await sheet.getByRole('button', { name: 'Choose folder…' }).click();
  await expect(sheet).toMatchAriaSnapshot(`
    - dialog "Did your browser say it can't use this folder?":
      - heading "Did your browser say it can't use this folder?" [level=2]
      - paragraph: /^Chrome and Edge don't let websites use some folders/
      - button "Cancel"
      - button "Open a PDF…"
      - button "Choose folder…"
  `);
  await trapped(page, 3);
  await page.keyboard.press('Escape');
  await expect(open).toBeFocused();

  const sample = page.getByRole('button', { name: 'Open the sample' });
  await sample.click();
  await expect(page.getByRole('dialog')).toMatchAriaSnapshot(`
    - dialog "Open the sample":
      - heading "Open the sample" [level=2]
      - paragraph: /^The sample is a 2-page grant application/
      - button "Cancel"
      - button "Choose folder…"
  `);
  await expect(page.getByRole('button', { name: 'Choose folder…' })).toBeFocused();
  await trapped(page, 2);
  await page.keyboard.press('Escape');
  await expect(sample).toBeFocused();
});

test('review: the ⋯ menu by keyboard, Where are my notes?, Message copied', async ({ page }) => {
  await openReview(page);
  const more = page.getByTestId('more');
  await more.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menu', { name: 'More' })).toMatchAriaSnapshot(`
    - menu "More":
      - menuitem /Note on the whole document/
      - menuitem "Copy change list" [disabled]
      - separator
      - menuitem "Connect your agent…"
      - menuitem "Where are my notes?"
      - separator
      - menuitem "Open another PDF…"
      - menuitem "Close review"
      - separator
      - menuitem "Keyboard shortcuts"
      - menuitem "About Heresay"
  `);
  await expect(page.getByRole('menuitem').first()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: 'Where are my notes?' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toMatchAriaSnapshot(`
    - dialog "Where are my notes?":
      - heading "Where are my notes?" [level=2]
      - paragraph: Your notes are in my-project › grants › review.heresay, next to the PDF.
      - button "Copy path"
      - button "Done"
  `);
  await expect(page.getByRole('button', { name: 'Done' })).toBeFocused();
  await trapped(page, 2);
  await page.keyboard.press('Escape');
  await expect(more).toBeFocused();

  await recordNote(page);
  await page.getByTestId('send').click();
  await page.getByRole('dialog', { name: 'Connect your agent' }).getByTestId('connect-done').click();
  const copied = page.getByRole('dialog', { name: 'Message copied' });
  await expect(copied).toMatchAriaSnapshot(`
    - dialog "Message copied":
      - heading "Message copied" [level=2]
      - paragraph: Paste it into your agent (Ctrl+V) and press Enter. Replies will appear here.
      - paragraph: "If your agent asks where the PDF is: in File Explorer, select it and press Ctrl+Shift+C to copy its full path (on Windows 10, Shift + right-click › Copy as path)."
      - button "Don't show again"
      - button "OK"
  `);
  await expect(copied.getByRole('button', { name: 'OK' })).toBeFocused();
  await trapped(page, 2);
});

test.describe('forced colours', () => {
  test.use({ colorScheme: 'light', reducedMotion: 'reduce' });

  test('start screen, folder sheet, and a review with red ink', async ({ page }) => {
    await page.emulateMedia({ forcedColors: 'active' });
    await page.addInitScript(() => {
      localStorage.setItem('heresay.app.agentChoice', JSON.stringify('code'));
      localStorage.setItem('heresay.app.copiedSheetHidden', 'true');
    });
    await openTestApp(page);
    await shot(page, 'forced-start');
    await putPdf(page);
    await page.evaluate(([p]) => { window.__test.pdf(p); window.__test.folder('projects/my-project'); }, [PDF_PATH] as const);
    await page.getByRole('button', { name: 'Open a PDF…' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await shot(page, 'forced-folder-sheet');
    await page.getByRole('button', { name: 'Choose folder…' }).click();
    await waitForReview(page);
    await recordNote(page);
    await page.getByTestId('send').click();
    await expect(page.locator('.toast').filter({ hasText: 'Message copied' })).toBeVisible();
    await write(page, `${NOTES_DIR}/agent.json`, JSON.stringify({
      format: 1, round: 1, agent: { name: 'Test agent' }, messages: [], applied: {}, finished: { send: 1, summary: '1 change' },
      changes: [{ id: 'r1-c1', note: 1, rev: 1, page: 1, quote: 'Construction starts on 12 March 2027', replacement: 'Construction starts on 14 March 2027' }],
    }));
    await expect(page.locator('.toast').filter({ hasText: 'Test agent replied' })).toBeVisible({ timeout: 10_000 });
    await page.locator('body').focus();
    await page.keyboard.press('j');
    const label = page.getByTestId('red-label');
    await expect(label.locator('.kind-label')).toHaveText('Replace');
    expect(await label.locator('.ins').evaluate((el) => getComputedStyle(el).textDecorationLine)).toContain('underline');
    expect(parseFloat(await page.locator('.hs-page .pin .body').first().evaluate((el) => getComputedStyle(el).outlineWidth))).toBeGreaterThanOrEqual(2);
    // Accept and reject use the theme's button colour, not green and red.
    for (const b of await label.getByRole('button').all()) expect(await b.evaluate((el) => getComputedStyle(el).color)).toBe(await page.evaluate(() => { const t = document.createElement('button'); t.style.color = 'ButtonText'; document.body.append(t); const c = getComputedStyle(t).color; t.remove(); return c; }));
    await page.waitForTimeout(300);
    await shot(page, 'forced-red-ink');
  });
});

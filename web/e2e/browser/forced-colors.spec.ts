// Windows high contrast (SPEC-2 §10), emulated with forced-colors: active. Pins and boxes get system colours and an
// outline; red ink keeps its meaning without colour (struck through, underlined, a "Replace"/"Delete"/"Insert" label).
// Screenshots go to W_B_SHOTS when set (for a person to look at), else to the test's output folder.
import { test, expect, type Page } from '@playwright/test';
import { KEY, openApp, openReview } from './helpers.ts';

async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.W_B_SHOTS;
  await page.screenshot({ animations: 'disabled', path: dir ? `${dir}/forced-${name}.png` : test.info().outputPath(`forced-${name}.png`) });
}

async function redInk(page: Page): Promise<void> {
  await page.evaluate(() => {
    localStorage.setItem('heresay.agentChoice', JSON.stringify('code'));
    localStorage.setItem('heresay.copiedSheetHidden', 'true');
  });
  await page.reload();
  await expect(page.locator('.sb-list .row')).toHaveCount(3);
  await page.getByTestId('send').click();
  await expect(page.locator('.toast').filter({ hasText: 'replied' })).toBeVisible({ timeout: 10_000 });
  await page.locator('body').focus();
  await page.keyboard.press('j');
  await expect(page.getByTestId('red-label')).toHaveCount(1);
}

test.describe('forced colours', () => {
  test.use({ colorScheme: 'light', reducedMotion: 'reduce' });

  test('red ink carries its meaning without colour', async ({ page }) => {
    await page.emulateMedia({ forcedColors: 'active' });
    await openReview(page);
    const pinBody = page.locator('.hs-page .pin .body').first();
    // 2px, or 3px on the selected pin.
    expect(parseFloat(await pinBody.evaluate((el) => getComputedStyle(el).outlineWidth))).toBeGreaterThanOrEqual(2);
    await shot(page, 'review');
    await redInk(page);
    const label = page.getByTestId('red-label');
    await expect(label.locator('.kind-label')).toBeVisible();
    await expect(label.locator('.kind-label')).toHaveText(/^(Replace|Delete|Insert)$/);
    expect(await label.locator('.ins').evaluate((el) => getComputedStyle(el).textDecorationLine)).toContain('underline');
    const strike = page.locator('.strike').first();
    if (await strike.count()) {
      expect(await strike.evaluate((el) => getComputedStyle(el, '::after').backgroundColor)).not.toBe('rgba(0, 0, 0, 0)');
    }
    await shot(page, 'red-ink');
    await page.getByTestId('more').click();
    await expect(page.getByRole('menu')).toBeVisible();
    await shot(page, 'menu');
  });

  test('without forced colours the kind label stays hidden', async ({ page }) => {
    await openReview(page);
    await redInk(page);
    await expect(page.getByTestId('red-label').locator('.kind-label')).toBeHidden();
  });

  test('start screen, folder sheet and allow card', async ({ page }) => {
    await page.emulateMedia({ forcedColors: 'active' });
    await openApp(page, {
      needs: { [KEY]: 'folder' }, installable: true, support: { tested: false },
      recent: [{ key: 'bbbbbbbbbbbb', pdfName: 'budget.pdf', where: ['my-project', 'money'], lastOpened: Date.now() - 86_400_000, state: 'allow' }],
    });
    await shot(page, 'start');
    await page.getByRole('button', { name: 'Open a PDF…' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.waitForTimeout(150);
    // A sheet has a border of its own, so it stands apart without its shadow.
    expect(await page.locator('.sheet').evaluate((el) => getComputedStyle(el).borderTopStyle)).toBe('solid');
    await shot(page, 'folder-sheet');
  });
});

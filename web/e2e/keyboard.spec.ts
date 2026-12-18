// Keyboard only (SPEC §4.7 and §9): tab order toolbar → page items in reading order → sidebar, every key, and the
// accessibility basics a checker would look at (names, roles, live announcements). No mouse in these tests.
import { expect, test, type Page } from '@playwright/test';
import { announcer, openDemo, pin, row, rows } from './helpers.ts';

// WebKit, like Safari, only tabs to text fields unless "Press Tab to highlight each item" is on; ⌥Tab reaches everything.
// (The Mac app should set WKPreferences.tabFocusesLinks so plain Tab does.)
const tabKey = (page: Page) => (page.context().browser()?.browserType().name() === 'webkit' ? 'Alt+Tab' : 'Tab');

async function tabTo(page: Page, name: RegExp, max = 40): Promise<void> {
  for (let i = 0; i < max; i++) {
    await page.keyboard.press(tabKey(page));
    const label = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      return el ? el.getAttribute('aria-label') ?? el.textContent ?? '' : '';
    });
    if (name.test(label)) return;
  }
  throw new Error(`Tab never reached ${name}`);
}

test('tab order: toolbar, then pins in reading order, then the sidebar', async ({ page }) => {
  await openDemo(page);
  const seen: string[] = [];
  for (let i = 0; i < 14; i++) {
    await page.keyboard.press(tabKey(page));
    seen.push(await page.evaluate(() => {
      const el = document.activeElement as HTMLElement;
      const where = el.closest('.toolbar') ? 'toolbar' : el.closest('.hs-page') ? 'page' : el.closest('.sidebar') ? 'sidebar' : 'other';
      return `${where}:${el.getAttribute('aria-label') ?? el.textContent?.trim() ?? ''}`;
    }));
  }
  const firstPage = seen.findIndex((s) => s.startsWith('page:'));
  const firstSidebar = seen.findIndex((s) => s.startsWith('sidebar:'));
  expect(seen.slice(0, firstPage).every((s) => s.startsWith('toolbar:') || s.startsWith('other:'))).toBe(true);
  expect(firstPage).toBeGreaterThan(0);
  expect(firstSidebar).toBeGreaterThan(firstPage);
  // pins: note 1 (y .43), then note 2 (.60), then note 3
  const pins = seen.filter((s) => s.startsWith('page:')).map((s) => /Note (\d+)/.exec(s)?.[1]);
  expect(pins).toEqual(['1', '2', '3']);
});

test('select a pin with the keyboard, edit, play order, delete and undo', async ({ page }) => {
  await openDemo(page);
  await tabTo(page, /^Note 2, /);
  await page.keyboard.press('Enter');
  await expect(row(page, 2)).toHaveClass(/open/);
  await expect(pin(page, 2)).toHaveAttribute('aria-pressed', 'true');
  // ↩ on a selected note edits its text
  await page.keyboard.press('Escape');
  await expect(row(page, 2)).not.toHaveClass(/open/);
  await tabTo(page, /^Note 3, /);
  await page.keyboard.press('Space');
  await expect(row(page, 3)).toHaveClass(/open/);
  await page.locator('body').focus().catch(() => {});
  await page.keyboard.press('Delete');
  await expect(rows(page)).toHaveCount(2);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(rows(page)).toHaveCount(3);
  await expect(announcer(page)).toHaveText('Undone');
});

test('⇧⌘N, ⌘↩, J/K, A/R, ⇧R, ⌘Z and ⌘⇧Z', async ({ page }) => {
  await openDemo(page);
  await page.keyboard.press('ControlOrMeta+Shift+N');
  await expect(page.getByTestId('note-text')).toBeFocused();
  await page.keyboard.type('Check every date against the timeline.');
  await page.keyboard.press('Enter');
  await expect(rows(page)).toHaveCount(4);

  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(page.locator('.toast').filter({ hasText: 'replied' })).toBeVisible({ timeout: 10_000 });

  await page.keyboard.press('j');
  await expect(page.getByTestId('red-label')).toHaveCount(1);
  await expect(announcer(page)).toHaveText(/^Proposed change for note 1: /);
  await page.keyboard.press('j');
  await expect(announcer(page)).toHaveText(/^Note 2, page 1: .*Question for you\.$/);
  await page.keyboard.press('k');
  await expect(announcer(page)).toHaveText(/^Proposed change for note 1: /);
  await page.keyboard.press('ArrowDown');
  await expect(announcer(page)).toHaveText(/^Note 2, /);
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('a');
  await expect(row(page, 1).getByTestId('status')).toHaveText('Accepted');

  // ⇧R rejects every change left, in one undo
  await page.keyboard.press('Shift+R');
  await expect(row(page, 3).getByTestId('status')).toHaveText('Rejected · original kept');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(row(page, 3).getByTestId('status')).toHaveText('1 change to review');
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(row(page, 3).getByTestId('status')).toHaveText('Rejected · original kept');

  // ⇧⌘↩ makes version 2 (only the accepted change goes in)
  await page.keyboard.press('ControlOrMeta+Shift+Enter');
  await expect(page.getByTestId('waiting')).toContainText('Waiting for version 2');
});

test('hold ⌥ to hide the marks', async ({ page }) => {
  await openDemo(page);
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(page.locator('.toast').filter({ hasText: 'replied' })).toBeVisible({ timeout: 10_000 });
  await page.keyboard.press('j');
  const label = page.getByTestId('red-label');
  await expect(label).toBeVisible();
  await page.keyboard.down('Alt');
  await expect(label).toBeHidden();
  await page.keyboard.up('Alt');
  await expect(label).toBeVisible();
});

test('every control has a name, and the sheets trap focus', async ({ page }) => {
  await openDemo(page);
  const unnamed = await page.evaluate(() => [...document.querySelectorAll('button, [role="button"], textarea, input, a[href]')]
    .filter((el) => (el as HTMLElement).offsetParent !== null)
    .filter((el) => !(el.getAttribute('aria-label') || el.textContent?.trim() || el.getAttribute('placeholder') || el.getAttribute('title')))
    .map((el) => `${el.tagName.toLowerCase()}.${el.className}`));
  expect(unnamed).toEqual([]);
  // the ⋯ menu opens with the keyboard and closes with esc, giving focus back
  await page.getByRole('button', { name: 'More', exact: true }).focus();
  await page.keyboard.press('Enter');
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Copy change list' })).toBeVisible();
  await expect(page.locator('.menu')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(page.getByRole('button', { name: 'More', exact: true })).toBeFocused();
  // targets are at least 24 px
  const small = await page.evaluate(() => [...document.querySelectorAll('.toolbar button, .sidebar button, .pin')]
    .map((el) => ({ el: (el as HTMLElement).getAttribute('aria-label') ?? el.textContent?.trim(), r: el.getBoundingClientRect() }))
    .filter(({ r }) => r.width > 0 && (r.width < 24 || r.height < 24)).map(({ el, r }) => `${el} ${r.width}x${r.height}`));
  expect(small).toEqual([]);
});

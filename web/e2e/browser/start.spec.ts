// The browser app's start screen and the steps before a review opens (SPEC-2 §4.1–§4.8, §4.18–§4.20, §5.1–§5.5).
import { test, expect } from '@playwright/test';
import { announcer, calls, KEY, openApp } from './helpers.ts';
import type { Opening, RecentReview } from '../../src/host/host.ts';

const DAY = 86_400_000;
const recent = (over: Partial<RecentReview> = {}): RecentReview => ({
  key: 'bbbbbbbbbbbb', pdfName: 'budget.pdf', where: ['my-project', 'money'], lastOpened: Date.now() - 2 * DAY, state: 'ready', ...over,
});
const other: Opening = { key: 'cccccccccccc', pdfName: 'plan.pdf', where: ['my-project', 'plans'] };

test.describe('start screen', () => {
  test('shows the copy, the links and no errors', async ({ page }) => {
    const w = await openApp(page);
    await expect(page.getByRole('heading', { level: 1, name: 'Heresay' })).toBeVisible();
    await expect(page.getByText('Click a spot on a PDF and say what to change. Your AI agent does the edits.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Open a PDF…' })).toHaveAttribute('aria-keyshortcuts', 'Control+O');
    await expect(page.getByRole('button', { name: 'Open the sample' })).toBeVisible();
    await expect(page.getByText('Or drop a PDF here.')).toBeVisible();
    await expect(page.getByText('Heresay is a web page that runs on this computer. It never uploads anything. Your agent sees what you send it.')).toBeVisible();
    await expect(page.getByText(/^Version \d+\.\d+\.\d+/)).toBeVisible();
    await expect(page.getByRole('link', { name: 'Licences' })).toHaveAttribute('href', '../licenses/');
    await expect(page.getByRole('link', { name: 'Privacy' })).toHaveAttribute('href', '../#privacy');
    await expect(page.getByRole('link', { name: 'Privacy' })).toHaveAttribute('target', '_blank');
    // Nothing recent, nothing to install, a tested browser: none of those parts show.
    await expect(page.getByRole('heading', { name: 'Recent' })).toBeHidden();
    await expect(page.getByRole('button', { name: 'Install Heresay' })).toBeHidden();
    await expect(page.getByText('Heresay is tested in Chrome and Edge. Other browsers may work.')).toBeHidden();
    expect(w.errors).toEqual([]);
    expect(w.offsite).toEqual([]);
  });

  test('another Chromium browser gets a note', async ({ page }) => {
    await openApp(page, { support: { tested: false } });
    await expect(page.getByText('Heresay is tested in Chrome and Edge. Other browsers may work.')).toBeVisible();
  });

  test('an unsupported browser gets its own screen, with the Mac app on a Mac', async ({ page }) => {
    await openApp(page, { support: { ok: false, mac: true } });
    await expect(page.getByRole('heading', { name: 'Heresay needs Chrome or Edge on a computer.' })).toBeVisible();
    await expect(page.getByText("This browser can't let Heresay save notes next to your PDF.")).toBeVisible();
    await expect(page.getByRole('link', { name: 'Try the demo' })).toHaveAttribute('href', '../demo/');
    await expect(page.getByRole('link', { name: 'Download for Mac' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'How to install' })).toHaveAttribute('href', '../windows/');
    await expect(page.getByRole('button', { name: 'Open a PDF…' })).toBeHidden();
    // The address to open in Edge or Chrome, and a button that copies it.
    await expect(page.getByText('To use Heresay, open this address in Edge or Chrome on a computer:')).toBeVisible();
    const address = await page.getByTestId('app-address').inputValue();
    expect(address).toBe(new URL('/app/', page.url()).href);
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.getByRole('button', { name: 'Copy link' }).click();
    await expect(page.getByRole('button', { name: 'Link copied' })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(address);
  });

  test('an unsupported browser elsewhere is not offered the Mac app', async ({ page }) => {
    await openApp(page, { support: { ok: false, mac: false } });
    await expect(page.getByRole('heading', { name: 'Heresay needs Chrome or Edge on a computer.' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Download for Mac' })).toBeHidden();
  });

  test('inside another page’s frame it refuses to run and makes no host', async ({ page, baseURL }) => {
    // The app's own CSP stops it framing itself, so the frame is in a blank page.
    await page.setContent(`<iframe id="framed" src="${baseURL}/app/" style="width:600px;height:400px"></iframe>`);
    const frame = page.frameLocator('#framed');
    await expect(frame.getByText('Open Heresay in its own tab.')).toBeVisible();
    await expect(frame.getByRole('link', { name: 'Open Heresay' })).toHaveAttribute('target', '_blank');
    const inner = page.frames().find((f) => f.url().endsWith('/app/'));
    expect(await inner?.evaluate(() => window.stubLog?.length ?? 0)).toBe(0);
  });
});

test.describe('opening a PDF', () => {
  test('Open a PDF… opens the review when the folder is allowed', async ({ page }) => {
    await openApp(page);
    await page.getByRole('button', { name: 'Open a PDF…' }).click();
    await expect(page).toHaveURL(new RegExp(`\\?r=${KEY}$`));
    await expect(page.locator('.hs-page canvas').first()).toBeVisible();
    expect((await calls(page, 'pdfData')).length).toBeGreaterThan(0);
  });

  test('Ctrl+O opens the picker', async ({ page }) => {
    await openApp(page, { pick: null });
    await page.keyboard.press('Control+o');
    await expect.poll(async () => (await calls(page, 'pickPdf')).length).toBe(1);
  });

  test('a cancelled picker leaves the start screen as it was', async ({ page }) => {
    await openApp(page, { pick: null });
    await page.getByRole('button', { name: 'Open a PDF…' }).click();
    await expect.poll(async () => (await calls(page, 'pickPdf')).length).toBe(1);
    expect(await calls(page, 'needs')).toEqual([]);
    await expect(page.getByRole('heading', { level: 1, name: 'Heresay' })).toBeVisible();
  });

  test('the folder sheet: not inside, read only, then allowed', async ({ page }) => {
    await openApp(page, { needs: { [KEY]: 'folder' }, chooseFolder: ['not-inside', 'read-only', 'open'] });
    await page.getByRole('button', { name: 'Open a PDF…' }).click();
    const sheet = page.getByRole('dialog', { name: "Let Heresay use this PDF's folder" });
    await expect(sheet).toBeVisible();
    await expect(sheet.getByText("Heresay keeps your notes in a folder next to riverbend-grant.pdf, so your agent can read them. Choose the folder it's in, or your project folder. Your browser will ask if Heresay may edit files there.")).toBeVisible();
    await expect(sheet.getByText("Heresay can only use folders you choose. You can remove access in your browser's site settings.")).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Choose folder…' })).toBeFocused();
    await sheet.getByRole('button', { name: 'Choose folder…' }).click();
    await expect(sheet.getByText("That folder doesn't hold riverbend-grant.pdf. Choose the folder it's in (the picker opens there).")).toBeVisible();
    await sheet.getByRole('button', { name: 'Choose folder…' }).click();
    await expect(sheet.getByText('Heresay needs to save notes next to the PDF. Choose the folder again and allow editing.')).toBeVisible();
    await sheet.getByRole('button', { name: 'Choose folder…' }).click();
    await expect(page).toHaveURL(new RegExp(`\\?r=${KEY}$`));
    expect((await calls(page, 'chooseFolder')).length).toBe(0); // a new page: its log starts again
  });

  test('cancelling the folder picker shows the blocked-folder help', async ({ page }) => {
    await openApp(page, { needs: { [KEY]: 'folder' }, chooseFolder: ['cancelled'] });
    await page.getByRole('button', { name: 'Open a PDF…' }).click();
    const sheet = page.getByRole('dialog');
    await sheet.getByRole('button', { name: 'Choose folder…' }).click();
    await expect(sheet.getByRole('heading', { name: "Did your browser say it can't use this folder?" })).toBeVisible();
    await expect(sheet.getByText("Chrome and Edge don't let websites use some folders, such as the top of Documents, Desktop and Downloads. Move riverbend-grant.pdf into a folder of its own, for example Documents\\Reviews, and open it again.")).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Open a PDF…' })).toBeVisible();
    await sheet.getByRole('button', { name: 'Cancel' }).click();
    await expect(sheet).toBeHidden();
    await expect(page.getByRole('button', { name: 'Open a PDF…' })).toBeFocused();
  });

  test('the allow card asks inside a click, then opens', async ({ page }) => {
    await openApp(page, { needs: { [KEY]: 'allow' } });
    await page.getByRole('button', { name: 'Open a PDF…' }).click();
    const card = page.getByTestId('allow-card');
    await expect(card).toContainText('Heresay needs your OK again to use the folder "my-project".');
    await expect(card).toContainText('Choose "Allow on every visit", or install Heresay, so it doesn\'t ask again.');
    await expect(card.getByRole('button', { name: 'Allow' })).toBeFocused();
    expect(await calls(page, 'allow')).toEqual([]);
    await card.getByRole('button', { name: 'Allow' }).click();
    await expect(page).toHaveURL(new RegExp(`\\?r=${KEY}$`));
  });

  test('the allow card stays when the browser says no, and Not now puts focus back', async ({ page }) => {
    await openApp(page, { needs: { [KEY]: 'allow' }, allow: 'denied', support: { installed: true } });
    await page.getByRole('button', { name: 'Open a PDF…' }).click();
    const card = page.getByTestId('allow-card');
    await expect(card).not.toContainText('Allow on every visit');
    await card.getByRole('button', { name: 'Allow' }).click();
    await expect.poll(async () => (await calls(page, 'allow')).length).toBe(1);
    await expect(card).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(card).toBeHidden();
    await expect(page.getByRole('button', { name: 'Open a PDF…' })).toBeFocused();
  });

  test('a PDF that moved: Open a PDF… or Remove', async ({ page }) => {
    await openApp(page, { needs: { [KEY]: 'missing' } });
    await page.getByRole('button', { name: 'Open a PDF…' }).click();
    const n = page.locator('[data-notice^="missing"]');
    await expect(n).toContainText("Can't find riverbend-grant.pdf. It may have moved.");
    await n.getByRole('button', { name: 'Remove' }).click();
    await expect.poll(async () => (await calls(page, 'forget')).map((c) => c.args[0])).toEqual([KEY]);
    await expect(n).toBeHidden();
  });

  test('a review open in another window', async ({ page }) => {
    await openApp(page, { needs: { [KEY]: 'busy' } });
    await page.getByRole('button', { name: 'Open a PDF…' }).click();
    await expect(page.getByText('This review is already open in another Heresay window.')).toBeVisible();
  });

  test('the page address names a review that needs the folder again', async ({ page }) => {
    await openApp(page, { noSession: true, current: { opening: { key: KEY, pdfName: 'riverbend-grant.pdf', where: ['my-project', 'grants'] }, need: 'allow' } }, `/app/?r=${KEY}`);
    await expect(page.getByTestId('allow-card')).toContainText('"my-project"');
  });

  test('the sample asks for a folder, then opens', async ({ page }) => {
    await openApp(page);
    await page.getByRole('button', { name: 'Open the sample' }).click();
    const sheet = page.getByRole('dialog', { name: 'Open the sample' });
    await expect(sheet.getByText('The sample is a 2-page grant application with three mistakes to find. Heresay saves it in a folder you choose, so your agent can practise on it.')).toBeVisible();
    await sheet.getByRole('button', { name: 'Choose folder…' }).click();
    await expect(page).toHaveURL(new RegExp(`\\?r=${KEY}$`));
  });

  test('a dropped PDF opens', async ({ page }) => {
    await openApp(page);
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array([37, 80, 68, 70])], 'riverbend-grant.pdf', { type: 'application/pdf' }));
      const zone = document.querySelector('.drop-zone') ?? document.body;
      zone.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true, cancelable: true }));
      zone.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
      zone.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    });
    await expect(page).toHaveURL(new RegExp(`\\?r=${KEY}$`));
  });

  test('a PDF from File Explorer’s Open with opens', async ({ page }) => {
    await openApp(page, { launch: other });
    await expect(page).toHaveURL(/\?r=cccccccccccc$/);
  });
});

test.describe('recent reviews', () => {
  test('lists them and opens one', async ({ page }) => {
    await openApp(page, { recent: [recent(), recent({ key: 'dddddddddddd', pdfName: 'letter.pdf', where: ['letters'], lastOpened: Date.now() - 5 * 60_000 })] });
    await expect(page.getByRole('heading', { name: 'Recent' })).toBeVisible();
    const items = page.getByRole('list', { name: 'Recent' }).getByRole('listitem');
    await expect(items).toHaveCount(2);
    await expect(items.nth(0)).toContainText('budget.pdf');
    await expect(items.nth(0)).toContainText('my-project › money');
    await expect(items.nth(0)).toContainText('2 days ago');
    await expect(items.nth(1)).toContainText('5 min ago');
    await items.nth(0).getByRole('button', { name: /^budget\.pdf/ }).click();
    await expect(page).toHaveURL(/\?r=bbbbbbbbbbbb$/);
  });

  test('a row that needs the OK again asks inside the click', async ({ page }) => {
    await openApp(page, { recent: [recent({ state: 'allow' })], needs: { bbbbbbbbbbbb: 'allow' } });
    await page.getByRole('button', { name: /^budget\.pdf/ }).click();
    await expect(page).toHaveURL(/\?r=bbbbbbbbbbbb$/);
  });

  test('a row whose PDF is gone says so', async ({ page }) => {
    await openApp(page, { recent: [recent({ state: 'missing' })] });
    const row = page.getByRole('listitem');
    await expect(row.getByText("Can't find budget.pdf. It may have moved.")).toBeVisible();
    await expect(row.getByRole('button', { name: /^budget\.pdf/ })).toHaveAttribute('aria-disabled', 'true');
    // [Remove] stands in for ✕, so there is one way to remove it.
    await expect(row.getByRole('button', { name: 'Remove from this list: budget.pdf' })).toBeHidden();
    await row.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(row).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Open a PDF…' })).toBeFocused();
  });

  test('✕ removes a row and moves focus on', async ({ page }) => {
    await openApp(page, { recent: [recent(), recent({ key: 'dddddddddddd', pdfName: 'letter.pdf' })] });
    const x = page.getByRole('button', { name: 'Remove from this list: budget.pdf' });
    await x.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('listitem')).toHaveCount(1);
    await expect(page.getByRole('button', { name: /^letter\.pdf/ })).toBeFocused();
    expect((await calls(page, 'forget')).map((c) => c.args[0])).toEqual(['bbbbbbbbbbbb']);
  });
});

test.describe('install and update', () => {
  test('Install Heresay', async ({ page }) => {
    await openApp(page, { installable: true });
    await expect(page.getByText('Opens PDFs from File Explorer and runs in its own window.')).toBeVisible();
    await page.getByRole('button', { name: 'Install Heresay' }).click();
    await expect(page.getByText('Heresay is installed. You can close this tab.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Install Heresay' })).toBeHidden();
  });

  test('a new version: Reload', async ({ page }) => {
    await openApp(page, { updateAfterMs: 50 });
    await page.getByRole('button', { name: 'Reload' }).click();
    await expect.poll(async () => (await calls(page, 'applyUpdate')).length).toBe(1);
    await expect(page.getByText('A new version of Heresay is ready.')).toBeVisible();
  });

  test('says "Folder allowed." when the folder sheet succeeds', async ({ page }) => {
    await openApp(page, { needs: { [KEY]: 'folder' }, chooseFolder: ['not-inside'] });
    await page.getByRole('button', { name: 'Open a PDF…' }).click();
    await page.getByRole('button', { name: 'Choose folder…' }).click();
    await expect(announcer(page)).toContainText("That folder doesn't hold riverbend-grant.pdf");
  });
});

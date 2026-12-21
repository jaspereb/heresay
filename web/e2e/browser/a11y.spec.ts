// The browser app's new screens and sheets for screen readers and the keyboard (SPEC-2 §10): their accessibility tree,
// where focus starts, the order Tab visits, and that focus stays inside a sheet and comes back when it closes.
import { test, expect, type Page } from '@playwright/test';
import { KEY, openApp, openReview, tabOrder } from './helpers.ts';
import type { RecentReview } from '../../src/host/host.ts';

const recent: RecentReview = { key: 'bbbbbbbbbbbb', pdfName: 'budget.pdf', where: ['my-project', 'money'], lastOpened: Date.now() - 86_400_000, state: 'ready' };

/** Tab from the focused element `n` times and back to it: the sheet keeps focus inside. */
async function trapped(page: Page, n: number): Promise<void> {
  const order = await tabOrder(page, '.sheet', n + 1);
  expect(order.filter((x) => x === '(outside)')).toEqual([]);
  expect(order[n]).toBe(order[0]);
}

test.describe('start screen', () => {
  test('tree and Tab order', async ({ page }) => {
    await openApp(page, { recent: [recent], installable: true });
    await expect(page.locator('main')).toMatchAriaSnapshot(`
      - main "Heresay":
        - heading "Heresay" [level=1]
        - button "Open a PDF…"
        - button "Open the sample"
        - button "Install Heresay"
        - region "Recent":
          - heading "Recent" [level=2]
          - list "Recent":
            - listitem:
              - button /budget\\.pdf my-project › money yesterday/
              - 'button "Remove from this list: budget.pdf"'
        - paragraph: Heresay is a web page that runs on this computer. It never uploads anything. Your agent sees what you send it.
        - paragraph:
          - link "Licences"
          - link "Privacy"
    `);
    await page.keyboard.press('Tab');
    expect(await tabOrder(page, 'main', 7)).toEqual([
      'button:Open a PDF…', 'button:Open the sample', 'button:Install Heresay', 'button:budget.pdf my-project › money yesterday',
      'button:Remove from this list: budget.pdf', 'a:Licences', 'a:Privacy',
    ]);
  });

  for (const colorScheme of ['light', 'dark'] as const) {
    test(`grey text keeps 4.5:1 (${colorScheme})`, async ({ page }) => {
      await page.emulateMedia({ colorScheme });
      await openApp(page, { recent: [recent], installable: true });
      const ratios = await page.evaluate(() => {
        const rgb = (c: string) => (c.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
        const lum = (c: string) => {
          const [r, g, b] = rgb(c).map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
          return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
        };
        const bg = getComputedStyle(document.querySelector('.start')!).backgroundColor;
        const out: Record<string, number> = {};
        for (const sel of ['.start-foot p', '.tagline', '.install-line', '.recent h2']) {
          const [a, b] = [lum(getComputedStyle(document.querySelector(sel)!).color), lum(bg)].sort((x, y) => y - x);
          out[sel] = Math.round(((a! + 0.05) / (b! + 0.05)) * 100) / 100;
        }
        return out;
      });
      for (const [sel, r] of Object.entries(ratios)) expect(r, sel).toBeGreaterThanOrEqual(4.5);
    });
  }

  test('unsupported screen', async ({ page }) => {
    await openApp(page, { support: { ok: false, mac: true } });
    await expect(page.locator('main')).toMatchAriaSnapshot(`
      - main "Heresay needs Chrome or Edge on a computer.":
        - heading "Heresay needs Chrome or Edge on a computer." [level=1]
        - paragraph: This browser can't let Heresay save notes next to your PDF.
        - link "Try the demo"
        - link "Download for Mac"
        - link "How to install"
        - paragraph: "To use Heresay, open this address in Edge or Chrome on a computer:"
        - textbox "Heresay’s address"
        - button "Copy link"
    `);
    await expect(page.getByTestId('app-address')).toHaveValue(/\/app\/$/);
    // No underlines on the button-links (finding: they looked like plain links).
    expect(await page.locator('main a.btn').evaluateAll((as) => as.map((a) => getComputedStyle(a).textDecorationLine))).toEqual(['none', 'none', 'none']);
  });

  test('framed screen', async ({ page, baseURL }) => {
    await page.setContent(`<iframe id="framed" title="framed" src="${baseURL}/app/" style="width:600px;height:400px"></iframe>`);
    await expect(page.frameLocator('#framed').locator('main')).toMatchAriaSnapshot(`
      - main "Heresay":
        - paragraph: Open Heresay in its own tab.
        - link "Open Heresay"
    `);
  });

  test('folder sheet, then the blocked-folder sheet', async ({ page }) => {
    await openApp(page, { needs: { [KEY]: 'folder' }, chooseFolder: ['cancelled'] });
    const open = page.getByRole('button', { name: 'Open a PDF…' });
    await open.click();
    const sheet = page.getByRole('dialog');
    await expect(sheet).toMatchAriaSnapshot(`
      - dialog "Let Heresay use this PDF's folder":
        - heading "Let Heresay use this PDF's folder" [level=2]
        - paragraph: /^Heresay keeps your notes in a folder next to riverbend-grant\\.pdf/
        - paragraph: Heresay can only use folders you choose. You can remove access in your browser's site settings.
        - button "Cancel"
        - button "Choose folder…"
    `, { children: 'equal' } as never);
    await expect(sheet).toHaveAttribute('aria-describedby', 'folder-body');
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
    await expect(sheet.getByRole('button', { name: 'Choose folder…' })).toBeFocused();
    await trapped(page, 3);
    await page.keyboard.press('Escape');
    await expect(open).toBeFocused();
  });

  test('sample sheet', async ({ page }) => {
    await openApp(page);
    const sampleBtn = page.getByRole('button', { name: 'Open the sample' });
    await sampleBtn.click();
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
    await expect(sampleBtn).toBeFocused();
  });

  test('allow card', async ({ page }) => {
    await openApp(page, { needs: { [KEY]: 'allow' } });
    await page.getByRole('button', { name: 'Open a PDF…' }).click();
    const card = page.getByTestId('allow-card');
    await expect(card).toMatchAriaSnapshot(`
      - group "Heresay needs your OK again to use the folder \\"my-project\\".":
        - button "Allow"
        - button "Not now"
    `);
    await expect(card.getByRole('button', { name: 'Allow' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(card.getByRole('button', { name: 'Not now' })).toBeFocused();
  });
});

test.describe('review', () => {
  test('⋯ menu: tree, arrow keys, Esc back to the button', async ({ page }) => {
    await openReview(page);
    const more = page.getByTestId('more');
    await more.focus();
    await page.keyboard.press('Enter');
    const menu = page.getByRole('menu', { name: 'More' });
    await expect(menu).toMatchAriaSnapshot(`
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
    await expect(page.getByRole('menuitem', { name: 'Connect your agent…' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(more).toBeFocused();
  });

  test('Where are my notes?, Keyboard shortcuts and About', async ({ page }) => {
    await openReview(page);
    const more = page.getByTestId('more');
    const open = async (item: string) => { await more.click(); await page.getByRole('menuitem', { name: item }).click(); };

    await open('Where are my notes?');
    await expect(page.getByRole('dialog')).toMatchAriaSnapshot(`
      - dialog "Where are my notes?":
        - heading "Where are my notes?" [level=2]
        - paragraph: Your notes are in my-project › grants › riverbend-grant.heresay, next to the PDF.
        - button "Copy path"
        - button "Done"
    `);
    await expect(page.getByRole('button', { name: 'Done' })).toBeFocused();
    await trapped(page, 2);
    await page.keyboard.press('Escape');
    await expect(more).toBeFocused();

    await open('Keyboard shortcuts');
    await expect(page.getByRole('dialog')).toMatchAriaSnapshot(`
      - dialog "Keyboard shortcuts":
        - heading "Keyboard shortcuts" [level=2]
        - table:
          - rowgroup:
            - row /Send to agent Ctrl\\+Enter/
            - row /Make next version Ctrl\\+Shift\\+Enter/
        - button "Done"
    `);
    await expect(page.getByRole('button', { name: 'Done' })).toBeFocused();
    await page.keyboard.press('Escape');

    await open('About Heresay');
    await expect(page.getByRole('dialog')).toMatchAriaSnapshot(`
      - dialog "About Heresay":
        - heading "Heresay" [level=2]
        - paragraph: /^Version \\d/
        - link "Website"
        - link "Licences"
        - link "Privacy"
        - button "Done"
    `);
    await trapped(page, 4);
  });

  test('Connect sheet (browser): tabs with arrow keys', async ({ page }) => {
    await openReview(page);
    await page.getByTestId('more').click();
    await page.getByRole('menuitem', { name: 'Connect your agent…' }).click();
    const sheet = page.getByRole('dialog', { name: 'Connect your agent' });
    await expect(sheet).toMatchAriaSnapshot(`
      - dialog "Connect your agent":
        - tablist "Agents":
          - tab "Claude Code" [selected]
          - tab "Codex"
          - tab "Any agent that reads files"
        - tabpanel "Claude Code":
          - list:
            - listitem:
              - paragraph: /run claude\\.$/
              - paragraph: /^To open one, right-click the folder in File Explorer and choose Open in Terminal\\./
            - listitem:
              - paragraph: Press Send to agent and paste the message.
          - paragraph: /^On Windows, Claude Code works in PowerShell, Git Bash or WSL\\./
        - button "Done"
    `);
    await sheet.getByRole('tab', { name: 'Claude Code' }).focus();
    await page.keyboard.press('ArrowRight');
    await expect(sheet.getByRole('tab', { name: 'Codex' })).toBeFocused();
    await expect(sheet.getByRole('tabpanel')).toMatchAriaSnapshot(`
      - tabpanel "Codex":
        - list:
          - listitem:
            - paragraph: /run codex\\.\\s*not yet tested/
          - listitem:
            - paragraph: /Press Send to agent/
    `);
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await expect(sheet.getByRole('tab', { name: 'Claude Code' })).toBeFocused();
  });

  test('Message copied, and Copy the message', async ({ page }) => {
    await openReview(page);
    await page.evaluate(() => localStorage.setItem('heresay.agentChoice', JSON.stringify('code')));
    await page.reload();
    await expect(page.locator('.sb-list .row')).toHaveCount(3);
    await page.getByTestId('send').click();
    const sheet = page.getByRole('dialog', { name: 'Message copied' });
    await expect(sheet).toMatchAriaSnapshot(`
      - dialog "Message copied":
        - heading "Message copied" [level=2]
        - paragraph: Paste it into your agent (Ctrl+V) and press Enter. Replies will appear here.
        - paragraph: /^If your agent asks where the PDF is. in File Explorer/
        - button "Don't show again"
        - button "OK"
    `);
    await expect(sheet.getByRole('button', { name: 'OK' })).toBeFocused();
    await trapped(page, 2);
    await page.keyboard.press('Enter');
    await expect(sheet).toBeHidden();
  });

  test('Copy the message: the field is read only and named', async ({ page }) => {
    await openReview(page, { copyFails: true });
    await page.evaluate(() => localStorage.setItem('heresay.agentChoice', JSON.stringify('code')));
    await page.reload();
    await expect(page.locator('.sb-list .row')).toHaveCount(3);
    await page.getByTestId('send').click();
    await expect(page.getByRole('dialog')).toMatchAriaSnapshot(`
      - dialog "Copy the message":
        - heading "Copy the message" [level=2]
        - paragraph: Heresay couldn't copy it for you. Press Ctrl+C to copy it, then paste it into your agent.
        - textbox "Message for your agent"
        - button "Done"
    `);
    await trapped(page, 2);
  });

  test('notices are read out: speech download and mic blocked', async ({ page }) => {
    await openReview(page, { speech: 'needs-download', recordError: 'E_MIC_DENIED: blocked' });
    await expect(page.getByTestId('notices')).toMatchAriaSnapshot(`
      - status:
        - text: Speech needs a one-time download from your browser. Type for now, or download it.
        - button "Download"
    `);
  });
});

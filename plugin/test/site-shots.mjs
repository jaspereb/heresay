// Takes the website's pictures of Heresay (site/assets/claude-light.jpg and claude-dark.jpg): the review screen with
// the sample, a change waiting in red and an answer from Claude. It plays Claude's part over HTTP, as test/e2e.mjs does.
// Run: node test/site-shots.mjs [server] [folder]   (defaults: the live server, ../site/assets). Needs Google Chrome.
// Pictures at twice the size: site isolation is off so that the review screen's frame is drawn at that scale too.
import { chromium } from '@playwright/test';
import { readFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const SERVER = process.argv[2] ?? 'https://heresay.heresay-plugin.workers.dev';
const here = fileURLToPath(new URL('.', import.meta.url));
const OUT = process.argv[3] ?? `${here}../../site/assets`;
await mkdir(OUT, { recursive: true });
const LOCAL = /^http:\/\/(127\.0\.0\.1|localhost)/.test(SERVER);

async function tool(name, args) {
  const r = await fetch(`${SERVER}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  const j = (await r.json()).result;
  if (j.isError) throw new Error(`${name}: ${j.content.map((c) => c.text).join(' ')}`);
  return j;
}

const browser = await chromium.launch({
  channel: 'chrome', headless: true,
  args: ['--disable-site-isolation-trials', ...(LOCAL ? ['--disable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWebSockets,BlockInsecurePrivateNetworkRequests'] : [])],
});
try {
  for (const theme of ['light', 'dark']) {
    // The stand-in host, filling the window, in the side pane (full screen) the way Claude shows Heresay.
    const hostHtml = (await readFile(`${here}host.html`, 'utf8'))
      .replace('width:900px;height:700px', 'width:100vw;height:100vh')
      .replace("theme: 'light', displayMode: 'inline'", `theme: '${theme}', displayMode: 'fullscreen'`);
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, colorScheme: theme });
    await page.route(`${SERVER}/__test-host**`, (route) => route.fulfill({ contentType: 'text/html', body: hostHtml }));
    await page.goto(`${SERVER}/__test-host?server=${encodeURIComponent(SERVER)}`);
    await page.waitForFunction(() => window.__host?.ready === true, null, { timeout: 15000 });
    const reviewId = await page.evaluate(() => window.__host.reviewId);
    const view = page.frameLocator('#view');
    const frame = page.frames()[1];
    await view.locator('#linkText').filter({ hasText: 'Live' }).waitFor({ timeout: 15000 });
    await view.locator('#sampleBtn').click();
    await view.locator('.page').first().waitFor();
    await page.waitForTimeout(1500);

    // Comment on the words that start with `start` (page 1), at `frac` of the way along them.
    const comment = async (start, frac, text, n) => {
      const pos = await frame.evaluate(([start, frac]) => {
        const pv = window.__heresay.state.pages[0];
        const it = pv.text.items.find((i) => i.str.startsWith(start));
        return { x: (it.x + it.w * frac) * pv.scale, y: (pv.pdfH - it.y - it.h * 0.4) * pv.scale };
      }, [start, frac]);
      await view.locator('.page .layer').first().click({ position: pos });
      await view.locator('.composer textarea').fill(text);
      await view.locator('.composer textarea').press('Enter');
      await page.waitForFunction((n) => window.__host.messages.length >= n, n, { timeout: 30000 });
    };

    await comment('square metres and has been', 0.75, 'The start date moved to the 14th.', 1);
    await tool('propose_edit', { reviewId, commentId: 'c1', edits: [{ find: '12 March 2027', replace: '14 March 2027', why: 'The new start date.' }] });
    await view.locator('.card[data-e="e1"]').waitFor();

    await comment('Our 85 volunteers', 0.2, 'Is 85 right?', 2);
    await tool('reply', { reviewId, commentId: 'c2', text: 'Page 2 says 58 volunteers. Which number should both pages use?' });
    await view.locator('.bubble .reply').last().waitFor();

    await page.mouse.move(5, 5);
    await page.waitForTimeout(600);
    const path = `${OUT}/claude-${theme}.jpg`;
    await page.screenshot({ path, type: 'jpeg', quality: 82 });
    console.log(`site-shots: ${path}`);
    await page.close();
  }
} finally {
  await browser.close();
}

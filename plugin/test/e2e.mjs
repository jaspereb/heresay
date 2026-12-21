// End-to-end check of Heresay against a local server, with a stand-in chat host, in a headless browser.
// The test plays the assistant: it reads the comment the screen sent and calls the tools over HTTP.
// Run: node test/e2e.mjs [server] [screenshot folder]
import { chromium } from '@playwright/test';
import { readFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const SERVER = process.argv[2] ?? 'http://127.0.0.1:8787';
const SHOTS = process.argv[3] ?? '';
const here = fileURLToPath(new URL('.', import.meta.url));
const hostHtml = await readFile(`${here}host.html`, 'utf8');
if (SHOTS) await mkdir(SHOTS, { recursive: true });

let failures = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures++; };

async function tool(name, args) {
  const r = await fetch(`${SERVER}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  return (await r.json()).result;
}
const textOf = (r) => r.content.map((c) => c.text).join('\n');

// The test server is on this computer, so Chrome's local-network check would block the screen's link to it.
// The real server is on the internet, where that check doesn't apply.
const LOCAL = /^http:\/\/(127\.0\.0\.1|localhost)/.test(SERVER);
const browser = await chromium.launch({
  channel: 'chrome', headless: true,
  args: LOCAL ? ['--disable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWebSockets,BlockInsecurePrivateNetworkRequests'] : [],
});
try {
  for (const failMessages of [0, 2]) {
    const page = await browser.newPage({ viewport: { width: 940, height: 760 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    // The stand-in host is served on the server's own address (the server never sees this path).
    await page.route(`${SERVER}/__test-host**`, (route) => route.fulfill({ contentType: 'text/html', body: hostHtml }));
    await page.goto(`${SERVER}/__test-host?server=${encodeURIComponent(SERVER)}&failMessages=${failMessages}`);
    await page.waitForFunction(() => window.__host?.ready === true, null, { timeout: 15000 }).catch((e) => { console.log(errors); throw e; });
    const reviewId = await page.evaluate(() => window.__host.reviewId);
    const view = page.frameLocator('#view');
    const label = failMessages ? ' (chat refuses the first 2 sends)' : '';

    await view.locator('#linkText').filter({ hasText: 'Live' }).waitFor({ timeout: 15000 });
    check(true, `screen connects to the server live${label}`);

    await view.locator('#sampleBtn').click();
    await view.locator('.page').first().waitFor();
    await page.waitForTimeout(1200);
    const pages = await view.locator('.page').count();
    check(pages >= 1, `sample PDF opens (${pages} page${pages === 1 ? '' : 's'})`);
    const inked = await page.frames()[1].evaluate(() => {
      const c = document.querySelector('.page canvas');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let dark = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] < 128 && d[i + 3] > 0) dark++;
      return dark;
    });
    check(inked > 500, `page 1 is drawn with text on it (${inked} dark pixels)`);
    if (SHOTS && !failMessages) await page.screenshot({ path: `${SHOTS}/1-opened.png` });

    // Click a word on page 1 and comment on it.
    const target = await page.frames()[1].evaluate(() => {
      const st = window.__heresay.state;
      const pv = st.pages[0];
      const items = pv.text.items.filter((i) => i.str.trim().split(/\s+/).length >= 4);
      const it = items[Math.min(3, items.length - 1)];
      return { x: (it.x + it.w * 0.3) * pv.scale, y: (pv.pdfH - it.y - it.h * 0.3) * pv.scale };
    });
    await view.locator('.page .layer').first().click({ position: target });
    await view.locator('.composer textarea').fill('Make this sentence shorter.');
    await view.locator('.composer textarea').press('Enter');
    await page.waitForFunction(() => window.__host.messages.length >= 1, null, { timeout: 30000 });
    const msg = await page.evaluate(() => window.__host.messages[0]);
    check(msg.startsWith(`Heresay comment c1 · page 1 · review ${reviewId}`), 'comment reaches the chat as one message, straight after Send');
    if (failMessages) check((await page.evaluate(() => window.__host.refused)) === 2, 'comment waits and resends when the chat is busy');
    const line = /At the pin: "(.*)"/.exec(msg)?.[1] ?? '';
    const clicked = await page.frames()[1].evaluate(() => window.__heresay.state.pages[0].text.items.filter((i) => i.str.trim().split(/\s+/).length >= 4)[3].str);
    check(line.length > 10 && clicked.includes(line.split(' ').slice(0, 3).join(' ')), `message carries the line at the pin: "${line}"`);
    check(/Around it: "/.test(msg), 'message carries the words around the pin');

    // Play the assistant: change four words from the line at the pin.
    const find = line.split(' ').slice(1, 5).join(' ');
    const r1 = await tool('propose_edit', { reviewId, commentId: 'c1', edits: [{ find, replace: 'SHORTER WORDS', why: 'Shorter.' }] });
    check(!r1.isError && /e1: shown in red on page 1/.test(textOf(r1)), `propose_edit shows e1 ("${find}")`);
    await view.locator('.card[data-e="e1"]').waitFor();
    check(await view.locator('.strike[data-e="e1"]').count() >= 1, 'the old words are struck through in red');
    if (SHOTS && !failMessages) await page.screenshot({ path: `${SHOTS}/2-proposed.png` });

    const r2 = await tool('propose_edit', { reviewId, commentId: 'c1', edits: [{ find: 'words that are not in this pdf at all', replace: 'x' }] });
    check(r2.isError === true && /couldn't find/.test(textOf(r2)), 'an edit whose words are not on the page comes back to the assistant as not found');

    await view.locator('.card[data-e="e1"] button.accept').click();
    await view.locator('.applied[data-e="e1"]').waitFor();
    check((await view.locator('.applied[data-e="e1"]').textContent()) === 'SHORTER WORDS', 'accepting shows the new words on the page in black');
    await page.waitForFunction(() => window.__host.contexts.some((c) => /e1 .*accepted/.test(c)), null, { timeout: 5000 }).catch(() => undefined);
    check(await page.evaluate(() => window.__host.contexts.some((c) => /e1 .*accepted/.test(c))), 'the chat is told e1 was accepted');
    if (SHOTS && !failMessages) await page.screenshot({ path: `${SHOTS}/3-accepted.png` });

    const r3 = await tool('list_changes', { reviewId });
    check(/e1 \(page 1, c1\) accepted/.test(textOf(r3)), 'list_changes reports e1 accepted');

    const r4 = await tool('reply', { reviewId, commentId: 'c1', text: 'Done: I cut it down to two words.' });
    check(!r4.isError, 'reply is shown');
    check((await view.locator('.bubble .reply').textContent()) === 'Done: I cut it down to two words.', 'the reply shows on the comment');

    const r5 = await tool('read_page', { reviewId, page: 1 });
    check(/^Page 1 of \d+:\n/.test(textOf(r5)) && textOf(r5).length > 200, 'read_page returns the page text');

    await view.locator('#changesBtn').click();
    await view.locator('.change[data-e="e1"] button', { hasText: 'Revert' }).click();
    check(await view.locator('.applied[data-e="e1"]').count() === 0, 'revert puts the original words back');
    check(/Reverted/.test(await view.locator('.change[data-e="e1"] .state').textContent()), 'the change list shows e1 as reverted');
    if (SHOTS && !failMessages) await page.screenshot({ path: `${SHOTS}/4-reverted.png` });

    const r6 = await tool('propose_edit', { reviewId, commentId: 'c1', edits: [{ find: `<img src=x onerror="window.__xss=1">${find}`, replace: '<b>x</b>' }] });
    check(r6.isError === true, 'markup in an edit is treated as plain words');
    check(!(await page.frames()[1].evaluate(() => window.__xss)), 'no markup from the assistant runs on the screen');

    // Open a different PDF from the file picker.
    await view.locator('#fileInput').setInputFiles(fileURLToPath(new URL('../src/view/sample.pdf', import.meta.url)));
    await view.locator('#ask').waitFor();
    await view.locator('#askYes').click();
    await page.waitForTimeout(600);
    check((await view.locator('.change').count()) === 0 && (await view.locator('#file').textContent()) === 'sample.pdf', 'opening another PDF asks first, then starts fresh');

    const r7 = await tool('propose_edit', { reviewId: 'AAAAAAAAAAAAAAAAAAAAAA', commentId: 'c1', edits: [{ find: 'a', replace: 'b' }] });
    check(r7.isError === true && /isn't open/.test(textOf(r7)), 'a review with no screen says so to the assistant');

    check(errors.length === 0, `no errors on the page${errors.length ? ': ' + errors.slice(0, 3).join(' | ') : ''}`);
    await page.close();
  }
} finally {
  await browser.close();
}
console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);

// Recording and speech in a real browser: Chromium's fake microphone playing a synthetic WAV, a fresh profile, no
// network. Each page is clicked first, as a user would, so its AudioContexts may run.
import { expect, test, type Page } from '@playwright/test';

async function open(page: Page): Promise<void> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto('/');
  await page.waitForFunction(() => !!window.harness);
  await page.click('#activate');
  await page.waitForFunction(() => window.activated);
  test.info().annotations.push({ type: 'errors', description: errors.join(' | ') });
}

const within10 = (got: number, want: number) => Math.abs(got - want) <= want * 0.1;

test('a take records in the right format, decodes, and lasts as long as durationMs says', async ({ page }) => {
  await open(page);
  const aac = await page.evaluate(() => window.harness.canAac());
  const r = await page.evaluate(() => window.harness.take({ ms: 3500 }));
  expect(r.ext).toBe(aac ? 'm4a' : 'webm');
  expect(r.signature).toBe(aac ? 'ftyp' : 'ebml');
  expect(r.micOpened).toBe(1);
  expect(r.durationMs).toBeGreaterThan(3300);
  expect(within10(r.decodedMs, r.durationMs), `decoded ${r.decodedMs} ms, durationMs ${r.durationMs}`).toBe(true);
  expect(r.whileRecording, 'chunks are saved while recording').toBeGreaterThanOrEqual(2);
  expect(r.afterClear).toBe(0);
  expect(r.levelHz).toBeGreaterThan(15);
  expect(r.levelHz).toBeLessThan(22);
  expect(r.loudLevels).toBeGreaterThan(0);
  expect(r.device).toBe(r.trackLabel || null);
  expect(r.silent).toBe(false);
  expect(r.peakDbfs).toBeGreaterThan(-20);
  expect(r.trackState, 'the microphone is let go').toBe('ended');
  console.log(`${test.info().project.name}: ${r.ext}, ${r.bytes} bytes, ${r.durationMs} ms, decoded ${r.decodedMs} ms, ${r.levelHz.toFixed(1)} levels/s, device "${r.device}"`);
});

test('without AAC it records Opus in WebM, which decodes too', async ({ page }) => {
  await open(page);
  const r = await page.evaluate(() => window.harness.take({ ms: 3000, webm: true }));
  expect(r.ext).toBe('webm');
  expect(r.signature).toBe('ebml');
  expect(within10(r.decodedMs, r.durationMs), `decoded ${r.decodedMs} ms, durationMs ${r.durationMs}`).toBe(true);
});

test('the cap stops a take by itself', async ({ page }) => {
  await open(page);
  const r = await page.evaluate(() => window.harness.take({ ms: 2600, capMs: 1500 }));
  expect(r.ended).toEqual(['cap']);
  expect(r.durationMs).toBe(1500);
  expect(within10(r.decodedMs, r.durationMs), `decoded ${r.decodedMs} ms`).toBe(true);
  expect(r.trackState).toBe('ended');
});

test('a microphone that goes away ends the take, and what was recorded is kept', async ({ page }) => {
  await open(page);
  const r = await page.evaluate(() => window.harness.take({ ms: 3000, unplugAfter: 2000 }));
  expect(r.ended).toEqual(['device']);
  expect(r.durationMs).toBeGreaterThanOrEqual(1900);
  expect(r.durationMs).toBeLessThan(2300);
  expect(within10(r.decodedMs, r.durationMs), `decoded ${r.decodedMs} ms, durationMs ${r.durationMs}`).toBe(true);
});

test('closing the page mid-take, then recovering the take on the next open', async ({ page, context }) => {
  await open(page);
  const left = await page.evaluate(() => window.harness.abandon('reviewkey777', 3500));
  expect(left.chunks).toBeGreaterThanOrEqual(2);
  await page.close({ runBeforeUnload: false });

  const next = await context.newPage();
  await open(next);
  const aac = await next.evaluate(() => window.harness.canAac());
  const r = await next.evaluate(() => window.harness.recover('reviewkey777'));
  expect(r.takes.length).toBe(1);
  const t = r.takes[0]!;
  expect(t.audioId).toBe(left.audioId);
  expect(t.ext).toBe(aac ? 'm4a' : 'webm');
  expect(t.signature).toBe(aac ? 'ftyp' : 'ebml');
  expect(t.durationMs).toBeGreaterThanOrEqual(1900);
  expect(within10(t.decodedMs, t.durationMs), `decoded ${t.decodedMs} ms, durationMs ${t.durationMs}`).toBe(true);
  expect(t.silent).toBe(false);
  expect(r.again, 'cleared once written').toBe(0);
  expect((await next.evaluate(() => window.harness.recover('reviewkey000'))).takes).toEqual([]);
});

test('a take is judged on its recorded audio, so a meter starved in a hidden window can\'t make it silent', async ({ page }) => {
  await open(page);
  const r = await page.evaluate(() => window.harness.take({ ms: 2500, deafMeter: true }));
  expect(r.loudLevels, 'the meter heard nothing').toBe(0);
  expect(r.silent).toBe(false);
  expect(r.peakDbfs).toBeGreaterThan(-20);
});

test('when another window deletes the database, the stores let go and then work again', async ({ page }) => {
  await open(page);
  const r = await page.evaluate(() => window.harness.dbDeletedElsewhere());
  expect(r.deleted).toBe('deleted');
  expect(r.after).toEqual(['put ok', 'meta undefined']);
  expect(r.left).toEqual(['a-dbtest01#1']);
});

test('the app database has its four stores, all with out-of-line keys', async ({ page }) => {
  await open(page);
  const shape = await page.evaluate(() => window.harness.dbShape());
  expect(shape.map((s) => s.name).sort()).toEqual(['meta', 'reviews', 'roots', 'takes']);
  for (const s of shape) expect(s).toMatchObject({ keyPath: null, autoIncrement: false, indexes: 0 });
});

test('fakeAudio (for the test app) records a real take without opening any microphone', async ({ page }) => {
  await open(page);
  const r = await page.evaluate(() => window.harness.take({ ms: 2000, fake: true }));
  expect(r.micOpened).toBe(0);
  expect(r.silent).toBe(false);
  expect(within10(r.decodedMs, r.durationMs), `decoded ${r.decodedMs} ms, durationMs ${r.durationMs}`).toBe(true);
  expect(await page.evaluate(() => window.harness.fakeDenied())).toMatch(/^E_MIC_DENIED: /);
});

test('speech in a fresh profile: no pack yet, so a take records but nothing listens', async ({ page }) => {
  await open(page);
  const status = await page.evaluate(() => window.harness.speechStatus());
  console.log(`${test.info().project.name}: on-device speech status in a fresh profile: ${status}`);
  expect(['needs-download', 'unavailable', 'downloading', 'ready']).toContain(status);
  const r = await page.evaluate(() => window.harness.speechOnTake(false));
  expect(r.micOpened, 'speech never opens a microphone').toBe(1);
  if (status === 'ready') return; // a browser with the pack built in: the hand check covers real words
  expect(r.result.text).toBeNull();
  expect(r.result.error).toBe(status === 'unavailable' ? 'unavailable' : 'no-model');
});

test('the real recogniser starts on the recorder\'s own track, on this computer only', async ({ page }) => {
  await open(page);
  test.skip(await page.evaluate(() => window.harness.speechStatus()) === 'unavailable', 'no on-device speech in this browser');
  // available() is told "ready" so start(track) really runs; without the language pack the browser refuses it
  const r = await page.evaluate(() => window.harness.speechOnTake(true));
  console.log(`${test.info().project.name}: forced start(track): ${JSON.stringify(r)}`);
  expect(r.before).toBe('ready');
  expect(r.micOpened, 'the recogniser used the recorder\'s track, not a microphone of its own').toBe(1);
  expect(r.finishMs).toBeLessThan(6000);
  expect(r.heard[0]).toBe('start(track, processLocally true)');
  expect(r.heard.filter((h) => h.startsWith('start(')).length, 'no retry').toBe(1);
  if (r.result.text === null) {
    expect(r.result.error).toBe('unavailable');
    expect(r.after).toBe('unavailable');
    expect(r.statuses).toEqual(['unavailable']);
  }
});

test('a saved recording is played silently into a track for the recogniser', async ({ page }) => {
  await open(page);
  test.skip(await page.evaluate(() => window.harness.speechStatus()) === 'unavailable', 'no on-device speech in this browser');
  const r = await page.evaluate(() => window.harness.speechOnFile(true));
  console.log(`${test.info().project.name}: forced transcribeFile: ${JSON.stringify(r)}`);
  expect(r.micOpened).toBe(0);
  expect(r.ms).toBeLessThan(9000);
  expect(r.heard[0]).toBe('start(track, processLocally true)');
  if (r.result.text === null) expect(r.result.error).toBe('unavailable');
});

// BrowserHost in real headless Chromium through the test app's dependencies (test-deps.ts), in both test modes: on the
// origin's private file system, and on a real folder through the Node shim (web/test/fsa-shim/playwright-fsa.ts).
// Each test has a fresh browser context, so its own empty OPFS, IndexedDB and locks, and in disk mode its own folder.
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {} from './harness.ts'; // window.opfs's type
import type { NotesFile } from '../../../src/protocol/types.ts';
import { installFsaShim, type FsaShim } from '../../fsa-shim/playwright-fsa.ts';

const P = 'projects/my-project';
const FOLDER = `${P}/grants/review.heresay`;

async function ready(page: Page, search = ''): Promise<void> {
  await page.goto(`/${search}`);
  await page.waitForFunction(() => window.opfsReady === true);
}

/** The first open of grants/review.pdf: pick it, allow my-project, then open (which goes to ./?r=<key>). */
async function openFirst(page: Page): Promise<string> {
  await ready(page);
  const key = await page.evaluate(async (P) => {
    const h = window.opfs;
    await h.control.write(`${P}/grants/review.pdf`, await h.fetchBytes('/sample/riverbend.pdf'));
    h.control.pdf(`${P}/grants/review.pdf`);
    const o = (await h.host.browser!.pickPdf())!;
    const first = await h.host.browser!.needs(o);
    if (first !== 'folder') throw new Error(`needs ${first}`);
    h.control.folder(P);
    const r = await h.host.browser!.chooseFolder(o);
    if (r !== 'open') throw new Error(`chooseFolder ${r}`);
    return o.key;
  }, P);
  await Promise.all([
    page.waitForURL(`**/?r=${key}`),
    page.evaluate(async (key) => { window.opfs.host.browser!.open((await window.opfs.host.browser!.openRecent(key))!); }, key).catch(() => {}),
  ]);
  await page.waitForFunction(() => window.opfsReady === true);
  return key;
}

const session = (page: Page) => page.evaluate(() => window.opfs.host.session());
const read = (page: Page, path: string) => page.evaluate((p) => window.opfs.control.read(p), path);
const list = (page: Page, path: string) => page.evaluate((p) => window.opfs.control.list(p), path);

const TMP = process.env['HERESAY_TEST_TMP'] ?? tmpdir();

for (const mode of ['opfs', 'disk'] as const) test.describe(mode, () => {
  let shim: FsaShim | null = null;
  const errors: string[] = [];
  test.beforeEach(async ({ context }) => {
    errors.length = 0;
    context.on('weberror', (e) => errors.push(String(e.error())));
    if (mode === 'disk') shim = await installFsaShim(context, mkdtempSync(join(TMP, 'heresay-shim-')));
  });
  test.afterEach(() => {
    if (shim) rmSync(shim.folder, { recursive: true, force: true });
    shim = null;
    expect(errors, 'no uncaught error on any page').toEqual([]);
  });

  test('first open: the folder is allowed, the review opens, and polling runs in the worker', async ({ page }) => {
    const key = await openFirst(page);
    expect(key).toMatch(/^[0-9a-z]{12}$/);
    const s = (await session(page))!;
    expect(s.round).toBe(1);
    expect(s.pdfPath).toBe('my-project/grants/review.pdf');
    expect(s.folderPath).toBe('my-project/grants/review.heresay');
    expect(await page.evaluate(() => window.opfs.workers)).toEqual(mode === 'opfs' ? ['poll-worker.js'] : []);
    expect(await list(page, FOLDER)).toEqual(['AGENT-INSTRUCTIONS.md', '.gitignore', 'check.json', 'history/round-1/document.pdf', 'notes.json'].sort());
    const instructions = (await read(page, `${FOLDER}/AGENT-INSTRUCTIONS.md`))!;
    expect(instructions).toContain('review.pdf');
    expect(instructions).not.toContain('heresay-mcp');
  });

  test('check.json names each new agent.json within 1.5 s', async ({ page }) => {
    await openFirst(page);
    await session(page);
    const times: number[] = [];
    for (let i = 0; i < 4; i++) {
      times.push(await page.evaluate(async ([F, i]) => {
        const h = window.opfs;
        await new Promise((r) => setTimeout(r, 250 + 190 * Number(i)));
        const body = JSON.stringify({ format: 1, round: 1, agent: { name: `Agent ${i}` }, changes: [], messages: [] });
        await h.control.write(`${F}/agent.json`, body);
        return h.timeUntilCheck(`${F}/check.json`, await h.sha256(body), 3000);
      }, [FOLDER, i] as const));
    }
    expect(times.every((t) => t >= 0 && t < 1500), `times ${times.join(', ')} ms`).toBe(true);
    const changed = await page.evaluate(() => window.opfs.events.filter(([e]) => e === 'agentChanged').length);
    expect(changed).toBe(4);
  });

  test('the review survives a reload: the handle store, the lock and firstRun', async ({ page }) => {
    const key = await openFirst(page);
    expect((await page.evaluate(() => window.opfs.host.hello())).firstRun).toBe(true);
    await page.reload();
    await page.waitForFunction(() => window.opfsReady === true);
    const s = (await session(page))!;
    expect(s.round).toBe(1);
    expect((await page.evaluate(() => window.opfs.host.hello())).firstRun).toBe(false);
    const recent = await page.evaluate(() => window.opfs.host.browser!.recent());
    expect(recent.map((r) => [r.key, r.pdfName, r.where])).toEqual([[key, 'review.pdf', ['my-project', 'grants']]]);
  });

  test('one window per review: a second tab gets "busy" until the first closes', async ({ page, context }) => {
    const key = await openFirst(page);
    await session(page);
    const second = await context.newPage();
    await ready(second, `?r=${key}`);
    expect(await session(second)).toBeNull();
    expect((await second.evaluate(() => window.opfs.host.browser!.current()))!.need).toBe('busy');
    await page.close();
    await second.reload();
    await second.waitForFunction(() => window.opfsReady === true);
    expect((await session(second))!.round).toBe(1);
  });

  /** Starts the next round from a PDF with `tag` added, through the host (not awaited when `wait` is false). */
  async function nextRound(page: Page, tag: string, wait: boolean): Promise<number | null> {
    return page.evaluate(async ([F, P, tag, wait]) => {
      const h = window.opfs;
      const s = (await h.host.session())!;
      const notes = JSON.parse((await h.host.read('notes'))!) as NotesFile;
      const pdf = new Uint8Array([...(await h.fetchBytes('/v2.pdf')), ...new TextEncoder().encode(`\n% ${tag}\n`)]);
      const sha = await h.sha256(pdf);
      await h.host.write('notes', JSON.stringify({ ...notes, send: { seq: (notes.send?.seq ?? 0) + 1, next: 'apply' } }));
      await h.control.write(`${F}/agent.json`, JSON.stringify({ format: 1, round: s.round, agent: { name: 'A' }, changes: [], messages: [] }));
      await h.control.write(`${P}/grants/review.pdf`, pdf);
      const start = Date.now();
      while (!h.events.some(([e, d]) => e === 'pdfChanged' && (d as { sha256: string }).sha256 === sha)) {
        if (Date.now() - start > 8000) throw new Error('no pdfChanged');
        await new Promise((r) => setTimeout(r, 20));
      }
      const next = JSON.stringify({ ...notes, round: { n: s.round + 1, pdfSha256: sha }, send: notes.send ? { seq: notes.send.seq + 1, next: 'answer' } : null, notes: [], decisions: {}, check: [] });
      const text = JSON.stringify({ format: 1, pdfSha256: sha, extractor: 'test', pages: [] });
      const started = h.host.startRound(next, text);
      if (!wait) { void started.catch(() => {}); return null; }
      return (await started).round;
    }, [FOLDER, P, tag, wait] as const);
  }

  test('a round start files round 1 and makes check.json for round 2', async ({ page }) => {
    await openFirst(page);
    await session(page);
    expect(await nextRound(page, 'r2', true)).toBe(2);
    const files = await list(page, FOLDER);
    for (const f of ['history/round-1/agent.json', 'history/round-1/notes.json', 'history/round-1/document.pdf', 'history/round-2/document.pdf']) {
      expect(files).toContain(f);
    }
    expect(files.some((f) => f.startsWith('.next/'))).toBe(false);
    const check = JSON.parse((await read(page, `${FOLDER}/check.json`))!);
    expect([check.round, check.agentSha256]).toEqual([2, null]);
  });

  test('a page closed part way through a round start: the next open finds one whole round or the other', async ({ context }) => {
    let page = await context.newPage();
    const key = await openFirst(page);
    await session(page);
    let round = 1;
    const outcomes: string[] = [];
    for (const delay of [0, 1, 3, 6, 10, 15, 25, 40, 80]) {
      await nextRound(page, `stop-${delay}`, false);
      await page.waitForTimeout(delay);
      await page.close();
      page = await context.newPage();
      await ready(page, `?r=${key}`);
      const s = (await session(page))!;
      const notes = JSON.parse((await read(page, `${FOLDER}/notes.json`))!);
      expect(notes.round.n).toBe(s.round);
      expect([round, round + 1]).toContain(s.round);
      outcomes.push(s.round === round ? 'old' : 'new');
      const files = await list(page, FOLDER);
      expect(files.some((f) => f.startsWith('.next/'))).toBe(false);
      expect(files).toContain(`history/round-${s.round}/document.pdf`);
      if (s.round === round) expect(await nextRound(page, `again-${delay}`, true)).toBe(round + 1);
      round += 1;
    }
    test.info().annotations.push({ type: 'outcomes', description: outcomes.join(' ') });
    await page.close();
  });

  test('a deleted notes folder comes back from its OPFS backup', async ({ page }) => {
    await openFirst(page);
    await session(page);
    await page.evaluate(async () => {
      const h = window.opfs;
      const notes = JSON.parse((await h.host.read('notes'))!);
      await h.host.write('notes', JSON.stringify({ ...notes, nextNumber: 4 }));
    });
    await expect.poll(async () => page.evaluate(async () => {
      const c = window.opfs.control;
      const n = (await c.backups()).find((f) => f.endsWith('/notes.json'));
      return n ? !!(await c.readBackup(n))?.includes('"nextNumber":4') : false;
    }), { timeout: 10_000 }).toBe(true);
    await page.evaluate((F) => window.opfs.control.remove(F), FOLDER);
    await expect.poll(() => page.evaluate(() => window.opfs.events.some(([e]) => e === 'folderRestored')), { timeout: 10_000 }).toBe(true);
    expect(JSON.parse((await read(page, `${FOLDER}/notes.json`))!).nextNumber).toBe(4);
  });

  test('the sample is written into the folder the user picks and opens from there', async ({ page }) => {
    await ready(page);
    const o = await page.evaluate(async () => {
      const h = window.opfs;
      h.control.folder('projects/Heresay sample');
      return (await h.host.browser!.sample())!;
    });
    expect(o.pdfName).toBe('Riverbend grant application.pdf');
    expect(await list(page, 'projects/Heresay sample')).toEqual(['Riverbend grant application.pdf']);
    await ready(page, `?r=${o.key}`);
    expect((await session(page))!.isSample).toBe(true);
  });

  test('a take is saved to audio/ and transcribed', async ({ page }) => {
    await openFirst(page);
    await session(page);
    await page.click('#go');
    const r = await page.evaluate(async () => {
      const h = window.opfs;
      await h.host.record('n-d4te1c2m-1');
      await new Promise((r) => setTimeout(r, 1200));
      const rec = await h.host.stopRecording();
      await h.host.transcribe(rec.audioId);
      return rec;
    });
    expect(r.audioId).toBe('n-d4te1c2m-1');
    expect(r.durationMs).toBeGreaterThan(900);
    const files = (await list(page, `${FOLDER}/audio`));
    expect(files.length).toBe(1);
    expect(files[0]).toMatch(/^n-d4te1c2m-1\.(m4a|webm)$/);
    await expect.poll(() => page.evaluate(() => window.opfs.events.find(([e]) => e === 'transcript')?.[1])).toMatchObject({ audioId: 'n-d4te1c2m-1', engine: 'browser-on-device' });
    expect(await page.evaluate(() => window.opfs.host.audioSrc('n-d4te1c2m-1'))).toMatch(/^blob:/);
  });

  // ---------------------------------------------------------------- real disk only

  if (mode === 'disk') test.describe('real disk', () => {
    const onDisk = (rel: string) => join(shim!.folder, P, 'grants', 'review.heresay', rel);
    const filesOnDisk = (dir: string, prefix = ''): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? filesOnDisk(join(dir, e.name), `${prefix}${e.name}/`) : [prefix + e.name]).sort();

    test('the notes folder is made on the disk, with no swap file left behind', async ({ page }) => {
      await openFirst(page);
      await session(page);
      expect(filesOnDisk(onDisk('.'))).toEqual(['.gitignore', 'AGENT-INSTRUCTIONS.md', 'check.json', 'history/round-1/document.pdf', 'notes.json']);
      expect(readFileSync(onDisk('.gitignore'), 'utf8')).toBe('*\n');
      expect(JSON.parse(readFileSync(onDisk('notes.json'), 'utf8')).review.pdf).toBe('../review.pdf');
      expect(readFileSync(onDisk('history/round-1/document.pdf'))).toEqual(readFileSync(join(shim!.folder, P, 'grants', 'review.pdf')));
    });

    test('a Node agent goes round the check.json loop: a mistake, then a fix, each seen within 1.5 s', async ({ page }) => {
      await openFirst(page);
      await session(page);
      const waitFor = async (sha: string) => {
        const t0 = Date.now();
        for (;;) {
          try {
            const c = JSON.parse(readFileSync(onDisk('check.json'), 'utf8'));
            if (c.agentSha256 === sha) return { c, ms: Date.now() - t0 };
          } catch { /* not there yet */ }
          if (Date.now() - t0 > 3000) throw new Error('no check.json');
          await new Promise((r) => setTimeout(r, 10));
        }
      };
      const sha = (t: string) => page.evaluate((x) => window.opfs.sha256(x), t);
      const broken = '{"format": 1, "round": 1, "agent": {"name": "Node agent"}, "changes": [], "messages": [],}';
      writeFileSync(onDisk('agent.json'), broken);
      const a = await waitFor(await sha(broken));
      expect(a.ms).toBeLessThan(1500);
      expect(a.c.ok).toBe(false);
      expect(a.c.lines[0]).toMatch(/^agent\.json has a mistake at line 1, column \d+: /);
      const fixed = broken.replace(',}', '}');
      writeFileSync(onDisk('agent.json'), fixed);
      const b = await waitFor(await sha(fixed));
      expect(b.ms).toBeLessThan(1500);
      expect(b.c.ok).toBe(true);
    });

    test('swap files left by a closed page are removed at the next open; the agent\'s are not', async ({ page, context }) => {
      const key = await openFirst(page);
      await session(page);
      await page.close();
      for (const f of ['notes.json.crswap', 'notes.json.1.crswap', 'audio/n-aaaaaaaa-1.m4a.crswap', 'crops/n-aaaaaaaa.png.crswap', 'agent.json.crswap']) {
        const p = onDisk(f);
        mkdirSync(join(p, '..'), { recursive: true });
        writeFileSync(p, 'half');
      }
      const again = await context.newPage();
      await ready(again, `?r=${key}`);
      await session(again);
      expect(filesOnDisk(onDisk('.')).filter((f) => f.endsWith('.crswap'))).toEqual(['agent.json.crswap']);
    });

    test('"file in use" on save: retried, then reported, and the old file stays whole', async ({ page }) => {
      await openFirst(page);
      await session(page);
      const notes = JSON.parse(readFileSync(onDisk('notes.json'), 'utf8'));
      shim!.control.closeFailures = 2;
      await page.evaluate((n) => window.opfs.host.write('notes', JSON.stringify({ ...n, nextNumber: 5 })), notes);
      expect(JSON.parse(readFileSync(onDisk('notes.json'), 'utf8')).nextNumber).toBe(5);
      shim!.control.closeFailures = 10;
      const err = await page.evaluate((n) => window.opfs.host.write('notes', JSON.stringify({ ...n, nextNumber: 6 })).then(() => '', (e) => String(e)), notes);
      shim!.control.closeFailures = 0;
      expect(err).toMatch(/^Error: E_IO: couldn't save notes\.json/);
      expect(JSON.parse(readFileSync(onDisk('notes.json'), 'utf8')).nextNumber).toBe(5);
      expect(filesOnDisk(onDisk('.')).filter((f) => f.endsWith('.crswap'))).toEqual([]);
      expect(statSync(onDisk('notes.json')).isFile()).toBe(true);
    });
  });
});

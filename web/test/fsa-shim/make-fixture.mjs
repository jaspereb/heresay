#!/usr/bin/env node
// Makes protocol/fixtures/browser-made.heresay and browser-made.pdf: a review made the way the browser version makes
// one, for the Mac app's tests (a browser-made review must open on the Mac).
//
//   node web/test/fsa-shim/make-fixture.mjs [--out <folder>]     (default protocol/fixtures)
//
// The real BrowserHost and the app's own store (web/src/core/store.ts) run in Node on the real-disk shim
// (web/test/fsa-shim/disk.ts), exactly as the page drives them: notes are placed, recorded, sent; an agent (plain
// node:fs here) answers in agent.json, applies the changes and rebuilds the PDF; round 2 starts; two more notes are
// recorded and sent, and the agent answers them. What only a browser can do runs in headless Chromium (a fresh temporary profile, no network):
// PDF text, text.json and crops through the app's loadPdf(), and the recordings through MediaRecorder, in Opus WebM
// and in Chromium's AAC (.m4a), from Chromium's fake microphone playing a generated tone. Never a real microphone or a
// voice. Everything in the review is invented (the Riverbend sample, samples/riverbend).
//
// Kept apart from what the browser writes: .gitignore ("*", which would keep the fixture out of git). check.json is
// kept: the browser leaves one there.
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import * as esbuild from 'esbuild';
import { chromium } from 'playwright-core';
import { BrowserHost } from '../../src/host/browser/host.ts';
import { memoryHandleStore } from '../../src/host/browser/handles.ts';
import { memoryLocks } from '../../src/host/browser/locks.ts';
import { openStore } from '../../src/core/store.ts';
import { diskFile, diskRoot } from './disk.ts';
import { memoryRoot } from './memory.ts';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const args = process.argv.slice(2);
const OUT = resolve(args.includes('--out') ? args[args.indexOf('--out') + 1] : join(repo, 'protocol/fixtures'));
const NAME = 'browser-made';
const VERSION = '2.0.0';
const V1 = readFileSync(join(repo, 'samples/riverbend/v1.pdf'));
const V2 = readFileSync(join(repo, 'samples/riverbend/v2.pdf')); // v1 with the three changes below
const work = mkdtempSync(join(tmpdir(), 'heresay-browser-fixture-'));
const cleanups = [() => rmSync(work, { recursive: true, force: true })];
const log = (...a) => console.log(...a);

try {
  // ---------------------------------------------------------------- 1. Chromium: the page half

  const www = join(work, 'www');
  await esbuild.build({
    entryPoints: [join(repo, 'web/test/fsa-shim/fixture-page.ts')],
    bundle: true, format: 'esm', target: 'es2022', outfile: join(www, 'main.js'), logLevel: 'warning',
    // As the app's build does: PDF.js is loaded from ./pdfjs/ at run time, not bundled.
    plugins: [{ name: 'pdfjs-external', setup(b) { b.onResolve({ filter: /^pdfjs-dist(\/.*)?$/ }, () => ({ path: './pdfjs/pdf.min.mjs', external: true })); } }],
  });
  writeFileSync(join(www, 'index.html'), '<!doctype html><meta charset="utf-8"><title>fixture</title><script type="module" src="main.js"></script>');
  const pdfjs = join(repo, 'node_modules/pdfjs-dist');
  const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm' };
  const fileFor = (path) => {
    if (path === '/') return join(www, 'index.html');
    if (path === '/main.js') return join(www, 'main.js');
    const m = /^\/pdfjs\/(.+)$/.exec(path);
    if (!m || m[1].includes('..')) return null;
    return /^pdf(\.worker)?\.min\.mjs$/.test(m[1]) ? join(pdfjs, 'legacy/build', m[1]) : join(pdfjs, m[1]);
  };
  const server = createServer((req, res) => {
    const f = fileFor(new URL(req.url ?? '/', 'http://x').pathname);
    if (!f || !existsSync(f)) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': TYPES[extname(f)] ?? 'application/octet-stream' }).end(readFileSync(f));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); // any free port
  cleanups.unshift(() => new Promise((r) => { server.close(() => r()); server.closeAllConnections(); }));
  const port = server.address().port;

  writeFileSync(join(work, 'tone.wav'), toneWav(6));
  const browser = await chromium.launch({
    channel: 'chromium', headless: true,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
      `--use-file-for-fake-audio-capture=${join(work, 'tone.wav')}`, '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1'],
  });
  cleanups.unshift(() => browser.close());
  const page = await browser.newPage(); // a fresh, temporary profile
  page.on('pageerror', (e) => log('page error:', e.message));
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.waitForFunction(() => !!window.fixture);
  log('chromium', browser.version());

  /** A StoreDoc backed by the page's loadPdf(). */
  async function pdfDoc(id, bytes) {
    const { pageCount, sha256 } = await page.evaluate(([i, b]) => window.fixture.open(i, b), [id, bytes.toString('base64')]);
    return {
      pageCount, sha256,
      textFile: (sha) => page.evaluate(([i, s]) => window.fixture.textFile(i, s), [id, sha]),
      pageItems: (n) => page.evaluate(([i, p]) => window.fixture.pageItems(i, p), [id, n]),
      renderCrop: (n, anchor) => page.evaluate(([i, p, a]) => window.fixture.renderCrop(i, p, a), [id, n, anchor]),
    };
  }
  const record = async (mimeType, ms) => {
    const t = await page.evaluate(([m, d]) => window.fixture.record(m, d), [mimeType, ms]);
    return { bytes: new Uint8Array(Buffer.from(t.b64, 'base64')), durationMs: t.durationMs, peakDbfs: t.peakDbfs };
  };
  const OPUS = 'audio/webm;codecs=opus', AAC = 'audio/mp4;codecs=mp4a.40.2';

  // ---------------------------------------------------------------- 2. The host and the store on a real folder

  const projectPath = join(work, 'project');
  cpSync(join(repo, 'samples/riverbend/v1.pdf'), join(projectPath, `${NAME}.pdf`), { recursive: true });
  const project = diskRoot(projectPath);
  const planned = new Map(); // audioId → { mime, ms, words }
  let current = null;
  const audio = {
    async start(audioId) { current = audioId; return {}; },
    async stop() {
      const id = current;
      current = null;
      const p = planned.get(id);
      const t = await record(p.mime, p.ms);
      return { audioId: id, bytes: t.bytes, ext: p.mime === AAC ? 'm4a' : 'webm',
        recording: { audioId: id, durationMs: t.durationMs, peakDbfs: t.peakDbfs, silent: false } };
    },
    async cancel() { current = null; },
    onLevel: () => () => {},
    onEnded: () => () => {},
    leftovers: async () => [],
    clear: async () => {},
  };
  // On-device speech can't hear words in a tone, so the words each take "said" are planned here.
  const speech = {
    status: async () => 'ready', install: async () => {}, onStatus: () => () => {},
    listen: () => {}, cancel: () => {},
    finish: async (id) => ({ text: planned.get(id)?.words ?? null, locale: 'en-US' }),
    transcribeFile: async () => ({ text: null, locale: 'en-US' }),
  };
  const pdfFile = diskFile(project, `${NAME}.pdf`);
  const pickers = {
    openPdf: async () => pdfFile, folder: async () => project, dropped: async () => [], onLaunch: () => {},
  };
  let search = '';
  const host = new BrowserHost({ pickers, handles: memoryHandleStore(), audio, speech }, {
    version: VERSION, locks: memoryLocks(), opfs: async () => memoryRoot('opfs'),
    search: () => search, navigate: () => {}, reload: () => {}, openWindow: () => {},
    storage: null, pollWorker: null, observer: null, events: null, serviceWorker: null, persist: null,
    clipboard: { writeText: async () => {} }, sample: async () => new Uint8Array(V1),
    blobUrl: () => 'blob:fixture', locale: () => 'en-US', log: (m) => log('host:', m),
  });
  cleanups.unshift(() => host.dispose());
  await host.hello();
  const opening = await host.browser.pickPdf();
  if ((await host.browser.chooseFolder(opening)) !== 'open') throw new Error('the folder was not allowed');
  search = `?r=${opening.key}`;
  let session = await host.session();
  const v1 = await pdfDoc('v1', V1);
  const store = await openStore({ host, session, doc: v1 });
  cleanups.unshift(() => store.destroy());
  const folder = join(projectPath, `${NAME}.heresay`);
  log('opened', session.folderPath);

  const idle = async (what) => {
    for (let i = 0; i < 400; i++) {
      const t = store.transcribing();
      if (t.notes === 0 && t.replies === 0) { await store.flush(); return; }
      await sleep(25);
    }
    throw new Error(`still transcribing: ${what}`);
  };
  async function pinAt(doc, pageNo, phrase) {
    const p = await doc.pageItems(pageNo);
    const s = p.text.indexOf(phrase);
    if (s < 0 || p.text.indexOf(phrase, s + 1) >= 0) throw new Error(`"${phrase}" isn't on page ${pageNo} once`);
    const its = p.items.filter((it) => it.end > s && it.start < s + phrase.length && it.str.trim() !== '');
    const y0 = Math.min(...its.map((i) => i.y0)), y1 = Math.max(...its.map((i) => i.y1));
    // On the middle of the phrase's first word, half way down its line, as a click would put it.
    const first = its.find((i) => i.start <= s && i.end > s) ?? its[0];
    const word = phrase.includes(' ') ? phrase.indexOf(' ') : phrase.length;
    const perChar = first.end > first.start ? (first.x1 - first.x0) / (first.end - first.start) : 0;
    const x = first.x0 + perChar * (s - first.start + word / 2);
    return { page: pageNo, anchor: { x: x / p.w, y: (y0 + y1) / 2 / p.h } };
  }
  async function spoken(at, mime, ms, words) {
    const n = store.addNote({ page: at.page, anchor: at.anchor }, { record: true });
    planned.set(n.audioId, { mime, ms, words });
    await host.record(n.audioId);
    store.recorded(await host.stopRecording());
    await idle(`note ${n.number}`);
    return n;
  }
  // As AGENT-INSTRUCTIONS.md asks: a new "stamp" at each write, which check.json echoes.
  let stamps = 0;
  const writeAgent = async (doc) => {
    const { format, round, ...rest } = doc;
    writeFileSync(join(folder, 'agent.json'), JSON.stringify({ format, round, stamp: String(++stamps), ...rest }, null, 2) + '\n');
    await store.reloadAgent();
  };

  // ---------------------------------------------------------------- 3. Round 1

  const date = await spoken(await pinAt(v1, 1, '12 March 2027'), OPUS, 1500,
    'Wrong date. We start building on the 14th of March, not the 12th.');
  const volunteers = store.addNote({ page: 1, anchor: (await pinAt(v1, 1, '85 volunteers')).anchor },
    { text: 'Is the volunteer number right? Page 2 says 58.' });
  const source = await spoken(await pinAt(v1, 1, '40 percent'), AAC, 1800,
    'Where does the 40 percent come from? It needs a source.');
  await store.send();
  log('round 1: sent notes', date.number, volunteers.number, source.number);

  const agentName = { name: 'Claude Code', source: 'v1.html', build: 'npm run pdf' };
  const c1 = { id: 'r1-c1', note: date.number, rev: 1, page: 1, quote: 'Construction starts on 12 March 2027',
    replacement: 'Construction starts on 14 March 2027', why: 'You said building starts on 14 March. The timeline on page 2 says 14 March too.' };
  const c2 = { id: 'r1-c2', note: source.number, rev: 1, page: 1, quote: 'eat 40 percent more fresh vegetables.',
    replacement: 'eat 40 percent more fresh vegetables (Millbrook County Health Survey, 2024).',
    why: 'The source file names this survey in a comment, but the citation never made it into the PDF.' };
  const m1 = { id: 'r1-m1', note: volunteers.number, rev: 1, kind: 'question',
    text: 'Page 1 says 85 volunteers, but page 2 says 58 active volunteers. Which number is right?' };
  await writeAgent({ format: 1, round: 1, agent: agentName, finished: { send: 1, summary: 'Two changes and one question.' },
    changes: [c1, c2], messages: [m1] });

  store.decide('r1-c1', 'accepted');
  store.decide('r1-c2', 'accepted');
  store.addReply(volunteers.id, { text: '58 is right. Use 58 on both pages.' });
  await store.send();
  const c3 = { id: 'r1-c3', note: volunteers.number, rev: 2, page: 1, quote: 'Our 85 volunteers',
    replacement: 'Our 58 volunteers', why: 'You said 58 is right. Page 2 already says 58.' };
  await writeAgent({ format: 1, round: 1, agent: agentName, finished: { send: 2, summary: 'Changed the volunteer number.' },
    changes: [c1, c2, c3], messages: [m1] });
  store.decide('r1-c3', 'accepted');
  await store.makeNextVersion();
  log('round 1: three changes accepted; next version asked for');

  // The agent applies the changes and rebuilds the PDF.
  const pdfSeen = new Promise((r) => host.on('pdfChanged', r));
  await writeAgent({ format: 1, round: 1, agent: agentName, finished: { send: 3, summary: 'Applied 3 changes and rebuilt the PDF.' },
    changes: [c1, c2, c3], messages: [m1], applied: { 'r1-c1': { ok: true }, 'r1-c2': { ok: true }, 'r1-c3': { ok: true } } });
  writeFileSync(join(projectPath, `${NAME}.pdf`), V2);
  const seen = await Promise.race([pdfSeen, sleep(10_000).then(() => null)]);
  if (!seen) throw new Error('the rebuilt PDF was never seen');

  // ---------------------------------------------------------------- 4. Round 2

  const v2 = await pdfDoc('v2', V2);
  session = await store.startNextRound(v2);
  log('round', session.round, 'started on', session.pdfSha256.slice(0, 12));
  // A box dragged round the budget table, from its first row to its total.
  const top = (await pinAt(v2, 2, 'Raised beds (24, cedar)')).anchor.y, bottom = (await pinAt(v2, 2, 'Total 14,730.00')).anchor.y;
  const box = { x: 0.08, y: top - 0.015, w: 0.84, h: bottom - top + 0.03 };
  const insurance = store.addNote({ page: 2, anchor: box }, { record: true });
  planned.set(insurance.audioId, { mime: OPUS, ms: 1600, words: 'Add a row for public liability insurance, 600 dollars, and raise the total.' });
  await host.record(insurance.audioId);
  store.recorded(await host.stopRecording());
  await idle('the budget note');
  const contact = await spoken(await pinAt(v2, 2, 'Saturday mornings'), AAC, 1400,
    'Say which hours the coordinator is there on Saturdays.');
  await store.send();
  log('round 2: sent notes', insurance.number, contact.number);
  await writeAgent({ format: 1, round: 2, agent: agentName, finished: { send: 4, summary: 'One change and one question.' },
    changes: [{ id: 'r2-c1', note: insurance.number, rev: 1, page: 2,
      describe: 'Add a row "Public liability insurance | 600.00" above Total, and raise the total to 15,330.00.',
      area: box, why: 'You asked for an insurance row.' }],
    messages: [{ id: 'r2-m1', note: contact.number, rev: 1, kind: 'question',
      text: 'Which hours should it say? The source file doesn\u2019t give any.' }] });
  await sleep(1500); // the host's poll sees agent.json and writes check.json for it
  await host.settled();
  const check = JSON.parse(readFileSync(join(folder, 'check.json'), 'utf8'));
  if (check.agentStamp !== String(stamps) || !check.ok) throw new Error(`check.json isn't about the last write: ${JSON.stringify(check)}`);
  store.destroy();
  host.dispose();

  // ---------------------------------------------------------------- 5. Into the repo

  const outFolder = join(OUT, `${NAME}.heresay`);
  rmSync(outFolder, { recursive: true, force: true });
  cpSync(folder, outFolder, { recursive: true });
  rmSync(join(outFolder, '.gitignore'), { force: true });
  cpSync(join(projectPath, `${NAME}.pdf`), join(OUT, `${NAME}.pdf`));
  const files = listFiles(outFolder);
  log(`wrote ${outFolder}:`);
  for (const f of files) log('  ', f);
  const audioFiles = files.filter((f) => f.startsWith('audio/'));
  if (!audioFiles.some((f) => f.endsWith('.webm')) || !audioFiles.some((f) => f.endsWith('.m4a'))) {
    throw new Error('the fixture needs a .webm and a .m4a recording');
  }
  const helper = join(repo, 'dist/Heresay.app/Contents/MacOS/heresay-mcp');
  if (existsSync(helper)) {
    let out;
    try { out = execFileSync(helper, ['check', outFolder], { encoding: 'utf8' }); } catch (e) { out = `${e.stdout}(exit ${e.status})`; }
    log('heresay-mcp check:', out.trim());
  }
} finally {
  for (const c of cleanups) await Promise.resolve().then(c).catch((e) => log('cleanup:', e?.message ?? e));
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function listFiles(dir, prefix = '') {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.isDirectory()) out.push(...listFiles(join(dir, e.name), `${prefix}${e.name}/`));
    else out.push(prefix + e.name);
  }
  return out;
}

/** A 440 Hz tone with a slow 3 Hz wobble, `secs` long: 48 kHz mono 16-bit WAV. Never a voice. */
function toneWav(secs) {
  const rate = 48_000, n = rate * secs;
  const pcm = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const v = Math.sin((2 * Math.PI * 440 * i) / rate) * (0.5 + 0.3 * Math.sin((2 * Math.PI * 3 * i) / rate));
    pcm.writeInt16LE(Math.round(v * 12_000), i * 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

#!/usr/bin/env node
// Builds Heresay's sample, "Riverbend grant application": an invented 2-page grant application with three planted
// mistakes. The Mac app opens samples/riverbend/v1.pdf on first run; the browser demo uses everything here.
//
//   node scripts/make-sample.mjs           check the sample and rewrite samples/riverbend/demo/state.json from the PDFs
//   node scripts/make-sample.mjs --print   first print the PDFs from the HTML with headless Chromium (Playwright;
//                                          PW_CHROME_CHANNEL=chrome uses an installed Google Chrome instead)
//   node scripts/make-sample.mjs --project <empty folder>
//                                          a small project to test a real agent on: the sample's HTML and fonts, its
//                                          PDF, and `npm run pdf`, which prints the PDF again after the agent edits
//   node scripts/make-sample.mjs --pdf <in.html> <out.pdf>   print one HTML file (what `npm run pdf` runs)
//
// Printed files:
//   samples/riverbend/v1.pdf               from v1.html
//   samples/riverbend/v2.html, v2.pdf      v1.html with all three of the demo agent's changes (58 volunteers)
//   samples/riverbend/demo/v2-<keys>.pdf   version 2 for every other set of accepted changes, so the demo's
//                                          version 2 holds exactly the changes the visitor accepted
//
// Text comes from pdfjs-dist getTextContent(), exactly as PROTOCOL.md §4 says, so the demo's quotes really match.

import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(root, 'samples', 'riverbend');
const demoDir = join(dir, 'demo');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const script = JSON.parse(readFileSync(join(dir, 'agent-script.json'), 'utf8'));
const v1Html = readFileSync(join(dir, 'v1.html'), 'utf8');

const change = (key) => {
  const c = script.changes.find((x) => x.key === key);
  if (!c) throw new Error(`agent-script.json has no change "${key}"`);
  return c;
};
const count = (hay, needle) => hay.split(needle).length - 1;

/** Every set of accepted changes the demo can end round 1 with: any of date and source, plus 58, 85 or neither. */
function variantKeys() {
  const out = [];
  for (const date of [false, true]) for (const source of [false, true]) for (const vol of [null, 'v58', 'v85']) {
    const keys = [date && 'date', source && 'source', vol].filter(Boolean);
    if (keys.length) out.push(keys.join('-'));
  }
  return out;
}
const FULL = 'date-source-v58'; // the canonical version 2, kept as v2.pdf
const fileFor = (key) => (key === FULL ? 'v2.pdf' : `demo/v2-${key}.pdf`);

function applyHtml(keys) {
  let html = v1Html.replace('It is the source of v1.pdf.', 'It is the source of v2.pdf (version 1 with the accepted changes).');
  for (const k of keys) {
    const [from, to] = change(k).html;
    if (count(html, from) !== 1) throw new Error(`change ${k}: its html "${from}" must occur exactly once in v1.html`);
    html = html.replace(from, to);
  }
  return html;
}

// ---------- 0. A test project, or one PDF ----------
async function printFile(input, output) {
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch({ channel: process.env.PW_CHROME_CHANNEL || undefined });
  const page = await browser.newPage();
  await page.goto(pathToFileURL(resolve(input)).href);
  await page.evaluate(async () => { await document.fonts.ready; });
  await page.pdf({ path: resolve(output), preferCSSPageSize: true, printBackground: true, tagged: true, outline: false });
  await browser.close();
}
const arg = (flag) => { const i = process.argv.indexOf(flag); return i < 0 ? null : process.argv.slice(i + 1); };
if (arg('--pdf')) {
  const [input, output] = arg('--pdf');
  if (!input || !output) throw new Error('usage: make-sample.mjs --pdf <in.html> <out.pdf>');
  await printFile(input, output);
  console.log(`make-sample: printed ${output}`);
  process.exit(0);
}
if (arg('--project')) {
  const [to] = arg('--project');
  if (!to) throw new Error('usage: make-sample.mjs --project <empty folder>');
  if (existsSync(to) && readdirSync(to).length) throw new Error(`${to} is not empty`);
  const name = 'Riverbend grant application';
  mkdirSync(join(to, 'fonts'), { recursive: true });
  for (const f of readdirSync(join(root, 'samples', 'fonts'))) cpSync(join(root, 'samples', 'fonts', f), join(to, 'fonts', f));
  writeFileSync(join(to, `${name}.html`), v1Html.replaceAll('../fonts/', 'fonts/').replace('It is the source of v1.pdf.', `It is the source of ${name}.pdf: run npm run pdf after editing it.`));
  const me = fileURLToPath(import.meta.url);
  writeFileSync(join(to, 'package.json'), JSON.stringify({
    name: 'riverbend-grant-application', private: true,
    scripts: { pdf: `node ${JSON.stringify(me)} --pdf ${JSON.stringify(`${name}.html`)} ${JSON.stringify(`${name}.pdf`)}` },
  }, null, 2) + '\n');
  await printFile(join(to, `${name}.html`), join(to, `${name}.pdf`));
  console.log(`make-sample: made a test project in ${to} (edit the HTML, then npm run pdf)`);
  process.exit(0);
}

// ---------- 1. Print (optional) ----------
if (process.argv.includes('--print')) {
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch({ channel: process.env.PW_CHROME_CHANNEL || undefined });
  const page = await browser.newPage();
  const base = pathToFileURL(join(dir, 'v1.html')).href;
  const print = async (html, out) => {
    await page.goto(base);
    // setContent keeps the page's URL, so ../fonts/ still resolves next to v1.html.
    if (html !== null) await page.setContent(html, { waitUntil: 'load' });
    await page.evaluate(async () => { await document.fonts.ready; });
    await page.pdf({ path: join(dir, out), preferCSSPageSize: true, printBackground: true, tagged: true, outline: false });
  };
  for (const f of readdirSync(demoDir)) if (f.endsWith('.pdf')) rmSync(join(demoDir, f));
  await print(null, 'v1.pdf');
  writeFileSync(join(dir, 'v2.html'), applyHtml(FULL.split('-')));
  for (const key of variantKeys()) await print(applyHtml(key.split('-')), fileFor(key));
  await browser.close();
}

// ---------- 2. Read the PDFs ----------
const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Page text and item boxes, as PROTOCOL.md §4 builds them. */
async function readPdf(file) {
  const bytes = new Uint8Array(readFileSync(join(dir, file)));
  const task = pdfjs.getDocument({ data: bytes.slice(), enableXfa: false });
  const doc = await task.promise;
  const pages = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const vp = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    let text = '';
    const items = [];
    for (const it of tc.items) {
      if (!('str' in it)) continue;
      const str = it.str.replace(CONTROL, ' ');
      const [x, yTop] = vp.convertToViewportPoint(it.transform[4], it.transform[5] + it.height);
      const [x2, yBase] = vp.convertToViewportPoint(it.transform[4] + it.width, it.transform[5]);
      items.push({ str, start: text.length, end: text.length + str.length,
        x0: x / vp.width, x1: x2 / vp.width, y0: yTop / vp.height, y1: yBase / vp.height });
      text += str + (it.hasEOL ? '\n' : '');
    }
    pages.push({ n, w: round2(vp.width), h: round2(vp.height), text, items });
  }
  await task.destroy();
  return { sha: sha256(bytes), pages, bytes };
}
function round2(v) { return Math.round(v * 100) / 100; }
function round4(v) { return Math.round(v * 10000) / 10000; }

/** Fonts must be embedded TrueType or OpenType subsets with a ToUnicode map, never Type 3 (synthesised) fonts. */
function checkFonts(file, bytes) {
  const raw = Buffer.from(bytes).toString('latin1');
  if (/\/Subtype\s*\/Type3/.test(raw)) throw new Error(`${file}: has a Type 3 font (a weight or style the HTML asks for isn't in samples/fonts)`);
  const fonts = raw.match(/\/Type\s*\/Font\b(?!Descriptor)/g)?.length ?? 0;
  const descriptors = raw.match(/\/Type\s*\/FontDescriptor\b/g)?.length ?? 0;
  const embedded = raw.match(/\/FontFile[23]?\s/g)?.length ?? 0;
  if (!fonts || descriptors !== embedded) throw new Error(`${file}: ${descriptors - embedded} font(s) not embedded`);
  if (!/\/ToUnicode/.test(raw)) throw new Error(`${file}: no ToUnicode map, so text can't be extracted`);
  if (/\/Users\/|\/home\//.test(raw)) throw new Error(`${file}: contains a local path`);
}

/** A phrase in the page text; any run of spaces in it matches any run of whitespace. */
function find(p, phrase) {
  const esc = phrase.split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
  const hits = [...p.text.matchAll(new RegExp(esc, 'g'))].map((m) => [m.index, m.index + m[0].length]);
  if (hits.length !== 1) throw new Error(`"${phrase}" is on page ${p.n} ${hits.length} times, not once`);
  return hits[0];
}
const itemsIn = (p, [s, e]) => p.items.filter((it) => it.end > s && it.start < e && it.str.trim() !== '');
const around = (p, s, e) => ({ before: p.text.slice(Math.max(0, s - 300), s), after: p.text.slice(e, e + 300) });
/** The pin's tip on the first letter of `phrase`, a third of the way up from its baseline (as a click would be). */
function pinAt(p, phrase) {
  const [s] = find(p, phrase);
  const it = itemsIn(p, [s, s + 1])[0];
  const frac = (s - it.start) / Math.max(1, it.str.length);
  return { x: round4(it.x0 + (it.x1 - it.x0) * frac + 0.004), y: round4(it.y1 - (it.y1 - it.y0) * 0.35) };
}

const v1 = await readPdf('v1.pdf');
checkFonts('v1.pdf', v1.bytes);
if (v1.pages.length !== 2) throw new Error(`v1.pdf has ${v1.pages.length} pages, not 2`);

// Every quote is on its page exactly once, and every html pair is in v1.html exactly once.
for (const c of script.changes) {
  find(v1.pages[c.page - 1], c.quote);
  if (count(v1Html, c.html[0]) !== 1) throw new Error(`change ${c.key}: html not found exactly once in v1.html`);
}

const variants = {};
for (const key of variantKeys()) {
  const file = fileFor(key);
  const pdf = await readPdf(file);
  checkFonts(file, pdf.bytes);
  // Each accepted change's new text is in version 2, and each unaccepted change's isn't.
  for (const c of script.changes) {
    const all = pdf.pages.map((p) => p.text.replace(/\s+/g, ' ')).join(' ');
    const has = all.includes(c.replacement.replace(/\s+/g, ' '));
    if (has !== key.split('-').includes(c.key)) throw new Error(`${file}: change ${c.key} is ${has ? '' : 'not '}applied`);
  }
  variants[key] = { file: file.split('/').pop(), sha256: pdf.sha };
}

// ---------- 3. The demo's starting state: three unsent notes on version 1 ----------
const p = (n) => v1.pages[n - 1];
const ids = { date: 'n-sampl3d1', volunteers: 'n-sampl3v2', source: 'n-sampl3s3' };
const notes = {
  format: 1,
  app: `Heresay ${pkg.version}`,
  review: { id: 'h-r1verb3n', pdf: '../Riverbend grant application.pdf' },
  round: { n: 1, pdfSha256: v1.sha },
  send: null,
  nextNumber: script.notes.length + 1,
  notes: script.notes.map((n) => {
    const page = p(n.page);
    const [s, e] = find(page, n.sentence);
    return {
      id: ids[n.key], number: n.number, rev: 1, sentRev: 0, deleted: false,
      page: n.page, anchor: pinAt(page, n.pin),
      context: { kind: 'sentence', text: page.text.slice(s, e), start: s, end: e, ...around(page, s, e) },
      transcript: { text: n.text, state: 'done', edited: false, engine: null, locale: null },
      audio: null, crop: null, replies: [], earlier: [],
    };
  }),
  decisions: {},
  check: [],
};
const text = { format: 1, pdfSha256: v1.sha, extractor: `pdfjs-dist ${pdfjs.version}`,
  pages: v1.pages.map(({ n, w, h, text }) => ({ n, w, h, text })) };

const state = {
  about: 'Made by scripts/make-sample.mjs from the PDFs in samples/riverbend. Do not edit by hand.',
  pdfName: 'Riverbend grant application.pdf',
  v1: { file: 'v1.pdf', sha256: v1.sha },
  v2: variants,
  notes,
  text,
};
writeFileSync(join(demoDir, 'state.json'), JSON.stringify(state, null, 1) + '\n');
console.log(`make-sample: v1.pdf ${v1.sha.slice(0, 12)}…, ${Object.keys(variants).length} versions 2, ` +
  `pages ${v1.pages.map((pg) => pg.text.length).join(' + ')} characters → samples/riverbend/demo/state.json`);

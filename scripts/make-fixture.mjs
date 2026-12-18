#!/usr/bin/env node
// Builds the protocol fixture: protocol/fixtures/riverbend.pdf and the review folder next to it.
//
//   node scripts/make-fixture.mjs                       rebuild the JSON, crops and copies from the existing PDF
//   node scripts/make-fixture.mjs --print --fonts DIR   first re-print the PDF from riverbend.html with headless Chrome
//                                                       (DIR holds Lato-Regular.ttf and Lato-RegularItalic.ttf, OFL-1.1)
//   node scripts/make-fixture.mjs --audio               also remake the short test tone (needs ffmpeg)
//
// Everything in the fixture is invented. The audio is a generated tone, never a synthetic voice.
// Text comes from pdfjs-dist getTextContent(), exactly as PROTOCOL.md §4 says, so quotes really match.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fx = join(root, 'protocol/fixtures');
const pdfPath = join(fx, 'riverbend.pdf');
const folder = join(fx, 'riverbend.heresay');
const args = process.argv.slice(2);
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

// ---------- 1. Print the PDF (optional) ----------
if (args.includes('--print')) {
  const fontDir = args[args.indexOf('--fonts') + 1];
  if (!args.includes('--fonts') || !fontDir) throw new Error('--print needs --fonts <dir>');
  const chrome = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const tmp = mkdtempSync(join(tmpdir(), 'heresay-fixture-'));
  mkdirSync(join(tmp, 'fonts'));
  copyFileSync(join(fx, 'riverbend.html'), join(tmp, 'riverbend.html'));
  for (const f of ['Lato-Regular.ttf', 'Lato-RegularItalic.ttf']) copyFileSync(join(fontDir, f), join(tmp, 'fonts', f));
  execFileSync(chrome, ['--headless=new', '--no-pdf-header-footer', '--allow-file-access-from-files',
    `--user-data-dir=${join(tmp, 'profile')}`, '--no-first-run', '--disable-extensions',
    `--print-to-pdf=${pdfPath}`, join(tmp, 'riverbend.html')], { stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, TZ: 'UTC' } });
  rmSync(tmp, { recursive: true, force: true });
}

// ---------- 2. Page text ----------
const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
const bytes = new Uint8Array(readFileSync(pdfPath));
const sha = createHash('sha256').update(bytes).digest('hex');
const loadingTask = pdfjs.getDocument({ data: bytes.slice(), enableXfa: false });
const doc = await loadingTask.promise;
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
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
  pages.push({ n, w: round2(vp.width), h: round2(vp.height), text, items, page, vp });
}
function round2(v) { return Math.round(v * 100) / 100; }
function round4(v) { return Math.round(v * 10000) / 10000; }

// Find a phrase in the page text, letting any run of spaces match any run of whitespace.
function find(p, phrase, { all = false } = {}) {
  const esc = phrase.split(/\s+/).map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
  const hits = [...p.text.matchAll(new RegExp(esc, 'g'))].map(m => [m.index, m.index + m[0].length]);
  if (all) return hits;
  if (hits.length !== 1) throw new Error(`"${phrase}" found ${hits.length} times on page ${p.n}`);
  return hits[0];
}
function itemsIn(p, [s, e]) { return p.items.filter(it => it.end > s && it.start < e && it.str.trim() !== ''); }
function around(p, s, e) { return { before: p.text.slice(Math.max(0, s - 300), s), after: p.text.slice(e, e + 300) }; }
function sentence(p, phrase) {
  const [s, e] = find(p, phrase);
  return { kind: 'sentence', text: p.text.slice(s, e), start: s, end: e, ...around(p, s, e) };
}
// A pin placed on the first letter of `word` inside the page text, in the middle of the line.
function pinAt(p, word) {
  const [s] = find(p, word);
  const it = itemsIn(p, [s, s + 1])[0];
  const frac = (s - it.start) / Math.max(1, it.str.length);
  return { x: round4(it.x0 + (it.x1 - it.x0) * frac + 0.004), y: round4(it.y1 - (it.y1 - it.y0) * 0.35) };
}
function boxAround(list, pad = 0.01) {
  const x0 = Math.min(...list.map(i => i.x0)) - pad, x1 = Math.max(...list.map(i => i.x1)) + pad;
  const y0 = Math.min(...list.map(i => i.y0)) - pad, y1 = Math.max(...list.map(i => i.y1)) + pad;
  return { x: round4(x0), y: round4(y0), w: round4(x1 - x0), h: round4(y1 - y0) };
}

const p1 = pages[0], p2 = pages[1];

// ---------- 3. Notes ----------
const ids = { review: 'h-7rvb2k4q', date: 'n-d4te1c2m', vol: 'n-v0lc8nt5', src: 'n-s0urce4x', budget: 'n-b0dg3t7r',
  whole: 'n-wh0led0c', timeline: 'n-t1mel1n6', deleted: 'n-de1eted9', reply: 'u-r3ply58a' };

const tableSpan = [find(p2, 'Item')[0], find(p2, 'Total 14,730.00')[1]];
const tableItems = itemsIn(p2, tableSpan);
const budgetBox = boxAround(tableItems);
const budgetContext = { kind: 'box', text: p2.text.slice(...tableSpan), start: tableSpan[0], end: tableSpan[1], ...around(p2, ...tableSpan) };

const stage2 = itemsIn(p2, find(p2, 'Stage 2'))[0];
const rowItems = p2.items.filter(it => it.str.trim() !== '' && Math.abs((it.y0 + it.y1) / 2 - (stage2.y0 + stage2.y1) / 2) < 0.004)
  .sort((a, b) => a.x0 - b.x0);
const rowSpan = [Math.min(...rowItems.map(i => i.start)), Math.max(...rowItems.map(i => i.end))];
// Cells: items split where the gap is wider than 3 x the median character width (PROTOCOL.md §9.4).
const charW = rowItems.map(i => (i.x1 - i.x0) / i.str.length).sort((a, b) => a - b)[rowItems.length >> 1];
const cells = [];
rowItems.forEach((it, k) => {
  if (k === 0 || it.x0 - rowItems[k - 1].x1 > 3 * charW) cells.push([it.start, it.end]); else cells[cells.length - 1][1] = it.end;
});
const rowText = cells.map(([s, e]) => p2.text.slice(s, e).trim()).join(' | ');
const rowContext = { kind: 'row', text: rowText, start: rowSpan[0], end: rowSpan[1], ...around(p2, ...rowSpan) };

const typed = text => ({ text, state: 'done', edited: true, engine: null, locale: null });
const note = (o) => ({ id: o.id, number: o.number, rev: o.rev ?? 1, sentRev: o.sentRev ?? 1, deleted: o.deleted ?? false,
  page: o.page ?? null, anchor: o.anchor ?? null, context: o.context ?? null, transcript: o.transcript,
  audio: o.audio ?? null, crop: o.crop ?? null, replies: o.replies ?? [], earlier: [] });

const notes = {
  format: 1,
  app: `Heresay ${pkg.version}`,
  review: { id: ids.review, pdf: '../riverbend.pdf' },
  round: { n: 1, pdfSha256: sha },
  send: { seq: 2, next: 'answer' },
  nextNumber: 8,
  notes: [
    note({ id: ids.date, number: 1, page: 1, anchor: pinAt(p1, '12 March 2027'),
      context: sentence(p1, 'Construction starts on 12 March 2027 and finishes by 30 June 2027.'),
      transcript: { text: 'The build day moved. Construction starts on the 14th of March, not the 12th.', state: 'done',
        edited: false, engine: 'SpeechTranscriber', locale: 'en-US' },
      audio: { id: `${ids.date}-1`, durationMs: 2000, silent: false }, crop: `crops/${ids.date}.png` }),
    note({ id: ids.vol, number: 2, rev: 2, sentRev: 2, page: 1, anchor: pinAt(p1, '85 volunteers'),
      context: sentence(p1, 'Our 85 volunteers gave 3,400 hours last year.'),
      transcript: typed('Is the volunteer number right? Page 2 says 58.'), crop: `crops/${ids.vol}.png`,
      replies: [{ id: ids.reply, rev: 2, text: '58 is right. Use 58 on both pages.', audio: null }] }),
    note({ id: ids.src, number: 3, page: 1, anchor: pinAt(p1, '40 percent'),
      context: sentence(p1, 'Community gardens raise fresh vegetable intake by 40 percent.'),
      transcript: typed('Where does the 40 percent come from? It needs a source.'), crop: `crops/${ids.src}.png` }),
    note({ id: ids.budget, number: 4, page: 2, anchor: budgetBox, context: budgetContext,
      transcript: typed('Add a row for public liability insurance, about 600 dollars.'), crop: `crops/${ids.budget}.png` }),
    note({ id: ids.whole, number: 5, transcript: typed('Use the fund’s full name the first time it appears.') }),
    note({ id: ids.timeline, number: 6, sentRev: 0, page: 2, anchor: pinAt(p2, 'May 2027'), context: rowContext,
      transcript: typed('Move stage 2 to July.') }),
    note({ id: ids.deleted, number: 7, sentRev: 0, deleted: true, page: 1, anchor: { x: 0.5, y: 0.02 },
      context: { kind: 'none', text: '', start: 0, end: 0, before: '', after: '' }, transcript: typed('Test') }),
  ],
  decisions: { 'r1-c1': { verdict: 'accepted' }, 'r1-c2': { verdict: 'rejected' } },
  check: [],
};

// ---------- 4. The agent's reply ----------
const agent = {
  format: 1,
  round: 1,
  agent: { name: 'Claude Code', source: 'riverbend.html', build: 'npm run pdf' },
  changes: [
    { id: 'r1-c1', note: 1, rev: 1, page: 1, quote: 'Construction starts on 12 March 2027',
      replacement: 'Construction starts on 14 March 2027', why: 'You said the build day moved to the 14th.' },
    { id: 'r1-c2', note: ids.budget, rev: 1, page: 2,
      describe: 'Add a row "Public liability insurance | 600.00" above Total, and raise the total to 15,330.00.',
      area: budgetBox, why: 'You asked for an insurance row.' },
    { id: 'r1-c3', note: 2, rev: 2, page: 1, quote: 'Our 85 volunteers', replacement: 'Our 58 volunteers',
      why: 'You confirmed that 58 is right; page 2 already says 58.' },
  ],
  messages: [
    { id: 'r1-m1', note: 2, rev: 1, kind: 'question', text: 'Page 1 says 85 volunteers and page 2 says 58 active volunteers. Which number is right?' },
    { id: 'r1-m2', note: 3, rev: 1, kind: 'answer', text: 'The source file cites a 2024 county health survey for the 40 percent figure, but the citation was left out of the PDF. Say if you want it added as a footnote.' },
    { id: 'r1-m3', note: 5, rev: 1, kind: 'decline', text: 'The fund’s full name is already used the first time it appears, in the subtitle on page 1.' },
  ],
  finished: { send: 2, summary: '1 change' },
  applied: {},
};
for (const c of agent.changes) if (c.quote) find(pages[c.page - 1], c.quote); // throws unless found exactly once

const textJson = { format: 1, pdfSha256: sha, extractor: `pdfjs-dist ${pdfjs.version}`,
  pages: pages.map(p => ({ n: p.n, w: p.w, h: p.h, text: p.text })) };

// ---------- 5. Write the folder ----------
const json = v => JSON.stringify(v, null, 2) + '\n';
mkdirSync(join(folder, 'crops'), { recursive: true });
mkdirSync(join(folder, 'audio'), { recursive: true });
mkdirSync(join(folder, 'history/round-1'), { recursive: true });
writeFileSync(join(folder, 'notes.json'), json(notes));
writeFileSync(join(folder, 'agent.json'), json(agent));
writeFileSync(join(folder, 'text.json'), json(textJson));
copyFileSync(pdfPath, join(folder, 'history/round-1/document.pdf'));
// Filled as the app fills it (PROTOCOL.md §11): the paths sit inside single quotes, so each ' becomes '\''.
const shellQuoted = (s) => s.replaceAll("'", "'\\''");
const template = readFileSync(join(root, 'protocol/AGENT-INSTRUCTIONS.md'), 'utf8');
writeFileSync(join(folder, 'AGENT-INSTRUCTIONS.md'), template
  .replaceAll('{{pdfName}}', 'riverbend.pdf')
  .replaceAll('{{helperPath}}', shellQuoted('/Applications/Heresay.app/Contents/MacOS/heresay-mcp'))
  .replaceAll('{{folderPath}}', shellQuoted('/Volumes/Example/Grants/riverbend.heresay')));

// ---------- 6. Crops (PROTOCOL.md §9.5): rendered 1,000 px wide, pin or box in blue ----------
const BLUE = '#0B63CE';
for (const n of notes.notes.filter(n => n.crop)) {
  const p = pages[n.page - 1];
  const a = n.anchor;
  const isBox = a.w !== undefined;
  const band = 0.4 * p.vp.width / p.vp.height; // 40% of the page width, as a fraction of the height
  let [cx0, cy0, cx1, cy1] = isBox
    ? [a.x - a.w * 0.1, a.y - a.h * 0.1, a.x + a.w * 1.1, a.y + a.h * 1.1]
    : [0, a.y - band / 2, 1, a.y + band / 2];
  [cx0, cy0, cx1, cy1] = [Math.max(0, cx0), Math.max(0, cy0), Math.min(1, cx1), Math.min(1, cy1)];
  const scale = 1000 / ((cx1 - cx0) * p.vp.width);
  const W = 1000, H = Math.round((cy1 - cy0) * p.vp.height * scale);
  const vp = p.page.getViewport({ scale, offsetX: -cx0 * p.vp.width * scale, offsetY: -cy0 * p.vp.height * scale });
  const cc = doc.canvasFactory.create(W, H);
  cc.context.fillStyle = '#FFFFFF';
  cc.context.fillRect(0, 0, W, H);
  await p.page.render({ canvas: cc.canvas, canvasContext: cc.context, viewport: vp }).promise;
  const px = x => (x - cx0) * p.vp.width * scale, py = y => (y - cy0) * p.vp.height * scale;
  const ctx = cc.context;
  ctx.strokeStyle = BLUE; ctx.fillStyle = BLUE; ctx.lineWidth = 3;
  if (isBox) {
    ctx.strokeRect(px(a.x), py(a.y), a.w * p.vp.width * scale, a.h * p.vp.height * scale);
  } else {
    const tx = px(a.x), ty = py(a.y), r = 11;
    const bx = tx - 12, by = ty - 20;
    ctx.beginPath(); ctx.arc(bx, by, r, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.moveTo(bx + 4, by + r - 2); ctx.lineTo(tx, ty); ctx.lineTo(bx + r - 1, by + 3); ctx.closePath(); ctx.fill();
  }
  writeFileSync(join(folder, n.crop), cc.canvas.toBuffer('image/png'));
}

// ---------- 7. Audio: a quiet two-second tone (no synthetic voices: see THIRD_PARTY_NOTICES.md) ----------
const audio = join(folder, 'audio', `${ids.date}-1.m4a`);
if (args.includes('--audio') || !existsSync(audio)) {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=2:sample_rate=44100',
    '-af', 'volume=0.25,afade=t=in:d=0.1,afade=t=out:st=1.9:d=0.1', '-ac', '1', '-c:a', 'aac', '-b:a', '64k',
    '-map_metadata', '-1', '-fflags', '+bitexact', '-flags:a', '+bitexact', audio]);
}

await loadingTask.destroy();
console.log(`fixture written: ${folder}\n  pdf sha256 ${sha}\n  pages ${pages.map(p => p.text.length).join(', ')} characters`);

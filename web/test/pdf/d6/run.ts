#!/usr/bin/env node
// The D6 check: do redlines land on the right words? Needs Google Chrome (or Playwright's Chromium) and Playwright's
// WebKit. Not part of `npm test`, because it needs browsers.
//
//   PW_CHROME_CHANNEL=chrome PORT=5101 node web/test/pdf/d6/run.ts [--keep] [--only name,name] [--no-webkit] [--shots]
//
// 1. Prints every document in corpus.ts to PDF with Chrome, after measuring each quote's rectangles in the print layout.
// 2. Opens each PDF in the real viewer (harness.ts), in Chromium and WebKit, and places each quote as the app would.
// 3. Checks the fixture PDF: text.json built in the browser, its agent quotes and its crops.
// 4. Scrolls the 200-page document from top to bottom in both browsers and records frame times.
// Exits 1 unless at least 95% of all quotes land right and no quote that was found landed wrong.
// Work files go to D6_OUT, or a new temporary folder that is removed afterwards unless --keep is given.
import { chromium, webkit, type Browser, type Page } from '@playwright/test';
import * as esbuild from 'esbuild';
import { createServer, type Server } from 'node:http';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, normalize, sep } from 'node:path';
import { CORPUS, toHtml } from './corpus.ts';
import type { Outcome, Target } from './harness.ts';
import { repo } from '../../lib/repo.ts';
import type { AgentFile, NotesFile, TextFile } from '../../../src/protocol/types.ts';

const args = process.argv.slice(2);
const keep = args.includes('--keep') || !!process.env.D6_OUT;
const only = args.includes('--only') ? new Set((args[args.indexOf('--only') + 1] ?? '').split(',')) : null;
const withWebkit = !args.includes('--no-webkit');
const shots = args.includes('--shots');
const port = Number(process.env.PORT ?? 5101);
const out = process.env.D6_OUT ?? mkdtempSync(join(tmpdir(), 'heresay-d6-'));
const AIM = 0.95;
mkdirSync(join(out, 'corpus'), { recursive: true });

// ------------------------------------------------------------------------------------------------ build the harness

async function build(): Promise<void> {
  await esbuild.build({
    entryPoints: [repo('web/test/pdf/d6/harness.ts')],
    outfile: join(out, 'harness.js'),
    bundle: true, format: 'esm', platform: 'browser', target: 'safari18', logLevel: 'warning',
    plugins: [{ name: 'pdfjs-external', setup(b) { b.onResolve({ filter: /^pdfjs-dist(\/.*)?$/ }, () => ({ path: './pdfjs/pdf.min.mjs', external: true })); } }],
  });
  const pj = repo('node_modules/pdfjs-dist');
  const to = join(out, 'pdfjs');
  mkdirSync(to, { recursive: true });
  for (const f of ['pdf.min.mjs', 'pdf.worker.min.mjs']) cpSync(join(pj, 'legacy/build', f), join(to, f));
  for (const d of ['cmaps', 'iccs', 'standard_fonts', 'wasm']) cpSync(join(pj, d), join(to, d), { recursive: true });
  writeFileSync(join(out, 'index.html'), `<!DOCTYPE html><html><head><meta charset="utf-8"><title>D6</title>
<style>html,body{margin:0;background:#888}#scroller{width:1000px;height:900px;overflow:auto;background:#999;--hs-page-gap:20px}
.hs-pages{padding:24px 24px 140px}</style></head>
<body><div id="scroller"></div><script type="module" src="harness.js"></script></body></html>`);
  cpSync(repo('protocol/fixtures/riverbend.pdf'), join(out, 'riverbend.pdf'));
}

const TYPES: Record<string, string> = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.pdf': 'application/pdf', '.wasm': 'application/wasm',
  '.json': 'application/json', '.bcmap': 'application/octet-stream', '.icc': 'application/octet-stream', '.pfb': 'application/octet-stream', '.ttf': 'font/ttf',
};

function serve(): Promise<Server> {
  const server = createServer((req, res) => {
    const path = normalize(join(out, decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)));
    const file = path.endsWith(sep) ? join(path, 'index.html') : path;
    if (!file.startsWith(out + sep) || !existsSync(file)) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(readFileSync(file));
  });
  return new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve(server)); });
}

// ------------------------------------------------------------------------------------------------ print the corpus

async function printCorpus(browser: Browser): Promise<Map<string, Target[]>> {
  const targets = new Map<string, Target[]>();
  const page = await browser.newPage();
  await page.emulateMedia({ media: 'print' });
  for (const d of CORPUS) {
    if (only && !only.has(d.name)) continue;
    await page.setContent(toHtml(d), { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);
    const ts = await page.evaluate(() => {
      const pages = [...document.querySelectorAll('.page')];
      return [...document.querySelectorAll<HTMLElement>('.q')].map((el, id) => {
        const box = el.closest('.page')!;
        const pr = box.getBoundingClientRect();
        const rects = [...el.getClientRects()].filter(r => r.width >= 1 && r.height >= 1).map(r => ({
          x: (r.left - pr.left) / pr.width, y: (r.top - pr.top) / pr.height, w: r.width / pr.width, h: r.height / pr.height,
        }));
        return { id, page: pages.indexOf(box) + 1, quote: (el.textContent ?? '').replace(/\s+/g, ' ').trim(), rects };
      });
    });
    // Remove the marks: plain spans, so the text and layout stay exactly as measured.
    await page.evaluate(() => {
      for (const el of document.querySelectorAll('.q')) el.replaceWith(...el.childNodes);
      document.body.normalize();
    });
    const clipped = ts.filter(t => t.rects.length === 0 || t.rects.some(r => r.y < 0 || r.y + r.h > 1));
    if (clipped.length) throw new Error(`${d.name}: quotes outside their page: ${clipped.map(t => t.quote).join(' / ')}`);
    await page.pdf({ path: join(out, 'corpus', `${d.name}.pdf`), preferCSSPageSize: true, printBackground: true });
    targets.set(d.name, ts);
  }
  await page.close();
  return targets;
}

// ------------------------------------------------------------------------------------------------ run

async function harness(browser: Browser): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1100, height: 1000 } });
  page.on('pageerror', e => console.error(`  page error: ${e.message}`));
  await page.goto(`http://127.0.0.1:${port}/index.html`);
  await page.waitForSelector('body[data-ready="1"]');
  return page;
}

interface DocResult { name: string; what: string; total: number; ok: number; meanIou: number; minIou: number; failures: Outcome[] }

async function runD6(browser: Browser, targets: Map<string, Target[]>): Promise<DocResult[]> {
  const page = await harness(browser);
  const results: DocResult[] = [];
  for (const d of CORPUS) {
    const ts = targets.get(d.name);
    if (!ts) continue;
    const outcomes = await page.evaluate(
      ([url, t]) => (window as unknown as { d6: (u: string, t: Target[]) => Promise<Outcome[]> }).d6(url, t),
      [`corpus/${d.name}.pdf`, ts] as const,
    );
    const placed = outcomes.filter(o => o.tier !== null).map(o => o.iou);
    results.push({
      name: d.name, what: d.what, total: outcomes.length, ok: outcomes.filter(o => o.ok).length,
      meanIou: placed.reduce((a, b) => a + b, 0) / (placed.length || 1), minIou: Math.min(...placed), failures: outcomes.filter(o => !o.ok),
    });
    if (shots) {
      // Each page with a failure, else the first page: true lines in green, the viewer's rectangles in red.
      mkdirSync(join(out, 'shots'), { recursive: true });
      const pages = [...new Set(outcomes.filter(o => !o.ok).map(o => o.page))].slice(0, 3);
      for (const p of pages.length ? pages : [1]) {
        await page.evaluate(([url, o, n]) => (window as unknown as { show: Function }).show(url, o, n), [`corpus/${d.name}.pdf`, outcomes, p] as const);
        await page.waitForTimeout(300);
        await page.locator('#scroller').screenshot({ path: join(out, 'shots', `${browser.browserType().name()}-${d.name}-p${p}.png`) });
      }
    }
  }
  await page.close();
  return results;
}

async function runFixture(browser: Browser): Promise<string[]> {
  const page = await harness(browser);
  const agent = JSON.parse(readFileSync(repo('protocol/fixtures/riverbend.heresay/agent.json'), 'utf8')) as AgentFile;
  const notes = JSON.parse(readFileSync(repo('protocol/fixtures/riverbend.heresay/notes.json'), 'utf8')) as NotesFile;
  const expected = JSON.parse(readFileSync(repo('protocol/fixtures/riverbend.heresay/text.json'), 'utf8')) as TextFile;
  const quotes = (agent.changes ?? []).flatMap(c => 'quote' in c && typeof c.quote === 'string' ? [{ page: c.page, quote: c.quote }] : []);
  const pins = notes.notes.flatMap(n => n.page !== null && n.anchor ? [{ page: n.page, anchor: n.anchor }] : []);
  const r = await page.evaluate(([q, p]) => (window as unknown as { fixture: Function }).fixture('riverbend.pdf', q, p), [quotes, pins] as const) as {
    sha256: string; text: TextFile; quotes: { quote: string; found: boolean; rects: unknown[] }[]; crops: { bytes: number; w: number; h: number; png: string }[];
  };
  await page.close();
  if (shots) {
    mkdirSync(join(out, 'shots'), { recursive: true });
    r.crops.forEach((c, i) => writeFileSync(join(out, 'shots', `${browser.browserType().name()}-fixture-crop-${i + 1}.png`), Buffer.from(c.png, 'base64')));
  }
  const problems: string[] = [];
  if (JSON.stringify({ ...r.text, pdfSha256: expected.pdfSha256 }) !== JSON.stringify(expected)) problems.push('text.json built in the browser differs from the fixture');
  if (r.sha256 !== expected.pdfSha256) problems.push(`sha256 ${r.sha256} is not the fixture's`);
  for (const q of r.quotes) if (!q.found || q.rects.length === 0) problems.push(`quote "${q.quote}" has no rectangles`);
  for (const c of r.crops) if (c.w !== 1000 || c.bytes > 2 * 1024 * 1024) problems.push(`crop ${c.w}×${c.h}, ${c.bytes} bytes`);
  return problems.length ? problems : [`ok: text.json matches; ${r.quotes.length} quotes placed; ${r.crops.length} crops (${r.crops.map(c => `${c.w}×${c.h}`).join(', ')})`];
}

async function runScroll(browser: Browser): Promise<Record<string, number>> {
  const page = await harness(browser);
  const r = await page.evaluate(() => (window as unknown as { scroll: (u: string) => Promise<Record<string, number>> }).scroll('corpus/long-200.pdf'));
  await page.close();
  return r;
}

/** Passes when at least 95% of all quotes land right and every quote that was found landed right. A quote that isn't
 *  found means the PDF's text differs from the source (for example a ligature with no text in the PDF): listed, but
 *  not a landing error. */
function report(engine: string, results: DocResult[]): boolean {
  console.log(`\nD6 in ${engine}: share of quotes whose redline lands on the right rectangles (aim ${AIM * 100}%)`);
  let sum = 0, n = 0, misplaced = 0;
  for (const r of results) {
    sum += r.ok; n += r.total;
    misplaced += r.failures.filter(f => f.tier !== null).length;
    console.log(`  ${r.name.padEnd(17)} ${String(r.ok).padStart(3)}/${String(r.total).padEnd(3)} ${((r.ok / r.total) * 100).toFixed(1).padStart(5)}%  IoU mean ${r.meanIou.toFixed(2)} min ${r.minIou.toFixed(2)}  ${r.what}`);
    for (const f of r.failures) console.log(`      ✗ p${f.page} "${f.quote}": ${f.why}${f.ambiguous ? ' (ambiguous)' : ''}${f.tier === 2 ? ' (tier 2)' : ''}`);
  }
  console.log(`  ${'all'.padEnd(17)} ${String(sum).padStart(3)}/${String(n).padEnd(3)} ${((sum / n) * 100).toFixed(1).padStart(5)}%  (${misplaced} found but misplaced)`);
  return sum / n >= AIM && misplaced === 0;
}

const fmt = (r: Record<string, number>) => Object.entries(r).map(([k, v]) => `${k} ${Number.isInteger(v) ? v : v.toFixed(1)}`).join(', ');

let server: Server | null = null;
const browsers: Browser[] = [];
let failed = false;
try {
  await build();
  server = await serve();
  const chrome = await chromium.launch({ channel: process.env.PW_CHROME_CHANNEL || undefined });
  browsers.push(chrome);
  const targets = await printCorpus(chrome);
  writeFileSync(join(out, 'targets.json'), JSON.stringify(Object.fromEntries(targets), null, 1));
  const engines: [string, Browser][] = [['Chromium', chrome]];
  if (withWebkit) { const wk = await webkit.launch(); browsers.push(wk); engines.push(['WebKit', wk]); }
  for (const [name, b] of engines) {
    const res = await runD6(b, targets);
    writeFileSync(join(out, `d6-${name.toLowerCase()}.json`), JSON.stringify(res, null, 1));
    if (!report(name, res)) failed = true;
    if (!only) {
      const fx = await runFixture(b);
      console.log(`\nFixture in ${name}: ${fx.join('; ')}`);
      if (!fx[0]!.startsWith('ok')) failed = true;
    }
    if (targets.has('long-200')) console.log(`\n200-page scroll in ${name}: ${fmt(await runScroll(b))}`);
  }
} catch (e) {
  console.error(e);
  failed = true;
} finally {
  for (const b of browsers) await b.close().catch(() => {});
  await new Promise(r => server ? server.close(r) : r(null));
  if (!keep) rmSync(out, { recursive: true, force: true });
  else console.log(`\nWork files: ${out} (${readdirSync(join(out, 'corpus')).length} PDFs)`);
}
process.exitCode = failed ? 1 : 0;

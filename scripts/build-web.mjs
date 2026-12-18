#!/usr/bin/env node
// Builds the web UI with esbuild.
//   node scripts/build-web.mjs          → dist/web/ (the Mac app's Resources/web) and dist/site/demo/ (the browser demo)
//   node scripts/build-web.mjs --site   → the same, plus the rest of the site (site/ → dist/site/, licences)
// PDF.js is not bundled: it is copied, with its licence headers, to pdfjs/ beside app.js (ARCHITECTURE §11).
import * as esbuild from 'esbuild';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const withSite = process.argv.includes('--site');
const dist = join(root, 'dist');
const pdfjs = join(root, 'node_modules', 'pdfjs-dist');

// Must equal the CSP the Mac app sends as a header (mac/Sources/Heresay/Scheme.swift), plus manifest-src, minus
// frame-ancestors (ignored in <meta>). ARCHITECTURE §9 item 9.
const DEMO_CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'; font-src 'self'; manifest-src 'self'; " +
  "object-src 'none'; base-uri 'none'; form-action 'none'";

/** Keeps `import … from 'pdfjs-dist…'` out of the bundle: it loads ./pdfjs/pdf.min.mjs at run time instead. */
const pdfjsExternal = {
  name: 'pdfjs-external',
  setup(build) {
    build.onResolve({ filter: /^pdfjs-dist(\/.*)?$/ }, () => ({ path: './pdfjs/pdf.min.mjs', external: true }));
  },
};

async function bundle(entry, outdir) {
  await esbuild.build({
    entryPoints: { app: join(root, 'web', 'src', entry), 'app-css': join(root, 'web', 'src', 'styles', 'app.css') },
    outdir,
    entryNames: '[name]',
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'safari18',
    minify: true,
    sourcemap: false,
    legalComments: 'eof',
    charset: 'utf8',
    define: { __HERESAY_VERSION__: JSON.stringify(pkg.version) },
    plugins: [pdfjsExternal],
    logLevel: 'warning',
  });
  // esbuild names a CSS entry after its key; the page links app.css.
  cpSync(join(outdir, 'app-css.css'), join(outdir, 'app.css'));
  rmSync(join(outdir, 'app-css.css'));
}

/** PDF.js runtime files: legacy build, cmaps, Foxit fonts, ICC profiles, image decoders (wasm, and the JS fallbacks used
 *  when wasm can't load). No Liberation fonts (GPL), no QuickJS. */
function copyPdfjs(outdir) {
  const to = join(outdir, 'pdfjs');
  mkdirSync(to, { recursive: true });
  for (const f of ['pdf.min.mjs', 'pdf.worker.min.mjs']) cpSync(join(pdfjs, 'legacy', 'build', f), join(to, f));
  cpSync(join(pdfjs, 'LICENSE'), join(to, 'LICENSE'));
  cpSync(join(pdfjs, 'cmaps'), join(to, 'cmaps'), { recursive: true });
  cpSync(join(pdfjs, 'iccs'), join(to, 'iccs'), { recursive: true });
  mkdirSync(join(to, 'standard_fonts'), { recursive: true });
  for (const f of readdirSync(join(pdfjs, 'standard_fonts'))) {
    if (f.startsWith('Foxit') || f === 'LICENSE_FOXIT') cpSync(join(pdfjs, 'standard_fonts', f), join(to, 'standard_fonts', f));
  }
  mkdirSync(join(to, 'wasm'), { recursive: true });
  for (const f of readdirSync(join(pdfjs, 'wasm'))) {
    const decoder = f.endsWith('.wasm') || f.endsWith('_nowasm_fallback.js');
    if ((decoder && !f.startsWith('quickjs')) || (f.startsWith('LICENSE_') && !f.includes('QUICKJS'))) {
      cpSync(join(pdfjs, 'wasm', f), join(to, 'wasm', f));
    }
  }
}

function listFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p).split(sep).join('/'));
    }
  };
  walk(dir);
  return out;
}

const page = readFileSync(join(root, 'web', 'index.html'), 'utf8');
if (/http-equiv\s*=\s*["']?Content-Security-Policy/i.test(page)) throw new Error('web/index.html must not carry a CSP meta: the app sends it as a header');

// Mac app UI.
const web = join(dist, 'web');
rmSync(web, { recursive: true, force: true });
await bundle('entry-mac.ts', web);
copyPdfjs(web);
writeFileSync(join(web, 'index.html'), page);
const files = listFiles(web);
writeFileSync(join(web, 'ui-files.json'), JSON.stringify(files, null, 1) + '\n');

// Demo.
const demo = join(dist, 'site', 'demo');
rmSync(demo, { recursive: true, force: true });
await bundle('entry-demo.ts', demo);
copyPdfjs(demo);
const meta = `<meta http-equiv="Content-Security-Policy" content="${DEMO_CSP}">`;
// The demo page: a proper title and description, and the site's icon (copied, so the page is whole without --site).
writeFileSync(join(demo, 'index.html'), page.replace(/<head>\n?/, (m) => `${m}${meta}\n`)
  .replace(/<title>[^<]*<\/title>/, '<title>Try Heresay in your browser</title>\n<meta name="description" content="Heresay\'s demo: point at a PDF, type what to change, and see a scripted agent reply in red ink.">\n<meta name="referrer" content="no-referrer">')
  .replace('<link rel="icon" href="data:,">', '<link rel="icon" href="../assets/icon.svg" type="image/svg+xml">'));
mkdirSync(join(dist, 'site', 'assets'), { recursive: true });
cpSync(join(root, 'site', 'assets', 'icon.svg'), join(dist, 'site', 'assets', 'icon.svg'));
copySample(join(demo, 'sample'));

// Neither bundle may carry the other's host.
const macJs = readFileSync(join(web, 'app.js'), 'utf8');
const demoJs = readFileSync(join(demo, 'app.js'), 'utf8');
if (macJs.includes('The demo has no microphone') || demoJs.includes('messageHandlers')) throw new Error('a host leaked into the wrong bundle');

/** The demo's sample (samples/riverbend, made by scripts/make-sample.mjs): the PDFs it can show, and demo.json with
 *  the starting state and the demo agent's script. */
function copySample(to) {
  const from = join(root, 'samples', 'riverbend');
  const state = JSON.parse(readFileSync(join(from, 'demo', 'state.json'), 'utf8'));
  const script = JSON.parse(readFileSync(join(from, 'agent-script.json'), 'utf8'));
  mkdirSync(to, { recursive: true });
  const pdfs = [state.v1, ...Object.values(state.v2)];
  for (const { file } of pdfs) {
    const src = [join(from, file), join(from, 'demo', file)].find((p) => existsSync(p));
    if (!src) throw new Error(`samples/riverbend: ${file} is missing (run node scripts/make-sample.mjs --print)`);
    cpSync(src, join(to, file));
  }
  const { about: _about, ...rest } = state;
  const { about: _a, ...agent } = script;
  writeFileSync(join(to, 'demo.json'), JSON.stringify({ ...rest, script: agent }));
}

if (withSite) buildSite(join(dist, 'site'));

/** The GitHub Pages site (SPEC §11): site/ as is, plus /licenses/ and the release's version and size. Every page is
 *  static, works without JavaScript (except /demo/), and loads nothing from another site. */
function buildSite(site) {
  for (const name of readdirSync(join(root, 'site'))) {
    if (name !== 'demo') cpSync(join(root, 'site', name), join(site, name), { recursive: true });
  }
  buildLicenses(join(site, 'licenses'));

  // The latest release's version and disk image size, read at build time (pages.yml), so the pages make no requests.
  const release = readRelease();
  writeFileSync(join(site, 'release.json'), JSON.stringify(release, null, 1) + '\n');
  const line = release.version
    ? `Version ${release.version}${release.dmgBytes ? ` · ${(release.dmgBytes / 1e6).toFixed(1)} MB` : ''}`
    : 'The latest version';
  for (const f of listFiles(site).filter((f) => f.endsWith('.html'))) {
    const p = join(site, f);
    const html = readFileSync(p, 'utf8').replace(/<!--release-->[\s\S]*?<!--\/release-->/g, line);
    writeFileSync(p, html);
    checkPage(f, html);
  }
  for (const f of listFiles(site).filter((f) => /\.(css|svg)$/.test(f))) checkAsset(f, readFileSync(join(site, f), 'utf8'));
  const placeholders = listFiles(site).filter((f) => f.endsWith('.html'))
    .reduce((n, f) => n + (readFileSync(join(site, f), 'utf8').match(/data-screenshot=/g)?.length ?? 0), 0);
  if (placeholders) console.log(`build-web: ${placeholders} install illustrations still wait for macOS screenshots (data-screenshot)`);
}

/** HERESAY_RELEASE_JSON names a file holding `gh release view --json tagName,assets`. Missing or unreadable: unknown. */
function readRelease() {
  const file = process.env.HERESAY_RELEASE_JSON;
  const none = { version: null, dmgBytes: null, url: 'https://github.com/jaspereb/heresay/releases/latest/download/Heresay.dmg' };
  if (!file || !existsSync(file)) return none;
  try {
    const r = JSON.parse(readFileSync(file, 'utf8'));
    const tag = typeof r.tagName === 'string' && /^v?\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(r.tagName) ? r.tagName.replace(/^v/, '') : null;
    const dmg = Array.isArray(r.assets) ? r.assets.find((a) => a && a.name === 'Heresay.dmg') : null;
    const size = dmg && Number.isSafeInteger(dmg.size) && dmg.size > 0 ? dmg.size : null;
    return { ...none, version: tag, dmgBytes: tag ? size : null };
  } catch {
    return none;
  }
}

/** Site pages: the CSP comes first in <head>, and nothing loads from another site. */
function checkPage(name, html) {
  if (!/<head>\s*<meta http-equiv="Content-Security-Policy" content="default-src 'none';/.test(html)) {
    throw new Error(`site/${name}: the Content-Security-Policy meta must be the first thing in <head>`);
  }
  const offsite = html.match(/\b(?:src|srcset|poster|data)\s*=\s*["']?\s*(?:https?:)?\/\/|<link\b[^>]*\bhref\s*=\s*["']?\s*(?:https?:)?\/\/|url\(\s*["']?(?:https?:)?\/\//i);
  if (offsite) throw new Error(`site/${name}: loads something from another site (${offsite[0]})`);
}
function checkAsset(name, text) {
  const offsite = text.match(/url\(\s*["']?(?:https?:)?\/\/|@import|<image\b[^>]*href\s*=\s*["']?(?:https?:)?\/\/|<script/i);
  if (offsite) throw new Error(`site/${name}: may load something from another site (${offsite[0]})`);
}

/** /licenses/: Heresay's licence and every third-party notice, as one page, plus the raw files. */
function buildLicenses(to) {
  mkdirSync(to, { recursive: true });
  for (const f of ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md']) cpSync(join(root, f), join(to, f));
  const read = (f) => readFileSync(join(root, f), 'utf8');
  const notices = read('THIRD_PARTY_NOTICES.md').replace(/^# .*\n/, '');
  const body = `<h1>Licences</h1>
<p class="lede">Heresay is free and open source. These are its licence and the licences of the parts it’s built from.</p>
<h2 id="heresay">Heresay</h2>
<p>Heresay is licensed under the Apache License, Version 2.0. Copyright 2026 jaspereb. You can use, change and share it, including commercially, under the licence’s terms.</p>
<pre>${esc(read('NOTICE').trim())}</pre>
<details><summary>Apache License 2.0, full text</summary><pre>${esc(read('LICENSE').trim())}</pre></details>
<p>The same files: <a href="LICENSE">LICENSE</a> · <a href="NOTICE">NOTICE</a> · <a href="THIRD_PARTY_NOTICES.md">THIRD_PARTY_NOTICES.md</a></p>
<h2 id="third-party">Third-party notices</h2>
${markdown(notices, 1)}`;
  writeFileSync(join(to, 'index.html'), sitePage({ title: 'Licences · Heresay', description: 'Heresay’s licence and third-party notices.', up: '../', body, main: 'page legal' }));
}

function esc(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** The few Markdown features THIRD_PARTY_NOTICES.md uses: headings, lists, fenced code, paragraphs, `code`,
 *  **bold** and [links](…). Everything is escaped first; links may only be relative or https. */
function markdown(md, demote = 0) {
  const inline = (t) => esc(t)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, text, href) => (/^(https:\/\/|[A-Za-z0-9_.#-]+$)/.test(href) ? `<a href="${href}">${text}</a>` : text))
    .replace(/(^|[\s(])(https:\/\/[^\s)<]+[^\s)<.,;])/g, '$1<a href="$2">$2</a>');
  const out = [];
  const lines = md.split('\n');
  let para = [], list = null;
  const flush = () => {
    if (para.length) out.push(`<p>${inline(para.join(' '))}</p>`);
    if (list) out.push(`<ul>${list.map((li) => `<li>${inline(li)}</li>`).join('')}</ul>`);
    para = []; list = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith('```')) {
      flush();
      const code = [];
      for (i++; i < lines.length && !lines[i].startsWith('```'); i++) code.push(lines[i]);
      out.push(`<pre>${esc(code.join('\n'))}</pre>`);
    } else if (/^#{1,6} /.test(l)) {
      flush();
      const level = Math.min(6, l.indexOf(' ') + demote);
      const text = l.slice(l.indexOf(' ') + 1);
      const id = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      out.push(`<h${level} id="${id}">${inline(text)}</h${level}>`);
    } else if (/^- /.test(l)) {
      if (para.length) flush();
      (list ??= []).push(l.slice(2));
    } else if (list && /^ {2,}\S/.test(l)) {
      list[list.length - 1] += ' ' + l.trim();
    } else if (l.trim() === '') {
      flush();
    } else {
      if (list) flush();
      para.push(l.trim());
    }
  }
  flush();
  return out.join('\n');
}

/** A generated site page, with the same header and footer as site/index.html. */
function sitePage({ title, description, up, body, main }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none'">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="referrer" content="no-referrer">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<link rel="icon" href="${up}assets/icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="${up}site.css">
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="top">
  <div class="in">
    <a class="brand" href="${up}" aria-label="Heresay home"><img src="${up}assets/icon.svg" alt="" width="30" height="30"><span class="wordmark">heresay</span></a>
    <nav aria-label="Site">
      <a href="${up}demo/">Demo</a>
      <a href="${up}install/">Install</a>
      <a class="hide-narrow" href="https://github.com/jaspereb/heresay">GitHub</a>
    </nav>
  </div>
</header>
<main id="main" class="${main}">
${body}
</main>
<footer class="foot">
  <div class="in">
    <nav aria-label="Footer">
      <a href="https://github.com/jaspereb/heresay">GitHub</a>
      <a href="${up}licenses/#heresay">Licence (Apache-2.0)</a>
      <a href="${up}licenses/">Acknowledgements</a>
      <a href="${up}">Home</a>
    </nav>
    <p>Not affiliated with Anthropic, OpenAI or Apple. Claude is a trademark of Anthropic, PBC. Mac and macOS are trademarks of Apple Inc.</p>
  </div>
</footer>
</body>
</html>
`;
}

console.log(`build-web: dist/web (${files.length} files), dist/site/demo${withSite ? ', dist/site' : ''} · Heresay ${pkg.version}`);

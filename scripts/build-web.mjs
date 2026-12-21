#!/usr/bin/env node
// Builds the web UI with esbuild.
//   node scripts/build-web.mjs              → dist/web/ (the Mac app's Resources/web) and dist/site/demo/ (the demo)
//   node scripts/build-web.mjs --site       → the same, plus the browser app (dist/site/app/) and the rest of the site
//                                              (site/ → dist/site/, licences)
//   node scripts/build-web.mjs --app        → the browser app only (dist/site/app/)
//   node scripts/build-web.mjs --test-app   → the browser app's test build only (dist/test-app/app/), from
//                                              entry-browser-test.ts. Never part of dist/site; may be given with --site.
// Settings (environment):
//   HERESAY_APP_URL      the browser app's address, for the site's links to it (default APP_URL_DEFAULT in names.ts)
//   HERESAY_APP_DIR      with --site: an app built elsewhere (pages.yml builds it from the latest release tag) to use as
//                        dist/site/app/ instead of building this checkout's; it gets the same checks. "none": no app.
//   HERESAY_RELEASE_JSON `gh release view --json tagName,assets` output, for the download line
// PDF.js is not bundled: it is copied, with its licence headers, to pdfjs/ beside app.js (ARCHITECTURE §11).
import * as esbuild from 'esbuild';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_CSP, APP_URL_DEFAULT, BUILD } from '../web/src/host/browser/names.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const args = process.argv.slice(2);
for (const a of args) if (!['--site', '--app', '--test-app'].includes(a)) throw new Error(`build-web: unknown option ${a}`);
const withSite = args.includes('--site');
const withApp = withSite || args.includes('--app');
const withTestApp = args.includes('--test-app');
const withMacAndDemo = withSite || (!withApp && !withTestApp);
const dist = join(root, 'dist');
const pdfjs = join(root, 'node_modules', 'pdfjs-dist');

// Must equal the CSP the Mac app sends as a header (mac/Sources/Heresay/Scheme.swift), plus manifest-src, minus
// frame-ancestors (ignored in <meta>). ARCHITECTURE §9 item 9.
const DEMO_CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'; font-src 'self'; manifest-src 'self'; " +
  "object-src 'none'; base-uri 'none'; form-action 'none'";

/** A string only the Mac host has, and one only the demo host has: each bundle must hold only its own host. */
const MAC_HOST_MARK = 'messageHandlers';
const DEMO_HOST_MARK = 'The demo has no microphone';
/** Names only test code uses (scripts/check-forbidden.sh bans them in web/src outside entry-browser-test.ts). */
const TEST_NAMES = /\b__(test|fsa)\b|\bShim[A-Za-z]*Handle\b/;
/** The browser app is for Chrome and Edge (SPEC-2 §4.2). */
const APP_TARGET = 'chrome120';
/** The browser app's address for the site's links (ARCH-2 §2 build rule). Site pages write it as APP_URL_TOKEN. */
const appUrl = readAppUrl();
const APP_URL_TOKEN = '{{appUrl}}';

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

const built = [];
if (withMacAndDemo) await buildMacAndDemo();
if (withApp) await buildBrowserApp();
if (withTestApp) await buildTestApp();
if (withSite) buildSite(join(dist, 'site'));
// Whatever was built, nothing test-only may be in dist/site (ARCH-2 §15, §16.1).
if (withApp || withTestApp) checkNoTestCode(join(dist, 'site'));
console.log(`build-web: ${built.join(', ')} · Heresay ${pkg.version}`);

async function buildMacAndDemo() {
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
if (macJs.includes(DEMO_HOST_MARK) || demoJs.includes(MAC_HOST_MARK)) throw new Error('a host leaked into the wrong bundle');
built.push(`dist/web (${files.length} files)`, 'dist/site/demo');
}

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

// ---- The browser app (ARCH-2 §12, §15) ----

/** dist/site/app/: the browser app, built from this checkout, or (HERESAY_APP_DIR, with --site) copied from a build of
 *  the latest release so a push to main never changes the app people use (ARCH-2 §17). Checked either way. */
async function buildBrowserApp() {
  const out = join(root, BUILD.out);
  rmSync(out, { recursive: true, force: true });
  const from = withSite ? process.env.HERESAY_APP_DIR : undefined;
  if (from === 'none') {
    built.push(`no ${BUILD.out} (HERESAY_APP_DIR=none)`);
    return;
  }
  if (from) {
    const dir = isAbsolute(from) ? from : resolve(root, from);
    if (!existsSync(join(dir, 'index.html'))) throw new Error(`HERESAY_APP_DIR ${from} holds no app (no index.html)`);
    cpSync(dir, out, { recursive: true });
    const { version } = checkApp(out, { test: false });
    built.push(`${BUILD.out} (Heresay ${version}, from HERESAY_APP_DIR)`);
    return;
  }
  await appBundle(join(root, BUILD.entry), out, { test: false });
  const { count } = checkApp(out, { test: false });
  built.push(`${BUILD.out} (${count} files)`);
}

/** dist/test-app/app/: the same app from entry-browser-test.ts, which takes OPFS or Node-shim pickers (ARCH-2 §16.1).
 *  Laid out as the site has it, so serve.mjs serves it at /app/ and /heresay/app/. */
async function buildTestApp() {
  const out = join(root, BUILD.testOut, 'app');
  rmSync(join(root, BUILD.testOut), { recursive: true, force: true });
  await appBundle(join(root, BUILD.testEntry), out, { test: true });
  const { count } = checkApp(out, { test: true });
  built.push(`${BUILD.testOut} (${count} files)`);
}

/** app.js (+ app.css), poll-worker.js, PDF.js, the manifest, icons and sample, index.html, then sw.js with every one of
 *  those files' SHA-256 built in (the service worker serves only bytes with those hashes), and app-files.json, the same
 *  list for people and the release check. */
async function appBundle(entry, out, { test }) {
  for (const f of [entry, BUILD.serviceWorker, BUILD.pollWorker, BUILD.manifest, BUILD.icons]) {
    const p = isAbsolute(f) ? f : join(root, f);
    if (!existsSync(p)) throw new Error(`build-web: ${relative(root, p)} is missing`);
  }
  const common = {
    bundle: true, platform: 'browser', target: APP_TARGET, minify: true, sourcemap: false, legalComments: 'eof',
    charset: 'utf8', define: { __HERESAY_VERSION__: JSON.stringify(pkg.version) }, logLevel: 'warning', metafile: true,
    absWorkingDir: root,
  };
  const results = [
    await esbuild.build({
      ...common, format: 'esm', plugins: [pdfjsExternal], outdir: out, entryNames: '[name]',
      entryPoints: { app: entry, 'app-css': join(root, 'web', 'src', 'styles', 'app.css') },
    }),
    // The two workers are classic scripts: no import or export, scope ./ for the service worker (built last, below).
    await esbuild.build({ ...common, format: 'iife', entryPoints: [join(root, BUILD.pollWorker)], outfile: join(out, 'poll-worker.js') }),
  ];
  cpSync(join(out, 'app-css.css'), join(out, 'app.css'));
  rmSync(join(out, 'app-css.css'));

  copyPdfjs(out);
  cpSync(join(root, BUILD.manifest), join(out, 'manifest.webmanifest'));
  cpSync(join(root, BUILD.icons), join(out, 'icons'), { recursive: true });
  mkdirSync(join(out, 'sample'), { recursive: true });
  cpSync(join(root, 'samples', 'riverbend', 'v1.pdf'), join(out, 'sample', 'riverbend.pdf'));
  writeFileSync(join(out, 'index.html'), appPage());
  const files = appFileHashes(out);
  results.push(await esbuild.build({
    ...common, format: 'iife', entryPoints: [join(root, BUILD.serviceWorker)], outfile: join(out, 'sw.js'),
    define: { ...common.define, __HERESAY_APP_FILES__: JSON.stringify(files) },
  }));
  // What went into each bundle: test code only ever into the test app (ARCH-2 §16.1).
  const testCode = results.flatMap((r) => Object.keys(r.metafile.inputs))
    .filter((f) => f.split(/[\\/]/).join('/').startsWith('web/test/') || f.endsWith(BUILD.testEntry.split('/').pop()));
  if (!test && testCode.length) throw new Error(`build-web: test code in ${relative(root, out)}: ${testCode.join(', ')}`);
  writeAppFiles(out, files);
}

/** web/index.html with the CSP first in <head>, then the referrer rule, manifest, icon, colour and description. */
function appPage() {
  const head = [
    `<meta http-equiv="Content-Security-Policy" content="${APP_CSP}">`,
    '<meta name="referrer" content="no-referrer">',
  ].join('\n');
  return page.replace(/<head>\n?/, (m) => `${m}${head}\n`)
    .replace(/<title>[^<]*<\/title>/, '<title>Heresay</title>\n<meta name="description" content="Click a spot on a PDF and say what to change. Your AI agent does the edits.">')
    .replace('<link rel="icon" href="data:,">', [
      '<link rel="icon" href="icons/icon.svg" type="image/svg+xml">',
      '<link rel="manifest" href="manifest.webmanifest">',
      '<meta name="theme-color" content="#F4F4F6">',
    ].join('\n'));
}

/** app-files.json: `{"version", "files": {path: sha256}}` for every file of the app except sw.js and the list itself,
 *  paths relative to the app folder. The service worker caches exactly these (ARCH-2 §12.3); its own copy of the list is
 *  built into sw.js. */
function writeAppFiles(out, files) {
  writeFileSync(join(out, BUILD.fileList), JSON.stringify({ version: pkg.version, files }, null, 1) + '\n');
}
function appFileHashes(out) {
  const files = {};
  for (const f of listFiles(out)) {
    if (f === 'sw.js' || f === BUILD.fileList) continue;
    files[f] = createHash('sha256').update(readFileSync(join(out, f))).digest('hex');
  }
  return files;
}

/** The app's checks (ARCH-2 §13.1, §15): CSP first in <head> and exactly APP_CSP; no inline script or on…= handler;
 *  only its own host in app.js; the manifest's fixed id and scope; app-files.json matches the files. */
function checkApp(out, { test }) {
  const where = relative(root, out);
  const fail = (msg) => { throw new Error(`build-web: ${where}: ${msg}`); };
  const html = readFileSync(join(out, 'index.html'), 'utf8');
  const csp = /^<head>\s*<meta http-equiv="Content-Security-Policy" content="([^"]*)">/m.exec(html.slice(html.indexOf('<head>')));
  if (!csp) fail('the Content-Security-Policy meta must be the first thing in <head>');
  if (csp[1] !== APP_CSP) fail('the Content-Security-Policy is not APP_CSP (names.ts)');
  if (!html.includes('<meta name="referrer" content="no-referrer">')) fail('no referrer rule');
  for (const f of listFiles(out).filter((x) => x.endsWith('.html'))) {
    const h = readFileSync(join(out, f), 'utf8');
    if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(h)) fail(`${f}: an inline <script>`);
    if (/<[^>]+\son[a-z]+\s*=/i.test(h)) fail(`${f}: an on…= event attribute`);
    const offsite = h.match(/\b(?:src|href)\s*=\s*["']?\s*(?:https?:)?\/\//i);
    if (offsite) fail(`${f}: names another site (${offsite[0]})`);
  }
  const js = readFileSync(join(out, 'app.js'), 'utf8');
  if (js.includes(MAC_HOST_MARK) || js.includes(DEMO_HOST_MARK)) fail('app.js holds the Mac or demo host');
  for (const w of ['sw.js', 'poll-worker.js']) {
    if (/^\s*(import|export)\b/m.test(readFileSync(join(out, w), 'utf8'))) fail(`${w} must be a classic script (no import or export)`);
  }
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.webmanifest'), 'utf8'));
  if (manifest.id !== './' || manifest.scope !== './' || manifest.start_url !== './') fail('the manifest must keep id, scope and start_url "./"');
  const list = JSON.parse(readFileSync(join(out, BUILD.fileList), 'utf8'));
  const actual = appFileHashes(out);
  if (typeof list.version !== 'string' || JSON.stringify(list.files) !== JSON.stringify(actual)) {
    fail(`${BUILD.fileList} doesn't match the files (rebuild it)`);
  }
  // The service worker matches request paths as they are, so names stay plain (no percent-encoding, no "." or "..").
  const plain = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
  for (const f of Object.keys(actual)) if (!plain.test(f) || f.split('/').some((p) => p === '.' || p === '..')) fail(`${f}: not a plain file name`);
  // sw.js holds the same hashes, so it serves exactly these files' bytes. (Every 64-hex string in it is one of them.)
  const builtIn = (readFileSync(join(out, 'sw.js'), 'utf8').match(/\b[0-9a-f]{64}\b/g) ?? []).sort();
  if (JSON.stringify(builtIn) !== JSON.stringify(Object.values(actual).sort())) fail(`sw.js doesn't hold ${BUILD.fileList}'s hashes (rebuild it)`);
  for (const f of ['index.html', 'app.js', 'app.css', 'poll-worker.js', 'manifest.webmanifest', 'sample/riverbend.pdf', 'pdfjs/pdf.min.mjs']) {
    if (!(f in actual)) fail(`${f} is missing`);
  }
  if (!test) checkNoTestCode(out);
  return { count: Object.keys(actual).length + 2, version: list.version };
}

/** No test-only name, and nothing from web/test/, anywhere under `dir` (dist/site): ARCH-2 §16.1 "never in production". */
function checkNoTestCode(dir) {
  if (!existsSync(dir)) return;
  for (const f of listFiles(dir)) {
    if (!/\.(m?js|html|json|css|webmanifest)$/.test(f)) continue;
    const text = readFileSync(join(dir, f), 'utf8');
    const hit = text.match(TEST_NAMES) ?? text.match(/web\/test\//);
    if (hit) throw new Error(`build-web: ${relative(root, join(dir, f))} holds test-only code (${hit[0]})`);
  }
}

/** HERESAY_APP_URL, or APP_URL_DEFAULT: an https address ending in /, or a local one for testing. */
function readAppUrl() {
  const url = process.env.HERESAY_APP_URL || APP_URL_DEFAULT;
  let u;
  try { u = new URL(url); } catch { throw new Error(`HERESAY_APP_URL is not an address: ${url}`); }
  const local = u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
  if ((u.protocol !== 'https:' && !local) || !u.pathname.endsWith('/') || u.search || u.hash || u.username || u.password) {
    throw new Error(`HERESAY_APP_URL must be an https:// address ending in / (got ${url})`);
  }
  return u.href;
}

/** The GitHub Pages site (SPEC §11): site/ as is, plus /licenses/ and the release's version and size. Every page is
 *  static, works without JavaScript (except /demo/), and loads nothing from another site. */
function buildSite(site) {
  for (const name of readdirSync(join(root, 'site'))) {
    if (name === 'demo' || name === 'app') throw new Error(`site/${name}: that folder is built, not copied`);
    cpSync(join(root, 'site', name), join(site, name), { recursive: true });
  }
  buildLicenses(join(site, 'licenses'));

  // The latest release's version and disk image size, read at build time (pages.yml), so the pages make no requests.
  const release = readRelease();
  writeFileSync(join(site, 'release.json'), JSON.stringify(release, null, 1) + '\n');
  const line = release.version
    ? `Version ${release.version}${release.dmgBytes ? ` · ${(release.dmgBytes / 1e6).toFixed(1)} MB` : ''}`
    : 'The latest version';
  // The app's own files are checked by checkApp and never changed after app-files.json is written.
  const pages = listFiles(site).filter((f) => !f.startsWith('app/'));
  for (const f of pages.filter((f) => f.endsWith('.html'))) {
    const p = join(site, f);
    const html = readFileSync(p, 'utf8').replace(/<!--release-->[\s\S]*?<!--\/release-->/g, line)
      .replaceAll(APP_URL_TOKEN, esc(appUrl));
    writeFileSync(p, html);
    checkPage(f, html);
  }
  for (const f of pages.filter((f) => /\.(css|svg)$/.test(f))) checkAsset(f, readFileSync(join(site, f), 'utf8'));
  const placeholders = listFiles(site).filter((f) => f.endsWith('.html'))
    .reduce((n, f) => n + (readFileSync(join(site, f), 'utf8').match(/data-screenshot=/g)?.length ?? 0), 0);
  if (placeholders) console.log(`build-web: ${placeholders} install illustrations are still drawings waiting for screenshots (data-screenshot)`);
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
  if (html.includes(APP_URL_TOKEN)) throw new Error(`site/${name}: ${APP_URL_TOKEN} was not replaced`);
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
<p>Heresay for Claude’s review screen also includes the MCP Apps SDK (MIT and Apache-2.0) and Zod (MIT). Their licence texts are in <a href="https://github.com/jaspereb/heresay/blob/main/plugin/THIRD_PARTY_NOTICES.md">plugin/THIRD_PARTY_NOTICES.md</a>.</p>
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
      <a href="${up}#how">How it works</a>
      <a href="${up}#add">Add to Claude</a>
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
    <p>Not affiliated with Anthropic or Apple. Claude is a trademark of Anthropic, PBC. Mac and macOS are trademarks of Apple Inc.</p>
  </div>
</footer>
</body>
</html>
`;
}


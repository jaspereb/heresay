#!/usr/bin/env node
// Builds the UI tests' browser app: the stub host (stub-entry.ts) with the real UI, styles, service worker, manifest
// and icons, laid out as the site has it (<out>/app/). PDF.js and the sample come from the built demo, so run
// `node scripts/build-web.mjs` first. The page carries the app's CSP (names.ts APP_CSP), so the tests run under it.
//   STUB_APP_OUT=<folder> node web/e2e/browser/build.mjs        (default dist/stub-app)
import * as esbuild from 'esbuild';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const out = resolve(root, process.env.STUB_APP_OUT ?? 'dist/stub-app');
const app = join(out, 'app');
const demo = join(root, 'dist', 'site', 'demo');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
// The version the tests see; STUB_APP_VERSION lets the update test build a second version.
const version = process.env.STUB_APP_VERSION ?? pkg.version;

const names = await import(join(root, 'web', 'src', 'host', 'browser', 'names.ts')).catch(() => null);
const csp = names?.APP_CSP ?? readCsp();

function readCsp() {
  // Node without TypeScript stripping: read the constant from the source.
  const src = readFileSync(join(root, 'web', 'src', 'host', 'browser', 'names.ts'), 'utf8');
  const m = /export const APP_CSP = \[([\s\S]*?)\]\.join\('; '\)/.exec(src);
  if (!m) throw new Error('names.ts: APP_CSP not found');
  return [...m[1].matchAll(/"([^"]*)"/g)].map((x) => x[1]).join('; ');
}

if (!existsSync(join(demo, 'pdfjs')) || !existsSync(join(demo, 'sample'))) {
  throw new Error('dist/site/demo is missing: run node scripts/build-web.mjs first');
}

rmSync(out, { recursive: true, force: true });
mkdirSync(app, { recursive: true });

const pdfjsExternal = {
  name: 'pdfjs-external',
  setup(build) {
    build.onResolve({ filter: /^pdfjs-dist(\/.*)?$/ }, () => ({ path: './pdfjs/pdf.min.mjs', external: true }));
  },
};
const common = {
  bundle: true, format: 'esm', platform: 'browser', target: 'chrome120', minify: false, sourcemap: false, charset: 'utf8',
  define: { __HERESAY_VERSION__: JSON.stringify(version) }, logLevel: 'warning',
};
await esbuild.build({
  ...common,
  entryPoints: { app: join(root, 'web', 'e2e', 'browser', 'stub-entry.ts'), 'app-css': join(root, 'web', 'src', 'styles', 'app.css') },
  outdir: app, entryNames: '[name]', plugins: [pdfjsExternal],
});
cpSync(join(app, 'app-css.css'), join(app, 'app.css'));
rmSync(join(app, 'app-css.css'));

cpSync(join(demo, 'pdfjs'), join(app, 'pdfjs'), { recursive: true });
cpSync(join(demo, 'sample'), join(app, 'sample'), { recursive: true });
cpSync(join(root, 'web', 'app', 'manifest.webmanifest'), join(app, 'manifest.webmanifest'));
cpSync(join(root, 'web', 'app', 'icons'), join(app, 'icons'), { recursive: true });

// The page: CSP first in <head>, then the manifest and theme colour, as ARCH-2 §15 has the real build do. The tests
// register the service worker themselves (in the app, W-A's host does).
let page = readFileSync(join(root, 'web', 'index.html'), 'utf8');
page = page.replace(/<head>\n?/, (m) => `${m}<meta http-equiv="Content-Security-Policy" content="${csp}">\n<meta name="referrer" content="no-referrer">\n`);
page = page.replace('<link rel="icon" href="data:,">', '<link rel="icon" href="icons/icon.svg" type="image/svg+xml">\n<link rel="manifest" href="manifest.webmanifest">\n<meta name="theme-color" content="#F4F4F6">');
writeFileSync(join(app, 'index.html'), page);

// app-files.json: every file with its SHA-256, except sw.js and the list itself.
const files = {};
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) { walk(full); continue; }
    const rel = relative(app, full).split(sep).join('/');
    if (rel === 'sw.js' || rel === 'app-files.json') continue;
    files[rel] = createHash('sha256').update(readFileSync(full)).digest('hex');
  }
};
walk(app);
const sorted = Object.fromEntries(Object.entries(files).sort());
writeFileSync(join(app, 'app-files.json'), JSON.stringify({ version, files: sorted }, null, 1));
// sw.js last, with the list built in, as scripts/build-web.mjs does (the service worker serves only those bytes).
await esbuild.build({ ...common, format: 'iife', define: { ...common.define, __HERESAY_APP_FILES__: JSON.stringify(sorted) },
  entryPoints: [join(root, 'web', 'src', 'sw.ts')], outfile: join(app, 'sw.js') });
console.log(`stub app ${version}: ${Object.keys(files).length + 2} files in ${relative(root, app) || app}`);

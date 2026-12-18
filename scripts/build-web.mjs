#!/usr/bin/env node
// Builds the web UI with esbuild.
//   node scripts/build-web.mjs          → dist/web/ (the Mac app's Resources/web) and dist/site/demo/ (the browser demo)
//   node scripts/build-web.mjs --site   → the same, plus the rest of the site (site/ → dist/site/, licences)
// PDF.js is not bundled: it is copied, with its licence headers, to pdfjs/ beside app.js (ARCHITECTURE §11).
import * as esbuild from 'esbuild';
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
writeFileSync(join(demo, 'index.html'), page.replace(/<head>\n?/, (m) => `${m}${meta}\n`));

// Neither bundle may carry the other's host.
const macJs = readFileSync(join(web, 'app.js'), 'utf8');
const demoJs = readFileSync(join(demo, 'app.js'), 'utf8');
if (macJs.includes('in the demo yet') || demoJs.includes('messageHandlers')) throw new Error('a host leaked into the wrong bundle');

if (withSite) {
  const site = join(dist, 'site');
  for (const name of readdirSync(join(root, 'site'))) {
    if (name === 'demo') continue;
    cpSync(join(root, 'site', name), join(site, name), { recursive: true });
  }
  mkdirSync(join(site, 'licenses'), { recursive: true });
  for (const f of ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md']) cpSync(join(root, f), join(site, 'licenses', f));
}

console.log(`build-web: dist/web (${files.length} files), dist/site/demo${withSite ? ', dist/site' : ''} · Heresay ${pkg.version}`);

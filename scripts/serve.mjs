#!/usr/bin/env node
// A small static server for dist/site (the site, the demo and the browser app at /app/), for local use and Playwright.
//   node scripts/serve.mjs              dist/site
//   node scripts/serve.mjs --test-app   dist/test-app (the browser app's test build, at /app/; never part of the site)
// Everything is also served under /heresay/, as GitHub Pages does, so the app's service worker has the same scope.
// Listens on 127.0.0.1 only. PORT sets the port (default 4173); SERVE_DIR another folder to serve (relative to the
// repo, or absolute). No directory listings, no paths outside the root.
import { createServer } from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const testApp = process.argv.includes('--test-app');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', process.env.SERVE_DIR ?? (testApp ? 'dist/test-app' : 'dist/site'));
const port = Number(process.env.PORT ?? 4173);

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.pdf': 'application/pdf', '.m4a': 'audio/mp4', '.webm': 'audio/webm',
  '.jpg': 'image/jpeg', '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json', '.mcpb': 'application/zip',
};

function resolvePath(urlPath) {
  let p;
  try { p = decodeURIComponent(urlPath); } catch { return null; }
  if (p.includes('\0') || p.includes('\\')) return null;
  const full = normalize(join(root, p));
  if (full !== root && !full.startsWith(root + sep)) return null;
  try {
    const s = statSync(full);
    if (s.isDirectory()) {
      if (!urlPath.endsWith('/')) return { redirect: urlPath + '/' };
      const index = join(full, 'index.html');
      return statSync(index).isFile() ? { file: index } : null;
    }
    return s.isFile() ? { file: full } : null;
  } catch {
    return null;
  }
}

const server = createServer((req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  // GitHub Pages serves the site under /heresay/; so does this server, as well as at /.
  const path = url.pathname === '/heresay' ? '/heresay/' : url.pathname;
  const hit = resolvePath(path.startsWith('/heresay/') ? path.slice('/heresay'.length) : path);
  if (!hit) {
    const notFound = join(root, '404.html');
    let page = null;
    try { page = statSync(notFound).isFile() ? notFound : null; } catch { page = null; }
    if (!page) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found'); return; }
    res.writeHead(404, { 'Content-Type': TYPES['.html'], 'Content-Length': statSync(page).size });
    if (req.method === 'HEAD') { res.end(); return; }
    createReadStream(page).pipe(res);
    return;
  }
  if (hit.redirect) { res.writeHead(301, { Location: path.startsWith('/heresay/') ? `/heresay${hit.redirect}` : hit.redirect }).end(); return; }
  const type = TYPES[extname(hit.file).toLowerCase()] ?? 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': statSync(hit.file).size });
  if (req.method === 'HEAD') { res.end(); return; }
  createReadStream(hit.file).pipe(res);
});

server.listen(port, '127.0.0.1', () => console.log(`serving ${root} at http://127.0.0.1:${port}/`));

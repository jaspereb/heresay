// Before the OPFS tests: bundles the test page (page.ts) and the poll worker with esbuild, and serves them on
// 127.0.0.1:PORT (default 5121) under the app's own Content-Security-Policy, with the sample PDF at the app's path.
// Stopped after the run.
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as esbuild from 'esbuild';
import { APP_CSP, BUILD } from '../../../src/host/browser/names.ts';

const WORKER = 'poll-worker.js'; // what defaultEnv() starts, beside the page
import { repo } from '../../lib/repo.ts';

export const WWW = join(process.env['HERESAY_TEST_TMP'] ?? tmpdir(), 'heresay-browser-opfs', 'www');

export default async function setup(): Promise<() => Promise<void>> {
  mkdirSync(WWW, { recursive: true });
  const common = { bundle: true, format: 'esm', target: 'es2022', logLevel: 'warning' } as const;
  await esbuild.build({ ...common, entryPoints: [repo('web/test/browser/pw/page.ts')], outfile: join(WWW, 'main.js') });
  await esbuild.build({ ...common, entryPoints: [repo(BUILD.pollWorker)], outfile: join(WWW, WORKER) });
  writeFileSync(join(WWW, 'index.html'), `<!doctype html><html lang="en"><head>
<meta http-equiv="Content-Security-Policy" content="${APP_CSP}">
<meta charset="utf-8"><title>Heresay OPFS tests</title><script type="module" src="main.js"></script></head>
<body><p>BrowserHost on the origin's private file system (W-A tests).</p><button id="go" type="button">Go</button></body></html>`);

  const files: Record<string, [string, string]> = {
    '/': [join(WWW, 'index.html'), 'text/html; charset=utf-8'],
    '/main.js': [join(WWW, 'main.js'), 'text/javascript; charset=utf-8'],
    [`/${WORKER}`]: [join(WWW, WORKER), 'text/javascript; charset=utf-8'],
    '/sample/riverbend.pdf': [repo('samples/riverbend/v1.pdf'), 'application/pdf'],
    '/v2.pdf': [repo('samples/riverbend/v2.pdf'), 'application/pdf'],
  };
  const server = createServer((req, res) => {
    const f = files[new URL(req.url ?? '/', 'http://x').pathname];
    if (!f) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': f[1], 'Cache-Control': 'no-store' }).end(readFileSync(f[0]));
  });
  const port = Number(process.env['PORT'] ?? 5121);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return async () => { await new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }); };
}

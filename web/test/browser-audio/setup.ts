// Before the browser-audio tests: the fake microphone's WAV, the test page bundled with esbuild, and a server for it
// on 127.0.0.1 (PORT, default 5125), stopped after the run.
//
// The hand check of real on-device speech (ARCH-2 §11.6) uses the same page, served until Ctrl+C:
//   node -e "import('./web/test/browser-audio/setup.ts').then((m) => m.default())"
// then open http://127.0.0.1:5125/ in Chrome, click Download speech once, then Record 5 seconds and speak.
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as esbuild from 'esbuild';
import { APP_CSP } from '../../src/host/browser/names.ts';
import { repo } from '../lib/repo.ts';
import { WAV, WWW } from './paths.ts';
// @ts-expect-error: a plain .mjs script with no type declarations
import { writeTestWav } from '../../../scripts/make-test-audio.mjs';

export default async function setup(): Promise<() => Promise<void>> {
  mkdirSync(WWW, { recursive: true });
  (writeTestWav as (out: string, o: { seconds: number }) => string)(WAV, { seconds: 6 });
  await esbuild.build({
    entryPoints: [repo('web/test/browser-audio/page/main.ts')],
    bundle: true, format: 'esm', target: 'es2022', outfile: join(WWW, 'main.js'), logLevel: 'warning',
  });
  // the app's own CSP, so recording and playback are tested under the rules the app has
  const html = readFileSync(repo('web/test/browser-audio/page/index.html'), 'utf8').replace('{{CSP}}', APP_CSP);
  writeFileSync(join(WWW, 'index.html'), html);

  const files: Record<string, [string, string]> = {
    '/': [join(WWW, 'index.html'), 'text/html; charset=utf-8'],
    '/main.js': [join(WWW, 'main.js'), 'text/javascript; charset=utf-8'],
  };
  const server = createServer((req, res) => {
    const f = files[new URL(req.url ?? '/', 'http://x').pathname];
    if (!f) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': f[1], 'Cache-Control': 'no-store' }).end(readFileSync(f[0]));
  });
  const port = Number(process.env.PORT ?? 5125);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return async () => { await new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }); };
}

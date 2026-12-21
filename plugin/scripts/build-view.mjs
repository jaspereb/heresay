// Builds the review screen into one HTML file (script, styles and the sample PDF inline), because chat hosts
// load an MCP App from a single resource. The server serves it from src/server/view-html.generated.ts.
import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const sample = await readFile(`${root}src/view/sample.pdf`);
await writeFile(`${root}src/view/sample.generated.ts`,
  `// Made by scripts/build-view.mjs from sample.pdf.\nexport const SAMPLE_PDF_BASE64 = ${JSON.stringify(sample.toString('base64'))};\n`);

const out = await build({
  entryPoints: [`${root}src/view/main.ts`],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  minify: true,
  write: false,
  legalComments: 'none',
  define: { __SERVER__: JSON.stringify('__HERESAY_SERVER__') },
  logLevel: 'warning',
});
const js = out.outputFiles[0].text.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');
const template = await readFile(`${root}src/view/index.html`, 'utf8');
const html = template.split('/*__HERESAY_SCRIPT__*/').join(js);
await writeFile(`${root}src/server/view-html.generated.ts`,
  `// Made by scripts/build-view.mjs. Don't edit.\nexport const VIEW_HTML = ${JSON.stringify(html)};\n`);
console.log(`review screen: ${(html.length / 1024).toFixed(0)} KB`);

#!/usr/bin/env node
// Licence checks:
//  1. every package in package-lock.json has an allowed licence;
//  2. THIRD_PARTY_NOTICES.md holds the exact text of every licence file for the PDF.js parts Heresay ships;
//  3. if dist/ is built, it carries those licence files and none of the parts we don't ship (Liberation, QuickJS);
//  4. LICENSE is Apache-2.0 and NOTICE names the copyright holder.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const problems = [];

const ALLOWED = new Set(['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', '0BSD', 'CC0-1.0', 'OFL-1.1']);
const lock = JSON.parse(read('package-lock.json'));
for (const [path, entry] of Object.entries(lock.packages ?? {})) {
  if (path === '' || entry.link) continue;
  if (!ALLOWED.has(entry.license)) problems.push(`${path}: licence ${entry.license ?? '(none)'} is not on the allowed list`);
}

const SHIPPED_LICENCES = [
  'LICENSE', 'cmaps/LICENSE', 'standard_fonts/LICENSE_FOXIT', 'iccs/LICENSE',
  'wasm/LICENSE_OPENJPEG', 'wasm/LICENSE_PDFJS_OPENJPEG', 'wasm/LICENSE_JBIG2', 'wasm/LICENSE_PDFJS_JBIG2',
  'wasm/LICENSE_QCMS', 'wasm/LICENSE_PDFJS_QCMS',
];
const notices = read('THIRD_PARTY_NOTICES.md');
const license = read('LICENSE');
for (const f of SHIPPED_LICENCES) {
  const text = read(`node_modules/pdfjs-dist/${f}`).replace(/\s+$/, '');
  const where = f === 'LICENSE' ? license : notices; // PDF.js's own LICENSE is the Apache-2.0 text, the same as ours
  if (!where.replace(/\s+/g, ' ').includes(text.replace(/\s+/g, ' '))) {
    problems.push(`THIRD_PARTY_NOTICES.md lacks the text of pdfjs-dist/${f}`);
  }
}

const walk = (dir) => readdirSync(dir).flatMap((n) => {
  const p = join(dir, n);
  return statSync(p).isDirectory() ? walk(p) : [p];
});
for (const out of ['dist/web', 'dist/site/demo', 'dist/Heresay.app/Contents/Resources/web']) {
  const dir = join(root, out);
  if (!existsSync(dir)) continue;
  for (const f of SHIPPED_LICENCES) if (!existsSync(join(dir, 'pdfjs', f))) problems.push(`${out}/pdfjs/${f} is missing`);
  for (const f of walk(dir)) {
    if (/liberation|quickjs/i.test(relative(dir, f))) problems.push(`${relative(root, f)} must not ship`);
  }
}
const lic = join(root, 'dist/Heresay.app/Contents/Resources/Licenses');
if (existsSync(join(root, 'dist/Heresay.app'))) {
  for (const f of ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md']) if (!existsSync(join(lic, f))) problems.push(`Heresay.app lacks Licenses/${f}`);
}

if (!/^\s*Apache License\s+Version 2\.0, January 2004/.test(license)) problems.push('LICENSE is not the Apache License 2.0');
if (!read('NOTICE').startsWith('Heresay · Copyright 2026 jaspereb')) problems.push('NOTICE must start with the copyright line');
if (JSON.parse(read('package.json')).license !== 'Apache-2.0') problems.push('package.json licence must be Apache-2.0');

if (problems.length) {
  console.error(`check-licenses: ${problems.length} problem(s)\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
console.log('check-licenses: ok');

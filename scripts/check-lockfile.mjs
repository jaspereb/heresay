#!/usr/bin/env node
// Fails if package-lock.json resolves any package from anywhere but the public npm registry, or lacks an integrity hash.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const REGISTRY = 'https://registry.npmjs.org/';
const problems = [];

const npmrc = readFileSync(join(root, '.npmrc'), 'utf8');
if (!npmrc.split(/\r?\n/).includes(`registry=${REGISTRY}`)) problems.push(`.npmrc must say registry=${REGISTRY}`);

const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
if (lock.lockfileVersion !== 3) problems.push(`lockfileVersion is ${lock.lockfileVersion}, expected 3`);
let count = 0;
for (const [path, entry] of Object.entries(lock.packages ?? {})) {
  if (path === '' || entry.link) continue;
  count++;
  if (typeof entry.resolved !== 'string' || !entry.resolved.startsWith(REGISTRY)) {
    problems.push(`${path}: resolved from ${entry.resolved ?? '(nowhere)'}`);
  }
  if (typeof entry.integrity !== 'string' || !entry.integrity.startsWith('sha512-')) problems.push(`${path}: no sha512 integrity`);
}

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
for (const [name, range] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
  if (!/^\d+\.\d+\.\d+$/.test(range)) problems.push(`package.json: ${name} must be pinned to an exact version, not ${range}`);
}

if (problems.length) {
  console.error(`check-lockfile: ${problems.length} problem(s)\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
console.log(`check-lockfile: ok (${count} packages, all from ${REGISTRY})`);

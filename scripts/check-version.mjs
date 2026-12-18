#!/usr/bin/env node
// package.json "version" is the one version. HeresayCore's Version.swift and package-lock.json must match it.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const version = JSON.parse(read('package.json')).version;
const swift = /static let string = "([^"]+)"/.exec(read('mac/Sources/HeresayCore/Version.swift'))?.[1];
const lock = JSON.parse(read('package-lock.json'));
const problems = [];
if (swift !== version) problems.push(`Version.swift says ${swift}, package.json says ${version}`);
if (lock.version !== version || lock.packages?.['']?.version !== version) problems.push('package-lock.json version differs: run npm install --ignore-scripts');
if (problems.length) {
  console.error(`check-version: ${problems.join('; ')}`);
  process.exit(1);
}
console.log(`check-version: ok (${version})`);

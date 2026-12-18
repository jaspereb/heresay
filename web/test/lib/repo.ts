// Paths and readers for the shared protocol files, for tests in web/test/**.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const repo = (rel: string): string => fileURLToPath(new URL(`../../../${rel}`, import.meta.url));
export const readJson = <T = unknown>(rel: string): T => JSON.parse(readFileSync(repo(rel), 'utf8')) as T;
export const fixture = (rel: string): string => repo(`protocol/fixtures/riverbend.heresay/${rel}`);

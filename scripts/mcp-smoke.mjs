#!/usr/bin/env node
// Smoke test for the built heresay-mcp, as a real client sees it: one process, newline-delimited JSON-RPC on stdio.
//
//   node scripts/mcp-smoke.mjs [path/to/heresay-mcp]
//
// Default binary: dist/Heresay.app/Contents/MacOS/heresay-mcp if `make app` ran, else mac/.build/debug/heresay-mcp.
// 1. Replays both captured Claude Code 2.1.347 handshakes (protocol/fixtures/mcp/): the server/discover era and the
//    initialize fallback.
// 2. Runs a whole review on a temporary copy of the fixture: start, get_notes, find_text, propose_changes, reply,
//    finish, then the apply step, then `heresay-mcp check`.
// Everything runs on a temporary copy; the script fails if the repo's fixture changes.
// Exits non-zero on the first failure. Uses only Node's standard library.

import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixtures = join(root, 'protocol/fixtures');
const bin = resolve(process.argv[2] ?? [
  join(root, 'dist/Heresay.app/Contents/MacOS/heresay-mcp'),
  join(root, 'mac/.build/debug/heresay-mcp'),
].find(existsSync) ?? 'heresay-mcp');
if (!existsSync(bin)) {
  console.error(`mcp-smoke: no heresay-mcp at ${bin}. Build it first (swift build --package-path mac --product heresay-mcp).`);
  process.exit(2);
}

/** One heresay-mcp process. `send` writes a request and resolves with its response. */
class Client {
  constructor() {
    this.proc = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.waiting = new Map();
    this.stderr = '';
    this.buffer = '';
    this.proc.stderr.on('data', (d) => { this.stderr += d; });
    this.proc.stdout.on('data', (d) => {
      this.buffer += d;
      let i;
      while ((i = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, i);
        this.buffer = this.buffer.slice(i + 1);
        const msg = JSON.parse(line);
        const w = this.waiting.get(JSON.stringify(msg.id));
        if (!w) throw new Error(`unexpected message: ${line.slice(0, 200)}`);
        this.waiting.delete(JSON.stringify(msg.id));
        w(msg);
      }
    });
  }

  send(msg) {
    this.proc.stdin.write(JSON.stringify(msg) + '\n');
    if (msg.id === undefined) return Promise.resolve(null);
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(`no reply to ${msg.method} within 10 s`)), 10_000);
      this.waiting.set(JSON.stringify(msg.id), (m) => { clearTimeout(t); res(m); });
    });
  }

  async close() {
    this.proc.stdin.end();
    const code = await new Promise((res) => this.proc.on('exit', res));
    assert.equal(code, 0, `heresay-mcp exited with ${code}`);
    assert.equal(this.waiting.size, 0, 'requests without replies');
  }
}

/** Every file under protocol/fixtures with its SHA-256, to prove the run left the repo's copy alone. */
const fingerprint = () => readdirSync(fixtures, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile())
  .map((e) => join(e.parentPath, e.name))
  .sort()
  .map((f) => `${f} ${createHash('sha256').update(readFileSync(f)).digest('hex')}`)
  .join('\n');
const before = fingerprint();

let checks = 0;
const ok = (what) => { checks += 1; console.log(`  ok ${what}`); };

const work = mkdtempSync(join(tmpdir(), 'heresay-smoke-'));
try {
  cpSync(join(fixtures, 'riverbend.pdf'), join(work, 'riverbend.pdf'));
  cpSync(join(fixtures, 'riverbend.heresay'), join(work, 'riverbend.heresay'), { recursive: true });
  // Start before the agent's first reply: no agent.json, so no decisions either.
  rmSync(join(work, 'riverbend.heresay/agent.json'));
  const notesPath = join(work, 'riverbend.heresay/notes.json');
  writeFileSync(notesPath, JSON.stringify({ ...JSON.parse(readFileSync(notesPath, 'utf8')), decisions: {} }, null, 2));
  const pdf = join(work, 'riverbend.pdf');

  console.log(`mcp-smoke: ${bin}`);
  assert.match(execFileSync(bin, ['--version'], { encoding: 'utf8' }), /^heresay-mcp \d+\.\d+\.\d+\n$/);
  ok('--version');

  // 1. The captured handshakes.
  for (const file of ['claude-code-2.1.347-discover.jsonl', 'claude-code-2.1.347-initialize.jsonl']) {
    const c = new Client();
    const lines = readFileSync(join(fixtures, 'mcp', file), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    for (const { dir, m } of lines) {
      if (dir !== 'in') continue;
      const msg = JSON.parse(JSON.stringify(m).replaceAll('{{pdf}}', pdf));
      const reply = await c.send(msg);
      if (msg.id === undefined) continue;
      assert.equal(reply.jsonrpc, '2.0');
      assert.deepEqual(reply.id, msg.id);
      if (msg.method === 'server/discover') {
        assert.ok(reply.result.supportedVersions.includes('2025-11-25'));
        assert.equal(reply.result.resultType, 'complete');
      } else if (msg.method === 'initialize') {
        assert.equal(reply.result.protocolVersion, '2025-11-25');
      } else if (msg.method === 'tools/list') {
        assert.deepEqual(reply.result.tools.map((t) => t.name), ['start', 'get_notes', 'find_text', 'propose_changes', 'reply', 'finish']);
      } else if (msg.method === 'tools/call' && msg.params.name === 'start') {
        assert.equal(reply.result.isError, false);
        assert.equal(reply.result.structuredContent.round, 1);
      } else if (msg.method === 'tools/call') {
        assert.equal(reply.error.code, -32602); // the capture called the logging stub's own tool
      }
    }
    await c.close();
    ok(`replayed ${file}`);
  }

  // 2. A whole review.
  const c = new Client();
  await c.send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'mcp-smoke', version: '1' } } });
  await c.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  let id = 1;
  const call = async (name, args, expectError = false) => {
    const r = await c.send({ jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name, arguments: { document: pdf, ...args } } });
    assert.ok(r.result, `${name}: ${JSON.stringify(r.error)}`);
    assert.equal(r.result.isError, expectError, `${name}: ${r.result.content[0].text.slice(0, 300)}`);
    assert.deepEqual(JSON.parse(r.result.content[0].text), r.result.structuredContent);
    return r.result;
  };

  let s = (await call('start', { agent: 'mcp-smoke', source: 'riverbend.html', build: 'make pdf' })).structuredContent;
  assert.equal(s.notes.waiting, 5);
  ok('start');

  const got = await call('get_notes', {});
  assert.deepEqual(got.structuredContent.notes.map((n) => n.number), [1, 2, 3, 4, 5]);
  assert.ok(got.content.some((b) => b.type === 'image' && b.mimeType === 'image/png'));
  ok('get_notes');

  const found = (await call('find_text', { query: 'Our 85 volunteers' })).structuredContent;
  assert.equal(found.matches[0].page, 1);
  ok('find_text');

  const proposed = (await call('propose_changes', { changes: [
    { note: 1, quote: 'Construction starts on 12 March 2027', replacement: 'Construction starts on 14 March 2027' },
    { note: 2, quote: 'Our 85 volunteers', replacement: 'Our 58 volunteers' },
    { note: 4, describe: 'Add a public liability insurance row.' },
    { note: 1, quote: 'not in this PDF at all', replacement: 'x' },
  ] })).structuredContent;
  assert.deepEqual(proposed.results.map((r) => r.ok ? r.change : r.error), ['r1-c1', 'r1-c2', 'r1-c3', 'QUOTE_NOT_FOUND']);
  ok('propose_changes');

  const early = (await call('finish', { summary: '3 changes' }, true)).structuredContent;
  assert.equal(early.error, 'NOTES_UNACCOUNTED');
  await call('reply', { note: 3, kind: 'answer', text: 'It comes from the county survey.' });
  await call('reply', { note: 5, kind: 'question', text: 'Which name should it be?' });
  await call('finish', { summary: '3 changes, 1 answer, 1 question' });
  ok('reply and finish (answer step)');

  // The user decides and presses Make next version.
  const notes = JSON.parse(readFileSync(notesPath, 'utf8'));
  notes.send = { seq: 3, next: 'apply' };
  notes.decisions = { 'r1-c1': { verdict: 'accepted' }, 'r1-c2': { verdict: 'accepted' }, 'r1-c3': { verdict: 'rejected' } };
  writeFileSync(notesPath, JSON.stringify(notes, null, 2));
  s = (await call('start', { agent: 'mcp-smoke' })).structuredContent;
  assert.deepEqual(s.accepted.map((a) => a.change), ['r1-c1', 'r1-c2']);
  await call('finish', { summary: '2 applied', applied: [{ change: 'r1-c1', ok: true }, { change: 'r1-c2', ok: true }] });
  ok('apply step');
  await c.close();

  const check = execFileSync(bin, ['check', join(work, 'riverbend.heresay')], { encoding: 'utf8' });
  assert.match(check, /^agent\.json is fine/);
  ok('check');
  assert.equal(fingerprint(), before, 'the repo fixture changed: tests must use a copy');
  ok('protocol/fixtures untouched');
  console.log(`mcp-smoke: ${checks} checks passed`);
} catch (e) {
  console.error(`mcp-smoke: FAILED: ${e.stack ?? e}`);
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}

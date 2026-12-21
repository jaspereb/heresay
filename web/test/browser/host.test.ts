// BrowserHost end to end, on an in-memory project with scripted pickers and fakes for the recorder and speech: the
// start screen's flows, opening and locks, the agent loop with check.json, a rebuilt PDF, a round start, a deleted
// folder coming back from its backup, recording and recovered takes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryRoot, type MemDir } from '../fsa-shim/memory.ts';
import { checkReport } from '../../src/core/check.ts';
import type { CheckFile } from '../../src/host/browser/checker.ts';
import type { FsDir, FsFile } from '../../src/host/browser/contracts.ts';
import { FAKE_TRANSCRIPT } from '../browser-audio/fakes.ts';
import { PDF, PDF2, openReview, putPdf, readAt, rig, sha256, sleep, until, writeAt, type Rig } from './helpers.ts';

const after = (r: Rig) => () => r.host.dispose();
const checkJson = async (r: Rig): Promise<CheckFile | null> => {
  const t = await readAt(r.project, 'grants/review.heresay/check.json');
  return t ? JSON.parse(t) as CheckFile : null;
};

test('first open: pick the PDF, allow its folder, and the review opens with check.json written', async (t) => {
  const r = rig();
  t.after(after(r));
  const pdf = await putPdf(r.project, 'grants/review.pdf');
  r.pickers.pdfs.push(pdf);
  const opening = (await r.host.browser!.pickPdf())!;
  assert.match(opening.key, /^[0-9a-z]{12}$/);
  assert.deepEqual(opening.where, []);
  assert.equal(await r.host.browser!.needs(opening), 'folder');

  r.pickers.folders.push(r.project);
  assert.equal(await r.host.browser!.chooseFolder(opening), 'open');
  assert.equal(r.pickers.folderCalls[0]!.id, 'folder');
  assert.equal(r.pickers.folderCalls[0]!.startIn, pdf, 'the picker opens in the PDF\'s folder');
  assert.equal(await r.host.browser!.needs(opening), 'open');
  assert.deepEqual((await r.host.browser!.openRecent(opening.key))!.where, ['my-project', 'grants']);

  r.host.browser!.open(opening);
  await until(() => r.page.navigations.length, 1000, 'navigation');
  assert.deepEqual(r.page.navigations, [`./?r=${opening.key}`]);

  r.page.search = `?r=${opening.key}`;
  const s = (await r.host.session())!;
  assert.equal(s.pdfName, 'review.pdf');
  assert.equal(s.pdfPath, 'my-project/grants/review.pdf');
  assert.equal(s.folderPath, 'my-project/grants/review.heresay');
  assert.equal(s.round, 1);
  assert.equal(s.pdfSha256, await sha256(PDF));
  assert.equal(s.incomingSha256, null);
  assert.equal(s.fallbackFolder, false);
  assert.equal(s.sync, null);
  const check = (await checkJson(r))!;
  assert.deepEqual(Object.keys(check), ['format', 'app', 'agentSha256', 'agentStamp', 'round', 'send', 'step', 'ok', 'lines']);
  const notes = JSON.parse((await r.host.read('notes'))!);
  assert.deepEqual(check, { format: 1, app: 'Heresay 2.0.0-test', agentSha256: null, agentStamp: null, round: 1, send: 0, step: null, ok: true,
    lines: checkReport(notes, null, null, 'unchanged').lines });
  assert.deepEqual(check.lines, ["Nothing to do yet: the user hasn't sent any notes."]);
});

test('the folder picker\'s answers: not inside, read-only, cancelled; a search finds a PDF resolve() misses', async (t) => {
  const r = rig();
  t.after(after(r));
  const pdf = await putPdf(r.project, 'a/b/review.pdf');
  r.pickers.pdfs.push(pdf);
  const opening = (await r.host.browser!.pickPdf())!;
  const elsewhere = memoryRoot('elsewhere');
  r.pickers.folders.push(elsewhere);
  assert.equal(await r.host.browser!.chooseFolder(opening), 'not-inside');
  assert.equal(await r.host.browser!.chooseFolder(opening), 'cancelled');
  const ro = memoryRoot('ro', { permission: 'prompt' });
  const roPdf = await putPdf(ro, 'review.pdf');
  r.pickers.pdfs.push(roPdf);
  const roOpening = (await r.host.browser!.pickPdf())!;
  r.pickers.folders.push(ro);
  assert.equal(await r.host.browser!.chooseFolder(roOpening), 'read-only');

  // A folder whose resolve() can't see the PDF (handles from different pickers): found by name and isSameEntry.
  const p = r.project;
  const blind: FsDir = {
    kind: 'directory', name: p.name, isSameEntry: (o) => p.isSameEntry(o), queryPermission: (o) => p.queryPermission(o),
    requestPermission: (o) => p.requestPermission(o), getFileHandle: (n, o) => p.getFileHandle(n, o),
    getDirectoryHandle: (n, o) => p.getDirectoryHandle(n, o), removeEntry: (n, o) => p.removeEntry(n, o),
    entries: () => p.entries(), resolve: async () => null,
  };
  r.pickers.folders.push(blind);
  assert.equal(await r.host.browser!.chooseFolder(opening), 'open');
  assert.deepEqual((await r.host.browser!.openRecent(opening.key))!.where, ['my-project', 'a', 'b']);
});

test('a PDF in a folder already allowed opens without asking; the nearest granted folder wins', async (t) => {
  const r = rig();
  t.after(after(r));
  await openReview(r, await putPdf(r.project, 'grants/review.pdf'));
  const other = await putPdf(r.project, 'reports/q3.pdf');
  r.pickers.pdfs.push(other);
  const opening = (await r.host.browser!.pickPdf())!;
  assert.deepEqual(opening.where, ['my-project', 'reports']);
  assert.equal(await r.host.browser!.needs(opening), 'open');
  // The same PDF picked again is the same record.
  r.pickers.pdfs.push(other);
  assert.equal((await r.host.browser!.pickPdf())!.key, opening.key);
});

test('after a restart the folder may need an OK again: allow, or denied', async (t) => {
  const r = rig();
  t.after(after(r));
  const { opening } = await openReview(r, await putPdf(r.project, 'grants/review.pdf'));
  r.host.dispose();
  const project = r.project as MemDir;
  project.control.permission = 'prompt';
  project.control.onRequest = 'denied';
  const later = r.another(`?r=${opening.key}`);
  t.after(after(later));
  assert.equal(await later.host.session(), null);
  assert.deepEqual(await later.host.browser!.current(), { opening: { ...opening, where: ['my-project', 'grants'] }, need: 'allow' });
  assert.equal((await later.host.browser!.recent())[0]!.state, 'allow');
  assert.equal(await later.host.browser!.allow(opening), 'denied');
  project.control.onRequest = 'granted';
  assert.equal(await later.host.browser!.allow(opening), 'open');
  assert.ok(await later.host.session());
});

test('one window per review: a second window gets "busy", also through another allowed folder', async (t) => {
  const r = rig();
  t.after(after(r));
  const { opening } = await openReview(r, await putPdf(r.project, 'grants/review.pdf'));
  const second = r.another();
  t.after(after(second));
  assert.equal(await second.host.session(), null);
  assert.equal((await second.host.browser!.current())!.need, 'busy');
  assert.equal(await second.host.browser!.needs(opening), 'busy');

  // The same PDF under a second record (reached through another root): the review id's lock stops it.
  const record = (await r.handles.review(opening.key))!;
  await r.handles.putReview({ ...record, key: 'zzzzzzzzzzzz' });
  const third = r.another('?r=zzzzzzzzzzzz');
  t.after(after(third));
  assert.equal(await third.host.session(), null);
  assert.equal((await third.host.browser!.current())!.need, 'busy');

  r.host.dispose(); // the first window closes
  assert.ok(await third.host.session());
});

test('a PDF that has gone: needs "missing", and the recent list says so', async (t) => {
  const r = rig();
  t.after(after(r));
  const { opening } = await openReview(r, await putPdf(r.project, 'grants/review.pdf'));
  r.host.dispose();
  (r.project as MemDir).drop('grants/review.pdf');
  const later = r.another();
  t.after(after(later));
  assert.equal(await later.host.session(), null);
  assert.equal((await later.host.browser!.current())!.need, 'missing');
  assert.equal((await later.host.browser!.recent())[0]!.state, 'missing');
  await later.host.browser!.forget(opening.key);
  assert.deepEqual(await later.host.browser!.recent(), []);
});

test('the agent loop: each new agent.json fires agentChanged and a check.json naming its hash', async (t) => {
  const r = rig();
  t.after(after(r));
  const { session } = await openReview(r, await putPdf(r.project, 'grants/review.pdf'));
  let changed = 0;
  r.host.on('agentChanged', () => { changed++; });
  const notes = JSON.parse((await r.host.read('notes'))!);
  // Send: one note, sent.
  const sent = {
    ...notes, send: { seq: 1, next: 'answer' }, nextNumber: 2, notes: [{
      id: 'n-d4te1c2m', number: 1, rev: 1, sentRev: 1, deleted: false, page: null, anchor: null, context: null,
      transcript: { text: 'Shorter, please.', state: 'done', edited: true, engine: null, locale: null },
      audio: null, crop: null, replies: [], earlier: [],
    }],
  };
  await r.host.write('notes', JSON.stringify(sent));
  await until(async () => (await checkJson(r))?.send === 1, 3000, 'check.json after Send');
  assert.deepEqual((await checkJson(r))!.lines, checkReport(sent, null, null, 'unchanged').lines);
  assert.equal((await checkJson(r))!.step, 'answer');

  const agent = JSON.stringify({ format: 1, round: session.round, agent: { name: 'Test agent' }, finished: { send: 1, summary: 'Done.' },
    changes: [], messages: [{ id: 'r1-m1', note: 1, rev: 1, kind: 'answer', text: 'Will do.' }] });
  const t0 = Date.now();
  await writeAt(r.project, 'grants/review.heresay/agent.json', agent);
  const sha = await sha256(agent);
  const check = await until(async () => { const c = await checkJson(r); return c?.agentSha256 === sha ? c : null; }, 3000, 'check.json');
  const took = Date.now() - t0;
  assert.ok(took < 1500, `check.json within 1.5 s (took ${took} ms)`);
  assert.equal(changed, 1);
  assert.equal(check.ok, true);
  assert.deepEqual(check.lines, checkReport(sent, null, new TextEncoder().encode(agent), 'unchanged').lines);

  // A half-written file: reported as it is (hash and all), then again once whole.
  await writeAt(r.project, 'grants/review.heresay/agent.json', agent.slice(0, 40));
  const broken = await until(async () => { const c = await checkJson(r); return c?.agentSha256 === (await sha256(agent.slice(0, 40))) ? c : null; }, 3000, 'broken');
  assert.equal(broken.ok, false);
  assert.match(broken.lines[0]!, /^agent\.json has a mistake at line 1, column 41: /);
  await writeAt(r.project, 'grants/review.heresay/agent.json', agent);
  await until(async () => (await checkJson(r))?.agentSha256 === sha, 3000, 'whole again');
  assert.equal(changed, 3);

  // Touching the file without changing it isn't a change.
  await writeAt(r.project, 'grants/review.heresay/agent.json', agent);
  await sleep(1300);
  assert.equal(changed, 3);
});

test('a rebuilt PDF: pdfChanged once it holds still, and the session reports it as incoming', async (t) => {
  const r = rig();
  t.after(after(r));
  await openReview(r, await putPdf(r.project, 'grants/review.pdf'));
  const seen: string[] = [];
  r.host.on('pdfChanged', (d) => seen.push(d.sha256));
  await putPdf(r.project, 'grants/review.pdf', PDF2);
  await until(() => seen.length, 4000, 'pdfChanged');
  assert.deepEqual(seen, [await sha256(PDF2)]);
  assert.equal((await r.host.session())!.incomingSha256, await sha256(PDF2));
  assert.deepEqual(await r.host.pdfData('incoming'), PDF2);
  assert.deepEqual(await r.host.pdfData('current'), PDF);
  await sleep(1200);
  assert.equal(seen.length, 1, 'reported once');
});

test('a round start: round 2 begins, check.json is remade for it, and the incoming PDF becomes current', async (t) => {
  const r = rig();
  t.after(after(r));
  const { session } = await openReview(r, await putPdf(r.project, 'grants/review.pdf'));
  const notes = JSON.parse((await r.host.read('notes'))!);
  await r.host.write('notes', JSON.stringify({ ...notes, send: { seq: 1, next: 'apply' } }));
  await writeAt(r.project, 'grants/review.heresay/agent.json', JSON.stringify({ format: 1, round: 1, agent: { name: 'A' }, changes: [], messages: [] }));
  await putPdf(r.project, 'grants/review.pdf', PDF2);
  const sha2 = await sha256(PDF2);
  const text2 = JSON.stringify({ format: 1, pdfSha256: sha2, extractor: 'test', pages: [] });
  const s2 = await r.host.startRound(JSON.stringify({ ...notes, round: { n: 2, pdfSha256: sha2 } }), text2);
  assert.equal(s2.round, 2);
  assert.equal(s2.pdfSha256, sha2);
  assert.equal(s2.incomingSha256, null);
  assert.equal(s2.folderPath, session.folderPath);
  const check = (await checkJson(r))!;
  assert.equal(check.round, 2);
  assert.equal(check.agentSha256, null);
  assert.ok(await readAt(r.project, 'grants/review.heresay/history/round-1/agent.json'));
  assert.deepEqual(await r.host.pdfData('current'), PDF2);
});

test('a deleted notes folder comes back from its backup, with folderRestored', async (t) => {
  const r = rig();
  t.after(after(r));
  await openReview(r, await putPdf(r.project, 'grants/review.pdf'));
  const notes = JSON.parse((await r.host.read('notes'))!);
  await r.host.write('notes', JSON.stringify({ ...notes, nextNumber: 4 }));
  await until(() => r.opfs.list().some(f => f.endsWith('/notes.json') && r.opfs.text(f)!.includes('"nextNumber":4')), 4000, 'backup');
  assert.ok(!r.opfs.list().some(f => f.includes('/crops/') || f.endsWith('check.json')), 'no crops or check.json in the backup');
  let restored = 0;
  r.host.on('folderRestored', () => { restored++; });
  (r.project as MemDir).drop('grants/review.heresay');
  await until(() => restored, 4000, 'folderRestored');
  assert.equal(JSON.parse((await r.host.read('notes'))!).nextNumber, 4);
  assert.ok(await readAt(r.project, 'grants/review.heresay/history/round-1/document.pdf'));
});

test('a notes folder deleted while Heresay was closed comes back at the next open', async (t) => {
  const r = rig();
  t.after(after(r));
  const { opening } = await openReview(r, await putPdf(r.project, 'grants/review.pdf'));
  const id = JSON.parse((await r.host.read('notes'))!).review.id;
  await until(() => r.opfs.list().some(f => f.endsWith('/notes.json')), 4000, 'backup');
  r.host.dispose();
  (r.project as MemDir).drop('grants/review.heresay');
  const later = r.another(`?r=${opening.key}`);
  t.after(after(later));
  await later.host.session();
  assert.equal(JSON.parse((await later.host.read('notes'))!).review.id, id);
});

test('recording: the take is saved to audio/, and transcribe() hands over the words heard while recording', async (t) => {
  const r = rig();
  t.after(after(r));
  await openReview(r, await putPdf(r.project, 'grants/review.pdf'));
  const words: unknown[] = [];
  r.host.on('transcript', (d) => words.push(d));
  await assert.rejects(r.host.record('../../evil'), /E_INVALID/);
  await r.host.record('n-d4te1c2m-1');
  await assert.rejects(r.host.record('n-d4te1c2m-2'), /E_BUSY/);
  const rec = await r.host.stopRecording();
  assert.deepEqual(rec, { audioId: 'n-d4te1c2m-1', durationMs: 1500, peakDbfs: -12, silent: false });
  assert.equal(await readAt(r.project, 'grants/review.heresay/audio/n-d4te1c2m-1.webm'), 'tone n-d4te1c2m-1');
  assert.deepEqual(r.audio.cleared, ['n-d4te1c2m-1']);
  assert.equal(await r.host.audioSrc('n-d4te1c2m-1'), 'blob:test/audio/webm/17');
  assert.equal(await r.host.audioSrc('n-zzzzzzzz-1'), null);
  await r.host.transcribe('n-d4te1c2m-1');
  await until(() => words.length, 2000, 'transcript');
  assert.deepEqual(words[0], { audioId: 'n-d4te1c2m-1', text: FAKE_TRANSCRIPT, engine: 'browser-on-device', locale: 'en-US' });
  await assert.rejects(r.host.transcribe('n-zzzzzzzz-1'), /E_NOT_FOUND/);
});

test('a take with no speech pack yet is transcribed from its file once the pack is ready', async (t) => {
  const r = rig();
  t.after(after(r));
  await openReview(r, await putPdf(r.project, 'grants/review.pdf'));
  const words: { text: string | null; error?: string }[] = [];
  r.host.on('transcript', (d) => words.push(d));
  const statuses: string[] = [];
  r.host.on('speech', (d) => statuses.push(d.status));
  r.speech.set('needs-download');
  await r.host.record('n-d4te1c2m-1');
  await r.host.stopRecording();
  await r.host.browser!.installSpeech();
  await until(() => statuses.includes('ready'), 2000, 'speech ready');
  await r.host.transcribe('n-d4te1c2m-1');
  await until(() => words.length, 2000, 'transcript');
  assert.equal(words[0]!.text, FAKE_TRANSCRIPT);
  assert.deepEqual(statuses, ['needs-download', 'downloading', 'ready']);
});

test('a take cut off by a closed page comes back as recordingStopped "closing" once the page listens', async (t) => {
  const r = rig();
  t.after(after(r));
  const pdf = await putPdf(r.project, 'grants/review.pdf');
  r.pickers.pdfs.push(pdf);
  const opening = (await r.host.browser!.pickPdf())!;
  r.pickers.folders.push(r.project);
  await r.host.browser!.chooseFolder(opening);
  r.page.search = `?r=${opening.key}`;
  const take = (id: string) => ({ audioId: id, bytes: new TextEncoder().encode(`left ${id}`), ext: 'm4a' as const,
    recording: { audioId: id, durationMs: 900, peakDbfs: -20, silent: false } });
  // One already saved before the page closed (only its chunks were left), one not.
  await writeAt(r.project, 'grants/review.heresay/audio/n-aaaaaaaa-1.m4a', 'saved');
  await writeAt(r.project, 'grants/review.heresay/notes.json', '');
  (r.project as MemDir).drop('grants/review.heresay');
  r.audio.left.push(take('n-aaaaaaaa-1'), take('n-bbbbbbbb-1'));
  // The folder is made at open; put the saved file in through a first open of the folder.
  await r.host.session();
  r.host.dispose();
  r.audio.left.push(take('n-aaaaaaaa-2'));
  await writeAt(r.project, 'grants/review.heresay/audio/n-aaaaaaaa-2.m4a', 'already saved');
  r.audio.left.push(take('n-cccccccc-1'));
  const later = rig({ project: r.project, opfs: r.opfs, handles: r.handles, locks: r.locks, search: r.page.search });
  t.after(after(later));
  later.audio.left.push(...r.audio.left.splice(0));
  await later.host.session();
  const got: { recording: { audioId: string }; reason: string }[] = [];
  later.host.on('recordingStopped', (d) => got.push(d));
  await until(() => got.length, 1000, 'recordingStopped');
  await sleep(20);
  assert.deepEqual(got.map(g => [g.recording.audioId, g.reason]), [['n-cccccccc-1', 'closing']]);
  assert.equal(await readAt(later.project, 'grants/review.heresay/audio/n-cccccccc-1.m4a'), 'left n-cccccccc-1');
  assert.equal(await readAt(later.project, 'grants/review.heresay/audio/n-aaaaaaaa-2.m4a'), 'already saved');
  assert.deepEqual(later.audio.cleared.sort(), ['n-aaaaaaaa-2', 'n-cccccccc-1']);
});

test('hello, prefs and the things a web page can\'t do', async (t) => {
  const store = new Map<string, string>();
  const r = rig({ env: { storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => { store.set(k, v); } } } });
  t.after(after(r));
  const h = await r.host.hello();
  assert.deepEqual(h, { version: '2.0.0-test', macOS: null, locale: 'en-AU', speech: 'ready', firstRun: true,
    claudeDesktopInstalled: false, prefs: {} });
  assert.equal((await r.host.hello()).firstRun, false);
  await r.host.setPref('agentChoice', 'claude-code');
  await r.host.setPref('sidebarHidden', true);
  await assert.rejects(r.host.setPref('agentChoice', 'Not Valid!' as never), /E_INVALID/);
  assert.equal(store.get('heresay.app.agentChoice'), '"claude-code"');
  assert.deepEqual((await r.host.hello()).prefs, { agentChoice: 'claude-code', sidebarHidden: true });
  for (const call of [() => r.host.reveal(), () => r.host.openPanel(), () => r.host.openSample(),
    () => r.host.openSettings('microphone'), () => r.host.addToClaudeDesktop(), () => r.host.moveToApplications()]) {
    await assert.rejects(call(), /^Error: E_UNSUPPORTED: /);
  }
  assert.throws(() => r.host.pdfUrl('current'), /E_UNSUPPORTED/);
  assert.throws(() => r.host.audioUrl('n-aaaaaaaa-1'), /E_UNSUPPORTED/);
  await assert.rejects(r.host.copy('x'), /E_CLIPBOARD/);
  assert.deepEqual(await r.host.connectInfo(), { helperPath: '', canConnect: false, claudeCode: '', codex: '', mcpJson: '' });
  assert.equal(r.host.kind, 'browser');
  assert.deepEqual(r.host.caps, { record: true, connect: true, reveal: false });
  await assert.rejects(r.host.read('notes'), /E_NOT_FOUND: no review is open/);
});

test('the sample is written into the chosen folder and opened from there', async (t) => {
  const r = rig();
  t.after(after(r));
  const folder = memoryRoot('Heresay sample');
  r.pickers.folders.push(folder);
  const opening = (await r.host.browser!.sample())!;
  assert.equal(opening.pdfName, 'Riverbend grant application.pdf');
  assert.deepEqual(opening.where, ['Heresay sample']);
  assert.deepEqual(r.pickers.folderCalls[0], { id: 'sample', startIn: 'documents' });
  assert.deepEqual(folder.get('Riverbend grant application.pdf'), PDF);
  r.page.search = `?r=${opening.key}`;
  assert.equal((await r.host.session())!.isSample, true);
  r.pickers.folders.push(null);
  assert.equal(await r.host.browser!.sample(), null);
});

test('"Open with" files that arrive before the page listens wait for it', async (t) => {
  const r = rig();
  t.after(after(r));
  const pdf: FsFile = await putPdf(r.project, 'review.pdf');
  r.pickers.launch([pdf]);
  await sleep(10);
  const got: string[] = [];
  r.host.browser!.onLaunch((o) => got.push(o.pdfName));
  assert.deepEqual(got, ['review.pdf']);
});

// Heresay's review screen, shown inside the chat. The user opens a PDF, clicks a spot, says or types a
// comment and sends it. The assistant answers through the server; its edits show in red until the user
// accepts or rejects each one. Every decision stays in the change list and can be reverted.

import { App, PostMessageTransport, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps/app-with-deps';
import * as pdfjs from 'pdfjs-dist/build/pdf.mjs';
import * as pdfjsWorker from 'pdfjs-dist/build/pdf.worker.mjs';
import { buildPageText, findAll, boxesFor, nearestIndex, contextAround, lineAt, setMeasure, type Box, type Item, type PageText } from './text.js';
import { dictationMaybe, checkDictation, listen } from './speech.js';
import { SAMPLE_PDF_BASE64 } from './sample.generated.js';

declare const __SERVER__: string;
const SERVER = __SERVER__;
const VERSION = '3.0.0-test.1';
(globalThis as unknown as { pdfjsWorker: unknown }).pdfjsWorker = pdfjsWorker; // PDF.js runs here, not in a worker

// Letter widths from a font like the PDF's, so an edit's box starts and ends on the right letters.
const measureCtx = document.createElement('canvas').getContext('2d');
setMeasure((text, family, font) => {
  if (!measureCtx) return text.length;
  // The PDF's own font once PDF.js has loaded it for drawing; until then a near match.
  const own = font && /^[\w-]+$/.test(font) ? `"${font}", ` : '';
  measureCtx.font = `100px ${own}${family === 'serif' ? 'Georgia, serif' : family === 'monospace' ? 'Menlo, monospace' : 'Helvetica, Arial, sans-serif'}`;
  return measureCtx.measureText(text).width;
});

// ---------- State ----------

type CommentStatus = 'sending' | 'waiting' | 'sent' | 'answered' | 'failed';
interface Comment { id: string; page: number; x: number; y: number; text: string; line: string; context: string; status: CommentStatus; reply?: string }
type EditStatus = 'proposed' | 'accepted' | 'rejected' | 'reverted' | 'replaced';
interface Edit {
  id: string; commentId?: string; page: number; find: string; replace: string; why?: string;
  original: string; start: number; end: number; boxes: Box[]; size: number; family: string; font?: string;
  status: EditStatus; replacedBy?: string;
}
interface PageView { n: number; el: HTMLDivElement; canvas: HTMLCanvasElement; layer: HTMLDivElement; scale: number; height: number; text: PageText; rendered: boolean; pdfH: number }

const state = {
  reviewId: '' as string,
  title: '' as string,
  fileName: '' as string,
  bytes: null as Uint8Array | null,
  pdf: null as pdfjs.PDFDocumentProxy | null,
  pages: [] as PageView[],
  comments: [] as Comment[],
  edits: [] as Edit[],
  nextComment: 1,
  nextEdit: 1,
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

let toastTimer = 0;
function toast(msg: string, ms = 4000): void {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.classList.remove('show'), ms);
}

/** Ask in the screen itself: chat hosts block the browser's own confirm(). */
function ask(question: string, yes: string): Promise<boolean> {
  return new Promise((resolve) => {
    const bar = $('ask');
    $('askText').textContent = question;
    $('askYes').textContent = yes;
    bar.hidden = false;
    const done = (v: boolean) => { bar.hidden = true; resolve(v); };
    $('askYes').onclick = () => done(true);
    $('askNo').onclick = () => done(false);
  });
}

// ---------- Talking to the chat ----------

const app = new App({ name: 'Heresay', version: VERSION }, {}, { autoResize: true });

app.ontoolinput = (p) => {
  const t = (p.arguments as { title?: unknown } | undefined)?.title;
  if (typeof t === 'string' && t) { state.title = t.slice(0, 120); renderHeader(); }
};
app.ontoolresult = (p) => {
  const sc = p.structuredContent as { reviewId?: unknown; title?: unknown } | undefined;
  if (typeof sc?.title === 'string') state.title = sc.title.slice(0, 120);
  if (typeof sc?.reviewId === 'string' && /^[A-Za-z0-9_-]{22,64}$/.test(sc.reviewId)) void startReview(sc.reviewId);
};
app.onhostcontextchanged = () => applyHostContext(app.getHostContext()); // the merged context, not just what changed
app.onteardown = async () => { await saveNow(); relay.close(); return {}; };

function applyHostContext(ctx: ReturnType<App['getHostContext']>): void {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  const full = ctx.displayMode === 'fullscreen';
  document.documentElement.classList.toggle('fullscreen', full);
  const canFull = (ctx.availableDisplayModes ?? []).includes('fullscreen');
  $('fullBtn').hidden = !canFull;
  $('fullBtn').textContent = full ? 'Exit full screen' : 'Full screen';
  const h = ctx.containerDimensions && 'maxHeight' in ctx.containerDimensions ? ctx.containerDimensions.maxHeight : undefined;
  if (!full && typeof h === 'number' && h > 300) document.documentElement.style.setProperty('--app-h', `${Math.min(h, 760)}px`);
}

// Comments go to the chat as soon as the user sends them. If the chat can't take one yet, it waits and
// goes with the next attempt, together with any others that queued up.
const outbox: Comment[] = [];
let sending = false;

function commentMessage(c: Comment): string {
  const lines = [`Heresay comment ${c.id} · page ${c.page} · review ${state.reviewId}`, `"${c.text}"`];
  if (c.line) lines.push(`At the pin: "${c.line}"`);
  if (c.context && c.context.replace(/…/g, '').trim() !== c.line) lines.push(`Around it: "${c.context}"`);
  if (!c.line && !c.context) lines.push('(No text near the pin: it may be a picture or a blank area.)');
  return lines.join('\n');
}

async function pump(): Promise<void> {
  if (sending) return;
  sending = true;
  let wait = 1500;
  try {
    for (let attempt = 0; outbox.length && attempt < 8; attempt++) {
      const batch = outbox.slice();
      batch.forEach((c) => { c.status = 'sending'; });
      renderComments();
      const text = batch.map(commentMessage).join('\n\n') + '\n\n(Answer each with propose_edit or reply.)';
      let ok = false;
      try {
        const r = await app.sendMessage({ role: 'user', content: [{ type: 'text', text }] });
        ok = !(r as { isError?: boolean } | undefined)?.isError;
      } catch { ok = false; }
      if (ok) {
        outbox.splice(0, batch.length);
        batch.forEach((c) => { if (c.status === 'sending') c.status = 'sent'; });
        renderComments();
        save();
        attempt = -1;
        wait = 1500;
        continue;
      }
      batch.forEach((c) => { c.status = 'waiting'; });
      renderComments();
      await new Promise((r) => setTimeout(r, wait));
      wait = Math.min(wait * 2, 15000);
    }
    if (outbox.length) {
      outbox.forEach((c) => { c.status = 'failed'; });
      outbox.length = 0;
      renderComments();
      toast('The chat didn\'t take your comment. Click its pin to try again.');
    }
  } finally {
    sending = false;
  }
}

function send(c: Comment): void {
  if (!outbox.includes(c)) outbox.push(c);
  c.status = 'waiting';
  renderComments();
  void pump();
}

let contextTimer = 0;
function tellModelAboutChanges(): void {
  clearTimeout(contextTimer);
  contextTimer = window.setTimeout(() => {
    if (!app.getHostCapabilities()?.updateModelContext) return;
    void app.updateModelContext({ content: [{ type: 'text', text: changesSummary() }] }).catch(() => undefined);
  }, 600);
}

function changesSummary(): string {
  if (!state.edits.length) return `Heresay review ${state.reviewId}: no changes yet.`;
  const lines = state.edits.map((e) => {
    const what = e.replace ? `"${e.original}" → "${e.replace}"` : `delete "${e.original}"`;
    const status = e.status === 'replaced' ? `replaced by ${e.replacedBy}` : e.status;
    return `${e.id} (page ${e.page}${e.commentId ? `, ${e.commentId}` : ''}) ${status}: ${what}`;
  });
  let out = `Heresay review ${state.reviewId}${state.fileName ? ` of ${state.fileName}` : ''}. Changes:\n` + lines.join('\n');
  if (out.length > 12000) out = out.slice(0, 12000) + '\n…';
  return out;
}

// ---------- The live link to the server ----------

const relay = (() => {
  let ws: WebSocket | null = null;
  let retry = 1000;
  let timer = 0;
  let ping = 0;
  let closed = false;
  const setLink = (s: 'live' | 'connecting' | 'offline') => {
    const l = $('link');
    l.dataset.state = s;
    l.title = s === 'live' ? 'Connected: edits appear as Claude makes them' : s === 'connecting' ? 'Connecting…' : 'Not connected: edits can\'t reach this screen';
    $('linkText').textContent = s === 'live' ? 'Live' : s === 'connecting' ? 'Connecting' : 'Offline';
  };
  function open(): void {
    if (closed || !state.reviewId) return;
    setLink('connecting');
    try {
      ws = new WebSocket(`${SERVER.replace(/^http/, 'ws')}/ws/${state.reviewId}`);
    } catch {
      setLink('offline');
      return;
    }
    ws.onopen = () => {
      retry = 1000;
      setLink('live');
      clearInterval(ping);
      ping = window.setInterval(() => { try { ws?.send('{"type":"ping"}'); } catch { /* reconnects below */ } }, 25000);
    };
    ws.onmessage = (ev) => { void onRelayMessage(ev.data); };
    ws.onclose = (ev) => {
      clearInterval(ping);
      setLink(closed ? 'offline' : 'connecting');
      if (ev.code === 4000) { setLink('offline'); $('linkText').textContent = 'Open elsewhere'; return; }
      if (!closed) { timer = window.setTimeout(open, retry); retry = Math.min(retry * 2, 20000); }
    };
  }
  async function onRelayMessage(data: unknown): Promise<void> {
    if (typeof data !== 'string' || data.length > 200_000) return;
    let m: { id?: unknown; type?: unknown; payload?: unknown };
    try { m = JSON.parse(data); } catch { return; }
    if (typeof m.id !== 'string' || typeof m.type !== 'string') return;
    let reply: { ok: boolean; result?: unknown; error?: string };
    try {
      reply = { ok: true, result: await handleRelay(m.type, m.payload) };
    } catch (e) {
      reply = { ok: false, error: e instanceof Error ? e.message : 'unknown problem' };
    }
    try { ws?.send(JSON.stringify({ replyTo: m.id, ...reply })); } catch { /* the server times out */ }
  }
  return {
    start(): void { closed = false; clearTimeout(timer); ws?.close(); open(); },
    close(): void { closed = true; clearTimeout(timer); clearInterval(ping); ws?.close(); },
  };
})();

async function handleRelay(type: string, payload: unknown): Promise<unknown> {
  const p = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
  if (!state.pdf) throw new Error('the user hasn\'t opened a PDF yet. Ask them to open one in the Heresay screen');
  switch (type) {
    case 'edit': return proposeEdits(p);
    case 'reply': {
      const c = state.comments.find((x) => x.id === p.commentId);
      const text = String(p.text ?? '').slice(0, 2000);
      if (!c) throw new Error(`there is no comment ${String(p.commentId)} on this screen`);
      c.reply = text;
      c.status = 'answered';
      renderComments();
      openBubble(c);
      save();
      return 'shown';
    }
    case 'read_page': {
      const n = Number(p.page);
      const page = state.pages[n - 1];
      if (!page) throw new Error(`the PDF has ${state.pages.length} pages, so there is no page ${n}`);
      const t = page.text.display;
      return `Page ${n} of ${state.pages.length}:\n` + (t.length > 30000 ? t.slice(0, 30000) + '…' : t || '(no text on this page: it may be a scan)');
    }
    case 'list_changes': return changesSummary();
    default: throw new Error(`unknown request ${type}`);
  }
}

function proposeEdits(p: Record<string, unknown>): { lines: string[]; allFailed: boolean } {
  const commentId = typeof p.commentId === 'string' ? p.commentId : undefined;
  const comment = state.comments.find((c) => c.id === commentId);
  const wanted = Number(p.page) || comment?.page || 0;
  const edits = Array.isArray(p.edits) ? p.edits.slice(0, 8) : [];
  const lines: string[] = [];
  let shown = 0;
  for (const raw of edits) {
    const e = raw as { find?: unknown; replace?: unknown; why?: unknown };
    const find = String(e.find ?? '').slice(0, 1000);
    const replace = String(e.replace ?? '').slice(0, 2000);
    const why = typeof e.why === 'string' ? e.why.slice(0, 300) : undefined;
    const placed = place(find, wanted, comment);
    if ('problem' in placed) { lines.push(`Not shown: ${placed.problem}`); continue; }
    const { page, match } = placed;
    const pv = state.pages[page - 1]!;
    const geo = boxesFor(pv.text, match);
    const edit: Edit = {
      id: `e${state.nextEdit++}`, commentId: comment?.id, page, find, replace, why,
      original: pv.text.display.slice(match.start, match.end), start: match.start, end: match.end,
      boxes: geo.boxes, size: geo.size, family: geo.family, font: geo.font, status: 'proposed',
    };
    state.edits.push(edit);
    shown++;
    const over = state.edits.find((o) => o !== edit && o.page === page && o.status === 'accepted' && o.start < edit.end && edit.start < o.end);
    lines.push(`${edit.id}: shown in red on page ${page}, waiting for the user to accept or reject it.` +
      (over ? ` It overlaps ${over.id}, which the user accepted; accepting ${edit.id} replaces it.` : ''));
  }
  if (comment && shown) comment.status = 'answered';
  renderAllOverlays();
  renderComments();
  renderChanges();
  if (shown) scrollToEdit(state.edits[state.edits.length - shown]!);
  save();
  tellModelAboutChanges();
  return { lines, allFailed: shown === 0 };
}

/** Where `find` is: on the page asked for, else anywhere. With several matches, the one nearest the comment. */
function place(find: string, wanted: number, comment?: Comment): { page: number; match: { start: number; end: number } } | { problem: string } {
  const order = wanted >= 1 && wanted <= state.pages.length
    ? [wanted, ...state.pages.map((_, i) => i + 1).filter((n) => n !== wanted)]
    : state.pages.map((_, i) => i + 1);
  for (const n of order) {
    const pv = state.pages[n - 1]!;
    const matches = findAll(pv.text, find);
    if (!matches.length) continue;
    if (matches.length === 1 || !comment || comment.page !== n) return { page: n, match: matches[0]! };
    const pin = nearestIndex(pv.text, comment.x, comment.y);
    matches.sort((a, b) => Math.abs(a.start - pin) - Math.abs(b.start - pin));
    return { page: n, match: matches[0]! };
  }
  const earlier = state.edits.find((e) => e.status === 'accepted' && e.replace && squashEq(e.replace, find));
  if (earlier) {
    return { problem: `"${clip(find)}" is the wording of ${earlier.id}, not the PDF's. Use the PDF's own words: find "${clip(earlier.original, 200)}" and replace it with the full new wording.` };
  }
  return { problem: `couldn't find "${clip(find)}" ${wanted ? `on page ${wanted} or any other page` : 'in the PDF'}. Copy the exact words from the PDF (read_page shows them).` };
}

const clip = (s: string, n = 80) => (s.length > n ? s.slice(0, n) + '…' : s);
const squashEq = (hay: string, needle: string) => hay.replace(/\s+/g, '').includes(needle.replace(/\s+/g, ''));

// ---------- Opening a PDF ----------

let loadingTask: pdfjs.PDFDocumentLoadingTask | null = null;

async function openPdf(bytes: Uint8Array, name: string, restoring = false): Promise<void> {
  let pdf: pdfjs.PDFDocumentProxy;
  const task = pdfjs.getDocument({ data: bytes.slice(), disableAutoFetch: true, useSystemFonts: true });
  try {
    pdf = await task.promise;
  } catch {
    void task.destroy();
    toast('That file couldn\'t be opened as a PDF.');
    return;
  }
  await loadingTask?.destroy().catch(() => undefined);
  loadingTask = task;
  if (!restoring) {
    state.comments = [];
    state.edits = [];
    state.nextComment = 1;
    state.nextEdit = 1;
    outbox.length = 0;
  }
  state.pdf = pdf;
  state.bytes = bytes;
  state.fileName = name;
  closeComposer();
  await layoutPages();
  $('empty').hidden = true;
  renderHeader();
  renderAllOverlays();
  renderComments();
  renderChanges();
  if (!restoring) { save(); void preferBigView(); }
}

/** In the chat, new turns push an inline screen up and out of sight. Once a PDF is open, ask the chat to give
 *  Heresay its own pane (full screen), where it stays put while the assistant answers. */
async function preferBigView(): Promise<void> {
  const ctx = app.getHostContext();
  if (!ctx || ctx.displayMode === 'fullscreen' || !(ctx.availableDisplayModes ?? []).includes('fullscreen')) return;
  try {
    const r = await app.requestDisplayMode({ mode: 'fullscreen' });
    document.documentElement.classList.toggle('fullscreen', r.mode === 'fullscreen');
  } catch { /* the chat said no: stay inline */ }
}

async function layoutPages(): Promise<void> {
  const pdf = state.pdf!;
  const host = $('pages');
  host.replaceChildren();
  state.pages = [];
  const width = Math.max(320, $('doc').clientWidth - 32);
  for (let n = 1; n <= pdf.numPages; n++) {
    const page = await pdf.getPage(n);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(width / base.width, 1.6);
    const vp = page.getViewport({ scale });
    const content = await page.getTextContent();
    const styles = content.styles as Record<string, { fontFamily?: string }>;
    const items: Item[] = [];
    for (const it of content.items) {
      if (!('str' in it)) continue;
      const [a, b, , d, e, f] = it.transform as number[];
      const h = Math.hypot(a!, b!) || Math.abs(d!) || it.height || 10;
      const fam = styles[it.fontName]?.fontFamily ?? 'sans-serif';
      items.push({ str: it.str, x: e!, y: f!, w: it.width, h, eol: it.hasEOL, font: it.fontName,
        family: /serif/i.test(fam) && !/sans/i.test(fam) ? 'serif' : /mono/i.test(fam) ? 'monospace' : 'sans-serif' });
    }
    const box = el('div', 'page');
    box.style.width = `${vp.width}px`;
    box.style.height = `${vp.height}px`;
    box.dataset.page = String(n);
    const canvas = el('canvas');
    const layer = el('div', 'layer');
    box.append(canvas, layer);
    const label = el('div', 'page-no', `Page ${n} of ${pdf.numPages}`);
    host.append(box, label);
    const pv: PageView = { n, el: box, canvas, layer, scale, height: vp.height, text: buildPageText(items), rendered: false, pdfH: base.height };
    state.pages.push(pv);
    layer.addEventListener('click', (ev) => onPageClick(pv, ev));
  }
  const io = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      const pv = state.pages.find((p) => p.el === en.target);
      if (pv && !pv.rendered) void renderPage(pv);
    }
  }, { root: $('doc'), rootMargin: '600px 0px' });
  state.pages.forEach((p) => io.observe(p.el));
}

async function renderPage(pv: PageView): Promise<void> {
  pv.rendered = true;
  const page = await state.pdf!.getPage(pv.n);
  const vp = page.getViewport({ scale: pv.scale });
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  pv.canvas.width = Math.floor(vp.width * ratio);
  pv.canvas.height = Math.floor(vp.height * ratio);
  pv.canvas.style.width = `${vp.width}px`;
  pv.canvas.style.height = `${vp.height}px`;
  try {
    await page.render({ canvas: pv.canvas, viewport: vp, transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined }).promise;
  } catch {
    pv.rendered = false;
  }
}

// ---------- Page coordinates ----------

/** PDF units to CSS pixels inside the page box. */
function toPx(pv: PageView, x: number, y: number): [number, number] {
  return [x * pv.scale, (pv.pdfH - y) * pv.scale];
}
function boxPx(pv: PageView, b: Box): { left: number; top: number; width: number; height: number } {
  const [x0, y1] = toPx(pv, b[0], b[3]);
  const [x1, y0] = toPx(pv, b[2], b[1]);
  return { left: x0, top: y1, width: Math.max(x1 - x0, 2), height: Math.max(y0 - y1, 4) };
}

// ---------- Comments ----------

let composer: { pv: PageView; x: number; y: number; node: HTMLElement; stopMic?: () => void } | null = null;

function onPageClick(pv: PageView, ev: MouseEvent): void {
  if ((ev.target as HTMLElement).closest('.pin, .card, .composer, .bubble, .applied')) return;
  closeBubbles();
  const r = pv.layer.getBoundingClientRect();
  const px = ev.clientX - r.left;
  const py = ev.clientY - r.top;
  openComposer(pv, px / pv.scale, pv.pdfH - py / pv.scale);
}

function openComposer(pv: PageView, x: number, y: number): void {
  closeComposer();
  const [px, py] = toPx(pv, x, y);
  const node = el('div', 'composer');
  const ghost = el('div', 'pin ghost', String(state.nextComment));
  ghost.style.left = `${px}px`;
  ghost.style.top = `${py}px`;
  const box = el('div', 'composer-box');
  box.style.left = `${Math.min(px + 14, pv.el.clientWidth - 300)}px`;
  box.style.top = `${py + 14}px`;
  const ta = el('textarea');
  ta.placeholder = 'What should change here?';
  ta.rows = 3;
  ta.maxLength = 4000;
  const row = el('div', 'row');
  const hint = el('span', 'hint', 'Enter to send');
  const mic = el('button', 'mic', 'Dictate');
  mic.type = 'button';
  mic.hidden = !dictationMaybe;
  const cancel = el('button', '', 'Cancel');
  cancel.type = 'button';
  const go = el('button', 'primary', 'Send');
  go.type = 'button';
  row.append(mic, hint, el('span', 'spacer'), cancel, go);
  box.append(ta, row);
  node.append(ghost, box);
  pv.layer.append(node);
  composer = { pv, x, y, node };
  ta.focus();
  const submit = () => {
    const text = ta.value.trim();
    if (!text) { ta.focus(); return; }
    composer?.stopMic?.();
    addComment(pv, x, y, text);
    closeComposer();
  };
  go.onclick = submit;
  cancel.onclick = () => closeComposer();
  ta.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
    if (e.key === 'Escape') { e.preventDefault(); closeComposer(); }
  };
  mic.onclick = async () => {
    if (composer?.stopMic) { composer.stopMic(); return; }
    const check = await checkDictation();
    if (!check.ok) { hint.textContent = check.message; return; }
    const before = ta.value.trim();
    mic.textContent = 'Stop';
    mic.classList.add('on');
    hint.textContent = 'Listening…';
    const stop = listen(check.lang, (heard, interim) => {
      ta.value = [before, heard, interim].filter(Boolean).join(' ');
    }, (problem) => {
      mic.textContent = 'Dictate';
      mic.classList.remove('on');
      hint.textContent = problem ?? 'Enter to send';
      if (composer) composer.stopMic = undefined;
      ta.focus();
    });
    if (composer) composer.stopMic = stop;
  };
}

function closeComposer(): void {
  composer?.stopMic?.();
  composer?.node.remove();
  composer = null;
}

function addComment(pv: PageView, x: number, y: number, text: string): void {
  const at = nearestIndex(pv.text, x, y);
  const c: Comment = { id: `c${state.nextComment++}`, page: pv.n, x, y, text, line: lineAt(pv.text, at), context: contextAround(pv.text, at), status: 'waiting' };
  state.comments.push(c);
  renderComments();
  save();
  send(c);
}

const STATUS_TEXT: Record<CommentStatus, string> = {
  sending: 'Sending to Claude…', waiting: 'Waiting for the chat…', sent: 'Claude is on it…', answered: 'Answered', failed: 'Not sent',
};

function renderComments(): void {
  for (const pv of state.pages) pv.layer.querySelectorAll('.pin:not(.ghost)').forEach((n) => n.remove());
  for (const c of state.comments) {
    const pv = state.pages[c.page - 1];
    if (!pv) continue;
    const [px, py] = toPx(pv, c.x, c.y);
    const pin = el('button', `pin ${c.status}`, c.id.slice(1));
    pin.type = 'button';
    pin.dataset.c = c.id;
    pin.style.left = `${px}px`;
    pin.style.top = `${py}px`;
    pin.title = `${c.text}\n${STATUS_TEXT[c.status]}`;
    pin.onclick = (e) => { e.stopPropagation(); toggleBubble(c); };
    pv.layer.append(pin);
  }
  const open = document.querySelector<HTMLElement>('.bubble');
  if (open) { const c = state.comments.find((x) => x.id === open.dataset.c); if (c) openBubble(c); }
}

function closeBubbles(): void { document.querySelectorAll('.bubble').forEach((b) => b.remove()); }

function toggleBubble(c: Comment): void {
  const open = document.querySelector<HTMLElement>(`.bubble[data-c="${c.id}"]`);
  closeBubbles();
  if (!open) openBubble(c);
}

function openBubble(c: Comment): void {
  closeBubbles();
  const pv = state.pages[c.page - 1];
  if (!pv) return;
  const [px, py] = toPx(pv, c.x, c.y);
  const b = el('div', 'bubble');
  b.dataset.c = c.id;
  b.style.left = `${Math.min(px + 14, pv.el.clientWidth - 300)}px`;
  b.style.top = `${py + 14}px`;
  b.append(el('div', 'who', `You · ${c.id}`), el('div', 'said', c.text));
  if (c.reply) b.append(el('div', 'who', 'Claude'), el('div', 'said reply', c.reply));
  const edits = state.edits.filter((e) => e.commentId === c.id);
  if (edits.length) b.append(el('div', 'who', `${edits.length} edit${edits.length > 1 ? 's' : ''}: ${edits.map((e) => `${e.id} ${e.status}`).join(', ')}`));
  const row = el('div', 'row');
  row.append(el('span', `status ${c.status}`, STATUS_TEXT[c.status]), el('span', 'spacer'));
  if (c.status === 'failed') {
    const again = el('button', 'primary', 'Send again');
    again.type = 'button';
    again.onclick = (e) => { e.stopPropagation(); send(c); closeBubbles(); };
    row.append(again);
  }
  const close = el('button', '', 'Close');
  close.type = 'button';
  close.onclick = (e) => { e.stopPropagation(); closeBubbles(); };
  row.append(close);
  b.append(row);
  b.onclick = (e) => e.stopPropagation();
  pv.layer.append(b);
}

// ---------- Edits on the page ----------

function renderAllOverlays(): void {
  for (const pv of state.pages) renderOverlay(pv);
}

function renderOverlay(pv: PageView): void {
  pv.layer.querySelectorAll('.strike, .whiteout, .applied, .card').forEach((n) => n.remove());
  const mine = state.edits.filter((e) => e.page === pv.n);
  // Accepted edits first, so red proposals sit on top of them.
  for (const e of mine.filter((x) => x.status === 'accepted')) {
    e.boxes.forEach((b) => {
      const r = boxPx(pv, b);
      const w = el('div', 'whiteout');
      Object.assign(w.style, { left: `${r.left - 1}px`, top: `${r.top - 1}px`, width: `${r.width + 2}px`, height: `${r.height + 2}px` });
      pv.layer.append(w);
    });
    if (e.replace) {
      const first = boxPx(pv, e.boxes[0]!);
      const right = Math.max(...e.boxes.map((b) => boxPx(pv, b)).map((r) => r.left + r.width));
      const a = el('div', 'applied', e.replace);
      a.dataset.e = e.id;
      a.title = `${e.id}: was "${e.original}". Click to see it in the change list.`;
      Object.assign(a.style, {
        left: `${first.left}px`, top: `${first.top}px`, minWidth: `${Math.max(right - first.left, 20)}px`,
        maxWidth: `${pv.el.clientWidth - first.left - 4}px`, fontSize: `${e.size * pv.scale * 0.92}px`,
        lineHeight: `${first.height}px`,
        // The PDF's own font where it has the letters (PDF.js loaded it to draw the page), else a near match.
        fontFamily: (e.font && /^[\w-]+$/.test(e.font) ? `"${e.font}", ` : '') +
          (e.family === 'serif' ? 'Georgia, "Times New Roman", serif' : e.family === 'monospace' ? 'ui-monospace, Menlo, monospace' : 'Helvetica, Arial, sans-serif'),
      });
      a.onclick = (ev) => { ev.stopPropagation(); showChanges(true); flash(e.id); };
      pv.layer.append(a);
    }
  }
  for (const e of mine.filter((x) => x.status === 'proposed')) {
    e.boxes.forEach((b) => {
      const r = boxPx(pv, b);
      const s = el('div', 'strike');
      s.dataset.e = e.id;
      Object.assign(s.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
      pv.layer.append(s);
    });
    const last = boxPx(pv, e.boxes[e.boxes.length - 1]!);
    const first = boxPx(pv, e.boxes[0]!);
    const card = el('div', 'card');
    card.dataset.e = e.id;
    const cardW = Math.min(300, Math.max(200, pv.el.clientWidth * 0.6));
    card.style.width = `${cardW}px`;
    card.style.left = `${Math.max(4, Math.min(first.left, pv.el.clientWidth - cardW - 4))}px`;
    if (pv.scale < 1.1) card.classList.add('small');
    card.style.top = `${last.top + last.height + 4}px`;
    const neu = el('div', 'new', e.replace || '(delete)');
    if (!e.replace) neu.classList.add('del');
    card.append(neu);
    if (e.why) card.append(el('div', 'why', e.why));
    const row = el('div', 'row');
    const yes = el('button', 'accept', 'Accept');
    yes.type = 'button';
    const no = el('button', 'reject', 'Reject');
    no.type = 'button';
    yes.onclick = (ev) => { ev.stopPropagation(); decide(e, 'accepted'); };
    no.onclick = (ev) => { ev.stopPropagation(); decide(e, 'rejected'); };
    row.append(el('span', 'tag', e.id), el('span', 'spacer'), no, yes);
    card.append(row);
    card.onclick = (ev) => ev.stopPropagation();
    pv.layer.append(card);
  }
}

function decide(e: Edit, to: EditStatus): void {
  if (to === 'accepted') {
    for (const o of state.edits) {
      if (o !== e && o.page === e.page && o.status === 'accepted' && o.start < e.end && e.start < o.end) {
        o.status = 'replaced';
        o.replacedBy = e.id;
      }
    }
  }
  if (e.status === 'accepted' && to !== 'accepted') {
    for (const o of state.edits) if (o.replacedBy === e.id && o.status === 'replaced') { o.status = 'accepted'; o.replacedBy = undefined; }
  }
  e.status = to;
  const pv = state.pages[e.page - 1];
  if (pv) renderOverlay(pv);
  renderChanges();
  save();
  tellModelAboutChanges();
}

function scrollToEdit(e: Edit): void {
  const pv = state.pages[e.page - 1];
  if (!pv) return;
  const r = boxPx(pv, e.boxes[0]!);
  const doc = $('doc');
  doc.scrollTo({ top: pv.el.offsetTop + r.top - doc.clientHeight / 3, behavior: 'smooth' });
}

function flash(id: string): void {
  document.querySelectorAll(`[data-e="${id}"]`).forEach((n) => {
    n.classList.remove('flash');
    void (n as HTMLElement).offsetWidth;
    n.classList.add('flash');
  });
}

// ---------- Change list ----------

const STATUS_LABEL: Record<EditStatus, string> = { proposed: 'Waiting for you', accepted: 'Accepted', rejected: 'Rejected', reverted: 'Reverted', replaced: 'Replaced' };

function renderChanges(): void {
  const list = $('changeList');
  list.replaceChildren();
  const waiting = state.edits.filter((e) => e.status === 'proposed').length;
  $('changesCount').textContent = state.edits.length ? (waiting ? `${waiting} new` : String(state.edits.length)) : '';
  $('changesBtn').classList.toggle('attention', waiting > 0);
  if (!state.edits.length) {
    list.append(el('li', 'none', 'No changes yet. Claude\'s edits appear here and on the page.'));
    return;
  }
  for (const e of [...state.edits].reverse()) {
    const li = el('li', `change ${e.status}`);
    li.dataset.e = e.id;
    const head = el('div', 'head');
    head.append(el('span', 'tag', e.id), el('span', '', ` page ${e.page}${e.commentId ? ` · ${e.commentId}` : ''}`), el('span', 'spacer'),
      el('span', `state ${e.status}`, e.status === 'replaced' ? `Replaced by ${e.replacedBy}` : STATUS_LABEL[e.status]));
    const diff = el('div', 'diff');
    diff.append(el('del', '', e.original));
    if (e.replace) diff.append(el('span', 'arrow', ' → '), el('ins', '', e.replace));
    li.append(head, diff);
    if (e.why) li.append(el('div', 'why', e.why));
    const row = el('div', 'row');
    const btn = (label: string, to: EditStatus, cls = '') => {
      const b = el('button', cls, label);
      b.type = 'button';
      b.onclick = (ev) => { ev.stopPropagation(); decide(e, to); };
      row.append(b);
    };
    if (e.status === 'proposed') { btn('Reject', 'rejected', 'reject'); btn('Accept', 'accepted', 'accept'); }
    else if (e.status === 'accepted') btn('Revert', 'reverted');
    else if (e.status === 'rejected' || e.status === 'reverted') btn('Bring back', 'proposed');
    li.append(row);
    li.onclick = () => { scrollToEdit(e); flash(e.id); };
    list.append(li);
  }
}

function showChanges(on?: boolean): void {
  const panel = $('changes');
  panel.hidden = on === undefined ? !panel.hidden : !on;
  $('changesBtn').setAttribute('aria-expanded', String(!panel.hidden));
}

function renderHeader(): void {
  $('file').textContent = state.fileName || state.title || 'No PDF open';
  $('file').title = state.title && state.fileName ? state.title : '';
}

// ---------- Saving in this browser (best effort) ----------

const DB = 'heresay-v3';
function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('reviews');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

let saveTimer = 0;
function save(): void { clearTimeout(saveTimer); saveTimer = window.setTimeout(() => void saveNow(), 400); }
async function saveNow(): Promise<void> {
  if (!state.reviewId || !state.bytes) return;
  try {
    const db = await idb();
    const tx = db.transaction('reviews', 'readwrite');
    tx.objectStore('reviews').put({
      fileName: state.fileName, bytes: state.bytes, comments: state.comments, edits: state.edits,
      nextComment: state.nextComment, nextEdit: state.nextEdit, savedAt: Date.now(),
    }, state.reviewId);
    await new Promise((r) => { tx.oncomplete = r; tx.onerror = r; });
    db.close();
  } catch { /* this browser won't keep it: the review still works until the screen closes */ }
}

async function load(reviewId: string): Promise<boolean> {
  try {
    const db = await idb();
    const saved = await new Promise<Record<string, unknown> | undefined>((resolve) => {
      const r = db.transaction('reviews').objectStore('reviews').get(reviewId);
      r.onsuccess = () => resolve(r.result as Record<string, unknown> | undefined);
      r.onerror = () => resolve(undefined);
    });
    db.close();
    if (!saved || !(saved.bytes instanceof Uint8Array)) return false;
    state.comments = (saved.comments as Comment[]) ?? [];
    state.edits = (saved.edits as Edit[]) ?? [];
    state.nextComment = Number(saved.nextComment) || state.comments.length + 1;
    state.nextEdit = Number(saved.nextEdit) || state.edits.length + 1;
    state.comments.forEach((c) => { if (c.status === 'sending' || c.status === 'waiting') c.status = 'failed'; });
    await openPdf(saved.bytes, String(saved.fileName ?? 'document.pdf'), true);
    return true;
  } catch {
    return false;
  }
}

async function startReview(reviewId: string): Promise<void> {
  if (state.reviewId === reviewId) return;
  state.reviewId = reviewId;
  renderHeader();
  relay.start();
  await load(reviewId);
}

// ---------- Wiring ----------

async function openFile(f: File | undefined): Promise<void> {
  if (!f) return;
  if (f.size > 60 * 1024 * 1024) { toast('That PDF is over 60 MB. Try a smaller one.'); return; }
  if (state.edits.length || state.comments.length) {
    if (!(await ask(`Open ${f.name}? This clears the comments and changes on this screen.`, 'Open it'))) return;
  }
  await openPdf(new Uint8Array(await f.arrayBuffer()), f.name);
}

function wire(): void {
  const input = $<HTMLInputElement>('fileInput');
  input.onchange = () => { void openFile(input.files?.[0]); input.value = ''; };
  $('openBtn').onclick = () => input.click();
  $('openBtn2').onclick = () => input.click();
  $('sampleBtn').onclick = async () => {
    if ((state.edits.length || state.comments.length) && !(await ask('Open the sample? This clears the comments and changes on this screen.', 'Open it'))) return;
    const bin = atob(SAMPLE_PDF_BASE64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    void openPdf(bytes, 'Riverbend sample.pdf');
  };
  $('changesBtn').onclick = () => showChanges();
  $('closeChanges').onclick = () => showChanges(false);
  $('fullBtn').onclick = () => {
    const full = document.documentElement.classList.contains('fullscreen');
    void app.requestDisplayMode({ mode: full ? 'inline' : 'fullscreen' }).then((r) => {
      document.documentElement.classList.toggle('fullscreen', r.mode === 'fullscreen');
      $('fullBtn').textContent = r.mode === 'fullscreen' ? 'Exit full screen' : 'Full screen';
    }).catch(() => undefined);
  };
  const doc = $('doc');
  doc.addEventListener('dragover', (e) => { e.preventDefault(); doc.classList.add('drop'); });
  doc.addEventListener('dragleave', () => doc.classList.remove('drop'));
  doc.addEventListener('drop', (e) => {
    e.preventDefault();
    doc.classList.remove('drop');
    const f = [...(e.dataTransfer?.files ?? [])].find((x) => x.type === 'application/pdf' || /\.pdf$/i.test(x.name));
    if (f) void openFile(f); else toast('Drop a PDF file.');
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeBubbles(); closeComposer(); } });
  let lastWidth = doc.clientWidth;
  new ResizeObserver(() => {
    if (!state.pdf || Math.abs(doc.clientWidth - lastWidth) < 40) return;
    lastWidth = doc.clientWidth;
    void layoutPages().then(() => { renderAllOverlays(); renderComments(); });
  }).observe(doc);
  renderChanges();
}

wire();
void app.connect(new PostMessageTransport(window.parent, window.parent)).then(() => {
  applyHostContext(app.getHostContext());
}).catch(() => {
  $('linkText').textContent = 'Not in a chat';
});

// For tests only: lets the headless test harness see the screen's state.
(globalThis as unknown as { __heresay: unknown }).__heresay = { state, changesSummary };

// The review window: wires the host, W1's store and PDF view, and the UI parts together; owns selection, keys,
// recording, the two hand-offs, rounds, notices and toasts.
import type { Hello, Host, Session } from '../host/host.ts';
import { openStore, type NoteView, type Store, type StoreState } from '../core/store.ts';
import { LARGE_PDF_BYTES, loadPdf, mountPdfView, type PdfDoc, type PdfView } from '../pdf/viewer.ts';
import type { Box, Point, Verdict } from '../protocol/types.ts';
import { ago, h, isTyping, plural } from './dom.ts';
import { icon } from './icons.ts';
import {
  COPY, makeVersionLabel, noteDeleted, noteRemoved, pasteInstruction, repliedToast, startRoundLabel, subtitle,
  undecidedWarning, waitingForVersion, waitingLine,
} from './copy.ts';
import { announce, Notices, prefs, Toasts, type NoticeSpec } from './feedback.ts';
import { ask, openSheet, sheetOpen, type MenuItem } from './overlay.ts';
import { Canvas } from './canvas.ts';
import { Sidebar, type SidebarCtx } from './sidebar.ts';
import { Toolbar } from './toolbar.ts';
import { Recorder, type RecordError } from './recorder.ts';
import { AGENT_NAMES, openConnect, type AgentTab } from './connect.ts';
import { changeLabel, noteLabel, reviewItems, sameItem, stepItem, type ReviewItem } from './model.ts';

const NUDGE_MS = 60_000;

/** Every change and message the agent has written this round, by id. */
function agentItems(s: StoreState): Map<string, 'change' | 'question' | 'answer' | 'decline'> {
  const out = new Map<string, 'change' | 'question' | 'answer' | 'decline'>();
  for (const v of s.notes) {
    for (const t of v.thread) {
      if (t.kind === 'change') out.set(t.change.id, 'change');
      else if (t.kind !== 'reply') out.set(t.message.id, t.kind);
    }
  }
  return out;
}

export class ReviewApp {
  readonly el: HTMLElement;
  private host: Host;
  private hello: Hello;
  private session: Session;
  private store: Store;
  private doc: PdfDoc;
  private view: PdfView;
  private toolbar: Toolbar;
  private canvas: Canvas;
  private sidebar: Sidebar;
  private recorder: Recorder;
  private toasts = new Toasts();
  private notices = new Notices();
  private hint: HTMLElement | null = null;
  private selection: { noteId: string | null; changeId: string | null } = { noteId: null, changeId: null };
  private current: ReviewItem | null = null;
  private sidebarShown = true;
  private waitingSince: number | null = null;
  private lastSentNotes: number | null = null;
  private pendingTyped = new Set<string>();
  private playing: { noteId: string; stop: () => void } | null = null;
  private incomingSha: string | null;
  private notNowSha: string | null = null;
  private transient = new Map<string, NoticeSpec>();
  private agentChoice: AgentTab | null;
  private ownNote = false;
  private canReadAloud = false;
  private startingRound = false;
  private timers: ReturnType<typeof setInterval>[] = [];
  private offs: (() => void)[] = [];
  private renderQueued = false;
  private seen = new Map<string, 'change' | 'question' | 'answer' | 'decline'>();

  static async open(host: Host, hello: Hello, session: Session, root: HTMLElement): Promise<ReviewApp> {
    const doc = await loadPdf({ url: host.pdfUrl('current') });
    const store = await openStore({ host, session, doc });
    return new ReviewApp(host, hello, session, store, doc, root);
  }

  private constructor(host: Host, hello: Hello, session: Session, store: Store, doc: PdfDoc, root: HTMLElement) {
    this.host = host;
    this.hello = hello;
    this.session = session;
    this.store = store;
    this.doc = doc;
    this.incomingSha = session.incomingSha256;
    const choice = prefs.get('agentChoice');
    this.agentChoice = choice && choice in AGENT_NAMES ? choice as AgentTab : null;

    this.toolbar = new Toolbar({
      zoomIn: () => this.view.zoomIn(), zoomOut: () => this.view.zoomOut(), zoomReset: () => this.view.zoomReset(),
      prevPage: () => this.view.scrollTo(Math.max(1, this.view.page - 1), undefined, { block: 'start' }),
      nextPage: () => this.view.scrollTo(Math.min(this.doc.pageCount, this.view.page + 1), undefined, { block: 'start' }),
      agent: () => void this.connect(),
      toggleSidebar: () => this.toggleSidebar(),
    }, { mac: host.kind === 'mac' });
    this.canvas = new Canvas({
      place: (page, anchor) => void this.place({ page, anchor }),
      selectNote: (id) => this.selectNote(id, 'page'),
      selectChange: (cid, nid) => this.selectChange(cid, nid, 'page'),
      move: (id, anchor) => this.store.move(id, anchor),
      decide: (cid, v) => this.decide(cid, v),
    });
    this.recorder = new Recorder(host, store);
    this.recorder.onError = (e) => this.recordError(e);
    this.recorder.onChange(() => { this.positionPill(); this.queueRender(); });
    this.sidebar = new Sidebar({
      select: (id) => (id ? this.selectNote(id, 'sidebar') : this.deselect()),
      selectChange: (cid, nid) => this.selectChange(cid, nid, 'sidebar'),
      commitText: (id, text) => this.commitText(id, text),
      editCancelled: (id) => this.commitText(id, this.store.state.byId.get(id)?.note.transcript.text ?? ''),
      decide: (cid, v) => (v ? this.decide(cid, v) : this.store.decide(cid, null)),
      decideAll: (v) => this.decideAll(v),
      step: (d) => this.step(d),
      wholeNote: () => void this.place({ page: null }),
      send: () => void this.send(),
      makeVersion: () => void this.makeVersion(),
      copyAgain: (k) => void this.copyAgain(k),
      play: (id, audioId) => this.play(id, audioId),
      reRecord: (id) => void this.reRecord(id),
      deleteNote: (id) => this.deleteNote(id),
      reply: (id, text) => { this.store.addReply(id, { text }); announce('Reply added. Not sent.'); },
      replyVoice: (id) => void this.replyVoice(id),
      removeReply: (id, rid) => this.store.removeReply(id, rid),
      typeInstead: (id) => this.sidebar.focusText(id),
      addCheckNote: (cid) => { const n = this.store.addCheckNote(cid); this.selectNote(n.id, 'sidebar'); announce(`Note ${n.number} added`); },
      headerMenu: () => this.headerMenu(),
    });

    // The demo's strip and end card come from entry-demo.ts (W3).
    this.el = h(`div.shell.host-${host.kind}`, null, this.toolbar.el,
      h('main.main', null, this.canvas.el, this.sidebar.el));
    this.canvas.overlayEl.append(this.notices.el, this.recorder.pill);
    root.replaceChildren(this.el, this.toasts.el);

    this.view = mountPdfView(this.canvas.scroller, doc);
    this.canvas.attach(this.view);
    this.wireView();
    this.offs.push(store.subscribe(() => this.queueRender()));
    this.seen = agentItems(store.state);
    this.offs.push(store.on('replied', (r) => {
      this.waitingSince = null;
      // count what is new since the last reply (the event counts everything current)
      setTimeout(() => {
        const now = agentItems(this.store.state);
        const n = { change: 0, question: 0, answer: 0, decline: 0 };
        for (const [id, kind] of now) if (!this.seen.has(id)) n[kind]++;
        this.seen = now;
        const any = n.change + n.question + n.answer + n.decline > 0;
        this.toasts.show(any ? repliedToast(r.name ?? 'Your agent', n.change, n.question, n.answer, n.decline)
          : repliedToast(r.name ?? 'Your agent', r.changes, r.questions, r.answers, r.declines),
        { label: COPY.review, run: () => this.step(1) }, { key: 'replied', ms: 10000 });
      }, 0);
    }));
    this.wireHost();
    this.wireKeys();
    this.timers.push(setInterval(() => this.queueRender(), 1000));
    if (store.state.send && !store.state.agent.caughtUp) this.waitingSince = Date.now();
    if (host.readAloud) void host.readAloud.available().then((ok) => { this.canReadAloud = ok; this.queueRender(); });
    if (session.recording) this.resumeRecording(session.recording);
    this.showHint();
    this.render();
    document.documentElement.dataset.state = 'ready';
  }

  // ---------------------------------------------------------------- wiring

  private wireView(): void {
    this.toolbar.setZoom(this.view.zoom);
    this.toolbar.setPage(this.view.page, this.doc.pageCount);
    this.offs.push(this.view.on('zoom', ({ zoom }) => { this.toolbar.setZoom(zoom); this.positionPill(); }));
    this.offs.push(this.view.on('page', ({ page }) => this.toolbar.setPage(page, this.doc.pageCount)));
    this.canvas.scroller.addEventListener('scroll', () => this.positionPill(), { passive: true });
    const ro = new ResizeObserver(() => this.positionPill());
    ro.observe(this.canvas.el);
  }

  private wireHost(): void {
    const host = this.host;
    this.offs.push(host.on('pdfChanged', ({ sha256 }) => {
      if (sha256 === this.session.pdfSha256) { this.incomingSha = null; this.queueRender(); return; }
      this.incomingSha = sha256;
      this.queueRender();
    }));
    this.offs.push(host.on('folderRestored', () => {
      this.transient.set('restored', { key: 'restored', text: COPY.folderRestored, tone: 'info', dismissible: true });
      this.queueRender();
    }));
    this.offs.push(host.on('speech', ({ status }) => { this.hello = { ...this.hello, speech: status }; this.queueRender(); }));
    this.offs.push(host.on('menu', ({ command }) => this.command(command)));
  }

  /** Commands from the Mac app's menus (and the same keys in a browser). */
  command(cmd: string): void {
    switch (cmd) {
      case 'send': void this.send(); break;
      case 'makeVersion': void this.makeVersion(); break;
      case 'wholeNote': case 'wholeDocumentNote': void this.place({ page: null }); break;
      case 'zoomIn': this.view.zoomIn(); break;
      case 'zoomOut': this.view.zoomOut(); break;
      case 'zoomReset': case 'actualSize': this.view.zoomReset(); break;
      case 'toggleSidebar': this.toggleSidebar(); break;
      case 'connect': void this.connect(); break;
      case 'copyChangeList': void this.copyChangeList(); break;
      case 'showNotesFolder': void this.host.reveal(); break;
      case 'undo': this.undo(); break;
      case 'redo': this.redo(); break;
      default: break;
    }
  }

  private wireKeys(): void {
    const onKey = (e: KeyboardEvent) => this.onKey(e);
    const onUp = (e: KeyboardEvent) => { if (e.key === 'Alt') this.canvas.el.classList.remove('hide-marks'); };
    const onBlur = () => this.canvas.el.classList.remove('hide-marks');
    document.addEventListener('keydown', onKey);
    document.addEventListener('keyup', onUp);
    window.addEventListener('blur', onBlur);
    this.offs.push(() => { document.removeEventListener('keydown', onKey); document.removeEventListener('keyup', onUp); window.removeEventListener('blur', onBlur); });
  }

  private onKey(e: KeyboardEvent): void {
    if (sheetOpen() || e.defaultPrevented) return;
    const typing = isTyping(e.target);
    const cmd = e.metaKey || e.ctrlKey;
    const mac = this.host.kind === 'mac';
    // ⌘ keys: the Mac app's menus send these as 'menu' events, so only a browser handles them here
    if (cmd && !mac) {
      const k = e.key.toLowerCase();
      if (e.key === 'Enter') { e.preventDefault(); void (e.shiftKey ? this.makeVersion() : this.send()); return; }
      if (k === 'n' && e.shiftKey) { e.preventDefault(); void this.place({ page: null }); return; }
      if ((k === '=' || k === '+') && !e.ctrlKey) { e.preventDefault(); this.view.zoomIn(); return; }
      if (k === '-' && !e.ctrlKey) { e.preventDefault(); this.view.zoomOut(); return; }
      if (k === '0' && !e.ctrlKey) { e.preventDefault(); this.view.zoomReset(); return; }
      if (k === 's' && e.ctrlKey && e.metaKey) { e.preventDefault(); this.toggleSidebar(); return; }
      if (k === 'z' && !typing) { e.preventDefault(); if (e.shiftKey) this.redo(); else this.undo(); return; }
      return;
    }
    if (cmd) return;
    if (e.key === 'Alt') { this.canvas.el.classList.add('hide-marks'); return; }
    if (this.recorder.active) {
      if (e.key === 'Enter' && !typing) { e.preventDefault(); void this.stopRecording(); return; }
      if (e.key === 'Escape') { e.preventDefault(); void this.cancelRecording(); return; }
    }
    if (typing) return;
    const sel = this.selection.noteId ? this.store.state.byId.get(this.selection.noteId) ?? null : null;
    switch (e.key) {
      case 'Escape': if (sel) { e.preventDefault(); this.deselect(); } return;
      case 'Enter':
        if (sel && !(e.target instanceof HTMLButtonElement)) { e.preventDefault(); this.sidebar.focusText(sel.id); }
        return;
      case 'j': case 'J': if (!e.shiftKey || e.key === 'j') { e.preventDefault(); this.step(1); } return;
      case 'k': case 'K': e.preventDefault(); this.step(-1); return;
      case 'ArrowDown': case 'ArrowUp':
        if (this.inScroller(e.target) && !this.current && !sel) return;
        e.preventDefault(); this.step(e.key === 'ArrowDown' ? 1 : -1); return;
      case 'a': case 'A': e.preventDefault(); if (e.shiftKey) this.decideAll('accepted'); else this.decideCurrent('accepted'); return;
      case 'r': case 'R': e.preventDefault(); if (e.shiftKey) this.decideAll('rejected'); else this.decideCurrent('rejected'); return;
      case 'v': case 'V':
        if (!sel) return;
        e.preventDefault();
        if (sel.thread.some((t) => t.from === 'agent') || sel.note.earlier.length) {
          if (this.host.caps.record) void this.replyVoice(sel.id); else this.sidebar.focusReply(sel.id);
        } else if (this.host.caps.record) void this.reRecord(sel.id);
        else this.sidebar.focusText(sel.id);
        return;
      case 'p': case 'P': if (sel) { e.preventDefault(); this.play(sel.id); } return;
      case 'Backspace': case 'Delete': if (sel) { e.preventDefault(); this.deleteNote(sel.id); } return;
      default: return;
    }
  }

  private inScroller(t: EventTarget | null): boolean {
    return t === document.body || t === this.canvas.scroller;
  }

  // ---------------------------------------------------------------- rendering

  private queueRender(): void {
    if (this.renderQueued) return;
    this.renderQueued = true;
    requestAnimationFrame(() => { this.renderQueued = false; this.render(); });
  }

  private render(): void {
    const s = this.store.state;
    // drop a selection whose note has gone (deleted, or a new round)
    if (this.selection.noteId && !s.byId.has(this.selection.noteId)) this.selection = { noteId: null, changeId: null };
    if (this.selection.changeId && !s.changes.some((c) => c.id === this.selection.changeId)) this.selection.changeId = null;
    if (this.current && !reviewItems(s).some((it) => sameItem(it, this.current))) {
      // keep it as a position marker for J/K, but it no longer highlights anything
    }
    const recId = this.recorder.active?.noteId ?? null;
    this.canvas.render(s, this.selection, recId);
    this.sidebar.render(s, this.sidebarCtx(s));
    this.renderToolbar(s);
    this.notices.set(this.noticeList(s));
    this.updateHint(s);
  }

  private agentName(s: StoreState): string | null {
    if (s.agent.name) return s.agent.name;
    if (this.host.kind === 'demo') return 'Demo agent';
    return this.agentChoice ? AGENT_NAMES[this.agentChoice] : null;
  }

  private nextVersion(s: StoreState): number { return s.round + 1; }

  private waiting(s: StoreState): SidebarCtx['waiting'] {
    // the send counter carries across rounds, so only wait when this round has something out with the agent
    if (!s.send || s.agent.caughtUp || this.incomingSha) return null;
    if (s.send.next !== 'apply' && s.counts.waiting === 0) return null;
    if (s.send.next === 'apply') return { text: waitingForVersion(this.nextVersion(s)), nudge: false, kind: 'apply' };
    const since = this.waitingSince ?? Date.now();
    const nudge = this.host.kind !== 'demo' && Date.now() - since > NUDGE_MS;
    return { text: nudge ? COPY.noReplyYet : waitingLine(this.lastSentNotes ?? s.counts.waiting), nudge, kind: 'answer' };
  }

  private sidebarCtx(s: StoreState): SidebarCtx {
    const sess = this.session;
    let saveLine: string[];
    if (this.host.kind === 'demo') saveLine = ['Demo: everything stays in this tab', 'Reload the page to start again.'];
    else if (sess.fallbackFolder) saveLine = ['Saved in your Library folder', COPY.neverUploads];
    else saveLine = [`${COPY.savedNextTo}${sess.sync ? ` · ${COPY.syncsWith(sess.sync)}` : ''}`, COPY.neverUploads];
    return {
      selection: this.selection,
      current: this.current,
      recording: this.recorder.active,
      playing: this.playing?.noteId ?? null,
      canRecord: this.host.caps.record,
      demo: this.host.kind === 'demo',
      canPlay: (v: NoteView) => (this.host.caps.record ? !!v.note.audio : this.canReadAloud && !!v.note.transcript.text.trim()),
      agentName: this.agentName(s),
      waiting: this.waiting(s),
      saveLine,
      nextVersion: this.nextVersion(s),
    };
  }

  private renderToolbar(s: StoreState): void {
    const w = this.waiting(s);
    const save = s.save.state === 'saved' ? COPY.saved : s.save.state === 'saving' ? COPY.saving : COPY.notSaved;
    let sub: string;
    if (w) sub = `Round ${s.round} · ${w.kind === 'apply' ? w.text : waitingLine(this.lastSentNotes ?? s.counts.waiting)}`;
    else if (s.agent.caughtUp && s.agent.repliedAt && s.send?.next === 'answer') sub = `Round ${s.round} · ${s.agent.name ?? 'Your agent'} replied ${ago(s.agent.repliedAt, Date.now())}`;
    else sub = subtitle(s.round, s.counts.total, save);
    this.toolbar.setTitle(this.session.pdfName, sub, s.save.state === 'failed');
    const name = this.agentName(s);
    this.toolbar.setAgent(name, this.host.kind === 'demo' ? 'static' : !name ? 'none' : w ? 'waiting' : 'connected');
    this.toolbar.setSidebar(this.sidebarShown);
  }

  private noticeList(s: StoreState): NoticeSpec[] {
    const out: NoticeSpec[] = [];
    const recording = this.recorder.busy;
    if (this.incomingSha && this.incomingSha !== this.notNowSha && !recording && !this.startingRound) {
      out.push({ key: 'incoming', tone: 'ready', icon: 'page', text: COPY.newVersionReady, actions: [
        { label: startRoundLabel(s.round + 1), primary: true, run: () => void this.startRound() },
        { label: COPY.notNow, run: () => { this.notNowSha = this.incomingSha; this.queueRender(); } }] });
    }
    if (s.readOnly) out.push({ key: 'readonly', tone: 'warn', text: 'Heresay can’t save these notes (they may be from a newer version), so they open read-only.' });
    if (s.save.state === 'failed') {
      out.push({ key: 'save', tone: 'error', text: COPY.saveFailed(s.save.noteNumber), actions: [{ label: COPY.tryAgain, run: () => void this.store.retrySave() }] });
    }
    const ae = s.agentError;
    if (ae?.kind === 'parse') {
      out.push({ key: 'agent', tone: 'warn', text: COPY.agentBroken(ae.line), actions: [{ label: COPY.copyFixRequest, run: () => void this.copy(ae.fixRequest, 'Fix request copied') }] });
    } else if (ae?.kind === 'round') {
      out.push({ key: 'agent', tone: 'warn', text: COPY.otherRound, dismissible: true });
    } else if (ae?.kind === 'format') {
      out.push({ key: 'agent', tone: 'warn', text: 'Your agent’s reply file is in a newer format, so Heresay can’t show it.', dismissible: true });
    }
    if (s.badItems.length) {
      out.push({ key: 'bad', tone: 'warn', text: COPY.badItems(s.badItems.length), actions: [{ label: COPY.details, run: () => this.badDetails() }], dismissible: true });
    }
    if (this.session.fallbackFolder && this.host.kind === 'mac') {
      out.push({ key: 'fallback', tone: 'info', icon: 'folder', text: COPY.fallbackFolder, dismissible: true,
        actions: this.host.caps.reveal ? [{ label: COPY.showInFinder, run: () => void this.host.reveal() }] : [] });
    }
    if (!s.hasText) out.push({ key: 'notext', tone: 'info', text: COPY.noText, dismissible: true });
    if (this.doc.byteLength > LARGE_PDF_BYTES) out.push({ key: 'large', tone: 'info', text: COPY.large, dismissible: true });
    if (this.host.caps.record) {
      const sp = this.hello.speech;
      if (sp === 'unavailable' || sp === 'denied') out.push({ key: 'speech', tone: 'info', icon: 'type', text: COPY.noSpeech, dismissible: true });
      else if (sp === 'needs-download') out.push({ key: 'speech', tone: 'info', icon: 'type', text: COPY.speechOffline, dismissible: true });
    }
    out.push(...this.transient.values());
    return out;
  }

  // ---------------------------------------------------------------- hint

  private showHint(): void {
    // the demo and the sample always start with it; any other document only while it has no notes
    if (this.host.kind !== 'demo' && !this.session.isSample && this.store.state.notes.length) return;
    this.hint = h('div.float-bottom', null, h('div.hint-pill', { role: 'note', 'data-testid': 'hint' }, icon('pin'), h('span', null, this.host.caps.record ? COPY.hintMac : COPY.hintDemo)));
    this.canvas.overlayEl.append(this.hint);
  }

  private updateHint(s: StoreState): void {
    if (!this.hint) return;
    const gone = this.ownNote || (this.host.kind !== 'demo' && !this.session.isSample && s.notes.length > 0);
    const pill = this.hint.firstElementChild as HTMLElement;
    if (gone && !pill.classList.contains('gone')) {
      pill.classList.add('gone');
      const el = this.hint;
      this.hint = null;
      setTimeout(() => el.remove(), 500);
    }
    if (this.hint) this.hint.hidden = this.recorder.busy;
  }

  // ---------------------------------------------------------------- selection and review

  private selectNote(id: string, from: 'page' | 'sidebar' | 'key'): void {
    const v = this.store.state.byId.get(id);
    if (!v) return;
    const firstUndecided = v.changes.find((c) => c.verdict === null) ?? null;
    const keepChange = this.selection.noteId === id && this.selection.changeId && v.changes.some((c) => c.id === this.selection.changeId);
    this.selection = { noteId: id, changeId: keepChange ? this.selection.changeId : firstUndecided?.id ?? v.changes[0]?.id ?? null };
    this.current = firstUndecided ? { kind: 'change', noteId: id, changeId: firstUndecided.id } : v.needsYou ? { kind: 'note', noteId: id } : this.current;
    this.render();
    this.sidebar.scrollToNote(id);
    if (from === 'sidebar' && v.note.page !== null && v.note.anchor) this.canvas.reveal(v.note.page, v.note.anchor);
  }

  private selectChange(cid: string, nid: string, from: 'page' | 'sidebar' | 'key'): void {
    const s = this.store.state;
    const c = s.changes.find((x) => x.id === cid);
    if (!c) return;
    this.selection = { noteId: nid, changeId: cid };
    if (c.verdict === null) this.current = { kind: 'change', noteId: nid, changeId: cid };
    this.render();
    this.sidebar.scrollToNote(nid);
    if (from !== 'page') this.revealChange(cid);
  }

  private revealChange(cid: string): void {
    const s = this.store.state;
    const c = s.changes.find((x) => x.id === cid);
    if (!c) return;
    const v = s.byId.get(c.noteId);
    if (c.page !== null) {
      const at: Point | Box | undefined = c.area ?? (v?.note.page === c.page ? v.note.anchor ?? undefined : undefined);
      this.canvas.reveal(c.page, at);
    }
  }

  private deselect(): void {
    this.selection = { noteId: null, changeId: null };
    this.render();
  }

  private step(dir: 1 | -1): void {
    const s = this.store.state;
    const items = reviewItems(s);
    const order = s.notes.map((v) => v.id);
    const cur = this.current ?? (this.selection.changeId ? { kind: 'change' as const, noteId: this.selection.noteId!, changeId: this.selection.changeId } : this.selection.noteId ? { kind: 'note' as const, noteId: this.selection.noteId } : null);
    const next = stepItem(items, cur, dir, order);
    if (!next) { announce('Nothing needs you'); return; }
    this.current = next;
    const v = s.byId.get(next.noteId);
    if (next.kind === 'change') {
      this.selection = { noteId: next.noteId, changeId: next.changeId };
      this.render();
      this.revealChange(next.changeId);
      const c = s.changes.find((x) => x.id === next.changeId);
      if (c) announce(changeLabel(c));
    } else {
      this.selection = { noteId: next.noteId, changeId: null };
      this.render();
      if (v?.note.page != null && v.note.anchor) this.canvas.reveal(v.note.page, v.note.anchor);
      if (v) announce(noteLabel(v));
    }
    this.sidebar.scrollToNote(next.noteId);
  }

  private decide(cid: string, verdict: Verdict): void {
    const c = this.store.state.changes.find((x) => x.id === cid);
    if (!c) return;
    this.store.decide(cid, verdict);
    if (verdict === 'rejected') {
      this.toasts.show(COPY.rejectedKept, { label: 'Undo', run: () => this.undo() }, { key: 'decide' });
    } else announce(COPY.accepted);
    // move on to the next item that needs you
    const s = this.store.state;
    const items = reviewItems(s);
    if (items.length) {
      this.current = { kind: 'change', noteId: c.noteId, changeId: cid };
      this.step(1);
    } else {
      this.current = null;
      this.selection = { noteId: c.noteId, changeId: cid };
      this.render();
    }
  }

  private decideCurrent(verdict: Verdict): void {
    const s = this.store.state;
    let cid = this.selection.changeId;
    const sel = this.selection.noteId ? s.byId.get(this.selection.noteId) : null;
    if (!cid || s.changes.find((c) => c.id === cid)?.verdict !== null) cid = sel?.changes.find((c) => c.verdict === null)?.id ?? null;
    if (!cid) { announce('No change selected'); return; }
    this.decide(cid, verdict);
  }

  private decideAll(verdict: Verdict): void {
    const n = this.store.decideAll(verdict);
    if (!n) return;
    const text = `${verdict === 'accepted' ? 'Accepted' : 'Rejected'} ${plural(n, 'change')}`;
    this.toasts.show(text, { label: 'Undo', run: () => this.undo() }, { key: 'decide' });
    this.current = null;
  }

  private undo(): void { if (this.store.undo()) announce('Undone'); }
  private redo(): void { if (this.store.redo()) announce('Redone'); }

  // ---------------------------------------------------------------- notes

  private async place(at: { page: number; anchor: Point | Box } | { page: null }): Promise<void> {
    if (sheetOpen() || this.store.state.readOnly) return;
    if (this.recorder.busy) await this.stopRecording();
    if (this.host.caps.record) {
      if (this.hello.firstRun && !prefs.get('primerShown')) {
        prefs.set('primerShown', '1');
        // the pin is saved before the primer; recording starts after it
        const r = this.store.addNote(at, { record: true });
        this.afterAdd(r.id);
        const ok = await ask({ title: 'Heresay uses the microphone', text: COPY.primer, icon: 'mic', buttons: [{ label: COPY.continue, value: 'go', primary: true }] });
        if (ok !== 'go' || !r.audioId) { this.store.recordingCancelled(r.audioId ?? ''); this.sidebar.focusText(r.id); return; }
        await this.recorder.start({ kind: 'new', noteId: r.id, number: r.number, audioId: r.audioId });
        return;
      }
      const r = this.store.addNote(at, { record: true });
      this.afterAdd(r.id);
      if (r.audioId) await this.recorder.start({ kind: 'new', noteId: r.id, number: r.number, audioId: r.audioId });
      return;
    }
    const r = this.store.addNote(at, { text: '' });
    this.pendingTyped.add(r.id);
    this.afterAdd(r.id);
    this.sidebar.focusText(r.id);
  }

  private afterAdd(id: string): void {
    this.ownNote = true;
    this.canvas.dropNext(id);
    this.selection = { noteId: id, changeId: null };
    this.render();
    this.sidebar.scrollToNote(id);
    this.positionPill();
  }

  private async stopRecording(): Promise<void> {
    const a = this.recorder.active;
    const rec = await this.recorder.stop();
    if (!a || !rec) return;
    // a click under 1 s with nothing heard is dropped, with Undo
    if (a.kind === 'new' && rec.durationMs < 1000 && rec.silent) {
      this.store.deleteNote(a.noteId);
      this.toasts.show(noteRemoved(a.number), { label: 'Undo', run: () => this.undo() }, { key: 'removed' });
    }
  }

  private async cancelRecording(): Promise<void> {
    const a = await this.recorder.cancel();
    if (!a) return;
    if (a.kind === 'new') {
      this.store.deleteNote(a.noteId);
      this.toasts.show(noteRemoved(a.number), { label: 'Undo', run: () => this.undo() }, { key: 'removed' });
    } else announce(a.kind === 'retake' ? 'Kept the earlier recording' : 'Reply cancelled');
  }

  private resumeRecording(r: { audioId: string; elapsedMs: number }): void {
    const s = this.store.state;
    let v: NoteView | undefined;
    let kind: 'new' | 'retake' | 'reply' = 'new';
    if (r.audioId.startsWith('u-')) { v = s.notes.find((n) => n.note.replies.some((x) => x.id === r.audioId)); kind = 'reply'; }
    else { v = s.byId.get(r.audioId.replace(/-\d+$/, '')); kind = v?.note.audio && v.note.audio.id !== r.audioId ? 'retake' : 'new'; }
    if (!v) return;
    this.recorder.active = { kind, noteId: v.id, number: v.number, audioId: r.audioId, startedAt: Date.now() - r.elapsedMs };
    this.recorder.pill.hidden = false;
    this.selection = { noteId: v.id, changeId: null };
  }

  private async reRecord(id: string): Promise<void> {
    const v = this.store.state.byId.get(id);
    if (!v || !this.host.caps.record) return;
    if (this.recorder.busy) await this.stopRecording();
    const audioId = this.store.beginRetake(id);
    this.selection = { noteId: id, changeId: this.selection.noteId === id ? this.selection.changeId : null };
    await this.recorder.start({ kind: 'retake', noteId: id, number: v.number, audioId });
  }

  private async replyVoice(id: string): Promise<void> {
    const v = this.store.state.byId.get(id);
    if (!v || !this.host.caps.record) return;
    if (this.recorder.busy) await this.stopRecording();
    const { audioId } = this.store.addReply(id, { record: true });
    if (audioId) await this.recorder.start({ kind: 'reply', noteId: id, number: v.number, audioId });
  }

  private recordError(e: RecordError): void {
    if (e === 'denied' || e === 'no-mic') {
      this.transient.set('mic', { key: 'mic', tone: 'warn', icon: 'mic', text: e === 'denied' ? COPY.micBlocked : COPY.noMic, dismissible: true,
        actions: e === 'denied' ? [{ label: COPY.openSystemSettings, run: () => void this.host.openSettings('microphone') }] : [] });
    } else {
      this.toasts.show('Heresay couldn’t start recording. You can type this note instead.');
    }
    if (this.selection.noteId) this.sidebar.focusText(this.selection.noteId);
    this.queueRender();
  }

  private positionPill(): void {
    const a = this.recorder.active;
    if (!a) return;
    const v = this.store.state.byId.get(a.noteId);
    const geom = a.kind !== 'reply' && v?.note.page != null && v.note.anchor ? this.canvas.spotRect(v.note.page, v.note.anchor) : null;
    this.recorder.position(geom);
  }

  private commitText(id: string, text: string): void {
    const v = this.store.state.byId.get(id);
    if (!v) return;
    if (!text && this.pendingTyped.has(id)) {
      this.pendingTyped.delete(id);
      this.store.deleteNote(id);
      this.toasts.show(noteRemoved(v.number), { label: 'Undo', run: () => this.undo() }, { key: 'removed' });
      return;
    }
    if (text) this.pendingTyped.delete(id);
    if (text !== v.note.transcript.text.trim()) { this.store.setText(id, text); announce(`Note ${v.number} saved`); }
  }

  private deleteNote(id: string): void {
    const v = this.store.state.byId.get(id);
    if (!v) return;
    if (this.recorder.active?.noteId === id) void this.recorder.cancel();
    this.pendingTyped.delete(id);
    this.store.deleteNote(id);
    if (this.selection.noteId === id) this.selection = { noteId: null, changeId: null };
    this.toasts.show(noteDeleted(v.number), { label: 'Undo', run: () => this.undo() }, { key: 'deleted' });
  }

  private play(id: string, audioId?: string): void {
    const was = this.playing?.noteId;
    this.playing?.stop();
    this.playing = null;
    if (was === id && !audioId) { this.queueRender(); return; }
    const v = this.store.state.byId.get(id);
    if (!v) return;
    if (this.host.caps.record) {
      const aid = audioId ?? v.note.audio?.id;
      if (!aid) return;
      let audio: HTMLAudioElement;
      try { audio = new Audio(this.host.audioUrl(aid)); } catch { return; }
      const done = () => { if (this.playing?.noteId === id) { this.playing = null; this.queueRender(); } };
      audio.addEventListener('ended', done);
      audio.addEventListener('error', done);
      void audio.play().catch(done);
      this.playing = { noteId: id, stop: () => audio.pause() };
    } else if (this.host.readAloud && this.canReadAloud) {
      const ra = this.host.readAloud;
      this.playing = { noteId: id, stop: () => ra.stop() };
      void ra.speak(v.note.transcript.text).finally(() => { if (this.playing?.noteId === id) { this.playing = null; this.queueRender(); } });
    }
    this.queueRender();
  }

  // ---------------------------------------------------------------- hand-offs

  private agentKnown(): boolean {
    return !!this.store.state.agent.name || this.agentChoice !== null || !this.host.caps.connect;
  }

  private async connect(): Promise<boolean> {
    if (!this.host.caps.connect) return false;
    const r = await openConnect(this.host, { claudeDesktopInstalled: this.hello.claudeDesktopInstalled, initial: this.agentChoice,
      moveToApps: () => void this.host.moveToApplications() });
    if (r.done) { this.agentChoice = r.tab; prefs.set('agentChoice', r.tab); this.queueRender(); }
    return r.done;
  }

  private async send(): Promise<void> {
    if (sheetOpen() || this.store.state.readOnly) return;
    if (this.recorder.busy) await this.stopRecording();
    let s = this.store.state;
    if (s.toSend.notes + s.toSend.replies === 0) return;
    if (!this.agentKnown() && !(await this.connect())) return;
    s = this.store.state;
    if (s.toSend.transcribing > 0) {
      const v = await ask({ title: COPY.stillTranscribing(s.toSend.transcribing), icon: 'alert',
        buttons: [{ label: 'Cancel', value: 'no' }, { label: COPY.sendAnyway, value: 'send', primary: true }] });
      if (v !== 'send') return;
    }
    s = this.store.state;
    if (s.toSend.empty > 0) {
      const v = await ask({ title: COPY.noTextNotes(s.toSend.empty), icon: 'alert',
        buttons: [{ label: COPY.typeThem, value: 'type' }, { label: COPY.sendAnyway, value: 'send', primary: true }] });
      if (v === 'type') {
        const first = this.store.state.notes.find((n) => n.status === 'draft' && !n.note.transcript.text.trim());
        if (first) { this.selectNote(first.id, 'sidebar'); this.sidebar.focusText(first.id); }
        return;
      }
      if (v !== 'send') return;
    }
    let handoff;
    try { handoff = await this.store.send(); }
    catch { this.toasts.show('Heresay couldn’t copy the message. Try again.'); return; }
    this.waitingSince = Date.now();
    this.lastSentNotes = handoff.notes + handoff.replies;
    this.queueRender();
    if (this.host.kind === 'demo') { announce('Sent to the demo agent'); return; }
    this.copiedSheet('answer');
  }

  private async makeVersion(): Promise<void> {
    if (sheetOpen() || this.store.state.readOnly) return;
    const s = this.store.state;
    if (s.accepted === 0) return;
    if (this.recorder.busy) await this.stopRecording();
    const next = this.nextVersion(s);
    if (s.undecided > 0) {
      const v = await ask({ title: undecidedWarning(s.undecided, next), icon: 'alert',
        buttons: [{ label: COPY.keepReviewing, value: 'keep' }, { label: makeVersionLabel(next), value: 'make', primary: true }] });
      if (v !== 'make') return;
    }
    if (!this.agentKnown() && !(await this.connect())) return;
    try { await this.store.makeNextVersion(); }
    catch { this.toasts.show('Heresay couldn’t copy the message. Try again.'); return; }
    this.waitingSince = Date.now();
    this.queueRender();
    if (this.host.kind === 'demo') { announce(waitingForVersion(next)); return; }
    this.copiedSheet('apply');
  }

  private copiedSheet(kind: 'answer' | 'apply'): void {
    if (prefs.get('hideCopied') === '1') { this.toasts.show(COPY.messageCopied, { label: COPY.copyAgain, run: () => void this.copyAgain(kind) }); return; }
    const agent = this.agentName(this.store.state);
    openSheet({
      label: COPY.messageCopied, narrow: true, initialFocus: '.btn.primary',
      build: (sheet, close) => {
        const hide = h('input', { type: 'checkbox', id: 'hide-copied' }) as HTMLInputElement;
        hide.addEventListener('change', () => prefs.set('hideCopied', hide.checked ? '1' : '0'));
        const again = h('button.btn', { type: 'button' }, COPY.copyAgain);
        again.addEventListener('click', async () => { await this.copyAgain(kind); again.textContent = 'Copied'; setTimeout(() => { again.textContent = COPY.copyAgain; }, 1500); });
        sheet.append(
          h('div.sheet-h', null, h('div.big-icon', null, icon('copy')), h('h2', null, COPY.messageCopied)),
          h('div.sheet-b', null, h('p.sheet-lead', { 'data-testid': 'paste-instruction' }, pasteInstruction(agent))),
          h('div.sheet-f', null, h('label.check-label', { for: 'hide-copied' }, hide, COPY.dontShowAgain), h('span.grow'), again,
            h('button.btn.primary', { type: 'button', onclick: close }, COPY.done)));
      },
    });
  }

  private async copyAgain(kind: 'answer' | 'apply'): Promise<void> {
    await this.copy(this.store.message(kind), COPY.messageCopied);
    if (kind === 'answer') this.waitingSince = Date.now();
  }

  private async copy(text: string, done: string): Promise<void> {
    try { await this.host.copy(text); this.toasts.show(done, undefined, { key: 'copied' }); }
    catch { this.toasts.show('Heresay couldn’t copy that. Try again.'); }
  }

  private async copyChangeList(): Promise<void> {
    const md = this.store.changeList();
    if (!md.trim()) { this.toasts.show('No accepted changes yet.'); return; }
    await this.copy(md, 'Change list copied');
  }

  private headerMenu(): (MenuItem | 'sep')[] {
    const items: (MenuItem | 'sep')[] = [
      { label: COPY.copyChangeList, run: () => void this.copyChangeList(), disabled: this.store.state.accepted === 0 },
    ];
    if (this.host.caps.reveal) items.push({ label: COPY.showNotesFolder, key: '⌥⌘R', run: () => void this.host.reveal() });
    if (this.host.caps.connect) items.push('sep', { label: 'Connect an agent…', run: () => void this.connect() });
    return items;
  }

  private badDetails(): void {
    const list = h('ul.details-list', null, this.store.state.badItems.map((b) => h('li', null, b.id ? `${b.id}: ${b.reason}` : b.reason)));
    void ask({ title: COPY.badItems(this.store.state.badItems.length), text: 'Ask your agent to run its check and fix these.', extra: list,
      buttons: [{ label: COPY.done, value: 'ok', primary: true }] });
  }

  private toggleSidebar(): void {
    this.sidebarShown = !this.sidebarShown;
    this.el.classList.toggle('sidebar-hidden', !this.sidebarShown);
    this.render();
  }

  // ---------------------------------------------------------------- rounds

  private async startRound(): Promise<void> {
    if (this.startingRound) return;
    if (this.recorder.busy) await this.stopRecording();
    this.startingRound = true;
    this.render();
    let incoming: PdfDoc | null = null;
    try {
      incoming = await loadPdf({ url: this.host.pdfUrl('incoming') });
      const session = await this.store.startNextRound(incoming);
      this.canvas.detach();
      this.view.destroy();
      void this.doc.destroy();
      this.doc = incoming;
      this.session = session;
      this.view = mountPdfView(this.canvas.scroller, incoming);
      this.canvas.attach(this.view);
      this.wireView();
      this.incomingSha = session.incomingSha256;
      this.notNowSha = null;
      this.selection = { noteId: null, changeId: null };
      this.current = null;
      this.waitingSince = null;
      this.lastSentNotes = null;
      this.seen = agentItems(this.store.state);
      this.toasts.clear();
      announce(`Round ${session.round} started`);
    } catch (e) {
      if (incoming && incoming !== this.doc) void incoming.destroy();
      const code = String(e instanceof Error ? e.message : e).split(':')[0];
      this.toasts.show(code === 'E_PDF_CHANGED' ? 'The PDF changed again while starting. Try again in a moment.' : 'Heresay couldn’t start the next round. Your notes are safe.');
    } finally {
      this.startingRound = false;
      this.render();
    }
  }

  destroy(): void {
    for (const t of this.timers) clearInterval(t);
    for (const off of this.offs) off();
    this.canvas.detach();
    this.view.destroy();
    this.store.destroy();
    void this.doc.destroy();
  }
}

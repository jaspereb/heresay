// The review window: wires the host, W1's store and PDF view, and the UI parts together; owns selection, keys,
// recording, the two hand-offs, rounds, notices and toasts.
import type { Hello, Host, Opening, Session } from '../host/host.ts';
import { openStore, type NoteView, type Store, type StoreState } from '../core/store.ts';
import { LARGE_PDF_BYTES, loadPdf, mountPdfView, type PdfDoc, type PdfView } from '../pdf/viewer.ts';
import type { Box, Point, Verdict } from '../protocol/types.ts';
import { ago, h, isTyping, plural } from './dom.ts';
import { icon } from './icons.ts';
import {
  agentDisplayName, BROWSER, COPY, makeVersionLabel, noteDeleted, noteRemoved, pasteInstruction, repliedToast, startRoundLabel,
  stillTranscribingBeforeVersion, subtitle, undecidedWarning, versionLine, waitingForVersion, waitingLine,
} from './copy.ts';
import { announce, Notices, prefs, Toasts, type NoticeSpec } from './feedback.ts';
import { ask, openMenu, openSheet, sheetOpen, type MenuItem } from './overlay.ts';
import { Canvas } from './canvas.ts';
import { Sidebar, type SidebarCtx } from './sidebar.ts';
import { Toolbar } from './toolbar.ts';
import { Recorder, type RecordError } from './recorder.ts';
import { AGENT_NAMES, openConnect, validTab, type AgentTab } from './connect.ts';
import { keys } from './keys.ts';
import { aboutSheet, shortcutsSheet, whereSheet } from './browser-sheets.ts';
import { changeLabel, noteLabel, reviewItems, sameItem, stepItem, type ReviewItem } from './model.ts';

const NUDGE_MS = 60_000;

/** What the browser app gives a review window (SPEC-2 §4.4, §4.20). */
export interface ReviewOptions {
  /** A PDF dropped on the window: open it here instead. */
  openOther?: (o: Opening) => void;
  /** A new version of Heresay is already waiting. */
  update?: boolean;
}

/** The PDF's bytes from the host when it gives them (the browser app), else its URL. */
async function pdfSource(host: Host, which: 'current' | 'incoming'): Promise<{ url: string } | { data: Uint8Array }> {
  return host.pdfData ? { data: await host.pdfData(which) } : { url: host.pdfUrl(which) };
}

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
  /** Something was sent from this window: the first-run hint has done its job. */
  private sentSomething = false;
  /** The last recording failed because the microphone is off or missing: offer no Re-record until one works. */
  private micUnavailable = false;
  private timers: ReturnType<typeof setInterval>[] = [];
  private offs: (() => void)[] = [];
  private viewOffs: (() => void)[] = [];
  private renderQueued = false;
  private seen = new Map<string, 'change' | 'question' | 'answer' | 'decline'>();
  private opts: ReviewOptions;
  private readonly browser: boolean;
  /** Browser app: a new version of Heresay is waiting (shown while no recording runs). */
  private updateWaiting = false;
  /** Browser app: the speech status seen last, to say "Speech is ready." once it changes to ready. */
  private lastSpeech: Hello['speech'];
  private repliedOff: (() => void) | null = null;
  private noWords = false;
  private audioUrl: string | null = null;

  static async open(host: Host, hello: Hello, session: Session, root: HTMLElement, opts: ReviewOptions = {}): Promise<ReviewApp> {
    const doc = await loadPdf(await pdfSource(host, 'current'));
    const store = await openStore({ host, session, doc });
    return new ReviewApp(host, hello, session, store, doc, root, opts);
  }

  private constructor(host: Host, hello: Hello, session: Session, store: Store, doc: PdfDoc, root: HTMLElement, opts: ReviewOptions) {
    this.host = host;
    this.opts = opts;
    this.browser = host.kind === 'browser';
    this.updateWaiting = !!opts.update;
    this.lastSpeech = hello.speech;
    this.hello = hello;
    this.session = session;
    this.store = store;
    this.doc = doc;
    this.incomingSha = session.incomingSha256;
    const choice = prefs.get('agentChoice');
    this.agentChoice = choice && validTab(choice, this.browser) ? choice : null;
    this.sidebarShown = !prefs.get('sidebarHidden');

    this.toolbar = new Toolbar({
      zoomIn: () => this.view.zoomIn(), zoomOut: () => this.view.zoomOut(), zoomReset: () => this.view.zoomReset(),
      prevPage: () => this.view.scrollTo(Math.max(1, this.view.page - 1), undefined, { block: 'start' }),
      nextPage: () => this.view.scrollTo(Math.min(this.doc.pageCount, this.view.page + 1), undefined, { block: 'start' }),
      agent: () => void this.connect(),
      toggleSidebar: () => this.toggleSidebar(),
      // Focus goes back to ⋯ before a command runs, so a sheet it opens returns focus there when it closes.
      more: this.browser ? (anchor) => openMenu(anchor,
        this.moreMenu().map((it) => (it === 'sep' ? it : { ...it, run: () => { anchor.focus(); it.run(); } })), BROWSER.more) : undefined,
    }, { mac: host.kind === 'mac', connect: this.browser ? BROWSER.connect : undefined });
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
      leftEmpty: (id) => this.leftEmpty(id),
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
    this.el.classList.toggle('sidebar-hidden', !this.sidebarShown);
    this.canvas.overlayEl.append(this.notices.el, this.recorder.pill);
    root.replaceChildren(this.el, this.toasts.el);

    this.view = mountPdfView(this.canvas.scroller, doc);
    this.canvas.attach(this.view);
    this.wireView();
    // The scroller and the canvas outlive each round's view, so these are wired once.
    const onScroll = () => this.positionPill();
    this.canvas.scroller.addEventListener('scroll', onScroll, { passive: true });
    const ro = new ResizeObserver(() => this.positionPill());
    ro.observe(this.canvas.el);
    this.offs.push(() => { this.canvas.scroller.removeEventListener('scroll', onScroll); ro.disconnect(); });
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
        // Nothing new (or the agent finished making the next version: the banner says that): no toast.
        if (n.change + n.question + n.answer + n.decline === 0 || this.store.state.send?.next === 'apply') return;
        const name = r.name ? agentDisplayName(r.name) : 'Your agent';
        this.repliedOff = this.toasts.show(repliedToast(name, n.change, n.question, n.answer, n.decline),
          { label: COPY.review, run: () => this.step(1) }, { key: 'replied', ms: 10000 });
      }, 0);
    }));
    this.offs.push(this.toasts.onChange(() => this.updateHint(this.store.state)));
    this.wireHost();
    this.wireKeys();
    this.timers.push(setInterval(() => this.queueRender(), 1000));
    if (store.state.send && !store.state.agent.caughtUp) this.waitingSince = Date.now();
    if (host.readAloud) void host.readAloud.available().then((ok) => { this.canReadAloud = ok; this.queueRender(); });
    if (session.recording) this.resumeRecording(session.recording);
    host.setFlush?.(() => this.flush());
    host.setDirty?.(() => this.store.hasUnsaved() || this.recorder.busy || this.sidebar.editing());
    if (this.browser) this.wireBrowser();
    this.showHint();
    this.render();
    document.documentElement.dataset.state = 'ready';
  }

  /** Saves everything before the window closes (the Mac app awaits this): words still in a field, then the save timer. */
  async flush(): Promise<void> {
    this.commitEditing();
    await this.store.flush();
  }

  /** Ends any edit in progress, so what's in a text field is in the store before a hand-off or a close. */
  private commitEditing(): void {
    const el = document.activeElement;
    if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) el.blur();
  }

  // ---------------------------------------------------------------- wiring

  private wireView(): void {
    for (const off of this.viewOffs) off();
    this.toolbar.setZoom(this.view.zoom);
    this.toolbar.setPage(this.view.page, this.doc.pageCount);
    this.viewOffs = [
      this.view.on('zoom', ({ zoom }) => { this.toolbar.setZoom(zoom); this.positionPill(); }),
      this.view.on('page', ({ page }) => this.toolbar.setPage(page, this.doc.pageCount)),
    ];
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
    this.offs.push(host.on('speech', ({ status, reason }) => {
      this.hello = { ...this.hello, speech: status };
      if (this.browser) {
        if (reason === 'no-words') this.noWords = true;
        if (status === 'ready' && this.lastSpeech !== 'ready') {
          this.toasts.show(BROWSER.speechReady, undefined, { key: 'speech' });
          this.store.retranscribe();
        }
      }
      this.lastSpeech = status;
      this.queueRender();
    }));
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
    if (cmd && this.browser) { this.browserKey(e, typing); return; }
    // ⌘ keys: the Mac app's menus send these as 'menu' events, so only a browser handles them here
    if (cmd && !mac) {
      const k = e.key.toLowerCase();
      if (e.key === 'Enter') { e.preventDefault(); void (e.shiftKey ? this.makeVersion() : this.send()); return; }
      if (k === 'n' && e.shiftKey) { e.preventDefault(); void this.place({ page: null }); return; }
      // On a Mac, Ctrl+= is the browser's own zoom; elsewhere the demo shows Ctrl+= as its zoom (pcDemo), so it takes it.
      const zoomKey = !e.ctrlKey || this.pcDemo;
      if ((k === '=' || k === '+') && zoomKey) { e.preventDefault(); this.view.zoomIn(); return; }
      if ((k === '-' || k === '_') && zoomKey) { e.preventDefault(); this.view.zoomOut(); return; }
      if (k === '0' && zoomKey) { e.preventDefault(); this.view.zoomReset(); return; }
      if (k === 's' && e.ctrlKey && e.metaKey) { e.preventDefault(); this.toggleSidebar(); return; }
      if (k === 'z' && !typing) { e.preventDefault(); if (e.shiftKey) this.redo(); else this.undo(); return; }
      if (k === 'y' && !typing && this.pcDemo) { e.preventDefault(); this.redo(); return; }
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
          if (this.canRecord()) void this.replyVoice(sel.id); else this.sidebar.focusReply(sel.id);
        } else if (this.canRecord()) void this.reRecord(sel.id);
        else this.sidebar.focusText(sel.id);
        return;
      case 'p': case 'P': if (sel) { e.preventDefault(); this.play(sel.id); } return;
      case 'Backspace': case 'Delete': if (sel) { e.preventDefault(); this.deleteNote(sel.id); } return;
      // The browser app's whole-document note: Ctrl+Shift+N opens a private window there (SPEC-2 §4.9).
      case 'N': if ((this.browser || this.pcDemo) && e.shiftKey && !e.altKey) { e.preventDefault(); void this.place({ page: null }); } return;
      default: return;
    }
  }

  /** The browser app's Ctrl keys (⌘ on a Mac), SPEC-2 §6.3. */
  private browserKey(e: KeyboardEvent, typing: boolean): void {
    const mod = keys.mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
    if (!mod || e.altKey) return;
    const k = e.key.toLowerCase();
    if (e.key === 'Enter') { e.preventDefault(); void (e.shiftKey ? this.makeVersion() : this.send()); return; }
    if (k === '=' || k === '+') { e.preventDefault(); this.view.zoomIn(); return; }
    if (k === '-' || k === '_') { e.preventDefault(); this.view.zoomOut(); return; }
    if (k === '0') { e.preventDefault(); this.view.zoomReset(); return; }
    if (typing) return;
    if (k === 'z') { e.preventDefault(); if (e.shiftKey) this.redo(); else this.undo(); return; }
    if (k === 'y' && !keys.mac) { e.preventDefault(); this.redo(); }
  }

  private canRecord(): boolean { return this.host.caps.record && !this.micUnavailable; }

  /** The demo on Windows or Linux shows the browser app's Ctrl labels (keys.ts), so it also takes Ctrl+= and Ctrl+Y,
   *  and Shift+N for the whole document (Ctrl+Shift+N opens a private window there). ⌘ and Ctrl both still work. */
  private get pcDemo(): boolean { return this.host.kind === 'demo' && !keys.mac; }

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
    this.toasts.refresh();
  }

  /** The agent's name as the UI shows it: the name it gave itself (shown safely, at most 40 characters), else the one
   *  the user chose in Connect. */
  private agentName(s: StoreState): string | null {
    if (s.agent.name) return agentDisplayName(s.agent.name);
    if (this.host.kind === 'demo') return 'Demo agent';
    return this.chosenAgent();
  }

  /** The agent the user picked in Connect, never a name from the agent's own file (Heresay's own words use this). */
  private chosenAgent(): string | null {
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
    // The browser app's footer agrees with the toolbar when a save fails (lost folder access, disk full).
    else if (this.browser && s.save.state === 'failed') saveLine = [COPY.notSaved, COPY.neverUploads];
    else saveLine = [`${COPY.savedNextTo}${sess.sync ? ` · ${COPY.syncsWith(sess.sync)}` : ''}`, COPY.neverUploads];
    return {
      selection: this.selection,
      current: this.current,
      recording: this.recorder.active,
      playing: this.playing?.noteId ?? null,
      canRecord: this.host.caps.record && !this.micUnavailable,
      demo: this.host.kind === 'demo',
      browser: this.browser,
      speechWait: !this.browser ? null : this.hello.speech === 'needs-download' ? 'download' : this.hello.speech === 'downloading' ? 'downloading' : null,
      canPlay: (v: NoteView) => (this.host.caps.record ? !!v.note.audio : this.canReadAloud && !!v.note.transcript.text.trim()),
      agentName: this.agentName(s),
      waiting: this.waiting(s),
      saveLine,
      nextVersion: this.nextVersion(s),
      versionReady: !!this.incomingSha,
    };
  }

  private renderToolbar(s: StoreState): void {
    const w = this.waiting(s);
    const save = s.save.state === 'saved' ? COPY.saved : s.save.state === 'saving' ? COPY.saving : COPY.notSaved;
    let sub: string;
    if (w) sub = versionLine(s.round, w.kind === 'apply' ? w.text : waitingLine(this.lastSentNotes ?? s.counts.waiting));
    else if (s.agent.caughtUp && s.agent.repliedAt && s.send?.next === 'answer') sub = versionLine(s.round, `${this.agentName(s) ?? 'Your agent'} replied ${ago(s.agent.repliedAt, Date.now())}`);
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
      out.push({ key: 'incoming', tone: 'ready', icon: 'page', text: this.browser ? BROWSER.versionReady(s.round + 1) : COPY.newVersionReady, actions: [
        { label: startRoundLabel(s.round + 1), primary: true, run: () => void this.startRound() },
        { label: COPY.notNow, run: () => { this.notNowSha = this.incomingSha; this.queueRender(); } }] });
    }
    if (s.readOnly) out.push({ key: 'readonly', tone: 'warn', text: 'Heresay can’t save these notes (they may be from a newer version), so they open read-only.' });
    if (s.save.state === 'failed') {
      if (this.browser && s.save.message.startsWith('E_NO_ACCESS')) {
        out.push({ key: 'save', tone: 'error', icon: 'folder', text: BROWSER.lostAccess(this.session.pdfPath.split('/')[0] ?? ''),
          actions: [{ label: BROWSER.allow, primary: true, run: () => void this.reallow() }] });
      } else {
        out.push({ key: 'save', tone: 'error', text: COPY.saveFailed(s.save.noteNumber), actions: [{ label: COPY.tryAgain, run: () => void this.store.retrySave() }] });
      }
    }
    const ae = s.agentError;
    if (ae?.kind === 'parse') {
      out.push({ key: 'agent', tone: 'warn', text: this.browser ? BROWSER.agentBroken : COPY.agentBroken(ae.line), actions: [{ label: COPY.copyFixRequest, run: () => void this.copy(ae.fixRequest, 'Fix request copied') }] });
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
      if (this.browser) out.push(...this.speechNotice(sp));
      else if (sp === 'unavailable' || sp === 'denied') out.push({ key: 'speech', tone: 'info', icon: 'type', text: COPY.noSpeech, dismissible: true });
      else if (sp === 'needs-download') out.push({ key: 'speech', tone: 'info', icon: 'type', text: COPY.speechOffline, dismissible: true });
    }
    if (this.browser && s.recovered > 0) out.push({ key: 'recovered', tone: 'info', icon: 'mic', text: BROWSER.recovered(s.recovered === 1 ? s.recoveredNote : null), dismissible: true });
    if (this.browser && this.updateWaiting && !recording) {
      out.push({ key: 'update', tone: 'ready', icon: 'refresh', text: BROWSER.update, actions: [{ label: BROWSER.reload, primary: true, run: () => void this.applyUpdate() }] });
    }
    out.push(...this.transient.values());
    return out;
  }

  /** The browser's on-device speech (SPEC-2 §5.9). The download starts only from [Download]. */
  private speechNotice(sp: Hello['speech']): NoticeSpec[] {
    if (sp === 'needs-download') {
      const files = this.host.browser;
      return [{ key: 'speech', tone: 'info', icon: 'type', text: BROWSER.speechDownload, dismissible: true,
        actions: files ? [{ label: BROWSER.download, primary: true, run: () => void files.installSpeech().catch(() => {}) }] : [] }];
    }
    if (sp === 'downloading') return [{ key: 'speech', tone: 'info', icon: 'type', text: BROWSER.speechDownloading, dismissible: true }];
    if (sp === 'unavailable' || sp === 'denied') {
      return [{ key: 'speech', tone: 'info', icon: 'type', text: this.noWords ? BROWSER.speechNoWords : BROWSER.speechUnavailable, dismissible: true }];
    }
    return [];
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
    const gone = this.ownNote || this.sentSomething || (this.host.kind !== 'demo' && !this.session.isSample && s.notes.length > 0);
    const pill = this.hint.firstElementChild as HTMLElement;
    if (gone && !pill.classList.contains('gone')) {
      pill.classList.add('gone');
      const el = this.hint;
      this.hint = null;
      setTimeout(() => el.remove(), 500);
    }
    // It shares the bottom of the window with the recording pill and the toasts: never both at once.
    if (this.hint) this.hint.hidden = this.recorder.busy || this.toasts.count > 0;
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

  /** In the browser app, "… replied [Review]" goes once the user is reviewing, so it doesn't stack under the next toast. */
  private reviewing(): void {
    if (!this.browser) return;
    this.repliedOff?.();
    this.repliedOff = null;
  }

  private decide(cid: string, verdict: Verdict): void {
    const c = this.store.state.changes.find((x) => x.id === cid);
    if (!c) return;
    this.reviewing();
    this.store.decide(cid, verdict);
    if (verdict === 'rejected') {
      // Undo here means "this change", whatever happened since: only while it is still rejected.
      this.toasts.show(COPY.rejectedKept, { label: 'Undo', run: () => this.store.decide(cid, null) },
        { key: 'decide', valid: () => this.store.state.changes.find((x) => x.id === cid)?.verdict === 'rejected' && !this.store.state.readOnly });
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

  /** A or R: decides the selected change, and only that one. */
  private decideCurrent(verdict: Verdict): void {
    const c = this.selection.changeId ? this.store.state.changes.find((x) => x.id === this.selection.changeId) : undefined;
    if (!c) { announce('No change selected'); return; }
    if (c.verdict !== null) { announce(c.verdict === 'accepted' ? 'Already accepted' : 'Already rejected'); return; }
    this.decide(c.id, verdict);
  }

  private decideAll(verdict: Verdict): void {
    const n = this.store.decideAll(verdict);
    if (!n) return;
    this.reviewing();
    const text = `${verdict === 'accepted' ? 'Accepted' : 'Rejected'} ${plural(n, 'change')}`;
    this.undoToast(text, 'decide');
    this.current = null;
  }

  /** A toast whose Undo undoes the action it names: only while that action is still the latest (R3). */
  private undoToast(text: string, key: string): void {
    const label = this.store.state.undoLabel;
    if (!label) { this.toasts.show(text, undefined, { key }); return; }
    const valid = () => this.store.state.undoLabel === label && !this.recorder.busy;
    this.toasts.show(text, { label: 'Undo', run: () => { if (valid()) this.undo(); } }, { key, valid });
  }

  // ⌘Z while a note records would take the note away mid-take: undo waits until the recording ends.
  private undo(): void { if (this.recorder.busy) return; if (this.store.undo()) announce('Undone'); }
  private redo(): void { if (this.recorder.busy) return; if (this.store.redo()) announce('Redone'); }

  // ---------------------------------------------------------------- notes

  private async place(at: { page: number; anchor: Point | Box } | { page: null }): Promise<void> {
    if (sheetOpen() || this.store.state.readOnly) return;
    if (this.recorder.busy) await this.stopRecording();
    if (this.host.caps.record) {
      // The browser app's hello() says firstRun only to its first page, the start screen, where nobody records; there
      // the remembered pref alone decides (SPEC-2 §4.10: the first click on the page shows the primer).
      if ((this.hello.firstRun || this.browser) && !prefs.get('primerShown')) {
        prefs.set('primerShown', true);
        // the pin is saved before the primer; recording starts after it
        const r = this.store.addNote(at, { record: true });
        this.afterAdd(r.id);
        const ok = await ask({ title: 'Heresay uses the microphone', text: this.browser ? BROWSER.primer : COPY.primer, icon: 'mic', buttons: [{ label: COPY.continue, value: 'go', primary: true }] });
        if (ok !== 'go' || !r.audioId) { this.store.recordingCancelled(r.audioId ?? ''); this.sidebar.focusText(r.id); return; }
        await this.record({ kind: 'new', noteId: r.id, number: r.number, audioId: r.audioId });
        return;
      }
      const r = this.store.addNote(at, { record: true });
      this.afterAdd(r.id);
      if (r.audioId) await this.record({ kind: 'new', noteId: r.id, number: r.number, audioId: r.audioId });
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
      this.undoToast(noteRemoved(a.number), 'removed');
    }
  }

  private async cancelRecording(): Promise<void> {
    const a = await this.recorder.cancel();
    if (!a) return;
    if (a.kind === 'new') {
      this.store.deleteNote(a.noteId);
      this.undoToast(noteRemoved(a.number), 'removed');
    } else announce(a.kind === 'retake' ? 'Kept the earlier recording' : 'Reply cancelled');
  }

  private resumeRecording(r: { audioId: string; elapsedMs: number }): void {
    const s = this.store.state;
    let v: NoteView | undefined;
    let kind: 'new' | 'retake' | 'reply' = 'new';
    if (r.audioId.startsWith('u-')) { v = s.notes.find((n) => n.note.replies.some((x) => x.id === r.audioId)); kind = 'reply'; }
    else { v = s.byId.get(r.audioId.replace(/-\d+$/, '')); kind = v?.note.audio && v.note.audio.id !== r.audioId ? 'retake' : 'new'; }
    if (!v) return;
    this.recorder.resume({ kind, noteId: v.id, number: v.number, audioId: r.audioId, startedAt: Date.now() - r.elapsedMs });
    this.selection = { noteId: v.id, changeId: null };
  }

  private async reRecord(id: string): Promise<void> {
    const v = this.store.state.byId.get(id);
    if (!v || !this.host.caps.record || this.micUnavailable) return;
    if (this.recorder.busy) await this.stopRecording();
    const audioId = this.store.beginRetake(id);
    this.selection = { noteId: id, changeId: this.selection.noteId === id ? this.selection.changeId : null };
    await this.record({ kind: 'retake', noteId: id, number: v.number, audioId });
  }

  /** Starts a take; once the microphone works, Re-record and reply by voice come back. */
  private async record(a: Parameters<Recorder['start']>[0]): Promise<void> {
    if (await this.recorder.start(a)) {
      if (this.micUnavailable) { this.micUnavailable = false; this.transient.delete('mic'); }
      this.queueRender();
    }
  }

  private async replyVoice(id: string): Promise<void> {
    const v = this.store.state.byId.get(id);
    if (!v || !this.host.caps.record || this.micUnavailable) return;
    if (this.recorder.busy) await this.stopRecording();
    const { audioId } = this.store.addReply(id, { record: true });
    if (audioId) await this.record({ kind: 'reply', noteId: id, number: v.number, audioId });
  }

  private recordError(e: RecordError): void {
    if (e === 'denied' || e === 'no-mic') {
      this.micUnavailable = true;
      const blocked = e === 'denied';
      this.transient.set('mic', { key: 'mic', tone: 'warn', icon: 'mic', dismissible: true,
        text: blocked ? (this.browser ? BROWSER.micBlocked : COPY.micBlocked) : COPY.noMic,
        // a page can't open the browser's settings, so the browser's notice has no button (SPEC-2 §5.10)
        actions: blocked && !this.browser ? [{ label: COPY.openSystemSettings, run: () => void this.host.openSettings('microphone') }] : [] });
      if (blocked && this.browser) announce(BROWSER.micBlockedSaid, true);
    } else {
      this.toasts.show('Heresay couldn’t start recording. You can type this note instead.');
    }
    if (this.selection.noteId) this.sidebar.focusText(this.selection.noteId);
    this.queueRender();
  }

  /** The recording pill: in the grey gutter level with the note when there is room; else over the bottom of the
   *  sidebar, just above its buttons; at the bottom of the canvas only when the sidebar is hidden. Never over the page. */
  private positionPill(): void {
    const a = this.recorder.active;
    if (!a) return;
    const v = this.store.state.byId.get(a.noteId);
    const geom = a.kind !== 'reply' && v?.note.page != null && v.note.anchor ? this.canvas.spotRect(v.note.page, v.note.anchor) : null;
    const sidebar = this.sidebarShown && this.sidebar.el.offsetWidth > 0 ? this.sidebar : null;
    this.recorder.position(geom, sidebar ? { el: this.sidebar.el, bottom: this.sidebar.footHeight() } : null, this.canvas.overlayEl);
  }

  /** The user changed a note's words and left the field (↩ or blur). */
  private commitText(id: string, text: string): void {
    const v = this.store.state.byId.get(id);
    if (!v) return;
    if (!text && this.pendingTyped.has(id)) { this.removeEmptyTyped(id); return; }
    if (text) this.pendingTyped.delete(id);
    if (text !== v.note.transcript.text.trim()) { this.store.setText(id, text); announce(`Note ${v.number} saved`); }
  }

  /** The field was left empty without a change: only a note just placed for typing goes away (R1: never erase words
   *  that arrived while the field had focus). */
  private leftEmpty(id: string): void {
    const v = this.store.state.byId.get(id);
    if (v && this.pendingTyped.has(id) && !v.note.transcript.text.trim()) this.removeEmptyTyped(id);
  }

  private removeEmptyTyped(id: string): void {
    const v = this.store.state.byId.get(id);
    this.pendingTyped.delete(id);
    if (!v) return;
    this.store.deleteNote(id);
    this.undoToast(noteRemoved(v.number), 'removed');
  }

  private deleteNote(id: string): void {
    const v = this.store.state.byId.get(id);
    if (!v) return;
    if (this.recorder.active?.noteId === id) void this.recorder.cancel();
    this.pendingTyped.delete(id);
    this.store.deleteNote(id);
    if (this.selection.noteId === id) this.selection = { noteId: null, changeId: null };
    this.undoToast(noteDeleted(v.number), 'deleted');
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
      if (this.host.audioSrc) { void this.playFromHost(id, aid); this.queueRender(); return; }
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

  /** The browser app: a blob: URL from the host, revoked when playback ends or is replaced. */
  private async playFromHost(id: string, aid: string): Promise<void> {
    let audio: HTMLAudioElement | null = null;
    let stopped = false;
    const release = () => { if (this.audioUrl) { URL.revokeObjectURL(this.audioUrl); this.audioUrl = null; } };
    const me = { noteId: id, stop: () => { stopped = true; audio?.pause(); release(); } };
    this.playing = me;
    let url: string | null = null;
    try { url = await this.host.audioSrc!(aid); } catch { url = null; }
    if (stopped || this.playing !== me) { if (url) URL.revokeObjectURL(url); return; }
    if (!url) {
      this.playing = null;
      this.queueRender();
      this.toasts.show('Heresay couldn’t find this recording.', undefined, { key: 'play' });
      return;
    }
    this.audioUrl = url;
    audio = new Audio(url);
    const done = () => { if (this.playing === me) { this.playing = null; release(); this.queueRender(); } };
    audio.addEventListener('ended', done);
    audio.addEventListener('error', done);
    void audio.play().catch(done);
  }

  // ---------------------------------------------------------------- hand-offs

  private agentKnown(): boolean {
    return !!this.store.state.agent.name || this.agentChoice !== null || !this.host.caps.connect;
  }

  private async connect(): Promise<boolean> {
    if (!this.host.caps.connect) return false;
    const r = await openConnect(this.host, { claudeDesktopInstalled: this.hello.claudeDesktopInstalled, initial: this.agentChoice,
      moveToApps: () => void this.host.moveToApplications(), browser: this.browser });
    if (r.done) { this.agentChoice = r.tab; prefs.set('agentChoice', r.tab); this.queueRender(); }
    return r.done;
  }

  /** A hand-off failed: say why in words that fit. */
  private handOffFailed(e: unknown): void {
    const code = String(e instanceof Error ? e.message : e).split(':')[0];
    if (code === 'E_NOTHING') return;
    this.toasts.show(this.store.state.save.state === 'failed'
      ? 'Heresay couldn’t save your notes, so nothing was sent. Try again.'
      : 'Heresay couldn’t copy the message. Try again.');
  }

  private async send(): Promise<void> {
    if (sheetOpen() || this.store.state.readOnly) return;
    // ⌘↩ or the menu while a note is being edited: send the words in the field, not the ones before it.
    this.commitEditing();
    await Promise.resolve();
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
    catch (e) { this.handOffFailed(e); return; }
    this.waitingSince = Date.now();
    this.lastSentNotes = handoff.notes + handoff.replies;
    this.sentSomething = true;
    this.queueRender();
    if (this.host.kind === 'demo') { announce('Sent to the demo agent'); return; }
    this.copiedSheet('answer', handoff.copied);
  }

  private async makeVersion(): Promise<void> {
    if (sheetOpen() || this.store.state.readOnly) return;
    this.commitEditing();
    await Promise.resolve();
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
    let handoff;
    try { handoff = await this.store.makeNextVersion(); }
    catch (e) { this.handOffFailed(e); return; }
    this.waitingSince = Date.now();
    this.sentSomething = true;
    this.queueRender();
    if (this.host.kind === 'demo') { announce(waitingForVersion(next)); return; }
    this.copiedSheet('apply', handoff.copied);
  }

  private copiedSheet(kind: 'answer' | 'apply', copied = true): void {
    if (this.browser) { this.copiedSheetBrowser(kind, copied); return; }
    if (prefs.get('copiedSheetHidden')) { this.toasts.show(COPY.messageCopied, { label: COPY.copyAgain, run: () => void this.copyAgain(kind) }); return; }
    // Heresay's own instruction names the agent the user chose, never a name the agent wrote in its file.
    const agent = this.chosenAgent();
    openSheet({
      label: COPY.messageCopied, narrow: true, initialFocus: '.btn.primary',
      build: (sheet, close) => {
        const hide = h('input', { type: 'checkbox', id: 'hide-copied' }) as HTMLInputElement;
        hide.addEventListener('change', () => prefs.set('copiedSheetHidden', hide.checked));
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

  /** "Message copied" in the browser app (SPEC-2 §5.12); when the browser refused the clipboard, the message itself,
   *  selected for Ctrl+C (ARCH-2 §4). */
  private copiedSheetBrowser(kind: 'answer' | 'apply', copied: boolean): void {
    if (!copied) { this.copyYourself(kind); return; }
    if (prefs.get('copiedSheetHidden')) { this.toasts.show(COPY.messageCopied, { label: COPY.copyAgain, run: () => void this.copyAgain(kind) }); return; }
    openSheet({
      label: COPY.messageCopied, narrow: true, initialFocus: '.btn.primary',
      build: (sheet, close) => {
        sheet.append(
          h('div.sheet-h', null, h('div.big-icon', null, icon('copy')), h('h2', null, COPY.messageCopied)),
          h('div.sheet-b', null,
            h('p.sheet-lead', { 'data-testid': 'paste-instruction' }, kind === 'apply'
              ? BROWSER.pasteItVersion(keys.paste, keys.enter, this.nextVersion(this.store.state)) : BROWSER.pasteIt(keys.paste, keys.enter)),
            h('p.sheet-tip', { 'data-testid': 'where-tip' }, icon('info'), h('span', null, keys.mac ? BROWSER.whereTipMac : BROWSER.whereTip))),
          h('div.sheet-f', null, h('span.grow'),
            h('button.btn', { type: 'button', onclick: () => { prefs.set('copiedSheetHidden', true); close(); } }, BROWSER.dontShowAgain),
            h('button.btn.primary', { type: 'button', onclick: close }, BROWSER.ok)));
      },
    });
  }

  private copyYourself(kind: 'answer' | 'apply'): void {
    const text = this.store.message(kind);
    openSheet({
      label: BROWSER.copyYourself, narrow: true, initialFocus: 'textarea',
      build: (sheet, close) => {
        const field = h('textarea.copy-field', { readonly: true, rows: '6', 'aria-label': 'Message for your agent', 'data-testid': 'copy-field' });
        field.value = text;
        field.addEventListener('focus', () => field.select());
        requestAnimationFrame(() => field.select());
        sheet.append(
          h('div.sheet-h', null, h('div.big-icon', null, icon('copy')), h('h2', null, BROWSER.copyYourself),
            h('p', null, BROWSER.copyYourselfText(keys.mac ? '⌘C' : 'Ctrl+C'))),
          h('div.sheet-b', null, field),
          h('div.sheet-f', null, h('span.grow'), h('button.btn.primary', { type: 'button', onclick: close }, COPY.done)));
      },
    });
  }

  // ---------------------------------------------------------------- the browser app's own commands

  private wireBrowser(): void {
    // A PDF dropped on the review opens it in this window, as on the start screen (SPEC-2 §4.4).
    const files = this.host.browser;
    const isFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
    const onOver = (e: DragEvent) => { if (isFiles(e)) { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; } };
    const onDrop = (e: DragEvent) => {
      if (!isFiles(e)) return;
      e.preventDefault();
      if (!files || !this.opts.openOther || sheetOpen() || !e.dataTransfer) return;
      const got = files.dropped(e.dataTransfer.items);
      void got.then((o) => { if (o) this.opts.openOther?.(o); }, () => {});
    };
    document.addEventListener('dragover', onOver);
    document.addEventListener('drop', onDrop);
    this.offs.push(() => { document.removeEventListener('dragover', onOver); document.removeEventListener('drop', onDrop); });
  }

  /** A new version of Heresay is waiting: offered while no recording runs (SPEC-2 §4.20). */
  showUpdate(): void {
    this.updateWaiting = true;
    this.queueRender();
  }

  private async applyUpdate(): Promise<void> {
    if (this.recorder.busy) return;
    await this.flush().catch(() => {});
    this.host.browser?.applyUpdate();
  }

  /** The review as the browser host knows it, for [Allow] after access was lost. */
  private opening(): Opening | null {
    const key = new URLSearchParams(location.search).get('r');
    if (!key) return null;
    return { key, pdfName: this.session.pdfName, where: this.session.pdfPath.split('/').slice(0, -1) };
  }

  private async reallow(): Promise<void> {
    const o = this.opening();
    const files = this.host.browser;
    if (!o || !files) return;
    const r = await files.allow(o).catch(() => 'denied' as const);
    if (r !== 'open') return;
    announce(BROWSER.folderAllowed);
    await this.store.retrySave().catch(() => {});
  }

  private async closeReview(): Promise<void> {
    if (this.recorder.busy) await this.stopRecording();
    await this.flush().catch(() => {});
    this.host.browser?.close();
  }

  private moreMenu(): (MenuItem | 'sep')[] {
    const s = this.store.state;
    return [
      { label: BROWSER.menuWhole, key: keys.whole, run: () => void this.place({ page: null }), disabled: s.readOnly },
      { label: COPY.copyChangeList, run: () => void this.copyChangeList(), disabled: s.accepted === 0 },
      'sep',
      { label: BROWSER.menuConnect, run: () => void this.connect() },
      { label: BROWSER.menuWhere, run: () => whereSheet(this.session.folderPath, (t) => this.copy(t, BROWSER.pathCopied)) },
      'sep',
      { label: BROWSER.menuOpenAnother, run: () => this.host.browser?.newWindow() },
      { label: BROWSER.menuClose, run: () => void this.closeReview() },
      'sep',
      { label: BROWSER.menuKeys, run: () => shortcutsSheet() },
      { label: BROWSER.menuAbout, run: () => aboutSheet(this.hello.version) },
    ];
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
    if (this.host.caps.connect) items.push('sep', { label: this.browser ? BROWSER.menuConnect : 'Connect an agent…', run: () => void this.connect() });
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
    prefs.set('sidebarHidden', !this.sidebarShown);
    this.render();
    this.positionPill();
  }

  // ---------------------------------------------------------------- rounds

  private async startRound(): Promise<void> {
    if (this.startingRound) return;
    if (this.recorder.busy) await this.stopRecording();
    this.commitEditing();
    const waiting = this.store.transcribing();
    if (waiting.notes + waiting.replies > 0) {
      this.toasts.show(stillTranscribingBeforeVersion(waiting.notes, waiting.replies), undefined, { key: 'transcribing' });
      return;
    }
    this.startingRound = true;
    this.render();
    let incoming: PdfDoc | null = null;
    try {
      incoming = await loadPdf(await pdfSource(this.host, 'incoming'));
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
      announce(`Reviewing version ${session.round}`);
    } catch (e) {
      if (incoming && incoming !== this.doc) void incoming.destroy();
      const code = String(e instanceof Error ? e.message : e).split(':')[0];
      const w = this.store.transcribing();
      this.toasts.show(code === 'E_PDF_CHANGED' ? 'The PDF changed again while opening it. Try again in a moment.'
        : code === 'E_TRANSCRIBING' ? stillTranscribingBeforeVersion(w.notes, w.replies)
        : 'Heresay couldn’t open the new version. Your notes are safe.');
    } finally {
      this.startingRound = false;
      this.render();
    }
  }

  destroy(): void {
    this.host.setFlush?.(null);
    this.host.setDirty?.(null);
    for (const t of this.timers) clearInterval(t);
    for (const off of [...this.offs, ...this.viewOffs]) off();
    this.offs = [];
    this.viewOffs = [];
    this.playing?.stop();
    this.recorder.destroy();
    this.toasts.clear();
    this.canvas.detach();
    this.view.destroy();
    this.store.destroy();
    void this.doc.destroy();
  }
}

// The sidebar (SPEC §4.4): header with counts and Accept all / Reject all, "+ Note on the whole document", the notes
// grouped under sticky page headers, the selected row opened in place (text, ▶, thread, changes, reply field), the
// round-2 Check list, and the footer with the two hand-off buttons and the save line.
import type { ByEyeItem, ChangeView, NoteView, StoreState, ThreadItem } from '../core/store.ts';
import type { CheckItem, Verdict } from '../protocol/types.ts';
import { formatDuration, h, untrusted, plural } from './dom.ts';
import { icon, pauseIcon, playIcon } from './icons.ts';
import { BROWSER, checkSummary, COPY, makeVersionLabel, makeVersionSecond, pageHeader, reviewCounts, sendLabel, waitingForVersionButton } from './copy.ts';
import { changeLabel, diffPieces, hasReplies, noteLabel, pinBadge, pinLook, reviewPosition, statusWord, type ReviewItem } from './model.ts';
import type { Active } from './recorder.ts';
import { openMenu, type MenuItem } from './overlay.ts';
import { keys as keyLabels } from './keys.ts';

export interface SidebarCtx {
  selection: { noteId: string | null; changeId: string | null };
  current: ReviewItem | null;
  recording: Active | null;
  playing: string | null;
  canRecord: boolean;
  demo: boolean;
  /** The browser app: its own words for a recording that gave no text (SPEC-2 §5.9). */
  browser: boolean;
  /** The browser's speech pack is still to download ('download') or downloading: a take that got no words is waiting
   *  for it, not failed. While it downloads the note says "Transcribing…" (SPEC-2 §4.10.4); before that, that its words
   *  come after the download, or to type them. null: nothing to wait for (and always on the Mac and in the demo). */
  speechWait: 'download' | 'downloading' | null;
  canPlay: (v: NoteView) => boolean;
  agentName: string | null;
  waiting: { text: string; nudge: boolean; kind: 'answer' | 'apply' } | null;
  saveLine: string[];
  nextVersion: number;
  /** The agent has rebuilt the PDF and the next version is waiting to be opened, so Make version is no longer the next step. */
  versionReady: boolean;
}

export interface SidebarActions {
  select(noteId: string | null): void;
  selectChange(changeId: string, noteId: string): void;
  /** The user changed a note's words and left the field. */
  commitText(noteId: string, text: string): void;
  /** The field was left (↩, esc or blur) empty and unchanged: a note just placed for typing goes away. */
  leftEmpty(noteId: string): void;
  decide(changeId: string, verdict: Verdict | null): void;
  decideAll(verdict: Verdict): void;
  step(dir: 1 | -1): void;
  wholeNote(): void;
  send(): void;
  makeVersion(): void;
  copyAgain(kind: 'answer' | 'apply'): void;
  play(noteId: string, audioId?: string): void;
  reRecord(noteId: string): void;
  deleteNote(noteId: string): void;
  reply(noteId: string, text: string): void;
  replyVoice(noteId: string): void;
  removeReply(noteId: string, replyId: string): void;
  typeInstead(noteId: string): void;
  addCheckNote(changeId: string): void;
  headerMenu(): (MenuItem | 'sep')[];
}

export class Sidebar {
  readonly el: HTMLElement;
  private head: HTMLElement;
  private list: HTMLElement;
  private foot: HTMLElement;
  private act: SidebarActions;
  private rows = new Map<string, Row>();
  private groupHeads = new Map<string, HTMLElement>();
  private wholeBtn: HTMLElement;
  private checkEl: HTMLElement | null = null;
  private checkOpen = false;
  private emptyEl: HTMLElement | null = null;
  private headKey = '';
  private footKey = '';
  private lastState: StoreState | null = null;
  /** Half-typed replies by note, kept while a row is closed or the note is gone for a moment (R4). */
  private drafts = new Map<string, string>();

  constructor(act: SidebarActions) {
    this.act = act;
    this.head = h('div.sb-head');
    this.list = h('div.sb-list', { role: 'list', 'aria-label': 'Notes', 'data-testid': 'notes-list' });
    this.foot = h('div.sb-foot');
    // Outside the scrolling list, so it is always there (D17).
    this.wholeBtn = h('button.whole-btn', { type: 'button', onclick: () => act.wholeNote(), title: keyLabels.whole }, COPY.wholeDocNote);
    this.el = h('aside.sidebar', { 'aria-label': 'Notes' }, this.head, h('div.sb-whole', null, this.wholeBtn), this.list, this.foot);
  }

  /** The footer's height, for docking the recording pill just above its buttons. */
  footHeight(): number { return this.foot.offsetHeight; }

  render(state: StoreState, ctx: SidebarCtx): void {
    this.lastState = state;
    this.renderHead(state, ctx);
    this.renderList(state, ctx);
    this.renderFoot(state, ctx);
  }

  /** Puts the caret in a note's text (↩ on a selected note, a new typed note, "Type instead"). */
  focusText(noteId: string): void {
    const row = this.rows.get(noteId);
    row?.focusText();
  }

  focusReply(noteId: string): boolean {
    return this.rows.get(noteId)?.focusReply() ?? false;
  }

  /** Words typed but not in the store yet (a note field being changed, a half-typed reply): closing would lose them. */
  editing(): boolean {
    if ([...this.drafts.values()].some((d) => d.trim())) return true;
    for (const r of this.rows.values()) if (r.editing()) return true;
    return false;
  }

  scrollToNote(noteId: string): void {
    const row = this.rows.get(noteId);
    if (!row) return;
    const r = row.el.getBoundingClientRect();
    const l = this.list.getBoundingClientRect();
    if (r.top < l.top + 36 || r.bottom > l.bottom) row.el.scrollIntoView({ block: r.height > l.height - 40 ? 'start' : 'nearest' });
  }

  rowEl(noteId: string): HTMLElement | null { return this.rows.get(noteId)?.el ?? null; }

  // ---------------------------------------------------------------- header

  private renderHead(state: StoreState, ctx: SidebarCtx): void {
    const replies = hasReplies(state);
    const pos = reviewPosition(state, ctx.current?.noteId ?? ctx.selection.noteId);
    const key = JSON.stringify([replies, state.counts.total, state.counts.needsYou, state.counts.done, pos, state.undecided]);
    if (key === this.headKey) return;
    this.headKey = key;
    // The browser app has one ⋯, in the toolbar, holding these items and more (SPEC-2 §4.9).
    const more: HTMLElement[] = [];
    if (!ctx.browser) {
      const btn = h('button.icon-btn', { type: 'button', 'aria-label': 'More', 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, icon('more'));
      btn.addEventListener('click', () => openMenu(btn, this.act.headerMenu(), 'Notes'));
      more.push(btn);
    }
    const title = h('div.sb-title');
    if (!replies) {
      // No chip at 0: the list says "No notes yet" (D11).
      title.append(h('h2', null, 'Notes'));
      if (state.counts.total) title.append(h('span.count', { 'aria-label': plural(state.counts.total, 'note') }, String(state.counts.total)));
      title.append(h('span.grow'), ...more);
      this.head.replaceChildren(title);
      return;
    }
    title.append(h('h2', { 'data-testid': 'review-counts' }, reviewCounts(state.counts.needsYou, state.counts.done)), h('span.grow'), ...more);
    const bar = h('div.review-bar');
    if (pos.total > 0 && pos.index === 0) {
      // Nothing selected yet: one button that does what J does (D7).
      bar.append(h('button.btn.small.start-btn', { type: 'button', 'data-testid': 'review-start', 'aria-keyshortcuts': 'J', title: 'Start (J)', onclick: () => this.act.step(1) },
        'Start', h('kbd', { 'aria-hidden': 'true' }, 'J')));
    } else if (pos.total > 0) {
      bar.append(h('div.nav', { role: 'group', 'aria-label': 'Items that need you' },
        h('button.icon-btn', { type: 'button', 'aria-label': 'Previous (K)', title: 'Previous (K)', onclick: () => this.act.step(-1) }, icon('chevronLeft', 'sm')),
        h('span.pos', { 'aria-live': 'off' }, `${pos.index} of ${pos.total}`),
        h('button.icon-btn', { type: 'button', 'aria-label': 'Next (J)', title: 'Next (J)', onclick: () => this.act.step(1) }, icon('chevronRight', 'sm'))));
    }
    bar.append(h('span.grow'));
    if (state.undecided > 0) {
      bar.append(
        h('button.btn.small', { type: 'button', title: keyLabels.mac ? '⇧A' : 'Shift+A', onclick: () => this.act.decideAll('accepted') }, icon('check', 'sm'), COPY.acceptAll),
        h('button.btn.small', { type: 'button', title: keyLabels.mac ? '⇧R' : 'Shift+R', onclick: () => this.act.decideAll('rejected') }, icon('x', 'sm'), COPY.rejectAll));
    }
    this.head.replaceChildren(title, ...(bar.childElementCount > 1 ? [bar] : []));
  }

  // ---------------------------------------------------------------- list

  private renderList(state: StoreState, ctx: SidebarCtx): void {
    const want: HTMLElement[] = [];
    if (state.check.length || state.checkByEye.length) want.push(this.checkList(state.check, state.checkByEye, state.round));
    if (!state.notes.length) {
      this.emptyEl ??= this.buildEmpty(ctx);
      want.push(this.emptyEl);
    }
    const live = new Set<string>();
    let group: string | null = null;
    const counts = new Map<string, number>();
    for (const v of state.notes) {
      const g = v.note.page === null ? 'whole' : `p${v.note.page}`;
      counts.set(g, (counts.get(g) ?? 0) + 1);
    }
    for (const v of state.notes) {
      const g = v.note.page === null ? 'whole' : `p${v.note.page}`;
      if (g !== group) {
        group = g;
        let gh = this.groupHeads.get(g);
        if (!gh) { gh = h('div.group-head', { role: 'presentation' }); this.groupHeads.set(g, gh); }
        gh.textContent = v.note.page === null ? COPY.wholeDocument : pageHeader(v.note.page, counts.get(g) ?? 0);
        want.push(gh);
      }
      live.add(v.id);
      let row = this.rows.get(v.id);
      if (!row) { row = new Row(v.id, this.act, this.drafts); this.rows.set(v.id, row); }
      row.update(v, state, ctx);
      want.push(row.el);
    }
    for (const [id, row] of this.rows) if (!live.has(id)) { row.el.remove(); this.rows.delete(id); }
    // put children in order without touching ones already in place (keeps focus and caret)
    let at: ChildNode | null = this.list.firstChild;
    for (const el of want) {
      if (at === el) { at = at.nextSibling; continue; }
      this.list.insertBefore(el, at);
    }
    while (at) { const next: ChildNode | null = at.nextSibling; at.remove(); at = next; }
  }

  private buildEmpty(ctx: SidebarCtx): HTMLElement {
    const steps = ctx.canRecord ? COPY.noNotesSteps : COPY.noNotesStepsTyped;
    return h('div.empty', { 'data-testid': 'empty' }, h('h3', null, COPY.noNotes),
      h('ol', null, steps.map((s, i) => h('li', null, h('span.n', { 'aria-hidden': 'true' }, String(i + 1)), h('span', null, s)))));
  }

  private checkList(items: CheckItem[], byEye: ByEyeItem[], round: number): HTMLElement {
    const found = items.filter((c) => c.found).length;
    const missing = items.length - found;
    const head = h('button.check-head', { type: 'button', 'aria-expanded': String(this.checkOpen) },
      missing ? icon('alert') : h('span.ok', null, icon('check')),
      h('span', null, checkSummary(found, missing, byEye.length)), h('span', { style: 'flex:1' }), icon(this.checkOpen ? 'chevronUp' : 'chevronDown', 'sm'));
    head.addEventListener('click', () => { this.checkOpen = !this.checkOpen; if (this.lastState) this.renderListAgain(); });
    const el = h('div.check', { 'data-testid': 'check-list' }, head);
    if (this.checkOpen || missing) {
      const list = h('div.check-items');
      for (const c of [...items].sort((a, b) => Number(a.found) - Number(b.found))) {
        if (!this.checkOpen && c.found) continue;
        const what = h('div.what', null, 'Page ', String(c.page), ': ', h('del', null, untrusted(c.quote)), ' → ', h('ins', null, c.replacement ? untrusted(c.replacement) : '(deleted)'));
        const st = c.found
          ? h('div.state.found', null, icon('check', 'xs'), 'Found')
          : h('div.state.missing', null, icon('alert', 'xs'), COPY.notFoundInVersion(round),
            h('button.btn.small', { type: 'button', onclick: () => this.act.addCheckNote(c.change) }, COPY.addANote));
        list.append(h('div.check-item', null, what, st));
      }
      // Changes with no quote: nothing to search for, so the user looks.
      for (const c of this.checkOpen ? byEye : []) {
        list.append(h('div.check-item', { 'data-testid': 'check-by-eye' },
          h('div.what', null, c.page ? `Page ${c.page}: ` : '', untrusted(c.describe)),
          h('div.state', null, icon('info', 'xs'), COPY.checkByEye)));
      }
      el.append(list);
    }
    this.checkEl?.remove();
    this.checkEl = el;
    return el;
  }

  private renderListAgain(): void {
    if (!this.lastState) return;
    const old = this.checkEl;
    const fresh = this.checkList(this.lastState.check, this.lastState.checkByEye, this.lastState.round);
    if (old?.isConnected) old.replaceWith(fresh); else this.list.prepend(fresh);
    fresh.querySelector<HTMLElement>('.check-head')?.focus();
  }

  // ---------------------------------------------------------------- footer

  private renderFoot(state: StoreState, ctx: SidebarCtx): void {
    const { notes, replies } = state.toSend;
    const canSend = notes + replies > 0 && !state.readOnly;
    const empty = state.counts.total === 0;
    const showMake = state.accepted > 0 && !state.readOnly;
    const makingVersion = ctx.waiting?.kind === 'apply';
    const key = JSON.stringify([notes, replies, canSend, empty, showMake, state.accepted, state.undecided, ctx.waiting, ctx.saveLine, ctx.nextVersion, ctx.demo, ctx.versionReady]);
    if (key === this.footKey) return;
    this.footKey = key;
    // No notes at all: say what Send is for, and what it needs (D11).
    const l1 = canSend ? sendLabel(notes, replies, ctx.demo) : empty ? sendLabel(0, 0, ctx.demo) : COPY.nothingToSend;
    const l2 = canSend ? (ctx.demo ? 'The demo agent is a script, not AI' : COPY.sendSecondLine) : empty ? COPY.addANoteFirst : null;
    const send = h(`button.big-btn.${canSend || !showMake || makingVersion ? 'primary' : 'secondary'}`, { type: 'button', 'data-testid': 'send', disabled: !canSend, onclick: () => this.act.send() },
      h('span.l1', null, l1), l2 ? h('span.l2', null, l2) : null,
      canSend ? h('kbd', { 'aria-hidden': 'true' }, keyLabels.send) : null);
    send.setAttribute('aria-keyshortcuts', keyLabels.sendAria);
    const parts: HTMLElement[] = [send];
    const waitingLine = (): HTMLElement | null => {
      if (!ctx.waiting) return null;
      const w = h(`div.waiting-line${ctx.waiting.nudge ? '.nudge' : ''}`, { role: 'status', 'data-testid': 'waiting' },
        ctx.waiting.nudge ? icon('alert', 'xs') : h('span.spin', { 'aria-hidden': 'true' }), h('span', null, ctx.waiting.text));
      // The demo copies nothing, so it offers no Copy again (D6).
      if (!ctx.demo && (ctx.waiting.nudge || ctx.waiting.kind === 'apply')) {
        const kind = ctx.waiting.kind;
        w.append(h('button.link-btn', { type: 'button', onclick: () => this.act.copyAgain(kind) }, COPY.copyAgain));
      }
      return w;
    };
    if (makingVersion && showMake) {
      // While the agent makes it, the big button says so and can't be pressed again (D6).
      parts.push(h('button.big-btn.secondary', { type: 'button', 'data-testid': 'make-version', disabled: true },
        h('span.l1', null, waitingForVersionButton(ctx.nextVersion)),
        h('span.l2', null, makeVersionSecond(state.accepted, true))));
      const w = waitingLine();
      if (w) parts.push(w);
    } else {
      const w = waitingLine();
      if (w) parts.push(w);
      if (showMake) {
        const make = h(`button.big-btn.${canSend || ctx.versionReady ? 'secondary' : 'primary'}`, { type: 'button', 'data-testid': 'make-version', onclick: () => this.act.makeVersion() },
          h('span.l1', null, makeVersionLabel(ctx.nextVersion)),
          h('span.l2', null, makeVersionSecond(state.accepted, ctx.demo)),
          h('kbd', { 'aria-hidden': 'true' }, keyLabels.make));
        make.setAttribute('aria-keyshortcuts', keyLabels.makeAria);
        parts.push(make);
      }
    }
    parts.push(h('div.save-line', { 'data-testid': 'save-line' }, ctx.saveLine.map((l, i) => h('div', null, i === 0 ? h('b', null, l) : l))));
    this.foot.replaceChildren(...parts);
  }
}

// ---------------------------------------------------------------- one row

class Row {
  readonly el: HTMLElement;
  private id: string;
  private act: SidebarActions;
  private main: HTMLButtonElement;
  private num: HTMLElement;
  private text: HTMLElement;
  private meta: HTMLElement;
  private body: HTMLElement | null = null;
  private textarea: HTMLTextAreaElement | null = null;
  private tools: HTMLElement | null = null;
  private moreBtn: HTMLElement | null = null;
  private warns: HTMLElement | null = null;
  private thread: HTMLElement | null = null;
  private composer: HTMLElement | null = null;
  private replyBox: HTMLTextAreaElement | null = null;
  private keys = { tools: '', warns: '', thread: '' };
  /** The words the field last showed from the store: anything else in the field is the user's edit. */
  private committedText = '';
  private drafts: Map<string, string>;

  constructor(id: string, act: SidebarActions, drafts: Map<string, string>) {
    this.id = id;
    this.act = act;
    this.drafts = drafts;
    this.num = h('span.num', { 'aria-hidden': 'true' });
    this.text = h('span.row-text');
    this.meta = h('span.row-meta');
    this.main = h('button.row-main', { type: 'button', 'aria-expanded': 'false', 'data-testid': 'row-main' }, this.num, h('span', { style: 'min-width:0' }, this.text, this.meta));
    this.main.addEventListener('click', () => {
      const open = this.main.getAttribute('aria-expanded') === 'true';
      act.select(open ? null : id);
    });
    this.el = h('div.row', { role: 'listitem', 'data-note': id });
  }

  update(v: NoteView, state: StoreState, ctx: SidebarCtx): void {
    const open = ctx.selection.noteId === v.id;
    const isRec = ctx.recording?.noteId === v.id;
    if (!this.el.contains(this.main)) this.el.prepend(this.main);
    this.el.className = `row${open ? ' open' : ''}${ctx.current?.noteId === v.id && !open ? ' current' : ''}`;
    this.el.dataset.status = v.status;
    this.main.setAttribute('aria-expanded', String(open));
    this.main.setAttribute('aria-label', noteLabel(v));
    // number badge, like the pin
    const look = pinLook(v);
    const shape = v.note.page === null ? ' whole' : v.note.anchor && 'w' in v.note.anchor ? ' box' : '';
    this.num.className = `num look-${look}${shape}${v.number >= 100 ? ' wide' : ''}`;
    this.num.textContent = String(v.number);
    const badge = pinBadge(v);
    if (badge) this.num.append(h(`span.badge.${badge.tone}`, null, badge.text));
    // two lines of text
    const t = v.note.transcript.text.trim();
    // Placed for recording, but the recorder hasn't started (the microphone primer is up): nothing is recording yet.
    const unstarted = notStarted(v, ctx);
    const coming = unstarted ? null : wordsComing(v, ctx);
    this.text.className = `row-text${t ? '' : ' placeholder'}`;
    this.text.textContent = t || (isRec ? COPY.recording : coming ?? (!unstarted && v.note.audio?.silent ? COPY.didntHear : COPY.notePlaceholder));
    // status word and ▶ length. In the browser app the words line says what the words are doing, so the status doesn't
    // say it again: the note is just "Not sent".
    const word = isRec && ctx.recording!.startedAt === null ? { text: COPY.waitingForMic, tone: 'grey' as const }
      : unstarted || (ctx.browser && coming && !t && v.status === 'draft' && !v.recording) ? { text: COPY.status.draft, tone: 'blue' as const }
      : statusWord(v, Date.now(), isRec ? ctx.recording!.startedAt : null);
    const metaParts: (HTMLElement | string)[] = [h(`span.st.${word.tone}`, { 'data-testid': 'status' }, h('i'), word.text)];
    if (v.note.anchorStale) metaParts.push(h('span.st.amber', null, COPY.checkPosition));
    metaParts.push(h('span.grow'));
    if (v.note.audio && !isRec && !unstarted) metaParts.push(h('span.dur', null, playIcon(), formatDuration(v.note.audio.durationMs)));
    this.meta.replaceChildren(...metaParts);
    if (open) this.renderBody(v, state, ctx); else this.closeBody();
  }

  private closeBody(): void {
    if (!this.body) return;
    if (this.textarea && document.activeElement === this.textarea) this.commit();
    if (this.replyBox) this.keepDraft();
    this.body.remove();
    this.body = this.textarea = this.tools = this.moreBtn = this.warns = this.thread = this.composer = this.replyBox = null;
    this.keys = { tools: '', warns: '', thread: '' };
  }

  private renderBody(v: NoteView, state: StoreState, ctx: SidebarCtx): void {
    if (!this.body) {
      this.textarea = h('textarea.note-text', { rows: '1', 'aria-label': `Note ${v.number} text`, placeholder: COPY.notePlaceholder, 'data-testid': 'note-text' });
      this.textarea.addEventListener('input', () => autosize(this.textarea!));
      this.textarea.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.isComposing) { e.preventDefault(); this.commit(); this.textarea!.blur(); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.textarea!.value = this.committedText; this.textarea!.blur(); }
      });
      this.textarea.addEventListener('blur', () => this.commit());
      this.tools = h('div.note-tools');
      this.warns = h('div', { style: 'display:grid;gap:6px' });
      this.thread = h('div.thread', { 'aria-label': 'Thread' });
      this.body = h('div.row-body', null, this.textarea, this.tools, this.warns, this.thread);
      this.el.append(this.body);
    }
    const text = v.note.transcript.text;
    const focused = document.activeElement === this.textarea;
    // Words that arrive while the field has focus but hasn't been changed go in too (R1); a field the user is
    // changing keeps their words.
    if (!focused || this.textarea!.value === this.committedText) {
      if (this.textarea!.value !== text) {
        const atEnd = focused && this.textarea!.selectionStart === this.textarea!.value.length;
        this.textarea!.value = text;
        if (atEnd) this.textarea!.setSelectionRange(text.length, text.length);
      }
      this.committedText = text;
    }
    this.textarea!.setAttribute('aria-label', `Note ${v.number} text`);
    const recNow = ctx.recording?.noteId === v.id;
    this.textarea!.placeholder = recNow ? 'Words appear when you stop.' : notStarted(v, ctx) ? COPY.notePlaceholder
      : wordsComing(v, ctx) ?? COPY.notePlaceholder;
    requestAnimationFrame(() => { if (this.textarea) autosize(this.textarea); });

    const isRec = ctx.recording?.noteId === v.id;
    const unstarted = notStarted(v, ctx);
    const toolsKey = JSON.stringify([v.note.audio?.id, v.note.audio?.durationMs, ctx.playing === v.id, isRec, unstarted, ctx.canRecord, ctx.canPlay(v), v.note.transcript.text.length > 0]);
    if (toolsKey !== this.keys.tools) {
      this.keys.tools = toolsKey;
      const parts: HTMLElement[] = [];
      if (ctx.canPlay(v) && !isRec && !unstarted) {
        const playing = ctx.playing === v.id;
        parts.push(h(`button.chip-btn${playing ? '.playing' : ''}`, { type: 'button', 'aria-label': playing ? 'Stop' : `${COPY.play} (P)`, title: 'P', onclick: () => this.act.play(v.id) },
          playing ? pauseIcon() : playIcon(), v.note.audio ? formatDuration(v.note.audio.durationMs) : COPY.play));
      }
      if (ctx.canRecord && !isRec && !unstarted) parts.push(h('button.chip-btn', { type: 'button', title: 'V', onclick: () => this.act.reRecord(v.id) }, icon('mic', 'sm'), COPY.reRecord));
      const more = h('button.icon-btn.row-more', { type: 'button', 'aria-label': `More for note ${v.number}`, 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, icon('more'));
      more.addEventListener('click', () => {
        const items: MenuItem[] = [];
        if (ctx.canPlay(v)) items.push({ label: COPY.play, key: 'P', run: () => this.act.play(v.id) });
        if (ctx.canRecord) items.push({ label: COPY.reRecord, key: 'V', run: () => this.act.reRecord(v.id) });
        items.push({ label: COPY.delete, key: keyLabels.deleteKey, danger: true, run: () => this.act.deleteNote(v.id) });
        openMenu(more, items, `Note ${v.number}`);
      });
      this.moreBtn?.remove();
      this.moreBtn = more;
      this.body!.prepend(more);
      this.tools!.replaceChildren(...parts);
    }

    const silent = !!v.note.audio?.silent && !v.note.transcript.text.trim();
    // Waiting for the speech pack isn't a failure: the words come when it arrives.
    const failed = v.note.transcript.state === 'failed' && !v.note.transcript.text.trim() && !awaitsWords(v, ctx);
    const warnsKey = JSON.stringify([silent, failed, v.note.anchorStale, isRec, ctx.canRecord, ctx.browser]);
    if (warnsKey !== this.keys.warns) {
      this.keys.warns = warnsKey;
      const w: HTMLElement[] = [];
      if (silent && !isRec) {
        w.push(h('div.warn-line', { role: 'status' }, icon('alert'), h('div', null, h('div', null, COPY.didntHear),
          h('div.acts', null,
            ctx.canRecord ? h('button.btn.small', { type: 'button', onclick: () => this.act.reRecord(v.id) }, COPY.recordAgain) : null,
            h('button.btn.small', { type: 'button', onclick: () => this.act.typeInstead(v.id) }, COPY.typeInstead)))));
      } else if (failed && !isRec && ctx.browser) {
        w.push(h('div.warn-line', { role: 'status', 'data-testid': 'speech-failed' }, icon('type'), h('div', null, h('div', null, BROWSER.speechFailedNote),
          h('div.acts', null,
            v.note.audio ? h('button.btn.small', { type: 'button', onclick: () => this.act.play(v.id) }, COPY.play) : null,
            h('button.btn.small', { type: 'button', onclick: () => this.act.typeInstead(v.id) }, BROWSER.type)))));
      } else if (failed && !isRec) {
        w.push(h('div.info-line', null, icon('type'), h('span', null, 'Words didn’t come through. Type what you said.')));
      }
      if (v.note.anchorStale) w.push(h('div.warn-line', null, icon('alert'), h('span', null, `${COPY.checkPosition}: this text wasn’t found in the new version.`)));
      this.warns!.replaceChildren(...w);
    }

    const tKey = JSON.stringify([v.thread.map(threadKey), v.note.earlier, ctx.selection.changeId, ctx.agentName, v.note.sentRev, state.round, ctx.playing, ctx.speechWait]);
    if (tKey !== this.keys.thread) {
      this.keys.thread = tKey;
      this.thread!.replaceChildren(...this.buildThread(v, state, ctx));
    }
    const wantComposer = v.thread.some((t) => t.from === 'agent') || v.note.earlier.length > 0;
    if (wantComposer && !this.composer) {
      this.replyBox = h('textarea', { rows: '1', placeholder: COPY.replyPlaceholder, 'aria-label': `Reply to note ${v.number}`, 'data-testid': 'reply' });
      const draft = this.drafts.get(this.id) ?? '';
      this.replyBox.value = draft;
      const sendBtn = h('button.send-reply', { type: 'button', 'aria-label': 'Add reply', disabled: !draft.trim() }, icon('send', 'sm'));
      const submit = () => {
        const val = this.replyBox!.value.trim();
        if (!val) return;
        this.act.reply(this.id, val);
        this.replyBox!.value = '';
        this.drafts.delete(this.id);
        sendBtn.disabled = true;
        autosize(this.replyBox!);
      };
      this.replyBox.addEventListener('input', () => { sendBtn.disabled = !this.replyBox!.value.trim(); autosize(this.replyBox!); this.keepDraft(); });
      this.replyBox.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.isComposing) { e.preventDefault(); submit(); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.replyBox!.blur(); }
      });
      sendBtn.addEventListener('click', submit);
      this.composer = h('div.composer', null,
        ctx.canRecord ? h('button.icon-btn.reply-mic', { type: 'button', 'aria-label': `${COPY.replyByVoice} (V)`, title: 'V', onclick: () => this.act.replyVoice(this.id) }, icon('mic')) : null,
        this.replyBox, sendBtn);
      this.body!.append(this.composer);
      if (draft) requestAnimationFrame(() => { if (this.replyBox) autosize(this.replyBox); });
    } else if (!wantComposer && this.composer) { this.keepDraft(); this.composer.remove(); this.composer = this.replyBox = null; }
    // The mic comes and goes with the microphone (D12).
    const mic = this.composer?.querySelector<HTMLElement>('.reply-mic');
    if (mic) mic.hidden = !ctx.canRecord;
  }

  /** The field holds words not in the store yet, or a reply is half typed. */
  editing(): boolean {
    const typing = !!this.textarea && document.activeElement === this.textarea && this.textarea.value !== this.committedText;
    return typing || !!this.replyBox?.value.trim();
  }

  private keepDraft(): void {
    const val = this.replyBox?.value ?? '';
    if (val.trim()) this.drafts.set(this.id, val); else this.drafts.delete(this.id);
  }

  private buildThread(v: NoteView, state: StoreState, ctx: SidebarCtx): HTMLElement[] {
    const out: HTMLElement[] = [];
    const agent = ctx.agentName ?? 'Your agent';
    let lastRound = -1;
    for (const e of v.note.earlier) {
      if (e.round !== lastRound) { out.push(h('div.earlier-head', null, `Version ${e.round}`)); lastRound = e.round; }
      out.push(h('div.msg.earlier', null,
        h('div.who', null, e.from === 'you' ? h('span.av', null, '') : h('span.av.agent', null, ''), h('b', null, e.from === 'you' ? COPY.you : agent),
          e.kind ? h(`span.kind.${e.kind}`, null, kindWord(e.kind)) : null),
        h('div.body', null, untrusted(e.text))));
    }
    if (v.note.earlier.length && v.thread.length) out.push(h('div.earlier-head', null, `Version ${state.round}`));
    for (const t of v.thread) {
      if (t.kind === 'reply') {
        const unsent = t.rev > v.note.sentRev;
        const who = h('div.who', null, h('span.av', null, ''), h('b', null, COPY.you));
        if (t.reply.audio && ctx.canRecord) who.append(h('button.chip-btn', { type: 'button', 'aria-label': 'Play reply', onclick: () => this.act.play(v.id, t.reply.audio!) }, playIcon()));
        if (unsent) {
          who.append(h('span', { style: 'margin-left:auto;color:var(--blue-text);font-weight:500' }, COPY.status.draft));
          who.append(h('button.icon-btn', { type: 'button', 'aria-label': 'Remove reply', style: 'width:22px;height:22px', onclick: () => this.act.removeReply(v.id, t.reply.id) }, icon('x', 'xs')));
        }
        const waits = ctx.speechWait !== null && t.reply.state === 'failed' && !!t.reply.audio;
        const pending = t.reply.state === 'pending' || waits;
        out.push(h('div.msg', { 'data-kind': 'reply' }, who, h('div.body', null, pending && !t.reply.text
          ? (waits && ctx.speechWait === 'download' ? BROWSER.replyAfterDownload : COPY.transcribing) : t.reply.text)));
      } else if (t.kind === 'change') {
        out.push(this.changeEl(t.change, ctx));
      } else {
        out.push(h(`div.msg`, { 'data-kind': t.kind },
          h('div.who', null, h('span.av.agent', { 'aria-hidden': 'true' }, initials(agent)), h('b', null, agent), h(`span.kind.${t.kind}`, null, kindWord(t.kind))),
          h('div.body', null, untrusted(t.message.text))));
      }
    }
    return out;
  }

  private changeEl(c: ChangeView, ctx: SidebarCtx): HTMLElement {
    const cur = ctx.selection.changeId === c.id;
    const el = h(`div.change${cur ? '.current' : ''}${c.verdict ? `.decided-${c.verdict}` : ''}`, { 'data-change': c.id, 'data-testid': 'change', role: 'group', 'aria-label': changeLabel(c) });
    el.addEventListener('click', (e) => { if (!(e.target as HTMLElement).closest('button')) this.act.selectChange(c.id, c.noteId); });
    const diff = h('div.diff');
    if (c.kind === 'quote' && 'quote' in c.change) {
      for (const p of diffPieces(c.change.quote, c.quoteHunks)) {
        diff.append(p.kind === 'same' ? h('span.same', null, untrusted(p.text)) : h(p.kind, null, untrusted(p.text)));
      }
    } else if ('describe' in c.change) {
      diff.append(h('span.describe', null, untrusted(c.change.describe)));
    }
    const acts = h('div.acts');
    if (c.verdict === null) {
      acts.append(
        h('button.mini.ok', { type: 'button', 'aria-label': `${COPY.accept} (A)`, title: `${COPY.accept} (A)`, onclick: () => this.act.decide(c.id, 'accepted') }, icon('check', 'sm')),
        h('button.mini.no', { type: 'button', 'aria-label': `${COPY.reject} (R)`, title: `${COPY.reject} (R)`, onclick: () => this.act.decide(c.id, 'rejected') }, icon('x', 'sm')));
    } else {
      acts.append(h(`span.verdict.${c.verdict}`, null, c.verdict === 'accepted' ? icon('check', 'xs') : null, c.verdict === 'accepted' ? COPY.accepted : COPY.rejectedKept),
        h('button.icon-btn', { type: 'button', 'aria-label': 'Undo decision', title: 'Undo decision', style: 'width:22px;height:22px', onclick: () => this.act.decide(c.id, null) }, icon('undo', 'xs')));
    }
    el.append(h('div.line', null, diff, acts));
    const why = 'why' in c.change ? c.change.why : undefined;
    if (why) el.append(h('div.why', null, untrusted(why)));
    if (c.flag === 'not-found') el.append(h('div.warn-line', null, icon('alert'), h('span', null, COPY.notFound)));
    if (c.flag === 'ambiguous') el.append(h('div.warn-line', null, icon('alert'), h('span', null, COPY.foundTwice)));
    if (c.kind === 'describe' && !c.area) el.append(h('div.info-line', null, icon('info'), h('span', null, 'Not a text change, so it’s shown only here.')));
    return el;
  }

  private commit(): void {
    if (!this.textarea) return;
    const val = this.textarea.value;
    if (val.trim() !== this.committedText.trim()) {
      this.committedText = val;
      this.act.commitText(this.id, val.trim());
    } else if (!val.trim()) this.act.leftEmpty(this.id);
  }

  focusText(): void {
    requestAnimationFrame(() => {
      if (!this.textarea) return;
      this.textarea.focus();
      const n = this.textarea.value.length;
      this.textarea.setSelectionRange(n, n);
    });
  }

  focusReply(): boolean {
    if (!this.replyBox) return false;
    this.replyBox.focus();
    return true;
  }
}

function kindWord(k: string): string {
  return k === 'question' ? 'Question' : k === 'decline' ? 'Declined' : k === 'answer' ? 'Answer' : k === 'change' ? 'Change' : '';
}

function initials(name: string): string {
  const w = name.replace(/\(.*\)/, '').trim().split(/\s+/).filter(Boolean);
  return ((w[0]?.[0] ?? 'A') + (w[1]?.[0] ?? '')).toUpperCase();
}

function threadKey(t: ThreadItem): string {
  if (t.kind === 'reply') return `r:${t.reply.id}:${t.reply.text}:${t.reply.state ?? ''}:${t.rev}`;
  if (t.kind === 'change') return `c:${t.change.id}:${t.change.verdict}:${t.change.flag}`;
  return `m:${t.message.id}`;
}

function autosize(t: HTMLTextAreaElement): void {
  t.style.height = 'auto';
  t.style.height = `${t.scrollHeight}px`;
}

/** A take that got no words because the browser's speech pack hasn't arrived: it gets them when it does. */
function awaitsWords(v: NoteView, ctx: SidebarCtx): boolean {
  return ctx.speechWait !== null && v.note.transcript.state === 'failed' && !v.note.transcript.edited && !v.note.transcript.text.trim()
    && !!v.note.audio && !v.note.audio.silent;
}

/** What the words line says while a take's words are on their way, or null: "Transcribing…", or, before the speech
 *  download has started, that they come after it (the user may never start it, so it also invites typing). */
function wordsComing(v: NoteView, ctx: SidebarCtx): string | null {
  if (!v.note.audio) return null;
  if (awaitsWords(v, ctx)) return ctx.speechWait === 'download' ? BROWSER.wordsAfterDownload : COPY.transcribing;
  return v.note.transcript.state === 'pending' ? COPY.transcribing : null;
}

/** A note placed for recording whose take hasn't started: the microphone primer is still up. */
function notStarted(v: NoteView, ctx: SidebarCtx): boolean {
  return !!v.recording && ctx.recording?.noteId !== v.id;
}

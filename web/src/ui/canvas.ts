// The canvas: the PDF pages (W1's PdfView), with pins, boxes and redlines drawn over each page in page fractions.
// Click to place a pin, drag over 6 px for a box, drag a pin or box to move it, drag a box corner to resize.
//
// A note on a line of text never covers its words: its number sits in the page margin beside the line, and a short
// blue mark under the line shows the exact spot (a notch at the click). A dotted link joins them on hover, when
// selected, and while recording. Where there is no text under the click the note is the classic teardrop pin; where
// the margin is too narrow, a small flag above the line.
import type { ChangeView, NoteView, StoreState } from '../core/store.ts';
import type { PdfView } from '../pdf/viewer.ts';
import type { Box, Point, Verdict } from '../protocol/types.ts';
import { clamp, h } from './dom.ts';
import { icon } from './icons.ts';
import { changeLabel, labelText, noteLabel, pinBadge, pinLook } from './model.ts';
import { COPY } from './copy.ts';
import { HIT, layoutPage, type PinPlan } from './pinlayout.ts';

export interface CanvasEvents {
  place(page: number, anchor: Point | Box): void;
  selectNote(id: string): void;
  selectChange(changeId: string, noteId: string): void;
  move(id: string, anchor: Point | Box): void;
  decide(changeId: string, verdict: Verdict): void;
}

const DRAG_BOX = 6;
const DRAG_MOVE = 4;
const PIN = 18;

interface MarkRecord { key: string; group: HTMLElement; page: number; rects: Box[][] }

/** Where a pin note's parts went, in page fractions at the current zoom (for keeping red labels clear of them). */
interface PinGeo { kind: 'margin' | 'flag' | 'tear'; head: Box; mark: Box | null }

export class Canvas {
  readonly el: HTMLElement;
  readonly scroller: HTMLElement;
  readonly overlayEl: HTMLElement;
  private view: PdfView | null = null;
  private ev: CanvasEvents;
  private pins = new Map<string, HTMLElement>();
  private marks = new Map<string, MarkRecord>();
  private rectCache = new Map<string, Promise<Box[]>>();
  private lineCache = new Map<number, Promise<Box[]>>();
  /** The same lines, once known (placing the red label is synchronous). */
  private pageLinesNow = new Map<number, Box[]>();
  private geo = new Map<string, PinGeo>();
  private layoutQueued = false;
  private label: HTMLElement | null = null;
  private labelRec: { c: ChangeView; m: MarkRecord } | null = null;
  private state: StoreState | null = null;
  private selection: { noteId: string | null; changeId: string | null } = { noteId: null, changeId: null };
  private recordingId: string | null = null;
  private dropId: string | null = null;
  private generation = 0;
  private offs: (() => void)[] = [];
  enabled = true;

  constructor(ev: CanvasEvents) {
    this.ev = ev;
    this.scroller = h('div.canvas-scroll', { 'data-testid': 'scroller' });
    this.overlayEl = h('div.canvas-overlays');
    this.el = h('section.canvas', { 'aria-label': 'Document' }, this.scroller, this.overlayEl);
    this.scroller.addEventListener('pointerdown', (e) => this.onPointerDown(e));
  }

  attach(view: PdfView): void {
    this.detach();
    this.view = view;
    this.generation++;
    this.offs.push(view.on('rendered', ({ page }) => this.onRendered(page)));
    this.offs.push(view.on('zoom', () => this.queueLayout()));
  }

  detach(): void {
    for (const off of this.offs) off();
    this.offs = [];
    for (const el of this.pins.values()) el.remove();
    for (const m of this.marks.values()) m.group.remove();
    this.pins.clear();
    this.marks.clear();
    this.rectCache.clear();
    this.lineCache.clear();
    this.pageLinesNow.clear();
    this.geo.clear();
    this.label?.remove();
    this.label = null;
    this.labelRec = null;
    this.view = null;
  }

  get pdf(): PdfView | null { return this.view; }

  /** Marks the next pin for the drop animation. */
  dropNext(id: string): void { this.dropId = id; }

  render(state: StoreState, selection: { noteId: string | null; changeId: string | null }, recordingId: string | null): void {
    this.state = state;
    this.selection = selection;
    this.recordingId = recordingId;
    if (!this.view) return;
    this.renderPins(state);
    void this.renderMarks(state);
  }

  // ---------------------------------------------------------------- layers

  private layer(page: number, kind: 'notes' | 'marks'): HTMLElement | null {
    if (!this.view) return null;
    let ov: HTMLElement;
    try { ov = this.view.overlay(page); } catch { return null; }
    let l = ov.querySelector<HTMLElement>(`:scope > .layer.${kind}`);
    if (!l) {
      l = h(`div.layer.${kind}`, { 'data-page': page });
      if (kind === 'marks') ov.prepend(l); else ov.append(l);
    }
    return l;
  }

  // ---------------------------------------------------------------- pins and boxes

  private renderPins(state: StoreState): void {
    this.queueLayout();
    const live = new Set<string>();
    const byPage = new Map<number, NoteView[]>();
    for (const v of state.notes) {
      if (v.note.page === null || !v.note.anchor) continue;
      live.add(v.id);
      const list = byPage.get(v.note.page) ?? [];
      list.push(v);
      byPage.set(v.note.page, list);
    }
    for (const [id, el] of this.pins) if (!live.has(id)) { el.remove(); this.pins.delete(id); }
    for (const [page, list] of byPage) {
      const layer = this.layer(page, 'notes');
      if (!layer) continue;
      // reading order: top to bottom, then left to right, so Tab moves through the page in order
      list.sort((a, b) => top(a) - top(b) || left(a) - left(b));
      let prev: HTMLElement | null = null;
      for (const v of list) {
        const el = this.pinEl(v);
        if (el.parentElement !== layer) layer.append(el);
        if (prev && prev.nextElementSibling !== el) prev.after(el);
        else if (!prev && layer.firstElementChild !== el) layer.prepend(el);
        prev = el;
      }
    }
  }

  private pinEl(v: NoteView): HTMLElement {
    const a = v.note.anchor!;
    const isBox = 'w' in a;
    let el = this.pins.get(v.id);
    if (!el || (el.classList.contains('box') !== isBox)) {
      el?.remove();
      el = isBox ? this.buildBox(v.id) : this.buildPin(v.id);
      this.pins.set(v.id, el);
      this.geo.delete(v.id);
    }
    const look = pinLook(v);
    const selected = this.selection.noteId === v.id;
    const recording = v.recording || this.recordingId === v.id;
    const pin = el.querySelector<HTMLElement>('.pin')!;
    if (isBox) {
      el.style.left = pct(a.x); el.style.top = pct(a.y); el.style.width = pct(a.w); el.style.height = pct(a.h);
      el.className = `box look-${look}${selected ? ' selected' : ''}${v.note.anchorStale ? ' stale' : ''}`;
      pin.className = `pin look-${look}${selected ? ' selected' : ''}`;
    } else {
      const kind = el.dataset.kind ?? 'pending';
      const keep = ['dragging', 'placing'].filter((c) => el!.classList.contains(c));
      el.className = [`note-pin is-${kind} look-${look}`, selected ? 'selected' : '', v.note.anchorStale ? 'stale' : '', recording ? 'recording' : '', ...keep].filter(Boolean).join(' ');
      pin.className = `pin look-${look}${selected ? ' selected' : ''}${v.note.anchorStale ? ' stale' : ''}${recording ? ' recording' : ''}${pin.dataset.side ? ` ${pin.dataset.side}` : ''}`;
      const ghost = el.querySelector<HTMLElement>('.pin-ghost')!;
      if (!el.classList.contains('dragging') && !el.classList.contains('placing')) { ghost.style.left = pct(a.x); ghost.style.top = pct(a.y); }
      ghost.querySelector('.ghost-body')!.textContent = String(v.number);
    }
    if (v.number >= 100) pin.classList.add('wide');
    if (this.dropId === v.id) { el.classList.add('drop'); pin.classList.add('drop'); this.dropId = null; }
    const body = pin.querySelector<HTMLElement>('.body')!;
    body.textContent = String(v.number);
    const badge = pinBadge(v);
    let b = body.querySelector<HTMLElement>('.badge');
    if (badge) {
      if (!b) { b = h('span.badge', { 'aria-hidden': 'true' }); body.append(b); }
      b.className = `badge ${badge.tone}`;
      b.textContent = badge.text;
    } else b?.remove();
    pin.setAttribute('aria-label', noteLabel(v));
    pin.setAttribute('aria-pressed', String(selected));
    return el;
  }

  /** A pin note: its number (the button, for clicks, keys and VoiceOver), the mark under the words, the dotted link,
   *  and a teardrop ghost shown only while dragging. Laid out by layoutPins() once its line is known. */
  private buildPin(id: string): HTMLElement {
    const head = h('button.pin', { type: 'button', 'data-hit': 'pin', 'data-note': id }, h('span.body'));
    const mark = h('span.pin-mark', { 'data-hit': 'pin', 'aria-hidden': 'true' });
    const link = h('span.pin-link', { 'aria-hidden': 'true' });
    const ghost = h('span.pin-ghost', { 'aria-hidden': 'true' }, h('span.ghost-body'));
    const el = h('div.note-pin.is-pending', { 'data-note': id, 'data-kind': 'pending' }, link, mark, head, ghost);
    this.wireDrag(head, el, id);
    this.wireDrag(mark, el, id);
    // Words still being found for a new note: don't leave it unseen for long.
    setTimeout(() => { if (el.isConnected && el.dataset.kind === 'pending') this.applyGeo(el, null); }, 400);
    return el;
  }

  private buildBox(id: string): HTMLElement {
    const pin = h('button.pin', { type: 'button', 'data-hit': 'pin', 'data-note': id }, h('span.body'));
    const el = h('div.box', { 'data-hit': 'box', 'data-note': id }, pin,
      ...(['nw', 'ne', 'sw', 'se'] as const).map((c) => h(`span.handle.${c}`, { 'data-corner': c, 'aria-hidden': 'true' })));
    this.wireDrag(el, el, id);
    return el;
  }

  /** Dragging a pin (its number or its mark) or a box moves it; a box corner resizes it. A press without movement
   *  selects the note. While a pin is dragged, a teardrop at the pointer shows where it will go. */
  private wireDrag(handle: HTMLElement, el: HTMLElement, id: string): void {
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !this.view || !this.state) return;
      e.stopPropagation();
      const v = this.state.byId.get(id);
      if (!v || v.note.page === null || !v.note.anchor) return;
      const page = v.note.page;
      const start = { ...v.note.anchor } as Point | Box;
      const corner = (e.target as HTMLElement).dataset.corner ?? null;
      const rect = this.view.pageBox(page).getBoundingClientRect();
      const x0 = e.clientX, y0 = e.clientY;
      let moved = false;
      let current: Point | Box = start;
      const ghost = el.querySelector<HTMLElement>(':scope > .pin-ghost');
      handle.setPointerCapture(e.pointerId);
      const onMove = (m: PointerEvent) => {
        const dx = (m.clientX - x0) / rect.width, dy = (m.clientY - y0) / rect.height;
        if (!moved && Math.hypot(m.clientX - x0, m.clientY - y0) < DRAG_MOVE) return;
        moved = true;
        el.classList.add('dragging');
        if ('w' in start) {
          if (corner) current = resize(start, corner, dx, dy);
          else current = { x: clamp(start.x + dx, 0, 1 - start.w), y: clamp(start.y + dy, 0, 1 - start.h), w: start.w, h: start.h };
          el.style.left = pct(current.x); el.style.top = pct(current.y);
          el.style.width = pct((current as Box).w); el.style.height = pct((current as Box).h);
        } else if (ghost) {
          current = { x: clamp(start.x + dx, 0, 1), y: clamp(start.y + dy, 0, 1) };
          ghost.style.left = pct(current.x); ghost.style.top = pct(current.y);
        }
      };
      const onUp = () => {
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onUp);
        if (!moved) { this.ev.selectNote(id); return; }
        el.classList.remove('dragging');
        if (JSON.stringify(current) === JSON.stringify(start)) { this.queueLayout(); return; }
        // A pin keeps its ghost until it is laid out at the new spot (the next render does that; the timer is a
        // backstop).
        if (!('w' in start)) { el.classList.add('placing'); setTimeout(() => this.queueLayout(), 300); }
        this.ev.move(id, current);
      };
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onUp);
    });
    handle.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); this.ev.selectNote(id); }
    });
  }

  // ---------------------------------------------------------------- laying out pin notes

  /** The page's lines of text (page fractions, one rectangle per line and column). */
  private pageLines(page: number): Promise<Box[]> {
    let p = this.lineCache.get(page);
    if (!p) {
      const view = this.view;
      p = view ? view.doc.pageItems(page).then((t) => view.rangeRects(page, 0, t.text.length)).catch(() => []) : Promise.resolve([]);
      this.lineCache.set(page, p);
      void p.then((ls) => { if (this.lineCache.get(page) === p) this.pageLinesNow.set(page, ls); });
    }
    return p;
  }

  private queueLayout(): void {
    if (this.layoutQueued) return;
    this.layoutQueued = true;
    queueMicrotask(() => { this.layoutQueued = false; void this.layoutPins(); });
  }

  /** Puts every pin note's number, mark and link in place, page by page. */
  private async layoutPins(): Promise<void> {
    const view = this.view, state = this.state;
    if (!view || !state) return;
    const gen = this.generation;
    const byPage = new Map<number, NoteView[]>();
    for (const v of state.notes) {
      const a = v.note.anchor;
      if (v.note.page === null || !a || 'w' in a || !this.pins.has(v.id)) continue;
      byPage.set(v.note.page, [...(byPage.get(v.note.page) ?? []), v]);
    }
    await Promise.all([...byPage].map(async ([page, notes]) => {
      const lines = await this.pageLines(page);
      const own = await Promise.all(notes.map((v) => {
        const c = v.note.context;
        return c && (c.kind === 'sentence' || c.kind === 'row') && c.end > c.start ? this.rects(page, c.start, c.end) : Promise.resolve([]);
      }));
      if (gen !== this.generation || this.view !== view) return;
      let box: DOMRect;
      try { box = view.pageBox(page).getBoundingClientRect(); } catch { return; }
      if (!box.width || !box.height) return;
      const plan = layoutPage(notes.map((v, i) => ({ id: v.id, at: v.note.anchor as Point, own: own[i]! })), lines, box.width, box.height);
      for (const [id, g] of plan) {
        const el = this.pins.get(id);
        if (el) this.applyGeo(el, g);
      }
    }));
    this.relabel();
  }

  /** Styles one pin note from its plan (null: the teardrop at the spot). */
  private applyGeo(el: HTMLElement, g: PinPlan | null): void {
    const id = el.dataset.note!;
    const head = el.querySelector<HTMLElement>(':scope > .pin')!;
    const mark = el.querySelector<HTMLElement>(':scope > .pin-mark')!;
    const link = el.querySelector<HTMLElement>(':scope > .pin-link')!;
    const a = this.state?.byId.get(id)?.note.anchor;
    if (!a || 'w' in a) return;
    const kind = g?.kind ?? 'tear';
    el.dataset.kind = kind;
    el.classList.remove('is-pending', 'is-margin', 'is-flag', 'is-tear', 'placing');
    el.classList.add(`is-${kind}`);
    head.classList.remove('side-l', 'side-r');
    delete head.dataset.side;
    if (!g || g.kind === 'tear') {
      head.style.left = pct(a.x); head.style.top = pct(a.y);
      mark.hidden = true; link.hidden = true;
      if (g) this.geo.set(id, { kind: 'tear', head: g.headBox, mark: null });
      else this.geo.delete(id);
      return;
    }
    head.style.left = g.head.left; head.style.top = g.head.top;
    if (g.side) { head.classList.add(`side-${g.side}`); head.dataset.side = `side-${g.side}`; }
    mark.hidden = false;
    mark.style.left = g.mark.left; mark.style.top = g.mark.top;
    mark.style.setProperty('--bar', `${g.mark.bar}px`);
    mark.style.setProperty('--notch', `${g.mark.notch}px`);
    if (g.link) {
      link.hidden = false;
      link.style.left = g.link.left; link.style.top = g.link.top; link.style.width = g.link.width;
    } else link.hidden = true;
    this.geo.set(id, { kind: g.kind, head: g.headBox, mark: g.markBox });
  }

  // ---------------------------------------------------------------- placing notes

  private onPointerDown(e: PointerEvent): void {
    if (e.button !== 0 || !this.view || !this.enabled) return;
    const target = e.target as HTMLElement;
    if (target.closest('[data-hit], .red-label, button, a, input, textarea')) return;
    const p = this.view.pointAt(e.clientX, e.clientY);
    if (!p) return;
    e.preventDefault();
    const view = this.view;
    const rect = view.pageBox(p.page).getBoundingClientRect();
    const x0 = e.clientX, y0 = e.clientY;
    let box: HTMLElement | null = null;
    let end = { x: p.x, y: p.y };
    this.scroller.setPointerCapture(e.pointerId);
    const onMove = (m: PointerEvent) => {
      if (!box && Math.hypot(m.clientX - x0, m.clientY - y0) <= DRAG_BOX) return;
      end = { x: clamp((m.clientX - rect.left) / rect.width, 0, 1), y: clamp((m.clientY - rect.top) / rect.height, 0, 1) };
      if (!box) {
        box = h('div.drag-box');
        this.layer(p.page, 'notes')?.append(box);
      }
      const b = norm(p, end);
      box.style.left = pct(b.x); box.style.top = pct(b.y); box.style.width = pct(b.w); box.style.height = pct(b.h);
    };
    const onUp = (u: PointerEvent) => {
      this.scroller.removeEventListener('pointermove', onMove);
      this.scroller.removeEventListener('pointerup', onUp);
      this.scroller.removeEventListener('pointercancel', onCancel);
      if (box) {
        box.remove();
        const b = norm(p, end);
        if (b.w * rect.width > DRAG_BOX && b.h * rect.height > DRAG_BOX) this.ev.place(p.page, b);
        else this.ev.place(p.page, { x: p.x, y: p.y });
      } else if (u.type === 'pointerup') {
        this.ev.place(p.page, { x: p.x, y: p.y });
      }
    };
    const onCancel = (c: PointerEvent) => { box?.remove(); box = null; onUp(c); };
    this.scroller.addEventListener('pointermove', onMove);
    this.scroller.addEventListener('pointerup', onUp);
    this.scroller.addEventListener('pointercancel', onCancel);
  }

  // ---------------------------------------------------------------- redlines

  private rects(page: number, start: number, end: number): Promise<Box[]> {
    const key = `${this.generation}:${page}:${start}:${end}`;
    let p = this.rectCache.get(key);
    if (!p) {
      p = this.view ? this.view.rangeRects(page, start, end).catch(() => []) : Promise.resolve([]);
      this.rectCache.set(key, p);
    }
    return p;
  }

  private onRendered(page: number): void {
    // Text layers can change size once drawn; measure again.
    this.rectCache.clear();
    this.lineCache.delete(page);
    for (const m of this.marks.values()) m.key = '';
    if (this.state) void this.renderMarks(this.state);
    this.queueLayout();
  }

  private async renderMarks(state: StoreState): Promise<void> {
    const gen = this.generation;
    const live = new Set<string>();
    const current = this.selection.changeId;
    const shown = state.changes.filter((c) => c.page !== null && c.verdict !== 'rejected' && (c.at || c.area));
    for (const c of shown) live.add(c.id);
    for (const [id, m] of this.marks) if (!live.has(id)) { m.group.remove(); this.marks.delete(id); }
    let currentRecord: { c: ChangeView; m: MarkRecord } | null = null;
    await Promise.all(shown.map(async (c, order) => {
      const isCur = c.id === current;
      const key = `${c.verdict}|${isCur}|${c.at?.start}|${c.at?.end}|${JSON.stringify(c.hunks)}|${JSON.stringify(c.area)}`;
      let m = this.marks.get(c.id);
      if (m && m.key === key) { if (isCur) currentRecord = { c, m }; return; }
      const page = c.page!;
      const rects = c.at ? await Promise.all(c.hunks.map((hk) => this.hunkRects(page, hk.start, hk.end))) : [];
      if (gen !== this.generation) return;
      const layer = this.layer(page, 'marks');
      if (!layer) return;
      const group = this.buildMarks(c, rects, isCur, order);
      if (m) m.group.replaceWith(group); else layer.append(group);
      m = { key, group, page, rects };
      this.marks.set(c.id, m);
      if (isCur) currentRecord = { c, m };
    }));
    if (gen !== this.generation) return;
    this.labelRec = currentRecord;
    const rec = currentRecord as { c: ChangeView; m: MarkRecord } | null;
    if (rec) await this.pageLines(rec.m.page);
    if (gen !== this.generation || this.labelRec !== currentRecord) return;
    this.placeLabel(currentRecord);
  }

  /** Places the red label again once the pins have moved (they come out of its way). */
  private relabel(): void {
    if (this.labelRec && this.label) this.placeLabel(this.labelRec);
  }

  private async hunkRects(page: number, start: number, end: number): Promise<Box[]> {
    if (end > start) return this.rects(page, start, end);
    // an insertion: a caret after the previous character, or before the next one
    const before = start > 0 ? await this.rects(page, start - 1, start) : [];
    const last = before[before.length - 1];
    if (last) return [{ x: last.x + last.w, y: last.y, w: 0, h: last.h }];
    const after = (await this.rects(page, start, start + 1))[0];
    return after ? [{ x: after.x, y: after.y, w: 0, h: after.h }] : [];
  }

  private buildMarks(c: ChangeView, rects: Box[][], isCur: boolean, order: number): HTMLElement {
    const group = h('div.mark-group', { 'data-change': c.id });
    const accepted = c.verdict === 'accepted';
    const select = (e: Event) => { e.stopPropagation(); this.ev.selectChange(c.id, c.noteId); };
    const delay = `${Math.min(order, 20) * 30}ms`;
    if (c.area && !c.at) {
      const a = c.area;
      const el = h(`div.area-mark${isCur ? '.current' : ''}${accepted ? '.accepted' : ''}`, { 'data-hit': 'mark', title: changeLabel(c) });
      el.style.left = pct(a.x); el.style.top = pct(a.y); el.style.width = pct(a.w); el.style.height = pct(a.h);
      el.addEventListener('pointerdown', select);
      group.append(el);
      return group;
    }
    let tagAt: Box | null = null;
    c.hunks.forEach((hk, k) => {
      for (const r of rects[k] ?? []) {
        if (hk.end > hk.start) {
          const s = h(`div.strike${isCur ? '.current' : ''}${accepted ? '.accepted' : ''}`, { 'data-hit': 'mark' });
          place(s, r);
          s.style.animationDelay = delay;
          s.addEventListener('pointerdown', select);
          group.append(s);
        } else {
          const caret = h(`div.caret-mark${accepted ? '.accepted' : ''}`);
          caret.style.left = pct(r.x); caret.style.top = pct(r.y); caret.style.height = pct(r.h);
          caret.style.animationDelay = delay;
          group.append(caret);
        }
        tagAt = r;
      }
    });
    // the compact marker: a small red tag at the end of the change (green check once accepted)
    if (tagAt && !isCur) {
      const r = tagAt as Box;
      const hasInsert = c.hunks.some((hk) => hk.insert.trim());
      if (hasInsert || accepted) {
        const t = h(`button.tag-mark${accepted ? '.accepted' : ''}`, { type: 'button', 'data-hit': 'mark', tabindex: '-1',
          'aria-label': changeLabel(c) }, icon(accepted ? 'check' : 'plus', 'xs'));
        t.style.left = pct(r.x + r.w); t.style.top = `calc(${pct(r.y + r.h)} - 2px)`;
        t.style.animationDelay = delay;
        t.addEventListener('pointerdown', select);
        group.append(t);
      }
    }
    return group;
  }

  /** The full red label for the selected change: below its line, above if that's taken, beside otherwise; never over a pin. */
  private placeLabel(rec: { c: ChangeView; m: MarkRecord } | null): void {
    this.label?.remove();
    this.label = null;
    if (!rec || !this.view || !this.state) return;
    const { c, m } = rec;
    if (!c.at || !c.hunks.length) return;
    const flat = m.rects.flat();
    const anchorRect = (m.rects.find((r) => r.length) ?? [])[0];
    if (!anchorRect) return;
    const layer = this.layer(m.page, 'marks');
    if (!layer) return;
    const accepted = c.verdict === 'accepted';
    const inserted = c.hunks.map((hk) => hk.insert).filter((s) => s.trim()).join(' … ');
    const words = labelText(inserted);
    const label = h(`div.red-label${accepted ? '.accepted' : ''}`, { role: 'group', 'aria-label': changeLabel(c), 'data-testid': 'red-label' });
    if (accepted) label.append(h('span.ck', null, icon('check')));
    // Shown only in Windows high contrast, where the red can't carry the meaning (SPEC-2 §10). Screen readers get
    // the group's label instead.
    label.append(h('span.kind-label', { 'aria-hidden': 'true' }, kindName(c.hunks)));
    label.append(h(`span.ins${words ? '' : '.empty'}`, null, words || 'Delete'));
    if (c.verdict === null) {
      label.append(h('span.acts', null,
        h('button.act.ok', { type: 'button', 'aria-label': `${COPY.accept} (A)`, title: `${COPY.accept} (A)`, onclick: (e: Event) => { e.stopPropagation(); this.ev.decide(c.id, 'accepted'); } }, icon('check', 'sm')),
        h('button.act.no', { type: 'button', 'aria-label': `${COPY.reject} (R)`, title: `${COPY.reject} (R)`, onclick: (e: Event) => { e.stopPropagation(); this.ev.decide(c.id, 'rejected'); } }, icon('x', 'sm'))));
    }
    label.style.visibility = 'hidden';
    layer.append(label);
    const box = this.view.pageBox(m.page).getBoundingClientRect();
    const lw = label.offsetWidth / box.width, lh = label.offsetHeight / box.height;
    const gap = 4 / box.height;
    const lineTop = Math.min(...flat.map((r) => r.y));
    const lineBottom = Math.max(...flat.map((r) => r.y + r.h));
    const x = clamp(anchorRect.x - 6 / box.width, 0.005, 0.995 - lw);
    const pins = this.pinBoxes(m.page, box);
    const marks = flat;
    const inPage = (b: Box) => b.x >= 0.004 && b.x + b.w <= 0.996 && b.y >= 0 && b.y + b.h <= 1;
    const fits = (b: Box) => inPage(b) && !pins.some((p) => overlap(p, b)) && !marks.some((r) => overlap(r, b));
    const right = Math.max(...flat.map((r) => r.x + r.w));
    // First choice: the page margin beside the line, when the label fits there whole (D13). Long ones go below.
    const lines = this.pageLinesNow.get(m.page) ?? [];
    const midY = anchorRect.y + anchorRect.h / 2 - lh / 2;
    const margin: Box[] = [];
    if (lines.length) {
      const blockR = Math.max(...lines.map((r) => r.x + r.w)), blockL = Math.min(...lines.map((r) => r.x));
      const side = (anchorRect.x + right) / 2 > (blockL + blockR) / 2 ? 'r' : 'l';
      const atR: Box = { x: blockR + 10 / box.width, y: midY, w: lw, h: lh };
      const atL: Box = { x: blockL - 10 / box.width - lw, y: midY, w: lw, h: lh };
      margin.push(...(side === 'r' ? [atR, atL] : [atL, atR]));
    }
    const candidates: Box[] = [
      ...margin,
      { x, y: lineBottom + gap, w: lw, h: lh },
      // just below a note's mark under the same words
      { x, y: lineBottom + 8 / box.height, w: lw, h: lh },
      { x, y: lineTop - gap - lh, w: lw, h: lh },
      { x: Math.min(right + 8 / box.width, 0.995 - lw), y: midY, w: lw, h: lh },
      { x, y: lineBottom + gap + 22 / box.height, w: lw, h: lh },
    ];
    const pos = candidates.find(fits) ?? candidates[margin.length]!;
    label.style.left = pct(pos.x);
    label.style.top = pct(pos.y);
    label.style.visibility = '';
    this.label = label;
  }

  /** Everything of the notes on a page that a red label must keep clear of: numbers, marks under the words, tabs. */
  private pinBoxes(page: number, box: DOMRect): Box[] {
    const out: Box[] = [];
    const pad = (b: Box, px: number): Box => ({ x: b.x - px / box.width, y: b.y - px / box.height, w: b.w + 2 * px / box.width, h: b.h + 2 * px / box.height });
    for (const v of this.state?.notes ?? []) {
      if (v.note.page !== page || !v.note.anchor) continue;
      const a = v.note.anchor;
      const pw = (PIN + 4) / box.width, ph = (PIN + 4) / box.height;
      const g = this.geo.get(v.id);
      if ('w' in a) out.push({ x: a.x - (HIT + 4) / box.width, y: a.y - (HIT + 4) / box.height, w: (HIT + 4) / box.width, h: (HIT + 4) / box.height });
      else if (g) { out.push(pad(g.head, 2)); if (g.mark) out.push(pad(g.mark, 2)); }
      else out.push({ x: a.x - pw, y: a.y - ph, w: pw, h: ph });
    }
    return out;
  }

  /** Scrolls a note or change into view. */
  reveal(page: number, at?: Point | Box): void {
    this.view?.scrollTo(page, at, { block: 'center', smooth: true });
  }

  /** A note's spot on screen, relative to the canvas, for the recording pill. */
  spotRect(page: number, at: Point | Box): { page: DOMRect; spot: DOMRect; canvas: DOMRect } | null {
    if (!this.view) return null;
    try {
      return { page: this.view.pageBox(page).getBoundingClientRect(), spot: this.view.clientRect(page, at), canvas: this.el.getBoundingClientRect() };
    } catch { return null; }
  }
}

function top(v: NoteView): number { return v.note.anchor?.y ?? 0; }
function left(v: NoteView): number { return v.note.anchor?.x ?? 0; }
function pct(f: number): string { return `${(f * 100).toFixed(4)}%`; }
function place(el: HTMLElement, r: Box): void {
  el.style.left = pct(r.x); el.style.top = pct(r.y); el.style.width = pct(r.w); el.style.height = pct(r.h);
}
function norm(a: Point, b: Point): Box {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
}
function overlap(a: Box, b: Box): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}
function resize(s: Box, corner: string, dx: number, dy: number): Box {
  let x1 = s.x, y1 = s.y, x2 = s.x + s.w, y2 = s.y + s.h;
  if (corner.includes('w')) x1 = clamp(x1 + dx, 0, x2 - 0.01);
  if (corner.includes('e')) x2 = clamp(x2 + dx, x1 + 0.01, 1);
  if (corner.includes('n')) y1 = clamp(y1 + dy, 0, y2 - 0.01);
  if (corner.includes('s')) y2 = clamp(y2 + dy, y1 + 0.01, 1);
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

/** "Replace", "Delete" or "Insert", from what the change takes out and puts in. */
function kindName(hunks: readonly { start: number; end: number; insert: string }[]): string {
  const removes = hunks.some((hk) => hk.end > hk.start);
  const adds = hunks.some((hk) => hk.insert.trim() !== '');
  return removes && adds ? 'Replace' : removes ? 'Delete' : 'Insert';
}

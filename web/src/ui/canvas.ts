// The canvas: the PDF pages (W1's PdfView), with pins, boxes and redlines drawn over each page in page fractions.
// Click to place a pin, drag over 6 px for a box, drag a pin or box to move it, drag a box corner to resize.
import type { ChangeView, NoteView, StoreState } from '../core/store.ts';
import type { PdfView } from '../pdf/viewer.ts';
import type { Box, Point, Verdict } from '../protocol/types.ts';
import { clamp, h } from './dom.ts';
import { icon } from './icons.ts';
import { changeLabel, labelText, noteLabel, pinBadge, pinLook } from './model.ts';
import { COPY } from './copy.ts';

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

export class Canvas {
  readonly el: HTMLElement;
  readonly scroller: HTMLElement;
  readonly overlayEl: HTMLElement;
  private view: PdfView | null = null;
  private ev: CanvasEvents;
  private pins = new Map<string, HTMLElement>();
  private marks = new Map<string, MarkRecord>();
  private rectCache = new Map<string, Promise<Box[]>>();
  private label: HTMLElement | null = null;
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
  }

  detach(): void {
    for (const off of this.offs) off();
    this.offs = [];
    for (const el of this.pins.values()) el.remove();
    for (const m of this.marks.values()) m.group.remove();
    this.pins.clear();
    this.marks.clear();
    this.rectCache.clear();
    this.label?.remove();
    this.label = null;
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
    }
    const look = pinLook(v);
    const selected = this.selection.noteId === v.id;
    const pin = isBox ? el.querySelector<HTMLElement>('.pin')! : el;
    if (isBox) {
      el.style.left = pct(a.x); el.style.top = pct(a.y); el.style.width = pct(a.w); el.style.height = pct(a.h);
      el.className = `box look-${look}${selected ? ' selected' : ''}${v.note.anchorStale ? ' stale' : ''}`;
      pin.className = `pin look-${look}${selected ? ' selected' : ''}`;
    } else {
      el.style.left = pct(a.x); el.style.top = pct(a.y);
      el.className = `pin look-${look}${selected ? ' selected' : ''}${v.note.anchorStale ? ' stale' : ''}${v.recording || this.recordingId === v.id ? ' recording' : ''}`;
    }
    if (v.number >= 100) pin.classList.add('wide');
    if (this.dropId === v.id) { pin.classList.add('drop'); this.dropId = null; }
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

  private buildPin(id: string): HTMLElement {
    const el = h('button.pin', { type: 'button', 'data-hit': 'pin', 'data-note': id }, h('span.body'));
    this.wireDrag(el, id, 'move');
    return el;
  }

  private buildBox(id: string): HTMLElement {
    const pin = h('button.pin', { type: 'button', 'data-hit': 'pin', 'data-note': id }, h('span.body'));
    const el = h('div.box', { 'data-hit': 'box', 'data-note': id }, pin,
      ...(['nw', 'ne', 'sw', 'se'] as const).map((c) => h(`span.handle.${c}`, { 'data-corner': c, 'aria-hidden': 'true' })));
    this.wireDrag(el, id, 'move');
    return el;
  }

  /** Dragging a pin or box moves it; a box corner resizes it. A press without movement selects the note. */
  private wireDrag(el: HTMLElement, id: string, _mode: 'move'): void {
    el.addEventListener('pointerdown', (e) => {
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
      el.setPointerCapture(e.pointerId);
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
        } else {
          current = { x: clamp(start.x + dx, 0, 1), y: clamp(start.y + dy, 0, 1) };
          el.style.left = pct(current.x); el.style.top = pct(current.y);
        }
      };
      const onUp = () => {
        el.removeEventListener('pointermove', onMove);
        el.removeEventListener('pointerup', onUp);
        el.removeEventListener('pointercancel', onUp);
        el.classList.remove('dragging');
        if (moved) this.ev.move(id, current);
        else this.ev.selectNote(id);
      };
      el.addEventListener('pointermove', onMove);
      el.addEventListener('pointerup', onUp);
      el.addEventListener('pointercancel', onUp);
    });
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); this.ev.selectNote(id); }
    });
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

  private onRendered(_page: number): void {
    // Text layers can change size once drawn; measure again.
    this.rectCache.clear();
    for (const m of this.marks.values()) m.key = '';
    if (this.state) void this.renderMarks(this.state);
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
    this.placeLabel(currentRecord);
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
    const fits = (b: Box) => b.y >= 0 && b.y + b.h <= 1 && !pins.some((p) => overlap(p, b)) && !marks.some((r) => overlap(r, b));
    const right = Math.max(...flat.map((r) => r.x + r.w));
    const candidates: Box[] = [
      { x, y: lineBottom + gap, w: lw, h: lh },
      { x, y: lineTop - gap - lh, w: lw, h: lh },
      { x: Math.min(right + 8 / box.width, 0.995 - lw), y: anchorRect.y + anchorRect.h / 2 - lh / 2, w: lw, h: lh },
      { x, y: lineBottom + gap + 22 / box.height, w: lw, h: lh },
    ];
    const pos = candidates.find(fits) ?? candidates[0]!;
    label.style.left = pct(pos.x);
    label.style.top = pct(pos.y);
    label.style.visibility = '';
    this.label = label;
  }

  private pinBoxes(page: number, box: DOMRect): Box[] {
    const out: Box[] = [];
    for (const v of this.state?.notes ?? []) {
      if (v.note.page !== page || !v.note.anchor) continue;
      const a = v.note.anchor;
      const pw = (PIN + 4) / box.width, ph = (PIN + 4) / box.height;
      if ('w' in a) out.push({ x: a.x - 6 / box.width, y: a.y - 22 / box.height, w: pw, h: ph });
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

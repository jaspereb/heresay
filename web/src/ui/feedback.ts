// Live announcements for VoiceOver, toasts (with Undo), notices (banners at the top of the canvas) and prefs.
import { h } from './dom.ts';
import { icon, type IconName } from './icons.ts';

// ---------------------------------------------------------------- announcements

let politeEl: HTMLElement | null = null;
let assertiveEl: HTMLElement | null = null;

export function mountAnnouncer(root: HTMLElement): void {
  politeEl = h('div.vh', { 'aria-live': 'polite', 'aria-atomic': 'true', 'data-testid': 'announcer' });
  assertiveEl = h('div.vh', { 'aria-live': 'assertive', 'aria-atomic': 'true' });
  root.append(politeEl, assertiveEl);
}

/** Says something to VoiceOver ("Recording", "Note 6 saved"). Never the live words. */
export function announce(text: string, urgent = false): void {
  const el = urgent ? assertiveEl : politeEl;
  if (!el) return;
  el.textContent = '';
  // a new text node in a later frame, so the same words twice are read twice
  requestAnimationFrame(() => { el.textContent = text; });
}

// ---------------------------------------------------------------- toasts

export interface ToastAction { label: string; run: () => void }

export class Toasts {
  readonly el: HTMLElement;
  private timers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();

  constructor() {
    this.el = h('div.toasts', { role: 'region', 'aria-label': 'Messages' });
  }

  /** Removes every toast (a new round: their Undo no longer applies). */
  clear(): void {
    for (const t of [...this.el.children] as HTMLElement[]) this.remove(t);
  }

  /** Shows a toast for `ms` (6 s by default; longer with an action). The newest replaces any older one with the same key. */
  show(text: string, action?: ToastAction, opts: { ms?: number; key?: string } = {}): () => void {
    if (opts.key) for (const t of [...this.el.children] as HTMLElement[]) if (t.dataset.key === opts.key) this.remove(t);
    while (this.el.children.length >= 3) this.remove(this.el.firstElementChild as HTMLElement);
    const t = h('div.toast', { role: 'status', 'data-key': opts.key ?? null }, h('span', null, text));
    if (action) {
      t.append(h('button.t-act', { type: 'button', onclick: () => { action.run(); this.remove(t); } }, action.label));
    } else t.classList.add('plain');
    this.el.append(t);
    announce(action ? `${text}. ${action.label} is available.` : text);
    const ms = opts.ms ?? (action ? 8000 : 4000);
    const timer = setTimeout(() => this.remove(t), ms);
    t.addEventListener('pointerenter', () => clearTimeout(timer));
    t.addEventListener('pointerleave', () => this.timers.set(t, setTimeout(() => this.remove(t), 2500)));
    this.timers.set(t, timer);
    return () => this.remove(t);
  }

  private remove(t: HTMLElement): void {
    clearTimeout(this.timers.get(t));
    this.timers.delete(t);
    t.remove();
  }
}

// ---------------------------------------------------------------- notices

export interface NoticeSpec {
  key: string;
  text: string;
  tone?: 'info' | 'warn' | 'error' | 'ready';
  icon?: IconName;
  actions?: { label: string; run: () => void; primary?: boolean }[];
  /** Shows a close button that hides it until it changes. */
  dismissible?: boolean;
}

/** Banners at the top of the canvas. set() replaces the whole list; a dismissed notice stays hidden until its text changes. */
export class Notices {
  readonly el: HTMLElement;
  private dismissed = new Map<string, string>();
  private shown = new Map<string, { spec: NoticeSpec; el: HTMLElement }>();

  constructor() {
    this.el = h('div.notices', { 'data-testid': 'notices' });
  }

  set(specs: NoticeSpec[]): void {
    const live = specs.filter((s) => this.dismissed.get(s.key) !== s.text);
    const keep = new Set(live.map((s) => s.key));
    for (const [key, v] of this.shown) if (!keep.has(key)) { v.el.remove(); this.shown.delete(key); }
    let prev: HTMLElement | null = null;
    for (const s of live) {
      const old = this.shown.get(s.key);
      let el: HTMLElement;
      if (old && same(old.spec, s)) el = old.el;
      else {
        el = this.build(s);
        if (old) old.el.replaceWith(el);
        this.shown.set(s.key, { spec: s, el });
        if (!old) announce(s.text, s.tone === 'error');
      }
      if (prev) prev.after(el); else this.el.prepend(el);
      prev = el;
    }
  }

  dismiss(key: string): void {
    const v = this.shown.get(key);
    if (v) this.dismissed.set(key, v.spec.text);
  }

  private build(s: NoticeSpec): HTMLElement {
    const tone = s.tone ?? 'info';
    const el = h(`div.notice.${tone}`, { role: tone === 'error' ? 'alert' : 'status', 'data-notice': s.key },
      icon(s.icon ?? (tone === 'error' || tone === 'warn' ? 'alert' : 'info'), 'lead'),
      h('div.msg', null, s.text));
    if (s.actions?.length) {
      el.append(h('div.acts', null, s.actions.map((a) => h(`button.btn.small${a.primary ? '.primary' : ''}`, { type: 'button', onclick: a.run }, a.label))));
    }
    if (s.dismissible) {
      el.append(h('button.icon-btn.close', { type: 'button', 'aria-label': 'Dismiss', onclick: () => { this.dismiss(s.key); this.set([...this.shown.values()].map((v) => v.spec)); } }, icon('x', 'sm')));
    }
    return el;
  }
}

function same(a: NoticeSpec, b: NoticeSpec): boolean {
  return a.text === b.text && a.tone === b.tone && (a.actions?.map((x) => x.label).join() ?? '') === (b.actions?.map((x) => x.label).join() ?? '');
}

// ---------------------------------------------------------------- prefs

/** Small preferences kept in localStorage. The Mac app's web view has no persistent storage, so there they last until
 *  the app quits. */
export const prefs = {
  get(key: 'hideCopied' | 'agentChoice' | 'primerShown'): string | null {
    try { return localStorage.getItem(`heresay.${key}`); } catch { return memory.get(key) ?? null; }
  },
  set(key: 'hideCopied' | 'agentChoice' | 'primerShown', value: string): void {
    memory.set(key, value);
    try { localStorage.setItem(`heresay.${key}`, value); } catch { /* memory only */ }
  },
};
const memory = new Map<string, string>();

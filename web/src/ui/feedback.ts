// Live announcements for VoiceOver, toasts (with Undo), notices (banners at the top of the canvas) and prefs.
import type { Host, PrefKey, Prefs } from '../host/host.ts';
import { validPref } from '../host/host.ts';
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
  private checks = new Map<HTMLElement, () => boolean>();
  private listeners = new Set<() => void>();

  constructor() {
    this.el = h('div.toasts', { role: 'region', 'aria-label': 'Messages' });
  }

  get count(): number { return this.el.childElementCount; }

  /** Calls `cb` whenever a toast comes or goes. */
  onChange(cb: () => void): () => void { this.listeners.add(cb); return () => { this.listeners.delete(cb); }; }

  /** Removes every toast (a new round: their Undo no longer applies). */
  clear(): void {
    for (const t of [...this.el.children] as HTMLElement[]) this.remove(t);
  }

  /** Shows a toast for `ms` (6 s by default; longer with an action). The newest replaces any older one with the same key.
   *  `valid`: the action still does what its label says; when it stops being true the button goes (see refresh()). */
  show(text: string, action?: ToastAction, opts: { ms?: number; key?: string; valid?: () => boolean } = {}): () => void {
    if (opts.key) for (const t of [...this.el.children] as HTMLElement[]) if (t.dataset.key === opts.key) this.remove(t);
    while (this.el.children.length >= 3) this.remove(this.el.firstElementChild as HTMLElement);
    const t = h('div.toast', { role: 'status', 'data-key': opts.key ?? null }, h('span', null, text));
    if (action) {
      t.append(h('button.t-act', { type: 'button', onclick: () => { if (!opts.valid || opts.valid()) action.run(); this.remove(t); } }, action.label));
      if (opts.valid) this.checks.set(t, opts.valid);
    } else t.classList.add('plain');
    this.el.append(t);
    announce(action ? `${text}. ${action.label} is available.` : text);
    const ms = opts.ms ?? (action ? 8000 : 4000);
    const timer = setTimeout(() => this.remove(t), ms);
    t.addEventListener('pointerenter', () => clearTimeout(this.timers.get(t)));
    t.addEventListener('pointerleave', () => this.timers.set(t, setTimeout(() => this.remove(t), 2500)));
    this.timers.set(t, timer);
    this.changed();
    return () => this.remove(t);
  }

  /** Takes the button off toasts whose action no longer applies (an Undo after something else was done). */
  refresh(): void {
    for (const [t, valid] of this.checks) {
      if (valid()) continue;
      this.checks.delete(t);
      t.querySelector('.t-act')?.remove();
      t.classList.add('plain');
    }
  }

  private remove(t: HTMLElement): void {
    clearTimeout(this.timers.get(t));
    this.timers.delete(t);
    this.checks.delete(t);
    if (!t.isConnected) return;
    t.remove();
    this.changed();
  }

  private changed(): void { for (const cb of this.listeners) cb(); }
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

/** The page's remembered choices. They come with hello() and are saved through the host (the Mac app keeps them in
 *  UserDefaults, since its web view has no lasting storage; the demo uses localStorage). */
class PrefStore {
  private values: Prefs = {};
  private host: Host | null = null;

  init(host: Host, values: Prefs | undefined): void {
    this.host = host;
    this.values = {};
    for (const [k, v] of Object.entries(values ?? {})) if (validPref(k, v)) (this.values as Record<string, unknown>)[k] = v;
  }

  get<K extends PrefKey>(key: K): Prefs[K] {
    return this.values[key];
  }

  set<K extends PrefKey>(key: K, value: NonNullable<Prefs[K]>): void {
    if (!validPref(key, value) || this.values[key] === value) return;
    this.values[key] = value;
    void this.host?.setPref(key, value).catch(() => { /* kept for this window only */ });
  }
}
export const prefs = new PrefStore();

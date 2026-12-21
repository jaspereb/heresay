// Sheets (modal dialogs with a focus trap) and ⋯ menus.
import { h } from './dom.ts';
import { icon, type IconName } from './icons.ts';

let openSheets = 0;
export const sheetOpen = (): boolean => openSheets > 0;

export interface Sheet {
  el: HTMLElement;
  close(): void;
  readonly closed: Promise<void>;
}

/** Opens a sheet. `build` fills it and gets `close`. esc closes it (unless `onEsc` returns false); focus returns to
 *  where it was. */
export function openSheet(opts: { label: string; narrow?: boolean; build: (sheet: HTMLElement, close: () => void) => void;
  onClose?: () => void; initialFocus?: string }): Sheet {
  const back = document.activeElement as HTMLElement | null;
  const sheet = h(`div.sheet${opts.narrow ? '.narrow' : ''}`, { role: 'dialog', 'aria-modal': 'true', 'aria-label': opts.label });
  const scrim = h('div.scrim', null, sheet);
  let done = false;
  let resolve!: () => void;
  const closed = new Promise<void>((r) => { resolve = r; });
  const close = () => {
    if (done) return;
    done = true;
    openSheets--;
    scrim.remove();
    document.removeEventListener('keydown', onKey, true);
    opts.onClose?.();
    if (back?.isConnected) back.focus();
    resolve();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
    if (e.key === 'Tab') {
      const f = focusables(sheet);
      if (!f.length) return;
      const first = f[0]!, last = f[f.length - 1]!;
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      else if (!sheet.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
    }
    // keys inside the sheet reach their targets (tabs, fields); the app's own keys check sheetOpen() and stand down
    if (!sheet.contains(e.target as Node)) e.stopPropagation();
  };
  scrim.addEventListener('pointerdown', (e) => { if (e.target === scrim) close(); });
  opts.build(sheet, close);
  document.body.append(scrim);
  openSheets++;
  document.addEventListener('keydown', onKey, true);
  const first = (opts.initialFocus ? sheet.querySelector<HTMLElement>(opts.initialFocus) : null) ?? focusables(sheet)[0];
  // Unless focus is already inside (a key pressed before the first frame, which may also have redrawn `first`).
  requestAnimationFrame(() => { if (!sheet.contains(document.activeElement)) first?.focus(); });
  return { el: sheet, close, closed };
}

function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>('button, [href], input, textarea, select, [tabindex]:not([tabindex="-1"])')]
    .filter((el) => !(el as HTMLButtonElement).disabled && el.offsetParent !== null);
}

/** A simple sheet: title, text, buttons. Resolves with the chosen button's value, or null when closed. */
export function ask<T extends string>(opts: { title: string; text?: string; icon?: IconName;
  buttons: { label: string; value: T; primary?: boolean }[]; extra?: HTMLElement }): Promise<T | null> {
  return new Promise((res) => {
    let value: T | null = null;
    openSheet({
      label: opts.title, narrow: true,
      onClose: () => res(value),
      initialFocus: '.btn.primary',
      build: (sheet, close) => {
        const head = h('div.sheet-h', null);
        if (opts.icon) head.append(h('div.big-icon', null, icon(opts.icon)));
        head.append(h('h2', null, opts.title));
        if (opts.text) head.append(h('p', null, opts.text));
        sheet.append(head);
        if (opts.extra) sheet.append(h('div.sheet-b', null, opts.extra));
        sheet.append(h('div.sheet-f', null, h('span.grow'),
          opts.buttons.map((b) => h(`button.btn${b.primary ? '.primary' : ''}`, { type: 'button', onclick: () => { value = b.value; close(); } }, b.label))));
      },
    });
  });
}

// ---------------------------------------------------------------- menus

export interface MenuItem { label: string; run: () => void; key?: string; danger?: boolean; disabled?: boolean }

let currentMenu: (() => void) | null = null;
let currentAnchor: HTMLElement | null = null;

/** Opens a menu under `anchor`. Arrow keys move, esc closes. */
export function openMenu(anchor: HTMLElement, items: (MenuItem | 'sep')[], label: string): void {
  // a second click on the same button closes its menu
  if (currentMenu && currentAnchor === anchor) { currentMenu(); return; }
  currentMenu?.();
  const menu = h('div.menu', { role: 'menu', 'aria-label': label, tabindex: '-1' });
  for (const it of items) {
    if (it === 'sep') { menu.append(h('hr', { role: 'separator' })); continue; }
    menu.append(h(`button${it.danger ? '.danger' : ''}`, { type: 'button', role: 'menuitem', disabled: it.disabled ?? false,
      onclick: () => { close(); it.run(); } }, h('span', null, it.label), it.key ? h('span.k', null, it.key) : null));
  }
  const r = anchor.getBoundingClientRect();
  document.body.append(menu);
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(window.innerWidth - mw - 8, r.right - mw))}px`;
  menu.style.top = `${r.bottom + mh + 8 > window.innerHeight ? Math.max(8, r.top - mh - 4) : r.bottom + 4}px`;
  const buttons = () => [...menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
  const onKey = (e: KeyboardEvent) => {
    const b = buttons();
    const i = b.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'Escape') { e.preventDefault(); close(); anchor.focus(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); b[(i + 1) % b.length]?.focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); b[(i - 1 + b.length) % b.length]?.focus(); }
    else if (e.key === 'Tab') { close(); }
    else return;
    e.stopPropagation();
  };
  const onDown = (e: PointerEvent) => { if (!menu.contains(e.target as Node) && e.target !== anchor) close(); };
  function close() {
    menu.remove();
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('pointerdown', onDown, true);
    anchor.setAttribute('aria-expanded', 'false');
    currentMenu = null;
    currentAnchor = null;
  }
  currentMenu = close;
  currentAnchor = anchor;
  anchor.setAttribute('aria-expanded', 'true');
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('pointerdown', onDown, true);
  requestAnimationFrame(() => (buttons()[0] ?? menu).focus());
}

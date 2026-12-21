// Key labels for hints, tooltips and menus (SPEC-2 §6.3). The Mac app shows the Mac's keys, as in 1.0. The browser app
// shows the keys of the computer it runs on (ARCH-2 §3): Ctrl on Windows and Linux, ⌘ on a Mac. So does the demo: the
// Mac's keys on a Mac, as in 1.0, and the browser app's Ctrl keys elsewhere (it takes them too, app.ts pcDemo).
import type { Host } from '../host/host.ts';

export interface KeyLabels {
  /** Labels use ⌘, ⇧ and ↩ (a Mac keyboard). */
  mac: boolean;
  send: string; sendAria: string;
  make: string; makeAria: string;
  /** The whole-document note. The browser can't use Ctrl+Shift+N (a private window), so it's Shift+N there. */
  whole: string;
  zoomIn: string; zoomOut: string; zoomReset: string;
  undo: string; redo: string;
  /** null: the sidebar toggle has no key (the browser app). */
  sidebar: string | null;
  paste: string;
  enter: 'Return' | 'Enter';
  open: string;
  deleteKey: string;
}

const MAC: KeyLabels = {
  mac: true, send: '⌘↩', sendAria: 'Meta+Enter', make: '⇧⌘↩', makeAria: 'Shift+Meta+Enter', whole: '⇧⌘N',
  zoomIn: '⌘+', zoomOut: '⌘−', zoomReset: '⌘0', undo: '⌘Z', redo: '⇧⌘Z', sidebar: '⌃⌘S', paste: '⌘V', enter: 'Return',
  open: '⌘O', deleteKey: '⌫',
};
const BROWSER_MAC: KeyLabels = { ...MAC, whole: '⇧N', sidebar: null };
const BROWSER_PC: KeyLabels = {
  mac: false, send: 'Ctrl+Enter', sendAria: 'Control+Enter', make: 'Ctrl+Shift+Enter', makeAria: 'Control+Shift+Enter',
  whole: 'Shift+N', zoomIn: 'Ctrl++', zoomOut: 'Ctrl+−', zoomReset: 'Ctrl+0', undo: 'Ctrl+Z', redo: 'Ctrl+Y', sidebar: null,
  paste: 'Ctrl+V', enter: 'Enter', open: 'Ctrl+O', deleteKey: 'Backspace',
};

/** True on a Mac: navigator.userAgentData.platform, else navigator.platform. */
export function onMac(): boolean {
  const nav = globalThis.navigator as (Navigator & { userAgentData?: { platform?: string } }) | undefined;
  const p = nav?.userAgentData?.platform || nav?.platform || '';
  return /mac/i.test(p);
}

/** The labels in use. Set once by useKeys() when the app starts; the Mac's until then. */
export let keys: KeyLabels = MAC;

export function useKeys(kind: Host['kind']): KeyLabels {
  keys = kind === 'browser' ? (onMac() ? BROWSER_MAC : BROWSER_PC) : kind === 'demo' && !onMac() ? BROWSER_PC : MAC;
  return keys;
}

// The browser app's small sheets from the ⋯ menu (SPEC-2 §5.6): Where are my notes?, Keyboard shortcuts, About.
import { h } from './dom.ts';
import { icon, markIcon } from './icons.ts';
import { BROWSER, COPY } from './copy.ts';
import { keys } from './keys.ts';
import { openSheet } from './overlay.ts';

/** The site's pages, relative to the app (…/heresay/app/ → …/heresay/). */
export const SITE = { home: '../', demo: '../demo/', windows: '../windows/', licences: '../licenses/', privacy: '../#privacy' } as const;

/** A link to the site, in a new tab: the review or the start screen stays as it is. */
export function ext(href: string, text: string, cls = ''): HTMLAnchorElement {
  return h('a', { href, target: '_blank', rel: 'noopener noreferrer', class: cls || null }, text);
}

/** "Your notes are in my-project › grants › review.heresay, next to the PDF." [Copy path]. A page can't show a folder
 *  in File Explorer, so it gives the path inside the allowed folder. */
export function whereSheet(folderPath: string, copy: (text: string) => Promise<void>): void {
  openSheet({
    label: BROWSER.menuWhere, narrow: true, initialFocus: '.btn.primary',
    build: (sheet, close) => {
      const parts = folderPath.split('/').filter(Boolean);
      const copyBtn = h('button.btn', { type: 'button', 'data-testid': 'copy-path' }, icon('copy', 'sm'), BROWSER.copyPath);
      copyBtn.addEventListener('click', () => void copy(parts.join('/')));
      sheet.append(
        h('div.sheet-h', null, h('div.big-icon', null, icon('folder')), h('h2', null, BROWSER.menuWhere),
          h('p', { 'data-testid': 'where-notes' }, BROWSER.whereNotes(parts))),
        h('div.sheet-f', null, h('span.grow'), copyBtn, h('button.btn.primary', { type: 'button', onclick: close }, COPY.done)));
    },
  });
}

/** The keys in this browser (SPEC-2 §6.3). */
export function shortcutsSheet(): void {
  const k = keys;
  const shift = k.mac ? '⇧' : 'Shift+';
  const alt = k.mac ? '⌥' : 'Alt';
  const rows: [string, string][] = [
    ['Send to agent', k.send],
    ['Make next version', k.make],
    ['Note on the whole document', k.whole],
    ['Save the note you’re recording or typing', k.mac ? '↩' : 'Enter'],
    ['Cancel', 'Esc'],
    ['Next and previous item that needs you', 'J  K'],
    ['Accept or reject the selected change', 'A  R'],
    ['Accept all or reject all', `${shift}A  ${shift}R`],
    ['Record again, or reply by voice', 'V'],
    ['Play the recording', 'P'],
    ['Delete the selected note', k.deleteKey],
    ['Undo', k.undo],
    ['Redo', k.mac ? k.redo : `Ctrl+Shift+Z or ${k.redo}`],
    ['Zoom out, zoom in, actual size', `${k.zoomOut}  ${k.zoomIn}  ${k.zoomReset}`],
    ['Hide the red ink while held', alt],
    ['Open a PDF (start screen)', k.open],
  ];
  openSheet({
    label: BROWSER.menuKeys, initialFocus: '.btn.primary',
    build: (sheet, close) => {
      const table = h('table.keys-table', null,
        h('tbody', null, rows.map(([what, key]) => h('tr', null, h('th', { scope: 'row' }, what),
          h('td', null, key.split('  ').map((x) => h('kbd', null, x)))))));
      sheet.append(
        h('div.sheet-h', null, h('h2', null, BROWSER.menuKeys)),
        h('div.sheet-b', null, table),
        h('div.sheet-f', null, h('span.grow'), h('button.btn.primary', { type: 'button', onclick: close }, COPY.done)));
    },
  });
}

export function aboutSheet(version: string): void {
  openSheet({
    label: BROWSER.menuAbout, narrow: true, initialFocus: '.btn.primary',
    build: (sheet, close) => {
      sheet.append(
        h('div.sheet-h.about', null, markIcon(56), h('h2', null, 'Heresay'), h('p', { 'data-testid': 'about-version' }, `Version ${version}`),
          h('p', null, BROWSER.tagline)),
        h('div.sheet-b', null, h('p.fine-print', null, BROWSER.footer)),
        h('div.sheet-f', null,
          h('span.about-links', null, ext(SITE.home, 'Website'), ' · ', ext(SITE.licences, BROWSER.licences), ' · ', ext(SITE.privacy, BROWSER.privacy)),
          h('span.grow'), h('button.btn.primary', { type: 'button', onclick: close }, COPY.done)));
    },
  });
}

// The start screen (SPEC §5): shown when a window has no document. Open a PDF…, Open the sample, a drop zone, and
// "Move to Applications" when the app runs from the disk image. Dropped files are handled by the Mac app itself.
import type { Host } from '../host/host.ts';
import { h } from './dom.ts';
import { icon, markIcon } from './icons.ts';
import { COPY } from './copy.ts';

export function startScreen(host: Host, opts: { version: string; notInApps: boolean; error?: { text: string; retry: boolean }; afterOpen: () => void }): HTMLElement {
  // The Mac app either opens the PDF in a new window or loads it into this one; look again either way.
  const run = (fn: () => Promise<void>) => () => { void fn().then(opts.afterOpen, () => {}); };
  const zone = h('div.drop-zone', { 'aria-hidden': 'true' }, icon('doc'), h('span', null, COPY.dropHere));
  // The drop itself is native (the Mac app opens the file); here we only show that the window takes it.
  zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (e) => { e.preventDefault(); zone.classList.remove('over'); });
  const card = h('div.start-card', null,
    markIcon(76),
    h('h1', null, 'Heresay'),
    h('p.tagline', null, COPY.tagline));
  if (opts.error) {
    card.append(h('div.notice.error', { role: 'alert' }, icon('alert', 'lead'), h('div.msg', null, opts.error.text),
      opts.error.retry ? h('div.acts', null, h('button.btn.small', { type: 'button', onclick: run(() => host.openPanel()) }, COPY.chooseAnother)) : null));
  }
  card.append(
    h('div.actions', { style: 'margin-top:8px' },
      h('button.btn.primary', { type: 'button', 'data-testid': 'open-pdf', onclick: run(() => host.openPanel()) }, COPY.openPdf),
      h('button.btn', { type: 'button', 'data-testid': 'open-sample', onclick: run(() => host.openSample()) }, COPY.openSample)),
    zone);
  if (opts.notInApps) {
    card.append(h('div.notice.warn', { role: 'status' }, icon('alert', 'lead'), h('div.msg', null, COPY.moveToApps),
      h('div.acts', null, h('button.btn.small.primary', { type: 'button', onclick: () => void host.moveToApplications() }, COPY.moveToAppsButton))));
  }
  card.append(h('p.version', null, `Version ${opts.version}`));
  return h('main.start', { 'aria-label': 'Heresay' }, card);
}

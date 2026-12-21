// The toolbar (SPEC §4.1): file name with the round line under it, zoom, page, the agent pill and the sidebar toggle.
// The browser app adds a ⋯ menu for what lives in the Mac's menu bar (SPEC-2 §5.6).
import { h } from './dom.ts';
import { icon, markIcon } from './icons.ts';
import { BROWSER, COPY } from './copy.ts';
import { keys } from './keys.ts';

export interface ToolbarActions {
  zoomIn(): void; zoomOut(): void; zoomReset(): void;
  prevPage(): void; nextPage(): void;
  agent(): void;
  toggleSidebar(): void;
  /** The browser app's ⋯ menu, opened under its button. */
  more?(anchor: HTMLElement): void;
}

export class Toolbar {
  readonly el: HTMLElement;
  private name: HTMLElement;
  private sub: HTMLElement;
  private zoomVal: HTMLElement;
  private pageVal: HTMLElement;
  private pill: HTMLButtonElement;
  private pillLabel: HTMLElement;
  private sideBtn: HTMLButtonElement;
  private center: HTMLElement;
  private connectLabel: string;

  /** `connect`: the pill's words with no agent chosen (the browser app's "Connect your agent"). */
  constructor(act: ToolbarActions, opts: { mac: boolean; connect?: string }) {
    this.connectLabel = opts.connect ?? COPY.connectAnAgent;
    this.name = h('span.name', { 'data-testid': 'doc-name' });
    this.sub = h('span.sub', { 'data-testid': 'doc-sub' });
    this.zoomVal = h('span.val', { 'aria-live': 'off' }, '100%');
    this.pageVal = h('span.val');
    this.pillLabel = h('span.label');
    this.pill = h('button.agent-pill', { type: 'button', onclick: act.agent, 'data-testid': 'agent-pill' }, h('span.dot', { 'aria-hidden': 'true' }), this.pillLabel);
    this.sideBtn = h('button.icon-btn', { type: 'button', 'aria-label': 'Hide notes sidebar', title: keys.sidebar ? `Toggle sidebar (${keys.sidebar})` : 'Toggle sidebar', 'aria-pressed': 'true', onclick: act.toggleSidebar }, icon('sidebar'));
    this.center = h('div.tb-center', null,
      h('div.capsule.zoom', { role: 'group', 'aria-label': 'Zoom' },
        h('button.icon-btn', { type: 'button', 'aria-label': 'Zoom out', title: `Zoom out (${keys.zoomOut})`, onclick: act.zoomOut }, icon('minus')),
        h('button.val-btn', { type: 'button', 'aria-label': 'Actual size', title: `Actual size (${keys.zoomReset})`, onclick: act.zoomReset }, this.zoomVal),
        h('button.icon-btn', { type: 'button', 'aria-label': 'Zoom in', title: `Zoom in (${keys.zoomIn})`, onclick: act.zoomIn }, icon('plus'))),
      h('div.capsule', { role: 'group', 'aria-label': 'Page' },
        h('button.icon-btn', { type: 'button', 'aria-label': 'Previous page', onclick: act.prevPage }, icon('chevronLeft')),
        this.pageVal,
        h('button.icon-btn', { type: 'button', 'aria-label': 'Next page', onclick: act.nextPage }, icon('chevronRight'))));
    const title = h('div.doc-title', null, opts.mac ? null : markIcon(22), h('div.names', null, this.name, this.sub));
    const right = h('div.tb-right', null, this.pill, this.sideBtn);
    if (act.more) {
      const more = act.more;
      const btn = h('button.icon-btn.more-btn', { type: 'button', 'aria-label': BROWSER.more, title: BROWSER.more, 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'data-testid': 'more' }, icon('more'));
      btn.addEventListener('click', () => more(btn));
      right.append(btn);
    }
    this.el = h('header.toolbar', { role: 'toolbar', 'aria-label': 'Document' }, title, this.center, right);
  }

  setTitle(name: string, sub: string, error = false): void {
    if (this.name.textContent !== name) { this.name.textContent = name; this.name.title = name; }
    this.sub.textContent = sub;
    this.sub.classList.toggle('error', error);
  }

  setZoom(z: number): void { this.zoomVal.textContent = `${Math.round(z * 100)}%`; }

  setPage(page: number, count: number): void {
    this.pageVal.replaceChildren(String(page), h('span.of', null, ` of ${count}`));
    this.pageVal.setAttribute('aria-label', `Page ${page} of ${count}`);
  }

  setAgent(name: string | null, state: 'none' | 'connected' | 'waiting' | 'static'): void {
    this.pillLabel.textContent = name ?? this.connectLabel;
    this.pill.className = `agent-pill ${state}`;
    this.pill.setAttribute('aria-label', name ? `Agent: ${name}${state === 'waiting' ? ', working' : ''}. ${this.connectLabel}.` : this.connectLabel);
    if (state === 'static') this.pill.tabIndex = -1;
  }

  setSidebar(shown: boolean): void {
    this.sideBtn.setAttribute('aria-pressed', String(shown));
    this.sideBtn.setAttribute('aria-label', shown ? 'Hide notes sidebar' : 'Show notes sidebar');
  }

  setDocControls(on: boolean): void { this.center.hidden = !on; }
}

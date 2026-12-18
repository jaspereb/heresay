// The toolbar (SPEC §4.1): file name with the round line under it, zoom, page, the agent pill and the sidebar toggle.
import { h } from './dom.ts';
import { icon, markIcon } from './icons.ts';
import { COPY } from './copy.ts';

export interface ToolbarActions {
  zoomIn(): void; zoomOut(): void; zoomReset(): void;
  prevPage(): void; nextPage(): void;
  agent(): void;
  toggleSidebar(): void;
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

  constructor(act: ToolbarActions, opts: { mac: boolean }) {
    this.name = h('span.name', { 'data-testid': 'doc-name' });
    this.sub = h('span.sub', { 'data-testid': 'doc-sub' });
    this.zoomVal = h('span.val', { 'aria-live': 'off' }, '100%');
    this.pageVal = h('span.val');
    this.pillLabel = h('span.label');
    this.pill = h('button.agent-pill', { type: 'button', onclick: act.agent, 'data-testid': 'agent-pill' }, h('span.dot', { 'aria-hidden': 'true' }), this.pillLabel);
    this.sideBtn = h('button.icon-btn', { type: 'button', 'aria-label': 'Hide notes sidebar', title: 'Toggle sidebar (⌃⌘S)', 'aria-pressed': 'true', onclick: act.toggleSidebar }, icon('sidebar'));
    this.center = h('div.tb-center', null,
      h('div.capsule.zoom', { role: 'group', 'aria-label': 'Zoom' },
        h('button.icon-btn', { type: 'button', 'aria-label': 'Zoom out', title: 'Zoom out (⌘−)', onclick: act.zoomOut }, icon('minus')),
        h('button.val-btn', { type: 'button', 'aria-label': 'Actual size', title: 'Actual size (⌘0)', onclick: act.zoomReset }, this.zoomVal),
        h('button.icon-btn', { type: 'button', 'aria-label': 'Zoom in', title: 'Zoom in (⌘+)', onclick: act.zoomIn }, icon('plus'))),
      h('div.capsule', { role: 'group', 'aria-label': 'Page' },
        h('button.icon-btn', { type: 'button', 'aria-label': 'Previous page', onclick: act.prevPage }, icon('chevronLeft')),
        this.pageVal,
        h('button.icon-btn', { type: 'button', 'aria-label': 'Next page', onclick: act.nextPage }, icon('chevronRight'))));
    const title = h('div.doc-title', null, opts.mac ? null : markIcon(22), h('div.names', null, this.name, this.sub));
    this.el = h('header.toolbar', { role: 'toolbar', 'aria-label': 'Document' }, title, this.center, h('div.tb-right', null, this.pill, this.sideBtn));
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
    this.pillLabel.textContent = name ?? COPY.connectAnAgent;
    this.pill.className = `agent-pill ${state}`;
    this.pill.setAttribute('aria-label', name ? `Agent: ${name}${state === 'waiting' ? ', working' : ''}. Connect an agent.` : COPY.connectAnAgent);
    if (state === 'static') this.pill.tabIndex = -1;
  }

  setSidebar(shown: boolean): void {
    this.sideBtn.setAttribute('aria-pressed', String(shown));
    this.sideBtn.setAttribute('aria-label', shown ? 'Hide notes sidebar' : 'Show notes sidebar');
  }

  setDocControls(on: boolean): void { this.center.hidden = !on; }
}

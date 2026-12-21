// The browser app around the review (SPEC-2 §4.1–§4.8, §4.18–§4.20, §5.1–§5.5): the unsupported and framed screens, the
// start screen (open, sample, drop, recent, install, update), and the steps before a review opens: the folder sheet,
// the blocked-folder sheet, the allow card, "already open" and "can't find". Everything goes through host.browser
// (BrowserFiles); the browser's own pickers and prompts appear only inside the user's clicks.
import type { BrowserFiles, Hello, Host, Opening, OpenNeed, RecentReview, Session } from '../host/host.ts';
import { PdfError } from '../pdf/viewer.ts';
import { h } from './dom.ts';
import { icon, markIcon } from './icons.ts';
import { BROWSER, COPY, openedAgo } from './copy.ts';
import { keys } from './keys.ts';
import { announce } from './feedback.ts';
import { openSheet, sheetOpen } from './overlay.ts';
import { ReviewApp } from './app.ts';
import { ext, SITE } from './browser-sheets.ts';

const DOWNLOAD_MAC = 'https://github.com/jaspereb/heresay/releases/latest/download/Heresay.dmg';

const ready = () => { document.documentElement.dataset.state = 'ready'; };

/** The screen for a page inside another site's frame: nothing is touched (SPEC-2 §4.2, ARCH-2 §13.1). */
export function framedScreen(): HTMLElement {
  return h('main.start', { 'aria-label': 'Heresay' }, h('div.start-card', null,
    markIcon(64),
    h('p.tagline', { style: 'margin:12px 0 14px' }, BROWSER.framed),
    h('div.actions', null, ext('./', BROWSER.openHeresay, 'btn primary'))));
}

/** Firefox, Safari, phones (SPEC-2 §5.2), with this page's address to open in Edge or Chrome. */
export function unsupportedScreen(mac: boolean): HTMLElement {
  const address = location.origin + location.pathname;
  const field = h('input.copy-field', { type: 'text', readonly: true, 'aria-label': 'Heresay’s address', 'data-testid': 'app-address', spellcheck: 'false' });
  field.value = address;
  field.addEventListener('focus', () => field.select());
  const copy = h('button.btn', { type: 'button', 'data-testid': 'copy-link' }, BROWSER.copyLink);
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(address);
      copy.textContent = BROWSER.linkCopied;
      announce(BROWSER.linkCopied);
      setTimeout(() => { copy.textContent = BROWSER.copyLink; }, 1500);
    } catch {
      // The browser said no: select it, for Ctrl+C.
      field.focus();
      field.select();
    }
  });
  return h('main.start', { 'aria-labelledby': 'unsupported-title' }, h('div.start-card', null,
    markIcon(64),
    h('h1#unsupported-title.unsupported', null, BROWSER.unsupportedTitle),
    h('p.tagline', null, BROWSER.unsupportedBody),
    h('div.actions', null,
      h('a.btn.primary', { href: SITE.demo }, BROWSER.tryDemo),
      mac ? h('a.btn', { href: DOWNLOAD_MAC }, BROWSER.downloadMac) : null,
      h('a.btn', { href: SITE.windows }, BROWSER.howToInstall)),
    h('div.open-in', null, h('p', null, BROWSER.openThisIn), h('div.row', null, field, copy))));
}

/** Runs the browser app in this page: a review when the address names one the browser lets Heresay open, else the
 *  start screen. */
export async function startBrowserApp(host: Host, files: BrowserFiles, hello: Hello, root: HTMLElement): Promise<void> {
  const support = files.support();
  if (support.framed) { root.replaceChildren(framedScreen()); ready(); return; }
  if (!support.ok) {
    console.info('Heresay: this browser lacks', support.missing.join(', '));
    root.replaceChildren(unsupportedScreen(support.mac));
    ready();
    return;
  }

  let app: ReviewApp | null = null;
  let start: StartScreen | null = null;
  let updateWaiting = false;
  const launched: Opening[] = [];

  const showStart = (opts: { error?: string; opening?: Opening; need?: OpenNeed } = {}) => {
    start?.destroy();
    start = new StartScreen(files, { version: hello.version, error: opts.error, update: updateWaiting });
    root.replaceChildren(start.el);
    ready();
    if (opts.opening) void start.go(opts.opening, opts.need);
    for (const o of launched.splice(0)) void start.go(o);
    void start.current();
  };

  /** A PDF dropped on (or launched into) an open review: open it here, after saving. */
  const openOther = async (o: Opening) => {
    if (!app) { void start?.go(o); return; }
    await app.flush().catch(() => {});
    const need = await files.needs(o);
    if (need === 'open') { files.open(o); return; }
    app.destroy();
    app = null;
    history.replaceState(null, '', './');
    showStart({ opening: o, need });
  };

  files.onUpdate(() => { updateWaiting = true; start?.showUpdate(); app?.showUpdate(); });
  files.onLaunch((o) => { if (app) void openOther(o); else if (start) void start.go(o); else launched.push(o); });

  const session: Session | null = await host.session().catch(() => null);
  if (!session) { showStart(); return; }
  try {
    app = await ReviewApp.open(host, hello, session, root, { openOther: (o) => void openOther(o), update: updateWaiting });
    // An update that arrived while the review was loading.
    if (updateWaiting) app.showUpdate();
  } catch (e) {
    showStart({ error: e instanceof PdfError && e.code === 'too-large' ? COPY.tooLarge : COPY.cantOpen(session.pdfName) });
    document.documentElement.dataset.state = 'error';
  }
}

/** The start screen (SPEC-2 §5.1). */
class StartScreen {
  readonly el: HTMLElement;
  private files: BrowserFiles;
  private notices: HTMLElement;
  private allowList: HTMLElement;
  private recentBox: HTMLElement;
  private installBox: HTMLElement;
  private zone: HTMLElement;
  private cards = new Map<string, { opening: Opening; el: HTMLElement }>();
  private offs: (() => void)[] = [];
  private installed: boolean;

  constructor(files: BrowserFiles, opts: { version: string; error?: string; update: boolean }) {
    this.files = files;
    const support = files.support();
    this.installed = support.installed;
    this.notices = h('div.start-notices');
    this.allowList = h('div.allow-list');
    this.recentBox = h('section.recent', { 'aria-labelledby': 'recent-title', hidden: true });
    this.installBox = h('div.install-box');
    this.zone = h('div.drop-zone', { 'aria-hidden': 'true' }, icon('doc'), h('span', null, BROWSER.dropHere));
    const card = h('div.start-card.browser', null,
      markIcon(76),
      h('h1', null, 'Heresay'),
      h('p.tagline', null, BROWSER.tagline),
      this.notices,
      this.allowList,
      h('div.actions', null,
        h('button.btn.primary', { type: 'button', 'data-testid': 'open-pdf', 'aria-keyshortcuts': keys.mac ? 'Meta+O' : 'Control+O', title: `${COPY.openPdf} (${keys.open})`, onclick: () => void this.pick() }, COPY.openPdf),
        h('button.btn', { type: 'button', 'data-testid': 'open-sample', onclick: () => this.sampleSheet() }, COPY.openSample)),
      this.zone,
      this.installBox,
      this.recentBox,
      h('footer.start-foot', null,
        h('p', null, BROWSER.footer),
        h('p.links', null, h('span', null, `Version ${opts.version}`), ' · ', ext(SITE.licences, BROWSER.licences), ' · ', ext(SITE.privacy, BROWSER.privacy))));
    this.el = h('main.start.browser', { 'aria-label': 'Heresay' }, card);
    if (!support.tested) this.notices.append(h('p.other-browser', { role: 'note' }, BROWSER.otherBrowser));
    if (opts.error) this.notice('error', opts.error, 'error', [{ label: COPY.chooseAnother, run: () => void this.pick() }]);
    if (opts.update) this.showUpdate();
    this.wireDrop();
    this.wireKeys();
    this.offs.push(files.onInstallable((yes) => this.renderInstall(yes)));
    void this.renderRecent();
  }

  destroy(): void {
    for (const off of this.offs) off();
    this.offs = [];
  }

  // ---------------------------------------------------------------- opening

  /** The review the page address named that session() couldn't open (a reload after a restart, a busy review…). */
  async current(): Promise<void> {
    const c = await this.files.current().catch(() => null);
    if (c) await this.go(c.opening, c.need);
  }

  private async pick(): Promise<void> {
    let o: Opening | null;
    try { o = await this.files.pickPdf(); } catch { o = null; }
    if (o) await this.go(o);
  }

  /** Takes an opening to its review, through whatever it needs first. */
  async go(o: Opening, known?: OpenNeed): Promise<void> {
    let need: OpenNeed;
    try { need = known ?? await this.files.needs(o); } catch { need = 'missing'; }
    switch (need) {
      case 'open': this.files.open(o); return;
      case 'allow': this.allowCard(o); return;
      case 'folder': folderSheet(this.files, o, () => void this.pick()); return;
      case 'missing': this.missing(o); return;
      case 'busy': this.busy(); return;
    }
  }

  // ---------------------------------------------------------------- notices on the card

  private notice(key: string, text: string, tone: 'info' | 'warn' | 'error' | 'ready', actions: { label: string; run: () => void; primary?: boolean }[] = []): HTMLElement {
    this.notices.querySelector(`[data-notice="${key}"]`)?.remove();
    const el = h(`div.notice.${tone}`, { role: tone === 'error' ? 'alert' : 'status', 'data-notice': key },
      icon(tone === 'error' || tone === 'warn' ? 'alert' : tone === 'ready' ? 'refresh' : 'info', 'lead'),
      h('div.msg', null, text));
    if (actions.length) el.append(h('div.acts', null, actions.map((a) => h(`button.btn.small${a.primary ? '.primary' : ''}`, { type: 'button', onclick: a.run }, a.label))));
    this.notices.append(el);
    return el;
  }

  showUpdate(): void {
    this.notice('update', BROWSER.update, 'ready', [{ label: BROWSER.reload, primary: true, run: () => this.files.applyUpdate() }]);
  }

  private busy(): void {
    const canClose = window.opener !== null || history.length <= 1;
    this.notice('busy', BROWSER.busy, 'warn', canClose ? [{ label: BROWSER.closeWindow, run: () => window.close() }] : []);
  }

  private missing(o: Opening): void {
    const row = this.recentBox.querySelector<HTMLElement>(`[data-key="${o.key}"]`);
    if (row) { this.markMissing(row, o); return; }
    const el = this.notice(`missing-${o.key}`, BROWSER.missing(o.pdfName), 'warn', [
      { label: COPY.openPdf, run: () => void this.pick() },
      { label: BROWSER.remove, run: () => { void this.files.forget(o.key); el.remove(); } }]);
  }

  // ---------------------------------------------------------------- the allow card (§5.5)

  private allowCard(o: Opening): void {
    const folder = o.where[0] ?? o.pdfName;
    this.cards.get(folder)?.el.remove();
    const back = document.activeElement as HTMLElement | null;
    const allowBtn = h('button.btn.small.primary', { type: 'button' }, BROWSER.allow);
    const close = () => {
      el.remove();
      if (this.cards.get(folder)?.el === el) this.cards.delete(folder);
      if (el.contains(document.activeElement) || document.activeElement === document.body) {
        (back?.isConnected ? back : this.el.querySelector<HTMLElement>('[data-testid="open-pdf"]'))?.focus();
      }
    };
    allowBtn.addEventListener('click', async () => {
      const r = await this.files.allow(o).catch(() => 'denied' as const);
      if (r === 'open') { announce(BROWSER.folderAllowed); close(); this.files.open(o); }
    });
    const el = h('div.allow-card', { role: 'group', 'aria-label': BROWSER.allowCard(folder), 'data-testid': 'allow-card' },
      icon('folder', 'lead'),
      h('div.msg', null, h('div', null, ...keepWhole(BROWSER.allowCard(folder), `"${folder}"`)), this.installed ? null : h('div.hint', null, BROWSER.allowHint)),
      h('div.acts', null, allowBtn, h('button.btn.small', { type: 'button', onclick: close }, COPY.notNow)));
    el.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } });
    this.cards.set(folder, { opening: o, el });
    this.allowList.prepend(el);
    requestAnimationFrame(() => allowBtn.focus());
  }

  // ---------------------------------------------------------------- recent (§4.6)

  private async renderRecent(): Promise<void> {
    let list: RecentReview[];
    try { list = await this.files.recent(); } catch { list = []; }
    const now = Date.now();
    const ul = h('ul.recent-list', { 'aria-labelledby': 'recent-title' });
    for (const r of list) {
      const open = h('button.recent-open', { type: 'button' },
        icon('doc'),
        h('span.recent-text', null,
          h('span.recent-name', null, r.pdfName),
          h('span.recent-where', null, r.where.join(' › '))),
        h('span.recent-when', null, openedAgo(r.lastOpened, now)));
      const x = h('button.icon-btn.recent-x', { type: 'button', 'aria-label': `${BROWSER.removeFromList}: ${r.pdfName}`, title: BROWSER.removeFromList }, icon('x', 'sm'));
      const li = h('li.recent-row', { 'data-key': r.key }, h('div.recent-line', null, open, x));
      open.addEventListener('click', () => void this.openRow(r, li));
      x.addEventListener('click', () => void this.forgetRow(r, li));
      if (r.state === 'missing') this.markMissing(li, r);
      ul.append(li);
    }
    this.recentBox.replaceChildren(h('h2#recent-title', null, BROWSER.recent), ul);
    this.recentBox.hidden = list.length === 0;
  }

  private async openRow(r: RecentReview, li: HTMLElement): Promise<void> {
    if (li.classList.contains('missing')) return;
    // The browser asks again after a restart: ask now, inside this click.
    if (r.state === 'allow') {
      const res = await this.files.allow(r).catch(() => 'denied' as const);
      if (res === 'open') { announce(BROWSER.folderAllowed); this.files.open(r); }
      return;
    }
    const o = await this.files.openRecent(r.key).catch(() => null);
    if (!o) { li.remove(); return; }
    const need = await this.files.needs(o).catch(() => 'missing' as const);
    if (need === 'allow') {
      const res = await this.files.allow(o).catch(() => 'denied' as const);
      if (res === 'open') { announce(BROWSER.folderAllowed); this.files.open(o); }
      return;
    }
    await this.go(o, need);
  }

  private async forgetRow(r: Opening, li: HTMLElement): Promise<void> {
    const next = (li.nextElementSibling ?? li.previousElementSibling)?.querySelector<HTMLElement>('.recent-open');
    await this.files.forget(r.key).catch(() => {});
    li.remove();
    announce(`${r.pdfName} removed from the list`);
    if (!this.recentBox.querySelector('.recent-row')) { this.recentBox.hidden = true; this.el.querySelector<HTMLElement>('[data-testid="open-pdf"]')?.focus(); }
    else next?.focus();
  }

  private markMissing(li: HTMLElement, o: Opening): void {
    if (li.classList.contains('missing')) return;
    li.classList.add('missing');
    li.querySelector('.recent-open')?.setAttribute('aria-disabled', 'true');
    // [Remove] says the same as ✕, so ✕ goes while it shows.
    li.querySelector<HTMLElement>('.recent-x')?.setAttribute('hidden', '');
    li.append(h('div.recent-missing', { role: 'status' }, icon('alert', 'xs'), h('span', null, BROWSER.missing(o.pdfName)),
      h('span.acts', null,
        h('button.btn.small', { type: 'button', onclick: () => void this.pick() }, COPY.openPdf),
        h('button.btn.small', { type: 'button', onclick: () => void this.forgetRow(o, li) }, BROWSER.remove))));
  }

  // ---------------------------------------------------------------- install (§4.3)

  private renderInstall(yes: boolean): void {
    if (this.installBox.dataset.done) return;
    if (!yes) { this.installBox.replaceChildren(); return; }
    const btn = h('button.btn', { type: 'button', 'data-testid': 'install' }, icon('plus', 'sm'), BROWSER.install);
    btn.addEventListener('click', async () => {
      const r = await this.files.install().catch(() => 'unavailable' as const);
      if (r === 'accepted') this.markInstalled();
    });
    this.installBox.replaceChildren(btn, h('p.install-line', null, BROWSER.installLine));
  }

  private markInstalled(): void {
    this.installBox.dataset.done = '1';
    this.installed = true;
    this.installBox.replaceChildren(h('p.install-line.done', { role: 'status' }, icon('check', 'sm'), BROWSER.installed));
  }

  // ---------------------------------------------------------------- the sample (§4.19)

  private sampleSheet(): void {
    openSheet({
      label: BROWSER.sampleTitle, narrow: true, initialFocus: '.btn.primary',
      build: (sheet, close) => {
        const choose = h('button.btn.primary', { type: 'button' }, BROWSER.chooseFolder);
        choose.addEventListener('click', async () => {
          const o = await this.files.sample().catch(() => null);
          if (!o) return;
          close();
          await this.go(o);
        });
        sheet.append(
          h('div.sheet-h', null, h('div.big-icon', null, icon('doc')), h('h2', null, BROWSER.sampleTitle), h('p', null, BROWSER.sampleBody)),
          h('div.sheet-f', null, h('span.grow'), h('button.btn', { type: 'button', onclick: close }, BROWSER.cancel), choose));
      },
    });
  }

  // ---------------------------------------------------------------- drop and keys

  private wireDrop(): void {
    let depth = 0;
    const onEnter = (e: DragEvent) => { if (!hasFiles(e)) return; e.preventDefault(); depth++; this.zone.classList.add('over'); };
    const onLeave = () => { depth = Math.max(0, depth - 1); if (!depth) this.zone.classList.remove('over'); };
    const onOver = (e: DragEvent) => { if (!hasFiles(e)) return; e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      this.zone.classList.remove('over');
      if (!this.el.isConnected || sheetOpen() || !e.dataTransfer) return;
      // The items are only readable during the event: hand them over before any await.
      const got = this.files.dropped(e.dataTransfer.items);
      void got.then((o) => { if (o) void this.go(o); }, () => {});
    };
    document.addEventListener('dragenter', onEnter);
    document.addEventListener('dragleave', onLeave);
    document.addEventListener('dragover', onOver);
    document.addEventListener('drop', onDrop);
    this.offs.push(() => {
      document.removeEventListener('dragenter', onEnter);
      document.removeEventListener('dragleave', onLeave);
      document.removeEventListener('dragover', onOver);
      document.removeEventListener('drop', onDrop);
    });
  }

  private wireKeys(): void {
    const onKey = (e: KeyboardEvent) => {
      if (!this.el.isConnected || sheetOpen() || e.defaultPrevented) return;
      const mod = keys.mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'o') { e.preventDefault(); void this.pick(); }
    };
    document.addEventListener('keydown', onKey);
    this.offs.push(() => document.removeEventListener('keydown', onKey));
  }
}

function hasFiles(e: DragEvent): boolean {
  return !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
}

/** The folder sheet (§5.3), which becomes the not-inside, edit-refused or blocked-folder sheet (§4.7, §5.4) as the
 *  picker answers. Opens the review once a folder that holds the PDF is allowed. */
export function folderSheet(files: BrowserFiles, o: Opening, openPdf: () => void): void {
  openSheet({
    label: BROWSER.folderTitle, narrow: true, initialFocus: '.btn.primary',
    build: (sheet, close) => {
      const title = h('h2#folder-title', null, BROWSER.folderTitle);
      const body = h('p#folder-body', null, BROWSER.folderBody(o.pdfName));
      const small = h('p.fine-print', null, BROWSER.folderSmall);
      const choose = h('button.btn.primary', { type: 'button', 'data-testid': 'choose-folder' }, BROWSER.chooseFolder);
      const openOther = h('button.btn', { type: 'button', hidden: true, onclick: () => { close(); openPdf(); } }, COPY.openPdf);
      sheet.setAttribute('aria-labelledby', 'folder-title');
      sheet.setAttribute('aria-describedby', 'folder-body');
      sheet.removeAttribute('aria-label');
      const show = (mode: 'first' | 'not-inside' | 'read-only' | 'blocked') => {
        title.textContent = mode === 'blocked' ? BROWSER.blockedTitle : BROWSER.folderTitle;
        body.textContent = mode === 'blocked' ? BROWSER.blockedBody(o.pdfName) : mode === 'not-inside' ? BROWSER.notInside(o.pdfName)
          : mode === 'read-only' ? BROWSER.readOnly : BROWSER.folderBody(o.pdfName);
        sheet.dataset.mode = mode;
        small.hidden = mode === 'blocked';
        openOther.hidden = mode !== 'blocked';
        if (mode !== 'first') announce(`${mode === 'blocked' ? `${BROWSER.blockedTitle} ` : ''}${body.textContent}`);
      };
      let busy = false;
      choose.addEventListener('click', async () => {
        if (busy) return;
        busy = true;
        try {
          const r = await files.chooseFolder(o).catch(() => 'cancelled' as const);
          if (r === 'open') { announce(BROWSER.folderAllowed); close(); files.open(o); return; }
          show(r === 'cancelled' ? 'blocked' : r);
          choose.focus();
        } finally { busy = false; }
      });
      sheet.append(
        h('div.sheet-h', null, h('div.big-icon', null, icon('folder')), title, body),
        h('div.sheet-b', null, small),
        h('div.sheet-f', null, h('span.grow'), h('button.btn', { type: 'button', onclick: close }, BROWSER.cancel), openOther, choose));
      show('first');
    },
  });
}

/** `text` with `part` in a span that doesn't wrap (a folder name such as "my-project" breaks at its hyphen otherwise). */
function keepWhole(text: string, part: string): (string | HTMLElement)[] {
  const i = text.indexOf(part);
  return i < 0 ? [text] : [text.slice(0, i), h('span.nowrap', null, part), text.slice(i + part.length)];
}

// esbuild entry for the browser demo (dist/site/demo/app.js). Carries no bridge code.
// Around the shared UI it adds what only the demo has (SPEC §10): the strip saying what this is, the end card after
// Start round 2, and a screenshot instead of the app on phones.
import { startApp } from './main.ts';
import { createDemoHost } from './host/demo.ts';
import { onMac } from './ui/keys.ts';

const DOWNLOAD = 'https://github.com/jaspereb/heresay/releases/latest/download/Heresay.dmg';
/** The browser app sits beside the demo on the site (dist/site/app/), so a relative link works wherever it's served. */
const APP = '../app/';

type Attrs = Record<string, string>;
function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  e.append(...kids);
  return e;
}

// Styles for the demo's own pieces. The demo's CSP allows inline styles; the app's own look is in app.css.
const CSS = `
body.demo { display: flex; flex-direction: column; }
body.demo > #app { flex: 1 1 auto; min-height: 0; height: auto; }
.demo-strip { flex: none; display: flex; align-items: center; gap: 16px; height: 30px; padding: 0 14px;
  background: #1D1D1F; color: rgba(255,255,255,.82); font: 12px/16px var(--font, -apple-system, BlinkMacSystemFont, system-ui, sans-serif); }
.demo-strip a { color: #FFFFFF; text-decoration: none; }
.demo-strip a:hover { text-decoration: underline; }
.demo-strip a:focus-visible, .demo-end a:focus-visible, .demo-end button:focus-visible, .demo-phone a:focus-visible, .demo-phone button:focus-visible { outline: 3px solid rgba(90,161,255,.7); outline-offset: 2px; border-radius: 4px; }
.demo-strip .mark { font-weight: 600; letter-spacing: -.01em; font-size: 13px; }
.demo-strip .mark::after { content: "."; color: #FF5B4D; }
.demo-strip .what { flex: 1; text-align: center; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
@media (prefers-color-scheme: dark) { .demo-strip { background: #000000; border-bottom: 1px solid rgba(255,255,255,.09); } }
@media (max-width: 640px) { .demo-strip { height: auto; padding: 7px 14px; gap: 12px; } .demo-strip .what { white-space: normal; text-align: left; } }
.demo-end { position: fixed; left: 20px; bottom: 84px; z-index: 50; width: 380px; max-width: calc(100vw - 40px);
  background: var(--card, #FFFFFF); color: var(--text, #1D1D1F); border-radius: 14px; padding: 18px 18px 16px;
  box-shadow: var(--shadow-sheet, 0 0 0 .5px rgba(0,0,0,.14), 0 30px 80px rgba(0,0,0,.25));
  font: 13px/18px var(--font, -apple-system, BlinkMacSystemFont, system-ui, sans-serif);
  opacity: 0; transform: translateY(8px); transition: opacity 260ms, transform 260ms; }
.demo-end.shown { opacity: 1; transform: none; }
.demo-end h2 { font-size: 17px; line-height: 22px; font-weight: 600; margin: 0 28px 6px 0; }
.demo-end p { margin: 0 0 14px; color: var(--text-secondary, #6E6E73); }
.demo-end .row { display: flex; flex-wrap: wrap; gap: 8px; }
.demo-end .row a { flex: 1 1 auto; display: inline-flex; align-items: center; justify-content: center; height: 32px; padding: 0 14px;
  border-radius: 8px; font-weight: 600; text-decoration: none; white-space: nowrap; }
.demo-end .primary { background: var(--blue, #0B63CE); color: #FFFFFF; }
.demo-end .secondary { background: var(--fill-strong, rgba(0,0,0,.08)); color: var(--text, #1D1D1F); }
.demo-end .close { position: absolute; top: 10px; right: 10px; width: 24px; height: 24px; border-radius: 12px; display: grid;
  place-items: center; color: var(--text-secondary, #6E6E73); font-size: 16px; line-height: 1; }
.demo-end .close:hover { background: var(--hover, rgba(0,0,0,.04)); }
@media (prefers-reduced-motion: reduce) { .demo-end { transition: opacity 100ms; transform: none; } }
.demo-phone { height: 100%; overflow: auto; display: flex; flex-direction: column; align-items: center; gap: 18px;
  padding: 40px 24px 48px; text-align: center; background: var(--sidebar, #F7F7F8);
  font: 16px/22px var(--font, -apple-system, BlinkMacSystemFont, system-ui, sans-serif); }
.demo-phone h1 { font-size: 26px; line-height: 32px; margin: 0; letter-spacing: -.02em; }
.demo-phone p { margin: 0; color: var(--text-secondary, #6E6E73); max-width: 26em; }
.demo-phone img { width: 100%; max-width: 560px; height: auto; border-radius: 10px;
  box-shadow: 0 0 0 .5px rgba(0,0,0,.12), 0 10px 30px rgba(0,0,0,.14); }
.demo-phone a.go { display: inline-flex; align-items: center; height: 44px; padding: 0 22px; border-radius: 22px;
  background: var(--blue, #0B63CE); color: #FFFFFF; font-weight: 600; text-decoration: none; }
.demo-phone .anyway { color: var(--blue-text, #0B63CE); font: inherit; font-size: 15px; background: none; border: 0; padding: 6px; cursor: pointer; }
`;

function addStyles(): void {
  document.head.append(el('style', {}, CSS));
  document.body.classList.add('demo');
}

/** Windows and Linux visitors also get the browser app, and its help rather than the Mac's (SPEC-2 §8). */
const PC = !onMac();

function strip(): HTMLElement {
  return el('div', { class: 'demo-strip', role: 'note', 'aria-label': 'About this demo' },
    el('a', { class: 'mark', href: '../', 'aria-label': 'Heresay home' }, 'heresay'),
    el('span', { class: 'what' }, 'Demo · The agent is a script, not AI · Nothing you do leaves this tab'),
    ...(PC ? [el('a', { href: APP }, 'Open in Edge or Chrome')] : []),
    el('a', { href: DOWNLOAD }, 'Download for Mac'));
}

/** Shown once round 2 has started: the loop is done, so here is what to do next. */
function endCard(): void {
  if (document.querySelector('.demo-end')) return;
  const close = el('button', { class: 'close', type: 'button', 'aria-label': 'Close' }, '×');
  const card = el('section', { class: 'demo-end', 'aria-labelledby': 'demo-end-title' },
    close,
    el('h2', { id: 'demo-end-title' }, 'That’s the whole loop.'),
    el('p', {}, 'In the app you speak your notes, and your own agent replies: Claude, Codex or any agent that reads files.'),
    el('div', { class: 'row' },
      ...(PC
        ? [el('a', { class: 'primary', href: APP }, 'Open in Edge or Chrome'), el('a', { class: 'primary', href: DOWNLOAD }, 'Download for Mac')]
        : [el('a', { class: 'primary', href: DOWNLOAD }, 'Download for Mac'), el('a', { class: 'primary', href: APP }, 'Open in Edge or Chrome')]),
      el('a', { class: 'secondary', href: PC ? '../windows/#connect' : '../install/#connect' }, 'Connect your agent')));
  close.addEventListener('click', () => card.remove());
  // Let the Check list land first.
  setTimeout(() => {
    document.body.append(card);
    requestAnimationFrame(() => requestAnimationFrame(() => card.classList.add('shown')));
  }, 1200);
}

function phone(root: HTMLElement, start: () => void): void {
  const anyway = el('button', { class: 'anyway', type: 'button' }, 'Try it anyway');
  anyway.addEventListener('click', start);
  const pic = el('picture', {},
    el('source', { srcset: '../assets/hero-dark.jpg', media: '(prefers-color-scheme: dark)' }),
    el('img', { src: '../assets/hero-light.jpg', width: '1280', height: '800',
      alt: 'Heresay with the sample grant application: a pin on a date, the agent’s correction in red, and the notes beside the page.' }));
  root.replaceChildren(el('div', { class: 'demo-phone' },
    el('h1', {}, 'Heresay’s demo needs a bigger screen'),
    pic,
    el('p', {}, 'Open on a computer to try it.'),
    el('a', { class: 'go', href: '../' }, 'About Heresay'),
    anyway));
  document.documentElement.dataset.state = 'ready';
}

function main(): void {
  addStyles();
  const root = document.getElementById('app') ?? document.body;
  document.body.prepend(strip());
  const start = () => { void startApp(createDemoHost({ onRound: (n) => { if (n >= 2) endCard(); } })); };
  const small = matchMedia('(max-width: 640px), (pointer: coarse) and (max-width: 900px)').matches;
  if (small) phone(root, start);
  else start();
}

main();

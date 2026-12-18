// The Connect sheet (SPEC §6): Claude Desktop, Claude Code, other MCP agents, any agent that reads files.
// W4 fills in the commands through host.connectInfo(); this only shows them.
import type { ConnectInfo, Host } from '../host/host.ts';
import { h } from './dom.ts';
import { icon } from './icons.ts';
import { COPY } from './copy.ts';
import { openSheet } from './overlay.ts';
import { announce } from './feedback.ts';

export type AgentTab = 'desktop' | 'code' | 'mcp' | 'files';
export const TAB_NAMES: Record<AgentTab, string> = { desktop: 'Claude Desktop', code: 'Claude Code', mcp: 'Other MCP agents', files: 'Any agent that reads files' };
/** The name the rest of the UI uses for the chosen agent ("Paste it into Claude Desktop"). */
export const AGENT_NAMES: Record<AgentTab, string | null> = { desktop: 'Claude Desktop', code: 'Claude Code', mcp: null, files: null };

export interface ConnectResult { tab: AgentTab; done: boolean }

/** For display only: puts what follows the command's ` -- ` (the helper's path) on its own line after a `\`, the way
 *  a shell continues a line, so the long path never wraps mid-word. */
export function pathOnOwnLine(cmd: string): string {
  const i = cmd.indexOf(' -- ');
  return i < 0 ? cmd : `${cmd.slice(0, i)} -- \\\n  ${cmd.slice(i + 4)}`;
}

export async function openConnect(host: Host, opts: { claudeDesktopInstalled: boolean; initial?: AgentTab | null; moveToApps: () => void }): Promise<ConnectResult> {
  let info: ConnectInfo | null = null;
  let infoError = false;
  try { info = await host.connectInfo(); } catch { infoError = true; }
  let tab: AgentTab = opts.initial ?? (opts.claudeDesktopInstalled ? 'desktop' : 'code');
  let done = false;
  let manual = false;
  return new Promise((resolve) => {
    openSheet({
      label: COPY.connectTitle,
      onClose: () => resolve({ tab, done }),
      initialFocus: '.tabs [aria-selected="true"]',
      build: (sheet, close) => {
        const body = h('div', { role: 'tabpanel', id: 'connect-panel' });
        const tabs = h('div.tabs', { role: 'tablist', 'aria-label': 'Agents' });
        const order: AgentTab[] = ['desktop', 'code', 'mcp', 'files'];
        const buttons = order.map((t) => {
          const b = h('button', { type: 'button', role: 'tab', id: `tab-${t}`, 'aria-controls': 'connect-panel', 'data-tab': t }, TAB_NAMES[t]);
          b.addEventListener('click', () => { tab = t; manual = false; draw(); });
          b.addEventListener('keydown', (e) => {
            const i = order.indexOf(t);
            const next = e.key === 'ArrowRight' ? order[(i + 1) % 4] : e.key === 'ArrowLeft' ? order[(i + 3) % 4] : null;
            if (next) { e.preventDefault(); tab = next; manual = false; draw(); sheet.querySelector<HTMLElement>(`#tab-${next}`)?.focus(); }
          });
          return b;
        });
        tabs.append(...buttons);
        const draw = () => {
          for (const b of buttons) {
            const on = b.dataset.tab === tab;
            b.setAttribute('aria-selected', String(on));
            b.tabIndex = on ? 0 : -1;
          }
          body.setAttribute('aria-labelledby', `tab-${tab}`);
          body.replaceChildren(...panel());
        };
        const copyBtn = (text: string, label = 'Copy') => {
          const b = h('button.btn.small', { type: 'button' }, label);
          b.addEventListener('click', async () => {
            await host.copy(text);
            b.textContent = 'Copied';
            announce('Copied');
            setTimeout(() => { b.textContent = label; }, 1600);
          });
          return b;
        };
        // `shown` may break a long command over lines; Copy always copies `text`, the one-line command.
        const code = (text: string, shown = text) => h('div.code', null, h('span.c', null, shown), copyBtn(text));
        const step = (n: number, ...content: (HTMLElement | string | null)[]) =>
          h('li.step', null, h('span.n', { 'aria-hidden': 'true' }, String(n)), h('div', null, ...content));
        const t = (...parts: (string | HTMLElement)[]) => h('p.t', null, ...parts);
        const helper = info?.helperPath ?? '/Applications/Heresay.app/Contents/MacOS/heresay-mcp';
        const notInApps = info !== null && !info.canConnect;

        const panel = (): HTMLElement[] => {
          const out: HTMLElement[] = [];
          if (infoError) {
            out.push(h('div.sheet-b', null, h('div.notice.warn', { role: 'alert', style: 'animation:none;box-shadow:none;background:var(--amber-tint)' }, icon('alert', 'lead'), h('div.msg', null, 'Heresay couldn’t read its own setup details. Pasting the message from Send to agent still works.'))));
            return out;
          }
          if (notInApps && (tab === 'desktop' || tab === 'code' || tab === 'mcp')) {
            out.push(h('div.sheet-b', null, h('div.notice.warn', { style: 'animation:none;box-shadow:none;background:var(--amber-tint)' }, icon('alert', 'lead'),
              h('div.msg', null, COPY.moveToApps),
              h('div.acts', null, h('button.btn.small.primary', { type: 'button', onclick: () => { close(); opts.moveToApps(); } }, COPY.moveToAppsButton)))));
          }
          if (tab === 'desktop' && !manual) {
            const add = h('button.btn.primary', { type: 'button', disabled: notInApps }, icon('plug', 'sm'), 'Add to Claude Desktop');
            const err = h('p.t', { role: 'alert', style: 'color:var(--amber-text)' });
            err.hidden = true;
            add.addEventListener('click', async () => {
              try { await host.addToClaudeDesktop(); add.textContent = 'Opened in Claude Desktop'; }
              catch (e) {
                const c = String(e instanceof Error ? e.message : e).split(':')[0];
                err.textContent = c === 'E_NO_CLAUDE' ? 'Claude Desktop isn’t installed. Set it up by hand below, or install Claude Desktop first.' : 'That didn’t work. Set it up by hand instead.';
                err.hidden = false;
              }
            });
            out.push(h('ol.steps', null,
              step(1, t('Click ', h('b', null, 'Add to Claude Desktop'), '. Heresay makes a small extension file and opens it in Claude.'), h('div.actions', null, add), err),
              step(2, t('Click ', h('b', null, 'Install'), '.')),
              step(3, t('When Claude asks to use Heresay, choose ', h('b', null, 'Always allow'), '.'))),
              h('div.sheet-b', null, h('button.link-btn', { type: 'button', onclick: () => { manual = true; draw(); } }, 'Set it up by hand instead')));
          } else if (tab === 'desktop') {
            out.push(h('ol.steps', null,
              step(1, t('Copy this:'), code(info?.mcpJson ?? '')),
              step(2, t('In Claude, choose ', h('b', null, 'Claude › Settings › Developer › Edit Config'), ', and paste it into the file.')),
              step(3, t('Quit Claude and open it again.'))));
          } else if (tab === 'code') {
            out.push(h('ol.steps', null,
              step(1, t('Run this once in Terminal:'), code(info?.claudeCode ?? '', pathOnOwnLine(info?.claudeCode ?? ''))),
              step(2, t('Restart Claude Code: type ', h('span.inline-code', null, '/exit'), ', then run ', h('span.inline-code', null, 'claude --continue'), ' to keep your chat.')),
              step(3, t('Then press ', h('b', null, 'Send to agent'), ' and paste the message.'))),
              h('div.sheet-b', null, h('p', { style: 'font-size:12px;color:var(--text-secondary)' }, 'Pasting works without step 1 too.')));
          } else if (tab === 'mcp') {
            out.push(h('ol.steps', null,
              step(1, t('Add Heresay as a local (stdio) server. Command: ', h('span.inline-code', null, helper), '. No arguments.'),
                h('div.actions', null, copyBtn(info?.mcpJson ?? '', 'Copy JSON'))),
              step(2, t('Codex', h('span.tag-note', null, 'not yet tested'), ':'), code(info?.codex ?? ''))));
          } else {
            out.push(h('ol.steps', null,
              step(1, t('No setup. Send copies a message that points your agent at the instructions in the notes folder.'),
                host.caps.reveal ? h('div.actions', null, h('button.btn.small', { type: 'button', onclick: () => void host.reveal() }, icon('folder', 'sm'), COPY.showNotesFolder)) : null)));
          }
          return out;
        };
        sheet.append(
          h('div.sheet-h', null, h('h2', null, COPY.connectTitle),
            h('p', null, 'Heresay keeps your notes in a folder next to the PDF. Your agent reads them there and writes back its changes and answers. Set this up once.')),
          tabs, body,
          h('div.sheet-f.bordered', null, icon('lock'), h('span.fine', null, COPY.connectFooter), h('span.grow'),
            h('button.btn.primary', { type: 'button', 'data-testid': 'connect-done', onclick: () => { done = true; close(); } }, COPY.done)));
        draw();
      },
    });
  });
}

// The web UI's entry point, shared by the Mac app and the demo. W0 skeleton: shows the wordmark and the host's hello.
import type { Host } from './host/host.ts';

export async function startApp(host: Host): Promise<void> {
  const root = document.getElementById('app') ?? document.body;
  const mark = document.createElement('h1');
  mark.className = 'wordmark';
  mark.textContent = 'Heresay';
  const tagline = document.createElement('p');
  tagline.className = 'tagline';
  tagline.textContent = 'Point here. Say what to change.';
  const hello = document.createElement('p');
  hello.className = 'hello';
  hello.setAttribute('role', 'status');
  hello.textContent = 'Starting…';
  root.replaceChildren(mark, tagline, hello);
  try {
    const h = await host.hello();
    const where = h.macOS ? `macOS ${h.macOS}` : 'browser';
    hello.textContent = `app.hello: Heresay ${h.version} · ${host.kind} · ${where} · ${h.locale} · speech ${h.speech}`;
    document.documentElement.dataset.state = 'ready';
  } catch (e) {
    hello.textContent = `app.hello failed: ${e instanceof Error ? e.message : String(e)}`;
    document.documentElement.dataset.state = 'error';
  }
}

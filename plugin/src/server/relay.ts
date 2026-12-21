// One Durable Object per review. It passes a message from the assistant's tool call to the review
// screen that is open in the user's browser, and passes the screen's answer back. It keeps nothing:
// no storage calls, only the open socket and the replies it is waiting for.

import { DurableObject } from 'cloudflare:workers';

export interface RelayReply {
  ok: boolean;
  result?: unknown;
  error?: string;
}

const REPLY_TIMEOUT_MS = 10_000;
const MAX_FROM_SCREEN = 400_000; // characters in one message from the screen (a page's text, the change list)

export class ReviewRelay extends DurableObject {
  #waiting = new Map<string, (r: RelayReply) => void>();

  override async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === '/connect') return this.#connect(request);
    if (path === '/deliver' && request.method === 'POST') return this.#deliver(request);
    return new Response('Not found', { status: 404 });
  }

  /** The review screen connects. A newer screen for the same review replaces an older one. */
  #connect(request: Request): Response {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected a WebSocket', { status: 426 });
    }
    for (const old of this.ctx.getWebSockets()) {
      try { old.close(4000, 'replaced by a newer screen'); } catch { /* already closed */ }
    }
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** A tool call for the screen: send it and wait for the screen's answer. */
  async #deliver(request: Request): Promise<Response> {
    const { type, payload } = (await request.json()) as { type: string; payload: unknown };
    const sockets = this.ctx.getWebSockets();
    const ws = sockets[sockets.length - 1];
    if (!ws) return Response.json({ ok: false, error: 'not-connected' } satisfies RelayReply);
    const id = crypto.randomUUID();
    const reply = await new Promise<RelayReply>((resolve) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(id);
        resolve({ ok: false, error: 'timeout' });
      }, REPLY_TIMEOUT_MS);
      this.#waiting.set(id, (r) => { clearTimeout(timer); resolve(r); });
      try {
        ws.send(JSON.stringify({ id, type, payload }));
      } catch {
        this.#waiting.delete(id);
        clearTimeout(timer);
        resolve({ ok: false, error: 'not-connected' });
      }
    });
    return Response.json(reply);
  }

  override async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    if (typeof data !== 'string' || data.length > MAX_FROM_SCREEN) return;
    let m: { replyTo?: unknown; ok?: unknown; result?: unknown; error?: unknown; type?: unknown };
    try { m = JSON.parse(data); } catch { return; }
    if (m.type === 'ping') { ws.send('{"type":"pong"}'); return; }
    if (typeof m.replyTo !== 'string') return;
    const done = this.#waiting.get(m.replyTo);
    if (!done) return;
    this.#waiting.delete(m.replyTo);
    done({ ok: m.ok === true, result: m.result, error: typeof m.error === 'string' ? m.error.slice(0, 500) : undefined });
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try { ws.close(code, reason); } catch { /* already closed */ }
  }
}

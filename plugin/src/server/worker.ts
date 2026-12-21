// Heresay's server on Cloudflare Workers.
//   /mcp           the plugin address an assistant connects to (MCP over HTTP)
//   /ws/<reviewId> the review screen's live link, so edits reach it as soon as the assistant makes them
//   anything else  the static files in public/ (the landing page)

import { handleMcp, VERSION, type Env } from './mcp.js';

export { ReviewRelay } from './relay.js';

const REVIEW_ID = /^[A-Za-z0-9_-]{22,64}$/;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/mcp' || url.pathname === '/mcp/') {
      return handleMcp(request, env, url.origin);
    }
    if (url.pathname.startsWith('/ws/')) {
      const reviewId = url.pathname.slice(4);
      if (!REVIEW_ID.test(reviewId)) return new Response('Not found', { status: 404 });
      const stub = env.REVIEWS.get(env.REVIEWS.idFromName(reviewId));
      return stub.fetch(new Request('https://relay/connect', request));
    }
    if (url.pathname === '/health') {
      return Response.json({ ok: true, version: VERSION });
    }
    return new Response('Not found', { status: 404 });
  },
} satisfies ExportedHandler<Env>;

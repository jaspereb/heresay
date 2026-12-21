// The plugin protocol (MCP over HTTP, stateless, JSON replies). Assistants list Heresay's tools and its
// review screen here. Tool calls that the screen must handle go through the review's relay.

import { VIEW_HTML } from './view-html.generated.js';
import type { RelayReply } from './relay.js';

export const VERSION = '3.0.0-test.1';
const UI_URI = 'ui://heresay/review.html';
const UI_MIME = 'text/html;profile=mcp-app';
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_BODY = 256 * 1024;

export interface Env {
  REVIEWS: DurableObjectNamespace;
}

type Json = Record<string, unknown>;
interface RpcRequest { jsonrpc: '2.0'; id?: string | number | null; method?: string; params?: Json }
interface ToolResult { content: { type: 'text'; text: string }[]; structuredContent?: Json; isError?: boolean }

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type, mcp-protocol-version, mcp-session-id, authorization, last-event-id',
  'Access-Control-Expose-Headers': 'mcp-session-id',
};

const INSTRUCTIONS =
  'Heresay shows a PDF review screen in the chat (open_review). The user clicks spots on the PDF and records comments. ' +
  'Each comment arrives as a message that starts with "Heresay comment". Answer each one straight away with propose_edit ' +
  '(a change to the wording) or reply (a question, or no change needed). The edits show in red on the PDF and the user ' +
  'accepts or rejects each one, so keep chat text to a few words.';

const reviewIdSchema = { type: 'string', description: 'The reviewId that open_review returned.', minLength: 22, maxLength: 64 };
const commentIdSchema = { type: 'string', description: 'The comment id from the "Heresay comment" message, such as c3.', minLength: 1, maxLength: 32 };

const TOOLS = [
  {
    name: 'open_review',
    title: 'Open a Heresay review',
    description:
      'Open Heresay, a review screen for a PDF, in the chat. The user opens a PDF there, clicks a spot on a page and ' +
      'speaks or types a comment. Each comment the user accepts arrives as a chat message that starts with "Heresay comment". ' +
      'Answer every comment straight away: call propose_edit when it asks for a change to the wording, or reply when it asks a ' +
      'question or no change is needed. Use the reviewId from this tool\'s result. Call open_review when the user wants to ' +
      'review, mark up or comment on a PDF with Heresay. Don\'t call it again for comments in the same review.',
    inputSchema: {
      type: 'object',
      properties: { title: { type: 'string', description: 'Optional: what the review is for, shown on the screen.', maxLength: 120 } },
      additionalProperties: false,
    },
    annotations: { title: 'Open a Heresay review', readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri: UI_URI, visibility: ['model', 'app'] }, 'ui/resourceUri': UI_URI },
  },
  {
    name: 'propose_edit',
    title: 'Show edits on the PDF',
    description:
      'Show changes on the PDF open in Heresay. Each change appears in red on the page, and the user accepts or rejects it on ' +
      'its own. find: the exact words to change, copied from the text in the comment message or from read_page (a phrase or ' +
      'one sentence, enough to be unique on that page). replace: the new words; use "" to delete. To insert, put a few ' +
      'neighbouring words in find and repeat them in replace with the new words added. Make the smallest change that does ' +
      'what the user asked, and split unrelated changes into separate edits.',
    inputSchema: {
      type: 'object',
      properties: {
        reviewId: reviewIdSchema,
        commentId: commentIdSchema,
        page: { type: 'integer', minimum: 1, description: 'The page to look on. Defaults to the comment\'s page.' },
        edits: {
          type: 'array', minItems: 1, maxItems: 8,
          items: {
            type: 'object',
            properties: {
              find: { type: 'string', minLength: 1, maxLength: 1000, description: 'Exact words on the page to change.' },
              replace: { type: 'string', maxLength: 2000, description: 'The new words. "" deletes.' },
              why: { type: 'string', maxLength: 300, description: 'Optional, a few words on why.' },
            },
            required: ['find', 'replace'],
            additionalProperties: false,
          },
        },
      },
      required: ['reviewId', 'commentId', 'edits'],
      additionalProperties: false,
    },
    annotations: { title: 'Show edits on the PDF', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    _meta: { ui: { visibility: ['model'] } },
  },
  {
    name: 'reply',
    title: 'Answer a comment',
    description:
      'Answer a Heresay comment on the PDF: a question, or a comment where no change is needed (say why in a sentence). ' +
      'The answer shows on the comment\'s pin. Keep it short.',
    inputSchema: {
      type: 'object',
      properties: { reviewId: reviewIdSchema, commentId: commentIdSchema, text: { type: 'string', minLength: 1, maxLength: 2000 } },
      required: ['reviewId', 'commentId', 'text'],
      additionalProperties: false,
    },
    annotations: { title: 'Answer a comment', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    _meta: { ui: { visibility: ['model'] } },
  },
  {
    name: 'read_page',
    title: 'Read a page of the PDF',
    description: 'Read the text of one page of the PDF open in Heresay, when the comment message didn\'t give you enough.',
    inputSchema: {
      type: 'object',
      properties: { reviewId: reviewIdSchema, page: { type: 'integer', minimum: 1 } },
      required: ['reviewId', 'page'],
      additionalProperties: false,
    },
    annotations: { title: 'Read a page of the PDF', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: { ui: { visibility: ['model'] } },
  },
  {
    name: 'list_changes',
    title: 'List the changes',
    description: 'List the changes shown on the PDF in Heresay, and whether the user accepted, rejected or reverted each one.',
    inputSchema: { type: 'object', properties: { reviewId: reviewIdSchema }, required: ['reviewId'], additionalProperties: false },
    annotations: { title: 'List the changes', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: { ui: { visibility: ['model'] } },
  },
] as const;

// ---------- HTTP ----------

export async function handleMcp(request: Request, env: Env, origin: string): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (request.method !== 'POST') {
    return new Response('Heresay speaks MCP over POST at this address.', { status: 405, headers: { ...CORS, Allow: 'POST' } });
  }
  const length = Number(request.headers.get('content-length') ?? '0');
  if (length > MAX_BODY) return rpcResponse(rpcError(null, -32600, 'Request too large'));
  let body: unknown;
  try {
    const text = await request.text();
    if (text.length > MAX_BODY) return rpcResponse(rpcError(null, -32600, 'Request too large'));
    body = JSON.parse(text);
  } catch {
    return rpcResponse(rpcError(null, -32700, 'Parse error'));
  }
  const batch = Array.isArray(body);
  const messages = (batch ? body : [body]) as RpcRequest[];
  const replies: Json[] = [];
  for (const m of messages.slice(0, 20)) {
    if (!m || typeof m !== 'object' || m.jsonrpc !== '2.0') { replies.push(rpcError(null, -32600, 'Invalid request')); continue; }
    if (m.id === undefined || m.id === null) continue; // a notification: nothing to answer
    if (typeof m.method !== 'string') continue; // a response from the client: we never ask, so ignore
    replies.push(await answer(m, env, origin));
  }
  if (replies.length === 0) return new Response(null, { status: 202, headers: CORS });
  return rpcResponse(batch ? replies : replies[0]!);
}

function rpcResponse(payload: Json | Json[]): Response {
  return new Response(JSON.stringify(payload), { headers: { ...CORS, 'Content-Type': 'application/json' } });
}

function rpcError(id: RpcRequest['id'], code: number, message: string): Json {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function ok(id: RpcRequest['id'], result: Json): Json {
  return { jsonrpc: '2.0', id, result };
}

async function answer(m: RpcRequest, env: Env, origin: string): Promise<Json> {
  const params = (m.params && typeof m.params === 'object' ? m.params : {}) as Json;
  switch (m.method) {
    case 'initialize': {
      const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      return ok(m.id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false }, resources: { listChanged: false, subscribe: false }, extensions: { 'io.modelcontextprotocol/ui': {} } },
        serverInfo: { name: 'heresay', title: 'Heresay', version: VERSION, websiteUrl: 'https://jaspereb.github.io/heresay/' },
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return ok(m.id, {});
    case 'tools/list':
      return ok(m.id, { tools: TOOLS });
    case 'tools/call':
      return ok(m.id, await callTool(params, env) as unknown as Json);
    case 'resources/list':
      return ok(m.id, { resources: [{ uri: UI_URI, name: 'heresay-review', title: 'Heresay review', mimeType: UI_MIME }] });
    case 'resources/templates/list':
      return ok(m.id, { resourceTemplates: [] });
    case 'resources/read':
      if (params.uri !== UI_URI) return rpcError(m.id, -32002, 'Resource not found');
      return ok(m.id, { contents: [viewResource(origin)] });
    case 'prompts/list':
      return ok(m.id, { prompts: [] });
    case 'logging/setLevel':
      return ok(m.id, {});
    default:
      return rpcError(m.id, -32601, `Method not found: ${m.method}`);
  }
}

function viewResource(origin: string): Json {
  const ws = origin.replace(/^http/, 'ws');
  return {
    uri: UI_URI,
    mimeType: UI_MIME,
    text: VIEW_HTML.split('__HERESAY_SERVER__').join(origin),
    _meta: {
      ui: {
        csp: { connectDomains: [origin, ws], resourceDomains: [origin] },
        permissions: { microphone: {} },
        prefersBorder: true,
        availableDisplayModes: ['inline', 'fullscreen'],
      },
    },
  };
}

// ---------- Tools ----------

class BadInput extends Error {}

function str(args: Json, key: string, min: number, max: number, optional = false): string | undefined {
  const v = args[key];
  if (v === undefined && optional) return undefined;
  if (typeof v !== 'string' || v.length < min || v.length > max) throw new BadInput(`${key} must be text of ${min}–${max} characters`);
  return v;
}

function reviewIdOf(args: Json): string {
  const id = str(args, 'reviewId', 22, 64)!;
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new BadInput('reviewId is not one that open_review returned');
  return id;
}

function text(t: string, isError = false, structuredContent?: Json): ToolResult {
  return { content: [{ type: 'text', text: t }], ...(structuredContent ? { structuredContent } : {}), ...(isError ? { isError } : {}) };
}

function newReviewId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function toScreen(env: Env, reviewId: string, type: string, payload: unknown): Promise<RelayReply> {
  const stub = env.REVIEWS.get(env.REVIEWS.idFromName(reviewId));
  const r = await stub.fetch('https://relay/deliver', { method: 'POST', body: JSON.stringify({ type, payload }) });
  return (await r.json()) as RelayReply;
}

function relayProblem(r: RelayReply): ToolResult {
  if (r.error === 'not-connected') {
    return text('The Heresay screen for this review isn\'t open, so nothing was shown. Ask the user to open the Heresay review in this chat, or call open_review to start a new one.', true);
  }
  if (r.error === 'timeout') return text('The Heresay screen didn\'t answer in time. Try once more.', true);
  return text(`The Heresay screen couldn't do that: ${r.error ?? 'unknown problem'}.`, true);
}

async function callTool(params: Json, env: Env): Promise<ToolResult> {
  const name = params.name;
  const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Json;
  try {
    switch (name) {
      case 'open_review': {
        const title = str(args, 'title', 0, 120, true);
        const reviewId = newReviewId();
        return text(
          `Heresay is open (reviewId ${reviewId}). Wait for the user's comments. Each arrives as a message that starts with ` +
          `"Heresay comment" and quotes the text near the spot the user clicked. Answer each with propose_edit or reply, ` +
          `using this reviewId. Keep your chat text to a few words: the edits show on the PDF.`,
          false,
          { reviewId, ...(title ? { title } : {}) },
        );
      }
      case 'propose_edit': {
        const reviewId = reviewIdOf(args);
        const commentId = str(args, 'commentId', 1, 32)!;
        const page = args.page === undefined ? undefined : Number(args.page);
        if (page !== undefined && (!Number.isInteger(page) || page < 1)) throw new BadInput('page must be a whole number from 1');
        const edits = args.edits;
        if (!Array.isArray(edits) || edits.length < 1 || edits.length > 8) throw new BadInput('edits must list 1 to 8 changes');
        const clean = edits.map((e, i) => {
          if (!e || typeof e !== 'object') throw new BadInput(`edit ${i + 1} must be an object`);
          const o = e as Json;
          return { find: str(o, 'find', 1, 1000)!, replace: str(o, 'replace', 0, 2000)!, why: str(o, 'why', 0, 300, true) };
        });
        const r = await toScreen(env, reviewId, 'edit', { commentId, page, edits: clean });
        if (!r.ok) return relayProblem(r);
        const outcome = r.result as { lines?: string[]; allFailed?: boolean };
        return text((outcome.lines ?? ['Shown.']).join('\n'), outcome.allFailed === true);
      }
      case 'reply': {
        const reviewId = reviewIdOf(args);
        const r = await toScreen(env, reviewId, 'reply', { commentId: str(args, 'commentId', 1, 32), text: str(args, 'text', 1, 2000) });
        return r.ok ? text('Shown on the comment.') : relayProblem(r);
      }
      case 'read_page': {
        const reviewId = reviewIdOf(args);
        const page = Number(args.page);
        if (!Number.isInteger(page) || page < 1) throw new BadInput('page must be a whole number from 1');
        const r = await toScreen(env, reviewId, 'read_page', { page });
        return r.ok ? text(String(r.result ?? '')) : relayProblem(r);
      }
      case 'list_changes': {
        const reviewId = reviewIdOf(args);
        const r = await toScreen(env, reviewId, 'list_changes', {});
        return r.ok ? text(String(r.result ?? 'No changes yet.')) : relayProblem(r);
      }
      default:
        return text(`Heresay has no tool called ${String(name)}.`, true);
    }
  } catch (e) {
    if (e instanceof BadInput) return text(`That call to ${String(name)} needs fixing: ${e.message}.`, true);
    return text(`Heresay hit a problem with ${String(name)}. Try again.`, true);
  }
}

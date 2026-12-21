// The browser app's service worker (ARCH-2 §12.3): sw.js, scope ./ (…/heresay/app/). It keeps the app's own files so
// Heresay opens offline, and lets a new version wait until the page says to switch. It makes no other request:
// it loads no other script, no push, no background sync, and anything outside the app's own folder goes to the network
// untouched. The page (W-A's host) registers it, calls update(), and posts 'skipWaiting' after [Reload].

/** The parts of the service-worker scope used here (the project's TypeScript has no webworker library). */
interface ExtendableEvent extends Event { waitUntil(p: Promise<unknown>): void }
interface FetchEvent extends ExtendableEvent { readonly request: Request; respondWith(r: Promise<Response>): void }
interface WorkerMessageEvent extends ExtendableEvent { readonly data: unknown }
interface ServiceWorkerScope {
  readonly registration: { readonly scope: string };
  skipWaiting(): Promise<void>;
  addEventListener(type: 'install' | 'activate', cb: (e: ExtendableEvent) => void): void;
  addEventListener(type: 'fetch', cb: (e: FetchEvent) => void): void;
  addEventListener(type: 'message', cb: (e: WorkerMessageEvent) => void): void;
}
/** Every file of the app (paths relative to sw.js) with its SHA-256, written into sw.js by the build (build-web.mjs):
 *  the same list as app-files.json, which isn't read here. Nothing is served from the cache unless its bytes have the
 *  hash named here, so a cache another page on this address filled (even one with this exact name) is never served.
 *  sw.js and app-files.json aren't in it. Undefined only in an unbuilt copy, which then caches nothing. */
declare const __HERESAY_APP_FILES__: Record<string, string> | undefined;

const sw = self as unknown as ServiceWorkerScope;
const VERSION = typeof __HERESAY_VERSION__ === 'string' ? __HERESAY_VERSION__ : '0.0.0-dev';
const FILES: Readonly<Record<string, string>> = typeof __HERESAY_APP_FILES__ === 'object' && __HERESAY_APP_FILES__ ? __HERESAY_APP_FILES__ : {};
const PREFIX = 'heresay-';
/** Written last into the cache, so a cache cut off half-way is never used. */
const COMPLETE = '__heresay-complete__';
const PARALLEL = 6;

const base = (): URL => new URL(sw.registration.scope);

async function sha256(bytes: BufferSource): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** This version's one cache: heresay-<version>-<first 8 of the list's SHA-256>. */
const CACHE: Promise<string> = sha256(new TextEncoder().encode(JSON.stringify(FILES))).then((h) => `${PREFIX}${VERSION}-${h.slice(0, 8)}`);

/** The type each file is served with, from its name (never from a cached header). */
const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8', json: 'application/json', webmanifest: 'application/manifest+json',
  svg: 'image/svg+xml', png: 'image/png', wasm: 'application/wasm', pdf: 'application/pdf',
};
const typeOf = (path: string): string => TYPES[/\.([a-z0-9]+)$/.exec(path)?.[1] ?? ''] ?? 'application/octet-stream';
const fileResponse = (path: string, body: ArrayBuffer): Response =>
  new Response(body, { status: 200, headers: { 'Content-Type': typeOf(path) } });

/** The file from the network, past the HTTP cache, if its bytes have the listed hash; else null. */
async function fetchListed(path: string, root: URL): Promise<ArrayBuffer | null> {
  const res = await fetch(new URL(path, root), { cache: 'reload' });
  if (!res.ok) return null;
  const body = await res.arrayBuffer();
  return (await sha256(body)) === FILES[path] ? body : null;
}

/** Fetches every listed file, checks its SHA-256 and keeps it. Any failure fails the install, so the version already
 *  running stays (a half-deployed site is never cached). */
async function install(): Promise<void> {
  const root = base();
  const cache = await caches.open(await CACHE);
  await cache.delete(new URL(COMPLETE, root));
  const todo = Object.keys(FILES);
  const worker = async () => {
    for (let path = todo.shift(); path !== undefined; path = todo.shift()) {
      const body = await fetchListed(path, root);
      if (!body) throw new Error(`${path}: missing, or not the file sw.js names`);
      await cache.put(new URL(path, root), fileResponse(path, body));
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  await cache.put(new URL(COMPLETE, root), new Response(VERSION));
}

/** Removes every other Heresay cache, including any another page made. */
async function activate(): Promise<void> {
  const keep = await CACHE;
  for (const n of await caches.keys()) if (n.startsWith(PREFIX) && n !== keep) await caches.delete(n);
}

/** Cache first, for the listed files only, and only bytes with the listed hash. A navigation to the app (any query,
 *  such as ./?r=…) gets index.html. A cached file whose bytes don't match is fetched again and checked; if that fails
 *  too, the request fails. With no complete cache (not installed yet, or cleared), requests go to the network as if
 *  there were no service worker. */
async function respond(req: Request): Promise<Response> {
  const root = base();
  const url = new URL(req.url);
  const page = req.mode === 'navigate' && (url.pathname === root.pathname || url.pathname === `${root.pathname}index.html`);
  // File names are plain ASCII (build-web.mjs checks), so a percent-encoded or queried path is never a listed one.
  const path = page ? 'index.html' : url.search ? null : url.pathname.slice(root.pathname.length);
  if (path === null || !Object.hasOwn(FILES, path)) return fetch(req);
  const name = await CACHE;
  if (!(await caches.has(name))) return fetch(req);
  const cache = await caches.open(name);
  if (!(await cache.match(new URL(COMPLETE, root)))) return fetch(req);
  const hit = await cache.match(new URL(path, root));
  if (hit) {
    const body = await hit.arrayBuffer();
    if ((await sha256(body)) === FILES[path]) return fileResponse(path, body);
  }
  const fresh = await fetchListed(path, root);
  if (!fresh) return Response.error();
  await cache.put(new URL(path, root), fileResponse(path, fresh));
  return fileResponse(path, fresh);
}

sw.addEventListener('install', (e) => e.waitUntil(install()));
sw.addEventListener('activate', (e) => e.waitUntil(activate()));
sw.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const root = base();
  if (url.origin !== root.origin || !url.pathname.startsWith(root.pathname)) return;
  if (url.pathname === `${root.pathname}sw.js`) return;
  e.respondWith(respond(req));
});
sw.addEventListener('message', (e) => { if (e.data === 'skipWaiting') e.waitUntil(sw.skipWaiting()); });

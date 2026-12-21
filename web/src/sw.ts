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
/** app-files.json, written by the build: every file of the app (paths relative to it) with its SHA-256, except sw.js
 *  and app-files.json itself. */
interface AppFiles { version?: string; files: Record<string, string> }

const sw = self as unknown as ServiceWorkerScope;
const VERSION = typeof __HERESAY_VERSION__ === 'string' ? __HERESAY_VERSION__ : '0.0.0-dev';
const PREFIX = 'heresay-';
const LIST = 'app-files.json';
/** Written last into a cache, so a cache cut off half-way is never used. */
const COMPLETE = '__heresay-complete__';
const PARALLEL = 6;

const base = (): URL => new URL(sw.registration.scope);

async function sha256(bytes: ArrayBuffer): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function checkList(v: unknown): AppFiles {
  const files = (v as AppFiles | null)?.files;
  if (!files || typeof files !== 'object') throw new Error(`${LIST} has no files`);
  for (const [path, hash] of Object.entries(files)) {
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) throw new Error(`${LIST}: bad hash for ${path}`);
    // Paths stay inside the app's folder.
    if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(path) || path.split('/').some((p) => p === '..' || p === '.')) {
      throw new Error(`${LIST}: bad path ${path}`);
    }
  }
  return v as AppFiles;
}

/** Fetches every listed file past the HTTP cache, checks its SHA-256 and keeps it. Any failure fails the install, so
 *  the version already running stays (a half-deployed site is never cached). */
async function install(): Promise<void> {
  const root = base();
  const listRes = await fetch(new URL(LIST, root), { cache: 'reload' });
  if (!listRes.ok) throw new Error(`${LIST}: ${listRes.status}`);
  const listBytes = await listRes.arrayBuffer();
  const list = checkList(JSON.parse(new TextDecoder().decode(listBytes)));
  const name = `${PREFIX}${VERSION}-${(await sha256(listBytes)).slice(0, 8)}`;
  const cache = await caches.open(name);
  await cache.delete(COMPLETE);
  const todo = Object.entries(list.files);
  const worker = async () => {
    for (let item = todo.shift(); item; item = todo.shift()) {
      const [path, want] = item;
      const url = new URL(path, root);
      const res = await fetch(url, { cache: 'reload' });
      if (!res.ok) throw new Error(`${path}: ${res.status}`);
      const body = await res.arrayBuffer();
      if ((await sha256(body)) !== want) throw new Error(`${path}: not the file ${LIST} names`);
      await cache.put(url, new Response(body, { status: 200, headers: { 'Content-Type': res.headers.get('Content-Type') ?? 'application/octet-stream' } }));
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  await cache.put(new URL(COMPLETE, root), new Response(VERSION));
}

/** This version's newest complete cache. */
async function ownCache(): Promise<string | null> {
  const names = (await caches.keys()).filter((n) => n.startsWith(`${PREFIX}${VERSION}-`));
  for (const n of names.reverse()) {
    if (await (await caches.open(n)).match(new URL(COMPLETE, base()))) return n;
  }
  return null;
}

async function activate(): Promise<void> {
  const keep = await ownCache();
  for (const n of await caches.keys()) if (n.startsWith(PREFIX) && n !== keep) await caches.delete(n);
}

/** Cache first. A navigation to the app (any query, such as ./?r=…) gets index.html. */
async function respond(req: Request): Promise<Response> {
  const name = await ownCache();
  if (name) {
    const cache = await caches.open(name);
    const root = base();
    const url = new URL(req.url);
    const page = req.mode === 'navigate' && (url.pathname === root.pathname || url.pathname === `${root.pathname}index.html`);
    const hit = page ? await cache.match(new URL('index.html', root)) : await cache.match(req);
    if (hit) return hit;
  }
  return fetch(req);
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

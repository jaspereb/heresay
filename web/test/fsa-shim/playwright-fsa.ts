// Real-disk mode for Playwright (ARCH-2 §16.1), the Node half: installFsaShim(context, folder) exposes `__fsa` to the
// pages of a browser context, and runs each file operation in Node on `folder` through the real-disk shim (disk.ts:
// swap files, atomic close, Chrome's error names). The page half is page-fsa.ts; the test app switches to it when
// `__fsa` is there (web/test/browser/test-deps.ts). Files land on the real disk, so a Node script, or a real agent, can
// act as the agent.
//
//   const shim = await installFsaShim(context, folder);   // before the first page.goto
//   shim.control.closeFailures = 2;                        // the next two saves fail as Windows "file in use" does
//
// Handles are kept here by number, and so is the handle store (its records name handles by number), so both last
// across page loads within the context, as IndexedDB would.
import type { BrowserContext } from '@playwright/test';
import type { FsEntry, FsWritable } from '../../src/host/browser/contracts.ts';
import { memoryHandleStore } from '../../src/host/browser/handles.ts';
import { diskRoot, type DiskControl, type DiskDir } from './disk.ts';

/** A handle as the page knows it. */
export interface Ref { id: number; kind: 'file' | 'directory'; name: string }
export type Reply = { ok: true; value: unknown } | { ok: false; name: string; message: string };

export interface FsaShim {
  readonly folder: string;
  readonly root: DiskDir;
  /** Permissions and faults for every handle (disk.ts DiskControl). */
  readonly control: DiskControl;
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

export async function installFsaShim(context: BrowserContext, folder: string, control: Partial<DiskControl> = {}): Promise<FsaShim> {
  const root = diskRoot(folder, control);
  const handles = new Map<number, FsEntry>();
  const ids = new Map<string, number>(); // kind:path → id, so a handle keeps its number
  const writables = new Map<number, FsWritable>();
  const store = memoryHandleStore();
  let next = 1;

  const ref = (h: FsEntry): Ref => {
    const key = `${h.kind}:${(h as unknown as { path: string }).path}`;
    let id = ids.get(key);
    if (id === undefined) {
      id = next++;
      ids.set(key, id);
      handles.set(id, h);
    }
    return { id, kind: h.kind, name: h.name };
  };
  const handle = (id: unknown): FsEntry => {
    const h = handles.get(Number(id));
    if (!h) throw new DOMException('No such handle.', 'NotFoundError');
    return h;
  };
  const dir = (id: unknown) => {
    const h = handle(id);
    if (h.kind !== 'directory') throw new DOMException('Not a folder.', 'TypeMismatchError');
    return h;
  };
  const file = (id: unknown) => {
    const h = handle(id);
    if (h.kind !== 'file') throw new DOMException('Not a file.', 'TypeMismatchError');
    return h;
  };
  // Handle-store records: handles travel as {__ref: id}.
  const isRef = (v: unknown): v is { __ref: number } => typeof v === 'object' && v !== null && '__ref' in v;
  const inbound = (v: unknown): unknown => {
    if (isRef(v)) return handle(v.__ref);
    if (Array.isArray(v)) return v.map(inbound);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, inbound(x)]));
    return v;
  };
  const outbound = (v: unknown): unknown => {
    if (v && typeof v === 'object' && 'kind' in v && 'isSameEntry' in v) return { __ref: ref(v as FsEntry) };
    if (Array.isArray(v)) return v.map(outbound);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, outbound(x)]));
    return v;
  };

  const ops: Record<string, (...a: unknown[]) => Promise<unknown>> = {
    root: async () => ref(root),
    getFileHandle: async (id, name, create) => ref(await dir(id).getFileHandle(String(name), { create: !!create })),
    getDirectoryHandle: async (id, name, create) => ref(await dir(id).getDirectoryHandle(String(name), { create: !!create })),
    removeEntry: async (id, name, recursive) => dir(id).removeEntry(String(name), { recursive: !!recursive }),
    entries: async (id) => {
      const out: [string, Ref][] = [];
      for await (const [name, h] of dir(id).entries()) out.push([name, ref(h)]);
      return out;
    },
    resolve: async (id, other) => dir(id).resolve(handle(other)),
    isSameEntry: async (id, other) => handle(id).isSameEntry(handle(other)),
    queryPermission: async (id, mode) => handle(id).queryPermission({ mode: mode === 'read' ? 'read' : 'readwrite' }),
    requestPermission: async (id, mode) => handle(id).requestPermission({ mode: mode === 'read' ? 'read' : 'readwrite' }),
    getFile: async (id) => {
      const f = await file(id).getFile();
      return { b64: b64(new Uint8Array(await f.arrayBuffer())), name: f.name, lastModified: f.lastModified, type: f.type };
    },
    createWritable: async (id, keep) => {
      const w = await file(id).createWritable({ keepExistingData: !!keep });
      const wid = next++;
      writables.set(wid, w);
      return wid;
    },
    write: async (wid, data) => writable(wid).write(new Uint8Array(Buffer.from(String(data), 'base64'))),
    close: async (wid) => { await writable(wid).close(); writables.delete(Number(wid)); },
    abort: async (wid) => { await writable(wid).abort(); writables.delete(Number(wid)); },
    store: async (method, ...args) => {
      const fn = (store as unknown as Record<string, (...x: unknown[]) => Promise<unknown>>)[String(method)];
      if (typeof fn !== 'function') throw new TypeError(`no handle-store method ${String(method)}`);
      return outbound(await fn.apply(store, args.map(inbound)));
    },
  };
  function writable(wid: unknown): FsWritable {
    const w = writables.get(Number(wid));
    if (!w) throw new TypeError('The stream is closed.');
    return w;
  }

  await context.exposeBinding('__fsa', async (_source, op: string, ...args: unknown[]): Promise<Reply> => {
    try {
      const fn = ops[op];
      if (!fn) throw new TypeError(`no shim operation ${op}`);
      return { ok: true, value: await fn(...args) };
    } catch (e) {
      const err = e as { name?: string; message?: string };
      return { ok: false, name: err.name ?? 'Error', message: err.message ?? String(e) };
    }
  });
  return { folder, root, control: root.control };
}

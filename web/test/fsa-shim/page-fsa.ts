// Real-disk mode for Playwright (ARCH-2 §16.1), the page half: handles that do each operation through `__fsa`, which
// playwright-fsa.ts exposes and runs in Node on a real folder. They implement exactly the File System Access subset
// in contracts.ts. Test builds only (through web/test/browser/test-deps.ts); never in the real app.
import type { FsDir, FsEntry, FsFile, FsMode, FsPermission, FsWritable, HandleStore } from '../../src/host/browser/contracts.ts';

interface Ref { id: number; kind: 'file' | 'directory'; name: string }
type Reply = { ok: true; value: unknown } | { ok: false; name: string; message: string };
type Binding = (op: string, ...args: unknown[]) => Promise<Reply>;

const binding = (): Binding | undefined => (globalThis as { __fsa?: Binding }).__fsa;

/** True when the page was opened with installFsaShim() (Node side): the test app then uses the real disk. */
export const hasFsaShim = (): boolean => typeof binding() === 'function';

async function call<T>(op: string, ...args: unknown[]): Promise<T> {
  const b = binding();
  if (!b) throw new DOMException('The real-disk shim is not installed.', 'NotAllowedError');
  const r = await b(op, ...args);
  if (r.ok) return r.value as T;
  if (r.name === 'TypeError') throw new TypeError(r.message);
  throw new DOMException(r.message, r.name);
}

function b64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

abstract class ShimEntry {
  readonly id: number;
  readonly name: string;
  constructor(r: Ref) {
    this.id = r.id;
    this.name = r.name;
  }
  isSameEntry(other: FsEntry): Promise<boolean> {
    return other instanceof ShimEntry ? call<boolean>('isSameEntry', this.id, other.id) : Promise.resolve(false);
  }
  queryPermission(o: { mode: FsMode }): Promise<FsPermission> { return call('queryPermission', this.id, o.mode); }
  requestPermission(o: { mode: FsMode }): Promise<FsPermission> { return call('requestPermission', this.id, o.mode); }
}

class ShimWritable implements FsWritable {
  readonly #wid: number;
  constructor(wid: number) { this.#wid = wid; }
  async write(data: Uint8Array | Blob | string): Promise<void> {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data)
      : data instanceof Uint8Array ? data : new Uint8Array(await data.arrayBuffer());
    await call('write', this.#wid, b64(bytes));
  }
  close(): Promise<void> { return call('close', this.#wid); }
  abort(): Promise<void> { return call('abort', this.#wid); }
}

export class ShimFileHandle extends ShimEntry implements FsFile {
  readonly kind = 'file' as const;
  async getFile(): Promise<File> {
    const f = await call<{ b64: string; name: string; lastModified: number; type: string }>('getFile', this.id);
    return new File([fromB64(f.b64) as Uint8Array<ArrayBuffer>], f.name, { lastModified: f.lastModified, type: f.type });
  }
  async createWritable(o?: { keepExistingData?: boolean }): Promise<FsWritable> {
    return new ShimWritable(await call<number>('createWritable', this.id, !!o?.keepExistingData));
  }
}

export class ShimDirectoryHandle extends ShimEntry implements FsDir {
  readonly kind = 'directory' as const;
  async getFileHandle(name: string, o?: { create?: boolean }): Promise<FsFile> {
    return new ShimFileHandle(await call<Ref>('getFileHandle', this.id, name, !!o?.create));
  }
  async getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<FsDir> {
    return new ShimDirectoryHandle(await call<Ref>('getDirectoryHandle', this.id, name, !!o?.create));
  }
  removeEntry(name: string, o?: { recursive?: boolean }): Promise<void> { return call('removeEntry', this.id, name, !!o?.recursive); }
  async *entries(): AsyncIterable<[string, FsEntry]> {
    for (const [name, r] of await call<[string, Ref][]>('entries', this.id)) yield [name, fromRef(r)];
  }
  resolve(other: FsEntry): Promise<string[] | null> {
    return other instanceof ShimEntry ? call('resolve', this.id, other.id) : Promise.resolve(null);
  }
}

function fromRef(r: Ref): FsEntry {
  return r.kind === 'file' ? new ShimFileHandle(r) : new ShimDirectoryHandle(r);
}

/** The shim folder itself. */
export async function shimRoot(): Promise<FsDir> {
  return new ShimDirectoryHandle(await call<Ref>('root'));
}

/** The handle store, kept in Node with the handles (a Map there, not IndexedDB), so it lasts across page loads. */
export function shimHandleStore(): HandleStore {
  const out = (v: unknown): unknown => {
    if (v instanceof ShimEntry) return { __ref: v.id };
    if (Array.isArray(v)) return v.map(out);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, out(x)]));
    return v;
  };
  const back = (v: unknown): unknown => {
    if (v && typeof v === 'object' && '__ref' in v) return fromRef((v as { __ref: Ref }).__ref);
    if (Array.isArray(v)) return v.map(back);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, back(x)]));
    return v;
  };
  const run = async <T>(method: keyof (HandleStore), ...args: unknown[]): Promise<T> => back(await call('store', method, ...args.map(out))) as T;
  return {
    roots: () => run('roots'),
    putRoot: (r) => run('putRoot', r),
    deleteRoot: (key) => run('deleteRoot', key),
    reviews: () => run('reviews'),
    review: (key) => run('review', key),
    putReview: (r) => run('putReview', r),
    deleteReview: (key) => run('deleteReview', key),
    meta: (name) => run('meta', name),
    setMeta: (name, value) => run('setMeta', name, value),
  };
}

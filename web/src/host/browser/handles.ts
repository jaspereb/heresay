// The handle store (ARCH-2 §5.4): the folders the user allowed and the PDFs they opened, in IndexedDB `heresay-app`.
// The database is opened only through openAppDb() (takes.ts), so every page creates the same stores. Every store has
// out-of-line keys: roots and reviews by their random 12-character key, meta by name. Values never hold their key.
import type { FsDir, FsFile, HandleStore, ReviewRecord, RootRecord } from './contracts.ts';
import { IDB_STORES, MAX_REVIEWS, RECORD_KEY } from './names.ts';
import { openAppDb } from './takes.ts';

type StoreName = typeof IDB_STORES[keyof typeof IDB_STORES];
type RootValue = Omit<RootRecord, 'key'>;
type ReviewValue = Omit<ReviewRecord, 'key'>;

/** A random record key: 12 of [0-9a-z]. Never made from a name or a path: it shows in the page address. */
export function newRecordKey(): string {
  const chars = '0123456789abcdefghijklmnopqrstuvwxyz';
  let out = '';
  while (out.length < 12) {
    for (const b of crypto.getRandomValues(new Uint8Array(24))) if (b < 252 && out.length < 12) out += chars[b % 36];
  }
  return out;
}

const byNewest = (a: ReviewRecord, b: ReviewRecord) => b.lastOpened - a.lastOpened;

/** The store in IndexedDB. `open` is openAppDb; tests pass another opener. */
export function idbHandleStore(open: () => Promise<IDBDatabase> = openAppDb): HandleStore {
  let db: Promise<IDBDatabase> | null = null;
  const get = (): Promise<IDBDatabase> => {
    if (!db) {
      db = open().then((d) => { d.addEventListener('close', () => { db = null; }); return d; });
      db.catch(() => { db = null; });
    }
    return db;
  };
  const tx = async <T>(store: StoreName, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T> => {
    const t = (await get()).transaction(store, mode);
    const req = fn(t.objectStore(store));
    return new Promise<T>((resolve, reject) => {
      t.oncomplete = () => resolve(req ? req.result : (undefined as T));
      t.onabort = t.onerror = () => reject(new Error(`E_IO: ${t.error?.name ?? "the browser's storage failed"}`));
    });
  };
  const all = async <V>(store: StoreName): Promise<[string, V][]> => {
    const t = (await get()).transaction(store, 'readonly');
    const s = t.objectStore(store);
    const keys = s.getAllKeys(), values = s.getAll();
    await new Promise<void>((resolve, reject) => {
      t.oncomplete = () => resolve();
      t.onabort = t.onerror = () => reject(new Error(`E_IO: ${t.error?.name ?? "the browser's storage failed"}`));
    });
    const out: [string, V][] = [];
    keys.result.forEach((k, i) => { if (typeof k === 'string') out.push([k, values.result[i] as V]); });
    return out;
  };

  return {
    roots: async () => (await all<RootValue>(IDB_STORES.roots)).map(([key, v]) => ({ key, ...v })),
    putRoot: async (r) => {
      const { key, ...v } = r;
      await tx(IDB_STORES.roots, 'readwrite', s => s.put(v, key));
    },
    deleteRoot: async (key) => { await tx(IDB_STORES.roots, 'readwrite', s => s.delete(key)); },
    reviews: async () => (await all<ReviewValue>(IDB_STORES.reviews)).map(([key, v]) => ({ key, ...v })).sort(byNewest),
    review: async (key) => {
      if (!RECORD_KEY.test(key)) return null;
      const v = await tx<ReviewValue | undefined>(IDB_STORES.reviews, 'readonly', s => s.get(key));
      return v ? { key, ...v } : null;
    },
    putReview: async (r) => {
      const { key, ...v } = r;
      await tx(IDB_STORES.reviews, 'readwrite', s => s.put(v, key));
      const list = (await all<ReviewValue>(IDB_STORES.reviews)).map(([k, x]) => ({ key: k, ...x })).sort(byNewest);
      for (const old of list.slice(MAX_REVIEWS)) await tx(IDB_STORES.reviews, 'readwrite', s => s.delete(old.key));
    },
    deleteReview: async (key) => { await tx(IDB_STORES.reviews, 'readwrite', s => s.delete(key)); },
    meta: async (name) => tx<unknown>(IDB_STORES.meta, 'readonly', s => s.get(name)),
    setMeta: async (name, value) => { await tx(IDB_STORES.meta, 'readwrite', s => s.put(value, name)); },
  };
}

/** The same store in memory: for the Node shim (its handles can't go into IndexedDB) and the unit tests. */
export function memoryHandleStore(): HandleStore & { readonly size: number } {
  const roots = new Map<string, RootValue>();
  const reviews = new Map<string, ReviewValue>();
  const meta = new Map<string, unknown>();
  const list = () => [...reviews].map(([key, v]) => ({ key, ...v })).sort(byNewest);
  return {
    get size() { return reviews.size; },
    roots: async () => [...roots].map(([key, v]) => ({ key, ...v })),
    putRoot: async ({ key, ...v }) => { roots.set(key, v); },
    deleteRoot: async (key) => { roots.delete(key); },
    reviews: async () => list(),
    review: async (key) => { const v = reviews.get(key); return v ? { key, ...v } : null; },
    putReview: async ({ key, ...v }) => {
      reviews.set(key, v);
      for (const old of list().slice(MAX_REVIEWS)) reviews.delete(old.key);
    },
    deleteReview: async (key) => { reviews.delete(key); },
    meta: async (name) => meta.get(name),
    setMeta: async (name, value) => { meta.set(name, value); },
  };
}

export type { FsDir, FsFile };

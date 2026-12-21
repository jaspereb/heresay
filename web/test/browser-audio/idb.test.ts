// The app database's connection (takes.ts): when another window deletes or upgrades the database, this window lets
// go of its connection, and the stores open a new one on their next use instead of failing until a reload.
// A small fake of IndexedDB in Node; capture.spec.ts does the same in a real browser.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { idbTakeStore, openAppDb, type Chunk } from '../../src/host/browser/takes.ts';

class FakeDb extends EventTarget {
  closed = false;
  onversionchange: ((e: Event) => void) | null = null;
  readonly objectStoreNames: { contains(n: string): boolean };
  private factory: FakeFactory;
  constructor(factory: FakeFactory) {
    super();
    this.factory = factory;
    this.objectStoreNames = { contains: (n) => factory.stores.has(n) };
  }
  createObjectStore(name: string): void { this.factory.stores.add(name); }
  close(): void { this.closed = true; } // like the browser: no 'close' event
  transaction(_store: string) {
    if (this.closed) throw Object.assign(new Error('The database connection is closing.'), { name: 'InvalidStateError' });
    const rows = this.factory.rows;
    const tx = { oncomplete: null as (() => void) | null, onabort: null as unknown, onerror: null as unknown, error: null,
      objectStore: () => ({
        put: (v: unknown, k: unknown) => { rows.set(JSON.stringify(k), [k, v]); return { result: undefined }; },
        getAllKeys: () => ({ get result() { return [...rows.values()].map(([k]) => k); } }),
        getAll: () => ({ get result() { return [...rows.values()].map(([, v]) => v); } }),
      }) };
    setImmediate(() => tx.oncomplete?.());
    return tx;
  }
}
class FakeFactory {
  stores = new Set<string>();
  rows = new Map<string, [unknown, unknown]>();
  connections: FakeDb[] = [];
  open(_name: string, _version: number) {
    const req = { result: null as FakeDb | null, error: null, onupgradeneeded: null as (() => void) | null,
      onsuccess: null as (() => void) | null, onerror: null as (() => void) | null };
    setImmediate(() => {
      const db = new FakeDb(this);
      this.connections.push(db);
      req.result = db;
      if (this.stores.size === 0) req.onupgradeneeded?.();
      req.onsuccess?.();
    });
    return req;
  }
}

const g = globalThis as unknown as { indexedDB?: unknown };
let factory: FakeFactory;
function useFake(): FakeFactory {
  factory = new FakeFactory();
  g.indexedDB = factory;
  return factory;
}
afterEach(() => { delete g.indexedDB; });

const chunk = (n: number): Chunk => ({ reviewKey: 'h-review01', mime: 'audio/mp4;codecs=mp4a.40.2', blob: new Blob([`c${n}`]),
  startedAt: 1, at: n * 1000, peakDbfs: -6, heard: true });

test('openAppDb makes the four stores, and on versionchange closes and says so with a close event', async () => {
  const f = useFake();
  const db = (await openAppDb()) as unknown as FakeDb;
  assert.deepEqual([...f.stores].sort(), ['meta', 'reviews', 'roots', 'takes']);
  let heard = 0;
  db.addEventListener('close', () => heard++);
  db.onversionchange!(new Event('versionchange'));
  assert.equal(db.closed, true, 'lets the other window delete or upgrade the database');
  assert.equal(heard, 1, 'every store holding this connection hears it has gone');
});

test('the take store opens a new connection after another window took the database away', async () => {
  const f = useFake();
  const store = idbTakeStore();
  await store.put('a-take0001', 0, chunk(0));
  f.connections[0]!.onversionchange!(new Event('versionchange')); // e.g. the site's data cleared in another window
  await store.put('a-take0001', 1, chunk(1));
  assert.equal(f.connections.length, 2);
  assert.deepEqual((await store.all()).map((c) => c.seq).sort(), [0, 1]);
});

test('the take store opens again when it finds its connection closed without a word', async () => {
  const f = useFake();
  const store = idbTakeStore();
  await store.put('a-take0002', 0, chunk(0));
  f.connections[0]!.close();
  await store.put('a-take0002', 1, chunk(1));
  assert.equal(f.connections.length, 2);
  assert.equal((await store.all()).length, 2);
});

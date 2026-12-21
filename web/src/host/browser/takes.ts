// The app's database, and recordings kept safe while they record (ARCH-2 §5.4, §10.2, §10.5).
//
// - openAppDb() is the one way anything opens IndexedDB `heresay-app`: BrowserHost's handle store uses it too, so the
//   stores always have the same shape, whichever page opened the database first.
// - Each chunk MediaRecorder hands over (one a second) goes into the `takes` store at once, under [audioId, seq]. A
//   closed page or a crash then loses at most the last second or so, and the next open joins the chunks back into a
//   take. Chunks carry the review's id (notes.json review.id), which stays the same whatever record or allowed folder
//   opens the review, so a take is found again even after Forget. Chunks nobody claimed in 30 days are deleted.
import type { AudioExt, FinishedTake } from './contracts.ts';
import { AUDIO_FORMATS, IDB_NAME, IDB_STORES, IDB_VERSION, TAKE_CAP_MS } from './names.ts';

/** Opens `heresay-app` at IDB_VERSION, creating any store that's missing (upgradeAppDb). */
export function openAppDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = () => upgradeAppDb(req.result);
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        // Another window is deleting the database (site data cleared) or upgrading it: let go so it can. close()
        // sends no 'close' event, so send one: every store holding this connection drops it and opens again on its
        // next use (takes here, handles in handles.ts).
        db.close();
        db.dispatchEvent(new Event('close'));
      };
      resolve(db);
    };
    req.onerror = () => reject(new Error(`E_IO: can't open the browser's storage (${req.error?.name ?? 'unknown'})`));
  });
}

/** Every store has out-of-line keys and no indexes; values never hold their own key. `roots` and `reviews` are keyed
 *  by their random 12-character key, `takes` by [audioId, seq], `meta` by name. */
export function upgradeAppDb(db: Pick<IDBDatabase, 'objectStoreNames' | 'createObjectStore'>): void {
  for (const name of Object.values(IDB_STORES)) {
    if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
  }
}

/** One chunk of a take, as kept in the `takes` store. */
export interface Chunk {
  reviewKey: string;
  mime: string;              // the recorder's type, e.g. 'audio/mp4;codecs=mp4a.40.2'
  blob: Blob;
  startedAt: number;         // when the take started, ms since 1970
  at: number;                // ms from the take's start to the end of this chunk
  peakDbfs: number | null;   // the loudest sample of the take so far; null: no level meter ran
  heard: boolean;            // some part of the take so far was louder than the silence line
}
export interface StoredChunk { audioId: string; seq: number; chunk: Chunk }

/** Where chunks are kept. The browser's is idbTakeStore(); tests pass one in memory. */
export interface TakeStore {
  put(audioId: string, seq: number, chunk: Chunk): Promise<void>;
  all(): Promise<StoredChunk[]>;
  clear(audioId: string): Promise<void>;
}

/** The `takes` store in IndexedDB. Opens the database the first time it's needed, and again once it was closed: by
 *  the browser ('close'), for another window (openAppDb's versionchange), or found closed when used. */
export function idbTakeStore(open: () => Promise<IDBDatabase> = openAppDb): TakeStore {
  let db: Promise<IDBDatabase> | null = null;
  const get = (): Promise<IDBDatabase> => {
    if (!db) {
      const p = open().then((d) => { d.addEventListener('close', () => { if (db === p) db = null; }); return d; });
      p.catch(() => { if (db === p) db = null; });
      db = p;
    }
    return db;
  };
  const transaction = async (mode: IDBTransactionMode): Promise<IDBTransaction> => {
    try {
      return (await get()).transaction(IDB_STORES.takes, mode);
    } catch (e) {
      if ((e as { name?: unknown } | null)?.name !== 'InvalidStateError') throw e;
      db = null; // closed under us: open again, once
      return (await get()).transaction(IDB_STORES.takes, mode);
    }
  };
  const run = async <T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const tx = await transaction(mode);
    const req = fn(tx.objectStore(IDB_STORES.takes));
    return new Promise<T>((resolve, reject) => {
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = tx.onerror = () => reject(new Error(`E_IO: ${tx.error?.name ?? 'the browser storage failed'}`));
    });
  };
  return {
    put: async (audioId, seq, chunk) => { await run('readwrite', (s) => s.put(chunk, [audioId, seq])); },
    all: async () => {
      const tx = await transaction('readonly');
      const s = tx.objectStore(IDB_STORES.takes);
      const keys = s.getAllKeys();
      const values = s.getAll();
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = tx.onerror = () => reject(new Error(`E_IO: ${tx.error?.name ?? 'the browser storage failed'}`));
      });
      const out: StoredChunk[] = [];
      keys.result.forEach((k, i) => {
        if (Array.isArray(k) && typeof k[0] === 'string' && typeof k[1] === 'number') {
          out.push({ audioId: k[0], seq: k[1], chunk: values.result[i] as Chunk });
        }
      });
      return out;
    },
    clear: async (audioId) => {
      await run('readwrite', (s) => s.delete(IDBKeyRange.bound([audioId, 0], [audioId, Number.MAX_SAFE_INTEGER])));
    },
  };
}

/** The file extension for a recorder type, or null for a type Heresay doesn't save. */
export function extFor(mime: string): AudioExt | null {
  const type = mime.split(';')[0]!.trim().toLowerCase();
  return AUDIO_FORMATS.find((f) => f.contentType === type)?.ext ?? null;
}

/** Chunks of a take nobody recovered in this long are deleted (the review was never opened again where it could
 *  be written). */
export const TAKE_EXPIRY_MS = 30 * 24 * 60 * 60_000;

/** Decides whether a recovered take is silent, from its bytes and what the level meter saw while it recorded
 *  (audio.ts's judgeSilence). Without one, the meter decides, and a take without a meter is never silent. */
export type JudgeSilence = (bytes: Uint8Array, meter: { peakDbfs: number; heard: boolean } | null) =>
  Promise<{ silent: boolean; peakDbfs: number }>;

const byMeter: JudgeSilence = async (_bytes, meter) =>
  meter ? { silent: !meter.heard, peakDbfs: meter.peakDbfs } : { silent: false, peakDbfs: 0 };

/** The takes of one review that a closed page or a crash cut off, each joined from its chunks, oldest first.
 *  `reviewKey`: the review's id, as the take was started with. `skip`: a take this page is recording right now.
 *  Also deletes, whatever their review, takes that can't be played (the first chunk, which holds the file's header,
 *  is missing) and takes older than TAKE_EXPIRY_MS. */
export async function joinLeftovers(store: TakeStore, reviewKey: string, skip?: string,
  o: { now?: number; judge?: JudgeSilence } = {}): Promise<FinishedTake[]> {
  const now = o.now ?? Date.now();
  const judge = o.judge ?? byMeter;
  const byId = new Map<string, StoredChunk[]>();
  for (const c of await store.all()) {
    if (c.audioId === skip) continue;
    const list = byId.get(c.audioId) ?? [];
    list.push(c);
    byId.set(c.audioId, list);
  }
  const takes: { startedAt: number; take: FinishedTake }[] = [];
  for (const [audioId, list] of byId) {
    list.sort((a, b) => a.seq - b.seq);
    const first = list[0]!.chunk;
    const last = list[list.length - 1]!.chunk;
    const ext = extFor(first.mime);
    if (list[0]!.seq !== 0 || !ext || now - first.startedAt > TAKE_EXPIRY_MS) {
      await store.clear(audioId).catch(() => {});
      continue;
    }
    if (first.reviewKey !== reviewKey) continue;
    const bytes = new Uint8Array(await new Blob(list.map((c) => c.chunk.blob)).arrayBuffer());
    const meter = last.peakDbfs !== null ? { peakDbfs: last.peakDbfs, heard: last.heard } : null;
    const { silent, peakDbfs } = await judge(bytes, meter);
    takes.push({ startedAt: first.startedAt, take: { audioId, bytes, ext, recording: {
      audioId, durationMs: Math.max(0, Math.min(TAKE_CAP_MS, Math.round(last.at))), peakDbfs, silent,
    } } });
  }
  return takes.sort((a, b) => a.startedAt - b.startedAt).map((t) => t.take);
}

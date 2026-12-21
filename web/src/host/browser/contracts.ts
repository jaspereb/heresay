// The contracts inside the browser app (ARCH-2 §19 W0), fixed before the workstreams start:
// - the subset of the File System Access API that BrowserHost uses, so the Node test shim and OPFS can stand in for it;
// - the pickers and the handle store, which the test entry replaces through BrowserHost's constructor (never a flag);
// - AudioCapture and Speech, which W-C builds and W-A's BrowserHost calls.
// Types only: nothing here runs.
import type { Recording, SpeechStatus } from '../host.ts';

// ---------- File System Access, the part BrowserHost uses ----------
// Real handles are cast to these in one place (the default pickers and the handle store). The test shim implements
// exactly this, so BrowserHost must not use anything that isn't here.

export type FsMode = 'read' | 'readwrite';
export type FsPermission = 'granted' | 'prompt' | 'denied';

export interface FsWritable {
  write(data: Uint8Array | Blob | string): Promise<void>;
  /** Puts the swap file (<name>.crswap) in place of the file, atomically. May reject (Windows: file in use). */
  close(): Promise<void>;
  /** Drops the swap file; the old file stays. */
  abort(): Promise<void>;
}

interface FsEntryBase {
  readonly name: string;
  isSameEntry(other: FsEntry): Promise<boolean>;
  queryPermission(o: { mode: FsMode }): Promise<FsPermission>;
  /** Only inside a click: may show the browser's prompt. */
  requestPermission(o: { mode: FsMode }): Promise<FsPermission>;
}
export interface FsFile extends FsEntryBase {
  readonly kind: 'file';
  getFile(): Promise<File>;
  createWritable(o?: { keepExistingData?: boolean }): Promise<FsWritable>;
}
export interface FsDir extends FsEntryBase {
  readonly kind: 'directory';
  /** Rejects NotFoundError when missing and create isn't set; TypeMismatchError when it's a folder. */
  getFileHandle(name: string, o?: { create?: boolean }): Promise<FsFile>;
  /** Rejects NotFoundError when missing and create isn't set; TypeMismatchError when it's a file. */
  getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<FsDir>;
  /** Rejects NotFoundError when missing; InvalidModificationError for a non-empty folder without recursive. */
  removeEntry(name: string, o?: { recursive?: boolean }): Promise<void>;
  entries(): AsyncIterable<[string, FsEntry]>;
  /** The names from this folder down to `other`, or null when it isn't inside. [] for this folder itself. */
  resolve(other: FsEntry): Promise<string[] | null>;
}
export type FsEntry = FsFile | FsDir;

// ---------- Pickers (ARCH-2 §5.1, §5.3, §5.6) ----------

export interface Pickers {
  /** showOpenFilePicker for one PDF. null: cancelled. */
  openPdf(): Promise<FsFile | null>;
  /** showDirectoryPicker({id, mode: 'readwrite', startIn}). null: cancelled (AbortError). */
  folder(o: { id: 'folder' | 'sample'; startIn: FsFile | 'documents' }): Promise<FsDir | null>;
  /** The PDF handles a drop holds (DataTransferItem.getAsFileSystemHandle), files only. */
  dropped(items: DataTransferItemList): Promise<FsFile[]>;
  /** launchQueue: files opened with Heresay from File Explorer. */
  onLaunch(cb: (files: FsFile[]) => void): void;
}

// ---------- Handle store (IndexedDB heresay-app; names in names.ts) ----------

export interface RootRecord { key: string; handle: FsDir; name: string; added: number }
export interface ReviewRecord {
  key: string;            // /^[0-9a-z]{12}$/, random
  rootKey: string;        // the RootRecord that holds the PDF
  path: string[];         // subfolders from the root to the PDF's folder; [] when the PDF sits in the root
  pdfName: string;
  pdfHandle: FsFile;
  reviewId: string | null;  // notes.json review.id once known (h-xxxxxxxx)
  lastOpened: number;
  isSample: boolean;
}
export interface HandleStore {
  roots(): Promise<RootRecord[]>;
  putRoot(r: RootRecord): Promise<void>;
  reviews(): Promise<ReviewRecord[]>;      // newest first
  review(key: string): Promise<ReviewRecord | null>;
  putReview(r: ReviewRecord): Promise<void>;   // keeps at most MAX_REVIEWS, dropping the oldest
  deleteReview(key: string): Promise<void>;
  /** Drops an allowed folder; Forget calls it when no other review uses that folder (SECURITY-2 §7). */
  deleteRoot(key: string): Promise<void>;
  meta(name: string): Promise<unknown>;
  setMeta(name: string, value: unknown): Promise<void>;
}

// ---------- Audio (W-C) ----------

export type AudioExt = 'm4a' | 'webm';
export interface FinishedTake { audioId: string; bytes: Uint8Array; ext: AudioExt; recording: Recording }

export interface AudioCapture {
  /** Opens the mic (getUserMedia) and starts the recorder. Resolves with the very track the recorder records, so the
   *  recogniser listens to the same stream (it must never open the mic itself). Rejects with "E_MIC_DENIED: …",
   *  "E_NO_MIC: …" or "E_BUSY: …". Chunks go to IndexedDB as they come, under this review's key. */
  start(audioId: string, reviewKey: string): Promise<MediaStreamTrack>;
  /** Stops and joins the take. The caller writes audio/<audioId>.<ext>, then calls clear(audioId). Rejects
   *  "E_NOT_RECORDING: …" when nothing is recording. */
  stop(): Promise<FinishedTake>;
  /** Stops and throws the take away, chunks included. */
  cancel(): Promise<void>;
  /** 20 times a second while recording. device: the track's label when the browser gives one. */
  onLevel(cb: (dbfs: number, device?: string) => void): () => void;
  /** The take stopped by itself: 5:00 reached (cap) or the mic went away (device). The caller then calls stop(). */
  onEnded(cb: (reason: 'cap' | 'device') => void): () => void;
  /** Takes cut off by a closed page or a crash, joined from their chunks. */
  leftovers(reviewKey: string): Promise<FinishedTake[]>;
  /** Deletes a take's chunks once its file is safely written. */
  clear(audioId: string): Promise<void>;
}

// ---------- Speech (W-C). On this computer only: every recogniser has processLocally set (ARCH-2 §11.2). ----------

export interface SpeechResult {
  text: string | null;      // null: no words
  locale: string;           // e.g. 'en-AU'
  error?: 'no-model' | 'unavailable' | 'failed';
}
export interface Speech {
  /** Never 'denied': there's no separate speech permission in the browser. */
  status(): Promise<SpeechStatus>;
  /** The speech pack download. Only inside a click. Status goes 'downloading', then 'ready' through onStatus. */
  install(): Promise<void>;
  /** reason 'no-words': two takes in a row with sound gave no words, so speech is off until the next reload. */
  onStatus(cb: (s: SpeechStatus, reason?: 'no-words') => void): () => void;
  /** Starts recognising a take on the recorder's own track. Does nothing unless status is 'ready'. */
  listen(audioId: string, track: MediaStreamTrack): void;
  /** Stops listening and gives the words. heardSound: the take wasn't silent (for the no-words rule). */
  finish(audioId: string, heardSound: boolean): Promise<SpeechResult>;
  cancel(audioId: string): void;
  /** Recognises a saved recording by playing it, silently and at normal speed, into a track. One at a time. */
  transcribeFile(bytes: Uint8Array, ext: AudioExt): Promise<SpeechResult>;
}

// ---------- BrowserHost's constructor ----------

/** entry-browser.ts passes nothing, so the real browser APIs are used. Only entry-browser-test.ts passes these. */
export interface BrowserHostDeps {
  pickers?: Pickers;
  handles?: HandleStore;
  audio?: AudioCapture;
  speech?: Speech;
  now?: () => number;
}

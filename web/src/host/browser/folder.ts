// The notes folder beside a PDF, in the browser (ARCH-2 §6.1–§6.5): the twin of ReviewFolder.swift. Makes a new folder
// exactly as the Mac app does, opens an existing one (finishing a stopped round start, putting back a damaged or
// deleted notes.json from the backup), reads and writes its files safely, and starts rounds.
import type { NotesFile } from '../../protocol/types.ts';
import { ID, LIMITS } from '../../protocol/types.ts';
import type { FsDir, FsFile } from './contracts.ts';
import { APP_SWAP_LEFTOVER, AUDIO_FORMATS, MAX_PDF_BYTES, MEDIA_SWAP_LEFTOVER } from './names.ts';
import { AGENT_INSTRUCTIONS_TEMPLATE, browserFill } from '../../core/instructions.ts';
import { decodeNotesLenient, encodeNotes, validateNotes, validateRoundStart, validateWrite } from '../../core/validate.ts';
import { NOT_UTF8, utf8Body } from '../../core/check.ts';
import type { Backups } from './backup.ts';
import {
  ProtocolError, asProtocol, dirOrNull, fail, fileOrNull, filesMatching, kindOf, listEntries, makeDirs, readBytes,
  readFileBytes, removeIfEmpty, removeIfThere, sha256, utf8Text, writeBytes, writeText, type WriteOptions,
} from './fsutil.ts';
import { clearNext, finishRoundStart, readLivePdf, stageRound, stagedRound } from './rounds.ts';

export type FolderFile = 'notes' | 'text' | 'agent';
const FILE_NAME: Record<FolderFile, string> = { notes: 'notes.json', text: 'text.json', agent: 'agent.json' };
const MAX_BYTES: Record<FolderFile, number> = { notes: LIMITS.jsonBytes, text: LIMITS.textJsonBytes, agent: LIMITS.jsonBytes };
const MAX_CROP_BASE64 = 3 * 1024 * 1024;
const MAX_AUDIO_BYTES = 64 * 1024 * 1024;
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** history/round-N/, and the swap files a stopped round start leaves in it. */
const ROUND_DIR = /^round-[1-9][0-9]{0,5}$/;
const ROUND_SWAP_LEFTOVER = /^(document\.pdf|notes\.json|text\.json|agent\.json)(\.[0-9]+)?\.crswap$/;

/** The PDF's name without `.pdf` (any case), plus `.heresay`. */
export function folderNameFor(pdfName: string): string {
  const stem = pdfName.toLowerCase().endsWith('.pdf') ? pdfName.slice(0, -4) : pdfName;
  return `${stem}.heresay`;
}

/** "h-" and 8 random base-36 characters, from the browser's secure generator. */
export function randomBase36(count: number): string {
  const chars = '0123456789abcdefghijklmnopqrstuvwxyz';
  let out = '';
  while (out.length < count) {
    const bytes = crypto.getRandomValues(new Uint8Array(count * 2));
    for (const b of bytes) if (b < 252 && out.length < count) out += chars[b % 36]; // 252 = 7 × 36: no bias
  }
  return out;
}

export const isAudioId = (id: string): boolean => ID.noteAudio.test(id) || ID.reply.test(id);

export interface FolderOptions {
  /** notes.json's `app`: "Heresay <version>". */
  appName: string;
  /** Where backups live; null: none (tests). */
  backups: Backups | null;
  /** The folder's backup identity: "<root key>/<path inside the root>/<name>.heresay". */
  identity: string;
  /** The review id this PDF last had (the record's): finds the backup when the identity has changed since. */
  reviewId?: string | null;
  /** For notes.broken-<time>.json. */
  now?: () => number;
  write?: WriteOptions;
}

/** A failed read of notes.json at open, with its format when the JSON gave one. */
class NotesUnreadable extends Error {
  readonly format: number;
  constructor(format: number, message: string) { super(message); this.format = format; }
}

export class BrowserFolder {
  readonly dir: FsDir;
  readonly pdfDir: FsDir;
  readonly pdfName: string;
  readonly name: string;
  readonly readOnly: boolean;
  /** Set when open() put a damaged notes.json aside (its new name) and restored the backup's copy. */
  restoredBrokenNotes: string | null = null;
  readonly #o: FolderOptions;
  #round: number;
  #roundSha: string;
  /** Every write and round start runs after the one before it settles (BUGS-2 §1, §2). */
  #queue: Promise<unknown> = Promise.resolve();
  readonly reviewId: string;

  private constructor(pdfDir: FsDir, pdfName: string, dir: FsDir, notes: NotesFile, readOnly: boolean, o: FolderOptions) {
    this.pdfDir = pdfDir;
    this.pdfName = pdfName;
    this.dir = dir;
    this.name = dir.name;
    this.readOnly = readOnly;
    this.#o = o;
    this.#round = notes.round.n;
    this.#roundSha = notes.round.pdfSha256;
    this.reviewId = notes.review.id;
  }

  get round(): number { return this.#round; }
  get roundSha(): string { return this.#roundSha; }
  get options(): FolderOptions { return this.#o; }

  /** The review id in the notes folder beside `pdfName` (notes.json, or a staged copy), read without changing
   *  anything; null when there is no folder or no notes.json that reads. For the review's lock before open. */
  static async peekReviewId(pdfDir: FsDir, pdfName: string): Promise<string | null> {
    try {
      const dir = await dirOrNull(pdfDir, folderNameFor(pdfName));
      return dir ? (await readNotes(dir)).notes.review.id : null;
    } catch {
      return null;
    }
  }

  /** Runs `fn` once every write and round start before it has settled, so a save can't land in the middle of a round
   *  start, and its round check sees the round the one before it left. */
  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => {});
    return run;
  }

  // ---------------------------------------------------------------- opening

  /**
   * Opens the notes folder beside `pdfName` in `pdfDir`, or makes it. A folder deleted while Heresay was closed comes
   * back from its backup rather than starting again.
   */
  static async open(pdfDir: FsDir, pdfName: string, o: FolderOptions): Promise<BrowserFolder> {
    try {
      const name = folderNameFor(pdfName);
      const existing = await dirOrNull(pdfDir, name);
      if (existing) return await BrowserFolder.#openExisting(pdfDir, pdfName, existing, o);
      if ((await kindOf(pdfDir, name)) === 'file') throw fail('E_IO', `${name} is a file, not a folder`);
      const backup = o.backups ? await o.backups.find(o.identity, o.reviewId, pdfName) : null;
      if (backup) {
        const dir = await makeDirs(pdfDir, [name]);
        if (await o.backups!.restoreMissing(dir, backup)) return await BrowserFolder.#openExisting(pdfDir, pdfName, dir, o);
        await removeIfEmpty(pdfDir, name).catch(() => {});
      }
      return await BrowserFolder.#create(pdfDir, pdfName, o);
    } catch (e) {
      throw asProtocol(e, `couldn't open the notes for ${pdfName}`);
    }
  }

  static async #create(pdfDir: FsDir, pdfName: string, o: FolderOptions): Promise<BrowserFolder> {
    const pdf = await fileOrNull(pdfDir, pdfName);
    if (!pdf) throw fail('E_NOT_FOUND', `${pdfName} is not a file`);
    const size = (await pdf.getFile()).size;
    if (size > MAX_PDF_BYTES) throw fail('E_TOO_LARGE', 'the PDF is larger than 500 MB');
    const name = folderNameFor(pdfName);
    const dir = await makeDirs(pdfDir, [name]);
    try {
      // The same files, in the same order, as ReviewFolder.create.
      const round1 = await makeDirs(dir, ['history', 'round-1']);
      const bytes = await readFileBytes(pdf, MAX_PDF_BYTES);
      await writeBytes(round1, 'document.pdf', bytes, o.write);
      const copy = await readBytes(round1, 'document.pdf', MAX_PDF_BYTES);
      if (!copy) throw fail('E_IO', "couldn't copy the PDF");
      const notes: NotesFile = {
        format: 1, app: o.appName, review: { id: `h-${randomBase36(8)}`, pdf: `../${pdfName}` },
        round: { n: 1, pdfSha256: await sha256(copy) }, send: null, nextNumber: 1, notes: [], decisions: {}, check: [],
      };
      const folder = new BrowserFolder(pdfDir, pdfName, dir, notes, false, o);
      await folder.writeFolderFiles();
      await writeText(dir, 'notes.json', encodeNotes(notes), o.write);
      return folder;
    } catch (e) {
      // Don't leave a half-made folder behind.
      await undoCreate(pdfDir, name).catch(() => {});
      throw e;
    }
  }

  static async #openExisting(pdfDir: FsDir, pdfName: string, dir: FsDir, o: FolderOptions, depth = 0): Promise<BrowserFolder> {
    if ((await kindOf(dir, 'notes.json')) === 'missing' && (await kindOf(dir, '.next')) === 'missing') {
      // An agent's build or a sync deleted notes.json: put back what the backup has.
      const backup = o.backups ? await o.backups.find(o.identity, o.reviewId, pdfName) : null;
      if (backup) await o.backups!.restoreMissing(dir, backup);
    }
    let brokenNotes: string | null = null;
    let read: { notes: NotesFile; format: number };
    try {
      read = await readNotes(dir);
    } catch (e) {
      if (!(e instanceof NotesUnreadable)) throw e;
      if (e.format > 1) throw fail('E_READ_ONLY', 'these notes are from a newer Heresay; update Heresay to open them');
      // notes.json is damaged: keep it aside and put back the backup's copy, if there is one that reads.
      brokenNotes = await restoreBrokenNotes(dir, pdfName, o);
      if (!brokenNotes) throw fail('E_INVALID', 'notes.json is damaged and there is no backup of it');
      read = await readNotes(dir);
    }
    const readOnly = read.format > 1;
    if (!readOnly && (await kindOf(dir, '.next')) !== 'missing') {
      if (await stagedRound(dir)) {
        // A round start that stopped half way.
        if (depth > 2) throw fail('E_IO', "the last round start can't be finished");
        const tmp = new BrowserFolder(pdfDir, pdfName, dir, read.notes, false, o);
        await finishRoundStart(dir, () => tmp.writeFolderFiles(), o.write);
        return BrowserFolder.#openExisting(pdfDir, pdfName, dir, o, depth + 1);
      }
      await clearNext(dir); // staging never finished, so the old round is intact
    }
    if (!readOnly && read.notes.review.pdf !== `../${pdfName}`) {
      // The PDF and its folder were renamed together: point review.pdf at the PDF again, or agents are refused.
      await updatePdfReference(dir, `../${pdfName}`, o.write);
    }
    const folder = new BrowserFolder(pdfDir, pdfName, dir, read.notes, readOnly, o);
    folder.restoredBrokenNotes = brokenNotes;
    if (!readOnly) await folder.writeFolderFiles();
    return folder;
  }

  /** `.gitignore` ("*") and AGENT-INSTRUCTIONS.md (the browser's fill) when missing or out of date. */
  async writeFolderFiles(): Promise<void> {
    const ignore = await readBytes(this.dir, '.gitignore', 1024).catch(() => null);
    if (!ignore || new TextDecoder().decode(ignore) !== '*\n') await writeText(this.dir, '.gitignore', '*\n', this.#o.write);
    const text = browserFill(AGENT_INSTRUCTIONS_TEMPLATE, this.pdfName);
    const current = await readBytes(this.dir, 'AGENT-INSTRUCTIONS.md', 1 << 20).catch(() => null);
    if (!current || new TextDecoder().decode(current) !== text) {
      await writeText(this.dir, 'AGENT-INSTRUCTIONS.md', text, this.#o.write);
    }
  }

  /** Removes swap files of the app's own files that a closed tab or a crash left (APP_SWAP_LEFTOVER,
   *  MEDIA_SWAP_LEFTOVER). Only after this page holds the review's lock: another window may be writing them. */
  async removeSwapLeftovers(): Promise<string[]> {
    const removed: string[] = [];
    const sweep = async (dir: FsDir | null, pattern: RegExp, prefix: string): Promise<void> => {
      if (!dir) return;
      for (const name of await filesMatching(dir, pattern)) {
        await removeIfThere(dir, name).catch(() => {});
        removed.push(prefix + name);
      }
    };
    if (this.readOnly) return removed;
    await sweep(this.dir, APP_SWAP_LEFTOVER, '');
    await sweep(await dirOrNull(this.dir, 'crops'), MEDIA_SWAP_LEFTOVER, 'crops/');
    await sweep(await dirOrNull(this.dir, 'audio'), MEDIA_SWAP_LEFTOVER, 'audio/');
    // A round start stopped while copying into history/ leaves swap files there too.
    const history = await dirOrNull(this.dir, 'history');
    if (history) {
      for (const [name, entry] of await listEntries(history)) {
        if (entry.kind !== 'directory' || !ROUND_DIR.test(name)) continue;
        await sweep(entry, ROUND_SWAP_LEFTOVER, `history/${name}/`);
        await sweep(await dirOrNull(entry, 'crops'), MEDIA_SWAP_LEFTOVER, `history/${name}/crops/`);
      }
    }
    return removed;
  }

  // ---------------------------------------------------------------- the bridge's file commands

  /** `file.read`: the file's text, or null when it doesn't exist. agent.json: a byte order mark is dropped, and bytes
   *  that aren't UTF-8 are E_INVALID with the sentence check prints (PROTOCOL.md §13.4). */
  async read(file: FolderFile): Promise<string | null> {
    try {
      const bytes = await readBytes(this.dir, FILE_NAME[file], MAX_BYTES[file]);
      if (!bytes) return null;
      if (file === 'agent') {
        const body = utf8Body(bytes);
        if (!body) throw fail('E_INVALID', NOT_UTF8);
        return new TextDecoder().decode(body);
      }
      return utf8Text(bytes, FILE_NAME[file]);
    } catch (e) {
      throw asProtocol(e, `couldn't read ${FILE_NAME[file]}`);
    }
  }

  /** agent.json's exact bytes (≤ 5 MB), for the check and its hash; null when there is none. */
  async agentBytes(): Promise<Uint8Array | null> {
    return readBytes(this.dir, 'agent.json', LIMITS.jsonBytes);
  }

  /** `file.write` for notes or text: the same checks as Swift's (core/validate.ts), then an atomic write. */
  async write(file: 'notes' | 'text', json: string): Promise<void> {
    this.#writable();
    return this.#serial(async () => {
      // Checked here, in turn: a round start queued before this save has moved the round on.
      validateWrite(file, json, { round: this.#round, reviewId: this.reviewId, sha: this.#roundSha });
      try {
        await writeText(this.dir, FILE_NAME[file], json, this.#o.write);
      } catch (e) {
        throw asProtocol(e, `couldn't save ${FILE_NAME[file]}`);
      }
    });
  }

  /** `file.writeCrop`: crops/<note id>.png, after Swift's checks. */
  async writeCrop(noteId: string, pngBase64: string): Promise<void> {
    this.#writable();
    if (!ID.note.test(noteId)) throw fail('E_INVALID', 'bad note id');
    if (pngBase64.length > MAX_CROP_BASE64) throw fail('E_TOO_LARGE', 'the crop is too large');
    let png: Uint8Array;
    try {
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(pngBase64) || pngBase64.length % 4 !== 0) throw new Error('bad');
      const bin = atob(pngBase64);
      png = Uint8Array.from(bin, c => c.charCodeAt(0));
    } catch {
      throw fail('E_INVALID', 'the crop is not base64');
    }
    if (png.length > LIMITS.cropBytes) throw fail('E_TOO_LARGE', 'the crop is over 2 MB');
    if (!PNG.every((b, i) => png[i] === b)) throw fail('E_INVALID', 'the crop is not a PNG');
    return this.#serial(async () => {
      try {
        await writeBytes(await makeDirs(this.dir, ['crops']), `${noteId}.png`, png, this.#o.write);
      } catch (e) {
        throw asProtocol(e, `couldn't save the crop for ${noteId}`);
      }
    });
  }

  /**
   * `round.start`: files the current round into history/round-N/ and starts round N+1 (PROTOCOL.md §7, §13.1).
   * Checks both files as Swift does, stages them with the live PDF in .next/ (E_PDF_CHANGED if the PDF moved on),
   * then finishes the swap. A stop at any point is finished the next time the folder opens.
   */
  async startRound(notesJson: string, textJson: string): Promise<void> {
    this.#writable();
    return this.#serial(async () => {
      const { notes, text } = validateRoundStart(notesJson, textJson, this.#round, this.reviewId);
      try {
        await stageRound(this.dir, async () => {
          const live = await readLivePdf(this.pdfDir, this.pdfName);
          if (!live) throw fail('E_NOT_FOUND', `${this.pdfName} has gone`);
          return live;
        }, text.pdfSha256, notesJson, textJson, this.#round, this.#o.write);
        await finishRoundStart(this.dir, () => this.writeFolderFiles(), this.#o.write);
      } catch (e) {
        // The new notes.json may have landed before the failure: the round is what the disk says (BUGS-2 §1).
        await this.#rereadRound();
        throw asProtocol(e, "couldn't start the next round");
      }
      this.#round = notes.round.n;
      this.#roundSha = notes.round.pdfSha256;
    });
  }

  /** Takes the round from the top-level notes.json, when it reads and is this review's. A staged copy doesn't count:
   *  until it has landed, the old round's notes.json is the one to save to. */
  async #rereadRound(): Promise<void> {
    try {
      const bytes = await readBytes(this.dir, 'notes.json', LIMITS.jsonBytes);
      if (!bytes || bytes.length === 0) return;
      const { notes } = decodeNotesLenient(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (notes.review.id !== this.reviewId) return;
      this.#round = notes.round.n;
      this.#roundSha = notes.round.pdfSha256;
    } catch {
      // keep what we had
    }
  }

  // ---------------------------------------------------------------- PDFs and audio

  /** history/round-N/document.pdf: the round's copy. */
  async currentPdf(): Promise<Uint8Array> {
    try {
      const round = await dirOrNull(this.dir, 'history').then(h => (h ? dirOrNull(h, `round-${this.#round}`) : null));
      const bytes = round ? await readBytes(round, 'document.pdf', MAX_PDF_BYTES) : null;
      if (!bytes) throw fail('E_NOT_FOUND', "this round's copy of the PDF is missing");
      return bytes;
    } catch (e) {
      throw asProtocol(e, "couldn't read this round's copy of the PDF");
    }
  }

  /** The live PDF beside the folder, read fresh. E_NOT_FOUND while it's missing. */
  async livePdf(): Promise<Uint8Array> {
    try {
      const bytes = await readLivePdf(this.pdfDir, this.pdfName);
      if (!bytes) throw fail('E_NOT_FOUND', `${this.pdfName} is missing`);
      return bytes;
    } catch (e) {
      throw asProtocol(e, `couldn't read ${this.pdfName}`);
    }
  }

  /** The live PDF's handle, or null while it's missing. */
  async livePdfHandle(): Promise<FsFile | null> {
    return fileOrNull(this.pdfDir, this.pdfName).catch(() => null);
  }

  /** A recording's bytes and type: audio/<id>.m4a first, else .webm; null when there is neither. */
  async audio(id: string): Promise<{ bytes: Uint8Array; contentType: string } | null> {
    if (!isAudioId(id)) throw fail('E_INVALID', 'bad audio id');
    const dir = await dirOrNull(this.dir, 'audio');
    if (!dir) return null;
    for (const f of AUDIO_FORMATS) {
      const bytes = await readBytes(dir, `${id}.${f.ext}`, MAX_AUDIO_BYTES);
      if (bytes) return { bytes, contentType: f.contentType };
    }
    return null;
  }

  /** Writes audio/<id>.<ext> atomically. */
  async writeAudio(id: string, ext: 'm4a' | 'webm', bytes: Uint8Array): Promise<void> {
    if (!isAudioId(id)) throw fail('E_INVALID', 'bad audio id');
    this.#writable();
    if (bytes.length > MAX_AUDIO_BYTES) throw fail('E_TOO_LARGE', 'the recording is too large');
    try {
      await writeBytes(await makeDirs(this.dir, ['audio']), `${id}.${ext}`, bytes, this.#o.write);
    } catch (e) {
      throw asProtocol(e, `couldn't save the recording ${id}`);
    }
  }

  /** True when audio/<id>.m4a or .webm exists. */
  async hasAudio(id: string): Promise<boolean> {
    const dir = await dirOrNull(this.dir, 'audio');
    if (!dir) return false;
    for (const f of AUDIO_FORMATS) if ((await kindOf(dir, `${id}.${f.ext}`)) === 'file') return true;
    return false;
  }

  /** The folder still exists, with notes.json or a staged round. */
  async present(): Promise<boolean> {
    try {
      const again = await dirOrNull(this.pdfDir, this.name);
      if (!again) return false;
      if ((await kindOf(again, 'notes.json')) === 'file') return true;
      return (await kindOf(again, '.next')) === 'directory';
    } catch {
      return false;
    }
  }

  /** Puts back whatever is missing from the folder from its backup (the poller's restore). True when anything came
   *  back. Does nothing while the PDF's own folder is gone. */
  async restoreFromBackup(): Promise<boolean> {
    if (!this.#o.backups) return false;
    try {
      await listEntries(this.pdfDir); // the PDF's folder must still be there
      const backup = await this.#o.backups.find(this.#o.identity, this.reviewId, this.pdfName);
      if (!backup) return false;
      const dir = await makeDirs(this.pdfDir, [this.name]);
      return await this.#o.backups.restoreMissing(dir, backup);
    } catch {
      return false;
    }
  }

  /**
   * Makes the folder again after it was deleted with no backup to restore from (the poller's "gone" with backups off):
   * the folder, this round's copy of the PDF while the live PDF is still that version, .gitignore and
   * AGENT-INSTRUCTIONS.md. The page then writes notes.json and text.json from what it holds. True when it was made.
   * Does nothing while the PDF's own folder is gone.
   */
  async remake(): Promise<boolean> {
    if (this.readOnly) return false;
    return this.#serial(async () => {
      try {
        await listEntries(this.pdfDir);
        const dir = await makeDirs(this.pdfDir, [this.name]);
        const round = await makeDirs(dir, ['history', `round-${this.#round}`]);
        if (!(await fileOrNull(round, 'document.pdf'))) {
          const live = await readLivePdf(this.pdfDir, this.pdfName).catch(() => null);
          if (live && (await sha256(live)) === this.#roundSha) await writeBytes(round, 'document.pdf', live, this.#o.write);
        }
        await this.writeFolderFiles();
        return true;
      } catch {
        return false;
      }
    });
  }

  /** The folder as it is now on disk (it may have been deleted and made again since open). */
  async currentDir(): Promise<FsDir> {
    return (await dirOrNull(this.pdfDir, this.name)) ?? this.dir;
  }

  /** Mirrors the folder into its backup. */
  async backup(): Promise<void> {
    if (!this.#o.backups) return;
    await this.#o.backups.backup(await this.currentDir(), this.reviewId, this.#o.identity, this.pdfName);
  }

  #writable(): void {
    if (this.readOnly) throw fail('E_READ_ONLY', 'these notes are from a newer Heresay; update Heresay to change them');
  }
}

/** notes.json, read leniently, or the staged copy during an interrupted round start. */
async function readNotes(dir: FsDir): Promise<{ notes: NotesFile; format: number }> {
  let bytes = await readBytes(dir, 'notes.json', LIMITS.jsonBytes);
  // Empty: a round start stopped just as the new copy was coming in (asking for it with create makes it at once).
  if (!bytes || (bytes.length === 0 && (await kindOf(dir, '.next')) === 'directory')) {
    const next = await dirOrNull(dir, '.next');
    bytes = next ? await readBytes(next, 'notes.json', LIMITS.jsonBytes) : null;
  }
  if (!bytes) throw fail('E_NOT_FOUND', `${dir.name} has no notes.json`);
  let read: { notes: NotesFile; format: number };
  try {
    read = decodeNotesLenient(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (e) {
    const format = (e as { format?: number }).format ?? 0;
    throw new NotesUnreadable(format, "notes.json can't be read");
  }
  if (!ID.review.test(read.notes.review.id)) throw new NotesUnreadable(0, 'notes.json has a bad review id');
  return read;
}

/** Rewrites notes.json's review.pdf, changing nothing else. Leaves a file that doesn't pass the strict checks alone. */
async function updatePdfReference(dir: FsDir, ref: string, o?: WriteOptions): Promise<void> {
  try {
    const bytes = await readBytes(dir, 'notes.json', LIMITS.jsonBytes);
    if (!bytes) return;
    const notes = validateNotes(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    notes.review.pdf = ref;
    const out = encodeNotes(notes);
    validateNotes(out);
    await writeText(dir, 'notes.json', out, o);
  } catch {
    // as Swift: leave it
  }
}

const utcStamp = (ms: number): string => {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
};

/** Moves a damaged notes.json aside as notes.broken-<UTC time>.json and copies the backup's in, when the backup has
 *  one that reads. Returns the damaged file's new name, or null (then nothing changed). */
async function restoreBrokenNotes(dir: FsDir, pdfName: string, o: FolderOptions): Promise<string | null> {
  if (!o.backups) return null;
  const backup = await o.backups.find(o.identity, o.reviewId, pdfName);
  if (!backup) return null;
  const saved = await readBytes(backup, 'notes.json', LIMITS.jsonBytes).catch(() => null);
  if (!saved) return null;
  try {
    decodeNotesLenient(new TextDecoder('utf-8', { fatal: true }).decode(saved));
  } catch {
    return null;
  }
  const aside = `notes.broken-${utcStamp((o.now ?? Date.now)())}.json`;
  try {
    const damaged = await readBytes(dir, 'notes.json', Number.MAX_SAFE_INTEGER);
    if (damaged) await writeBytes(dir, aside, damaged, o.write);
    await writeBytes(dir, 'notes.json', saved, o.write);
  } catch {
    return null;
  }
  return aside;
}

export { ProtocolError };

/** Takes back a folder #create made part way: only the files it writes, then each folder if that left it empty. */
async function undoCreate(pdfDir: FsDir, name: string): Promise<void> {
  const dir = await dirOrNull(pdfDir, name);
  if (!dir) return;
  const history = await dirOrNull(dir, 'history');
  const round1 = history ? await dirOrNull(history, 'round-1') : null;
  if (round1) await removeIfThere(round1, 'document.pdf');
  if (history) await removeIfEmpty(history, 'round-1');
  await removeIfEmpty(dir, 'history');
  for (const f of ['notes.json', 'AGENT-INSTRUCTIONS.md', '.gitignore']) await removeIfThere(dir, f);
  await removeIfEmpty(pdfDir, name);
}

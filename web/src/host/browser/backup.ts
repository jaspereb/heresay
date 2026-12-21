// Backups of review folders in the origin's private file system (OPFS), the browser's twin of ReviewBackup.swift
// (ARCH-2 §6.6), mirrored to backups/<review id>-<first 8 hex of SHA-256 of the folder's identity>/. Only the
// protocol's own files are copied (SECURITY-2 §2): notes.json, text.json, agent.json, AGENT-INSTRUCTIONS.md,
// .gitignore, audio/<id>.m4a|webm and history/round-N/ (document.pdf, the three JSON files and crops/). The current
// crops/ is left out, as the Mac leaves it out: the page makes crops again. Anything else an agent or a build puts in
// the folder is never walked or copied. An agent's build that
// deletes the notes folder loses nothing: the poller puts it back.
//
// The identity is "<root key>/<path inside the root>/<name>.heresay": a page can't see full paths, so the random key of
// the allowed folder stands in for where it is on disk.
import type { FsDir } from './contracts.ts';
import { OPFS_BACKUPS } from './names.ts';
import { ID } from '../../protocol/types.ts';
import {
  copyFile, dirOrNull, fileOrNull, isQuota, listEntries, makeDirs, readBytes, removeIfThere, sha256, writeText,
} from './fsutil.ts';

/** The backup's own record: whose folder it is, and the stamp of every file it holds. */
const RECORD = '.backup.json';
/** Top-level files that may legitimately disappear; notes.json is never removed from a backup. */
const MIRRORED_TOP = ['text.json', 'agent.json', 'AGENT-INSTRUCTIONS.md', '.gitignore'];
const TOP_FILE = /^(notes\.json|text\.json|agent\.json|AGENT-INSTRUCTIONS\.md|\.gitignore)$/;
const CROP_FILE = /^n-[0-9a-z]{8}\.png$/;
const AUDIO_FILE = /^(n-[0-9a-z]{8}-[1-9][0-9]{0,3}|u-[0-9a-z]{8})\.(m4a|webm)$/;
const ROUND_DIR = /^round-[1-9][0-9]{0,5}$/;
const ROUND_FILE = /^(document\.pdf|notes\.json|text\.json|agent\.json)$/;

/** The size caps: a file over `maxFileBytes`, or one that would take the backup past `maxTotalBytes`, is skipped and
 *  reported once. */
export interface BackupLimits { maxFileBytes: number; maxTotalBytes: number }
export const BACKUP_LIMITS: BackupLimits = { maxFileBytes: 128 << 20, maxTotalBytes: 1 << 30 };

/** "<review id>-<first 8 hex of SHA-256 of identity>". */
export async function backupName(reviewId: string, identity: string): Promise<string | null> {
  if (!ID.review.test(reviewId)) return null; // it comes from a file anyone can write: never a path otherwise
  return `${reviewId}-${(await sha256(identity)).slice(0, 8)}`;
}

/** Relative paths of the protocol's own files under `root`, most important first. Swap files never match. */
async function protocolFiles(root: FsDir): Promise<string[]> {
  const out: string[] = [];
  const files = async (dir: FsDir | null, prefix: string, pattern: RegExp): Promise<void> => {
    if (!dir) return;
    for (const [name, entry] of await listEntries(dir)) if (entry.kind === 'file' && pattern.test(name)) out.push(prefix + name);
  };
  await files(root, '', TOP_FILE);
  await files(await dirOrNull(root, 'audio'), 'audio/', AUDIO_FILE);
  const history = await dirOrNull(root, 'history');
  if (history) {
    for (const [name, entry] of await listEntries(history)) {
      if (entry.kind !== 'directory' || !ROUND_DIR.test(name)) continue;
      await files(entry, `history/${name}/`, ROUND_FILE);
      await files(await dirOrNull(entry, 'crops'), `history/${name}/crops/`, CROP_FILE);
    }
  }
  return out;
}

async function at(root: FsDir, rel: string, create: boolean): Promise<{ dir: FsDir; name: string } | null> {
  const parts = rel.split('/');
  const name = parts.pop()!;
  let dir: FsDir | null = root;
  for (const p of parts) {
    dir = create ? await makeDirs(dir, [p]) : await dirOrNull(dir, p);
    if (!dir) return null;
  }
  return { dir, name };
}

interface Record { format: 1; folder: string; pdf: string; files: { [rel: string]: string } }

export class Backups {
  readonly #root: () => Promise<FsDir>;
  readonly #log: (message: string) => void;
  readonly #limits: BackupLimits;
  /** Set after the storage is full: backups stop for this session (logged once). */
  #off = false;
  /** Files already reported as too big, so each is reported once. */
  readonly #reported = new Set<string>();

  /** `root`: the origin's private file system (navigator.storage.getDirectory()). */
  constructor(root: () => Promise<FsDir>, log: (message: string) => void = m => console.warn(m), limits: Partial<BackupLimits> = {}) {
    this.#root = root;
    this.#log = log;
    this.#limits = { ...BACKUP_LIMITS, ...limits };
  }

  get off(): boolean { return this.#off; }

  async #backups(): Promise<FsDir> { return makeDirs(await this.#root(), [OPFS_BACKUPS]); }

  /**
   * Mirrors the protocol's own files of `folder` into its backup. Copies only what changed (by size and modification
   * time). Does nothing while notes.json is missing, so a half-deleted folder never wipes the backup.
   */
  async backup(folder: FsDir, reviewId: string, identity: string, pdfName: string): Promise<void> {
    if (this.#off) return;
    const name = await backupName(reviewId, identity);
    if (!name || !(await fileOrNull(folder, 'notes.json'))) return;
    try {
      const dest = await makeDirs(await this.#backups(), [name]);
      const record = await readRecord(dest);
      const seen = new Set<string>();
      let total = 0;
      for (const rel of await protocolFiles(folder)) {
        seen.add(rel);
        const src = await at(folder, rel, false);
        const file = src && (await fileOrNull(src.dir, src.name));
        if (!file) continue;
        let size: number, stamp: string;
        try {
          const f = await file.getFile();
          size = f.size;
          stamp = `${f.size}:${f.lastModified}`;
        } catch { continue; } // gone since the listing
        if (size > this.#limits.maxFileBytes || total + size > this.#limits.maxTotalBytes) {
          this.#tooBig(`${name}/${rel}`, rel, size);
          continue;
        }
        total += size;
        const dst = (await at(dest, rel, true))!;
        if (record.files[rel] === stamp && (await fileOrNull(dst.dir, dst.name))) continue;
        await copyFile(file, dst.dir, dst.name);
        record.files[rel] = stamp;
      }
      for (const top of MIRRORED_TOP) {
        if (seen.has(top)) continue;
        await removeIfThere(dest, top);
        delete record.files[top];
      }
      record.folder = identity;
      record.pdf = pdfName;
      await writeText(dest, RECORD, JSON.stringify(record));
    } catch (e) {
      if (!isQuota(e) && !(e instanceof Error && /disk is full/.test(e.message))) throw e;
      this.#off = true;
      this.#log("Heresay's backups are off for now: the browser's storage for this site is full.");
    }
  }

  #tooBig(key: string, rel: string, size: number): void {
    if (this.#reported.has(key)) return;
    this.#reported.add(key);
    this.#log(`Heresay didn't back up ${rel}: at ${Math.ceil(size / (1 << 20))} MB it's over the backup's size limit.`);
  }

  /**
   * The backup made from the folder with this identity, or null. Failing that, a backup of the review `reviewId` (the
   * record's last review id) made for a PDF named `pdfName`: the same folder reached through another allowed folder,
   * which gives it another identity (BUGS-2 §4).
   */
  async find(identity: string, reviewId?: string | null, pdfName?: string): Promise<FsDir | null> {
    const key = `-${(await sha256(identity)).slice(0, 8)}`;
    let backups: FsDir;
    try { backups = await this.#backups(); } catch { return null; }
    let fallback: FsDir | null = null;
    for (const [name, entry] of await listEntries(backups)) {
      if (entry.kind !== 'directory' || !/^h-[0-9a-z]{8}-[0-9a-f]{8}$/.test(name)) continue;
      if (name.endsWith(key)) {
        if ((await readRecord(entry)).folder === identity) return entry;
      } else if (!fallback && reviewId && pdfName !== undefined && name.startsWith(`${reviewId}-`)) {
        if ((await readRecord(entry)).pdf === pdfName) fallback = entry;
      }
    }
    return fallback;
  }

  /** Copies every protocol file of `backup` that is missing from `folder`. True when anything was copied. */
  async restoreMissing(folder: FsDir, backup: FsDir): Promise<boolean> {
    let restored = false;
    for (const rel of await protocolFiles(backup)) {
      const dst = await at(folder, rel, false).catch(() => null);
      if (dst && (await fileOrNull(dst.dir, dst.name).catch(() => null))) continue;
      try {
        const src = (await at(backup, rel, false))!;
        const file = await fileOrNull(src.dir, src.name);
        if (!file) continue;
        const target = (await at(folder, rel, true))!;
        await copyFile(file, target.dir, target.name);
        restored = true;
      } catch {
        continue;
      }
    }
    return restored;
  }
}

async function readRecord(dir: FsDir): Promise<Record> {
  const empty: Record = { format: 1, folder: '', pdf: '', files: {} };
  try {
    const bytes = await readBytes(dir, RECORD, 4 << 20);
    if (!bytes) return empty;
    const v = JSON.parse(new TextDecoder().decode(bytes)) as Partial<Record>;
    const files: Record['files'] = {};
    if (v.files && typeof v.files === 'object') {
      for (const [k, s] of Object.entries(v.files)) if (typeof s === 'string') files[k] = s;
    }
    return { format: 1, folder: typeof v.folder === 'string' ? v.folder : '', pdf: typeof v.pdf === 'string' ? v.pdf : '', files };
  } catch {
    return empty;
  }
}

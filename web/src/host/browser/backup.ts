// Backups of review folders in the origin's private file system (OPFS), the browser's twin of ReviewBackup.swift
// (ARCH-2 §6.6): the folder minus crops/, .next/, .agent.lock, check.json and swap files, mirrored to
// backups/<review id>-<first 8 hex of SHA-256 of the folder's identity>/. An agent's build that deletes the notes
// folder loses nothing: the poller puts it back.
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
/** Never mirrored: big and remade (crops), work in progress, or the app's own report that is remade at open. */
const SKIP_TOP = new Set(['crops', '.next', '.agent.lock', 'check.json']);
/** Top-level files that may legitimately disappear; notes.json is never removed from a backup. */
const MIRRORED_TOP = ['text.json', 'agent.json', 'AGENT-INSTRUCTIONS.md', '.gitignore'];

interface Record { format: 1; folder: string; pdf: string; files: { [rel: string]: string } }

/** "<review id>-<first 8 hex of SHA-256 of identity>". */
export async function backupName(reviewId: string, identity: string): Promise<string | null> {
  if (!ID.review.test(reviewId)) return null; // it comes from a file anyone can write: never a path otherwise
  return `${reviewId}-${(await sha256(identity)).slice(0, 8)}`;
}

/** Relative paths of the files under `root`, skipping swap files, leftover temporary files and `skipTop`. */
async function filesIn(root: FsDir, skipTop: ReadonlySet<string>): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: FsDir, prefix: string): Promise<void> => {
    for (const [name, entry] of await listEntries(dir)) {
      if (prefix === '' && skipTop.has(name)) continue;
      if (name.startsWith('.') && name.includes('.tmp-')) continue;
      if (entry.kind === 'file') out.push(prefix + name);
      else await walk(entry, `${prefix}${name}/`);
    }
  };
  await walk(root, '');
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

export class Backups {
  readonly #root: () => Promise<FsDir>;
  readonly #log: (message: string) => void;
  /** Set after the storage is full: backups stop for this session (logged once). */
  #off = false;

  /** `root`: the origin's private file system (navigator.storage.getDirectory()). */
  constructor(root: () => Promise<FsDir>, log: (message: string) => void = m => console.warn(m)) {
    this.#root = root;
    this.#log = log;
  }

  get off(): boolean { return this.#off; }

  async #backups(): Promise<FsDir> { return makeDirs(await this.#root(), [OPFS_BACKUPS]); }

  /**
   * Mirrors `folder` into its backup. Copies only what changed (by size and modification time). Does nothing while
   * notes.json is missing, so a half-deleted folder never wipes the backup.
   */
  async backup(folder: FsDir, reviewId: string, identity: string, pdfName: string): Promise<void> {
    if (this.#off) return;
    const name = await backupName(reviewId, identity);
    if (!name || !(await fileOrNull(folder, 'notes.json'))) return;
    try {
      const dest = await makeDirs(await this.#backups(), [name]);
      const record = await readRecord(dest);
      const seen = new Set<string>();
      for (const rel of await filesIn(folder, SKIP_TOP)) {
        if (rel.endsWith('.caf')) continue;
        seen.add(rel);
        const src = await at(folder, rel, false);
        const file = src && (await fileOrNull(src.dir, src.name));
        if (!file) continue;
        let stamp: string;
        try {
          const f = await file.getFile();
          stamp = `${f.size}:${f.lastModified}`;
        } catch { continue; } // gone since the listing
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

  /** The backup made from the folder with this identity, or null. */
  async find(identity: string): Promise<FsDir | null> {
    const key = `-${(await sha256(identity)).slice(0, 8)}`;
    let backups: FsDir;
    try { backups = await this.#backups(); } catch { return null; }
    for (const [name, entry] of await listEntries(backups)) {
      if (entry.kind !== 'directory' || !name.endsWith(key) || !ID.review.test(name.slice(0, -key.length))) continue;
      if ((await readRecord(entry)).folder === identity) return entry;
    }
    return null;
  }

  /** Copies every file of `backup` that is missing from `folder`. True when anything was copied. */
  async restoreMissing(folder: FsDir, backup: FsDir): Promise<boolean> {
    let restored = false;
    for (const rel of await filesIn(backup, new Set([RECORD]))) {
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

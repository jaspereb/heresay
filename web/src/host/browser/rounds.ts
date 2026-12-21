// Starting a round (ARCH-2 §6.4, PROTOCOL.md §7 and §13.1): the browser's twin of ReviewFolder.startRound and
// finishRoundStart. Staging writes everything into .next/, with round.json last; finishing files the old round away
// and moves the new one in. A browser can't rename a folder, so every move is copy then remove, and every step
// checks what is already done, so a page closed or crashed at any point is finished at the next open.
import type { FsDir } from './contracts.ts';
import { CHECK_FILE, MAX_PDF_BYTES } from './names.ts';
import { LIMITS } from '../../protocol/types.ts';
import {
  dirOrNull, fail, kindOf, makeDirs, moveEntry, readBytes, readFileBytes, removeIfThere, sameBytes, sha256, stampOf,
  writeBytes, writeText, type WriteOptions,
} from './fsutil.ts';

const NEXT = '.next';

/** Reads `.next/round.json`: {"from": N, "to": N+1}. Throws E_IO when it's there but broken; null when it's missing. */
export async function stagedRound(folder: FsDir): Promise<{ from: number; to: number } | null> {
  const next = await dirOrNull(folder, NEXT);
  if (!next) return null;
  const bytes = await readBytes(next, 'round.json', 1024).catch(() => { throw fail('E_IO', '.next/round.json is broken'); });
  // Empty: the page closed while writing it (asking for a file with create makes it at once), so staging never
  // finished and the old round is intact.
  if (!bytes || bytes.length === 0) return null;
  let v: unknown;
  try { v = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw fail('E_IO', '.next/round.json is broken'); }
  const o = v as { from?: unknown; to?: unknown } | null;
  const from = o?.from, to = o?.to;
  if (typeof from !== 'number' || typeof to !== 'number' || !Number.isInteger(from) || to !== from + 1 || from < 1) {
    throw fail('E_IO', '.next/round.json is broken');
  }
  return { from, to };
}

/**
 * Stages the new round in .next/: the live PDF's bytes (refused with E_PDF_CHANGED unless they hash to `sha`), then
 * notes.json and text.json, then round.json last: its presence means "staging is complete, finish the swap".
 * Anything that fails removes .next/ again, so the old round stays as it was.
 */
export async function stageRound(folder: FsDir, live: () => Promise<Uint8Array>, sha: string, notesJson: string,
  textJson: string, from: number, o?: WriteOptions): Promise<void> {
  await removeIfThere(folder, NEXT, true);
  const next = await makeDirs(folder, [NEXT]);
  try {
    const pdf = await live();
    if ((await sha256(pdf)) !== sha) {
      throw fail('E_PDF_CHANGED', 'the PDF changed again; try once it has finished building');
    }
    await writeBytes(next, 'document.pdf', pdf, o);
    await writeText(next, 'notes.json', notesJson, o);
    await writeText(next, 'text.json', textJson, o);
    await writeText(next, 'round.json', `{"from":${from},"to":${from + 1}}`, o);
  } catch (e) {
    await removeIfThere(folder, NEXT, true).catch(() => {});
    throw e;
  }
}

/** The top-level `name` is the staged copy coming in: an empty file (made by asking for it with create) or the same
 *  bytes as the staged one. */
async function isArriving(folder: FsDir, next: FsDir, name: string): Promise<boolean> {
  const top = await stampOf(folder, name);
  if (top?.size === 0) return true;
  return sameBytes(folder, name, next, name, LIMITS.textJsonBytes);
}

/**
 * The swap after staging, as finishRoundStart in Swift, plus the browser's own last steps: delete check.json (it
 * describes the old round) and rewrite AGENT-INSTRUCTIONS.md (`writeFolderFiles`), then remove .next/. Safe to run
 * again after a stop at any point. Does nothing when .next/round.json isn't there.
 */
export async function finishRoundStart(folder: FsDir, writeFolderFiles: () => Promise<void>, o?: WriteOptions): Promise<boolean> {
  const staged = await stagedRound(folder);
  if (!staged) return false;
  const next = (await dirOrNull(folder, NEXT))!;
  const history = await makeDirs(folder, ['history']);
  const old = await makeDirs(history, [`round-${staged.from}`]);
  const now = await makeDirs(history, [`round-${staged.to}`]);
  await moveEntry(next, 'document.pdf', now, 'document.pdf', o);

  const notesStaged = (await kindOf(next, 'notes.json')) === 'file';
  const textStaged = (await kindOf(next, 'text.json')) === 'file';
  // The old round's files go to history; text.json and notes.json only while their new copies are still staged.
  // Once the new notes.json is in, a top-level agent.json belongs to the new round.
  const moves: [string, boolean][] = [['agent.json', notesStaged], ['crops', notesStaged], ['text.json', textStaged],
    ['notes.json', notesStaged]];
  for (const [name, go] of moves) {
    if (!go || (await kindOf(folder, name)) === 'missing') continue;
    // The new round's copy already on its way in (empty, or the same as the staged one): the old one is in history
    // already. Leave it for the move in below.
    if ((name === 'text.json' || name === 'notes.json') && (await isArriving(folder, next, name))) continue;
    await moveEntry(folder, name, old, name, o);
  }
  if (textStaged) await moveEntry(next, 'text.json', folder, 'text.json', o);
  // notes.json last: the moment it lands, the new round has begun.
  if (notesStaged) await moveEntry(next, 'notes.json', folder, 'notes.json', o);
  await removeIfThere(folder, CHECK_FILE);
  await writeFolderFiles();
  await removeIfThere(folder, NEXT, true);
  return true;
}

/** The live PDF's bytes, through its folder's handle (a fresh read every time), capped at 500 MB. */
export async function readLivePdf(pdfDir: FsDir, pdfName: string): Promise<Uint8Array | null> {
  const f = await pdfDir.getFileHandle(pdfName).catch(() => null);
  if (!f || f.kind !== 'file') return null;
  try {
    return await readFileBytes(f, MAX_PDF_BYTES);
  } catch (e) {
    if (e instanceof Error && /^E_TOO_LARGE/.test(e.message)) throw fail('E_TOO_LARGE', 'the PDF is larger than 500 MB');
    if (e instanceof Error && /^E_NOT_FOUND/.test(e.message)) return null;
    throw e;
  }
}

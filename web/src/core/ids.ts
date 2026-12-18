// Ids (PROTOCOL.md §2): review h-xxxxxxxx, note n-xxxxxxxx, user reply u-xxxxxxxx, note take n-xxxxxxxx-<take>.
import { ID } from '../protocol/types.ts';

const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';

/** 8 random characters from [0-9a-z], from the platform's secure random source (no modulo bias). */
export function randomPart(): string {
  let out = '';
  const buf = new Uint8Array(16);
  while (out.length < 8) {
    crypto.getRandomValues(buf);
    for (const b of buf) {
      if (b < 252 && out.length < 8) out += ALPHABET[b % 36];
    }
  }
  return out;
}

function fresh(prefix: 'h' | 'n' | 'u', taken?: { has(id: string): boolean }): string {
  for (;;) {
    const id = `${prefix}-${randomPart()}`;
    if (!taken?.has(id)) return id;
  }
}

export const newReviewId = (): string => fresh('h');
export const newNoteId = (taken?: { has(id: string): boolean }): string => fresh('n', taken);
export const newReplyId = (taken?: { has(id: string): boolean }): string => fresh('u', taken);

/** The audio id of a note's take: n-xxxxxxxx-<take>, take 1–9999. */
export function takeId(noteId: string, take: number): string {
  if (!ID.note.test(noteId) || !Number.isInteger(take) || take < 1 || take > 9999) throw new Error(`bad take ${noteId} ${take}`);
  return `${noteId}-${take}`;
}

/** The take number of a note's audio id, or 0 when it isn't one. */
export function takeOf(audioId: string | null | undefined): number {
  if (!audioId || !ID.noteAudio.test(audioId)) return 0;
  return Number(audioId.slice(audioId.lastIndexOf('-') + 1));
}

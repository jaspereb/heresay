// One window per review (ARCH-2 §5.7): Web Locks, taken with ifAvailable and held for the page's life. The lock goes
// when the page closes or crashes, so a stale one can't keep a review shut. There's no lock against agents.
import { lockForReview, lockForReviewId } from './names.ts';

/** The part of navigator.locks used here. */
export interface LockManagerLike {
  request(name: string, options: { ifAvailable: boolean }, cb: (lock: unknown) => unknown): Promise<unknown>;
}

/** Takes `name` if nobody holds it. Resolves with a function that lets it go, or null when another page holds it. */
export function holdLock(name: string, locks: LockManagerLike): Promise<(() => void) | null> {
  return new Promise((resolve, reject) => {
    locks.request(name, { ifAvailable: true }, (lock) => {
      if (!lock) {
        resolve(null);
        return undefined;
      }
      // The lock is held until this promise settles: never, unless released.
      return new Promise<void>((release) => resolve(() => release()));
    }).catch(reject);
  });
}

/** The review's two locks: its record key, then its review id (the same PDF reached through two allowed folders). */
export class ReviewLocks {
  readonly #locks: LockManagerLike;
  readonly #held: (() => void)[] = [];

  constructor(locks: LockManagerLike) { this.#locks = locks; }

  /** False when another window has the review open. */
  async takeKey(key: string): Promise<boolean> { return this.#take(lockForReview(key)); }
  async takeReviewId(reviewId: string): Promise<boolean> { return this.#take(lockForReviewId(reviewId)); }

  /** Lets every lock go (close review). */
  releaseAll(): void {
    for (const release of this.#held.splice(0)) release();
  }

  async #take(name: string): Promise<boolean> {
    const release = await holdLock(name, this.#locks);
    if (!release) return false;
    this.#held.push(release);
    return true;
  }
}

/** Locks within one page only: where navigator.locks is missing (an old Node in tests). Shared by every caller that
 *  passes the same object, so tests can stand two "windows" side by side. */
export function memoryLocks(): LockManagerLike {
  const held = new Set<string>();
  return {
    request(name, options, cb) {
      if (held.has(name)) {
        if (options.ifAvailable) return Promise.resolve(cb(null));
        return Promise.reject(new Error('memoryLocks only supports ifAvailable'));
      }
      held.add(name);
      return Promise.resolve(cb({ name })).finally(() => held.delete(name));
    },
  };
}

/** navigator.locks when the browser has it, else locks within this page. */
export function defaultLocks(): LockManagerLike {
  const n = (globalThis as { navigator?: { locks?: LockManagerLike } }).navigator;
  return n?.locks ?? memoryLocks();
}

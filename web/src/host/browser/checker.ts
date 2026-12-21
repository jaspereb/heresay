// check.json (ARCH-2 §8, PROTOCOL.md §13.2): what `heresay-mcp check` would print about the review, written into the
// folder while it's open, so an agent with no Heresay tools can check its own work. agentSha256 ties the report to
// the exact bytes of agent.json it checked; agentStamp echoes that file's "stamp", which an agent can compare with
// Read alone (a hash needs a shell command, which an agent may not be allowed to run).
import type { NotesFile, TextFile } from '../../protocol/types.ts';
import { LIMITS } from '../../protocol/types.ts';
import { CHECK_DEBOUNCE_MS, CHECK_FILE, MAX_PDF_BYTES } from './names.ts';
import { checkReport, finish, utf8Body, type CheckOutcome, type PdfState } from '../../core/check.ts';
import { decodeNotesLenient, decodeTextLenient } from '../../core/validate.ts';
import type { FsDir } from './contracts.ts';
import { ProtocolError, kindOf, readBytes, sameStamp, sha256, stampOf, writeText, type Stamp } from './fsutil.ts';

/** check.json, in the schema's key order (protocol/schema/check.schema.json, closed). */
export interface CheckFile {
  format: 1;
  app: string;
  agentSha256: string | null;
  agentStamp: string | null;
  round: number;
  send: number;
  step: 'answer' | 'apply' | null;
  ok: boolean;
  lines: string[];
}

/** The most agent.json bytes read just to hash them; checkReport refuses anything over 5 MB with its own line. */
const MAX_AGENT_HASH_BYTES = 64 * 1024 * 1024;
const TOO_LARGE = "agent.json is larger than 5 MB. Remove what you don't need from it.";
const NOT_REGULAR = 'agent.json is not a regular file. Remove it and call start again.';
const MIN_GAP_MS = 1000;

/** agent.json's optional "stamp" (PROTOCOL.md §13.2): 1 to 64 characters, none of them a control, format, line or
 *  paragraph separator character, or half a surrogate pair. */
export const AGENT_STAMP = /^[^\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]{1,64}$/u;

/** The "stamp" in these agent.json bytes, or null: no file, not UTF-8 JSON, over 5 MB, or no valid stamp. Never an
 *  error: the stamp only tells the agent which write a report is about. */
export function agentStampOf(bytes: Uint8Array | null): string | null {
  if (!bytes || bytes.length > LIMITS.jsonBytes) return null;
  const body = utf8Body(bytes);
  if (!body) return null;
  let v: unknown;
  try { v = JSON.parse(new TextDecoder().decode(body)); } catch { return null; }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const stamp = (v as { stamp?: unknown }).stamp;
  return typeof stamp === 'string' && AGENT_STAMP.test(stamp) ? stamp : null;
}

/** What the check reads: the folder as it is now, and the live PDF. */
export interface CheckSource {
  folder(): Promise<FsDir>;
  pdf(): { dir: FsDir; name: string };
  writable(): boolean;
}

/** The PDF's state for the apply step, hashed only when its size or time changed. */
export class PdfStateCache {
  #stamp: Stamp | null = null;
  #sha: string | null = null;

  async state(dir: FsDir, name: string, roundSha: string): Promise<PdfState> {
    const stamp = await stampOf(dir, name);
    if (!stamp) return 'missing';
    if (!sameStamp(stamp, this.#stamp) || this.#sha === null) {
      const bytes = await readBytes(dir, name, MAX_PDF_BYTES).catch(() => null);
      if (!bytes) return 'missing';
      this.#sha = await sha256(bytes);
      this.#stamp = stamp;
    }
    return this.#sha === roundSha ? 'unchanged' : 'rebuilt';
  }
}

/** Builds check.json from the files on disk. null when notes.json can't be read (then nothing is written). */
export async function buildCheck(src: CheckSource, appName: string, pdfCache: PdfStateCache): Promise<CheckFile | null> {
  const folder = await src.folder();
  const notesBytes = await readBytes(folder, 'notes.json', LIMITS.jsonBytes).catch(() => null);
  if (!notesBytes) return null;
  let notes: NotesFile;
  try {
    notes = decodeNotesLenient(new TextDecoder('utf-8', { fatal: true }).decode(notesBytes)).notes;
  } catch {
    return null;
  }
  let text: TextFile | null = null;
  const textBytes = await readBytes(folder, 'text.json', LIMITS.textJsonBytes).catch(() => null);
  if (textBytes) {
    try { text = decodeTextLenient(new TextDecoder('utf-8', { fatal: true }).decode(textBytes)); } catch { text = null; }
  }

  let agentSha256: string | null = null;
  let agentStamp: string | null = null;
  let outcome: CheckOutcome;
  const kind = await kindOf(folder, 'agent.json').catch(() => 'missing' as const);
  if (kind === 'directory') {
    outcome = finish([NOT_REGULAR], 1);
  } else {
    let bytes: Uint8Array | null = null;
    let tooLarge = false;
    try {
      bytes = await readBytes(folder, 'agent.json', MAX_AGENT_HASH_BYTES);
    } catch (e) {
      if (!(e instanceof ProtocolError && e.code === 'E_TOO_LARGE')) throw e;
      tooLarge = true;
    }
    if (bytes) {
      agentSha256 = await sha256(bytes);
      agentStamp = agentStampOf(bytes);
    }
    if (tooLarge) {
      outcome = finish([TOO_LARGE], 1);
    } else {
      // Hashing the PDF can take a moment, so only the apply step, which reports it, does it.
      const pdf: PdfState = notes.send?.next === 'apply'
        ? await pdfCache.state(src.pdf().dir, src.pdf().name, notes.round.pdfSha256) : 'unchanged';
      outcome = checkReport(notes, text, bytes, pdf);
    }
  }
  return {
    format: 1, app: appName, agentSha256, agentStamp, round: notes.round.n, send: notes.send?.seq ?? 0,
    step: notes.send?.next ?? null, ok: outcome.code === 0, lines: outcome.lines,
  };
}

export interface CheckerOptions {
  appName: string;
  now?: () => number;
  /** Called after each write, with what was written (tests, and the page's own use). */
  onWritten?: (c: CheckFile) => void;
  onError?: (e: unknown) => void;
}

/**
 * Writes check.json when asked: debounced 300 ms, at most one write a second, the newest state winning (each run reads
 * the files fresh). A request during a run makes one more run afterwards.
 */
export class Checker {
  readonly #src: CheckSource;
  readonly #o: CheckerOptions;
  readonly #pdf = new PdfStateCache();
  #timer: ReturnType<typeof setTimeout> | null = null;
  #running: Promise<void> | null = null;
  #again = false;
  #lastWrite = -Infinity;
  #last: string | null = null;
  #stopped = false;

  constructor(src: CheckSource, o: CheckerOptions) {
    this.#src = src;
    this.#o = o;
  }

  #now(): number { return (this.#o.now ?? Date.now)(); }

  /** Asks for a check soon. */
  request(): void {
    if (this.#stopped) return;
    if (this.#running) { this.#again = true; return; }
    if (this.#timer) return;
    const wait = Math.max(CHECK_DEBOUNCE_MS, this.#lastWrite + MIN_GAP_MS - this.#now());
    this.#timer = setTimeout(() => { this.#timer = null; void this.#run(); }, wait);
  }

  /** Checks now, skipping the wait (at open and after a round start), and resolves once check.json is written. */
  async now(): Promise<void> {
    if (this.#timer) { clearTimeout(this.#timer); this.#timer = null; }
    while (this.#running) await this.#running;
    await this.#run();
  }

  /** Forgets what was written last (after a round start deleted check.json), so the next check writes again. */
  forget(): void { this.#last = null; }

  /** Resolves once nothing is pending (tests). */
  async idle(): Promise<void> {
    while (this.#timer || this.#running) {
      if (this.#running) await this.#running;
      else await new Promise(r => setTimeout(r, 20));
    }
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }

  #run(): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    const run = (async () => {
      try {
        if (!this.#src.writable()) return;
        const c = await buildCheck(this.#src, this.#o.appName, this.#pdf);
        if (!c) return;
        const json = JSON.stringify(c);
        const folder = await this.#src.folder();
        if (json === this.#last && (await kindOf(folder, CHECK_FILE)) === 'file') return;
        await writeText(folder, CHECK_FILE, json);
        this.#last = json;
        this.#lastWrite = this.#now();
        this.#o.onWritten?.(c);
      } catch (e) {
        this.#o.onError?.(e);
      }
    })();
    this.#running = run;
    return run.finally(() => {
      this.#running = null;
      if (this.#again) {
        this.#again = false;
        this.request();
      }
    });
  }
}

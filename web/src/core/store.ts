// The store: everything about one review, in memory, saved through the Host (ARCHITECTURE §3, PROTOCOL.md §3–8).
// The UI reads `store.state` and calls the actions below; it never writes notes.json itself.
//
//   const session = await host.session();
//   const doc = await loadPdf({ url: host.pdfUrl('current') });        // pdf/viewer.ts
//   const store = await openStore({ host, session, doc });
//   store.subscribe(state => render(state));
import type { Host, Recording, Session } from '../host/host.ts';
import type {
  Anchor, Change, ChangeId, CheckItem, DiffHunk, Finished, Message, MessageKind, Note, NoteId, NoteStatus, Point,
  Box, Reply, SendInfo, TextFile, Verdict,
} from '../protocol/types.ts';
import { FORBIDDEN_CONTROL, FORMAT, LIMITS, isQuoteChange } from '../protocol/types.ts';
import type { AgentFile, Decision, NotesFile } from '../protocol/types.ts';
import { indexPage, placeQuote, quoteToPage, type PageIndex } from './anchor.ts';
import { wordDiff } from './diff.ts';
import { newNoteId, newReplyId, newReviewId, takeId, takeOf } from './ids.ts';
import { applyMessage, browserApplyMessage, browserFixRequest, browserSendMessage, fixRequest, jsonErrorOffset, lineOf, sendMessage } from './messages.ts';
import { NO_CONTEXT, nearbyText, type PageItems } from './nearby.ts';
import { prepareRound } from './rounds.ts';
import { indexAgent, NEEDS_YOU, noteStatus, type AgentIndex } from './status.ts';
import { contentOf, emptySnapshot, UndoStack, type NoteContent, type Snapshot, type UndoEntry } from './undo.ts';

// ------------------------------------------------------------------------------------------------ the published API

/** Where a new note goes: a pin (its tip), a box, or the whole document. Positions are page fractions. */
export type Placement =
  | { page: number; anchor: Point | Box }
  | { page: null };

/** What the store needs from the open PDF. `PdfDoc` (pdf/viewer.ts) implements it. */
export interface StoreDoc {
  readonly pageCount: number;
  /** text.json for this PDF (PROTOCOL.md §4), tagged with `sha256`. */
  textFile(sha256: string): Promise<TextFile>;
  /** A page's text and its items' boxes, for nearby text (§9.4). */
  pageItems(page: number): Promise<PageItems>;
  /** A crop of the area around a note as a base64 PNG, 1,000 px wide, the pin or box drawn in blue (§9.5). */
  renderCrop(page: number, anchor: Anchor): Promise<string>;
}

export type SaveState =
  | { state: 'saved' }
  | { state: 'saving' }
  /** "Couldn't save note 4. It's kept in memory." [Try again] → retrySave(). */
  | { state: 'failed'; message: string; noteNumber: number | null };

/** One change from the agent, as the UI shows it. */
/** An accepted change with no quote to find in the new version (`describe`): the Check list asks to check it by eye. */
export interface ByEyeItem {
  change: ChangeId;
  /** null: a change to the whole document. */
  page: number | null;
  /** The agent's words: untrusted, show as text only. */
  describe: string;
}

export interface ChangeView {
  id: ChangeId;
  /** Exactly as the agent wrote it. Text is untrusted: show it with textContent only. */
  change: Change;
  noteId: NoteId;
  /** The note's number. */
  number: number;
  /** null while undecided. */
  verdict: Verdict | null;
  /** 'quote' replaces text on the page; 'describe' is a non-text change (sidebar only, plus `area` if given). */
  kind: 'quote' | 'describe';
  /** The page it's on, or null (a described change with no page). */
  page: number | null;
  /** Where the quote is on `page`, in page-text offsets (text.json); null for described changes and quotes not found.
   *  Draw it with PdfView.rangeRects(page, at.start, at.end). */
  at: { start: number; end: number } | null;
  /** 'not-found': "Not found on the page, so it's shown only here." 'ambiguous': "This text appears more than once on
   *  the page. Shown at the first one." */
  flag: 'not-found' | 'ambiguous' | null;
  /** The word diff in page-text offsets on `page`: strike [start, end), show `insert` after it; start == end is a caret.
   *  Empty when `at` is null. */
  hunks: DiffHunk[];
  /** The same diff in offsets of the quote itself, for drawing it in the sidebar. Empty for described changes. */
  quoteHunks: DiffHunk[];
  /** The dashed box of a described change, page fractions, or null. */
  area: Box | null;
}

/** One item of a note's thread after the note itself, in order (PROTOCOL.md §6). */
export type ThreadItem =
  | { from: 'you'; kind: 'reply'; rev: number; reply: Reply }
  | { from: 'agent'; kind: 'change'; rev: number; change: ChangeView }
  | { from: 'agent'; kind: MessageKind; rev: number; message: Message };

export interface NoteView {
  id: NoteId;
  number: number;
  /** The note as saved in notes.json. Read only. */
  note: Readonly<Note>;
  status: NoteStatus;
  /** no-reply, question or to-review: the pin shows "needs you", and J/K stop here. */
  needsYou: boolean;
  /** Replies, answers, questions, declines and changes, oldest first. Carried-over threads are in `note.earlier`. */
  thread: ThreadItem[];
  /** This note's changes in this round, in file order. */
  changes: ChangeView[];
  undecided: number;
  /** Audio is being recorded for this note (a first take, a re-record or a spoken reply) right now. */
  recording: boolean;
}

export interface BadItem {
  /** The item's id when it has a usable one. */
  id: string | null;
  /** Plain English, e.g. "names note 9, which doesn't exist". */
  reason: string;
}

export type AgentError =
  /** agent.json didn't parse 3 times in a row. `line` is 1-based when known. The last good copy is still shown. */
  | { kind: 'parse'; line: number | null; message: string; fixRequest: string }
  /** agent.json is for another round, so it's ignored as a whole. */
  | { kind: 'round'; fileRound: number; message: string }
  /** agent.json has a newer format than this app reads. */
  | { kind: 'format'; message: string };

export interface StoreState {
  session: Session;
  /** notes.json couldn't be read or has a newer format: nothing is saved. */
  readOnly: boolean;
  round: number;
  /** False when no page has any text ("This PDF has no text, so changes will show only in the sidebar."). */
  hasText: boolean;
  /** Notes that aren't deleted, in display order: whole-document notes first (by number), then by page, top to bottom. */
  notes: NoteView[];
  byId: ReadonlyMap<NoteId, NoteView>;
  /** Every valid change of this round, in display order (as `notes`). */
  changes: ChangeView[];
  /** Notes per status (hidden excluded), plus totals for the sidebar header ("5 to review · 12 done"). */
  counts: Record<Exclude<NoteStatus, 'hidden'>, number> & { total: number; needsYou: number; done: number };
  /** What Send would hand over: "Send 5 notes and 1 reply to agent". `transcribing` and `empty` count drafts that are
   *  still being transcribed or have no text ("2 notes are still being transcribed." / "2 notes have no text."). */
  toSend: { notes: number; replies: number; transcribing: number; empty: number };
  /** Accepted changes on notes that aren't deleted (Make version N appears once this is above 0). */
  accepted: number;
  undecided: number;
  send: SendInfo | null;
  agent: {
    /** agent.json's agent.name, e.g. "Claude Code". */
    name: string | null;
    finished: Finished | null;
    /** Nothing is waiting for the agent: it finished the latest Send (finished.send ≥ send.seq), or nothing has been
     *  sent in this round yet (send.seq carries over from earlier rounds, PROTOCOL §7, so it can't tell on its own). */
    caughtUp: boolean;
    /** Date.now() when this window saw the latest finish, or null. Not saved (format 1 has no times). */
    repliedAt: number | null;
  };
  agentError: AgentError | null;
  /** Items from the agent that couldn't be shown ("2 replies from your agent couldn't be shown." [Details]). */
  badItems: BadItem[];
  /** The Check list (round 2 on). */
  check: CheckItem[];
  /** The changes accepted last round that have no quote to look for (`describe`, e.g. a box note's): the Check list
   *  says to check them by eye. Known only in the window that started this round (notes.json's check list holds
   *  quote changes only, PROTOCOL.md §7), so empty after a reload. */
  checkByEye: ByEyeItem[];
  save: SaveState;
  canUndo: boolean;
  canRedo: boolean;
  /** e.g. "Delete note 4", for Edit › Undo. */
  undoLabel: string | null;
  redoLabel: string | null;
  /** Takes cut off when the page closed, attached to their notes when this review opened again (browser app:
   *  "Recovered a recording from last time."). */
  recovered: number;
  /** The number of the note the last recovered take belongs to, or null. */
  recoveredNote: number | null;
}

export interface StoreEvents {
  /** The agent finished the latest Send: "Claude Code replied: 6 changes, 1 question, 1 answer." */
  replied: { name: string | null; changes: number; questions: number; answers: number; declines: number };
  /** A save failed (state.save says the same). */
  saveFailed: { message: string; noteNumber: number | null };
  agentError: AgentError;
}

/** What a hand-off copied. */
export interface HandOff {
  /** The message that was copied (for [Copy again]). */
  message: string;
  notes: number;
  replies: number;
  /** Make next version: how many accepted changes it asks for. */
  accepted: number;
  /** False when the host couldn't copy (the hand-off is saved anyway): offer [Copy again]. */
  copied: boolean;
}

export interface Store {
  /** The current state. A new object after every change; never mutate it. */
  readonly state: StoreState;
  /** Calls `fn` (in a microtask) after every batch of changes. Returns an unsubscribe function. */
  subscribe(fn: (state: StoreState) => void): () => void;
  on<E extends keyof StoreEvents>(event: E, cb: (data: StoreEvents[E]) => void): () => void;

  // ---- notes (each saves within 200 ms; the ones marked "undo" are one ⌘Z step)

  /** Places a note and saves it at once (undo). With `record`, it gets an audio id to pass to host.record() and its
   *  words arrive later; with `text`, it's a typed note. */
  addNote(at: Placement, how: { record: true } | { text: string }): { id: NoteId; number: number; audioId: string | null };
  /** Changes a note's words (undo). Marks the note "Not sent" if it was sent. */
  setText(id: NoteId, text: string): void;
  /** Moves a pin or a box, or resizes a box (undo), optionally to another page. Nearby text is taken again from the
   *  new spot. */
  move(id: NoteId, anchor: Point | Box, page?: number): void;
  /** Deletes a note (undo). Its number is never reused. */
  deleteNote(id: NoteId): void;
  /** Starts a re-record: returns the new take's audio id for host.record(). The old take stays until recorded(). */
  beginRetake(id: NoteId): string;
  /** A recording finished (host.stopRecording(), or the recordingStopped event, which the store also handles): attaches
   *  the take or spoken reply and asks the host to transcribe it. A re-record becomes one undo step. Safe to call twice. */
  recorded(rec: Recording): void;
  /** A recording was cancelled (esc) or failed to start: a re-record keeps the old take, a new note keeps no audio (the
   *  UI deletes it or lets the user type), a spoken reply is removed. */
  recordingCancelled(audioId: string): void;

  // ---- replies

  /** Adds a reply to a note's thread: typed, or spoken (returns the audio id for host.record()). */
  addReply(id: NoteId, how: { record: true } | { text: string }): { replyId: string; audioId: string | null };
  /** Removes a reply that hasn't been sent. */
  removeReply(id: NoteId, replyId: string): void;

  // ---- changes

  /** Accepts or rejects a change, or makes it undecided again with null (undo). */
  decide(change: ChangeId, verdict: Verdict | null): void;
  /** Accepts or rejects every undecided change (one undo step). Returns how many changed. */
  decideAll(verdict: Verdict): number;

  // ---- hand-offs

  /** Send to agent: marks unsent notes and replies sent, saves crops and notes.json, then copies the message. */
  send(): Promise<HandOff>;
  /** Make next version: asks the agent to apply the accepted changes (send.next = "apply"), saves, copies the message. */
  makeNextVersion(): Promise<HandOff>;
  /** The message for the last hand-off of this kind ("answer": Send, "apply": Make next version), for [Copy again]. */
  message(kind: 'answer' | 'apply'): string;
  /** ⋯ › Copy change list: the accepted changes as Markdown. */
  changeList(): string;

  // ---- rounds

  /** Start round N+1 from the incoming PDF: carries notes, builds the Check list and text.json, files the round through
   *  host.startRound(), then loads the new round. Throws the host's error (E_RECORDING, E_PDF_CHANGED). */
  startNextRound(incoming: StoreDoc & { readonly sha256: string }): Promise<Session>;
  /** Notes and replies whose words are still being transcribed. startNextRound() refuses (E_TRANSCRIBING) until both
   *  are 0, since a carried reply keeps only its text. */
  transcribing(): { notes: number; replies: number };
  /** Check list › [Add a note]: an unsent whole-document note saying the accepted change is missing. */
  addCheckNote(change: ChangeId): { id: NoteId; number: number };

  // ---- undo, saving, agent

  undo(): boolean;
  redo(): boolean;
  /** Saves now if anything is waiting. */
  flush(): Promise<void>;
  /** True while an edit isn't on disk yet: waiting for the save timer, being written, or a failed save. */
  hasUnsaved(): boolean;
  /** Asks the host again for the words of every recording whose transcript failed and that nobody typed over (the
   *  browser app, once its speech pack has arrived). Returns how many it asked for. */
  retranscribe(): number;
  /** [Try again] after a failed save. */
  retrySave(): Promise<void>;
  /** Re-reads agent.json (the store already does this on the host's agentChanged event). */
  reloadAgent(): Promise<void>;
  /** Stops listening to the host. Call before opening another review. */
  destroy(): void;
}

export interface OpenStoreOptions {
  host: Host;
  session: Session;
  doc: StoreDoc;
  /** How long to gather changes before saving. Default 150 ms (saves land within 200 ms). */
  saveDelayMs?: number;
  /** For tests: the clock used for repliedAt. */
  now?: () => number;
  /** How long to wait before reading an agent.json that didn't parse again. Default 1,000 ms. */
  agentRetryMs?: number;
}


// ------------------------------------------------------------------------------------------------ implementation

/** Loads notes.json, text.json and agent.json for `session` (creating notes.json and text.json when missing), re-queues
 *  pending transcripts, and listens to the host's transcript, recordingStopped, agentChanged and folderRestored events. */
export async function openStore(opts: OpenStoreOptions): Promise<Store> {
  const s = new ReviewStore(opts);
  await s.load();
  return s;
}

type Active = { kind: 'first' | 'retake' | 'reply'; noteId: NoteId; before?: NoteContent };

const STATUSES: Exclude<NoteStatus, 'hidden'>[] = ['draft', 'waiting', 'no-reply', 'question', 'to-review', 'decided', 'declined', 'answered'];
const clamp01 = (v: number) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);
const round4 = (v: number) => Math.round(v * 10000) / 10000;
const cleanText = (t: string, max: number = LIMITS.text) => t.replace(new RegExp(FORBIDDEN_CONTROL.source, 'g'), ' ').slice(0, max);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function cleanAnchor(a: Point | Box): Point | Box {
  if ('w' in a) {
    const x = clamp01(a.x), y = clamp01(a.y);
    return { x: round4(x), y: round4(y), w: round4(Math.min(clamp01(a.w), 1 - x)), h: round4(Math.min(clamp01(a.h), 1 - y)) };
  }
  return { x: round4(clamp01(a.x)), y: round4(clamp01(a.y)) };
}

const topOf = (n: Note) => (n.anchor ? n.anchor.y : 0);
const leftOf = (n: Note) => (n.anchor ? n.anchor.x : 0);
function displayOrder(a: Note, b: Note): number {
  if (a.page === null || b.page === null) return a.page === b.page ? a.number - b.number : a.page === null ? -1 : 1;
  return a.page - b.page || topOf(a) - topOf(b) || leftOf(a) - leftOf(b) || a.number - b.number;
}

interface Placed2 { page: number | null; at: { start: number; end: number } | null; flag: ChangeView['flag']; hunks: DiffHunk[]; quoteHunks: DiffHunk[]; area: Box | null }

class ReviewStore implements Store {
  #host: Host;
  #doc: StoreDoc;
  #session: Session;
  #delay: number;
  #retryMs: number;
  #now: () => number;
  #app = 'Heresay';
  #notes!: NotesFile;
  #text!: TextFile;
  #readOnly = false;
  #agent: AgentFile | null = null;
  #idx: AgentIndex = indexAgent(1, [], null);
  #agentError: AgentError | null = null;
  #agentFailures = 0;
  #agentRetry: ReturnType<typeof setTimeout> | null = null;
  #agentLoading: Promise<void> | null = null;
  #repliedAt: number | null = null;
  #repliedSeq = 0;
  #undo = new UndoStack();
  #active = new Map<string, Active>();
  #maxTake = new Map<NoteId, number>();
  #contentChanged = new Set<NoteId>();
  /** Notes whose rev this window raised past sentRev only to add this unsent reply. Removing that reply may lower the
   *  rev again; nothing else may (after a reload this is empty, so an edit made before it is never marked sent). */
  #replyBump = new Map<NoteId, string>();
  #items = new Map<number, PageItems>();
  #pending = new Set<Promise<unknown>>();
  #crops = new Map<NoteId, { key: string; png: Promise<string | null>; go: () => void }>();
  #placed = new WeakMap<Change, Map<string, Placed2>>();
  #dirty = false;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #saving: Promise<void> | null = null;
  #save: SaveState = { state: 'saved' };
  #lastNumber: number | null = null;
  #cached: StoreState | null = null;
  #notifyQueued = false;
  #subs = new Set<(s: StoreState) => void>();
  #events = new Map<string, Set<(d: never) => void>>();
  #unhook: (() => void)[] = [];
  #destroyed = false;
  /** Audio ids whose words were asked for and haven't arrived, so a take is never transcribed twice at once. */
  #asked = new Set<string>();
  #recovered = 0;
  #recoveredNote: number | null = null;
  #checkByEye: ByEyeItem[] = [];

  constructor(o: OpenStoreOptions) {
    this.#host = o.host;
    this.#doc = o.doc;
    this.#session = o.session;
    this.#delay = o.saveDelayMs ?? 150;
    this.#retryMs = o.agentRetryMs ?? 1000;
    this.#now = o.now ?? Date.now;
  }

  // ---------------------------------------------------------------- loading

  async load(): Promise<void> {
    const h = this.#host;
    try { this.#app = `Heresay ${(await h.hello()).version}`; } catch { /* keep the default */ }
    const raw = await h.read('notes');
    if (raw === null) {
      const name = this.#session.pdfPath.split('/').pop() || this.#session.pdfName;
      this.#notes = {
        format: 1, app: this.#app,
        review: { id: newReviewId(), pdf: this.#session.fallbackFolder ? this.#session.pdfPath : `../${name}` },
        round: { n: this.#session.round, pdfSha256: this.#session.pdfSha256 },
        send: null, nextNumber: 1, notes: [], decisions: {}, check: [],
      };
      this.#dirty = true;
    } else {
      try {
        const parsed = JSON.parse(raw) as NotesFile;
        if (typeof parsed !== 'object' || parsed === null || !Array.isArray(parsed.notes)) throw new Error('notes.json has no notes');
        if (parsed.format !== FORMAT) this.#readOnly = true;
        parsed.decisions ??= {};
        parsed.check ??= [];
        this.#notes = parsed;
      } catch {
        this.#readOnly = true;
        this.#notes = {
          format: 1, app: this.#app, review: { id: newReviewId(), pdf: '' },
          round: { n: this.#session.round, pdfSha256: this.#session.pdfSha256 },
          send: null, nextNumber: 1, notes: [], decisions: {}, check: [],
        };
      }
    }
    for (const n of this.#notes.notes) this.#maxTake.set(n.id, takeOf(n.audio?.id));

    // text.json: made from the PDF when it's missing or tagged with another hash.
    let text: TextFile | null = null;
    try {
      const t = await h.read('text');
      if (t !== null) text = JSON.parse(t) as TextFile;
    } catch { text = null; }
    if (!text || text.pdfSha256 !== this.#notes.round.pdfSha256 || !Array.isArray(text.pages)) {
      text = await this.#doc.textFile(this.#notes.round.pdfSha256);
      if (!this.#readOnly) await h.write('text', JSON.stringify(text)).catch(() => {});
    }
    this.#text = text;

    // A recording that carried on through a reload.
    const rec = this.#session.recording;
    if (rec) {
      for (const n of this.#notes.notes) {
        if (n.audio?.id === rec.audioId) this.#active.set(rec.audioId, { kind: 'first', noteId: n.id });
        if (n.replies.some(r => r.audio === rec.audioId)) this.#active.set(rec.audioId, { kind: 'reply', noteId: n.id });
      }
    }

    await this.#loadAgent(true);
    const on = h.on.bind(h);
    this.#unhook.push(
      on('transcript', d => this.#onTranscript(d)),
      on('recordingStopped', d => {
        // A take this window didn't start, cut off when the page closed: the browser app hands it back at open.
        const fresh = !this.#active.has(d.recording.audioId);
        if (this.#recorded(d.recording) && fresh && d.reason === 'closing') {
          this.#recovered++;
          const n = this.#notes.notes.find(x => x.audio?.id === d.recording.audioId || x.replies.some(r => r.audio === d.recording.audioId));
          this.#recoveredNote = n && !n.deleted ? n.number : null;
          this.#changed();
        }
      }),
      on('agentChanged', () => { void this.reloadAgent(); }),
      on('folderRestored', () => { void this.#rewriteAll(); }),
    );
    // Words for recordings that weren't transcribed before the window closed.
    for (const n of this.#notes.notes) {
      if (n.audio && n.transcript.state === 'pending' && n.audio.id !== rec?.audioId) this.#transcribe(n.audio.id);
      for (const r of n.replies) if (r.audio && r.state === 'pending' && r.audio !== rec?.audioId) this.#transcribe(r.audio);
    }
    if (this.#dirty && !this.#readOnly) this.#schedule();
    // Text items for nearby text, in the background, so a click finds them ready.
    void this.#preloadItems();
  }

  async #preloadItems(): Promise<void> {
    for (let p = 1; p <= this.#doc.pageCount && !this.#destroyed; p++) {
      if (this.#items.has(p)) continue;
      try { this.#items.set(p, await this.#doc.pageItems(p)); } catch { /* a page without text items */ }
    }
  }

  async #rewriteAll(): Promise<void> {
    if (this.#readOnly) return;
    await this.#host.write('text', JSON.stringify(this.#text)).catch(() => {});
    this.#dirty = true;
    await this.flush();
  }

  // ---------------------------------------------------------------- agent.json

  reloadAgent(): Promise<void> {
    if (this.#agentRetry) { clearTimeout(this.#agentRetry); this.#agentRetry = null; }
    this.#agentFailures = 0;
    return this.#loadAgent(false);
  }

  #loadAgent(initial: boolean): Promise<void> {
    const run = async () => {
      let raw: string | null;
      try { raw = await this.#host.read('agent'); } catch (e) { return this.#agentParseFailed(errText(e), null); }
      if (raw === null) { this.#setAgent(null, initial); return; }
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch (e) {
        const off = jsonErrorOffset(raw);
        return this.#agentParseFailed(errText(e), off === null ? null : lineOf(raw, off));
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return this.#agentParseFailed('it is not a JSON object', 1);
      const a = parsed as AgentFile;
      if (typeof a.format === 'number' && a.format > FORMAT) {
        this.#agentFailures = 0;
        this.#setError({ kind: 'format', message: `Your agent's reply file uses format ${a.format}, which this version of Heresay can't read.` });
        return;
      }
      if (a.round !== this.#notes.round.n) {
        this.#agentFailures = 0;
        this.#setError({ kind: 'round', fileRound: typeof a.round === 'number' ? a.round : 0,
          message: `Your agent's reply file is for round ${String(a.round)}, but this is round ${this.#notes.round.n}, so Heresay ignores it.` });
        return;
      }
      this.#agentFailures = 0;
      this.#setError(null);
      this.#setAgent(a, initial);
    };
    const p = (this.#agentLoading ?? Promise.resolve()).then(run, run);
    this.#agentLoading = p;
    return p;
  }

  #agentParseFailed(message: string, line: number | null): void {
    this.#agentFailures++;
    if (this.#agentFailures < 3) {
      this.#agentRetry = setTimeout(() => { this.#agentRetry = null; void this.#loadAgent(false); }, this.#retryMs);
      return;
    }
    const where = line === null ? message : `line ${line}: ${message}`;
    this.#setError({ kind: 'parse', line, message, fixRequest: this.#host.kind === 'browser' ? browserFixRequest(where) : fixRequest(where) });
  }

  #setError(e: AgentError | null): void {
    const before = JSON.stringify(this.#agentError);
    this.#agentError = e;
    if (JSON.stringify(e) !== before) {
      this.#changed();
      if (e) this.#emit('agentError', e);
    }
  }

  #setAgent(a: AgentFile | null, initial: boolean): void {
    this.#agent = a;
    this.#placed = new WeakMap();
    this.#reindex();
    const seq = this.#notes.send?.seq ?? 0;
    const f = this.#idx.finished;
    if (f && seq > 0 && f.send >= seq && this.#repliedSeq < seq) {
      this.#repliedSeq = seq;
      if (!initial) {
        this.#repliedAt = this.#now();
        const latest = (rev: number, noteId: string) => this.#notes.notes.find(n => n.id === noteId)?.sentRev === rev;
        let changes = 0, questions = 0, answers = 0, declines = 0;
        for (const [id, list] of this.#idx.changes) changes += list.filter(c => latest(c.rev, id)).length;
        for (const [id, list] of this.#idx.messages) {
          for (const m of list) {
            if (!latest(m.rev, id)) continue;
            if (m.kind === 'question') questions++; else if (m.kind === 'answer') answers++; else declines++;
          }
        }
        this.#emit('replied', { name: this.#agentName(), changes, questions, answers, declines });
      }
    }
    this.#changed();
  }

  #reindex(): void {
    this.#idx = indexAgent(this.#notes.round.n, this.#notes.notes, this.#agent, this.#text?.pages.length);
  }

  #agentName(): string | null {
    const n = this.#agent?.agent?.name;
    return typeof n === 'string' && n.trim() ? cleanText(n.trim(), 100) : null;
  }

  // ---------------------------------------------------------------- state

  get state(): StoreState {
    return (this.#cached ??= this.#derive());
  }

  subscribe(fn: (s: StoreState) => void): () => void {
    this.#subs.add(fn);
    return () => { this.#subs.delete(fn); };
  }

  on<E extends keyof StoreEvents>(e: E, cb: (d: StoreEvents[E]) => void): () => void {
    let set = this.#events.get(e);
    if (!set) this.#events.set(e, (set = new Set()));
    const fn = cb as (d: never) => void;
    set.add(fn);
    return () => { set.delete(fn); };
  }

  #emit<E extends keyof StoreEvents>(e: E, d: StoreEvents[E]): void {
    for (const cb of this.#events.get(e) ?? []) (cb as (d: StoreEvents[E]) => void)(d);
  }

  #changed(): void {
    this.#cached = null;
    if (this.#notifyQueued) return;
    this.#notifyQueued = true;
    queueMicrotask(() => {
      this.#notifyQueued = false;
      if (this.#destroyed) return;
      const s = this.state;
      for (const fn of this.#subs) fn(s);
    });
  }

  #pageIndex(page: number): PageIndex | null {
    const t = this.#text.pages[page - 1];
    return t ? indexPage(t.text) : null;
  }

  #place(c: Change, note: Note): Placed2 {
    const hint: [number, number] | null = note.context && note.page !== null && c.page === note.page ? [note.context.start, note.context.end] : null;
    const key = `${hint ? hint.join(',') : '-'}`;
    let m = this.#placed.get(c);
    if (!m) this.#placed.set(c, (m = new Map()));
    const hit = m.get(key);
    if (hit) return hit;
    let out: Placed2;
    if (isQuoteChange(c)) {
      const quoteHunks = wordDiff(c.quote, c.replacement);
      const pi = this.#pageIndex(c.page);
      const placed = pi ? placeQuote(pi, c.quote, hint) : null;
      out = placed && pi
        ? { page: c.page, at: { start: placed.start, end: placed.end }, flag: placed.ambiguous ? 'ambiguous' : null, hunks: quoteToPage(pi, c.quote, placed, quoteHunks), quoteHunks, area: null }
        : { page: c.page, at: null, flag: 'not-found', hunks: [], quoteHunks, area: null };
    } else {
      const area = c.area && ['x', 'y', 'w', 'h'].every(k => typeof (c.area as unknown as Record<string, unknown>)[k] === 'number') ? { ...c.area } : null;
      out = { page: typeof c.page === 'number' ? c.page : null, at: null, flag: null, hunks: [], quoteHunks: [], area };
    }
    m.set(key, out);
    return out;
  }

  #derive(): StoreState {
    const N = this.#notes;
    const idx = this.#idx;
    const decisions = N.decisions;
    const counts = { total: 0, needsYou: 0, done: 0 } as StoreState['counts'];
    for (const st of STATUSES) counts[st] = 0;
    const toSend = { notes: 0, replies: 0, transcribing: 0, empty: 0 };
    let accepted = 0;
    let undecided = 0;
    const recordingNotes = new Set([...this.#active.values()].map(a => a.noteId));
    const views: NoteView[] = [];
    for (const n of [...N.notes].sort(displayOrder)) {
      if (n.deleted) continue;
      const status = noteStatus(n, idx, N.send, decisions);
      const changes: ChangeView[] = (idx.changes.get(n.id) ?? []).map(c => {
        const p = this.#place(c, n);
        const verdict = decisions[c.id]?.verdict ?? null;
        if (verdict === 'accepted') accepted++;
        if (verdict === null) undecided++;
        return { id: c.id, change: c, noteId: n.id, number: n.number, verdict, kind: isQuoteChange(c) ? 'quote' : 'describe', ...p };
      });
      type Row = { rev: number; order: number; item: ThreadItem };
      const rows: Row[] = [];
      n.replies.forEach((r, k) => rows.push({ rev: r.rev, order: k, item: { from: 'you', kind: 'reply', rev: r.rev, reply: r } }));
      changes.forEach((c, k) => rows.push({ rev: c.change.rev, order: 1000 + k, item: { from: 'agent', kind: 'change', rev: c.change.rev, change: c } }));
      (idx.messages.get(n.id) ?? []).forEach((m, k) => rows.push({ rev: m.rev, order: 100_000 + k, item: { from: 'agent', kind: m.kind, rev: m.rev, message: m } }));
      rows.sort((a, b) => a.rev - b.rev || a.order - b.order);
      const view: NoteView = {
        id: n.id, number: n.number, note: n, status, needsYou: NEEDS_YOU.has(status), thread: rows.map(r => r.item), changes,
        undecided: changes.filter(c => c.verdict === null).length, recording: recordingNotes.has(n.id),
      };
      views.push(view);
      if (status !== 'hidden') counts[status]++;
      counts.total++;
      if (view.needsYou) counts.needsYou++;
      if (status === 'answered' || status === 'declined' || status === 'decided') counts.done++;
      if (status === 'draft') {
        const newReplies = n.sentRev > 0 ? n.replies.filter(r => r.rev > n.sentRev) : [];
        if (n.sentRev === 0 || newReplies.length === 0 || this.#contentChanged.has(n.id)) {
          toSend.notes++;
          if (n.transcript.state === 'pending') toSend.transcribing++;
          else if (n.transcript.text.trim() === '') toSend.empty++;
        } else {
          toSend.replies += newReplies.length;
        }
        toSend.transcribing += newReplies.filter(r => r.state === 'pending').length;
      }
    }
    const f = idx.finished;
    const seq = N.send?.seq ?? 0;
    // Every Send and Make next version in this round leaves a note with sentRev > 0 (carried notes start at 0).
    const sentThisRound = N.notes.some(n => n.sentRev > 0);
    return {
      session: this.#session,
      readOnly: this.#readOnly,
      round: N.round.n,
      hasText: this.#text.pages.some(p => p.text.trim() !== ''),
      notes: views,
      byId: new Map(views.map(v => [v.id, v])),
      changes: views.flatMap(v => v.changes),
      counts,
      toSend,
      accepted,
      undecided,
      send: N.send ? { ...N.send } : null,
      agent: { name: this.#agentName(), finished: f ? { ...f } : null, caughtUp: !sentThisRound || (!!f && f.send >= seq), repliedAt: this.#repliedAt },
      agentError: this.#agentError,
      badItems: idx.bad.map(b => ({ ...b })),
      check: N.check.map(c => ({ ...c })),
      checkByEye: this.#checkByEye.map(c => ({ ...c })),
      save: this.#save,
      canUndo: this.#undo.canUndo,
      canRedo: this.#undo.canRedo,
      undoLabel: this.#undo.undoLabel,
      redoLabel: this.#undo.redoLabel,
      recovered: this.#recovered,
      recoveredNote: this.#recoveredNote,
    };
  }

  // ---------------------------------------------------------------- mutation helpers

  #writable(): void {
    if (this.#readOnly) throw new Error('E_READ_ONLY: this review opened read-only');
  }

  #note(id: NoteId): Note {
    const n = this.#notes.notes.find(x => x.id === id);
    if (!n) throw new Error(`E_UNKNOWN_NOTE: ${id}`);
    return n;
  }

  /** Replaces a note with an edited copy (so views from older states never change under the UI). */
  #update(id: NoteId, fn: (n: Note) => void): Note {
    const i = this.#notes.notes.findIndex(x => x.id === id);
    if (i < 0) throw new Error(`E_UNKNOWN_NOTE: ${id}`);
    const copy = structuredClone(this.#notes.notes[i]!);
    fn(copy);
    const list = this.#notes.notes.slice();
    list[i] = copy;
    this.#notes = { ...this.#notes, notes: list };
    this.#lastNumber = copy.number;
    return copy;
  }

  /** The agent should see this change: a sent note gets a new rev, so it shows "Not sent" again. */
  #bump(n: Note, why: 'content' | 'reply'): void {
    if (n.sentRev > 0 && n.rev === n.sentRev) n.rev++;
    if (why === 'content') this.#contentChanged.add(n.id);
  }

  #dirtyNow(): void {
    this.#reindex();
    this.#changed();
    this.#schedule();
  }

  /** Nearby text for a spot: at once when the page's items are loaded, else filled in when they arrive. */
  #setContext(id: NoteId, page: number, anchor: Point | Box, entry?: UndoEntry): void {
    const items = this.#items.get(page);
    if (items) {
      const ctx = nearbyText(items, anchor);
      this.#update(id, n => { n.context = ctx; });
      return;
    }
    this.#update(id, n => { n.context = { ...NO_CONTEXT }; });
    const p = this.#doc.pageItems(page).then(it => {
      this.#items.set(page, it);
      const n = this.#notes.notes.find(x => x.id === id);
      if (!n || n.page !== page || JSON.stringify(n.anchor) !== JSON.stringify(anchor)) return;
      const ctx = nearbyText(it, anchor);
      this.#update(id, m => { m.context = ctx; });
      const snap = entry?.after.notes.get(id);
      if (snap) snap.context = structuredClone(ctx);
      this.#dirtyNow();
    }).catch(() => {}).finally(() => { this.#pending.delete(p); });
    this.#pending.add(p);
  }

  /** Applies an undo or redo snapshot. A note's rev goes back too when nothing was sent or replied since. */
  #apply(target: Snapshot, from: Snapshot): void {
    for (const [id, want] of target.notes) {
      const was = from.notes.get(id);
      this.#update(id, n => {
        const visible = JSON.stringify([n.page, n.anchor, n.context, n.transcript.text, n.audio]) !==
          JSON.stringify([want.page, want.anchor, want.context, want.transcript.text, want.audio]);
        n.deleted = want.deleted;
        n.page = want.page;
        n.anchor = structuredClone(want.anchor);
        n.context = structuredClone(want.context);
        n.transcript = structuredClone(want.transcript);
        n.audio = structuredClone(want.audio);
        if (want.anchorStale) n.anchorStale = true; else delete n.anchorStale;
        // Only an unsent note can get its old rev back: after a Send, a visible change must read "Not sent" again.
        const canRestore = was && n.rev === was.rev && n.rev > n.sentRev && n.sentRev <= want.rev && n.replies.every(r => r.rev <= want.rev);
        if (canRestore) n.rev = want.rev;
        else if (visible) this.#bump(n, 'content');
      });
    }
    const d = { ...this.#notes.decisions };
    for (const [id, v] of target.decisions) { if (v) d[id] = { ...v }; else delete d[id]; }
    this.#notes = { ...this.#notes, decisions: d };
    this.#dirtyNow();
  }

  #transcribe(audioId: string): void {
    if (this.#asked.has(audioId)) return;
    this.#asked.add(audioId);
    this.#host.transcribe(audioId).catch(() => {
      this.#onTranscript({ audioId, text: null, engine: '', locale: '', error: 'failed' });
    });
  }

  retranscribe(): number {
    if (this.#readOnly) return 0;
    let n = 0;
    for (const note of this.#notes.notes) {
      if (note.deleted) continue;
      const t = note.transcript;
      if (note.audio && !note.audio.silent && t.state === 'failed' && !t.edited && !t.text.trim()) {
        this.#update(note.id, m => { m.transcript = { ...m.transcript, state: 'pending' }; });
        this.#transcribe(note.audio.id);
        n++;
      }
      for (const r of note.replies) {
        if (r.audio && r.state === 'failed' && !r.text.trim()) {
          this.#update(note.id, m => { const rr = m.replies.find(x => x.id === r.id); if (rr) rr.state = 'pending'; });
          this.#transcribe(r.audio);
          n++;
        }
      }
    }
    if (n) this.#dirtyNow();
    return n;
  }

  #onTranscript(d: { audioId: string; text: string | null; engine: string; locale: string; error?: string }): void {
    this.#asked.delete(d.audioId);
    const text = d.text === null ? null : cleanText(d.text.trim());
    for (const n of this.#notes.notes) {
      if (n.audio?.id === d.audioId) {
        const words = { text: text ?? '', state: text === null ? 'failed' as const : 'done' as const, edited: false,
          engine: d.engine || null, locale: d.locale || null };
        // Undo snapshots taken while the words were on their way get them too, even when the note was typed over
        // meanwhile: undoing that edit should bring back the words, not "Transcribing…".
        this.#undo.patchNotes((_, c) => { if (c.audio?.id === d.audioId && c.transcript.state === 'pending') c.transcript = { ...words }; });
        if (n.transcript.state !== 'pending') return;
        const keep = n.transcript.edited && n.transcript.text.trim() !== '';
        const t = keep ? { ...n.transcript, state: 'done' as const } : words;
        this.#update(n.id, m => {
          if (!keep && m.transcript.text !== t.text) this.#bump(m, 'content');
          m.transcript = t;
        });
        this.#dirtyNow();
        return;
      }
      const r = n.replies.find(x => x.audio === d.audioId);
      if (r) {
        if (r.state !== 'pending') return;
        this.#update(n.id, m => {
          const rr = m.replies.find(x => x.id === r.id)!;
          rr.text = text ?? '';
          rr.state = text === null ? 'failed' : 'done';
        });
        this.#dirtyNow();
        return;
      }
    }
  }

  // ---------------------------------------------------------------- notes

  addNote(at: Placement, how: { record: true } | { text: string }): { id: NoteId; number: number; audioId: string | null } {
    this.#writable();
    if (this.#notes.notes.length >= LIMITS.notes) throw new Error(`E_LIMIT: a review holds at most ${LIMITS.notes} notes`);
    const ids = new Set(this.#notes.notes.map(n => n.id));
    const id = newNoteId(ids);
    const number = this.#notes.nextNumber;
    const record = 'record' in how;
    const audioId = record ? takeId(id, 1) : null;
    let page: number | null = null;
    let anchor: Point | Box | null = null;
    if (at.page !== null) {
      if (!Number.isInteger(at.page) || at.page < 1 || at.page > this.#doc.pageCount) throw new Error(`E_PAGE: no page ${at.page}`);
      page = at.page;
      anchor = cleanAnchor(at.anchor);
    }
    const note: Note = {
      id, number, rev: 1, sentRev: 0, deleted: false, page, anchor, context: page === null ? null : { ...NO_CONTEXT },
      transcript: record ? { text: '', state: 'pending', edited: false, engine: null, locale: null }
        : { text: cleanText('text' in how ? how.text : ''), state: 'done', edited: true, engine: null, locale: null },
      audio: audioId ? { id: audioId, durationMs: 0, silent: false } : null,
      crop: null, replies: [], earlier: [],
    };
    this.#notes = { ...this.#notes, nextNumber: number + 1, notes: [...this.#notes.notes, note] };
    this.#lastNumber = number;
    this.#maxTake.set(id, audioId ? 1 : 0);
    if (audioId) this.#active.set(audioId, { kind: 'first', noteId: id });
    const entry: UndoEntry = { label: `Add note ${number}`, before: emptySnapshot(), after: emptySnapshot() };
    if (page !== null && anchor) this.#setContext(id, page, anchor, entry);
    const added = this.#note(id);
    entry.after.notes.set(id, contentOf(added));
    entry.before.notes.set(id, { ...contentOf(added), deleted: true });
    this.#undo.push(entry);
    this.#dirtyNow();
    this.#precrop(id);
    return { id, number, audioId };
  }

  setText(id: NoteId, text: string): void {
    this.#writable();
    const t = cleanText(text);
    const cur = this.#note(id);
    if (cur.transcript.text === t && cur.transcript.edited) return;
    const before = contentOf(cur);
    const after = this.#update(id, n => {
      if (n.transcript.text !== t) this.#bump(n, 'content');
      n.transcript = { ...n.transcript, text: t, edited: true, state: n.transcript.state === 'pending' && t.trim() === '' ? 'pending' : 'done' };
    });
    this.#undo.push({ label: `Edit note ${cur.number}`, before: { notes: new Map([[id, before]]), decisions: new Map() }, after: { notes: new Map([[id, contentOf(after)]]), decisions: new Map() } });
    this.#dirtyNow();
  }

  move(id: NoteId, anchor: Point | Box, page?: number): void {
    this.#writable();
    const cur = this.#note(id);
    if (cur.page === null) throw new Error('E_WHOLE_DOCUMENT: a whole-document note has no spot');
    const p = page ?? cur.page;
    if (!Number.isInteger(p) || p < 1 || p > this.#doc.pageCount) throw new Error(`E_PAGE: no page ${p}`);
    const a = cleanAnchor(anchor);
    if (p === cur.page && JSON.stringify(a) === JSON.stringify(cur.anchor)) return;
    const before = contentOf(cur);
    const entry: UndoEntry = { label: `Move note ${cur.number}`, before: { notes: new Map([[id, before]]), decisions: new Map() }, after: emptySnapshot() };
    this.#update(id, n => { n.page = p; n.anchor = a; delete n.anchorStale; this.#bump(n, 'content'); });
    this.#setContext(id, p, a, entry);
    entry.after.notes.set(id, contentOf(this.#note(id)));
    this.#undo.push(entry);
    this.#dirtyNow();
    this.#precrop(id);
  }

  deleteNote(id: NoteId): void {
    this.#writable();
    const cur = this.#note(id);
    if (cur.deleted) return;
    const before = contentOf(cur);
    const after = this.#update(id, n => { n.deleted = true; });
    this.#undo.push({ label: `Delete note ${cur.number}`, before: { notes: new Map([[id, before]]), decisions: new Map() }, after: { notes: new Map([[id, contentOf(after)]]), decisions: new Map() } });
    this.#dirtyNow();
  }

  beginRetake(id: NoteId): string {
    this.#writable();
    const cur = this.#note(id);
    const take = Math.max(this.#maxTake.get(id) ?? 0, takeOf(cur.audio?.id)) + 1;
    this.#maxTake.set(id, take);
    const audioId = takeId(id, take);
    this.#active.set(audioId, { kind: 'retake', noteId: id, before: contentOf(cur) });
    this.#changed();
    return audioId;
  }

  recorded(rec: Recording): void {
    this.#recorded(rec);
  }

  /** recorded(); true when the take was attached to a note or a reply. */
  #recorded(rec: Recording): boolean {
    if (this.#readOnly) return false;
    let a = this.#active.get(rec.audioId);
    if (!a) {
      // After a reload, or a second call: find the note or reply by its audio id.
      for (const n of this.#notes.notes) {
        if (n.audio?.id === rec.audioId && n.audio.durationMs === 0 && n.transcript.state === 'pending') a = { kind: 'first', noteId: n.id };
        else if (n.replies.some(r => r.audio === rec.audioId && r.state === 'pending' && r.text === '')) a = { kind: 'reply', noteId: n.id };
      }
      if (!a) return false;
    }
    this.#active.delete(rec.audioId);
    const audio = { id: rec.audioId, durationMs: Math.max(0, Math.round(rec.durationMs)), silent: !!rec.silent };
    const n0 = this.#notes.notes.find(n => n.id === a.noteId);
    if (!n0) { this.#changed(); return false; }
    if (a.kind === 'reply') {
      if (audio.silent) { this.#dropReply(n0.id, rec.audioId); return true; }
      this.#dirtyNow();
      this.#transcribe(rec.audioId);
      return true;
    }
    const transcript = audio.silent
      ? { text: '', state: 'done' as const, edited: false, engine: null, locale: null }
      : { text: '', state: 'pending' as const, edited: false, engine: null, locale: null };
    if (a.kind === 'first') {
      const keepTyped = n0.transcript.edited && n0.transcript.text.trim() !== '';
      this.#update(n0.id, n => {
        n.audio = audio;
        if (!keepTyped) n.transcript = transcript;
        this.#bump(n, 'content');
      });
      this.#undo.patchNotes((id, c) => { if (id === n0.id && c.audio?.id === rec.audioId) { c.audio = { ...audio }; if (!keepTyped) c.transcript = { ...transcript }; } });
    } else {
      const after = this.#update(n0.id, n => { n.audio = audio; n.transcript = transcript; this.#bump(n, 'content'); });
      this.#undo.push({ label: `Re-record note ${n0.number}`, before: { notes: new Map([[n0.id, a.before ?? contentOf(n0)]]), decisions: new Map() }, after: { notes: new Map([[n0.id, contentOf(after)]]), decisions: new Map() } });
    }
    this.#dirtyNow();
    if (!audio.silent) this.#transcribe(rec.audioId);
    return true;
  }

  recordingCancelled(audioId: string): void {
    const a = this.#active.get(audioId);
    this.#active.delete(audioId);
    if (!a || this.#readOnly) { this.#changed(); return; }
    if (a.kind === 'retake') { this.#changed(); return; }
    if (a.kind === 'reply') { this.#dropReply(a.noteId, audioId); return; }
    const done = { text: '', state: 'done' as const, edited: false, engine: null, locale: null };
    this.#update(a.noteId, n => {
      n.audio = null;
      if (n.transcript.state === 'pending') n.transcript = done;
    });
    this.#undo.patchNotes((id, c) => { if (id === a.noteId && c.audio?.id === audioId) { c.audio = null; if (c.transcript.state === 'pending') c.transcript = { ...done }; } });
    this.#dirtyNow();
  }

  // ---------------------------------------------------------------- replies

  addReply(id: NoteId, how: { record: true } | { text: string }): { replyId: string; audioId: string | null } {
    this.#writable();
    const cur = this.#note(id);
    if (cur.deleted) throw new Error(`E_DELETED: note ${cur.number} is deleted`);
    const record = 'record' in how;
    const text = record ? '' : cleanText('text' in how ? how.text : '').trim();
    if (!record && text === '') throw new Error('E_EMPTY: a reply needs text');
    const taken = new Set(this.#notes.notes.flatMap(n => n.replies.map(r => r.id)));
    const replyId = newReplyId(taken);
    this.#update(id, n => {
      if (n.sentRev > 0 && n.rev === n.sentRev && !this.#contentChanged.has(n.id)) this.#replyBump.set(n.id, replyId);
      this.#bump(n, 'reply');
      const r: Reply = { id: replyId, rev: Math.max(2, n.rev), text, audio: record ? replyId : null };
      if (n.rev < 2) n.rev = 2;
      if (record) r.state = 'pending';
      n.replies.push(r);
    });
    if (record) this.#active.set(replyId, { kind: 'reply', noteId: id });
    this.#dirtyNow();
    return { replyId, audioId: record ? replyId : null };
  }

  removeReply(id: NoteId, replyId: string): void {
    this.#writable();
    const cur = this.#note(id);
    const r = cur.replies.find(x => x.id === replyId);
    if (!r) return;
    if (r.rev <= cur.sentRev) throw new Error('E_SENT: a sent reply stays in the thread');
    this.#active.delete(replyId);
    this.#dropReply(id, replyId);
  }

  #dropReply(noteId: NoteId, replyId: string): void {
    this.#update(noteId, n => {
      n.replies = n.replies.filter(r => r.id !== replyId && r.audio !== replyId);
      const unsent = n.replies.some(r => r.rev > n.sentRev);
      const onlyThisReply = this.#replyBump.get(n.id) === replyId && !this.#contentChanged.has(n.id);
      if (!unsent && onlyThisReply && n.sentRev > 0 && n.rev === n.sentRev + 1) n.rev = n.sentRev;
    });
    if (this.#replyBump.get(noteId) === replyId) this.#replyBump.delete(noteId);
    this.#dirtyNow();
  }

  // ---------------------------------------------------------------- decisions

  #validChange(id: ChangeId): Change | null {
    for (const list of this.#idx.changes.values()) for (const c of list) if (c.id === id) return c;
    return null;
  }

  decide(change: ChangeId, verdict: Verdict | null): void {
    this.#writable();
    if (!this.#validChange(change)) throw new Error(`E_UNKNOWN_CHANGE: ${change}`);
    const was = this.#notes.decisions[change] ?? null;
    if ((was?.verdict ?? null) === verdict) return;
    const after = verdict ? { verdict } : null;
    const label = verdict === 'accepted' ? 'Accept change' : verdict === 'rejected' ? 'Reject change' : 'Clear decision';
    this.#undo.push({ label, before: { notes: new Map(), decisions: new Map([[change, was ? { ...was } : null]]) }, after: { notes: new Map(), decisions: new Map([[change, after]]) } });
    this.#apply({ notes: new Map(), decisions: new Map([[change, after]]) }, emptySnapshot());
  }

  decideAll(verdict: Verdict): number {
    this.#writable();
    const deleted = new Set(this.#notes.notes.filter(n => n.deleted).map(n => n.id));
    const before = new Map<ChangeId, Decision | null>();
    const after = new Map<ChangeId, Decision | null>();
    for (const [noteId, list] of this.#idx.changes) {
      if (deleted.has(noteId)) continue;
      for (const c of list) if (!this.#notes.decisions[c.id]) { before.set(c.id, null); after.set(c.id, { verdict }); }
    }
    if (after.size === 0) return 0;
    this.#undo.push({ label: verdict === 'accepted' ? 'Accept all' : 'Reject all', before: { notes: new Map(), decisions: before }, after: { notes: new Map(), decisions: after } });
    this.#apply({ notes: new Map(), decisions: after }, emptySnapshot());
    return after.size;
  }

  // ---------------------------------------------------------------- undo

  undo(): boolean {
    if (this.#readOnly) return false;
    const e = this.#undo.undo();
    if (!e) return false;
    this.#apply(e.before, e.after);
    for (const id of e.before.notes.keys()) this.#precrop(id);
    return true;
  }

  redo(): boolean {
    if (this.#readOnly) return false;
    const e = this.#undo.redo();
    if (!e) return false;
    this.#apply(e.after, e.before);
    for (const id of e.after.notes.keys()) this.#precrop(id);
    return true;
  }

  // ---------------------------------------------------------------- saving

  #schedule(): void {
    if (this.#readOnly || this.#destroyed) return;
    this.#dirty = true;
    if (this.#timer || this.#saving) return;
    this.#timer = setTimeout(() => { this.#timer = null; void this.#saveLoop(); }, this.#delay);
  }

  async #saveLoop(): Promise<void> {
    if (this.#saving) return this.#saving;
    this.#saving = (async () => {
      while (this.#dirty && !this.#readOnly) {
        if (this.#pending.size > 0) await Promise.all([...this.#pending]);
        this.#dirty = false;
        this.#notes = { ...this.#notes, app: this.#app };
        const json = JSON.stringify(this.#notes);
        if (this.#save.state !== 'saving') { this.#save = { state: 'saving' }; this.#changed(); }
        try {
          await this.#host.write('notes', json);
          if (!this.#dirty) { this.#save = { state: 'saved' }; this.#changed(); }
        } catch (e) {
          this.#dirty = true;
          const failed = { state: 'failed' as const, message: errText(e), noteNumber: this.#lastNumber };
          this.#save = failed;
          this.#changed();
          this.#emit('saveFailed', { message: failed.message, noteNumber: failed.noteNumber });
          break;
        }
      }
    })().finally(() => { this.#saving = null; });
    return this.#saving;
  }

  async flush(): Promise<void> {
    if (this.#timer) { clearTimeout(this.#timer); this.#timer = null; }
    if (this.#saving) await this.#saving;
    if (this.#dirty) await this.#saveLoop();
    if (this.#save.state === 'failed') throw new Error(this.#save.message);
  }

  hasUnsaved(): boolean {
    return !this.#readOnly && (this.#dirty || this.#saving !== null || this.#save.state !== 'saved');
  }

  async retrySave(): Promise<void> {
    this.#dirty = true;
    await this.flush();
  }

  // ---------------------------------------------------------------- crops

  #cropKey(n: Note): string { return JSON.stringify([n.page, n.anchor]); }

  /** Renders a note's crop ahead of Send, a moment after it's placed or moved, so Send stays quick. */
  #precrop(id: NoteId, wait = 800): void {
    const n = this.#notes.notes.find(x => x.id === id);
    if (!n || n.page === null || !n.anchor || n.deleted) return;
    const key = this.#cropKey(n);
    if (this.#crops.get(id)?.key === key) return;
    const page = n.page;
    const anchor = structuredClone(n.anchor);
    let go: () => void = () => {};
    const ready = new Promise<void>(r => { go = r; setTimeout(r, wait); });
    const png = ready.then(() => {
      const now = this.#notes.notes.find(x => x.id === id);
      if (!now || this.#cropKey(now) !== key || this.#destroyed) return null;
      return this.#doc.renderCrop(page, anchor);
    }).catch(() => null);
    this.#crops.set(id, { key, png, go });
  }

  async #cropFor(n: Note): Promise<string | null> {
    const key = this.#cropKey(n);
    let c = this.#crops.get(n.id);
    if (!c || c.key !== key) {
      c = { key, png: this.#doc.renderCrop(n.page!, structuredClone(n.anchor!)).catch(() => null), go: () => {} };
      this.#crops.set(n.id, c);
    }
    c.go();
    const png = await c.png;
    if (png !== null) return png;
    // A pre-render that was skipped (the note moved in the meantime): render now.
    return this.#doc.renderCrop(n.page!, structuredClone(n.anchor!)).catch(() => null);
  }

  // ---------------------------------------------------------------- hand-offs

  message(kind: 'answer' | 'apply'): string {
    const { pdfPath, folderPath } = this.#session;
    if (this.#host.kind === 'browser') {
      const p = { pdfPath, folderPath, reviewId: this.#notes.review.id };
      return kind === 'answer' ? browserSendMessage(p) : browserApplyMessage(p);
    }
    return kind === 'answer' ? sendMessage(pdfPath, folderPath) : applyMessage(pdfPath, folderPath);
  }

  async #copy(text: string): Promise<boolean> {
    try { await this.#host.copy(text); return true; } catch { return false; }
  }

  async send(): Promise<HandOff> {
    this.#writable();
    if (this.#pending.size > 0) await Promise.all([...this.#pending]);
    const { notes, replies } = this.state.toSend;
    const drafts = this.#notes.notes.filter(n => !n.deleted && (n.sentRev === 0 || n.rev > n.sentRev));
    if (drafts.length === 0) throw new Error('E_NOTHING: Nothing new to send');
    // Pictures first, so notes.json never names a crop that isn't there.
    const crops = new Map<NoteId, string>();
    for (const n of drafts) {
      if (n.page === null || !n.anchor) continue;
      const png = await this.#cropFor(n);
      if (png === null) continue;
      try { await this.#host.writeCrop(n.id, png); crops.set(n.id, `crops/${n.id}.png`); } catch { /* sent without a picture */ }
    }
    const undoSend = this.#sendRestorer(drafts.map(n => n.id));
    for (const n of drafts) {
      this.#update(n.id, m => {
        m.sentRev = m.rev;
        if (crops.has(m.id)) m.crop = crops.get(m.id)!;
      });
      this.#contentChanged.delete(n.id);
    }
    this.#replyBump.clear();
    this.#notes = { ...this.#notes, send: { seq: (this.#notes.send?.seq ?? 0) + 1, next: 'answer' } };
    this.#repliedAt = null;
    this.#dirtyNow();
    try { await this.flush(); } catch (e) { undoSend(); throw e; }
    const message = this.message('answer');
    return { message, notes, replies, accepted: this.state.accepted, copied: await this.#copy(message) };
  }

  /** What send() and makeNextVersion() change, so a hand-off whose save fails can be taken back whole: nothing is
   *  marked sent that notes.json doesn't say was sent. */
  #sendRestorer(ids: NoteId[]): () => void {
    const send = this.#notes.send ? { ...this.#notes.send } : null;
    const repliedAt = this.#repliedAt;
    const changed = new Set(this.#contentChanged);
    const bumps = new Map(this.#replyBump);
    const was = new Map(ids.map(id => { const n = this.#note(id); return [id, { sentRev: n.sentRev, crop: n.crop }] as const; }));
    return () => {
      for (const [id, w] of was) this.#update(id, m => { m.sentRev = w.sentRev; m.crop = w.crop; });
      this.#notes = { ...this.#notes, send };
      this.#repliedAt = repliedAt;
      this.#contentChanged = changed;
      this.#replyBump = bumps;
      this.#dirty = true;
      this.#reindex();
      this.#changed();
    };
  }

  async makeNextVersion(): Promise<HandOff> {
    this.#writable();
    const accepted = this.state.accepted;
    if (accepted === 0) throw new Error('E_NOTHING: No accepted changes');
    const undoSend = this.#sendRestorer([]);
    this.#notes = { ...this.#notes, send: { seq: (this.#notes.send?.seq ?? 0) + 1, next: 'apply' } };
    this.#repliedAt = null;
    this.#dirtyNow();
    try { await this.flush(); } catch (e) { undoSend(); throw e; }
    const message = this.message('apply');
    return { message, notes: 0, replies: 0, accepted, copied: await this.#copy(message) };
  }

  changeList(): string {
    const name = this.#session.pdfName;
    const lines = [`# Accepted changes: ${name}, round ${this.#notes.round.n}`, ''];
    let k = 0;
    for (const c of this.state.changes) {
      if (c.verdict !== 'accepted') continue;
      k++;
      const where = c.page ? `Page ${c.page}, note ${c.number}` : `Note ${c.number}`;
      const ch = c.change;
      const what = isQuoteChange(ch)
        ? (ch.replacement === '' ? `delete "${ch.quote}"` : `replace "${ch.quote}" with "${ch.replacement}"`)
        : ch.describe;
      lines.push(`${k}. ${where}: ${what}`);
      if (ch.why) lines.push(`   Why: ${ch.why}`);
    }
    if (k === 0) lines.push('No accepted changes yet.');
    return lines.join('\n') + '\n';
  }

  // ---------------------------------------------------------------- rounds

  async startNextRound(incoming: StoreDoc & { readonly sha256: string }): Promise<Session> {
    this.#writable();
    if (this.#active.size > 0) throw new Error('E_RECORDING: finish the recording first');
    // A reply's words would be lost (its thread becomes `earlier`), so wait for every transcript.
    const waiting = this.transcribing();
    if (waiting.notes + waiting.replies > 0) throw new Error(`E_TRANSCRIBING: ${waiting.notes} notes and ${waiting.replies} replies are still being transcribed`);
    await this.flush();
    const byEye: ByEyeItem[] = this.state.changes.filter(c => c.verdict === 'accepted' && c.kind === 'describe')
      .map(c => ({ change: c.id, page: c.page, describe: 'describe' in c.change ? c.change.describe : '' }));
    const newText = await incoming.textFile(incoming.sha256);
    const prepared = await prepareRound({
      notes: this.#notes, agent: this.#agent, oldText: this.#text, oldDoc: this.#withItems(this.#doc), newDoc: incoming,
      newText, app: this.#app,
    });
    const session = await this.#host.startRound(JSON.stringify(prepared.notes), JSON.stringify(prepared.text));
    this.#session = session;
    this.#doc = incoming;
    this.#notes = prepared.notes;
    this.#checkByEye = byEye;
    this.#text = prepared.text;
    this.#agent = null;
    this.#agentError = null;
    this.#agentFailures = 0;
    this.#repliedAt = null;
    this.#repliedSeq = 0;
    this.#undo.clear();
    this.#items.clear();
    this.#crops.clear();
    this.#contentChanged.clear();
    this.#replyBump.clear();
    this.#placed = new WeakMap();
    this.#reindex();
    this.#changed();
    void this.#preloadItems();
    await this.#loadAgent(true);
    return session;
  }

  transcribing(): { notes: number; replies: number } {
    let notes = 0, replies = 0;
    for (const n of this.#notes.notes) {
      if (n.deleted) continue;
      if (n.audio && n.transcript.state === 'pending') notes++;
      replies += n.replies.filter(r => r.audio && r.state === 'pending').length;
    }
    return { notes, replies };
  }

  #withItems(doc: StoreDoc): StoreDoc {
    return { pageCount: doc.pageCount, textFile: s => doc.textFile(s), renderCrop: (p, a) => doc.renderCrop(p, a),
      pageItems: async p => this.#items.get(p) ?? doc.pageItems(p) };
  }

  addCheckNote(change: ChangeId): { id: NoteId; number: number } {
    const c = this.#notes.check.find(x => x.change === change);
    if (!c) throw new Error(`E_UNKNOWN_CHANGE: ${change}`);
    const r = this.addNote({ page: null }, { text: `This accepted change is missing: replace "${c.quote}" with "${c.replacement}".` });
    return { id: r.id, number: r.number };
  }

  destroy(): void {
    this.#destroyed = true;
    for (const u of this.#unhook) u();
    this.#unhook = [];
    if (this.#agentRetry) clearTimeout(this.#agentRetry);
    this.#subs.clear();
    this.#events.clear();
  }
}

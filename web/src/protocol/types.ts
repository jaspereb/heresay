// Heresay protocol, format 1: the shapes of the files in a review folder.
// Source of truth: protocol/PROTOCOL.md and protocol/schema/*.schema.json. Keep this file in step with them.

export const FORMAT = 1;

/** Limits from PROTOCOL.md §2. Lengths are UTF-16 code units unless named otherwise. */
export const LIMITS = {
  jsonBytes: 5 * 1024 * 1024,
  textJsonBytes: 20 * 1024 * 1024,
  cropBytes: 2 * 1024 * 1024,
  notes: 2000,
  changesPerRound: 500,
  text: 20_000,
  replacement: 10_000,
  quoteMinCodePoints: 3,
  contextAround: 300,
  sentenceContext: 300,
  boxContext: 1500,
  recordingMs: 5 * 60 * 1000,
} as const;

/** Id patterns from PROTOCOL.md §2. */
export const ID = {
  review: /^h-[0-9a-z]{8}$/,
  note: /^n-[0-9a-z]{8}$/,
  reply: /^u-[0-9a-z]{8}$/,
  noteAudio: /^n-[0-9a-z]{8}-[1-9][0-9]{0,3}$/,
  change: /^r[1-9][0-9]{0,5}-c[1-9][0-9]{0,5}$/,
  message: /^r[1-9][0-9]{0,5}-m[1-9][0-9]{0,5}$/,
  sha256: /^[0-9a-f]{64}$/,
} as const;

/** Control characters other than \n and \t, which no text may contain (PROTOCOL.md §2). */
export const FORBIDDEN_CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;

export type ReviewId = string; // h-xxxxxxxx
export type NoteId = string; // n-xxxxxxxx
export type ReplyId = string; // u-xxxxxxxx
export type AudioId = string; // n-xxxxxxxx-<take> or u-xxxxxxxx
export type ChangeId = string; // r<round>-c<k>
export type MessageId = string; // r<round>-m<k>

/** A position on a page, as fractions (0-1) from the top-left after /Rotate. */
export interface Point { x: number; y: number }
export interface Box { x: number; y: number; w: number; h: number }
export type Anchor = Point | Box;

// ---------------------------------------------------------------- notes.json (§3)

export type ContextKind = 'row' | 'sentence' | 'box' | 'none';
export interface NoteContext {
  kind: ContextKind;
  /** sentence and box: page text [start, end); row: the cells joined by " | "; none: "". */
  text: string;
  start: number;
  end: number;
  before: string;
  after: string;
}

export type TranscriptState = 'pending' | 'done' | 'failed';
export interface Transcript {
  text: string;
  state: TranscriptState;
  /** True once the user changed the words, and for typed notes. */
  edited: boolean;
  engine: string | null;
  locale: string | null;
}

export interface NoteAudio { id: AudioId; durationMs: number; silent: boolean }

export interface Reply {
  id: ReplyId;
  /** The note's rev after this reply was added. */
  rev: number;
  text: string;
  /** The reply's own id when it was spoken, else null. */
  audio: ReplyId | null;
  /** Transcription state of a spoken reply; missing means done. */
  state?: TranscriptState;
}

export interface EarlierItem {
  round: number;
  from: 'agent' | 'you';
  kind?: 'answer' | 'question' | 'decline' | 'change';
  text: string;
}

export interface Note {
  id: NoteId;
  number: number;
  rev: number;
  sentRev: number;
  deleted: boolean;
  /** null for a whole-document note (then anchor, context and crop are null too). */
  page: number | null;
  anchor: Anchor | null;
  /** Set on a carried note whose text wasn't found in the new version. */
  anchorStale?: boolean;
  context: NoteContext | null;
  transcript: Transcript;
  audio: NoteAudio | null;
  crop: string | null;
  replies: Reply[];
  earlier: EarlierItem[];
}

export type Verdict = 'accepted' | 'rejected';
export interface Decision { verdict: Verdict }

export interface CheckItem {
  change: ChangeId;
  page: number;
  quote: string;
  replacement: string;
  found: boolean;
}

export interface SendInfo { seq: number; next: 'answer' | 'apply' }

export interface NotesFile {
  format: 1;
  /** "Heresay <version>" */
  app: string;
  review: { id: ReviewId; pdf: string };
  round: { n: number; pdfSha256: string };
  send: SendInfo | null;
  nextNumber: number;
  notes: Note[];
  decisions: Record<ChangeId, Decision>;
  check: CheckItem[];
}

// ---------------------------------------------------------------- text.json (§4)

export interface TextPage { n: number; w: number; h: number; text: string }
export interface TextFile {
  format: 1;
  pdfSha256: string;
  extractor: string;
  pages: TextPage[];
}

// ---------------------------------------------------------------- agent.json (§5)

/** A note's number, or its id. */
export type NoteRef = number | NoteId;

export interface QuoteChange {
  id: ChangeId;
  note: NoteRef;
  rev: number;
  page: number;
  quote: string;
  /** "" deletes the quote. */
  replacement: string;
  why?: string;
}
export interface DescribeChange {
  id: ChangeId;
  note: NoteRef;
  rev: number;
  page?: number | null;
  describe: string;
  area?: Box | null;
  why?: string;
}
export type Change = QuoteChange | DescribeChange;
export const isQuoteChange = (c: Change): c is QuoteChange => 'quote' in c;

export type MessageKind = 'answer' | 'question' | 'decline';
export interface Message {
  id: MessageId;
  note: NoteRef;
  rev: number;
  kind: MessageKind;
  text: string;
}

export interface AgentInfo { name: string; source?: string | null; build?: string | null }
export interface Finished { send: number; summary: string }
export interface AppliedResult { ok: boolean; reason?: string }

export interface AgentFile {
  format: 1;
  round: number;
  agent?: AgentInfo;
  changes?: Change[];
  messages?: Message[];
  finished?: Finished | null;
  applied?: Record<ChangeId, AppliedResult>;
}

// ---------------------------------------------------------------- status (§6)

export type NoteStatus =
  | 'hidden'
  | 'draft'
  | 'waiting'
  | 'no-reply'
  | 'question'
  | 'to-review'
  | 'decided'
  | 'declined'
  | 'answered';

/** The statuses whose notes carry over to the next round (§7). */
export const CARRIED_STATUSES: readonly NoteStatus[] = ['draft', 'waiting', 'no-reply', 'question', 'to-review'];

// ---------------------------------------------------------------- anchoring (§9)

export type QuoteResult =
  | { result: 'found'; tier: 1 | 2; start: number; end: number }
  | { result: 'QUOTE_AMBIGUOUS'; tier: 1 | 2; matches: [number, number][] }
  | { result: 'QUOTE_NOT_FOUND'; otherPages: number[] }
  | { result: 'QUOTE_TOO_SHORT' };

/** One word-diff hunk: strike old [start, end) and show insert after it; start == end is a caret. */
export interface DiffHunk { start: number; end: number; insert: string }

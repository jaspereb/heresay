// Strict checks for the files the app writes itself (notes.json, text.json), before anything is written: the
// TypeScript twin of ProtocolValidation (mac/Sources/HeresayCore/Validation.swift) and ReviewFolder.validate /
// validateRoundStart, with the same error codes and words (protocol/vectors/validate.json).
//
// Swift decodes with JSONDecoder, encodes again and compares, so unknown keys and keys it would write but the input
// left out both show up. That is simulated here from a description of each type, field by field in Swift's order.
import type { NotesFile, TextFile } from '../protocol/types.ts';
import { FORBIDDEN_CONTROL, ID, LIMITS } from '../protocol/types.ts';

/** A bridge-style error: its message is "E_CODE: text" (PROTOCOL.md §12). */
export class ProtocolError extends Error {
  readonly code: string;
  readonly text: string;
  constructor(code: string, text: string) {
    super(`${code}: ${text}`);
    this.code = code;
    this.text = text;
  }
}

class ValidationError extends Error {}

// ---------------------------------------------------------------- the types, as Swift's Codable sees them

type Spec =
  | { t: 'int' } | { t: 'double' } | { t: 'bool' } | { t: 'string' }
  | { t: 'enum'; values: readonly string[] }
  | { t: 'array'; of: Spec }
  | { t: 'dict'; of: Spec }
  | { t: 'struct'; fields: readonly Field[] };
/** opt: decoded with decodeIfPresent (missing or null is nil); nil is then written as null ('null') or left out ('omit'). */
interface Field { key: string; spec: Spec; opt?: 'null' | 'omit' }

const int: Spec = { t: 'int' }, double: Spec = { t: 'double' }, bool: Spec = { t: 'bool' }, str: Spec = { t: 'string' };
const struct = (...fields: Field[]): Spec => ({ t: 'struct', fields });
const f = (key: string, spec: Spec, opt?: 'null' | 'omit'): Field => (opt ? { key, spec, opt } : { key, spec });
const oneOf = (...values: string[]): Spec => ({ t: 'enum', values });
const listOf = (of: Spec): Spec => ({ t: 'array', of });
const state = oneOf('pending', 'done', 'failed');

// Field order is the order of Swift's declarations (Models.swift), which is the order JSONDecoder reads them in.
const NOTE = struct(
  f('id', str), f('number', int), f('rev', int), f('sentRev', int), f('deleted', bool),
  f('page', int, 'null'),
  f('anchor', struct(f('x', double), f('y', double), f('w', double, 'omit'), f('h', double, 'omit')), 'null'),
  f('anchorStale', bool, 'omit'),
  f('context', struct(f('kind', oneOf('row', 'sentence', 'box', 'none')), f('text', str), f('start', int), f('end', int),
    f('before', str), f('after', str)), 'null'),
  f('transcript', struct(f('text', str), f('state', state), f('edited', bool), f('engine', str, 'null'), f('locale', str, 'null'))),
  f('audio', struct(f('id', str), f('durationMs', int), f('silent', bool)), 'null'),
  f('crop', str, 'null'),
  f('replies', listOf(struct(f('id', str), f('rev', int), f('text', str), f('audio', str, 'null'), f('state', state, 'omit')))),
  f('earlier', listOf(struct(f('round', int), f('from', oneOf('agent', 'you')),
    f('kind', oneOf('answer', 'question', 'decline', 'change'), 'omit'), f('text', str)))),
);
const NOTES_FILE = struct(
  f('format', int), f('app', str), f('review', struct(f('id', str), f('pdf', str))),
  f('round', struct(f('n', int), f('pdfSha256', str))),
  f('send', struct(f('seq', int), f('next', oneOf('answer', 'apply'))), 'null'),
  f('nextNumber', int), f('notes', listOf(NOTE)),
  f('decisions', { t: 'dict', of: struct(f('verdict', oneOf('accepted', 'rejected'))) }),
  f('check', listOf(struct(f('change', str), f('page', int), f('quote', str), f('replacement', str), f('found', bool)))),
);
const TEXT_FILE = struct(
  f('format', int), f('pdfSha256', str), f('extractor', str),
  f('pages', listOf(struct(f('n', int), f('w', double), f('h', double), f('text', str)))),
);

type Key = string | number;
type Failure = 'keyNotFound' | 'typeMismatch' | 'valueNotFound' | 'dataCorrupted';
class DecodeError extends Error {
  readonly failure: Failure;
  readonly path: Key[];
  constructor(failure: Failure, path: Key[]) { super(failure); this.failure = failure; this.path = path; }
}
const FAILURE_WORDS: Record<Failure, string> = {
  keyNotFound: 'is missing', typeMismatch: 'has the wrong type', valueNotFound: 'is null', dataCorrupted: 'is not valid',
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const has = (o: Record<string, unknown>, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/** Decodes `v` as JSONDecoder would and returns what JSONEncoder would write back. Throws DecodeError. */
function decode(v: unknown, spec: Spec, path: Key[]): unknown {
  switch (spec.t) {
    case 'int':
      if (typeof v !== 'number') throw new DecodeError('typeMismatch', path);
      if (!Number.isInteger(v) || Math.abs(v) > Number.MAX_SAFE_INTEGER) throw new DecodeError('dataCorrupted', path);
      return v;
    case 'double':
      if (typeof v !== 'number') throw new DecodeError('typeMismatch', path);
      return v;
    case 'bool':
      if (typeof v !== 'boolean') throw new DecodeError('typeMismatch', path);
      return v;
    case 'string':
      if (typeof v !== 'string') throw new DecodeError('typeMismatch', path);
      return v;
    case 'enum':
      if (typeof v !== 'string') throw new DecodeError('typeMismatch', path);
      if (!spec.values.includes(v)) throw new DecodeError('dataCorrupted', path);
      return v;
    case 'array':
      if (!Array.isArray(v)) throw new DecodeError('typeMismatch', path);
      return v.map((item, i) => decode(item, spec.of, [...path, i]));
    case 'dict': {
      if (!isObj(v)) throw new DecodeError('typeMismatch', path);
      const out: Record<string, unknown> = {};
      for (const [k, item] of Object.entries(v)) out[k] = decode(item, spec.of, [...path, k]);
      return out;
    }
    case 'struct': {
      if (!isObj(v)) throw new DecodeError('typeMismatch', path);
      const out: Record<string, unknown> = {};
      for (const field of spec.fields) {
        const at = [...path, field.key];
        const present = has(v, field.key);
        const value = present ? v[field.key] : undefined;
        if (field.opt) {
          if (!present || value === null) {
            if (field.opt === 'null') out[field.key] = null;
            continue;
          }
        } else if (!present) {
          throw new DecodeError('keyNotFound', at);
        } else if (value === null) {
          throw new DecodeError('valueNotFound', at);
        }
        out[field.key] = decode(value, field.spec, at);
      }
      return out;
    }
  }
}

/** Swift's ProtocolValidation.path: "notes[0].transcript.text", or "the file". */
function pathText(keys: Key[]): string {
  if (keys.length === 0) return 'the file';
  return keys.map(k => (typeof k === 'number' ? `[${k}]` : `.${k}`)).join('').replace(/^\.+|\.+$/g, '');
}

/** The first place where the input and the re-encoded value differ (Swift's firstDifference): unknown keys first,
 *  alphabetically, then missing ones, then each key's value in key order. */
function firstDifference(a: unknown, b: unknown, at: string): string | null {
  const join = (k: string) => (at === '' ? k : `${at}.${k}`);
  if (isObj(a) && isObj(b)) {
    const ak = Object.keys(a).sort(), bk = Object.keys(b).sort();
    for (const k of ak) if (!has(b, k)) return `unknown key ${join(k)}`;
    for (const k of bk) if (!has(a, k)) return `${join(k)} is missing`;
    for (const k of ak) {
      const d = firstDifference(a[k], b[k], join(k));
      if (d) return d;
    }
    return null;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return `${at} is not valid`;
    for (let i = 0; i < a.length; i++) {
      const d = firstDifference(a[i], b[i], `${at}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  if (a === null && b === null) return null;
  if ((typeof a === 'boolean') !== (typeof b === 'boolean')) return `${at} has the wrong type`;
  return a === b ? null : `${at} is not valid`;
}

/** A "\uD800"–"\uDFFF" escape: the only way JSON text read from UTF-8 can hold an unpaired surrogate. */
const SURROGATE_ESCAPE = /\\u[dD][89a-fA-F]/;
const unpaired = (s: string): boolean => !s.isWellFormed();

/**
 * JSON.parse, refusing any key or string with an unpaired surrogate, as Swift's JSONSerialization does ("\ud835" on
 * its own): the Mac and `heresay-mcp` call such a file "not valid JSON" (BUGS-2 §5).
 */
export function parseJson(json: string): unknown {
  if (unpaired(json)) throw new SyntaxError('unpaired surrogate');
  if (!SURROGATE_ESCAPE.test(json)) return JSON.parse(json);
  return JSON.parse(json, function (key: string, value: unknown) {
    if (unpaired(key) || (typeof value === 'string' && unpaired(value))) throw new SyntaxError('unpaired surrogate');
    return value;
  });
}

function strictDecode<T>(json: string, name: string, spec: Spec): T {
  let parsed: unknown;
  try { parsed = parseJson(json); } catch { throw new ValidationError(`${name} is not valid JSON`); }
  // JSONSerialization without .fragmentsAllowed refuses a bare string, number, true, false or null.
  if (typeof parsed !== 'object' || parsed === null) throw new ValidationError(`${name} is not valid JSON`);
  if (!isObj(parsed)) throw new ValidationError(`${name} is not a JSON object`);
  const fmt = parsed.format;
  if (typeof fmt === 'number' && Number.isInteger(fmt) && fmt !== 1) {
    throw new ValidationError(`${name} has format ${fmt}; this Heresay writes format 1`);
  }
  let again: unknown;
  try {
    again = decode(parsed, spec, []);
  } catch (e) {
    if (!(e instanceof DecodeError)) throw e;
    throw new ValidationError(`${name}: ${pathText(e.path)} ${FAILURE_WORDS[e.failure]}`);
  }
  const diff = firstDifference(parsed, again, '');
  if (diff) throw new ValidationError(`${name}: ${diff}`);
  return parsed as T;
}

// ---------------------------------------------------------------- the rules a schema can't type

const isClean = (s: string) => !FORBIDDEN_CONTROL.test(s);
const isSha256 = (s: string) => ID.sha256.test(s);

/** Free text: clean and at most `limit` UTF-16 code units. */
function text(s: string, what: string, limit: number = LIMITS.text): void {
  if (!isClean(s)) throw new ValidationError(`${what} has a control character`);
  if (s.length > limit) throw new ValidationError(`${what} is longer than ${limit} characters`);
}

function checkNotes(file: NotesFile): void {
  if (file.format !== 1) throw new ValidationError('notes.json: format must be 1');
  if (!/^Heresay [0-9A-Za-z.+-]+$/.test(file.app) || file.app.length > 64) throw new ValidationError('notes.json: app must be "Heresay <version>"');
  if (!ID.review.test(file.review.id)) throw new ValidationError('notes.json: bad review id');
  if (file.review.pdf === '' || file.review.pdf.length > 4096 || !isClean(file.review.pdf)) throw new ValidationError('notes.json: bad review.pdf');
  if (file.round.n < 1) throw new ValidationError('notes.json: round.n must be at least 1');
  if (!isSha256(file.round.pdfSha256)) throw new ValidationError('notes.json: bad round.pdfSha256');
  if (file.send && file.send.seq < 1) throw new ValidationError('notes.json: send.seq must be at least 1');
  if (file.nextNumber < 1) throw new ValidationError('notes.json: nextNumber must be at least 1');
  if (file.notes.length > LIMITS.notes) throw new ValidationError('notes.json: more than 2,000 notes');
  const ids = new Set<string>(), numbers = new Set<number>();
  file.notes.forEach((n, i) => {
    const at = `notes.json: notes[${i}]`;
    if (!ID.note.test(n.id)) throw new ValidationError(`${at}: bad id`);
    if (ids.has(n.id)) throw new ValidationError(`${at}: id ${n.id} is repeated`);
    ids.add(n.id);
    if (n.number < 1 || numbers.has(n.number)) throw new ValidationError(`${at}: bad or repeated number`);
    numbers.add(n.number);
    if (n.number >= file.nextNumber) throw new ValidationError(`${at}: number must be below nextNumber`);
    if (n.rev < 1 || n.sentRev < 0 || n.sentRev > n.rev) throw new ValidationError(`${at}: bad rev or sentRev`);
    if (n.page !== null && n.page < 1) throw new ValidationError(`${at}: bad page`);
    if (n.anchor) {
      const a = n.anchor as { x: number; y: number; w?: number; h?: number };
      const parts = [a.x, a.y, ...(a.w !== undefined ? [a.w] : []), ...(a.h !== undefined ? [a.h] : [])];
      if ((a.w === undefined) !== (a.h === undefined) || !parts.every(p => p >= 0 && p <= 1)) {
        throw new ValidationError(`${at}: anchor must be page fractions from 0 to 1`);
      }
    }
    if (n.context) {
      if (n.context.start < 0 || n.context.end < n.context.start) throw new ValidationError(`${at}: bad context offsets`);
      text(n.context.text, `${at}.context.text`);
      text(n.context.before, `${at}.context.before`, 300);
      text(n.context.after, `${at}.context.after`, 300);
    }
    text(n.transcript.text, `${at}.transcript.text`);
    const engine = n.transcript.engine, locale = n.transcript.locale;
    if (engine !== null && (engine.length > 64 || !isClean(engine))) throw new ValidationError(`${at}: bad engine`);
    if (locale !== null && (locale.length > 35 || !isClean(locale))) throw new ValidationError(`${at}: bad locale`);
    if (n.audio) {
      if (!ID.noteAudio.test(n.audio.id) || !n.audio.id.startsWith(`${n.id}-`)) throw new ValidationError(`${at}: bad audio id`);
      if (n.audio.durationMs < 0 || n.audio.durationMs > 300_000) throw new ValidationError(`${at}: bad audio duration`);
    }
    if (n.crop !== null && n.crop !== `crops/${n.id}.png`) throw new ValidationError(`${at}: crop must be crops/${n.id}.png`);
    n.replies.forEach((r, j) => {
      if (!ID.reply.test(r.id)) throw new ValidationError(`${at}.replies[${j}]: bad id`);
      if (r.rev < 2 || r.rev > n.rev) throw new ValidationError(`${at}.replies[${j}]: bad rev`);
      if (r.audio !== null && r.audio !== r.id) throw new ValidationError(`${at}.replies[${j}]: audio must be the reply's id`);
      text(r.text, `${at}.replies[${j}].text`);
    });
    n.earlier.forEach((e, j) => {
      if (e.round < 1) throw new ValidationError(`${at}.earlier[${j}]: bad round`);
      text(e.text, `${at}.earlier[${j}].text`);
    });
  });
  for (const key of Object.keys(file.decisions)) {
    if (!ID.change.test(key)) throw new ValidationError(`notes.json: decisions has a bad change id ${key}`);
  }
  file.check.forEach((c, i) => {
    if (!ID.change.test(c.change) || c.page < 1) throw new ValidationError(`notes.json: check[${i}] is not valid`);
    text(c.quote, `notes.json: check[${i}].quote`);
    text(c.replacement, `notes.json: check[${i}].replacement`, LIMITS.replacement);
  });
}

function checkText(file: TextFile): void {
  if (file.format !== 1) throw new ValidationError('text.json: format must be 1');
  if (!isSha256(file.pdfSha256)) throw new ValidationError('text.json: bad pdfSha256');
  if (file.extractor === '' || file.extractor.length > 64 || !isClean(file.extractor)) throw new ValidationError('text.json: bad extractor');
  file.pages.forEach((p, i) => {
    if (p.n !== i + 1) throw new ValidationError(`text.json: pages[${i}].n must be ${i + 1}`);
    if (!(p.w > 0) || !(p.h > 0)) throw new ValidationError(`text.json: pages[${i}] has a bad size`);
    if (!isClean(p.text)) throw new ValidationError(`text.json: pages[${i}].text has a control character`);
  });
}

/** notes.json, strictly (closed schema plus the rules). Throws an Error naming the first problem. */
export function validateNotes(json: string): NotesFile {
  const file = strictDecode<NotesFile>(json, 'notes.json', NOTES_FILE);
  checkNotes(file);
  return file;
}

/** text.json, strictly. Throws an Error naming the first problem. */
export function validateText(json: string): TextFile {
  const file = strictDecode<TextFile>(json, 'text.json', TEXT_FILE);
  checkText(file);
  return file;
}

/**
 * notes.json as the app reads it at open (Swift's lenient JSONDecoder: unknown keys ignored, every known key checked)
 * and its format. Throws ValidationError-style Errors; the caller decides the code. Returns the notes with Swift's
 * key order, so `encodeNotes` writes them as Swift's JSONEncoder would.
 */
export function decodeNotesLenient(json: string): { notes: NotesFile; format: number } {
  let parsed: unknown;
  try { parsed = parseJson(json); } catch { throw new Error('notes.json is not valid JSON'); }
  const format = isObj(parsed) && typeof parsed.format === 'number' && Number.isInteger(parsed.format) ? parsed.format : 0;
  try {
    return { notes: decode(parsed, NOTES_FILE, []) as NotesFile, format };
  } catch (e) {
    if (e instanceof DecodeError) throw Object.assign(new Error(`notes.json: ${pathText(e.path)} ${FAILURE_WORDS[e.failure]}`), { format });
    throw e;
  }
}

/** text.json as `heresay-mcp check` reads it (lenient JSONDecoder); null when it doesn't read. */
export function decodeTextLenient(json: string): TextFile | null {
  try {
    return decode(parseJson(json), TEXT_FILE, []) as TextFile;
  } catch {
    return null;
  }
}

/** notes.json exactly as Swift's JSONEncoder (.withoutEscapingSlashes, compact) writes it: keys in declaration order,
 *  null for nil where Swift writes null, nothing where it leaves the key out. */
export function encodeNotes(notes: NotesFile): string {
  return JSON.stringify(decode(notes, NOTES_FILE, []));
}

// ---------------------------------------------------------------- the bridge's checks (ReviewFolder.validate)

const encoder = new TextEncoder();
const utf8Length = (s: string) => encoder.encode(s).length;

/** What a write is checked against: the folder's current round, review id and the round's PDF hash. */
export interface FolderFacts { round: number; reviewId: string; sha: string }

function asProtocolError(e: unknown): ProtocolError {
  if (e instanceof ProtocolError) return e;
  if (e instanceof ValidationError) return new ProtocolError('E_INVALID', e.message);
  return new ProtocolError('E_IO', e instanceof Error ? e.message : String(e));
}

function checkNotesFacts(notes: NotesFile, round: number, reviewId: string, sha: string): void {
  if (notes.round.n !== round) throw new ProtocolError('E_ROUND', `notes.json is for round ${notes.round.n}, not ${round}`);
  if (notes.review.id !== reviewId) throw new ProtocolError('E_INVALID', 'notes.json has another review id');
  if (notes.round.pdfSha256 !== sha) throw new ProtocolError('E_HASH', 'notes.json names another version of the PDF');
}

/** `file.write`'s checks. Throws a ProtocolError: E_TOO_LARGE, E_INVALID, E_ROUND or E_HASH. */
export function validateWrite(file: 'notes', json: string, facts: FolderFacts): NotesFile;
export function validateWrite(file: 'text', json: string, facts: FolderFacts): TextFile;
export function validateWrite(file: 'notes' | 'text' | 'agent', json: string, facts: FolderFacts): NotesFile | TextFile;
export function validateWrite(file: 'notes' | 'text' | 'agent', json: string, facts: FolderFacts): NotesFile | TextFile {
  try {
    const max = file === 'text' ? LIMITS.textJsonBytes : LIMITS.jsonBytes;
    if (utf8Length(json) > max) throw new ProtocolError('E_TOO_LARGE', `${file}.json is over the size limit`);
    if (file === 'agent') throw new ProtocolError('E_INVALID', 'agent.json belongs to the agent');
    if (file === 'notes') {
      const notes = validateNotes(json);
      checkNotesFacts(notes, facts.round, facts.reviewId, facts.sha);
      return notes;
    }
    const t = validateText(json);
    if (t.pdfSha256 !== facts.sha) throw new ProtocolError('E_HASH', 'text.json is for another version of the PDF');
    return t;
  } catch (e) {
    throw asProtocolError(e);
  }
}

/** `round.start`'s checks of the new round's files. `from` is the current round. Throws a ProtocolError. */
export function validateRoundStart(notesJson: string, textJson: string, from: number, reviewId: string): { notes: NotesFile; text: TextFile } {
  try {
    if (utf8Length(notesJson) > LIMITS.jsonBytes || utf8Length(textJson) > LIMITS.textJsonBytes) {
      throw new ProtocolError('E_TOO_LARGE', "the new round's files are over the size limit");
    }
    const notes = validateNotes(notesJson);
    const t = validateText(textJson);
    if (notes.round.n !== from + 1) throw new ProtocolError('E_ROUND', `the new notes.json must be round ${from + 1}`);
    if (notes.round.pdfSha256 !== t.pdfSha256) throw new ProtocolError('E_HASH', 'notes.json and text.json name different PDFs');
    checkNotesFacts(notes, from + 1, reviewId, t.pdfSha256);
    return { notes, text: t };
  } catch (e) {
    throw asProtocolError(e);
  }
}

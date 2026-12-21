// agent.json read leniently (PROTOCOL.md §5, §8): a bad item is skipped and reported, never fatal. The TypeScript twin
// of AgentDocument and ReviewSnapshot in mac/Sources/HeresayCore (AgentDocument.swift, Status.swift), for check.ts:
// the same items count, in the same order, with the same words for the ones that don't.
//
// (web/src/core/status.ts is the UI's reading of the same rules; this one keeps Swift's line numbers and wording,
// because check.json must say exactly what `heresay-mcp check` says.)
import type { Note, NotesFile } from '../protocol/types.ts';
import { FORBIDDEN_CONTROL, ID, LIMITS } from '../protocol/types.ts';
import {
  asArray, asBool, asInt, asNumber, asObject, asString, JSONParseError, member, parseJSON, type JObject, type JValue,
} from './jsonlines.ts';

/** One problem in agent.json, with the line it starts on when known. */
export interface AgentProblem {
  line: number | null;
  /** "change r1-c3", "message r1-m2", "changes[4]", or "" for the file itself. */
  item: string;
  message: string;
}

/** `agent.json line 14: change r1-c3: quote not found on page 1. …` */
export function describeProblem(p: AgentProblem): string {
  const at = p.line !== null ? `agent.json line ${p.line}` : 'agent.json';
  return p.item === '' ? `${at}: ${p.message}` : `${at}: ${p.item}: ${p.message}`;
}

/** A note's number or its id. */
export type NoteRef = { number: number } | { id: string };
const refLabel = (r: NoteRef) => ('number' in r ? `note ${r.number}` : `note ${r.id}`);

export interface DocChange {
  id: string; note: NoteRef; rev: number; page: number | null;
  quote: string | null; replacement: string | null; describe: string | null;
  area: { x: number; y: number; w: number; h: number } | null; why: string | null;
}
export interface DocMessage { id: string; note: NoteRef; rev: number; kind: 'answer' | 'question' | 'decline'; text: string }

/** An item from `changes` or `messages`: where it is, and either its value or why it can't be read. */
export interface AgentEntry<T> {
  index: number;
  line: number | null;
  value: T | null;
  problem: string | null;
  /** The item's id if it has a readable one. */
  id: string | null;
}

/** The fields of a note that its status depends on. */
export interface NoteFacts { id: string; number: number; rev: number; sentRev: number; deleted: boolean }
const named = (n: NoteFacts, r: NoteRef) => ('number' in r ? r.number === n.number : r.id === n.id);

export interface AppliedResult { ok: boolean; reason: string | null }

const matches = (s: string, re: RegExp) => re.test(s);
const isCleanText = (s: string) => !FORBIDDEN_CONTROL.test(s);

/** True when `s` is empty after JavaScript's trim() (its White_Space, line terminators and U+FEFF), counted the way
 *  Swift's AgentDocument.isBlank counts them. */
export function isBlank(s: string): boolean {
  for (const ch of s) {
    const u = ch.codePointAt(0)!;
    const blank = (u >= 0x09 && u <= 0x0d) || u === 0x20 || u === 0xa0 || u === 0x1680 || (u >= 0x2000 && u <= 0x200a)
      || u === 0x2028 || u === 0x2029 || u === 0x202f || u === 0x205f || u === 0x3000 || u === 0xfeff;
    if (!blank) return false;
  }
  return true;
}

function textProblem(s: string, what: string, limit: number): string | null {
  if (!isCleanText(s)) return `${what} has a control character (only \\n and \\t are allowed)`;
  if (s.length > limit) return `${what} is longer than ${limit} characters`;
  return null;
}

function readNoteRef(v: JValue | undefined): NoteRef | null {
  const n = asInt(v);
  if (n !== null && n >= 1) return { number: n };
  const s = asString(v);
  if (s !== null && matches(s, ID.note)) return { id: s };
  return null;
}

type Read<T> = [T | null, string | null];

function readChange(v: JValue): Read<DocChange> {
  const o = asObject(v);
  if (!o) return [null, 'each change must be an object { … }'];
  const id = asString(o.get('id'));
  if (id === null || !matches(id, ID.change)) return [null, '"id" must look like "r1-c1" (r<round>-c<number>)'];
  const note = readNoteRef(o.get('note'));
  if (!note) return [null, '"note" must be the note\'s number or its id'];
  const rev = asInt(o.get('rev'));
  if (rev === null || rev < 1) return [null, '"rev" must be the note\'s sentRev (a whole number)'];
  let page: number | null = null;
  const p = o.get('page');
  if (p !== undefined && p !== null) {
    const n = asInt(p);
    if (n === null || n < 1) return [null, '"page" must be a page number, 1 or more'];
    page = n;
  }
  const quote = o.get('quote'), replacement = o.get('replacement'), describe = o.get('describe');
  let why: string | null = null;
  const w = o.get('why');
  if (w !== undefined && w !== null) {
    const s = asString(w);
    if (s === null) return [null, '"why" must be text'];
    const bad = textProblem(s, 'why', LIMITS.text);
    if (bad) return [null, bad];
    why = s;
  }
  if (quote !== undefined) {
    if (describe !== undefined) return [null, 'give either quote and replacement, or describe, not both'];
    const qs = asString(quote), rs = asString(replacement);
    if (qs === null || rs === null) return [null, 'a text change needs both "quote" and "replacement" as text ("" deletes)'];
    if (page === null) return [null, 'a text change needs "page"'];
    if (qs === '') return [null, '"quote" must not be empty'];
    const bad = textProblem(qs, 'quote', LIMITS.text) ?? textProblem(rs, 'replacement', LIMITS.replacement);
    if (bad) return [null, bad];
    return [{ id, note, rev, page, quote: qs, replacement: rs, describe: null, area: null, why }, null];
  }
  if (describe !== undefined) {
    // A stray "replacement" is ignored, as web/src/core/status.ts does.
    const ds = asString(describe);
    if (ds === null || isBlank(ds)) return [null, '"describe" must say what to change'];
    const bad = textProblem(ds, 'describe', LIMITS.text);
    if (bad) return [null, bad];
    let area: DocChange['area'] = null;
    const a = o.get('area');
    if (a !== undefined && a !== null) {
      const [x, y, aw, ah] = ['x', 'y', 'w', 'h'].map(k => asNumber(member(a, k)));
      if (x == null || y == null || aw == null || ah == null || ![x, y, aw, ah].every(n => n >= 0 && n <= 1)) {
        return [null, '"area" must be {"x", "y", "w", "h"} as page fractions from 0 to 1'];
      }
      area = { x, y, w: aw, h: ah };
    }
    return [{ id, note, rev, page, quote: null, replacement: null, describe: ds, area, why }, null];
  }
  if (replacement !== undefined) return [null, '"replacement" needs a "quote" (the exact text it replaces)'];
  return [null, 'a change needs "quote" and "replacement", or "describe"'];
}

function readMessage(v: JValue): Read<DocMessage> {
  const o = asObject(v);
  if (!o) return [null, 'each message must be an object { … }'];
  const id = asString(o.get('id'));
  if (id === null || !matches(id, ID.message)) return [null, '"id" must look like "r1-m1" (r<round>-m<number>)'];
  const note = readNoteRef(o.get('note'));
  if (!note) return [null, '"note" must be the note\'s number or its id'];
  const rev = asInt(o.get('rev'));
  if (rev === null || rev < 1) return [null, '"rev" must be the note\'s sentRev (a whole number)'];
  const k = asString(o.get('kind'));
  if (k !== 'answer' && k !== 'question' && k !== 'decline') return [null, '"kind" must be "answer", "question" or "decline"'];
  const text = asString(o.get('text'));
  if (text === null || isBlank(text)) return [null, '"text" must not be empty'];
  const bad = textProblem(text, 'text', LIMITS.text);
  if (bad) return [null, bad];
  return [{ id, note, rev, kind: k, text }, null];
}

export class AgentDocument {
  readonly json: JObject;
  readonly lines: Map<string, number>;
  readonly changes: AgentEntry<DocChange>[];
  readonly messages: AgentEntry<DocMessage>[];
  /** Missing or wrong format, round, agent, finished, applied, changes or messages. */
  readonly fileProblems: AgentProblem[] = [];

  /** Parses agent.json's text (UTF-8, already checked). Throws JSONParseError when it isn't a JSON object. */
  static parse(body: Uint8Array): AgentDocument {
    const parsed = parseJSON(body);
    const o = asObject(parsed.value);
    if (!o) throw new JSONParseError(1, 1, 'agent.json must be a JSON object: { … }');
    return new AgentDocument(o, parsed.lines);
  }

  constructor(json: JObject, lines: Map<string, number>) {
    this.json = json;
    this.lines = lines;
    const at = (path: string) => lines.get(path) ?? null;
    const problem = (path: string, item: string, message: string) => this.fileProblems.push({ line: at(path), item, message });
    if (!json.has('format')) problem('', '', 'add "format": 1');
    else if (this.format !== 1) problem('/format', '', '"format" must be 1');
    if (!json.has('round')) problem('', '', 'add "round" (notes.json → round.n)');
    else if ((this.round ?? 0) < 1) problem('/round', '', '"round" must be a whole number, 1 or more');
    const a = json.get('agent');
    if (a !== undefined && a !== null) {
      const name = asString(member(a, 'name'));
      if (!asObject(a) || name === null) {
        problem('/agent', '', '"agent" must be {"name": "…"} with optional "source" and "build"');
      } else if (name === '' || name.length > 100 || !isCleanText(name) || name.includes('\n') || name.includes('\t')) {
        problem('/agent', '', 'agent.name must be 1 to 100 characters on one line');
      }
    }
    const f = json.get('finished');
    if (f !== undefined && f !== null) {
      const summary = asString(member(f, 'summary'));
      if (!asObject(f) || (asInt(member(f, 'send')) ?? 0) < 1 || summary === null) {
        problem('/finished', '', '"finished" must be {"send": <send.seq>, "summary": "…"}');
      } else {
        const bad = textProblem(summary, 'summary', LIMITS.text);
        if (bad) problem('/finished', '', bad);
      }
    }
    const ap = json.get('applied');
    if (ap !== undefined && ap !== null) {
      const o = asObject(ap);
      if (o) {
        for (const [k, v] of o) {
          const path = `/applied/${k}`;
          if (!matches(k, ID.change)) {
            problem(path, 'applied', 'a key in "applied" is not a change id (like "r1-c1"); remove it');
          } else if (asBool(member(v, 'ok')) === null) {
            problem(path, `applied ${k}`, 'needs "ok": true or false');
          } else {
            const r = member(v, 'reason');
            if (r !== undefined) {
              const rs = asString(r);
              if (rs === null || textProblem(rs, 'reason', LIMITS.text) !== null) {
                problem(path, `applied ${k}`, '"reason" must be text without control characters');
              }
            }
          }
        }
      } else {
        problem('/applied', '', '"applied" must be an object: {"r1-c1": {"ok": true}}');
      }
    }
    for (const key of ['changes', 'messages']) {
      const v = json.get(key);
      if (v !== undefined && v !== null && !Array.isArray(v)) problem(`/${key}`, '', `"${key}" must be a list: [ … ]`);
    }
    const readId = (v: JValue, re: RegExp) => {
      const s = asString(member(v, 'id'));
      return s !== null && matches(s, re) ? s : null;
    };
    this.changes = (asArray(json.get('changes')) ?? []).map((v, index) => {
      const [value, problemText] = readChange(v);
      return { index, line: at(`/changes/${index}`), value, problem: problemText, id: readId(v, ID.change) };
    });
    this.messages = (asArray(json.get('messages')) ?? []).map((v, index) => {
      const [value, problemText] = readMessage(v);
      return { index, line: at(`/messages/${index}`), value, problem: problemText, id: readId(v, ID.message) };
    });
  }

  get format(): number | null { return asInt(this.json.get('format')); }
  get round(): number | null { return asInt(this.json.get('round')); }

  get finished(): { send: number; summary: string } | null {
    const o = asObject(this.json.get('finished'));
    const send = asInt(o?.get('send'));
    if (!o || send === null) return null;
    return { send, summary: asString(o.get('summary')) ?? '' };
  }

  /** `applied`, in the file's order; items without a boolean `ok` are left out. */
  get applied(): Map<string, AppliedResult> {
    const out = new Map<string, AppliedResult>();
    for (const [k, v] of asObject(this.json.get('applied')) ?? []) {
      const ok = asBool(member(v, 'ok'));
      if (ok !== null) out.set(k, { ok, reason: asString(member(v, 'reason')) });
    }
    return out;
  }

  /** The items that count for these notes, and why the others don't (PROTOCOL.md §6, §8), in Swift's order:
   *  1. an item that isn't an object, or has a bad id, is skipped;
   *  2. the first item with an id claims it, even if it is bad for another reason; later ones are skipped;
   *  3. then the note must exist and `rev` must be 1 to its `sentRev`;
   *  4. then the item's own fields;
   *  5. changes after the round's first 500 that count are skipped. */
  index(notes: readonly NoteFacts[]): { changes: DocChange[]; messages: DocMessage[]; problems: AgentProblem[] } {
    const out = { changes: [] as DocChange[], messages: [] as DocMessage[], problems: [] as AgentProblem[] };
    const seen = new Set<string>();
    const byNumber = new Map<number, NoteFacts>();
    const byId = new Map<string, NoteFacts>();
    for (const n of notes) { byNumber.set(n.number, n); byId.set(n.id, n); } // a later note with the same key wins
    const claim = <T>(e: AgentEntry<T>, kind: string, raw: JValue | undefined): boolean => {
      const label = e.id !== null ? `${kind} ${e.id}` : `${kind === 'change' ? 'changes' : 'messages'}[${e.index}]`;
      if (e.id === null) { out.problems.push({ line: e.line, item: label, message: e.problem ?? "can't be read" }); return false; }
      const item = `${kind} ${e.id}`;
      if (seen.has(e.id)) {
        out.problems.push({ line: e.line, item, message: 'this id is used twice; give it a new one (only the first is used)' });
        return false;
      }
      seen.add(e.id);
      const ref = readNoteRef(member(raw, 'note'));
      if (!ref) { out.problems.push({ line: e.line, item, message: '"note" must be the note\'s number or its id' }); return false; }
      const note = 'number' in ref ? byNumber.get(ref.number) : byId.get(ref.id);
      if (!note) { out.problems.push({ line: e.line, item, message: `there is no ${refLabel(ref)} in notes.json` }); return false; }
      const rev = asInt(member(raw, 'rev'));
      if (rev === null || rev < 1 || rev > note.sentRev) {
        const why = note.sentRev === 0 ? `note ${note.number} hasn't been sent to you yet`
          : `"rev" is ${rev === null ? 'not a whole number' : rev} but note ${note.number}'s sentRev is ${note.sentRev}; use ${note.sentRev}`;
        out.problems.push({ line: e.line, item, message: why });
        return false;
      }
      if (e.value === null) { out.problems.push({ line: e.line, item, message: e.problem ?? "can't be read" }); return false; }
      return true;
    };
    const changeItems = asArray(this.json.get('changes')) ?? [];
    for (const e of this.changes) {
      if (!claim(e, 'change', changeItems[e.index]) || !e.value) continue;
      if (out.changes.length >= LIMITS.changesPerRound) {
        out.problems.push({ line: e.line, item: `change ${e.value.id}`,
          message: `this round already has ${LIMITS.changesPerRound} changes, the most it can hold` });
        continue;
      }
      out.changes.push(e.value);
    }
    const messageItems = asArray(this.json.get('messages')) ?? [];
    for (const e of this.messages) {
      if (!claim(e, 'message', messageItems[e.index]) || !e.value) continue;
      out.messages.push(e.value);
    }
    return out;
  }
}

/** One round's notes.json and agent.json together, with the rules applied (Swift's ReviewSnapshot). */
export class ReviewSnapshot {
  readonly notes: NotesFile;
  readonly agent: AgentDocument | null;
  readonly changes: DocChange[] = [];
  readonly messages: DocMessage[] = [];
  readonly itemProblems: AgentProblem[] = [];

  constructor(notes: NotesFile, agent: AgentDocument | null) {
    this.notes = notes;
    this.agent = agent;
    if (!agent || !this.agentIsForThisRound) return;
    const idx = agent.index(notes.notes.map(facts));
    this.changes = idx.changes;
    this.messages = idx.messages;
    this.itemProblems = idx.problems;
  }

  get agentIsForThisRound(): boolean { return this.agent !== null && this.agent.round === this.notes.round.n; }
  get finished(): { send: number; summary: string } | null { return this.agentIsForThisRound ? this.agent!.finished : null; }

  /** The note a number or id names (deleted ones too). */
  note(ref: NoteRef): Note | null { return this.notes.notes.find(n => named(facts(n), ref)) ?? null; }

  /** Sent, not deleted, and nothing yet at its sentRev. */
  needsReply(note: Note): boolean {
    if (note.deleted || note.sentRev <= 0) return false;
    const f = facts(note);
    return !this.changes.some(c => named(f, c.note) && c.rev === note.sentRev)
      && !this.messages.some(m => named(f, m.note) && m.rev === note.sentRev);
  }

  /** Notes the agent can work on: sent and not deleted, in number order. */
  get sentNotes(): Note[] { return this.notes.notes.filter(n => !n.deleted && n.sentRev > 0).sort((a, b) => a.number - b.number); }

  /** Accepted changes on notes that aren't deleted. */
  get acceptedChanges(): DocChange[] {
    return this.changes.filter(c => this.notes.decisions[c.id]?.verdict === 'accepted' && !(this.note(c.note)?.deleted ?? true));
  }
}

export const facts = (n: Note): NoteFacts => ({ id: n.id, number: n.number, rev: n.rev, sentRev: n.sentRev, deleted: n.deleted });

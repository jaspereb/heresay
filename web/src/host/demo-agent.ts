// The browser demo's agent: a short script, not AI (SPEC §10). It reads notes.json the way a real agent would and
// writes agent.json, but every word it says comes from samples/riverbend/agent-script.json.
//
// Round 1, answer step: the three sample notes get two changes and a question. The visitor's reply to the question
// ("58" or "85") gets the matching change; anything else is answered honestly ("I'm a script…").
// Apply step: every accepted change is applied, and the matching prepared version 2 is chosen.
// Round 2 and later: every note gets a short "my part of the demo ends here" answer.
//
// Pure functions, no DOM: web/test/demo runs them in Node.
import type { AgentFile, Change, Message, MessageKind, Note, NotesFile } from '../protocol/types.ts';

export interface ScriptNote {
  key: string;
  number: number;
  page: number;
  /** Where the sample note's pin sits, and the sentence around it (used by scripts/make-sample.mjs). */
  pin: string;
  sentence: string;
  /** The note's words exactly as the sample has them. */
  text: string;
  reply: { changes?: string[]; question?: string };
}
export interface ScriptChange {
  key: string;
  page: number;
  quote: string;
  replacement: string;
  why: string;
  /** [in v1.html, in version 2's HTML]: how scripts/make-sample.mjs prints version 2. */
  html: [string, string];
}
export interface DemoScript {
  agent: string;
  notes: ScriptNote[];
  /** The one question the script asks, and the change each answer leads to. */
  answer: { note: string; if58: string; if85: string; unclear: string };
  changes: ScriptChange[];
  messages: { newNote: string; changedNote: string; reply: string; laterRound: string };
}

export interface AgentTurn {
  /** The new agent.json. */
  agent: AgentFile;
  /** Apply step only: the prepared version 2 to load (its key in the demo state), or null when there is none. */
  version: string | null;
}

type Item = { note: number | string; rev: number };
const forNote = (n: Note) => (it: Item) => it.note === n.number || it.note === n.id;

/** What the agent writes after the visitor's latest Send or Make next version. Null when nothing is asked. */
export function respond(script: DemoScript, notes: NotesFile, previous: AgentFile | null): AgentTurn | null {
  const send = notes.send;
  if (!send) return null;
  const round = notes.round.n;
  const before = previous && previous.round === round ? previous : null;
  if (before?.finished && before.finished.send >= send.seq) return null;
  const agent: AgentFile = {
    format: 1,
    round,
    agent: { name: script.agent, source: null, build: null },
    changes: [...(before?.changes ?? [])],
    messages: [...(before?.messages ?? [])],
    finished: before?.finished ?? null,
    applied: { ...(before?.applied ?? {}) },
  };
  return send.next === 'apply' ? apply(script, notes, agent, send.seq) : answer(script, notes, agent, send.seq);
}

function answer(script: DemoScript, notes: NotesFile, agent: AgentFile, seq: number): AgentTurn {
  const round = notes.round.n;
  const changes = agent.changes!;
  const messages = agent.messages!;
  const counts = { change: 0, question: 0, answer: 0, decline: 0 };
  const nextId = (kind: 'c' | 'm') => {
    const list: { id: string }[] = kind === 'c' ? changes : messages;
    const used = list.map((x) => Number(/-[cm](\d+)$/.exec(x.id)?.[1] ?? 0));
    return `r${round}-${kind}${Math.max(0, ...used) + 1}`;
  };
  const say = (n: Note, kind: MessageKind, text: string) => {
    messages.push({ id: nextId('m'), note: n.number, rev: n.sentRev, kind, text } satisfies Message);
    counts[kind]++;
  };
  const propose = (n: Note, key: string) => {
    const c = script.changes.find((x) => x.key === key);
    if (!c) throw new Error(`the demo script has no change "${key}"`);
    changes.push({ id: nextId('c'), note: n.number, rev: n.sentRev, page: c.page, quote: c.quote,
      replacement: c.replacement, why: c.why } satisfies Change);
    counts.change++;
  };

  for (const n of notes.notes) {
    if (n.deleted || n.sentRev < 1) continue;
    const mine = forNote(n);
    if (changes.some((c) => mine(c) && c.rev === n.sentRev) || messages.some((m) => mine(m) && m.rev === n.sentRev)) continue;
    if (round > 1) { say(n, 'answer', script.messages.laterRound); continue; }

    const sample = script.notes.find((s) => s.number === n.number);
    if (!sample) { say(n, 'answer', script.messages.newNote); continue; }
    const earlier = [...changes, ...messages].filter((it) => mine(it) && it.rev < n.sentRev);
    const reply = n.replies.find((r) => r.rev === n.sentRev);

    if (earlier.length === 0) {
      // The first time the agent sees this note.
      if (n.transcript.text.trim() !== sample.text) { say(n, 'answer', script.messages.changedNote); continue; }
      for (const key of sample.reply.changes ?? []) propose(n, key);
      if (sample.reply.question) say(n, 'question', sample.reply.question);
      continue;
    }
    const last = [...messages].reverse().find(mine);
    const askedLast = last?.kind === 'question' && !changes.some((c) => mine(c) && c.rev >= last.rev);
    if (reply && askedLast && sample.key === script.answer.note) {
      const picked = pick(reply.text);
      if (picked === 58) propose(n, script.answer.if58);
      else if (picked === 85) propose(n, script.answer.if85);
      else say(n, 'question', script.answer.unclear);
      continue;
    }
    say(n, 'answer', reply ? script.messages.reply : script.messages.changedNote);
  }

  agent.finished = { send: seq, summary: summary(counts) };
  return { agent, version: null };
}

/** 58 or 85, when the reply names exactly one of them. */
export function pick(text: string): 58 | 85 | null {
  const t = text.toLowerCase();
  const says58 = /(^|[^\d.,])58(?![\d])|fifty[\s-]?eight/.test(t);
  const says85 = /(^|[^\d.,])85(?![\d])|eighty[\s-]?five/.test(t);
  if (says58 === says85) return null;
  return says58 ? 58 : 85;
}

function apply(script: DemoScript, notes: NotesFile, agent: AgentFile, seq: number): AgentTurn {
  const deleted = new Set(notes.notes.filter((n) => n.deleted).flatMap((n) => [n.number, n.id]));
  const accepted = (agent.changes ?? []).filter((c) => notes.decisions[c.id]?.verdict === 'accepted' && !deleted.has(c.note));
  for (const c of accepted) agent.applied![c.id] = { ok: true };
  const next = notes.round.n + 1;
  // Which prepared version 2 holds exactly these changes. Keys follow the script's order: date-source-v58.
  const keys = script.changes
    .filter((s) => accepted.some((c) => 'quote' in c && c.page === s.page && c.quote === s.quote && c.replacement === s.replacement))
    .map((s) => s.key);
  const version = notes.round.n === 1 && keys.length > 0 ? keys.join('-') : null;
  const n = accepted.length;
  agent.finished = {
    send: seq,
    summary: version ? `Made version ${next} with ${n} accepted ${n === 1 ? 'change' : 'changes'}.`
      : 'There was nothing to apply, so there is no new version.',
  };
  return { agent, version };
}

function summary(c: Record<MessageKind | 'change', number>): string {
  const parts: string[] = [];
  const add = (k: number, one: string, many: string) => { if (k) parts.push(`${k} ${k === 1 ? one : many}`); };
  add(c.change, 'change', 'changes');
  add(c.question, 'question', 'questions');
  add(c.answer, 'answer', 'answers');
  add(c.decline, 'declined', 'declined');
  return parts.join(', ') || 'Nothing new';
}

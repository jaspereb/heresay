// The check of an agent's agent.json: the TypeScript twin of `Check.report` in mac/Sources/HeresayMCP/Check.swift
// (PROTOCOL.md §10, §13.2). The browser app writes its lines to check.json, so they must be exactly what
// `heresay-mcp check` prints for the same files: same words, order and cleaning (protocol/vectors/check.json).
import type { NotesFile, TextFile } from '../protocol/types.ts';
import { ID, LIMITS } from '../protocol/types.ts';
import { findQuote } from './anchor.ts';
import { tier2 } from './normalize.ts';
import { AgentDocument, ReviewSnapshot, describeProblem, type AgentProblem } from './agentdoc.ts';
import { JSONParseError } from './jsonlines.ts';

/** Whether the live PDF has been rebuilt since the round started (Swift's Review.PDFState). */
export type PdfState = 'unchanged' | 'rebuilt' | 'missing';

export interface CheckOutcome {
  /** 0: fine. 1: problems. (2, can't read the folder, comes only from reading the folder, never from a report.) */
  code: 0 | 1 | 2;
  /** Printable lines, at most MAX_CHECK_LINES. */
  lines: string[];
}

/** check.json holds at most this many lines; the last then says how many more there were. */
export const MAX_CHECK_LINES = 1000;

export const NOT_UTF8 = "agent.json isn't UTF-8. Write it as UTF-8 (in PowerShell: Set-Content -Encoding utf8).";
const TOO_LARGE = "agent.json is larger than 5 MB. Remove what you don't need from it.";

const fatalUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** agent.json's text as UTF-8 bytes (PROTOCOL.md §13.4): a UTF-8 byte order mark at the start is skipped. null when the
 *  bytes aren't UTF-8, or hold a NUL byte (UTF-16 without a byte order mark; JSON never has one). */
export function utf8Body(bytes: Uint8Array): Uint8Array | null {
  const body = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes;
  if (body.includes(0)) return null;
  try { fatalUtf8.decode(body); } catch { return null; }
  return body;
}

/** Reads agent.json's bytes as the check does. Throws an Error whose message is the line to report. */
export function parseAgent(bytes: Uint8Array): AgentDocument {
  if (bytes.length > LIMITS.jsonBytes) throw new Error(TOO_LARGE);
  const body = utf8Body(bytes);
  if (!body) throw new Error(NOT_UTF8);
  try {
    return AgentDocument.parse(body);
  } catch (e) {
    if (e instanceof JSONParseError) {
      throw new Error(`agent.json has a mistake at line ${e.line}, column ${e.column}: ${e.reason}. Fix it (or delete the file if you have nothing in it to keep), then try again.`);
    }
    throw e;
  }
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * The check of one review's files: notes.json (as Heresay reads it), text.json (null when missing or unreadable),
 * agent.json's exact bytes (null when there is none) and the live PDF's state (only the apply step reports it).
 */
export function checkReport(notes: NotesFile, text: TextFile | null, agentBytes: Uint8Array | null, pdf: PdfState): CheckOutcome {
  let doc: AgentDocument | null = null;
  if (agentBytes) {
    try { doc = parseAgent(agentBytes); } catch (e) { return finish([e instanceof Error ? e.message : String(e)], 1); }
  }
  const round = notes.round.n;
  const send = notes.send;
  if (!send) {
    if (!doc) return finish(["Nothing to do yet: the user hasn't sent any notes."], 0);
    return finish(["The user hasn't sent any notes yet, so agent.json isn't needed."], 0);
  }
  if (!doc) {
    return finish([`agent.json doesn't exist yet. Write it as AGENT-INSTRUCTIONS.md says, with "format": 1 and "round": ${round}.`], 1);
  }
  const lineOfPath = (path: string) => doc.lines.get(path) ?? null;
  const problems: AgentProblem[] = [...doc.fileProblems];
  const r = doc.round;
  if (r !== null && r !== round) {
    problems.push({ line: lineOfPath('/round'), item: '',
      message: `"round" is ${r} but this is round ${round} (notes.json → round.n). Heresay ignores the whole file until it says ${round}.` });
    return finish(problems.map(describeProblem), 1);
  }
  const snap = new ReviewSnapshot(notes, doc);
  problems.push(...snap.itemProblems);

  // Ids belong to this round.
  for (const e of doc.changes) {
    if (e.id !== null && !e.id.startsWith(`r${round}-`)) {
      problems.push({ line: e.line, item: `change ${e.id}`, message: `ids this round start with r${round}-, such as r${round}-c1` });
    }
  }
  for (const e of doc.messages) {
    if (e.id !== null && !e.id.startsWith(`r${round}-`)) {
      problems.push({ line: e.line, item: `message ${e.id}`, message: `ids this round start with r${round}-, such as r${round}-m1` });
    }
  }

  // Quotes are found on their page, with the same code as the UI. text.json counts only when it belongs to this
  // round's PDF.
  const pages = text && text.pdfSha256 === notes.round.pdfSha256 ? text.pages.map(p => p.text) : null;
  const lineOf = new Map<string, number | null>();
  for (const e of doc.changes) if (e.id !== null && !lineOf.has(e.id)) lineOf.set(e.id, e.line);
  let closestLeft = CLOSEST_BUDGET;
  for (const c of snap.changes) {
    if (c.quote === null || c.page === null) continue;
    const page = c.page;
    const at = (message: string): AgentProblem => ({ line: lineOf.get(c.id) ?? null, item: `change ${c.id}`, message });
    if (!pages) {
      problems.push(at("can't check quotes: text.json is missing or out of date. Ask the user to open the PDF in Heresay."));
      break;
    }
    if (page > pages.length) {
      problems.push(at(`there is no page ${page}; the PDF has ${pages.length}`));
      continue;
    }
    const note = snap.note(c.note);
    const hint: [number, number] | null = note && note.page === page && note.context
      ? [note.context.start, Math.max(note.context.start, note.context.end)] : null;
    const found = findQuote(pages, page, c.quote, hint);
    switch (found.result) {
      case 'found':
        if (sameString(c.replacement ?? '', c.quote)) problems.push(at('replacement is the same as the quote; give the full new text'));
        break;
      case 'QUOTE_TOO_SHORT':
        problems.push(at('the quote needs at least 3 characters; quote the words around the spot too'));
        break;
      case 'QUOTE_AMBIGUOUS':
        problems.push(at(`the quote occurs ${found.matches.length} times on page ${page}. Quote more words so it occurs once.`));
        break;
      case 'QUOTE_NOT_FOUND': {
        let msg = `quote not found on page ${page}.`;
        const pageText = pages[page - 1] ?? '';
        const cost = c.quote.length * pageText.length;
        let near: string | undefined;
        if (cost <= closestLeft) {
          closestLeft -= cost;
          near = closestPassages(pageText, c.quote, 1)[0];
        }
        if (near !== undefined) msg += ` Closest: "${near}".`;
        if (found.otherPages.length > 0) msg += ` It occurs on page ${found.otherPages.join(', ')}.`;
        msg += ' Copy the text from text.json exactly (not your source file).';
        problems.push(at(msg));
        break;
      }
    }
  }

  const finished = snap.finished;
  if (send.next === 'answer') {
    const open = snap.sentNotes.filter(n => snap.needsReply(n));
    for (const n of open) {
      problems.push({ line: null, item: `note ${n.number}`,
        message: `no reply yet. Add a change or a message with "note": ${n.number}, "rev": ${n.sentRev}.` });
    }
    if (open.length === 0 && (finished?.send ?? 0) < send.seq) {
      problems.push({ line: lineOfPath('/finished'), item: '',
        message: `every sent note has a reply: set "finished": {"send": ${send.seq}, "summary": "<counts>"}` });
    }
  } else {
    const applied = doc.applied;
    const accepted = snap.acceptedChanges;
    for (const c of accepted) {
      if (applied.has(c.id)) continue;
      problems.push({ line: lineOfPath('/applied'), item: `change ${c.id}`,
        message: `accepted but has no result: add "${c.id}": {"ok": true} (or {"ok": false, "reason": "…"}) to "applied"` });
    }
    const acceptedIds = new Set(accepted.map(c => c.id));
    for (const id of [...applied.keys()].sort(swiftOrder)) {
      if (acceptedIds.has(id) || !ID.change.test(id)) continue;
      problems.push({ line: lineOfPath(`/applied/${id}`), item: `applied ${id}`,
        message: `the user didn't accept ${id}; remove it from "applied" and leave that change alone` });
    }
    if ((finished?.send ?? 0) < send.seq) {
      const then = pdf === 'rebuilt'
        ? 'the PDF has already been rebuilt, so rebuild it again only if you changed the source after that'
        : 'then rebuild the PDF once';
      problems.push({ line: lineOfPath('/finished'), item: '',
        message: `when every accepted change has a result, set "finished": {"send": ${send.seq}, "summary": "…"}; ${then}` });
    }
  }

  if (problems.length === 0) {
    let what: string;
    if (send.next === 'answer') {
      what = `${plural(snap.changes.length, 'change')}, ${plural(snap.messages.length, 'message')}; every sent note has a reply.`;
    } else if (pdf === 'unchanged') {
      what = "every accepted change has a result. The PDF hasn't been rebuilt yet: rebuild the PDF once, at the same path, with the command that builds it.";
    } else if (pdf === 'rebuilt') {
      what = 'every accepted change has a result, and the PDF has been rebuilt. Nothing else to do.';
    } else {
      what = "every accepted change has a result. The PDF isn't at its path: if a build is running, wait for it, then check the PDF is there.";
    }
    return finish([`agent.json is fine: ${what}`], 0);
  }
  const sorted = problems.map((p, offset) => ({ p, offset }))
    .sort((a, b) => (a.p.line ?? Infinity) - (b.p.line ?? Infinity) || a.offset - b.offset)
    .map(x => describeProblem(x.p));
  return finish(sorted, 1);
}

/** Makes every line printable, then keeps at most MAX_CHECK_LINES: past that, the last says how many more. */
export function finish(lines: string[], code: 0 | 1 | 2): CheckOutcome {
  let out = lines.map(printable);
  if (out.length > MAX_CHECK_LINES) {
    const more = out.length - (MAX_CHECK_LINES - 1);
    out = [...out.slice(0, MAX_CHECK_LINES - 1), `…and ${more} more.`];
  }
  return { code, lines: out };
}

/** One line, safe for a terminal and for check.json: control characters (an escape sequence, a line break, a tab)
 *  become spaces, line and paragraph separators too, and invisible format characters go (Swift's printable(clean())). */
export function printable(line: string): string {
  let out = '';
  let lastCR = false;
  for (const ch of line.toWellFormed()) {
    const wasCR = lastCR;
    lastCR = ch === '\r';
    if (ch === '\n' && wasCR) continue;
    const u = ch.codePointAt(0)!;
    if (u === 0x0d || u === 0x0a || u === 0x09) { out += ' '; continue; }
    if (u < 0x20 || (u >= 0x7f && u <= 0x9f)) { out += ' '; continue; }
    if (u === 0x2028 || u === 0x2029) { out += ' '; continue; }
    if (FORMAT_CHAR.test(ch)) continue;
    out += ch;
  }
  return out;
}
const FORMAT_CHAR = /^\p{Cf}$/u;

/** Swift compares strings by canonical equivalence ("é" written two ways is the same string). */
const sameString = (a: string, b: string) => a === b || a.normalize('NFD') === b.normalize('NFD');
/** Swift's String ordering for the ASCII ids this sorts (code unit order). */
const swiftOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// ---- Closest passages (Swift's PageTexts.closestPassages): a hint for the agent when a quote isn't found ----

/** The most work one check spends on "Closest:" hints: quote length × page length, summed over the quotes not found
 *  (SECURITY-2 §2). About 100 ms. A normal page (about 5,000 characters) fits dozens of hints; past the budget the
 *  hint is left out, the same on every machine. heresay-mcp's Check.swift spends the same budget the same way (vector check-70). */
export const CLOSEST_BUDGET = 25_000_000;

/** Up to `count` passages of the page closest to the quote by tier-2 edit distance, as page text with line breaks and
 *  tabs shown as spaces. Empty when nothing is reasonably close. */
export function closestPassages(pageText: string, quote: string, count = 3): string[] {
  const q = tier2(quote).text;
  if (q.length < 3 || q.length > 400) return [];
  const p = tier2(pageText);
  if (p.text.length === 0) return [];
  const best = approximateMatches(q, p.text);
  const limit = Math.max(2, Math.floor((q.length * 2) / 5));
  const chosen: [number, number][] = [];
  for (const c of best) {
    if (c.dist > limit) continue;
    if (chosen.some(([s, e]) => s < c.end && c.start < e)) continue;
    chosen.push([c.start, c.end]);
    if (chosen.length === count) break;
  }
  return chosen.map(([a, b]) => {
    const start = p.rawStart[a]!, end = p.rawEnd[b - 1]!;
    const s = safe(pageText, start, true), e = safe(pageText, end, false);
    return pageText.slice(s, e).toWellFormed().replaceAll('\r\n', ' ').replaceAll('\n', ' ').replaceAll('\t', ' ');
  });
}

/** Sellers' approximate substring match: for every end position, the cheapest alignment of the quote ending there.
 *  Sorted by distance, then by how close its length is to the quote's, then position. */
export function approximateMatches(q: string, t: string): { start: number; end: number; dist: number }[] {
  const m = q.length;
  let prev = Array.from({ length: m + 1 }, (_, k) => k);
  let prevStart = new Array<number>(m + 1).fill(0);
  let cur = prev.slice();
  let curStart = prevStart.slice();
  const out: { start: number; end: number; dist: number }[] = [];
  for (let j = 1; j <= t.length; j++) {
    cur[0] = 0;
    curStart[0] = j;
    const tj = t.charCodeAt(j - 1);
    for (let i = 1; i <= m; i++) {
      let best = prev[i - 1]! + (q.charCodeAt(i - 1) === tj ? 0 : 1);
      let start = prevStart[i - 1]!;
      if (cur[i - 1]! + 1 < best) { best = cur[i - 1]! + 1; start = curStart[i - 1]!; }
      if (prev[i]! + 1 < best) { best = prev[i]! + 1; start = prevStart[i]!; }
      cur[i] = best;
      curStart[i] = start;
    }
    if (curStart[m]! < j) out.push({ start: curStart[m]!, end: j, dist: cur[m]! });
    [prev, cur] = [cur, prev];
    [prevStart, curStart] = [curStart, prevStart];
  }
  return out.sort((a, b) => a.dist - b.dist || Math.abs(a.end - a.start - m) - Math.abs(b.end - b.start - m) || a.start - b.start);
}

/** Moves an index off the middle of a surrogate pair. */
function safe(s: string, i: number, down: boolean): number {
  if (i <= 0 || i >= s.length) return i;
  const c = s.charCodeAt(i);
  if (c < 0xdc00 || c > 0xdfff) return i;
  return down ? i - 1 : i + 1;
}

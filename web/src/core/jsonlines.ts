// A strict JSON parser that remembers the line each value starts on, so a check can say "agent.json line 14". The
// TypeScript twin of JSONParser in mac/Sources/HeresayCore/JSON.swift: it works on the same bytes, finds the same first
// mistake and words it the same way (protocol/vectors/check.json pins this through check.ts).
//
// Objects are Maps, so keys keep the file's order (a plain object would move "1" before "a"). A repeated key keeps its
// first place and takes the last value, as Swift's JSONObject does.

export type JValue = null | boolean | number | string | JValue[] | JObject;
export type JObject = Map<string, JValue>;

export class JSONParseError extends Error {
  readonly line: number;
  readonly column: number;
  readonly reason: string;
  constructor(line: number, column: number, reason: string) {
    super(`line ${line}, column ${column}: ${reason}`);
    this.line = line;
    this.column = column;
    this.reason = reason;
  }
}

/** A parsed document and the line where each value starts, by path: "" for the root, "/changes/2" for an array item,
 *  "/changes/2/quote" for a member. Only the first LINE_DEPTH levels below the root are recorded, only paths of up to
 *  LINE_PATH_LENGTH UTF-16 units, and only the first LINE_COUNT paths in the file. */
export interface ParsedJSON { value: JValue; lines: Map<string, number> }

export const MAX_DEPTH = 64;
/** Every path a check looks up (/round, /changes/2, /applied/<id>…) is short and near the top. Without these limits one
 *  long key over a long list costs key × items (a 2.5 MB key over 2,000 items ran a 4 GB heap out of memory), and a
 *  5 MB file of tiny values keeps 2.5 million paths. Swift's are the same, so check.json still matches heresay-mcp. */
export const LINE_DEPTH = 4;
export const LINE_PATH_LENGTH = 256;
export const LINE_COUNT = 100_000;

// Strings are decoded from bytes the caller has already checked are UTF-8; ignoreBOM keeps a U+FEFF inside a string.
const utf8 = new TextDecoder('utf-8', { ignoreBOM: true });
const encoder = new TextEncoder();

const Q = 0x22, BS = 0x5c, LF = 0x0a;
const isDigit = (b: number) => b >= 0x30 && b <= 0x39;

export function parseJSON(input: Uint8Array | string): ParsedJSON {
  const bytes = typeof input === 'string' ? encoder.encode(input) : input;
  let i = 0;
  let line = 1;
  let lineStart = 0;
  const lines = new Map<string, number>();

  const fail = (reason: string) => new JSONParseError(line, i - lineStart + 1, reason);

  const skipSpace = () => {
    while (i < bytes.length) {
      const b = bytes[i]!;
      if (b === 0x20 || b === 0x09 || b === 0x0d) i++;
      else if (b === LF) { i++; line++; lineStart = i; }
      else return;
    }
  };

  const literal = (word: string) => {
    for (let k = 0; k < word.length; k++) {
      if (bytes[i + k] !== word.charCodeAt(k)) throw fail('expected a value (a string, number, object, array, true, false or null)');
    }
    i += word.length;
  };

  const hex4 = (): number => {
    if (i + 4 > bytes.length) throw fail('\\u needs four hex digits');
    let v = 0;
    for (let k = 0; k < 4; k++) {
      const c = bytes[i]!;
      let d: number;
      if (c >= 0x30 && c <= 0x39) d = c - 48;
      else if (c >= 0x61 && c <= 0x66) d = c - 87;
      else if (c >= 0x41 && c <= 0x46) d = c - 55;
      else throw fail('\\u needs four hex digits');
      v = v * 16 + d;
      i++;
    }
    return v;
  };

  const string = (): string => {
    i++;
    let out = '';
    let runStart = i;
    for (;;) {
      if (i >= bytes.length) throw fail('a string has no closing "');
      const b = bytes[i]!;
      if (b === Q) {
        out += utf8.decode(bytes.subarray(runStart, i));
        i++;
        return out;
      }
      if (b < 0x20) throw fail(b === LF ? 'a string has a raw line break; write \\n instead' : 'a string has a raw control character; escape it');
      if (b === BS) {
        out += utf8.decode(bytes.subarray(runStart, i));
        i++;
        if (i >= bytes.length) throw fail('a string has no closing "');
        const e = bytes[i]!;
        i++;
        switch (e) {
          case 0x22: out += '"'; break;
          case 0x5c: out += '\\'; break;
          case 0x2f: out += '/'; break;
          case 0x62: out += '\b'; break;
          case 0x66: out += '\f'; break;
          case 0x6e: out += '\n'; break;
          case 0x72: out += '\r'; break;
          case 0x74: out += '\t'; break;
          case 0x75: {
            let code = hex4();
            if (code >= 0xd800 && code <= 0xdbff && i + 1 < bytes.length && bytes[i] === BS && bytes[i + 1] === 0x75) {
              const save = i;
              i += 2;
              const low = hex4();
              if (low >= 0xdc00 && low <= 0xdfff) code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
              else i = save;
            }
            // A lone surrogate isn't a character: Swift makes it U+FFFD.
            out += code >= 0xd800 && code <= 0xdfff ? '\uFFFD' : String.fromCodePoint(code);
            break;
          }
          default:
            i--;
            throw fail(`\\${String.fromCharCode(e)} is not a JSON escape`);
        }
        runStart = i;
        continue;
      }
      i++;
    }
  };

  const number = (): number => {
    const start = i;
    if (bytes[i] === 0x2d) i++;
    if (!(i < bytes.length && isDigit(bytes[i]!))) throw fail('a number needs a digit');
    if (bytes[i] === 0x30) {
      i++;
      if (i < bytes.length && isDigit(bytes[i]!)) throw fail("numbers can't start with 0");
    } else {
      while (i < bytes.length && isDigit(bytes[i]!)) i++;
    }
    if (i < bytes.length && bytes[i] === 0x2e) {
      i++;
      if (!(i < bytes.length && isDigit(bytes[i]!))) throw fail('a number needs digits after the .');
      while (i < bytes.length && isDigit(bytes[i]!)) i++;
    }
    if (i < bytes.length && (bytes[i] === 0x65 || bytes[i] === 0x45)) {
      i++;
      if (i < bytes.length && (bytes[i] === 0x2b || bytes[i] === 0x2d)) i++;
      if (!(i < bytes.length && isDigit(bytes[i]!))) throw fail("a number's exponent needs digits");
      while (i < bytes.length && isDigit(bytes[i]!)) i++;
    }
    const d = Number(utf8.decode(bytes.subarray(start, i)));
    if (!Number.isFinite(d)) throw fail('the number is too large');
    return d;
  };

  const object = (path: string | null, depth: number): JObject => {
    i++;
    const o: JObject = new Map();
    skipSpace();
    if (i < bytes.length && bytes[i] === 0x7d) { i++; return o; }
    for (;;) {
      skipSpace();
      if (i >= bytes.length) throw fail('the JSON ends inside an object; a } is missing');
      if (bytes[i] !== Q) {
        if (bytes[i] === 0x7d) throw fail('remove the comma before }');
        throw fail('expected a key in double quotes');
      }
      const key = string();
      skipSpace();
      if (!(i < bytes.length && bytes[i] === 0x3a)) throw fail(`expected : after the key "${key}"`);
      i++;
      skipSpace();
      o.set(key, value(childPath(path, depth, key), depth + 1));
      skipSpace();
      if (i >= bytes.length) throw fail('the JSON ends inside an object; a } is missing');
      if (bytes[i] === 0x2c) { i++; continue; }
      if (bytes[i] === 0x7d) { i++; return o; }
      throw fail(`expected , or } after the value of "${key}"`);
    }
  };

  const array = (path: string | null, depth: number): JValue[] => {
    i++;
    const a: JValue[] = [];
    skipSpace();
    if (i < bytes.length && bytes[i] === 0x5d) { i++; return a; }
    for (;;) {
      skipSpace();
      if (i < bytes.length && bytes[i] === 0x5d) throw fail('remove the comma before ]');
      a.push(value(childPath(path, depth, String(a.length)), depth + 1));
      skipSpace();
      if (i >= bytes.length) throw fail('the JSON ends inside a list; a ] is missing');
      if (bytes[i] === 0x2c) { i++; continue; }
      if (bytes[i] === 0x5d) { i++; return a; }
      throw fail('expected , or ] in the list');
    }
  };

  /** The path of a member or item, or null when its line isn't kept (then none of its children's are either). */
  const childPath = (path: string | null, depth: number, name: string): string | null =>
    path !== null && depth + 1 <= LINE_DEPTH && lines.size < LINE_COUNT && path.length + 1 + name.length <= LINE_PATH_LENGTH
      ? `${path}/${name}` : null;

  const value = (path: string | null, depth: number): JValue => {
    if (depth >= MAX_DEPTH) throw fail('the JSON is nested too deeply');
    if (path !== null) lines.set(path, line);
    if (i >= bytes.length) throw fail('the JSON ends too early');
    const b = bytes[i]!;
    if (b === 0x7b) return object(path, depth);
    if (b === 0x5b) return array(path, depth);
    if (b === Q) return string();
    if (b === 0x74) { literal('true'); return true; }
    if (b === 0x66) { literal('false'); return false; }
    if (b === 0x6e) { literal('null'); return null; }
    if (b === 0x2d || isDigit(b)) return number();
    if (b === 0x27) throw fail('strings need double quotes ("), not single quotes');
    throw fail('expected a value (a string, number, object, array, true, false or null)');
  };

  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw fail('the file starts with a byte order mark; save it as plain UTF-8');
  skipSpace();
  const v = value('', 0);
  skipSpace();
  if (i < bytes.length) throw fail('unexpected text after the end of the JSON');
  return { value: v, lines };
}

// ---- Reading values the way Swift's JSON accessors do ----

export const isObject = (v: JValue | undefined): v is JObject => v instanceof Map;
export const asObject = (v: JValue | undefined): JObject | null => (v instanceof Map ? v : null);
export const asArray = (v: JValue | undefined): JValue[] | null => (Array.isArray(v) ? v : null);
export const asString = (v: JValue | undefined): string | null => (typeof v === 'string' ? v : null);
export const asBool = (v: JValue | undefined): boolean | null => (typeof v === 'boolean' ? v : null);
export const asNumber = (v: JValue | undefined): number | null => (typeof v === 'number' ? v : null);
/** A whole number (1 and 1.0 alike), within ±2^53; else null. */
export const asInt = (v: JValue | undefined): number | null =>
  typeof v === 'number' && Math.round(v) === v && Math.abs(v) <= 9_007_199_254_740_992 ? (v === 0 ? 0 : v) : null;
/** A member of an object; undefined when `v` isn't an object or has no such key. */
export const member = (v: JValue | undefined, key: string): JValue | undefined => (v instanceof Map ? v.get(key) : undefined);

// web/src/core/jsonlines.ts: the strict parser behind check.json's "agent.json line 14" (Swift's JSONParser). The
// check vectors pin its errors through check.ts; these pin the parts they reach only indirectly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSONParseError, asInt, parseJSON, type JValue } from '../../src/core/jsonlines.ts';

const err = (s: string | Uint8Array): [number, number, string] => {
  try { parseJSON(s); } catch (e) { if (e instanceof JSONParseError) return [e.line, e.column, e.reason]; throw e; }
  assert.fail('parsed');
};
const plain = (v: JValue): unknown => (v instanceof Map ? Object.fromEntries([...v].map(([k, x]) => [k, plain(x)]))
  : Array.isArray(v) ? v.map(plain) : v);

test('values parse as JSON.parse would', () => {
  const src = '{"a": [1, -2.5e3, true, false, null], "b": {"c": "d\\u00e9\\ud83c\\udf31\\n"}, "e": ""}';
  assert.deepEqual(plain(parseJSON(src).value), JSON.parse(src));
});

test('lines are kept by path, four levels down', () => {
  const { lines } = parseJSON('{\n "changes": [\n  {"id": "r1-c1",\n   "area": {"x": {"deep": 1}}}\n ],\n "round": 1\n}');
  assert.equal(lines.get(''), 1);
  assert.equal(lines.get('/changes'), 2);
  assert.equal(lines.get('/changes/0'), 3);
  assert.equal(lines.get('/changes/0/area'), 4);
  assert.equal(lines.get('/changes/0/area/x'), 4);
  assert.equal(lines.get('/changes/0/area/x/deep'), undefined, 'level 5 is not kept');
  assert.equal(lines.get('/round'), 6);
});

test('keys keep the file\'s order, numbers too; a repeated key keeps its place and takes the last value', () => {
  const o = parseJSON('{"b": 1, "1": 2, "a": 3, "b": 4}').value as Map<string, JValue>;
  assert.deepEqual([...o.keys()], ['b', '1', 'a']);
  assert.equal(o.get('b'), 4);
});

test('mistakes are named with their line and byte column', () => {
  assert.deepEqual(err('{"a": 1,}'), [1, 9, 'remove the comma before }']);
  assert.deepEqual(err('[1,]'), [1, 4, 'remove the comma before ]']);
  assert.deepEqual(err("{'a': 1}"), [1, 2, 'expected a key in double quotes']);
  assert.deepEqual(err("['a']"), [1, 2, 'strings need double quotes ("), not single quotes']);
  assert.deepEqual(err('{"é": x}'), [1, 8, 'expected a value (a string, number, object, array, true, false or null)']);
  assert.deepEqual(err('{\r\n"a": 01}'), [2, 7, "numbers can't start with 0"]);
  assert.deepEqual(err('{"a": "\\q"}'), [1, 9, '\\q is not a JSON escape']);
  assert.deepEqual(err('{"a": 1e999}'), [1, 12, 'the number is too large']);
  assert.deepEqual(err('{"a" 1}'), [1, 6, 'expected : after the key "a"']);
  assert.deepEqual(err('{} x'), [1, 4, 'unexpected text after the end of the JSON']);
  assert.deepEqual(err(''), [1, 1, 'the JSON ends too early']);
  assert.deepEqual(err('"\\u12"'), [1, 4, '\\u needs four hex digits']);
  assert.deepEqual(err(new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d])), [1, 1, 'the file starts with a byte order mark; save it as plain UTF-8']);
  assert.deepEqual(err('['.repeat(65)), [1, 65, 'the JSON is nested too deeply']);
});

test('a lone surrogate escape becomes U+FFFD, as in Swift', () => {
  assert.equal(parseJSON('"\\ud800x"').value, '\uFFFDx');
  assert.equal(parseJSON('"\\ud800\\u0041"').value, '\uFFFDA');
  assert.equal(parseJSON('"\\udc00"').value, '\uFFFD');
});

test('a U+FEFF inside a string stays', () => {
  assert.equal(parseJSON(new Uint8Array([0x22, 0xef, 0xbb, 0xbf, 0x61, 0x22])).value, '\uFEFFa');
});

test('asInt: whole numbers within 2^53', () => {
  assert.equal(asInt(2), 2);
  assert.equal(asInt(2.0), 2);
  assert.equal(asInt(2.5), null);
  assert.equal(asInt(2 ** 53 + 2), null);
  assert.equal(asInt('2'), null);
});

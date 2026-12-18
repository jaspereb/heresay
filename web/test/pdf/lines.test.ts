// Joining text rectangles into lines (web/src/pdf/lines.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeLines } from '../../src/pdf/lines.ts';

const r = (l: number, t: number, w: number, h: number) => ({ l, t, r: l + w, b: t + h });

test('pieces of one line join; the next line stays separate', () => {
  assert.deepEqual(mergeLines([r(10, 0, 40, 12), r(52, 0, 30, 12), r(0, 16, 25, 12)]), [r(10, 0, 72, 12), r(0, 16, 25, 12)]);
});

test('letter-spaced small capitals join the larger words beside them, in any order', () => {
  // "Only staff with a" / "C O U N T Y login can see them": the capitals are smaller and sit lower.
  const caps = [0, 6, 12, 18, 24, 30].map(x => r(x, 19, 5, 8));
  const words = r(37, 16, 80, 12);
  for (const order of [[...caps, words], [words, ...caps], [caps[4]!, words, ...caps.slice(0, 4), caps[5]!]]) {
    assert.deepEqual(mergeLines([r(0, 0, 100, 12), ...order]), [r(0, 0, 100, 12), r(0, 16, 117, 12)]);
  }
});

test('the same row in two columns stays two rectangles', () => {
  assert.deepEqual(mergeLines([r(300, 0, 50, 12), r(10, 0, 50, 12)]), [r(10, 0, 50, 12), r(300, 0, 50, 12)]);
});

test('a superscript joins its line', () => {
  assert.deepEqual(mergeLines([r(0, 4, 50, 12), r(50, 1, 4, 7)]), [r(0, 1, 54, 15)]);
});

test('nothing in, nothing out', () => {
  assert.deepEqual(mergeLines([]), []);
});

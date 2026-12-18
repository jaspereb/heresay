// Where a pin's number and mark go (D1): beside the clicked line in the margin, a mark under the line, stacking,
// the flag when there is no margin and the teardrop when there is no text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Box } from '../../src/protocol/types.ts';
import { OUTSIDE, STACK, layoutPage, type PinPlan } from '../../src/ui/pinlayout.ts';

const W = 600, H = 800;
// Lines of text 16 px tall every 20 px (a 4 px gap), from x = 60 to 540 px: 60 px margins.
const line = (i: number, x0 = 60, x1 = 540): Box => ({ x: x0 / W, y: (100 + i * 20) / H, w: (x1 - x0) / W, h: 16 / H });
const LINES = [0, 1, 2, 3].map((i) => line(i));
const at = (x: number, y: number) => ({ x: x / W, y: y / H });
const px = (b: Box) => ({ l: b.x * W, t: b.y * H, r: (b.x + b.w) * W, b: (b.y + b.h) * H });
const placed = (p: PinPlan | undefined) => {
  assert.ok(p && p.kind !== 'tear', `expected a margin or flag pin, got ${p?.kind}`);
  return p;
};
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 0.01, `${a} ≠ ${b}`);

test('the number sits in the margin on the side of the click, 6 px outside the text', () => {
  const plan = layoutPage([{ id: 'a', at: at(150, 108), own: [] }, { id: 'b', at: at(450, 128), own: [] }], LINES, W, H);
  const a = placed(plan.get('a')), b = placed(plan.get('b'));
  assert.equal(a.kind, 'margin'); assert.equal(a.side, 'l');
  near(px(a.headBox).r, 60 - OUTSIDE);
  assert.equal(b.side, 'r');
  near(px(b.headBox).l, 540 + OUTSIDE);
  // the dotted link runs from the number to the mark
  assert.ok(a.link && b.link);
});

test('the mark sits under the clicked line, never over its letters or the next line', () => {
  const plan = layoutPage([{ id: 'a', at: at(150, 108), own: [] }], LINES, W, H);
  const m = px(placed(plan.get('a')).markBox);
  near(m.t, 116); // the clicked line's bottom
  assert.ok(m.b <= 120, `mark reaches ${m.b}, next line starts at 120`);
  near((m.l + m.r) / 2, 150); // centred on the click
});

test('a tight gap gives a thinner mark that still fits', () => {
  const tight = [line(0), { ...line(1), y: (100 + 16 + 3) / H }];
  const p = placed(layoutPage([{ id: 'a', at: at(150, 108), own: [] }], tight, W, H).get('a'));
  assert.equal(p.mark.bar, 2);
  assert.ok(p.mark.notch + p.mark.bar <= 3);
  const touching = [line(0), { ...line(1), y: (100 + 16 + 1) / H }];
  assert.equal(placed(layoutPage([{ id: 'a', at: at(150, 108), own: [] }], touching, W, H).get('a')).mark.bar, 1.5);
});

test('numbers on the same line stack outwards and never overlap', () => {
  const plan = layoutPage([{ id: 'a', at: at(150, 108), own: [] }, { id: 'b', at: at(200, 108), own: [] }], LINES, W, H);
  const a = px(placed(plan.get('a')).headBox), b = px(placed(plan.get('b')).headBox);
  near(a.r, 60 - OUTSIDE);
  near(b.r, 60 - OUTSIDE - STACK);
  assert.ok(b.r <= a.l, 'the second number sits fully outside the first');
});

test('a side without room sends the number to the other margin', () => {
  const lines = [0, 1].map((i) => line(i, 10, 540)); // 10 px on the left: too narrow for an 18 px number
  const p = placed(layoutPage([{ id: 'a', at: at(100, 108), own: [] }], lines, W, H).get('a'));
  assert.equal(p.side, 'r');
});

test('no room in either margin: a small flag above the line, mark still under it', () => {
  const lines = [0, 1].map((i) => line(i, 8, 592));
  const p = placed(layoutPage([{ id: 'a', at: at(300, 108), own: [] }], lines, W, H).get('a'));
  assert.equal(p.kind, 'flag');
  assert.ok(px(p.headBox).b <= 100, 'the flag stands above the clicked line');
  near(px(p.markBox).t, 116);
});

test('no text under the click: the teardrop pin at the spot', () => {
  const p = layoutPage([{ id: 'a', at: at(300, 400), own: [] }], LINES, W, H).get('a');
  assert.equal(p?.kind, 'tear');
  const b = px(p!.headBox);
  near(b.r, 300); near(b.b, 400);
  // and with no text on the page at all
  assert.equal(layoutPage([{ id: 'a', at: at(300, 108), own: [] }], [], W, H).get('a')?.kind, 'tear');
});

test('a click just past the end of a line is on that line; far past it is not', () => {
  const short = [line(0, 60, 300), line(1)];
  assert.equal(layoutPage([{ id: 'a', at: at(315, 108), own: [] }], short, W, H).get('a')?.kind, 'margin');
  assert.equal(layoutPage([{ id: 'a', at: at(400, 108), own: [] }], short, W, H).get('a')?.kind, 'tear');
});

test("the note's own text (its sentence or table row) decides the line before the page's lines", () => {
  // a table row taller than the page line found under the click
  const row: Box = { x: 60 / W, y: 96 / H, w: 480 / W, h: 30 / H };
  const p = placed(layoutPage([{ id: 'a', at: at(150, 108), own: [row] }], LINES, W, H).get('a'));
  near(px(p.markBox).t, 126);
});

// Note crops (PROTOCOL.md §9.5): the area around a note, rendered 1,000 px wide, with the pin or box drawn in blue, as a
// base64 PNG for host.writeCrop().
import type { PDFPageProxy } from 'pdfjs-dist';
import type { Anchor, Box } from '../protocol/types.ts';
import { LIMITS } from '../protocol/types.ts';

const BLUE = '#0B63CE';
const WIDTH = 1000;
const MAX_HEIGHT = 2400;

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/** The crop's area in page fractions: a box grown by 10% of its size on each side, or a full-width band 40% of the
 *  page's width tall, centred on a pin (moved inside the page at the top and bottom). */
export function cropArea(anchor: Anchor, pageW: number, pageH: number): Box {
  if ('w' in anchor) {
    const x0 = clamp01(anchor.x - anchor.w * 0.1), y0 = clamp01(anchor.y - anchor.h * 0.1);
    const x1 = clamp01(anchor.x + anchor.w * 1.1), y1 = clamp01(anchor.y + anchor.h * 1.1);
    return { x: x0, y: y0, w: Math.max(x1 - x0, 0.01), h: Math.max(y1 - y0, 0.01) };
  }
  const h = Math.min(1, (0.4 * pageW) / pageH);
  const y = Math.min(Math.max(anchor.y - h / 2, 0), 1 - h);
  return { x: 0, y, w: 1, h };
}

/** Renders the crop and returns it as base64 PNG (no data: prefix). */
export async function renderCrop(page: PDFPageProxy, anchor: Anchor): Promise<string> {
  const base = page.getViewport({ scale: 1 });
  const area = cropArea(anchor, base.width, base.height);
  let scale = WIDTH / (area.w * base.width);
  if (area.h * base.height * scale > MAX_HEIGHT) scale = MAX_HEIGHT / (area.h * base.height);
  for (let attempt = 0; attempt < 3; attempt++) {
    const png = await draw(page, anchor, area, scale);
    // Crops are at most 2 MB (base64 is 4/3 of that).
    if (png.length * 0.75 <= LIMITS.cropBytes) return png;
    scale *= 0.7;
  }
  throw new Error('E_TOO_LARGE: the crop is over 2 MB');
}

async function draw(page: PDFPageProxy, anchor: Anchor, area: Box, scale: number): Promise<string> {
  const vp = page.getViewport({ scale });
  const ox = area.x * vp.width;
  const oy = area.y * vp.height;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(area.w * vp.width));
  canvas.height = Math.max(1, Math.round(area.h * vp.height));
  await page.render({ canvas, viewport: vp, transform: [1, 0, 0, 1, -ox, -oy] }).promise;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('E_CANVAS: no 2D context');
  ctx.save();
  ctx.strokeStyle = BLUE;
  ctx.fillStyle = BLUE;
  if ('w' in anchor) {
    ctx.lineWidth = 3;
    ctx.strokeRect(anchor.x * vp.width - ox, anchor.y * vp.height - oy, anchor.w * vp.width, anchor.h * vp.height);
  } else {
    // A ring round the spot, thin and see-through, so the words under and around it stay readable for the agent.
    const x = anchor.x * vp.width - ox;
    const y = anchor.y * vp.height - oy;
    ctx.beginPath();
    ctx.arc(x, y, 16, 0, Math.PI * 2);
    ctx.globalAlpha = 0.14;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.lineWidth = 3;
    ctx.stroke();
  }
  ctx.restore();
  const url = canvas.toDataURL('image/png');
  canvas.width = canvas.height = 0;
  return url.slice(url.indexOf(',') + 1);
}

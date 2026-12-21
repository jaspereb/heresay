#!/usr/bin/env node
// Renders the browser app's icons (ARCH-2 §12.2) from site/assets/icon.svg with headless Chromium through Playwright
// (already a dev dependency), into web/app/icons/: icon-192.png, icon-512.png, icon-maskable-512.png and icon.svg.
// Run it once when the icon changes; the files are committed.   node scripts/make-icons.mjs
// The maskable icon fills the whole square with the page's paper and shrinks the drawing into the middle 80%, so a
// circle or rounded mask never cuts the speech bubble or the pin.
import { chromium } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'web', 'app', 'icons');
const svg = readFileSync(join(root, 'site', 'assets', 'icon.svg'), 'utf8');

function maskable(src) {
  // The squircle body is the first path, filled with the paper gradient: swap it for a full-bleed square, and scale
  // the rest (lines, pin, bubble) around the centre.
  const body = /<path d="[^"]*" fill="url\(#paper\)" filter="url\(#drop\)"\/>/;
  if (!body.test(src)) throw new Error('site/assets/icon.svg: the paper body path was not found');
  const open = src.replace(body, '<rect width="1024" height="1024" fill="url(#paper)"/>\n  <g transform="translate(512 512) scale(0.86) translate(-512 -512)">');
  return open.replace(/<\/svg>\s*$/, '  </g>\n</svg>\n');
}

mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  const render = async (text, size, file) => {
    await page.setViewportSize({ width: size, height: size });
    const src = `data:image/svg+xml;base64,${Buffer.from(text).toString('base64')}`;
    await page.setContent(`<!DOCTYPE html><html><body style="margin:0;background:transparent"><img id="i" alt="" width="${size}" height="${size}" src="${src}"></body></html>`);
    await page.locator('#i').evaluate((img) => img.decode());
    await page.locator('#i').screenshot({ path: join(out, file), omitBackground: true });
    console.log(`web/app/icons/${file}`);
  };
  await render(svg, 192, 'icon-192.png');
  await render(svg, 512, 'icon-512.png');
  await render(maskable(svg), 512, 'icon-maskable-512.png');
  writeFileSync(join(out, 'icon.svg'), svg);
  console.log('web/app/icons/icon.svg');
} finally {
  await browser.close();
}

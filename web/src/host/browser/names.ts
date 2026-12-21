// Fixed names and numbers for the browser app (ARCH-2 §19 W0). Changing one later breaks something users already
// have (stored handles, an installed app, a lock between windows), so they live here, once.
// Plain constants with no DOM types, so scripts/build-web.mjs can import this file too.

/** The app's address, for links from the site and the release notes only; the app itself uses relative URLs.
 *  The build reads HERESAY_APP_URL and falls back to this. Owner decision 2026-12-21: keep jaspereb.github.io. */
export const APP_URL_DEFAULT = 'https://jaspereb.github.io/heresay/app/';

// ---- Build (ARCH-2 §15) ----
export const BUILD = {
  entry: 'web/src/entry-browser.ts',          // production
  testEntry: 'web/src/entry-browser-test.ts', // OPFS or Node-shim pickers; never built into dist/site
  serviceWorker: 'web/src/sw.ts',              // → sw.js, scope ./
  pollWorker: 'web/src/host/browser/poll-worker.ts', // → poll-worker.js
  manifest: 'web/app/manifest.webmanifest',
  icons: 'web/app/icons',
  out: 'dist/site/app',
  testOut: 'dist/test-app',
  fileList: 'app-files.json',                  // every file of out/ with its SHA-256
} as const;

/** The page's Content-Security-Policy, as a meta tag first in <head> (GitHub Pages can't send headers). The spike
 *  rendered PDF.js under this (2026-12-21); without 'wasm-unsafe-eval' PDF.js falls back from wasm to JavaScript. */
export const APP_CSP = [
  "default-src 'none'", "script-src 'self'", "worker-src 'self'", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:", "media-src 'self' blob:", "connect-src 'self'", "font-src 'self'",
  "manifest-src 'self'", "object-src 'none'", "base-uri 'none'", "form-action 'none'",
].join('; ');

// ---- Browser storage, all under Heresay's own names (ARCH-2 §5.4) ----
export const IDB_NAME = 'heresay-app';
export const IDB_VERSION = 1;
export const IDB_STORES = { roots: 'roots', reviews: 'reviews', takes: 'takes', meta: 'meta' } as const;
/** The app's prefs in localStorage: `heresay.app.<key>`. The demo, on the same origin, uses `heresay.<key>`. */
export const PREF_PREFIX = 'heresay.app.';
/** The backups folder in the origin's private file system (OPFS). */
export const OPFS_BACKUPS = 'backups';
export const MAX_REVIEWS = 50;
export const RECENT_SHOWN = 10;

// ---- The page address and locks (ARCH-2 §5.7) ----
/** ?r=<key> names the review a page shows. */
export const REVIEW_PARAM = 'r';
export const RECORD_KEY = /^[0-9a-z]{12}$/;
export const lockForReview = (key: string): string => `heresay:review:${key}`;
export const lockForReviewId = (reviewId: string): string => `heresay:id:${reviewId}`;

// ---- Files in the notes folder (PROTOCOL.md §1, §13) ----
export const CHECK_FILE = 'check.json';
/** Any file the browser is still writing, or left behind by a crash. Readers ignore these. */
export const SWAP_FILE = /\.crswap$/;
/** Swap files of the app's own files that the app removes at open (a second writer adds .1, .2 …). Only in the
 *  notes folder itself, crops/ and audio/; never agent.json's or anything else's. */
export const APP_SWAP_LEFTOVER = /^(notes\.json|text\.json|check\.json|AGENT-INSTRUCTIONS\.md|\.gitignore)(\.[0-9]+)?\.crswap$/;
export const MEDIA_SWAP_LEFTOVER = /^[0-9a-z-]+\.(png|m4a|webm)(\.[0-9]+)?\.crswap$/;

// ---- Recording (ARCH-2 §10). Ask for the codec by name: plain 'audio/mp4' records Opus. ----
export const AUDIO_FORMATS = [
  { mimeType: 'audio/mp4;codecs=mp4a.40.2', ext: 'm4a', contentType: 'audio/mp4' },  // AAC, as the Mac records
  { mimeType: 'audio/webm;codecs=opus', ext: 'webm', contentType: 'audio/webm' },    // e.g. Windows N editions
] as const;
export const AUDIO_BITS_PER_SECOND = 64_000;
export const AUDIO_TIMESLICE_MS = 1000;
export const TAKE_CAP_MS = 300_000;
export const SPEECH_ENGINE = 'browser-on-device';

// ---- Timing (ARCH-2 §6, §8, §9) ----
export const POLL_MS = 1000;
export const CHECK_DEBOUNCE_MS = 300;
export const BACKUP_DELAY_MS = 2000;
export const WRITE_RETRY_MS = [200, 400, 800] as const;
export const SPEECH_INSTALL_POLL_MS = 5000;

// ---- Sizes (PROTOCOL.md §2, plus the PDF cap of SPEC 1.0 §7) ----
export const MAX_PDF_BYTES = 500_000_000;

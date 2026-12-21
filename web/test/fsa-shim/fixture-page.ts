// The page half of make-fixture.mjs, bundled with esbuild and run in headless Chromium. It does what the browser app
// does with a PDF (opens it with the app's own loadPdf: page text, text.json, note crops) and records takes with
// MediaRecorder, as the app's recorder does. The microphone is always Chromium's fake one, playing a generated tone
// (make-fixture.mjs launches Chromium with the fake media flags); never a real microphone or a voice.
import { loadPdf, type PdfDoc } from '../../src/pdf/viewer.ts';
import { AUDIO_BITS_PER_SECOND, AUDIO_TIMESLICE_MS } from '../../src/host/browser/names.ts';
import type { Anchor, TextFile } from '../../src/protocol/types.ts';
import type { PageItems } from '../../src/core/nearby.ts';

export interface Take { b64: string; durationMs: number; peakDbfs: number }

export interface FixturePage {
  open(id: string, b64: string): Promise<{ pageCount: number; sha256: string }>;
  textFile(id: string, sha256: string): Promise<TextFile>;
  pageItems(id: string, page: number): Promise<PageItems>;
  renderCrop(id: string, page: number, anchor: Anchor): Promise<string>;
  /** Records `ms` of the fake microphone in `mimeType`, as audio.ts does (one stream, 64 kbit/s, 1 s chunks). */
  record(mimeType: string, ms: number): Promise<Take>;
}

declare global {
  interface Window { fixture: FixturePage }
}

const docs = new Map<string, PdfDoc>();
const doc = (id: string): PdfDoc => {
  const d = docs.get(id);
  if (!d) throw new Error(`no PDF ${id}`);
  return d;
};

const fromB64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
function toB64(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

window.fixture = {
  async open(id, b64) {
    const d = await loadPdf({ data: fromB64(b64) });
    docs.set(id, d);
    return { pageCount: d.pageCount, sha256: d.sha256 };
  },
  textFile: (id, sha256) => doc(id).textFile(sha256),
  async pageItems(id, page) {
    const p = await doc(id).pageItems(page);
    return { n: p.n, w: p.w, h: p.h, text: p.text, items: p.items.map((it) => ({ ...it })) };
  },
  renderCrop: (id, page, anchor) => doc(id).renderCrop(page, anchor),
  async record(mimeType, ms) {
    if (!MediaRecorder.isTypeSupported(mimeType)) throw new Error(`this Chromium can't record ${mimeType}`);
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
    const rec = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: AUDIO_BITS_PER_SECOND });
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    const stopped = new Promise((r) => { rec.onstop = r; });
    rec.start(AUDIO_TIMESLICE_MS);
    await new Promise((r) => setTimeout(r, ms));
    rec.stop();
    await stopped;
    for (const t of stream.getTracks()) t.stop();
    const bytes = new Uint8Array(await new Blob(chunks, { type: mimeType }).arrayBuffer());
    // The length and loudness of what was recorded, from the file itself.
    const audio = await new OfflineAudioContext(1, 48_000, 48_000).decodeAudioData(bytes.slice().buffer);
    let peak = 0;
    for (let c = 0; c < audio.numberOfChannels; c++) for (const v of audio.getChannelData(c)) peak = Math.max(peak, Math.abs(v));
    return {
      b64: toB64(bytes),
      durationMs: Math.round(audio.duration * 1000),
      peakDbfs: peak > 0 ? Math.round(20 * Math.log10(peak) * 10) / 10 : -160,
    };
  },
};

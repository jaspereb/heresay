// A Host that keeps files in memory and records every call, and a StoreDoc over a real PDF, for the store's tests.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Host, HostEvents, Recording, Session } from '../../src/host/host.ts';
import type { StoreDoc } from '../../src/core/store.ts';
import { TextIndex } from '../../src/pdf/textindex.ts';
import { repo } from '../lib/repo.ts';

export interface FakeHost extends Host {
  files: Map<string, string>;
  crops: Map<string, string>;
  copied: string[];
  transcribed: string[];
  writes: { name: string; at: number }[];
  /** Make the next writes fail with this error. */
  failWrites: string | null;
  emit<E extends keyof HostEvents>(e: E, d: HostEvents[E]): void;
  startRoundArgs: { notes: string; text: string } | null;
}

export function session(over: Partial<Session> = {}): Session {
  return {
    pdfName: 'riverbend.pdf', pdfPath: '/Volumes/Example/Grants/riverbend.pdf', folderPath: '/Volumes/Example/Grants/riverbend.heresay',
    round: 1, pdfSha256: '0'.repeat(64), incomingSha256: null, sync: null, fallbackFolder: false, isSample: false, recording: null,
    ...over,
  };
}

export function fakeHost(files: Record<string, string> = {}): FakeHost {
  const listeners = new Map<string, Set<(d: never) => void>>();
  const h: FakeHost = {
    kind: 'demo',
    caps: { record: true, connect: false, reveal: false },
    files: new Map(Object.entries(files)),
    crops: new Map(),
    copied: [],
    transcribed: [],
    writes: [],
    failWrites: null,
    startRoundArgs: null,
    hello: async () => ({ version: '9.9.9', macOS: null, locale: 'en-US', speech: 'ready', firstRun: false, claudeDesktopInstalled: false }),
    session: async () => null,
    openPanel: async () => {},
    openSample: async () => {},
    pdfUrl: () => '',
    read: async name => h.files.get(name) ?? null,
    write: async (name, json) => {
      if (h.failWrites) throw new Error(h.failWrites);
      h.files.set(name, json);
      h.writes.push({ name, at: performance.now() });
    },
    writeCrop: async (id, png) => { h.crops.set(id, png); },
    startRound: async (notes, text) => {
      h.startRoundArgs = { notes, text };
      h.files.set('notes', notes);
      h.files.set('text', text);
      h.files.delete('agent');
      const n = JSON.parse(notes);
      return session({ round: n.round.n, pdfSha256: n.round.pdfSha256 });
    },
    record: async () => {},
    stopRecording: async (): Promise<Recording> => ({ audioId: '', durationMs: 0, peakDbfs: -60, silent: true }),
    cancelRecording: async () => {},
    transcribe: async id => { h.transcribed.push(id); },
    audioUrl: () => '',
    copy: async text => { h.copied.push(text); },
    reveal: async () => {},
    openSettings: async () => {},
    connectInfo: async () => ({ helperPath: '', canConnect: false, claudeCode: '', codex: '', mcpJson: '' }),
    addToClaudeDesktop: async () => {},
    moveToApplications: async () => {},
    setPref: async () => {},
    on(e, cb) {
      let set = listeners.get(e);
      if (!set) listeners.set(e, (set = new Set()));
      const fn = cb as (d: never) => void;
      set.add(fn);
      return () => { set.delete(fn); };
    },
    emit(e, d) { for (const cb of listeners.get(e) ?? []) (cb as (x: typeof d) => void)(d); },
  };
  return h;
}

/** A StoreDoc over a PDF in the repo, read with pdfjs-dist in Node. Crops are a fixed fake PNG. */
export async function realDoc(rel: string): Promise<StoreDoc & { sha256: string; crops: number; close(): Promise<void> }> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const bytes = readFileSync(repo(rel));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), enableXfa: false });
  const pdf = await task.promise;
  const idx = new TextIndex(pdf, pdfjs.version);
  const doc = {
    sha256,
    crops: 0,
    pageCount: pdf.numPages,
    textFile: (sha: string) => idx.textFile(sha),
    pageItems: (n: number) => idx.page(n),
    renderCrop: async () => { doc.crops++; return 'iVBORw0KGgo='; },
    close: () => task.destroy(),
  };
  return doc;
}

export const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));

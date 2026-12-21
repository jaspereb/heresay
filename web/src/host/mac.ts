// Host for the Mac app: every method is one bridge command (protocol/PROTOCOL.md §12). Never passes a path or a URL.
import type { AppFile, ConnectInfo, Hello, Host, HostEvents, Recording, Session } from './host.ts';
import { validPref } from './host.ts';

interface Bridge { postMessage(msg: { v: 1; cmd: string; args: Record<string, unknown> }): Promise<unknown> }
declare global {
  interface Window {
    webkit?: { messageHandlers?: { heresay?: Bridge } };
    /** emit: the app's events. flush: set by the page while a review is open; the app awaits it (2 s at most) before a
     *  window closes or the app quits. */
    __heresay?: { emit(name: string, data: unknown): void; flush?: () => Promise<void> };
  }
}

const AUDIO_ID = /^(n-[0-9a-z]{8}-[1-9][0-9]{0,3}|u-[0-9a-z]{8})$/;

async function call<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  const bridge = window.webkit?.messageHandlers?.heresay;
  if (!bridge) throw new Error('E_NO_BRIDGE: not running inside Heresay.app');
  return (await bridge.postMessage({ v: 1, cmd, args })) as T;
}

export function createMacHost(): Host {
  const listeners = new Map<string, Set<(d: never) => void>>();
  const page: NonNullable<Window['__heresay']> = {
    emit(name, data) {
      for (const cb of listeners.get(name) ?? []) cb(data as never);
    },
  };
  window.__heresay = page;
  return {
    kind: 'mac',
    caps: { record: true, connect: true, reveal: true },
    hello: () => call<Hello>('app.hello'),
    session: () => call<Session | null>('doc.session'),
    openPanel: () => call<void>('doc.openPanel'),
    openSample: () => call<void>('doc.openSample'),
    pdfUrl: (which) => `heresay://local/doc/${which === 'incoming' ? 'incoming' : 'current'}.pdf`,
    read: (name: AppFile | 'agent') => call<string | null>('file.read', { name }),
    write: (name: AppFile, json: string) => call<void>('file.write', { name, json }),
    writeCrop: (noteId, png) => call<void>('file.writeCrop', { noteId, png }),
    startRound: (notes, text) => call<Session>('round.start', { notes, text }),
    record: (audioId) => call<void>('rec.start', { audioId }),
    stopRecording: () => call<Recording>('rec.stop'),
    cancelRecording: () => call<void>('rec.cancel'),
    transcribe: (audioId) => call<void>('speech.transcribe', { audioId }),
    audioUrl: (audioId) => {
      if (!AUDIO_ID.test(audioId)) throw new Error(`E_INVALID: bad audio id ${audioId}`);
      // No extension: the app serves the .m4a, or a browser's .webm (PROTOCOL.md §12).
      return `heresay://local/audio/${audioId}`;
    },
    copy: (text) => call<void>('ui.copy', { text }),
    reveal: () => call<void>('ui.reveal'),
    openSettings: (pane) => call<void>('ui.openSettings', { pane }),
    connectInfo: () => call<ConnectInfo>('agent.info'),
    addToClaudeDesktop: () => call<void>('agent.addToClaudeDesktop'),
    moveToApplications: () => call<void>('app.moveToApplications'),
    setPref: async (key, value) => {
      if (!validPref(key, value)) throw new Error(`E_INVALID: bad pref ${key}`);
      await call<void>('app.setPref', { key, value });
    },
    setFlush: (fn) => { if (fn) page.flush = fn; else delete page.flush; },
    on<E extends keyof HostEvents>(e: E, cb: (d: HostEvents[E]) => void) {
      let set = listeners.get(e);
      if (!set) listeners.set(e, (set = new Set()));
      const fn = cb as (d: never) => void;
      set.add(fn);
      return () => { set.delete(fn); };
    },
  };
}

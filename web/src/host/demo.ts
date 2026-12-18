// Host for the browser demo: everything in memory, no microphone, no network. W0 stub; W3 builds the real one.
import type { AppFile, Host, HostEvents } from './host.ts';

const notYet = (what: string) => Promise.reject(new Error(`E_NOT_BUILT: ${what} is not in the demo yet`));

export function createDemoHost(): Host {
  const files = new Map<AppFile | 'agent', string>();
  const listeners = new Map<string, Set<(d: never) => void>>();
  return {
    kind: 'demo',
    caps: { record: false, connect: false, reveal: false },
    hello: async () => ({
      version: __HERESAY_VERSION__, macOS: null, locale: navigator.language, speech: 'unavailable',
      firstRun: false, claudeDesktopInstalled: false,
    }),
    session: async () => null,
    openPanel: () => notYet('Open'),
    openSample: () => notYet('the sample'),
    pdfUrl: (which) => `samples/riverbend-${which === 'incoming' ? 'v2' : 'v1'}.pdf`,
    read: async (name) => files.get(name) ?? null,
    write: async (name, json) => { files.set(name, json); },
    writeCrop: async () => {},
    startRound: () => notYet('rounds'),
    record: () => notYet('recording'),
    stopRecording: () => notYet('recording'),
    cancelRecording: async () => {},
    transcribe: async () => {},
    audioUrl: () => '',
    copy: (text) => navigator.clipboard.writeText(text),
    reveal: async () => {},
    openSettings: async () => {},
    connectInfo: () => notYet('Connect'),
    addToClaudeDesktop: () => notYet('Connect'),
    moveToApplications: async () => {},
    on<E extends keyof HostEvents>(e: E, cb: (d: HostEvents[E]) => void) {
      let set = listeners.get(e);
      if (!set) listeners.set(e, (set = new Set()));
      const fn = cb as (d: never) => void;
      set.add(fn);
      return () => { set.delete(fn); };
    },
  };
}

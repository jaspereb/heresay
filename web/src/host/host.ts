// The one interface between the web UI and whatever hosts it: the Mac app (mac.ts) or the browser demo (demo.ts).
// Exactly as ARCHITECTURE §3; the bridge behind the Mac host is protocol/PROTOCOL.md §12.
// main.ts exports startApp(host: Host). entry-mac.ts and entry-demo.ts are separate builds, so the app carries no demo code.

export type AppFile = 'notes' | 'text';

export interface Host {
  readonly kind: 'mac' | 'demo';
  readonly caps: { record: boolean; connect: boolean; reveal: boolean };
  hello(): Promise<Hello>;
  session(): Promise<Session | null>;                 // null: show the start screen
  openPanel(): Promise<void>;  openSample(): Promise<void>;
  pdfUrl(which: 'current' | 'incoming'): string;      // fetch() it; Mac: heresay://local/doc/<which>.pdf
  read(name: AppFile | 'agent'): Promise<string | null>;
  write(name: AppFile, json: string): Promise<void>;  // atomic
  writeCrop(noteId: string, pngBase64: string): Promise<void>;
  startRound(notesJson: string, textJson: string): Promise<Session>;
  record(audioId: string): Promise<void>;
  stopRecording(): Promise<Recording>;
  cancelRecording(): Promise<void>;
  transcribe(audioId: string): Promise<void>;         // result arrives as a 'transcript' event
  audioUrl(audioId: string): string;                  // Mac: heresay://local/audio/<id>.m4a
  copy(text: string): Promise<void>;
  reveal(): Promise<void>;
  openSettings(pane: 'microphone' | 'speech'): Promise<void>;
  connectInfo(): Promise<ConnectInfo>;
  addToClaudeDesktop(): Promise<void>;
  moveToApplications(): Promise<void>;
  on<E extends keyof HostEvents>(e: E, cb: (d: HostEvents[E]) => void): () => void;
  /** Remembers one of the page's few choices (PROTOCOL.md §12 app.setPref). Mac: UserDefaults; demo: localStorage.
   *  `hello().prefs` gives them back. Only the keys and values of Prefs; anything else is E_INVALID. */
  setPref<K extends PrefKey>(key: K, value: NonNullable<Prefs[K]>): Promise<void>;
  /** Mac only: what the app calls (window.__heresay.flush) before a window closes or the app quits, so edits still in a
   *  field or on the save timer are written. null when no review is open. */
  setFlush?(fn: (() => Promise<void>) | null): void;
  /** Demo only (the Mac host leaves it out): ▶ reads a note's text aloud instead of playing a recording (SPEC §10). */
  readonly readAloud?: ReadAloud;
}
/** The page's remembered choices. Omitted: never set. agentChoice: 1–40 of a-z, 0-9 and "-". */
export interface Prefs { copiedSheetHidden?: boolean; agentChoice?: string; sidebarHidden?: boolean; primerShown?: boolean }
export type PrefKey = keyof Prefs;
export const PREF_KEYS: readonly PrefKey[] = ['copiedSheetHidden', 'agentChoice', 'sidebarHidden', 'primerShown'];
/** The same checks as the Mac's app.setPref, so the demo refuses what the app refuses. */
export function validPref(key: string, value: unknown): key is PrefKey {
  if (!(PREF_KEYS as readonly string[]).includes(key)) return false;
  if (key === 'agentChoice') return typeof value === 'string' && value.length <= 40 && /^[a-z0-9-]+$/.test(value);
  return typeof value === 'boolean';
}
/** Reads text aloud with a voice on this device (speechSynthesis, local voices only: never a network voice). */
export interface ReadAloud {
  /** True once a local voice is ready. False: show no ▶. */
  available(): Promise<boolean>;
  /** Stops anything playing, then reads `text`; resolves when it ends or is stopped. */
  speak(text: string): Promise<void>;
  stop(): void;
}
export type SpeechStatus = 'ready' | 'downloading' | 'needs-download' | 'unavailable' | 'denied';
export interface Hello { version: string; macOS: string | null; locale: string; speech: SpeechStatus;
  firstRun: boolean; claudeDesktopInstalled: boolean; prefs?: Prefs }
export interface Session { pdfName: string; pdfPath: string; folderPath: string; round: number; pdfSha256: string;
  incomingSha256: string | null; sync: string | null; fallbackFolder: boolean; isSample: boolean;
  recording: { audioId: string; elapsedMs: number } | null }
export interface Recording { audioId: string; durationMs: number; peakDbfs: number; silent: boolean }
export interface ConnectInfo { helperPath: string; canConnect: boolean; claudeCode: string; codex: string; mcpJson: string }
export interface HostEvents {
  level: { dbfs: number; device?: string };                   // 20 a second while recording; device: the mic's name
  recordingStopped: { recording: Recording; reason: 'cap' | 'device' | 'closing' };
  transcript: { audioId: string; text: string | null; engine: string; locale: string;
                error?: 'no-model' | 'unavailable' | 'failed' };
  speech: { status: SpeechStatus; progress?: number };
  agentChanged: {};  pdfChanged: { sha256: string };  folderRestored: {};
  menu: { command: string };                                  // e.g. 'send', 'makeVersion', 'zoomIn'
  // Mac menu commands: send, makeVersion, wholeDocumentNote, connect, zoomIn, zoomOut, zoomReset, toggleSidebar,
  // undo, redo, copyChangeList. A key the page handles itself (preventDefault) never reaches the menu.
}

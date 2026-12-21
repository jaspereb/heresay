// The one interface between the web UI and whatever hosts it: the Mac app (mac.ts), the browser demo (demo.ts) or, from
// 2.0, the browser app (host/browser/, protocol/PROTOCOL.md §13). Exactly as ARCHITECTURE §3 plus ARCH-2 §3; the
// bridge behind the Mac host is protocol/PROTOCOL.md §12.
// main.ts exports startApp(host: Host). entry-mac.ts, entry-demo.ts and entry-browser.ts are separate builds, so no
// bundle carries another host's code.
//
// Error codes: a host rejects with an Error whose message is "E_CODE: text" (PROTOCOL.md §12). The browser app adds
// E_UNSUPPORTED (this host doesn't do that, e.g. reveal) and E_NO_ACCESS (the browser took folder access away).

export type AppFile = 'notes' | 'text';

export interface Host {
  readonly kind: 'mac' | 'demo' | 'browser';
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

  // ---- Browser app only (ARCH-2 §3). The Mac and demo hosts leave these out. ----
  /** The PDF's bytes. When present the UI loads these (loadPdf({data})) and never calls pdfUrl, so no blob: URL is
   *  needed in connect-src. 'current': the round's copy in history/; 'incoming': the live PDF next to the folder. */
  pdfData?(which: 'current' | 'incoming'): Promise<Uint8Array>;
  /** A blob: URL to play a recording (audio/<id>.m4a, else .webm), or null when neither file exists. When present the
   *  UI uses it instead of audioUrl, and revokes the URL (URL.revokeObjectURL) once playback ends or is replaced. */
  audioSrc?(audioId: string): Promise<string | null>;
  /** The UI says whether it holds edits not saved yet, so closing the page can ask "Leave site?". null: none. */
  setDirty?(fn: (() => boolean) | null): void;
  /** What the browser app's start screen uses to open PDFs, allow folders and install (SPEC-2 §4, §5.1). */
  readonly browser?: BrowserFiles;
}

/** A PDF the browser app can open, or has opened before. key: the review record's random key (also ?r= in the page
 *  address), /^[0-9a-z]{12}$/, never derived from a name or path. where: the allowed folder's name, then the
 *  subfolders down to the PDF's folder (display only, e.g. ['my-project', 'grants']). */
export interface Opening { readonly key: string; readonly pdfName: string; readonly where: readonly string[] }
export interface RecentReview extends Opening {
  readonly lastOpened: number;                     // ms since 1970, for "2 days ago"
  readonly state: 'ready' | 'allow' | 'missing';   // allow: the browser needs the user's OK again; missing: PDF gone
}
/** What opening needs next. allow: a click on [Allow] (allow()). folder: the folder sheet (chooseFolder()). missing: the
 *  PDF or its folder has gone. busy: the review is open in another window (Web Lock held). */
export type OpenNeed = 'open' | 'allow' | 'folder' | 'missing' | 'busy';
/** How the folder picker ended. not-inside: the chosen folder doesn't hold the PDF. read-only: editing wasn't allowed.
 *  cancelled: the user closed the picker (Chrome shows its own message for a protected folder, so it may mean that). */
export type FolderChoice = 'open' | 'not-inside' | 'read-only' | 'cancelled';
export interface BrowserSupport {
  ok: boolean;          // false: the unsupported screen (SPEC-2 §5.2)
  missing: string[];    // which checks failed, e.g. ['showDirectoryPicker']; for the console, not shown
  framed: boolean;      // inside a frame: refuse to run (SPEC-2 §4.2)
  installed: boolean;   // running as the installed app (display-mode: standalone)
  tested: boolean;      // Chrome or Edge; false adds "Heresay is tested in Chrome and Edge."
  mac: boolean;         // on a Mac: the unsupported screen and the site offer the Mac app
}
export interface BrowserFiles {
  support(): BrowserSupport;
  /** The review named in the page address (?r=) that session() couldn't open, and what it needs. null: none. */
  current(): Promise<{ opening: Opening; need: OpenNeed } | null>;
  recent(): Promise<RecentReview[]>;                               // newest first, at most 10
  pickPdf(): Promise<Opening | null>;                              // inside a click or Ctrl+O; null: cancelled
  dropped(items: DataTransferItemList): Promise<Opening | null>;   // null: no PDF in the drop
  onLaunch(cb: (o: Opening) => void): () => void;                  // a PDF from File Explorer's Open with
  openRecent(key: string): Promise<Opening | null>;                // null: no such record
  forget(key: string): Promise<void>;                              // removes it from the list; nothing on disk
  needs(o: Opening): Promise<OpenNeed>;
  allow(o: Opening): Promise<'open' | 'denied'>;                   // only inside a click
  chooseFolder(o: Opening): Promise<FolderChoice>;                 // only inside a click
  sample(): Promise<Opening | null>;                               // only inside a click; null: cancelled
  open(o: Opening): void;                                          // records it and loads ./?r=<key>
  close(): void;                                                   // back to the start screen (./)
  newWindow(): void;                                               // ⋯ › Open another PDF…: the start screen, new window
  onInstallable(cb: (yes: boolean) => void): () => void;
  install(): Promise<'accepted' | 'dismissed' | 'unavailable'>;
  onUpdate(cb: () => void): () => void;                            // a new version is waiting
  applyUpdate(): void;                                             // activates it and reloads
  /** Downloads the on-device speech language pack (Speech.install()). Call only inside a click; the status then
   *  moves 'needs-download' → 'downloading' → 'ready' (or 'unavailable') through the 'speech' event. */
  installSpeech(): Promise<void>;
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
  speech: { status: SpeechStatus; progress?: number;
            reason?: 'no-words' };                            // browser: two takes with sound gave no words (SPEC-2 §4.10)
  agentChanged: {};  pdfChanged: { sha256: string };  folderRestored: {};
  menu: { command: string };                                  // e.g. 'send', 'makeVersion', 'zoomIn'
  // Mac menu commands: send, makeVersion, wholeDocumentNote, connect, zoomIn, zoomOut, zoomReset, toggleSidebar,
  // undo, redo, copyChangeList. A key the page handles itself (preventDefault) never reaches the menu.
}

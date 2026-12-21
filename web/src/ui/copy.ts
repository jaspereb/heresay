// Every user-facing string from SPEC §4–9, word for word, in one place. Functions build the ones with numbers.
import { ellipsize, plural, visible } from './dom.ts';

export const COPY = {
  // §4.1 toolbar
  connectAnAgent: 'Connect an agent',
  saved: 'Saved',
  saving: 'Saving…',
  notSaved: 'Not saved',

  // §4.2 placing notes and recording
  saveCancelHint: ['↩ Save', 'esc Cancel', 'or click the next spot'] as const,
  recording: 'Recording',
  waitingForMic: 'Waiting for the microphone…',
  notHearing: (device: string | null) => `Not hearing anything. Check the microphone${device ? ` (${device})` : ''}.`,
  didntHear: "Didn't hear anything.",
  recordAgain: 'Record again',
  typeInstead: 'Type instead',

  // §4.4 sidebar
  wholeDocNote: '+ Note on the whole document',
  wholeDocument: 'Whole document',
  acceptAll: 'Accept all',
  rejectAll: 'Reject all',
  reRecord: 'Re-record',
  delete: 'Delete',
  play: 'Play',
  copyChangeList: 'Copy change list',
  showNotesFolder: 'Show notes folder in Finder',
  replyPlaceholder: 'Reply…',
  replyByVoice: 'Reply by voice',
  notePlaceholder: 'Type what should change',
  transcribing: 'Transcribing…',
  you: 'You',

  // §4.5 status words
  status: {
    draft: 'Not sent',
    waiting: 'With your agent',
    'no-reply': 'No reply',
    question: 'Question for you',
    answered: 'Answered',
  },

  // §4.6 send
  sendSecondLine: 'Copies a message to paste into your agent',
  nothingToSend: 'Nothing new to send',
  addANoteFirst: 'Add a note first',
  noNotesYet: 'No notes yet',
  messageCopied: 'Message copied',
  copyAgain: 'Copy again',
  done: 'Done',
  dontShowAgain: "Don't show this again",
  noReplyYet: 'No reply yet. Did you paste the message?',
  review: 'Review',

  // §4.7 changes
  notFound: "Not found on the page, so it's shown only here.",
  foundTwice: 'This text appears more than once on the page. Shown at the first one.',
  rejectedKept: 'Rejected · original kept',
  accepted: 'Accepted',
  rejected: 'Rejected',
  accept: 'Accept',
  reject: 'Reject',

  // §4.9 make next version
  keepReviewing: 'Keep reviewing',

  // §4.10 round 2
  newVersionReady: 'A new version is ready.',
  notNow: 'Not now',
  checkPosition: 'Check position',
  addANote: 'Add a note',
  notFoundInVersion: (n: number) => `Not found in version ${n}`,
  /** A Check list item with no quote to look for. */
  checkByEye: 'No text to look for: check it by eye',

  // §5 first run
  hintMac: 'Click where something should change and say it. Drag to mark an area.',
  hintDemo: 'Click the page to add your own note. Here you type; in the app you speak.',
  primer: 'Heresay records your notes with the microphone. Speech becomes text on this Mac.',
  continue: 'Continue',
  speechOffline: 'Speech needs a one-time download from Apple. Type for now.',
  openPdf: 'Open a PDF…',
  openSample: 'Open the sample',
  dropHere: 'Or drop a PDF here',
  tagline: 'Point here. Say what to change.',
  moveToApps: 'Move Heresay to your Applications folder first, so your agent can find it.',
  moveToAppsButton: 'Move to Applications',

  // §6 connect
  connectTitle: 'Connect an agent',
  connectFooter: 'Heresay itself never uploads anything. Your agent sees what you send it.',

  // §7 errors and empty states
  noNotes: 'No notes yet.',
  noNotesSteps: ['Click a spot.', 'Say what to change.', 'Send to your agent.'] as const,
  noNotesStepsTyped: ['Click a spot.', 'Type what to change.', 'Send to your agent.'] as const,
  micBlocked: 'The microphone is off for Heresay. You can type your notes instead.',
  noMic: "Heresay can't find a microphone. You can type your notes instead.",
  openSystemSettings: 'Open System Settings',
  noSpeech: "Speech-to-text isn't available on this Mac. Your audio is saved; type what you said.",
  cantOpen: (name: string) => `Heresay can't open "${name}". It may be damaged or password-protected.`,
  chooseAnother: 'Choose another file',
  noText: 'This PDF has no text, so changes will show only in the sidebar.',
  large: 'This PDF is large and may be slow.',
  tooLarge: 'This PDF is too large for Heresay.',
  fallbackFolder: "Heresay can't save next to this PDF, so your notes are in your Library folder.",
  showInFinder: 'Show in Finder',
  saveFailed: (n: number | null) => n === null ? "Couldn't save your notes. They're kept in memory." : `Couldn't save note ${n}. It's kept in memory.`,
  tryAgain: 'Try again',
  folderRestored: "The notes folder was deleted, maybe by your agent's build. Heresay put it back from its backup.",
  agentBroken: (line: number | null) => `Your agent's reply file has a mistake${line ? ` (line ${line})` : ''}, so Heresay shows its last good version. Your notes are safe.`,
  copyFixRequest: 'Copy fix request',
  badItems: (n: number) => `${n === 1 ? '1 reply' : `${n} replies`} from your agent couldn't be shown.`,
  details: 'Details',
  stillTranscribing: (n: number) => `${n === 1 ? '1 note is' : `${n} notes are`} still being transcribed.`,
  noTextNotes: (n: number) => `${n === 1 ? '1 note has' : `${n} notes have`} no text.`,
  sendAnyway: 'Send anyway',
  typeThem: 'Type them',
  otherRound: 'Your agent\'s reply file is for another version, so Heresay ignored it.',

  // §8 key copy
  savedNextTo: 'Saved next to the PDF',
  syncsWith: (service: string) => `syncs with ${service}`,
  neverUploads: 'Heresay itself never uploads anything. Your agent sees what you send it.',
} as const;

// ---------------------------------------------------------------- built strings

export function sendLabel(notes: number, replies: number, demo: boolean): string {
  const target = demo ? 'demo agent' : 'agent';
  if (!notes && !replies) return `Send to ${target}`;
  if (notes && replies) return `Send ${plural(notes, 'note')} and ${plural(replies, 'reply', 'replies')} to ${target}`;
  if (replies) return `Send ${plural(replies, 'reply', 'replies')} to ${target}`;
  return `Send ${plural(notes, 'note')} to ${target}`;
}

export function pasteInstruction(agent: string | null): string {
  return `Paste it into ${agent ?? 'your agent'} (⌘V) and press Return. Replies will appear here.`;
}

export function waitingLine(sent: number): string {
  return `Sent ${plural(sent, 'note')} · waiting for your agent`;
}

export function repliedToast(agent: string, changes: number, questions: number, answers: number, declines: number): string {
  const parts: string[] = [];
  if (changes) parts.push(plural(changes, 'change'));
  if (questions) parts.push(plural(questions, 'question'));
  if (answers) parts.push(plural(answers, 'answer'));
  if (declines) parts.push(`${declines} declined`);
  return `${agent} replied: ${parts.length ? parts.join(', ') : 'no changes'}.`;
}

export function makeVersionLabel(nextVersion: number): string {
  return `Make version ${nextVersion}`;
}

export function makeVersionSecond(accepted: number, demo = false): string {
  // the demo copies nothing: its scripted agent just answers
  return demo ? plural(accepted, 'accepted change') : `${plural(accepted, 'accepted change')} · copies a message for your agent`;
}

export function undecidedWarning(undecided: number, nextVersion: number): string {
  if (undecided === 1) return `1 change is still undecided. It won't be in version ${nextVersion}. Its note moves to version ${nextVersion} as an unsent note.`;
  return `${undecided} changes are still undecided. They won't be in version ${nextVersion}. Their notes move to version ${nextVersion} as unsent notes.`;
}

export function waitingForVersion(n: number): string {
  return `Waiting for version ${n} from your agent`;
}

/** The banner's button: round N reviews version N, and the app calls it a version everywhere (lead decision D8). */
export function startRoundLabel(n: number): string {
  return `Review version ${n}`;
}

/** The disabled big button while the agent makes the next version. */
export function waitingForVersionButton(n: number): string {
  return `Waiting for version ${n}…`;
}

/** Why Review version N waits: a reply's words would be lost if the version changed under it. */
export function stillTranscribingBeforeVersion(notes: number, replies: number): string {
  const what = notes && replies ? `${plural(notes, 'note')} and ${plural(replies, 'reply', 'replies')} are`
    : replies ? (replies === 1 ? '1 reply is' : `${replies} replies are`)
    : notes === 1 ? '1 note is' : `${notes} notes are`;
  return `${what} still being transcribed. Try again when the words arrive.`;
}

/** The Check list's title. `byEye`: accepted changes with no quote to look for (a box note's, say). */
export function checkSummary(found: number, missing: number, byEye = 0): string {
  const parts = [...(found || missing || !byEye ? [`${found} found`] : []), ...(missing ? [`${missing} not found`] : []),
    ...(byEye ? [`${byEye} to check by eye`] : [])];
  return `Changes you accepted: ${parts.join(' · ')}`;
}

export function missingChangeNote(quote: string, replacement: string): string {
  return `This accepted change is missing: replace "${quote}" with "${replacement}".`;
}

export function noteRemoved(n: number): string { return `Note ${n} removed`; }
export function noteDeleted(n: number): string { return `Note ${n} deleted`; }
export function noteSaved(n: number): string { return `Note ${n} saved`; }

export function reviewCounts(toReview: number, done: number): string {
  return `${toReview} to review · ${done} done`;
}

export function pageHeader(page: number, count: number): string {
  return `Page ${page} · ${plural(count, 'note')}`;
}

export function toReviewWord(n: number): string {
  return `${plural(n, 'change')} to review`;
}

export function decidedWord(accepted: number, rejected: number): string {
  if (accepted && rejected) return `${accepted} accepted, ${rejected} rejected`;
  return accepted ? COPY.accepted : COPY.rejected;
}

export function subtitle(round: number, notes: number, save: string): string {
  if (notes === 0) return `Version ${round} · ${COPY.noNotesYet}${save === COPY.notSaved ? ` · ${save}` : ''}`;
  return `Version ${round} · ${plural(notes, 'note')} · ${save}`;
}

/** The toolbar's second line while waiting or after a reply: "Version 2 · Claude Code replied 2 min ago". */
export function versionLine(round: number, rest: string): string {
  return `Version ${round} · ${rest}`;
}

/** A name an agent gave itself (agent.json), or one the UI chose: invisible characters shown, at most 40 characters. */
export function agentDisplayName(name: string): string {
  return ellipsize(visible(name.replace(/\s+/g, ' ').trim()), 40);
}

// ---------------------------------------------------------------- the browser app (SPEC-2 §4, §5), word for word

export const BROWSER = {
  // §5.1 start screen
  tagline: 'Click a spot on a PDF and say what to change. Your AI agent does the edits.',
  dropHere: 'Or drop a PDF here.',
  otherBrowser: 'Heresay is tested in Chrome and Edge. Other browsers may work.',
  recent: 'Recent',
  removeFromList: 'Remove from this list',
  remove: 'Remove',
  install: 'Install Heresay',
  installLine: 'Opens PDFs from File Explorer and runs in its own window.',
  installed: 'Heresay is installed. You can close this tab.',
  footer: 'Heresay is a web page that runs on this computer. It never uploads anything. Your agent sees what you send it.',
  licences: 'Licences',
  privacy: 'Privacy',
  missing: (pdf: string) => `Can't find ${pdf}. It may have moved.`,

  // §5.2 unsupported browser, §4.2 inside a frame
  unsupportedTitle: 'Heresay needs Chrome or Edge on a computer.',
  unsupportedBody: "This browser can't let Heresay save notes next to your PDF.",
  tryDemo: 'Try the demo',
  /** Below the buttons: the address to open in Edge or Chrome, with [Copy link]. */
  openThisIn: 'To use Heresay, open this address in Edge or Chrome on a computer:',
  copyLink: 'Copy link',
  linkCopied: 'Link copied',
  downloadMac: 'Download for Mac',
  howToInstall: 'How to install',
  framed: 'Open Heresay in its own tab.',
  openHeresay: 'Open Heresay',

  // §5.3 folder sheet, §4.7
  folderTitle: "Let Heresay use this PDF's folder",
  folderBody: (pdf: string) => `Heresay keeps your notes in a folder next to ${pdf}, so your agent can read them. Choose the folder it's in, or your project folder. Your browser will ask if Heresay may edit files there.`,
  chooseFolder: 'Choose folder…',
  cancel: 'Cancel',
  folderSmall: "Heresay can only use folders you choose. You can remove access in your browser's site settings.",
  notInside: (pdf: string) => `That folder doesn't hold ${pdf}. Choose the folder it's in (the picker opens there).`,
  readOnly: 'Heresay needs to save notes next to the PDF. Choose the folder again and allow editing.',
  folderAllowed: 'Folder allowed.',

  // §5.4 blocked folder
  blockedTitle: "Did your browser say it can't use this folder?",
  blockedBody: (pdf: string) => `Chrome and Edge don't let websites use some folders, such as the top of Documents, Desktop and Downloads. Move ${pdf} into a folder of its own, for example Documents\\Reviews, and open it again.`,

  // §5.5 allow card, §4.8
  allowCard: (folder: string) => `Heresay needs your OK again to use the folder "${folder}".`,
  allow: 'Allow',
  allowHint: 'Choose "Allow on every visit", or install Heresay, so it doesn\'t ask again.',

  // §4.19 the sample
  sampleTitle: 'Open the sample',
  sampleBody: 'The sample is a 2-page grant application with three mistakes to find. Heresay saves it in a folder you choose, so your agent can practise on it.',

  // §5.6 the ⋯ menu. "Connect your agent" is the one name for Connect in the browser app: menu, toolbar and sheet.
  more: 'More',
  connect: 'Connect your agent',
  menuWhole: 'Note on the whole document',
  menuConnect: 'Connect your agent…',
  menuWhere: 'Where are my notes?',
  menuOpenAnother: 'Open another PDF…',
  menuClose: 'Close review',
  menuKeys: 'Keyboard shortcuts',
  menuAbout: 'About Heresay',
  whereNotes: (parts: readonly string[]) => `Your notes are in ${parts.join(' › ')}, next to the PDF.`,
  copyPath: 'Copy path',
  pathCopied: 'Path copied',

  // §5.8 primer, §5.9 speech, §5.10 microphone
  primer: 'Heresay records your notes with the microphone. Speech becomes text on this computer.',
  speechDownload: 'Speech needs a one-time download from your browser. Type for now, or download it.',
  download: 'Download',
  speechDownloading: 'Downloading speech… You can keep typing.',
  speechReady: 'Speech is ready.',
  speechUnavailable: "Speech-to-text isn't available in this browser. Your audio is saved; type what you said.",
  speechFailedNote: "Couldn't turn this recording into text. Type what you said.",
  type: 'Type',
  speechNoWords: "Speech isn't working in this browser right now. Your audio is saved; type what you said.",
  micBlocked: 'The microphone is off for Heresay. You can type your notes instead. To turn it on, click the icon at the left of the address bar (or ⋯ › Site settings in the Heresay window) and allow the microphone.',
  micBlockedSaid: 'Microphone blocked.',
  notHearing: (device: string | null) => {
    // Windows names the default device "Default - Microphone (Realtek(R) Audio)": keep the device's own name, quoted.
    const name = device?.replace(/^(Default|Communications)\s+-\s+/i, '').trim();
    return name ? `Not hearing anything. Check the microphone "${name}".` : 'Not hearing anything. Check your microphone.';
  },
  /** A take recorded before the speech download, until the user starts it (§4.10.4 has no words for this). */
  wordsAfterDownload: 'Words appear after the speech download. Or type what you said.',
  replyAfterDownload: 'Words appear after the speech download.',
  /** The recording pill's hint, with this computer's key names. */
  saveCancel: (mac: boolean) => [mac ? '↩ Save' : 'Enter Save', mac ? 'esc Cancel' : 'Esc Cancel', 'or click the next spot'] as const,

  // §5.11 Connect sheet (browser)
  codeSteps: ['Open a terminal in your project folder, the one that holds the PDF or a folder above it, and run ', 'claude', '.'] as const,
  codexSteps: ['Open a terminal in your project folder and run ', 'codex', '.'] as const,
  /** Under step 1 on Windows: how to open a terminal in a folder. */
  terminalHere: 'To open one, right-click the folder in File Explorer and choose Open in Terminal. On Windows 10, hold Shift as you right-click and choose Open PowerShell window here.',
  pasteStep: ['Press ', 'Send to agent', ' and paste the message.'] as const,
  codeWindows: ['On Windows, Claude Code works in PowerShell, Git Bash or WSL. In WSL, keep the project on the Windows drive (', '/mnt/c/…', '), so Heresay and Claude see the same files.'] as const,
  filesNoSetup: 'No setup. Start your agent in the folder that holds the PDF, or a folder above it. Send copies a message that points it at the instructions in the notes folder.',
  notYetTested: 'not yet tested',

  // §5.12 Message copied (browser)
  pasteIt: (paste: string, enter: string) => `Paste it into your agent (${paste}) and press ${enter}. Replies will appear here.`,
  /** After Make version N: what comes back is the new PDF, not replies. */
  pasteItVersion: (paste: string, enter: string, version: number) => `Paste it into your agent (${paste}) and press ${enter}. Version ${version} will appear here.`,
  whereTip: 'If your agent asks where the PDF is: in File Explorer, select it and press Ctrl+Shift+C to copy its full path (on Windows 10, Shift + right-click › Copy as path).',
  whereTipMac: 'If your agent asks where the PDF is: in Finder, select it and press ⌥⌘C to copy its full path.',
  dontShowAgain: "Don't show again",
  ok: 'OK',
  copyYourself: 'Copy the message',
  copyYourselfText: (copyKey: string) => `Heresay couldn't copy it for you. Press ${copyKey} to copy it, then paste it into your agent.`,

  // §5.13 other messages
  busy: 'This review is already open in another Heresay window.',
  closeWindow: 'Close this window',
  lostAccess: (folder: string) => `Heresay lost access to the folder "${folder}". Your notes are safe while this window stays open.`,
  recovered: (note: number | null) => note === null ? 'Recovered a recording from last time.' : `Recovered a recording from last time, in note ${note}.`,
  /** The agent's PDF: §4.15, distinct from the app's own update below. */
  versionReady: (n: number) => `Version ${n} is ready.`,
  /** A broken agent.json: the line number is in the fix request the agent gets, not in the user's words. */
  agentBroken: "Your agent's reply file has a mistake, so Heresay shows its last good version. Your notes are safe.",
  update: 'A new version of Heresay is ready.',
  reload: 'Reload',
} as const;

/** "just now", "5 min ago", "3 hours ago", "yesterday", "4 days ago", then the date: when a recent review was opened. */
export function openedAgo(fromMs: number, nowMs: number): string {
  const s = Math.max(0, Math.round((nowMs - fromMs) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const hr = Math.round(m / 60);
  if (hr < 24) return hr === 1 ? '1 hour ago' : `${hr} hours ago`;
  const d = Math.round(hr / 24);
  if (d === 1) return 'yesterday';
  if (d < 14) return `${d} days ago`;
  return new Date(fromMs).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

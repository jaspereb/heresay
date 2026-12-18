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

  // §5 first run
  hintMac: 'Click where something should change and say it. Drag to mark an area.',
  hintDemo: 'Click the page to add your own note. Here you type; in the Mac app you speak.',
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

export function checkSummary(found: number, missing: number): string {
  return `Changes you accepted: ${found} found${missing ? ` · ${missing} not found` : ''}`;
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

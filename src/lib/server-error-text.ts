import { t, type MessageKey } from "./i18n";

// The service's own error words, exactly as server/ writes them.
const EXACT = new Map<string, MessageKey>([
  ["That routine does not exist", "serverErrors.routineGone"],
  ["forbidden: loopback host required", "serverErrors.pcOnly"],
  ["forbidden: cross-origin request", "serverErrors.pcOnly"],
  ["unauthorized", "serverErrors.reconnect"],
  ["forbidden", "serverErrors.pcOnly"],
  ["Wink couldn't reach your PC. Check your connection.", "chat.localPage.unreached"],
  ["terminal bridge URL is invalid", "serverErrors.terminalAway"],
  ["credential-rejected", "serverErrors.keyRejected"],
  ["no such bot", "serverErrors.botGone"],
  ["question already settled", "serverErrors.questionSettled"],
  ["A question opened in the terminal first", "serverErrors.questionOpened"],
  ["the bot switched tasks before it could receive the message", "serverErrors.botSwitched"],
  ["the bot is working - stop it before editing", "serverErrors.busyEdit"],
  ["this bot is running a routine in another conversation", "serverErrors.busyRoutine"],
  ["this bot is working - let it finish before starting a task", "serverErrors.busyStart"],
  ["this bot is working - stop it before switching tasks", "serverErrors.busySwitch"],
  ["conflict", "serverErrors.changedElsewhere"],
  ["no such room", "serverErrors.groupGone"],
  ["not found", "serverErrors.pageGone"],
  ["terminal bridge must be a loopback HTTP endpoint", "serverErrors.terminalAway"],
  ["no such routine", "serverErrors.routineGone"],
  ["this task is running — stop it first", "serverErrors.taskRunning"],
  ["a bot keeps at least one task", "serverErrors.lastTask"],
  ["no Google photo to use", "serverErrors.noGooglePhoto"],
  ["provider settings are already being updated", "serverErrors.settingsSaving"],
  ["stop Local VM turns and setup actions before changing the Local VM isolation mode", "serverErrors.localVmBusy"],
  ["voice utterances are limited to 500 characters", "serverErrors.voiceTooLong"],
  ["Google returned no call token", "serverErrors.callNotStarted"],
  ["Could not read git", "serverErrors.historyUnread"],
  ["Could not read the diff", "serverErrors.diffUnread"],
  ["translation unavailable", "serverErrors.translationOff"],
  ["terminal bridge unreachable", "serverErrors.terminalAway"],
  ["terminal bridge unavailable", "serverErrors.terminalAway"],
  ["The wake chat is no longer available", "serverErrors.wakeChatGone"],
  ["Choose a Google Drive folder first", "serverErrors.driveFolderFirst"],
  ["Manage devices on this PC", "serverErrors.devicesOnPc"],
  ["PC is no longer listed", "serverErrors.pcGone"],
  ["Only an offline PC can be removed", "serverErrors.pcOnline"],
  ["This PC cannot hold a removal yet", "serverErrors.pcTooOld"],
  ["Update engines on this PC", "serverErrors.enginesOnPc"],
  ["Add a Gemini key to call.", "serverErrors.geminiKeyNeeded"],
  ["Could not list the files", "serverErrors.filesUnlisted"],
  ["File is outside the working folder", "serverErrors.outsideFolder"],
]);

const BUILT: [RegExp, MessageKey][] = [
  [/^this workspace is limited to \d+ bots$/, "serverErrors.workspaceFull"],
  [/^Could not reach Google: /, "serverErrors.googleUnreachable"],
  // Google says INVALID_ARGUMENT for a wrong key too.
  [/^Google refused the call token\b.*\bAPI key\b/is, "errors.geminiKeyRejected"],
  [/^Google refused the call token\b.*\bhas not been used in project\b/s, "chatNotice.serviceOff"],
  [/^Google refused the call token \(\d+ INVALID_ARGUMENT\)/, "serverErrors.callSettings"],
  [/^Google refused the call token\b/, "serverErrors.callNotStarted"],
  [/^listing voices failed \(402\)/, "serverErrors.voiceNoCredit"],
  [/^listing voices failed \(429\)/, "serverErrors.voicesBusy"],
  [/^ElevenLabs rejected that key\./, "serverErrors.voiceKeyRejected"],
];

/** The calm line's key, when what the service said is listed. */
export function serverErrorKey(raw: string): MessageKey | undefined {
  return EXACT.get(raw) ?? BUILT.find(([words]) => words.test(raw))?.[1];
}

/** The calm line for what the service said; anything not listed is the shared line. */
export function serverErrorText(raw: string, shared: MessageKey = "errors.request"): string {
  return t(serverErrorKey(raw) ?? shared);
}

/** An error answer from the service: the message is the calm line, raw keeps the service's own words. */
export class ServerError extends Error {
  readonly raw: string;
  code?: string;
  bot?: string;
  file?: string;
  status?: number;
  conflict?: unknown;
  constructor(raw: string) {
    super(serverErrorText(raw));
    this.raw = raw;
  }
}

/** The service's own words behind an error, for code that decides from them; other errors give their message. */
export function serverWords(cause: unknown): string {
  return cause instanceof ServerError ? cause.raw : cause instanceof Error ? cause.message : String(cause);
}

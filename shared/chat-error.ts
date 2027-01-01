import { readTooLongLine, saysTooLong } from "./too-long.ts";

export type SafetyEngine = "ChatGPT" | "Claude" | "Gemini" | "Grok" | "Muse";

export const SAFETY_LINE = "{engine}'s safety check stopped only this reply.";
export const SAFETY_LINE_KO = "{engine} 안전 검사가 이번 답변만 멈췄어요.";
export const EXPIRED_TRIAL = "Your Pro trial has expired.";
export const KEEP_GOING_OFF_LINE = "The bot turned off Agentic Mode.";
export const SIGNED_OUT = "This account is signed out. Sign in again, then send your message.";
export const SIGN_IN_UNCONFIRMED = "This account's sign-in isn't confirmed yet.";
export const CLI_FAILURE = {
  policy: "Blocked by execution policy",
  timeout: "Check timed out",
  denied: "Access denied",
  silent: "Did not answer",
  wsl: "WSL isn't running",
} as const;

export const safetyEngines: Readonly<Record<string, SafetyEngine | undefined>> = {
  codex: "ChatGPT", claudeAgent: "Claude", antigravityAgent: "Gemini", geminiAgent: "Gemini", grokAgent: "Grok", museAgent: "Muse",
};

export type RefusedReply = { threadId: string; messageId: string };

const mentionReasons = {
  "the group was stopped": "errors.mentionStopped",
  "the sender's turn ended": "errors.mentionEnded",
  "the turn was read-only": "errors.mentionReadOnly",
  "the bot is unavailable in this group": "errors.mentionUnavailable",
  "not in this group": "errors.mentionOutside",
  "archived": "errors.mentionArchived",
  "archived or not in this group": "errors.mentionMissing",
  "that handoff was already requested": "errors.mentionRepeated",
  "the bot chain reached its limit": "errors.mentionLimit",
  "the room is no longer available": "errors.mentionRoomGone",
  "the bot already answered this group turn": "errors.mentionAnswered",
  "the group couldn't save that request. Try again": "errors.mentionSave",
  "the bot's model is unavailable": "errors.mentionModel",
  "connected apps are unavailable": "errors.mentionApps",
  "the group couldn't start that request. Try again": "errors.mentionStart",
} as const;
type MentionKey = (typeof mentionReasons)[keyof typeof mentionReasons];

export type ChatError =
  | { kind: "quiet"; site: "chatRace" | "chatQueue" }
  | { kind: "keep"; raw: string }
  | { kind: "known"; key: MentionKey | "errors.stopped" | "errors.model" | "errors.apps" | "errors.engine" | "errors.sendTaskChanged" | "errors.stopTaskChanged" | "chat.busyGaveUp" | "errors.signedOut" | "errors.cliMissing" | "errors.signInUnconfirmed" | "errors.engineStopped" | "errors.signInChanged" | "errors.hookDenied" | "errors.codexPromo" | "errors.groupBusy" | "errors.groupWorking" | "errors.groupNoBots" | "errors.geminiKeyRejected" | "chat.keepGoingPaused" | "chat.keepGoingOff" | "chat.keepGoingWaiting" | ChatNoticeKey; vars?: Record<string, string | number>; raw?: string; card?: ChatCard; driverKind?: string; link?: string; linkKey?: "engines.openLink" | "usage.desk.verify" }
  | { kind: "unknown"; raw: string };

type ChatNoticeKey = "chatNotice.planBilling" | "chatNotice.claudeBusy" | "chatNotice.historyGap" | "chatNotice.geminiUnreadable" | "chatNotice.cutOff"
  | "chatNotice.closedBeforeMessage" | "chatNotice.signedOut" | "chatNotice.commandTooLong" | "chatNotice.overloaded" | "chatNotice.connectionDropped" | "chatNotice.signedOutSettings"
  | "chatNotice.wsl" | "chatNotice.accountSignIn" | "chatNotice.geminiTooLarge" | "chatNotice.tooLarge" | "chatNotice.chatTooLong" | "chatNotice.closedEarly" | "chatNotice.codexPlus"
  | "chatNotice.trialEnded" | "chatNotice.orgRefused" | "chatNotice.accountRefused" | "chatNotice.accountRefusedLink" | "chatNotice.serviceOff" | "chatNotice.timedOut" | "chatNotice.refused" | "chatNotice.safety";

/** How the chat draws a known row: notice (info mark, no Retry), line (plain activity line), final (no Retry), setup (also the words on the setup card), engine (the AI app's guide card). Unset: the error card with Retry. */
type ChatCard = "notice" | "line" | "final" | "setup" | "engine";

const firstLink = (reason: string) => /https:\/\/[^\s)]+?(?=[.,;]?(?:\s|\)|$))/.exec(reason)?.[0];

export function paymentLink(reason: string) {
  const link = firstLink(reason);
  return link === "https://claude.ai/settings/billing" || link === "https://claude.ai/admin-settings/billing" || link === "https://chatgpt.com/explore/plus" ? link : undefined;
}

function chatNotice(reason: string): ChatError | null {
  if (reason === KEEP_GOING_OFF_LINE) return { kind: "known", key: "chat.keepGoingOff", card: "line" };
  if (reason.startsWith("Canonical event history is incomplete:")) return { kind: "known", key: "chatNotice.historyGap", raw: reason, card: "notice" };
  if (/^(?:Agentic Mode paused: two tries made no progress|Keep going paused: two tries in a row made no progress on the approved steps)$/.test(reason)) return { kind: "known", key: "chat.keepGoingPaused", card: "line" };
  const need = /^Agentic Mode needs your help before it can keep going: ([\s\S]+)$/.exec(reason)?.[1];
  if (need) return { kind: "known", key: "chat.keepGoingWaiting", vars: { need }, card: "line" };
  if (reason === EXPIRED_TRIAL || reason.startsWith("Claude Code can't use your Claude subscription")) {
    const trial = reason === EXPIRED_TRIAL;
    return { kind: "known", key: trial ? "chatNotice.trialEnded" : "chatNotice.planBilling", raw: reason, card: "final", link: trial ? "https://claude.ai/settings/billing" : paymentLink(reason) };
  }
  if (reason === "Your organization does not allow Claude Code for this account.") return { kind: "known", key: "chatNotice.orgRefused", raw: reason, card: "final" };
  if (reason.startsWith("To use Codex with your ChatGPT plan, upgrade to Plus")) return { kind: "known", key: "chatNotice.codexPlus", card: "engine", driverKind: "codex", link: paymentLink(reason) };
  const signedOut = /^(Claude|Codex|Gemini|Grok|Muse) is not signed in\.?$/.exec(reason)?.[1] ?? (/^Not logged in\b.*\/login\b/.test(reason) ? "Claude" : undefined);
  if (signedOut) return { kind: "known", key: "chatNotice.signedOut", vars: { engine: signedOut }, card: "setup" };
  const cliSignedOut = /^(Grok|Muse) CLI is not signed in\b/.exec(reason)?.[1];
  if (cliSignedOut) return { kind: "known", key: "chatNotice.signedOutSettings", vars: { engine: cliSignedOut }, card: "setup" };
  if (reason.startsWith("Grok runs in WSL.")) return { kind: "known", key: "chatNotice.wsl", card: "setup" };
  if (/^Sign in to this Claude account before (?:starting a turn|using helpers)$/.test(reason)) return { kind: "known", key: "chatNotice.accountSignIn", card: "setup" };
  if (reason === "This Gemini prompt is too large for a read-only turn that cannot read files.") return { kind: "known", key: "chatNotice.geminiTooLarge", card: "final" };
  const tooMuch = readTooLongLine(reason);
  if (tooMuch?.what === "message") return { kind: "known", key: "chatNotice.tooLarge", vars: { model: tooMuch.model }, card: "final" };
  if (tooMuch?.what === "chat") return { kind: "known", key: "chatNotice.chatTooLong", vars: { model: tooMuch.model } };
  if (tooMuch) return { kind: "known", key: "errors.engine" };
  // an engine's own words about size, in rows from before Wink cut its text down by itself
  if (saysTooLong(reason)) return { kind: "known", key: "errors.engine" };
  if (/^spawn failed: command line too long for Windows\b/.test(reason)) return { kind: "known", key: "chatNotice.commandTooLong", raw: reason, card: "final" };
  if (/^failed to write Antigravity prompt to stdin\b/.test(reason)) return { kind: "known", key: "chatNotice.closedBeforeMessage", raw: reason };
  if (/^claude exited (?:-?\d+|null) before result\b/.test(reason)) return { kind: "known", key: "chatNotice.closedEarly", raw: reason };
  if (/\bClaude API rate limit reached\b/.test(reason)) return { kind: "known", key: "chatNotice.claudeBusy", raw: reason };
  if (/\bCorrupted thought signature\b/.test(reason)) return { kind: "known", key: "chatNotice.geminiUnreadable", raw: reason };
  if (reason.startsWith("[ede_diagnostic]")) return { kind: "known", key: "chatNotice.cutOff", raw: reason };
  return null;
}

/** Google turned down the account a reply ran on. Its line names a project and an address, so only Details and the button carry them. */
function accountNotice(reason: string): ChatError {
  const off = /\bhas not been used in project\b|\bAPI\b.*\bdisabled\b/i.test(reason);
  const link = firstLink(reason);
  const key = off ? "chatNotice.serviceOff" : link ? "chatNotice.accountRefusedLink" : "chatNotice.accountRefused";
  return { kind: "known", key, raw: reason, link, linkKey: /\bverif/i.test(reason) ? "usage.desk.verify" : "engines.openLink" };
}

/** Busy or dropped after the drivers' own retries; checked last so a known line keeps its own words. */
function lateNotice(reason: string): ChatError | null {
  if (/\boverloaded(?:_error)?\b/i.test(reason)) {
    return { kind: "known", key: "chatNotice.overloaded", vars: /overloaded_error|Repeated 529/i.test(reason) ? { engine: "Claude" } : undefined, raw: reason };
  }
  if (/\b(?:ECONNRESET|socket hang up|fetch failed)\b/i.test(reason)) return { kind: "known", key: "chatNotice.connectionDropped", raw: reason };
  return null;
}

/** What a connection code in Details means, when the card above it says only that the reply didn't finish. */
export function connectionNotice(raw: string): ChatNoticeKey | null {
  if (/\b(?:ETIMEDOUT|request timed out)\b/i.test(raw)) return "chatNotice.timedOut";
  if (/\b(?:ECONNREFUSED|connection refused)\b/i.test(raw)) return "chatNotice.refused";
  return null;
}

export function classifyChatError(line: string, accountRefused = false, safetyRefusal?: SafetyEngine): ChatError {
  const raw = line.replace(/^error:\s*/, "");
  if (safetyRefusal) return { kind: "known", key: "chatNotice.safety", vars: { engine: safetyRefusal }, raw, card: "final" };
  const reason = raw.replace(/^queued (?:message|room turn) could not start\s*[-\u2014]\s*/, "");
  if (accountRefused) return accountNotice(reason);
  const error = classifyErrorReason(reason, raw);
  const mention = /^(.+?) wasn't asked: ([\s\S]+?)\.?$/.exec(reason);
  if (!mention) return error;
  // A hook can quote a group notice in its own details.
  if (error.kind === "known" && error.key === "errors.hookDenied" && (error.raw?.length ?? 0) > mention[2]!.length) return error;
  return { kind: "known", key: mentionReason(mention[2]!), vars: { name: mention[1]! } };
}

function mentionReason(reason: string): MentionKey {
  if (Object.hasOwn(mentionReasons, reason)) return mentionReasons[reason as keyof typeof mentionReasons];
  if (reason.includes("the durable room task record could not be flushed") || reason.startsWith("The room context summary could not be saved")) return "errors.mentionSave";
  const error = classifyErrorReason(reason);
  if (error.kind === "known" && error.key === "errors.model") return "errors.mentionModel";
  if (error.kind === "known" && error.key === "errors.apps") return "errors.mentionApps";
  return "errors.mentionStart";
}

function classifyErrorReason(reason: string, raw = reason): ChatError {
  const queued = reason !== raw;
  if (reason.includes("codex_byok_restricted_by_api_credit_promo") || reason === "This OpenAI key's org is on API credit, which Codex can't use. Pick another Codex account.") return { kind: "known", key: "errors.codexPromo" };
  if (/^the (?:bot|channel) switched tasks before it could receive the message$/i.test(reason)) return { kind: "known", key: "errors.sendTaskChanged" };
  if (/^the (?:bot|channel) switched tasks before it could be interrupted$/i.test(reason)) return { kind: "known", key: "errors.stopTaskChanged" };
  if (reason === "this group is working or waiting on you - finish that turn first") return { kind: "known", key: "errors.groupBusy" };
  if (/^No active room members can respond/.test(reason)) return { kind: "known", key: "errors.groupNoBots" };
  const archived = /^(.+?) is archived and can't respond\b/.exec(reason);
  if (archived) return { kind: "known", key: "errors.mentionArchived", vars: { name: archived[1]! } };
  if (reason === "this group is working - stop that turn first") return { kind: "known", key: "errors.groupWorking" };
  const notice = chatNotice(reason);
  if (notice) return notice;
  if (/^(?:`[^`]+` isn't installed|Project folder not found:)/.test(reason)) return { kind: "keep", raw };
  if (/^(?:a turn is already running on this thread|turn cancel(?:led|ed) before dispatch|the bot is (?:already working|still stopping its last turn)|sendId already belongs to another message)/i.test(reason)
    || (queued && reason === "no such task")) {
    return { kind: "quiet", site: queued ? "chatQueue" : "chatRace" };
  }
  const stopped = /^no activity for (\d+) minutes\s*[-\u2014]\s*the turn was stopped$/.exec(reason);
  if (stopped) return { kind: "known", key: "errors.stopped", vars: { minutes: stopped[1] } };
  if (/^(?:provider|model) instance .*unavailable|model is unavailable|no working engine supports/.test(reason)) return { kind: "known", key: "errors.model" };
  if (reason === "Jennova is not running on this PC") return { kind: "known", key: "errors.model", raw: reason };
  if (/^connected apps are unavailable/.test(reason)) return { kind: "known", key: "errors.apps" };
  if (reason === SIGNED_OUT) return { kind: "known", key: "errors.signedOut" };
  if (reason === "Google did not accept the saved Gemini API key.") return { kind: "known", key: "errors.geminiKeyRejected" };
  if (reason === SIGN_IN_UNCONFIRMED) return { kind: "known", key: "errors.signInUnconfirmed" };
  const missing = /^(.+?) isn't installed or isn't answering on this PC\.$/.exec(reason);
  if (missing) return { kind: "known", key: "errors.cliMissing", vars: { engine: missing[1] } };
  if (reason === "Gemini is still busy after 3 tries. Try another model.") return { kind: "known", key: "chat.busyGaveUp" };
  const selfStopped = /^(.+?) stopped this reply on its own(?: \((.+)\))?$/.exec(reason);
  if (selfStopped) return { kind: "known", key: "errors.engineStopped", vars: { engine: selfStopped[1] }, raw: selfStopped[2] ? reason : undefined };
  const hook = /^(.+?) hook failed \(([^()]+)\)(?:: (.+))?$/.exec(reason);
  if (hook) return { kind: "known", key: "errors.hookDenied", vars: { engine: hook[1], hook: hook[2] }, raw: hook[3] ? `${hook[2]}: ${hook[3]}` : hook[2] };
  if (reason === "the sign-in changed while the reply was starting") return { kind: "known", key: "errors.signInChanged" };
  if (
    /^failed to write (?:.+ )?prompt to stdin\b/i.test(reason) ||
    /^(?:[\w-]+ ){0,2}stdin(?: is not writable| write failed| failed:|_write_failed)/i.test(reason) ||
    /^(?:(?:error|stdin): |MSP )?(?:write )?(?:EPIPE|EOF|broken pipe|ERR_STREAM_(?:DESTROYED|WRITE_AFTER_END))\b/i.test(reason) ||
    /^(?:write (?:after end|ECONNRESET|EIO|UNKNOWN)\b|Cannot call write after a stream was destroyed)/i.test(reason) ||
    /^[\w-]+ exited(?: (?:-?\d+|null))? before (?:result|the prompt result|turn\/completed|the turn completed)\b/i.test(reason) ||
    /^(?:serve exited (?:before |unknown|-?\d+)|process closed$|stream disconnected before completion|spawn failed:|Internal error$|Resource exhausted\.)/i.test(reason)
  ) return { kind: "known", key: "errors.engine" };
  return lateNotice(reason) ?? { kind: "unknown", raw };
}

export function quietUsageError(line: string): boolean {
  return /^(?:Usage refresh is not supported|Claude refresh skipped to avoid Keychain prompts on macOS)$/.test(line);
}

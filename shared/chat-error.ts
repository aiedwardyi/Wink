const branchErrors = {
  "This conversation has changed.": "errors.branchChanged",
  "Wait for the conversation to connect.": "errors.branchConnecting",
  "Wait for this conversation to finish.": "errors.branchBusy",
  "Conversation not found.": "errors.branchMissing",
  "Invalid branch action.": "errors.branchAction",
  "Choose a completed reply in this conversation.": "errors.branchReply",
  "The source conversation is unavailable.": "errors.branchOriginal",
  "Could not merge back. Check the source conversation for pending work.": "errors.branchMerge",
  "Could not fork this reply. Choose a completed turn in the new chat.": "errors.branchFork",
} as const;
type BranchErrorKey = (typeof branchErrors)[keyof typeof branchErrors];

const mentionReasons = {
  "the group was stopped": "errors.mentionStopped",
  "the sender's turn ended": "errors.mentionEnded",
  "the turn was read-only": "errors.mentionReadOnly",
  "the bot is unavailable in this group": "errors.mentionUnavailable",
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
  | { kind: "known"; key: BranchErrorKey | MentionKey | "errors.stopped" | "errors.model" | "errors.apps" | "errors.engine" | "errors.sendTaskChanged" | "errors.stopTaskChanged" | "chat.busyGaveUp" | "chat.keepGoingPaused" | "chat.keepGoingWaiting" | "errors.signedOut" | "errors.cliMissing" | "errors.signInUnconfirmed" | "errors.engineStopped" | "errors.signInChanged" | "errors.hookDenied" | "errors.codexPromo" | "errors.groupBusy" | "errors.groupWorking" | "errors.groupNoBots" | "errors.geminiKeyRejected"; vars?: Record<string, string | number>; raw?: string }
  | { kind: "unknown"; raw: string };

export function classifyChatError(line: string): ChatError {
  const error = classifyErrorReason(line);
  const mention = /^(?:error:\s*)?(.+?) wasn't asked: ([\s\S]+)$/.exec(line);
  if (!mention) return error;
  // The hook is the outer error when its detail starts before the notice's reason.
  if (error.kind === "known" && error.key === "errors.hookDenied" && (error.raw?.length ?? 0) > mention[2]!.length) return error;
  return { kind: "known", key: mentionReasons[mentionReason(mention[2]!)], vars: { name: mention[1]! } };
}

// Keep the stored English activity line readable by older versions.
export function groupMentionNoticeText(name: string, reason: string): string {
  return `${name} wasn't asked: ${mentionReason(reason)}.`;
}

function mentionReason(reason: string): keyof typeof mentionReasons {
  const plain = reason.replace(/\.$/, "");
  if (Object.hasOwn(mentionReasons, plain)) return plain as keyof typeof mentionReasons;
  if (plain.includes("the durable room task record could not be flushed") || plain.startsWith("The room context summary could not be saved")) {
    return "the group couldn't save that request. Try again";
  }
  const error = classifyErrorReason(plain);
  if (error.kind === "known" && error.key === "errors.model") return "the bot's model is unavailable";
  if (error.kind === "known" && error.key === "errors.apps") return "connected apps are unavailable";
  return "the group couldn't start that request. Try again";
}

function classifyErrorReason(line: string): ChatError {
  const raw = line.replace(/^error:\s*/, "");
  if (Object.hasOwn(branchErrors, raw)) return { kind: "known", key: branchErrors[raw as keyof typeof branchErrors] };
  const queued = /^queued (?:message|room turn) could not start\s*[-\u2014]\s*/.test(raw);
  const reason = raw.replace(/^queued (?:message|room turn) could not start\s*[-\u2014]\s*/, "");
  if (reason.includes("codex_byok_restricted_by_api_credit_promo") || reason === "This OpenAI key's org is on API credit, which Codex can't use. Pick another Codex account.") return { kind: "known", key: "errors.codexPromo" };
  if (/^the (?:bot|channel) switched tasks before it could receive the message$/i.test(reason)) return { kind: "known", key: "errors.sendTaskChanged" };
  if (/^the (?:bot|channel) switched tasks before it could be interrupted$/i.test(reason)) return { kind: "known", key: "errors.stopTaskChanged" };
  if (reason === "this group is working or waiting on you - finish that turn first") return { kind: "known", key: "errors.groupBusy" };
  if (/^No active room members can respond/.test(reason)) return { kind: "known", key: "errors.groupNoBots" };
  if (reason === "this group is working - stop that turn first") return { kind: "known", key: "errors.groupWorking" };
  if (/^(?:Claude is not signed in\.|Grok CLI is not signed in|Grok runs in WSL\.|`[^`]+` isn't installed|Project folder not found:)/.test(reason)) return { kind: "keep", raw };
  if (/^(?:a turn is already running on this thread|turn cancel(?:led|ed) before dispatch|the bot is (?:already working|still stopping its last turn)|sendId already belongs to another message)/i.test(reason)
    || (queued && reason === "no such task")) {
    return { kind: "quiet", site: queued ? "chatQueue" : "chatRace" };
  }
  const stopped = /^no activity for (\d+) minutes\s*[-\u2014]\s*the turn was stopped$/.exec(reason);
  if (stopped) return { kind: "known", key: "errors.stopped", vars: { minutes: stopped[1] } };
  if (/^(?:provider|model) instance .*unavailable|model is unavailable|no working engine supports/.test(reason)) return { kind: "known", key: "errors.model" };
  if (/^connected apps are unavailable/.test(reason)) return { kind: "known", key: "errors.apps" };
  if (reason === "This account is signed out. Sign in again, then send your message.") return { kind: "known", key: "errors.signedOut" };
  if (reason === "Google did not accept the saved Gemini API key.") return { kind: "known", key: "errors.geminiKeyRejected" };
  if (reason === "This account's sign-in isn't confirmed yet.") return { kind: "known", key: "errors.signInUnconfirmed" };
  const missing = /^(.+?) isn't installed or isn't answering on this PC\.$/.exec(reason);
  if (missing) return { kind: "known", key: "errors.cliMissing", vars: { engine: missing[1] } };
  if (reason === "Gemini is still busy after 3 tries. Try another model.") return { kind: "known", key: "chat.busyGaveUp" };
  if (reason === "Agentic Mode paused: two tries made no progress") return { kind: "known", key: "chat.keepGoingPaused" };
  const need = /^Agentic Mode is waiting: ([\s\S]+)$/.exec(reason);
  if (need) return { kind: "known", key: "chat.keepGoingWaiting", vars: { need: need[1] } };
  const selfStopped = /^(.+?) stopped this reply on its own(?: \((.+)\))?$/.exec(reason);
  if (selfStopped) return { kind: "known", key: "errors.engineStopped", vars: { engine: selfStopped[1] }, raw: selfStopped[2] ? reason : undefined };
  const hook = /^(.+?) hook failed \(([^()]+)\)(?:: (.+))?$/.exec(reason);
  if (hook) return { kind: "known", key: "errors.hookDenied", vars: { engine: hook[1], hook: hook[2] }, raw: hook[3] };
  if (reason === "the sign-in changed while the reply was starting") return { kind: "known", key: "errors.signInChanged" };
  if (/^(?:\w+ exited \d+ before result:|stream disconnected before completion|spawn failed:|Internal error$|Resource exhausted\.)/i.test(reason)) return { kind: "known", key: "errors.engine" };
  return { kind: "unknown", raw };
}

export function quietUsageError(line: string): boolean {
  return /^(?:Usage refresh is not supported|Claude refresh skipped to avoid Keychain prompts on macOS)$/.test(line);
}

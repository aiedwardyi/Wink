// Grouping a transcript's tool chips into runs.
//
// A bot working through a task emits one chip per tool call, and a long
// stretch of them buries the thing you actually came to read: what the bot
// SAID. Consecutive finished steps fold into a single row that names them;
// text between two stretches breaks the run, so the bot's words always
// separate one run from the next.
import { chatErrorText } from "./error-text";
import { t as translate, type MessageKey, type Translate } from "@/lib/i18n";
import { en } from "./i18n-catalog";
import type { Message } from "@/state/store";
import { termVerb } from "@/lib/terminal-skin";
import { CODEX_ASTRA_FALLBACK, CODEX_ASTRA_UPDATE, isCodexAstraNotice } from "../../shared/codex-astra";

type ApprovalLabel = "auto" | "always" | "review";

export type ServerNotice =
  | { kind: "approval"; label: ApprovalLabel; tool: string; summary: string }
  | { kind: "line" };

export interface LinkedApproval {
  message: Message;
  label: ApprovalLabel;
  tool: string;
  summary: string;
}

/** Grouping rebuilds notices on every pass; they match when they link the same rows. */
export function sameNotices(a: LinkedApproval[] | undefined, b: LinkedApproval[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((notice, i) => notice.message === b[i].message);
}

export type TranscriptItem =
  | { kind: "message"; message: Message; notices?: LinkedApproval[] }
  | { kind: "run"; id: string; messages: Message[]; notices?: Map<string, LinkedApproval[]> }
  | { kind: "memory"; id: string; messages: Message[] };

/** Default-off hides named tool pills, success or fail: the bot usually
 * retries past a miss. Bot⇄bot chips, `error:` turn failures, bots-paused
 * notices and memory.save stay. */
export function activityVisibleInChat(message: Message, showToolCalls: boolean): boolean {
  const tool = message.tool;
  return Boolean(
    message.kind === "activity" &&
      tool &&
      (showToolCalls ||
        message.comm ||
        tool.name.startsWith("error:") ||
        isCodexAstraNotice(tool.name) ||
        tool.name === "memory.save" ||
        isCommsNotice(tool.name)),
  );
}

const ALWAYS_APPROVAL = /^auto-approved (.+?) \(always allowed\): ([\s\S]*)$/;
const AUTO_APPROVAL = /^auto-approved ([^:]+): ([\s\S]*)$/;
const REVIEW_APPROVAL = /^review approved ([^:]+): ([\s\S]*)$/;
const BUSY_RETRY = /^Gemini is busy\. Retrying in (\d+) (sec|min)\.$/;
// A bot's search of its owner's chats: shown with work steps, never folded into a work run. Older rows say "1:1".
const OWNER_SEARCH = /^Searched your (?:chats|1:1): ([\s\S]+)$/;
const RETRY_LINE = /^retrying \u2014 attempt \d+\/\d+ in \d+s \u2014 /;

function toolFromAllowKey(key: string): string {
  const rest = key.startsWith("local-computer:") ? key.slice("local-computer:".length) : key;
  const cut = rest.indexOf(":");
  return cut === -1 ? rest : rest.slice(0, cut);
}

/** Server chips that are not tool calls. `error:` stays a turn failure. */
export function classifyServerNotice(name: string): ServerNotice | null {
  if (name.startsWith("error:")) return null;
  const always = ALWAYS_APPROVAL.exec(name);
  if (always) return { kind: "approval", label: "always", tool: toolFromAllowKey(always[1]), summary: always[2] };
  const auto = AUTO_APPROVAL.exec(name);
  if (auto) return { kind: "approval", label: "auto", tool: auto[1], summary: auto[2] };
  const review = REVIEW_APPROVAL.exec(name);
  if (review) return { kind: "approval", label: "review", tool: review[1], summary: review[2] };
  if (
    isCodexAstraNotice(name) ||
    /^@.+ is waiting on your approval$/.test(name) ||
    RETRY_LINE.test(name) ||
    BUSY_RETRY.test(name) ||
    /^Same call repeated \d+× \u2014 /.test(name) ||
    name.endsWith(" is still stopping \u2014 this message was not dispatched")
  ) return { kind: "line" };
  return null;
}

interface ServerLine {
  re: RegExp;
  pick: (m: RegExpExecArray) => [MessageKey, Record<string, string | number>];
  /** fixed English the server must keep writing, in `file`; the drift guard scans for it */
  file: "comms-visibility.ts" | "delegations.ts" | "delegation-ledger.ts" | "peer-reply-publication.ts" | "index.ts" | "one-mind.ts" | "drivers/antigravity.ts" | "drivers/retry.ts" | "../shared/replaced-models.ts" | "gemini-key-mode.ts" | "ask-bot.ts";
  needles: string[];
  /** the words take {bot}, {name} and {engine} from the row */
  names?: true;
  /** the stored English goes in Details */
  raw?: true;
}

/** Who a stored line is about, when the row knows. */
export interface LineNames {
  bot?: string;
  peer?: string;
  engine?: string;
}

/** Bot handoff lines the server stores in English. Free text (`why`, `reason`) goes last so t() never rescans it. */
export const SERVER_LINES: ServerLine[] = [
  { re: /^Message to @(.+)$/, pick: (m) => ["chat.messageToBot", { name: m[1] }], file: "comms-visibility.ts", needles: ["Message to @"] },
  { re: /^Message from @(.+)$/, pick: (m) => ["chat.messageFromBot", { name: m[1] }], file: "comms-visibility.ts", needles: ["Message from @"] },
  { re: OWNER_SEARCH, pick: (m) => ["chat.searchedOwnerChat", { query: m[1] }], file: "one-mind.ts", needles: ["Searched your chats: "] },
  { re: /^Reply from @(.+)$/, pick: (m) => ["chat.replyFromBot", { name: m[1] }], file: "peer-reply-publication.ts", needles: ["Reply from @"] },
  {
    re: /^Queued for @(.+?), sends when this reply ends(?:: ([\s\S]*))?$/,
    pick: (m) => (m[2] === undefined ? ["chat.delegation.queued", { name: m[1] }] : ["chat.delegation.queuedReason", { name: m[1], reason: m[2] }]),
    file: "delegations.ts",
    needles: ["Queued for @", ", sends when this reply ends"],
  },
  { re: /^delegation failed \u2014 ([\s\S]*)$/, pick: (m) => ["chat.delegation.failed", { why: m[1] }], file: "delegations.ts", needles: ["error: delegation failed \u2014 "] },
  {
    re: /^delegation to @(.+?) could not start \u2014 ([\s\S]*)$/,
    pick: (m) => ["chat.delegation.couldNotStartError", { name: m[1], why: m[2] }],
    file: "index.ts",
    needles: ["error: delegation to @", " could not start \u2014 "],
  },
  {
    re: /^delegation to (.+) failed \u2014 no such bot$/,
    pick: () => ["chat.delegation.noSuchBot", {}],
    file: "delegations.ts",
    needles: ["error: delegation to ", " failed \u2014 no such bot"],
  },
  {
    re: /^Delegation to @(.+) dropped - the turn did not finish$/,
    pick: (m) => ["chat.delegation.dropped", { name: m[1] }],
    file: "delegation-ledger.ts",
    needles: ["Delegation to @", " dropped - the turn did not finish"],
  },
  {
    re: /^(\d+) queued delegation(s?) dropped \u2014 the turn did not finish$/,
    pick: (m) => [m[2] ? "chat.delegation.droppedMany" : "chat.delegation.droppedOne", { count: m[1] }],
    file: "delegations.ts",
    needles: [" queued delegation", " dropped \u2014 the turn did not finish"],
  },
  {
    re: /^Delegation to @(.+?) waiting (?:\u2014 they're busy \(retry (\d+)\/(\d+) when they finish\)|- they're busy)$/,
    pick: (m) => (m[2] === undefined ? ["chat.delegation.waitingBusy", { name: m[1] }] : ["chat.delegation.waiting", { name: m[1], attempt: m[2], max: m[3] }]),
    file: "delegations.ts",
    needles: [" waiting - they're busy"],
  },
  // stored rows only: the server no longer gives up on a busy target
  {
    re: /^Delegation to @(.+?) canceled \u2014 still busy after (\d+) retries$/,
    pick: (m) => ["chat.delegation.canceled", { name: m[1], count: m[2] }],
    file: "delegations.ts",
    needles: [],
  },
  { re: /^Delegation to @(.+) denied by user$/, pick: (m) => ["chat.delegation.denied", { name: m[1] }], file: "delegations.ts", needles: [" denied by user"] },
  { re: /^the user denied this handoff$/, pick: () => ["chat.delegation.deniedHandoff", {}], file: "delegations.ts", needles: ["the user denied this handoff"] },
  { re: /^Delivered to @(.+)$/, pick: (m) => ["chat.delegation.delivered", { name: m[1] }], file: "delegations.ts", needles: ["Delivered to @"] },
  { re: /^@(.+) replied$/, pick: (m) => ["chat.delegation.replied", { name: m[1] }], file: "delegations.ts", needles: ["@${target.name} replied"] },
  // Stored rows only: peer answers now stay with the requesting bot.
  {
    re: /^(.+?) answered (.+) in its own chat instead$/,
    pick: (m) => ["chat.delegation.answeredElsewhere", { name: m[1], who: m[2] }],
    file: "delegations.ts",
    needles: [],
  },
  { re: /^No reply from @(.+)$/, pick: (m) => ["chat.delegation.finishedWithoutReply", { name: m[1] }], file: "delegations.ts", needles: ["No reply from @"] },
  { re: /^Delegated turn did not finish$/, pick: () => ["chat.delegation.turnDidNotFinish", {}], file: "delegations.ts", needles: ["Delegated turn did not finish"] },
  { re: /^Delegated turn completed$/, pick: () => ["chat.delegation.turnCompleted", {}], file: "peer-reply-publication.ts", needles: ["Delegated turn completed"] },
  { re: /^interrupted by a restart$/, pick: () => ["chat.delegation.interrupted", {}], file: "delegation-ledger.ts", needles: ["interrupted by a restart"] },
  {
    // stored rows say "finished task <id> in"; new ones "finished a task in"
    re: /^@(.+?) finished (?:a task|task \S+) in ([\s\S]+)$/,
    pick: (m) => ["chat.delegation.finishedInRoom", { name: m[1], room: m[2] }],
    file: "peer-reply-publication.ts",
    needles: [" finished a task in ${room.name}"],
  },
  {
    re: /^(?:Agentic Mode paused: two tries made no progress|Keep going paused: two tries in a row made no progress on the approved steps)$/,
    pick: () => ["chat.keepGoingPaused", {}],
    file: "index.ts",
    needles: ["Agentic Mode paused: two tries made no progress"],
  },
  {
    re: /^Agentic Mode needs your help before it can keep going: ([\s\S]+)$/,
    pick: (m) => ["chat.keepGoingWaiting", { need: m[1] }],
    file: "index.ts",
    needles: ["Agentic Mode needs your help before it can keep going: "],
  },
  {
    re: BUSY_RETRY,
    pick: (m) => [m[2] === "sec" ? "chat.busyRetrySeconds" : "chat.busyRetryMinutes", { count: m[1] }],
    file: "drivers/retry.ts",
    needles: ["Gemini is busy. Retrying in ", " sec`", " min`"],
  },
  {
    re: /^Gemini is still busy after 3 tries\. Try another model\.$/,
    pick: () => ["chat.busyGaveUp", {}],
    file: "drivers/antigravity.ts",
    needles: ["Gemini is still busy after 3 tries. Try another model."],
  },
  { re: /^Delegated turn stalled and was stopped$/, pick: () => ["chat.delegation.turnStalled", {}], file: "index.ts", needles: ["Delegated turn stalled and was stopped"] },
  {
    re: /^Delegated turn could not start \u2014 ([\s\S]*)$/,
    pick: (m) => ["chat.delegation.turnCouldNotStart", { why: m[1] }],
    file: "index.ts",
    needles: ["Delegated turn could not start \u2014 "],
  },
  // stored rows only: the server no longer counts the turns bots start for each other
  { re: /^Bot messaging limit reached\. Send a message to reset it\.$/, pick: () => ["chat.comms.paused", {}], file: "index.ts", needles: [] },
  { re: /^Bot messaging paused\. Send a message to reset it\.$/, pick: () => ["chat.comms.unavailable", {}], file: "index.ts", needles: [] },
  {
    re: /^(\S.*?) was replaced by (\S.*)$/,
    pick: (m) => ["chat.modelReplaced", { from: m[1], to: m[2] }],
    file: "../shared/replaced-models.ts",
    needles: [" was replaced by "],
  },
  {
    re: /^Same call repeated \d+× \u2014 [\s\S]* \u2014 it may be stuck$/,
    pick: () => ["limitNotice.repeating", {}],
    file: "index.ts",
    needles: ["Same call repeated ", " \u2014 it may be stuck"],
    names: true,
    raw: true,
  },
  {
    re: /^\(couldn't start that bot: (?:the bot is (?:already working|still stopping its last turn)|a turn is already running on this thread)[\s\S]*\)$/,
    pick: () => ["limitNotice.askBusy", {}],
    file: "ask-bot.ts",
    needles: ["(couldn't start that bot: "],
    names: true,
  },
  { re: /^\(timed out waiting for the bot to reply\)$/, pick: () => ["limitNotice.askTimedOut", {}], file: "ask-bot.ts", needles: ["(timed out waiting for the bot to reply)"], names: true },
  // stored rows only: the server no longer skips steps on its own while you are away
  { re: /^Skipped while you were away: [\s\S]*$/, pick: () => ["limitNotice.awaySkipped", {}], file: "index.ts", needles: [], names: true, raw: true },
  {
    re: /^retrying \u2014 attempt (\d+)\/(\d+) in (\d+)s \u2014 [\s\S]*$/,
    pick: (m) => ["limitNotice.retrying", { attempt: m[1], max: m[2], seconds: m[3] }],
    file: "drivers/retry.ts",
    needles: ["retrying \u2014 attempt "],
    names: true,
    raw: true,
  },
  {
    re: /^This model doesn't run on a Gemini API key, so this bot moved to Gemini 4 Hydrogen \(Medium\)$/,
    pick: () => ["chat.geminiKeyModelMoved", {}],
    file: "gemini-key-mode.ts",
    needles: ["This model doesn't run on a Gemini API key, so this bot moved to Gemini 4 Hydrogen (Medium)"],
  },
];

/** The bots-paused lines: finished server notices, never a running step. */
export function isCommsNotice(name: string): boolean {
  return /^Bot messaging (?:limit reached|paused)\. Send a message to reset it\.$/.test(name);
}

/** Translate stored notices; raw failures belong in Details. */
export function localizeServerLine(name: string, t: Translate, names: LineNames = {}): string {
  if (/^(?:(?:mcp[_./:]+)?agents[_./:]+)?no_reply_needed$/.test(name)) return t("chat.noReplyNeeded");
  const action = /^mcp__(?:agents|terminal|ogb)__([a-z][a-z0-9_]*)$/.exec(name)?.[1];
  if (action === "update_task_state") return t("chat.updateTaskState");
  if (action) return action.charAt(0).toUpperCase() + action.slice(1).replace(/_/g, " ");
  if (name === CODEX_ASTRA_FALLBACK) return t("chat.codexAstraFallback");
  if (name === CODEX_ASTRA_UPDATE) return t("chat.codexAstraUpdate");
  const timelineKey = (["chat.timeline.taskStarted", "chat.timeline.userInput", "chat.timeline.screenObserved", "chat.timeline.responseRecorded"] as const).find((key) => en[key] === name);
  if (timelineKey) return t(timelineKey);
  if (name.startsWith("error: ")) return chatErrorText(name, t("errors.bot"), t)?.text ?? "";
  for (const line of SERVER_LINES) {
    const m = line.re.exec(name);
    if (m) {
      const [key, vars] = line.pick(m);
      if (!line.names) return t(key, vars);
      const bot = t("limitNotice.thisBot");
      return t(key, { bot: names.bot || bot, name: names.peer ? `@${names.peer}` : bot, engine: names.engine || t("limitNotice.thisAi"), ...vars });
    }
  }
  return name;
}

/** The stored English behind a calm line, for its Details. */
export function serverLineRaw(name: string): string | undefined {
  return SERVER_LINES.some((line) => line.raw && line.re.test(name)) ? name : undefined;
}

/** The busy-provider wait line, as the live stage label shows it. */
export function busyRetryLabel(message?: Message): string | undefined {
  const name = message?.kind === "activity" ? message.tool?.name : undefined;
  return name && BUSY_RETRY.test(name) ? localizeServerLine(name, translate) : undefined;
}

/** The row a turn.retrying pushes: the retry line or the busy-provider wait. */
export function isRetryRow(message?: Message): boolean {
  const name = message?.kind === "activity" ? message.tool?.name : undefined;
  return name !== undefined && (RETRY_LINE.test(name) || BUSY_RETRY.test(name));
}

export function isServerLine(name: string): boolean {
  const body = name.startsWith("error: ") ? name.slice(7) : name;
  return isCodexAstraNotice(body) || SERVER_LINES.some((line) => line.re.test(body));
}

function isApprovalNotice(message: Message): boolean {
  return classifyServerNotice(message.tool?.name ?? "")?.kind === "approval";
}

function isWorkStep(message: Message): boolean {
  const tool = message.tool;
  if (message.kind !== "activity" || !tool || message.comm) return false;
  if (classifyServerNotice(tool.name) || tool.name.startsWith("error:") || tool.name === "memory.save") return false;
  return true;
}

function isMemorySave(message: Message): boolean {
  return message.kind === "activity" && message.tool?.name === "memory.save" && message.tool.ok !== false && !message.tool.tidy;
}

/** One bot's stretch within one day; a fold never spans two. */
function startsNewStretch(first: Message, message: Message): boolean {
  return (
    first.role !== message.role ||
    first.from?.botId !== message.from?.botId ||
    new Date(first.at).toDateString() !== new Date(message.at).toDateString()
  );
}

function sameBot(a: Message, b: Message): boolean {
  return (a.from?.botId ?? "") === (b.from?.botId ?? "");
}

function sameTool(step: Message, tool: string): boolean {
  const name = step.tool?.name ?? "";
  const verb = step.tool?.verb ?? "";
  const names = new Set<string>();
  if (name) { names.add(name); names.add(termVerb(name)); }
  if (verb) { names.add(verb); names.add(termVerb(verb)); }
  return names.has(tool) || names.has(termVerb(tool));
}

function linkApprovals(messages: Message[]) {
  const byStep = new Map<string, LinkedApproval[]>();
  const consumed = new Set<string>();
  let pending: Message[] = [];
  for (const message of messages) {
    // an approval belongs to a step from its own turn, never an older one
    if (message.role === "user") pending = [];
    const notice = message.kind === "activity" ? classifyServerNotice(message.tool?.name ?? "") : null;
    if (notice?.kind === "approval") {
      let index = -1;
      let score = 0;
      for (let i = 0; i < pending.length; i++) {
        const step = pending[i];
        if (!sameBot(step, message) || !sameTool(step, notice.tool)) continue;
        const have = step.tool?.summary ?? "";
        // exact summary, then a truncated prefix, then any same-tool step; ties go to the earliest
        const rank = have === notice.summary ? 3 : notice.summary && have && (have.startsWith(notice.summary) || notice.summary.startsWith(have)) ? 2 : 1;
        if (rank > score) {
          score = rank;
          index = i;
        }
      }
      if (index >= 0) {
        const step = pending.splice(index, 1)[0];
        const list = byStep.get(step.id) ?? [];
        list.push({ message, label: notice.label, tool: notice.tool, summary: notice.summary });
        byStep.set(step.id, list);
        consumed.add(message.id);
      }
      continue;
    }
    if (isWorkStep(message)) pending.push(message);
  }
  return { byStep, consumed };
}

function messageItem(message: Message, notices: LinkedApproval[] | undefined): TranscriptItem {
  if (!notices?.length) return { kind: "message", message };
  return { kind: "message", message, notices };
}

function noticesFor(steps: Message[], byStep: Map<string, LinkedApproval[]>): Map<string, LinkedApproval[]> | undefined {
  const map = new Map<string, LinkedApproval[]>();
  for (const step of steps) {
    const list = byStep.get(step.id);
    if (list?.length) map.set(step.id, list);
  }
  return map.size ? map : undefined;
}

/** A named tool, running or settled. A running step joins the run so it
 * settles in place; the fold's header carries its spinner. Turn-level
 * `error:` chips and memory-save stay out — those are not a work run. */
function foldable(message: Message): boolean {
  const tool = message.tool;
  if (message.kind !== "activity" || !tool) return false;
  if (message.comm || tool.name === CODEX_ASTRA_UPDATE) return false;
  if (tool.name.startsWith("error:") || tool.name === "memory.save" || OWNER_SEARCH.test(tool.name) || isCommsNotice(tool.name)) return false;
  return true;
}

/** A folded run shows only when tool calls are on, failures included. */
export function activityRunVisible(_messages: Message[], showToolCalls: boolean): boolean {
  return showToolCalls;
}

const SEARCH_TOOLS = new Set(["Read", "Grep", "Glob"]);

/** `terminal` folds only Read/Grep/Glob stretches, even a single read, the
 * way Claude Code does. Rows `shown` calls hidden do not break a run of saves; they follow the fold. */
export function groupActivityRuns(messages: Message[], terminal = false, shown: (message: Message) => boolean = () => true): TranscriptItem[] {
  const linked = linkApprovals(messages);
  const items: TranscriptItem[] = [];
  let run: Message[] = [];
  let saves: Message[] = [];
  let held: TranscriptItem[] = [];
  const flushSaves = () => {
    if (saves.length > 1) items.push({ kind: "memory", id: `memory:${saves[0].id}`, messages: saves });
    else for (const message of saves) items.push({ kind: "message", message });
    items.push(...held);
    saves = [];
    held = [];
  };
  const emit = (item: TranscriptItem, visible: boolean) => {
    if (saves.length && !visible) {
      held.push(item);
      return;
    }
    flushSaves();
    items.push(item);
  };
  const flush = () => {
    const notices = noticesFor(run, linked.byStep);
    // one step on its own is cheaper to read than a fold that hides it
    if (run.length > (terminal ? 0 : 1)) {
      const id = `run:${run[0].id}`;
      emit(notices ? { kind: "run", id, messages: run, notices } : { kind: "run", id, messages: run }, shown(run[0]));
    } else for (const message of run) emit(messageItem(message, linked.byStep.get(message.id)), shown(message));
    run = [];
  };
  for (const message of messages) {
    if (linked.consumed.has(message.id)) continue;
    if (foldable(message) && (!terminal || SEARCH_TOOLS.has(termVerb(message.tool?.verb ?? message.tool?.name ?? "")))) {
      if (run[0] && startsNewStretch(run[0], message)) flush();
      run.push(message);
      continue;
    }
    flush();
    if (isMemorySave(message) && shown(message)) {
      if (saves[0] && startsNewStretch(saves[0], message)) flushSaves();
      saves.push(message);
      continue;
    }
    emit(messageItem(message, linked.byStep.get(message.id)), shown(message));
  }
  flush();
  flushSaves();
  return items;
}

const EDIT_TOOLS = new Set(["Edit", "Write", "NotebookEdit"]);

/** The one line a folded run has to earn its place with: how much work it
 * was and how many files it touched. Status is the icon beside it. */
export function describeRun(messages: Message[], t: Translate = translate): string {
  const steps = messages.filter((message) => !isApprovalNotice(message));
  const edited = new Set<string>();
  for (const message of steps) {
    const tool = message.tool;
    // the summary leads with the path; "+N -M" trails it
    if (tool && EDIT_TOOLS.has(tool.name) && tool.summary) edited.add(tool.summary.replace(/ \+\d+( -\d+)?$/, ""));
  }
  const files = edited.size ? ` · ${t(edited.size === 1 ? "chat.runEditedOne" : "chat.runEditedMany", { count: edited.size })}` : "";
  return `${t(steps.length === 1 ? "chat.runStep" : "chat.runSteps", { count: steps.length })}${files}`;
}

/** Default skins drop approval rows from an opened run. A find hit still shows. */
export function shownRunStep(
  step: Message,
  options: { terminal: boolean; showActivities: boolean; findId: string | null; notices?: LinkedApproval[] },
): boolean {
  const found = step.id === options.findId || (options.notices?.some((notice) => notice.message.id === options.findId) ?? false);
  if (!options.terminal && isApprovalNotice(step) && step.id !== options.findId) return false;
  return options.showActivities || step.tool?.ok === false || found;
}

export function itemMatchesFind(item: TranscriptItem, findId: string | null): boolean {
  if (!findId) return false;
  if (item.kind === "memory") return item.messages.some((message) => message.id === findId);
  if (item.kind === "run") {
    if (item.messages.some((message) => message.id === findId)) return true;
    for (const list of item.notices?.values() ?? []) {
      if (list.some((notice) => notice.message.id === findId)) return true;
    }
    return false;
  }
  return item.message.id === findId || (item.notices?.some((notice) => notice.message.id === findId) ?? false);
}

/** Claude Code's one line for a stretch of reads and searches. */
export function describeSearch(messages: Message[], t: Translate = translate): string {
  if (!messages.length) return t("term.search.none");
  const patterns = messages.filter((message) => termVerb(message.tool?.verb ?? message.tool?.name ?? "") !== "Read").length;
  const files = messages.length - patterns;
  const searched = patterns ? t("term.search.patterns", { items: t(patterns === 1 ? "term.search.patternOne" : "term.search.patternMany", { count: patterns }) }) : "";
  const read = files ? t(files === 1 ? "term.search.fileOne" : "term.search.fileMany", { count: files }) : "";
  if (searched && read) return t("term.search.both", { patterns: searched, files: read });
  return searched || t("term.search.read", { items: read });
}

import type { AskEnd } from "../shared/ask-end.ts";
import { clip } from "../shared/call-status.ts";
import { askedBy } from "./comm-pairs.ts";
import type { RuntimeEvent } from "./contracts.ts";
import { onlyReads } from "./drivers/builtin-ops.ts";
import { GLIMMER_TOOLS } from "./drivers/local-inject.ts";
import { hasSeat } from "../shared/council.ts";
import { MEMORY_SAVE_TOOL } from "./memory-save.ts";
import { addedByWink } from "./message-marks.ts";
import { isHandPickedEngineKind } from "../shared/model-selection.ts";
import { QUIET_TOOL } from "./quiet-turn.ts";
import { redactSecretsInText } from "./redact.ts";
import { inertMentions } from "./replies.ts";
import { readVote } from "./rooms/verdict.ts";
import type { Message, Store } from "./store.ts";
import { termVerb } from "../shared/tool-verb.ts";
import { wasTyped } from "../shared/live-call.ts";
import { isWorkingNote } from "../src/lib/shown-message.ts";

/** Replay mark on a stopped row: the engine never finished it, so the next turn must not read it as a whole answer. */
export const STOPPED_PREFIX = "[You were stopped mid-reply; the person saw only this part] ";
const STOPPED_HEAD = "[Wink note, automated: your last reply was stopped before you finished it. The person saw only this part:]";

/** A group member turn, set once as it starts: every row it saves takes its bot and line from here. An ask's own end row ends an ask turn. */
export type GroupTurn = { from: NonNullable<Message["from"]>; turnLineId?: string; ask: boolean; since?: number; stopped?: true };
type Open = { turnId?: string; itemId?: string; text: string; engine?: string; turn?: GroupTurn; /** its words so far stand above a line, and the engine can still go on with them */ saved?: boolean; /** the bot chose no reply after them */ quiet?: boolean };
export type StoppedRow = Pick<Message, "text" | "engine" | "from" | "turnLineId" | "askEnd" | "replyTurnId"> & { unfinished?: true };

/** Keeps each thread's reply block while it streams; a turn that ends before the block completes saves what was on screen. */
export function stoppedReplies(save: (threadId: string, row: StoppedRow, turnId?: string) => void, speaker: (threadId: string) => GroupTurn | undefined = () => undefined) {
  const open = new Map<string, Open>();
  function finish(threadId: string, cut: () => AskEnd | undefined, turnId?: string) {
    const block = open.get(threadId);
    if (!block || (turnId && block.turnId && block.turnId !== turnId)) return;
    open.delete(threadId);
    if (block.saved || !block.text.trim()) return;
    const end = cut();
    if (!end && block.quiet) return;
    const row: StoppedRow = { text: block.text, engine: block.engine, replyTurnId: block.turnId };
    if (!end) row.unfinished = true;
    const turn = block.turn;
    if (turn) Object.assign(row, { from: turn.from }, turn.ask ? {} : { askEnd: end, ...(turn.turnLineId ? { turnLineId: turn.turnLineId } : {}) });
    save(threadId, row, block.turnId);
  }
  return {
    text: (threadId: string) => open.get(threadId)?.text,
    close() {
      for (const threadId of open.keys()) {
        try { finish(threadId, () => "failed"); }
        catch (error) { console.error(`reply: close save failed for ${threadId}`, error); }
      }
    },
    /** `cut` reads how a turn.completed ended the turn early: cancelled by Stop, failed by a crash or timeout; undefined when it finished. */
    observe(event: RuntimeEvent, cut: () => AskEnd | undefined) {
      if (event.type === "content.delta" && event.streamKind === "assistant_text") {
        const block = open.get(event.threadId);
        if (block && block.turnId === event.turnId && (!block.itemId || !event.itemId || block.itemId === event.itemId)) {
          block.itemId ??= event.itemId;
          block.text += event.delta;
          block.saved = block.quiet = false;
        } else open.set(event.threadId, { turnId: event.turnId, itemId: event.itemId, text: event.delta, engine: event.provider, turn: speaker(event.threadId) });
      } else if (event.type === "item.completed" && event.itemType === "assistant_text") {
        const block = open.get(event.threadId);
        if (block?.turnId && event.turnId && block.turnId !== event.turnId) return;
        if (block?.itemId && event.itemId && block.itemId !== event.itemId) return;
        if (block && event.beforeLine) block.saved = true;
        else open.delete(event.threadId);
      } else if (event.type === "item.started" && event.itemType === "tool" && QUIET_TOOL.test(event.title ?? "")) {
        const block = open.get(event.threadId);
        if (block && block.turnId === event.turnId) block.quiet = true;
      } else if (event.type === "turn.completed" || (event.type === "runtime.error" && event.safetyRefusal)) {
        finish(event.threadId, event.type === "runtime.error" ? () => "failed" : cut, event.turnId);
      }
    },
  };
}

/** The last settled reply; `before` on one a line cut: what had settled ahead of it. */
export type SettledReply = { text: string; messageId: string; at: number; progress?: boolean; before?: SettledReply | null };

/** A turn that ends on a half above a line, also one its engine calls done, ends as if that half was never settled: the half, or what the bot wrote after it, is the reply it was stopped in. */
export function stoppedAtLine(store: Pick<Store, "row" | "findLastOnPath" | "patchRow">, threadId: string, turnId: string | undefined, reply: SettledReply | undefined): SettledReply | undefined {
  if (reply?.before === undefined) return reply;
  const half = store.row(threadId, reply.messageId);
  const last = half && store.findLastOnPath(threadId, (row) => row.id === half.id || (row.role === "bot" && (Boolean(row.stopped) || "unfinished" in row) && row.from?.botId === half.from?.botId));
  if (last) store.patchRow(threadId, last.id, { stopped: true, ...(last.id !== half.id && { replyTurnId: turnId }) });
  let settled: SettledReply | undefined = reply;
  while (settled?.before !== undefined) settled = settled.before ?? undefined;
  return settled;
}

/** The row a finished group turn ends on: its last words, else its last picture. */
export function turnEndRow(rows: readonly Message[], turn: GroupTurn): Message | undefined {
  if (!turn.turnLineId) return undefined;
  const own = rows.filter((row) => row.role === "bot" && row.from?.botId === turn.from.botId && row.turnLineId === turn.turnLineId);
  const said = own.filter((row) => row.kind === "text" && row.text?.trim() && !row.quick && !row.comm && !row.summarized);
  return said.findLast((row) => !isWorkingNote(row)) ?? said.at(-1) ?? own.findLast((row) => row.kind === "screen");
}

/** A completed group turn's stamp on its end row; `voted`: its bot has its answer to the question already. A cut turn ends as cut, so a line it posted before a tool never reads as its answer. */
export function turnEndStamp(rows: readonly Message[], turn: GroupTurn, cut: AskEnd | undefined, line?: Message | null, voted = false): { id: string; patch: Pick<Message, "turnEnd" | "askEnd" | "vote"> } | undefined {
  const row = turnEndRow(rows, turn);
  return row && { id: row.id, patch: { turnEnd: true, ...(cut && !turn.ask ? { askEnd: cut } : {}), ...(line?.council && hasSeat(line.council, turn.from.botId) && !cut && !voted && !isHandPickedEngineKind(row.engine) ? { vote: { ...readVote([row.text ?? ""], line.text ?? ""), full: true as const } } : {}) } };
}

/** A resumed session never got the words it was stopped in; carry the stopped rows since the last user turn. */
export function stoppedRepliesSinceLastUserTurn(messages: readonly Message[], excludeIds: ReadonlySet<string>, boundId?: string): string[] {
  const lines: string[] = [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.id === boundId) break;
    if (excludeIds.has(message.id) || message.kind !== "text" || !message.text?.trim()) continue;
    if (wasTyped(message) && !message.steered && !message.quick) break;
    if (message.role === "bot" && message.stopped) lines.unshift(message.text.trim());
  }
  return lines.length ? [[STOPPED_HEAD, ...lines].join("\n")] : [];
}

const MAX_DONE_CHARS = 2_000;
/** Steps whose outcome was a row, a card or a session that went with the reply. A question or job another bot still had was called off with it, and the task record rides every turn. */
const WENT_WITH_IT = new Set(["ask_user", "request_credential", "show_image", "generate_image", "react", "no_reply_needed", "update_task_state", "propose_routine", "propose_routine_action", "ask_bot", "delegate_bot", "Skill", "ToolSearch"]);

/** What the replies an edit takes away had done and what stands, in order. Past the limit the newest stay, and shell and file steps go first. */
export function doneSteps(gone: readonly Message[]): string[] {
  const about = (text = "") => clip(inertMentions(redactSecretsInText(text)), 400);
  const questions = askedBy(gone);
  const steps = gone.flatMap((row): Array<{ line: string; own?: boolean }> => {
    const { card, comm, tool } = row;
    if (row.doneBefore) return row.doneBefore.map((line) => ({ line }));
    if (comm?.peer === "reply") {
      const question = about(questions.get(row)?.text);
      return [{ line: `ask_bot (${comm.withName}${question && `: ${question}`}), answered: ${about(row.text)}` }];
    }
    if (card?.routineRequest?.appliedAt) return [{ line: `propose_routine (${about(`${card.title}: ${card.subtitle}`)})` }];
    // a name in words is a line of Wink's own
    if (!tool?.ok || tool.approval || comm || addedByWink(row) || (!tool.verb && /\s/.test(tool.name))) return [];
    if (tool.name === MEMORY_SAVE_TOOL) return [{ line: `memory note (${about(tool.spoken)})` }];
    const name = tool.verb ?? tool.name.replace(/^(?:mcp__)?agents__/, "");
    if (WENT_WITH_IT.has(name) || onlyReads(tool.verb ?? tool.name)) return [];
    const own = ["Bash", "Update", "Write"].includes(termVerb(name));
    const what = about(tool.detail?.input ?? tool.summary ?? (tool.verb && tool.name));
    // a bare "Bash" would read as an order to leave the shell alone
    return what ? [{ line: `${name} (${what})`, own }] : own ? [] : [{ line: name }];
  });
  let left = MAX_DONE_CHARS;
  const kept = new Set([...steps.filter((step) => !step.own).reverse(), ...steps.filter((step) => step.own).reverse()].filter(({ line }) => (left -= line.length) >= 0));
  return steps.filter((step) => kept.has(step)).map(({ line }) => line);
}

const DONE_HEADING = "[Wink note, automated: your reply to the earlier wording was stopped. Already done, and it stands:\n";
const completed = new Map([
  ["ask_bot", "question"], ["propose_routine", "routine"], ["post_to_group", "group post"],
  ["click", "clicked"], ["browser_click", "clicked"], ["tap", "tapped"], ["tap_text", "tapped"],
  ["press", "pressed"], ["press_key", "pressed"], ["swipe", "swiped"], ["scroll", "scrolled"],
]);

export function ownToolsDoneHistory(text: string): string {
  return text.split(DONE_HEADING).map((section, i) => i === 0 ? section : section.replace(/^- [^\n]*(?:\n- [^\n]*)*/, steps =>
    steps.replace(/^- ([\w.-]+)(?= \(|$)/gm, (line, name) =>
      GLIMMER_TOOLS.includes(name) ? line : `- ${completed.get(name.replace(/^mcp__.+?__/, "")) ?? "action"}`))).join(DONE_HEADING);
}

export function doneNote(lines: readonly string[] = [], ownTools = false): string[] {
  if (!lines.length) return [];
  const note = `${DONE_HEADING}${lines.map((line) => `- ${line}`).join("\n")}\nDo not do these again, except to read or check something. If the new words make one of them wrong, correct or undo it.]`;
  return [ownTools ? ownToolsDoneHistory(note) : note];
}

/** For the corrected line's own turn, and again for a line asked again behind it: that one can go out in a prompt of its own. */
export function doneForTurn(path: readonly Message[], line: Message, askedBefore: (row: Message) => boolean, ownTools = false): string[] {
  const above = () => path.slice(0, path.findLastIndex(({ id }) => id === line.id)).findLast((row) => wasTyped(row) && !askedBefore(row));
  return doneNote((line.doneBefore || !askedBefore(line) ? line : above())?.doneBefore, ownTools);
}

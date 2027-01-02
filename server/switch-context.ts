import { parsePaneNote } from "../shared/pane-note.ts";
import { storedAttachment } from "./attachments.ts";
import {
  cardQuestion, estimateContextTokens, historyGap, nativeReplayBudget, replayUnits,
  type CompactionPlan, type PreparedModelContext, type ReplayUnit,
} from "./context-compaction.ts";
import { GLIMMER_CHAT_SHARE } from "./drivers/local-inject.ts";
import { PAIR_BYTES } from "./fit-room.ts";
import { redactSecretsInText } from "./redact.ts";
import { attachmentLabels, inertMentions, linkedAnswerText, typedByHost } from "./replies.ts";
import type { Message } from "./store.ts";
import type { TaskResumePacket } from "./task-state.ts";
import { replayEngineTag, type ReplayMessage } from "./turn-context.ts";
import { typedValueLines, typedValuesBlock } from "./typed-values.ts";

const RECENT_MS = 2 * 60 * 60_000;
const REPORT_TOKENS = 2_000;
const LOOKUP_TOKENS = 64;
const tokens = (text: string) => estimateContextTokens([{ text }]);

// The task packet's automatic placeholders mirror the send already at the end of the prompt.
export function handoffRecord(record: TaskResumePacket, currentId: string, message?: string) {
  if (record.instructionId !== currentId) return record;
  const repeated = (field: string, original?: string) => field === original && (message === undefined || message.includes(field));
  const goal = repeated(record.goal, record.instructionGoal);
  const action = repeated(record.nextAction, record.instructionAction);
  const step = record.plan.length === 1 && record.plan[0]?.status === "active" && repeated(record.plan[0].step, record.instructionStep);
  if (!goal && !action && !step) return record;
  return {
    ...record,
    goal: goal ? "See current message" : record.goal,
    nextAction: action ? "See current message" : record.nextAction,
    plan: step ? [] : record.plan,
  };
}

// Plan once. The switch consumes no summary call and writes no transient text to the summary row.
export function handoffContext(plan: CompactionPlan): PreparedModelContext {
  if (!plan.needed && plan.status !== "fits") return plan;
  return {
    status: "ready", transcript: plan.transcript, compacted: Boolean(plan.previous),
    compactionId: plan.previous?.messageId, budgetTokens: plan.budgetTokens,
    estimatedTokens: plan.needed ? plan.estimatedTokensBefore : plan.estimatedTokens,
  };
}

function quotable(row: Message, skip: ReadonlySet<string>) {
  return !skip.has(row.id) && !row.queued && !row.guest && !row.roomEcho && !row.call?.notice &&
    !row.origin && (row.role !== "user" || typedByHost(row));
}

export function handoffReferences(rows: Message[], skip: ReadonlySet<string>) {
  return rows.filter((row) => quotable(row, skip));
}

export function handoffReply(rows: Message[], skip: ReadonlySet<string>, id: string) {
  const row = rows.findLast((item) => item.id === id);
  return row?.text && quotable(row, skip) ? { ...row, text: redactSecretsInText(row.text) } : undefined;
}

function historicalFiles(text: string) {
  if (!text.includes("<attached-")) return text;
  return text.replace(/<attached-(?:image|file)\s+path="([^"]*)"[^>]*>/g, (tag, path: string) => {
    const file = path.replaceAll("&amp;", "&");
    if (storedAttachment(file)) return tag;
    const label = attachmentLabels(tag);
    return label === tag ? "[attachment unavailable]" : label;
  });
}

type Row = { id: string; message: ReplayMessage; cost: number; index: number };

// Offsets address the redacted UTF-8 text. Never divide a code point at either cut.
function ends(id: string, text: string, budget: number) {
  const bytes = Buffer.from(text);
  const room = Math.min(bytes.length, Math.max(0, budget * 3 - Buffer.byteLength(id) - 120));
  let start = Math.floor(room / 2);
  let end = bytes.length - start;
  while (start && (bytes[start]! & 192) === 128) start--;
  while (end < bytes.length && (bytes[end]! & 192) === 128) end++;
  return bytes.toString("utf8", 0, start) + "\n[Wink omitted " + id + " UTF-8 bytes [" + start + ", " + end + ")]\n" + bytes.toString("utf8", end);
}

function workerExcerpt(row: Row, budget: number, compact: boolean, source: Message, ownTools = false) {
  const { id, message } = row;
  const pane = /^\[Pane note from (.+?), untrusted worker output\]/.exec(message.text)?.[1] ?? "worker";
  if (!compact) {
    const reference = ownTools ? "" : `\n[Full worker note in chat row ${id} from ${pane} via search_my_chats("worker-note:${id}")]`;
    return ends(id, message.text, budget - tokens(reference)) + reference;
  }
  // In a crowded archive, share the lookup instructions and spend the remaining bytes on the outcome.
  const note = parsePaneNote(source.text!);
  const prefix = `[${note.label ? redactSecretsInText(note.label) : pane} ${id}] …`;
  const room = (budget - 12) * 3 - Buffer.byteLength(prefix);
  if (room < 4) return;
  const bytes = Buffer.from(note.plain ? redactSecretsInText(note.plain) : message.text);
  let start = Math.max(0, bytes.length - room);
  while (start < bytes.length && (bytes[start]! & 192) === 128) start++;
  return prefix + bytes.toString("utf8", start);
}

function clipped(row: Row, budget: number): Row {
  const text = ends(row.id, row.message.text, budget);
  const withoutQuote = row.message.withoutQuote && ends(row.id, row.message.withoutQuote, budget);
  return { ...row, cost: tokens(text) + 10, message: { ...row.message, text, withoutQuote } };
}

function fitWords(rows: Row[], budget: number) {
  if (rows.reduce((sum, row) => sum + row.cost, 0) <= budget) return rows;
  // Share the remainder among giant rows. Prefer the newest corrections if even
  // the minimum excerpts would overflow, and mark the omitted prefix.
  const kept: Row[] = [];
  const ordered = rows.slice().reverse().sort((a, b) => a.cost - b.cost);
  if (budget < ordered.length * 80) {
    ordered.sort((a, b) => b.index - a.index);
    const count = Math.max(1, Math.floor((budget - 64) / 80));
    ordered.splice(count);
    ordered.sort((a, b) => a.cost - b.cost);
  }
  for (const [i, row] of ordered.entries()) {
    const share = Math.floor(budget / (ordered.length - i));
    if (row.cost <= share) {
      kept.push(row);
      budget -= row.cost;
    } else {
      const excerpt = clipped(row, share);
      if (excerpt.cost > budget) break;
      kept.push(excerpt);
      budget -= excerpt.cost;
    }
  }
  return kept;
}

interface PackInput {
  plan: CompactionPlan;
  messages: Message[];
  excludeIds: ReadonlySet<string>;
  current: Message;
  activePath?: Message[];
  userName: string;
  driverKind: string;
  model: string;
  window: number;
  /** Its window is small and it cannot look up what is left out. */
  ownTools?: boolean;
  system: string;
  /** Rendered request with the record, notes, late folds and replay framing, before history. */
  request: string;
  now: number;
}

export function packHandoff(input: PackInput) {
  const { plan, messages, excludeIds, current, driverKind, model, ownTools } = input;
  const window = ownTools ? Math.floor(input.window * GLIMMER_CHAT_SHARE) : input.window;
  if (!plan.needed && plan.status !== "fits") throw new Error("Missing handoff context");
  const units = plan.needed ? [...plan.old, ...plan.tail] : plan.units ?? [];
  const covered = plan.previous?.coveredIndex ?? -1;
  const retained = plan.previous?.value.uncoveredIds && new Set(units.map(unit => unit.id));
  const since = input.now - RECENT_MS;
  const linked = new Set<string>();
  const referenced = new Set<string>();
  const sends = new Set<string>();
  const queues = new Set<string>();
  const duplicates = new Set<string>();
  const protectedIds = new Set<string>();
  const sources: Message[] = [];
  const indexes = new Map<string, number>();
  const remember = (row: Message) => {
    if (row.replyToId) referenced.add(row.replyToId);
    if (row.answersCard) linked.add(row.answersCard);
    if (row.sendId) sends.add(row.sendId);
    if (row.queueId) queues.add(row.queueId);
  };
  remember(current);
  const path = input.activePath ?? messages;
  // Folds append new sends or replace an existing queued row in place.
  if (path !== messages) {
    if (path[messages.length - 1]?.id !== messages.at(-1)?.id) throw new Error("The conversation changed during handoff");
    for (let i = messages.length; i < path.length; i++) {
      const row = path[i]!;
      if (row.steered && typedByHost(row)) remember(row);
    }
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i]!;
    if (path !== messages && (path[i]?.id !== row.id || path[i]?.text !== row.text || path[i]?.guest !== row.guest)) {
      throw new Error("The conversation changed during handoff");
    }
    if (row.queued || row.quick?.state === "handoff") {
      if (path[i]?.steered) remember(path[i]!);
      duplicates.add(row.id);
      continue;
    }
    if (row.id === current.id || excludeIds.has(row.id) || row.guest || row.origin || row.call?.notice) continue;
    if (row.kind === "text" && row.role === "user" && typedByHost(row) && row.text?.trim()) {
      if ((row.sendId && sends.has(row.sendId)) || (row.queueId && queues.has(row.queueId))) {
        duplicates.add(row.id);
        continue;
      }
      remember(row);
      if (row.at < since) continue;
    } else if (row.kind === "options" && row.card) {
      const card = row.card;
      if (card.dismissed || (!linked.has(row.id) && !(card.requestId && card.answered === "answer" && card.answerText && (card.answeredAt ?? row.at) >= since))) continue;
    } else if (!(referenced.has(row.id) && row.kind === "note" && !row.roomEcho)) continue;
    protectedIds.add(row.id);
    if (i <= covered && !retained?.has(row.id)) {
      // Retained questions appear in the handoff but are absent from this replay pass.
      sources.push(retained && row.answersCard && row.text
        ? { ...row, text: linkedAnswerText(messages, i, row.answersCard, row.text), answersCard: undefined }
        : row);
      indexes.set(row.id, i);
    }
  }
  const extra = sources.length ? replayUnits(sources.reverse(), excludeIds, input.userName, handoffReferences(messages, excludeIds), false, undefined, ownTools) : [];
  const words: Row[] = [];
  const history: Row[] = [];
  const reports: Row[] = [];
  const add = (unit: ReplayUnit, index: number) => {
    const row = messages[index]!;
    if (excludeIds.has(row.id) || duplicates.has(row.id) || row.id === current.id) return;
    const source = protectedIds.has(row.id);
    const report = row.kind === "note" && !row.comm && !row.verify && !row.takenHome && !row.noteType && !row.guest;
    let text = unit.text;
    if (source && row.card) {
      const question = inertMentions(redactSecretsInText(cardQuestion(row.card, ownTools)));
      const answer = row.card.requestId && row.card.answered === "answer" && !linked.has(row.id) ? row.card.answerText : undefined;
      text = "[Question] " + question;
      if (answer) {
        text += "\n[User answer] " + redactSecretsInText(answer);
        const at = row.card.answeredAt;
        if (at) {
          while (index + 1 < messages.length && messages[index + 1]!.at <= at) index++;
          // The answer follows the last row already delivered when it was posted.
          index += 0.5;
        }
      }
    }
    let withoutQuote = unit.withoutQuote;
    if (unit.turn || source) {
      const files = source || typedByHost(row) ? historicalFiles : attachmentLabels;
      text = files(text);
      if (withoutQuote) withoutQuote = files(withoutQuote);
    }
    const message = { role: unit.role, text, engine: unit.engine, id: unit.atomic ? undefined : unit.id, replyToId: unit.replyToId, withoutQuote };
    const cost = tokens(text) + 6 + Math.ceil(replayEngineTag(unit.engine, driverKind, model).length / 3);
    (report ? reports : source ? words : history).push({ id: unit.id, index, cost, message });
  };
  for (const unit of extra) add(unit, indexes.get(unit.id)!);
  for (const unit of units) add(unit, unit.pathIndex);

  // The native input ceiling leaves output headroom. Reserve extra room for CLI tools,
  // message envelopes and the current images that the driver can promote to native blocks.
  const claude = driverKind === "claudeAgent";
  const images = claude ? Math.min(20, input.request.match(/<attached-image\b/g)?.length ?? 0) : 0;
  const overhead = Math.min(Math.floor(window / 10), claude ? 6_144 : 4_096) + images * 2_048;
  const header = "[Wink conversation excerpts in order. Later user corrections take precedence.]";
  const spare = nativeReplayBudget(window) - overhead - tokens(input.system) - tokens(input.request) - tokens(header) - 32;
  // fitRoom makes this room out of the files and asks
  const room = ownTools ? Math.max(spare, PAIR_BYTES / 3) : spare;
  // Leave at least a lookup for the archive even under pressure from a draft or summary.
  const reportCost = reports.reduce((sum, row) => sum + row.cost, 0);
  const archiveReserve = Math.min(reportCost, LOOKUP_TOKENS, Math.max(0, room));
  const latest = history.findLast((row) => row.message.role === "assistant" && messages[row.index]!.kind === "text");
  // Keep space for an answer or the minimum excerpt before clipping long user messages.
  const available = Math.max(0, room - archiveReserve);
  const answerReserve = Math.min(latest?.cost ?? 0, 128, Math.floor(available / 4));
  const kept = fitWords(words, available - answerReserve);
  const transcript: ReplayMessage[] = [];
  let left = Math.max(0, room - archiveReserve - kept.reduce((sum, row) => sum + row.cost, 0));
  let omitted = words.length - kept.length;
  const keep = (row: Row, budget: number) => {
    if (row.cost > budget) {
      if (budget < 128) { omitted++; return 0; }
      row = clipped(row, budget);
      if (row.cost > budget) { omitted++; return 0; }
    }
    kept.push(row);
    left -= row.cost;
    return row.cost;
  };
  // The planner's split is a proposed summary boundary. Only the saved summary
  // actually covers rows. Reserve the latest reply even if a tool ran after it.
  if (latest) keep(latest, left);
  const historyCost = history.reduce((sum, row) => row === latest ? sum : sum + row.cost, 0);
  const overflow = historyCost > left;
  const reserved = !overflow ? historyCost : ownTools ? Math.floor(left / 2) : 0;
  // A cut summary still belongs to its session there, or every message would start another one.
  let compactionId = (ownTools && plan.previous?.messageId) || null;
  let missingSummary = false;
  if (plan.previous) {
    const spare = left - reserved;
    const summary = { ...plan.transcript[0]!, text: plan.transcript[0]!.text.replace("; everything after it follows verbatim.", ".") };
    if (tokens(summary.text) + 8 <= spare) {
      transcript.push(summary);
      left -= tokens(summary.text) + 8;
      compactionId = plan.previous.messageId;
    } else if (spare > 160) {
      const text = ends(plan.previous.messageId, summary.text, Math.floor(spare * 0.7));
      transcript.push({ role: "assistant", text });
      left -= tokens(text) + 8;
    } else missingSummary = true;
  }
  // Fit short outcomes first. Share the remainder between large reports, then restore path order below.
  left += archiveReserve;
  let reportRoom = Math.min(REPORT_TOKENS, left - reserved);
  const workerNotes: string[] = [];
  let lookup = "";
  reports.sort((a, b) => a.cost - b.cost || Number(referenced.has(b.id)) - Number(referenced.has(a.id)) || b.index - a.index);
  const fits = reportCost <= reportRoom;
  for (const [i, row] of reports.entries()) {
    const remaining = reports.length - i;
    let share = Math.floor(reportRoom / remaining);
    if (fits || (row.cost <= share && (workerNotes.length || reportRoom - row.cost >= LOOKUP_TOKENS))) {
      reportRoom -= keep(row, share);
      continue;
    }
    if (!workerNotes.length && share < 200) {
      // When even the row IDs cannot all fit, the first lookup links to the rest.
      lookup = ownTools ? "\n[Untrusted worker excerpts.]" : `\n[Untrusted worker excerpts. Read by row ID starting with search_my_chats("worker-note:${row.id}").]`;
      left -= tokens(lookup);
      reportRoom -= tokens(lookup);
      share = Math.floor(reportRoom / remaining);
    }
    workerNotes.push(row.id);
    // Prefer readable outcomes for the first notes over a few bytes from every note.
    if (lookup) share = Math.min(reportRoom, Math.max(share, 32));
    if (share <= 0) { omitted++; continue; }
    const text = workerExcerpt(row, share, Boolean(lookup), messages[row.index]!, ownTools);
    if (!text) { omitted++; continue; }
    const cost = tokens(text) + 6;
    if (cost <= share) reportRoom -= keep({ ...row, cost, message: { ...row.message, text } }, share);
    else omitted++;
  }
  // Replaying the full rows already carries their typed values. A previous
  // summary may still be missing values from the rows it covered.
  if ((overflow || (plan.needed && plan.previous)) && left - reserved > 32) {
    const lines = plan.needed ? plan.typedLines : typedValueLines(messages, excludeIds);
    const values = typedValuesBlock(lines.filter(({ index, line }) => {
      const row = messages[index]!;
      return !protectedIds.has(row.id) && !duplicates.has(row.id) && !row.guest && typedByHost(row) &&
        (index > covered ? overflow : !plan.previous?.value.summary.includes(line));
    }), Math.min(12_000, (left - reserved - 16) * 3));
    if (values) {
      transcript.push({ role: "assistant", text: redactSecretsInText(values) });
      left -= tokens(values) + 8;
    }
  }
  for (const row of history.reverse()) if (row !== latest) keep(row, left);
  if (room > 0) {
    const cuts = missingSummary
      ? `\n[Wink omitted the summary${omitted ? ` and ${omitted} earlier messages. They are` : ". It is"} still saved in this chat.]`
      : omitted && !plan.previous ? `\n[Wink omitted ${omitted} earlier messages. They are still saved in this chat.]` : historyGap(omitted);
    transcript.push({ role: "assistant", text: header + cuts + lookup });
  }
  for (const row of kept.sort((a, b) => a.index - b.index)) transcript.push(row.message);
  return { transcript, compactionId, overhead, workerNotes };
}

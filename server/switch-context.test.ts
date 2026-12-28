import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import { ATTACHMENTS_DIR } from "./attachments.ts";
import { clipText, estimateContextTokens, nativeReplayBudget, planCompaction, prepareModelContext } from "./context-compaction.ts";
import { PLAYBOOK_HOLD } from "./harness-playbook.ts";
import { heldSpawnNote } from "./held-spawns.ts";
import { redactSecretsInText } from "./redact.ts";
import { doneNote } from "./stopped-reply.ts";
import type { Message } from "./store.ts";
import { handoffContext, handoffRecord, handoffReferences, packHandoff } from "./switch-context.ts";
import { asksBlock } from "./task-asks.ts";
import { recordTaskInstruction, seedTaskResumePacket } from "./task-state-fold.ts";
import { assignTaskNextAction, normalize } from "./task-state.ts";
import { tidyNote } from "./tidy-note.ts";
import { buildResumeFallback, buildTurnContext, replayMessageText, REPLY_MARKER } from "./turn-context.ts";

const now = 10_000_000;
it("only replaces automatic fields for the exact instruction the new session gets", () => {
  const text = "Ship the printed report.\nInclude the updated appendix.";
  const packet = seedTaskResumePacket({ botId: "b", threadId: "t", text, messageId: "m", now, turnsAtWrite: 1 });
  const other = { ...packet, goal: "Keep the original", nextAction: "Wait for review", plan: [{ step: "Check the draft", status: "done" as const }] };
  expect(handoffRecord(packet, "m", text)).toMatchObject({ goal: "See current message", nextAction: "See current message", plan: [] });
  expect(handoffRecord(packet, "m", "Ship the printed report.")).toMatchObject({ goal: text, nextAction: "See current message", plan: [] });
  expect(handoffRecord(packet, "m", "A different message")).toBe(packet);
  expect(handoffRecord(packet, "earlier", text)).toBe(packet);
  expect(handoffRecord(other, "m", text)).toEqual(other);
  expect(packet.goal).toBe(text);
});

it("drops the current goal and step even when the bot kept a different next action", () => {
  const old = normalize(seedTaskResumePacket({ botId: "b", threadId: "t", text: "Review invoices.", messageId: "m1", now, turnsAtWrite: 1 }));
  assignTaskNextAction(old, "Check VAT with Alex.");
  old.updatedBy = "bot";
  const text = "Review the settlement form with the customer.";
  const packet = normalize(recordTaskInstruction(old, { text, messageId: "m2", now, turnsAtWrite: 2 }));
  expect(handoffRecord(packet, "m2", text)).toMatchObject({ goal: "See current message", nextAction: "Check VAT with Alex.", plan: [] });
  expect(packet.goal).toBe(text);
});

const boundary = now - 2 * 60 * 60_000;
const user = (id: string, text: string, extra: Partial<Message> = {}): Message =>
  ({ id, role: "user", kind: "text", text, at: now - 100, ...extra });
const current = user("current", "Continue the review.", { sendId: "current-send", at: now });
const saved = (last: Message, summary = "Retain the older decision.\n[summary trimmed to fit]"): Message => ({
  id: "saved", at: now - 1, kind: "compaction", role: "bot",
  compaction: { v: 1, summary, coveredThroughId: last.id, firstKeptId: null, contextWindow: 128_000, estimatedTokensBefore: 600, sourceMessageCount: 5 },
});

function input(rows: Message[], window = 128_000, request = current.text!) {
  const messages = [...rows, current];
  const excludeIds = new Set([current.id, "pending", "excluded"]);
  const plan = planCompaction({ messages, contextWindow: window, retainUnits: true, ownerHandoff: true, excludeIds, referenceMessages: handoffReferences(messages, excludeIds) });
  return { messages, current, excludeIds, plan, userName: "User", window, now, driverKind: "codex", model: "test", request, system: "Instructions" };
}

it.each([2, 120])("counts only the helper reports missing from a handoff with %i reports", (count) => {
  const first = user("first", "Take the shortcut.", { at: boundary - 1 });
  const notes = Array.from({ length: count }, (_, i) => user(`n${i}`, "Reviewing the trail. ".repeat(25), { role: "bot", kind: "note" }));
  const { transcript } = packHandoff(input([first, saved(first), ...notes, user("recent", "Use the long route.")], 4_096));
  const text = transcript.map((row) => row.text).join("\n");
  const missing = count - transcript.filter((row) => row.id?.startsWith("n")).length;
  expect(text).toContain("Use the long route.");
  expect(text.match(/left out \d+ earlier messages/g) ?? []).toEqual(missing ? [`left out ${missing} earlier messages`] : []);
});

it("counts a dropped summary separately from omitted messages", () => {
  const first = user("first", "Kickoff notes.", { at: boundary - 1 });
  const history = Array.from({ length: 75 }, (_, i) => [
    user(`u${i}`, "More details." + " Keep the layout calm and plain.".repeat(13)),
    user(`b${i}`, "Got it.", { role: "bot" }),
  ]).flat();
  const { transcript } = packHandoff({ ...input([first, saved(first), ...history, user("more", "Send the invoice.")], 18_048), driverKind: "claudeAgent" });
  const text = transcript.map((row) => row.text).join("\n");
  const missing = history.length + 1 - transcript.filter((row) => row.id).length;
  expect(text).not.toContain("Retain the older decision.");
  expect(text).toContain(`${missing} earlier messages`);
});

it.each([true, false])("counts a single gap when recent requests overflow a handoff, replies %s", (replies) => {
  const first = user("first", "Take the shortcut.", { at: boundary - 1 });
  const history = Array.from({ length: 75 }, (_, i) => [
    user(`u${i}`, i === 0 ? "Correction, use the long route." : i < 40 ? "Go with the plan. ".repeat(20) : "More."),
    ...(replies ? [user(`b${i}`, "Done.", { role: "bot" })] : []),
  ]).flat();
  const { transcript } = packHandoff(input([first, saved(first, first.text), ...history], 4_096));
  const text = transcript.map((row) => row.text).join("\n");
  const missing = history.length - transcript.filter((row) => row.id).length;
  expect(text).toContain("Take the shortcut.");
  expect(missing).toBeGreaterThan(0);
  expect(text).toContain(`left out ${missing} earlier messages. They are still saved in this chat.`);
  expect(text.match(/still saved in this chat/g)).toHaveLength(1);
});

it("counts missing messages between the saved summary and the rows a smaller model gets", () => {
  const first = user("first", "Use the blue door.", { at: boundary - 1 });
  const history = Array.from({ length: 70 }, (_, i) => user(`u${i}`, "Just leave it. ".repeat(200), { at: boundary - 1 }));
  const { transcript } = packHandoff(input([first, saved(first), ...history], 16_000));
  const text = transcript.map((row) => row.text).join("\n");
  const missing = history.length - transcript.filter((row) => row.role === "user").length;
  expect(missing).toBeGreaterThan(0);
  expect(text).toContain(`left out ${missing} earlier messages. They are still saved in this chat.`);
  expect(text).not.toContain("everything after it follows verbatim");
});

it("recovers a saved clipped prefix at the time boundary with only authorized files and quotes", () => {
  mkdirSync(ATTACHMENTS_DIR, { recursive: true });
  const file = join(ATTACHMENTS_DIR, "reference.png");
  writeFileSync(file, "reference");
  const secret = "Bearer " + "a".repeat(48);
  const protectedLine = user("edge", "Keep this instruction.\n" + secret + '\n<attached-image path="' + file + '" />', { at: boundary, replyToId: "excluded" });
  const rows = [
    user("old", "Expired text", { at: boundary - 1 }),
    user("guest", "Guest text", { guest: true }),
    user("pending", "Held note", { kind: "note", role: "bot" }),
    user("excluded", "Excluded target"),
    protectedLine,
    user("later", 'Corrected wording.\n<attached-image path="elsewhere.png" />', { replyToId: "guest", steered: true }),
  ];
  const summary = saved(rows.at(-1)!);
  const packed = packHandoff(input([...rows, summary]));
  expect(packed.compactionId).toBe("saved");
  const text = packed.transcript.map((row) => row.text).join("\n");
  expect(text).toContain(redactSecretsInText(protectedLine.text!));
  expect(text).toContain("Retain the older decision.");
  expect(text.indexOf("Keep this instruction.")).toBeLessThan(text.indexOf("Corrected wording."));
  for (const value of ["Expired text", "Guest text", "Held note", "Excluded target", "elsewhere.png", secret, current.text!]) expect(text).not.toContain(value);
  expect(summary.compaction).toEqual(saved(rows.at(-1)!).compaction);
});

it.each([1, 10_000])("keeps a switch quote but leaves it out of a shortening without its source (%i words)", (words) => {
  const order = user("order", "Send the folder.", { at: boundary - 1 });
  const reply = user("reply", 'Which? <attached-image path="gone.png" />' + " paper".repeat(words), { replyToId: order.id });
  const pack = (rows: Message[]) => packHandoff({ ...input(rows, 12_000), driverKind: "claudeAgent" }).transcript;
  const back = (transcript: ReturnType<typeof pack>) => tidyNote({ transcript, room: 10_000, summarized: false, driverKind: "claudeAgent", model: "test" }).join("\n");
  const quote = "[replying to User: “Send the folder.”]";
  const covered = pack([order, saved(order, "Cancelled."), reply]);
  expect(covered.at(-1)?.text).toContain(`${quote}\nWhich? [image]`);
  const text = back(covered);
  expect(text).toContain("[replying to an older line of User, left out here]\n  Which? [image]");
  expect(text).not.toContain("Send the folder.");
  expect(text.includes("Wink omitted reply")).toBe(words > 1);
  const visible = pack([{ ...order, at: now - 200 }, reply]);
  expect(visible.some((row) => row.text === order.text)).toBe(true);
  expect(back(visible)).toContain(quote);
});

it("orders an old question by answer time and links a posted answer exactly once", () => {
  const card = { title: "Review", subtitle: "Which layout?", requestId: "ask", options: [], answered: "answer",
    answerText: "Keep  the spacing.\n" + "detail ".repeat(50) + "Use one column.", answeredAt: now - 40 };
  const rows = [
    user("card", "", { kind: "options", role: "bot", at: boundary - 1, card }),
    user("open", "", { kind: "options", role: "bot", at: boundary - 1,
      card: { title: "Preview", subtitle: "Which border?", options: [], askUser: true, answered: "Dotted." } }),
    user("first", "Try two columns.", { at: now - 60 }),
    user("posted", "Dotted.", { at: now - 20, answersCard: "open" }),
  ];
  const { transcript } = packHandoff(input([...rows, saved(rows.at(-1)!)]));
  const text = transcript.map((row) => row.text).join("\n");
  for (const phrase of [card.subtitle, card.answerText, "Which border?", "Dotted."]) expect(text.split(phrase)).toHaveLength(2);
  expect(text.indexOf("Try two columns.")).toBeLessThan(text.indexOf(card.answerText));
  expect(text.indexOf(card.answerText)).toBeLessThan(text.indexOf("Dotted."));
});

it("excludes folded and current identities while keeping independent identical sends", () => {
  const rows = [user("copy", "Continue the review.", { sendId: "current-send" }),
    user("queued", "Later correction", { queueId: "q", queued: true }),
    user("one", "Again"), user("two", "Again")];
  const data = input(rows);
  const activePath = [...data.messages, user("fold", "Later correction", { queueId: "q", steered: true })];
  const { transcript } = packHandoff({ ...data, activePath });
  expect(transcript.filter((row) => row.role === "user").map((row) => row.text)).toEqual(["Again", "Again"]);
  expect(() => packHandoff({ ...data, activePath: [user("branch", "New branch")] })).toThrow(/changed/);
});

it("charges live notes once in the rendered request and keeps clipped history within budget", () => {
  const data = input([user("large", "text ".repeat(20000))], 12_000, "[pane worker] " + "z".repeat(6_000));
  const { transcript, overhead } = packHandoff(data);
  expect(estimateContextTokens([...transcript, { text: data.system }, { text: data.request }]) + overhead).toBeLessThanOrEqual(nativeReplayBudget(data.window));
});

it("bounds a giant UTF-8 row around its omitted byte range and keeps a short correction intact", () => {
  const raw = "Start here.\n" + "리뷰🍃".repeat(8_000) + "\nKeep the bottom control.";
  const correction = "Actually, keep both.";
  const data = input([user("large", raw), user("short", correction)], 12_000, "late ".repeat(900));
  const { transcript, overhead } = packHandoff({ ...data, driverKind: "claudeAgent", request: data.request + '<attached-image path="new.png" />' });
  const excerpt = transcript.find((row) => row.text.startsWith("Start here."))!.text;
  const marker = /\n\[Wink omitted large UTF-8 bytes \[(\d+), (\d+)\)\]\n/.exec(excerpt)!;
  expect(excerpt.endsWith("Keep the bottom control.")).toBe(true);
  expect(excerpt.replace(marker[0], Buffer.from(raw).toString("utf8", Number(marker[1]), Number(marker[2])))).toBe(raw);
  expect(transcript.at(-1)?.text).toBe(correction);
  expect(estimateContextTokens([...transcript, { text: data.system }, { text: data.request }]) + overhead).toBeLessThan(nativeReplayBudget(data.window));
});

it("defers extracting values from fitting rows until a late send forces a cut", () => {
  const rows = [user("decision", "Keep release number 7254.", { at: boundary - 2 }),
    ...Array.from({ length: 65 }, (_, i) => user(String(i), "Please check the placement on this example.", { at: boundary - 1 }))];
  const data = input(rows, 6_000);
  expect(planCompaction({ messages: data.messages, contextWindow: data.window, excludeIds: data.excludeIds }).needed).toBe(true);
  expect(data.plan.needed).toBe(false);
  const replay = (request: string) => packHandoff({ ...data, request }).transcript.map((row) => row.text).join("\n");
  expect(replay(current.text!).split("7254")).toHaveLength(2);
  const late = replay("Late input. ".repeat(800));
  expect(late).toContain("[Wink omitted");
  expect(late).toContain("7254");
});

it("preserves the latest answer after a giant user message", () => {
  const answer = "Keep this result.";
  const data = input([user("large", "리뷰🍃".repeat(10_000)), user("answer", answer, { role: "bot" })], 8_000);
  const { transcript, overhead } = packHandoff(data);
  expect(transcript.some((row) => row.text.includes("[Wink omitted large UTF-8 bytes"))).toBe(true);
  expect(transcript.at(-1)?.text).toBe(answer);
  expect(estimateContextTokens([...transcript, { text: data.system }, { text: data.request }]) + overhead).toBeLessThan(nativeReplayBudget(data.window));
});

it.each([900, 3_000])("prioritizes the latest reply and marks real cuts under pressure (%i lines)", (lines) => {
  const earlier = user("old", "Earlier instructions.", { at: boundary - 1 });
  const draft = "First line. " + "리뷰🍃".repeat(lines) + " Last line.";
  const data = input([earlier, saved(earlier, "Earlier notes. ".repeat(650)),
    user("request", "Write the draft."), user("draft", draft, { role: "bot" }),
    user("tool", "", { role: "bot", kind: "activity", tool: { name: "Read", ok: true } }),
    user("note", "[pane check] " + "Report. ".repeat(800), { role: "bot", kind: "note" }),
  ], 6_000, "Revise. ".repeat(100));
  const { transcript, overhead, compactionId } = packHandoff(data);
  const text = transcript.map((row) => row.text).join("\n");
  expect(text).toContain("Write the draft.");
  expect(text).toContain("[Wink omitted");
  expect(compactionId).toBeNull();
  if (lines === 900) expect(text).toContain(draft);
  else {
    expect(text).toMatch(/First line\. .*\n\[Wink omitted draft UTF-8 bytes .*\n.* Last line\./);
    expect(text).not.toContain("�");
  }
  expect(estimateContextTokens([...transcript, { text: data.system }, { text: data.request }]) + overhead).toBeLessThan(nativeReplayBudget(data.window));
});

it("shares one projection across inline, native, unsupported injection and failed resume", () => {
  const row = user("source", "Keep the last correction.");
  const data = input([row, saved(row)]);
  const { transcript } = packHandoff(data);
  const base = { text: current.text!, transcript, handoff: true, fresh: true, rewound: false, replaysNatively: false };
  const inline = buildTurnContext(base);
  const native = buildTurnContext({ ...base, nativeReplay: true });
  expect(native.turnText).toBe(inline.turnText);
  expect(native.nativeReplayPrefix).toContain(row.text);
  expect(native.turnText.slice(native.nativeReplayPrefix!.length)).toBe(REPLY_MARKER + "\n\n" + current.text);
  const direct = buildTurnContext({ ...base, replaysNatively: true });
  for (const text of [inline.turnText, buildResumeFallback(base), [...transcript.map((item) => replayMessageText(item, "other")), direct.turnText].join("\n")]) {
    for (const phrase of [row.text!, current.text!]) expect(text.split(phrase)).toHaveLength(2);
  }
});

it("reads a previous engine's saved fallback without its tool labels and orders", () => {
  const row = user("u", "Check the crates");
  const earlier = now - 4 * 86_400_000;
  const asks = asksBlock([
    { id: "A1", ask: "Please send the photo.", status: "open", shown: 0, at: earlier, changedAt: earlier },
    { id: "A2", ask: "Which file?", kind: "question", status: "waiting-for-user", at: now, changedAt: now },
  ], now);
  const summary = [
    "Model summary unavailable; full transcript retained by Wink.",
    "[Durable task record]", asks,
    "[User requests in this segment]", ...doneNote(["post_to_group (Garden)"]),
    "[Latest answers and pane notes in this segment]", heldSpawnNote(PLAYBOOK_HOLD),
    "[Completed tool outcomes]", "[2 tool calls: board_search 1, Bash 1; failed: board_search 1]",
  ].join("\n");
  const stored = saved(row, summary);
  const plan = planCompaction({ messages: [row, stored], contextWindow: 16_384, ownTools: true, unsaved: true });
  if (!("transcript" in plan)) throw new Error(plan.status);
  const text = plan.transcript[0]!.text;
  expect(text).toContain("Please send the photo.");
  expect(text).toContain("Bash 1");
  expect(text).toContain("Garden");
  expect(text).not.toMatch(/update_task_state|close each by ID|board_search|post_to_group|terminal_spawn|terminal_playbook|needs verdict|build, park or close|close moot/);
  expect(stored.compaction).toEqual(saved(row, summary).compaction);
});

it("keeps an approval decision and the person's quoted tool example in the right places", () => {
  const question = 'Allow the terminal MCP server to run tool "terminal_spawn"?';
  const example = "What does [1 tool call: board_search 1] mean in this report?";
  const row = user("u", "Check it");
  const summary = [
    "Model summary unavailable; full transcript retained by Wink.",
    "[Durable task record]", "Evidence: 1 total; tool: m1 (mcp__agents__list_bots)", "Blockers: 1 total; " + question,
    "- A1 open: " + example, "[User requests in this segment]", "[Approval card] " + question,
  ].join("\n");
  const approval: Message = { id: "decision", at: now, role: "bot", kind: "options", card: {
    title: "Approval needed", subtitle: question, tool: "terminal_spawn", requestId: "r", options: ["Allow", "Deny"], answered: "deny",
  } };
  const plan = planCompaction({ messages: [row, saved(row, summary), approval], contextWindow: 16_384, ownTools: true, unsaved: true });
  if (!("transcript" in plan)) throw new Error(plan.status);
  const text = plan.transcript.map(row => row.text).join("\n");
  expect(text).toContain("[answered: deny]");
  expect.soft(text).toContain(example);
  expect.soft(text).not.toMatch(/terminal_spawn|list_bots/);
});

it("preserves a person's words even when an earlier ask quotes a tool failure", () => {
  const row = user("u", "Check it");
  const ask = "Your terminal_spawn failed twice.";
  const summary = "Model summary unavailable; full transcript retained by Wink.\n[Durable task record]\n- A1 open: " + ask;
  const plan = planCompaction({ messages: [row, saved(row, summary)], contextWindow: 16_384, ownTools: true, unsaved: true });
  if (!("transcript" in plan)) throw new Error(plan.status);
  expect(plan.transcript[0]!.text).toContain(ask);
});

it("reads generated evidence and blockers when a model used the same headings as a task record", () => {
  const row = user("u", "Check it");
  const summary = "Evidence: board_search found an earlier report.\nBlockers: post_to_group unavailable.";
  const plan = planCompaction({ messages: [row, saved(row, summary)], contextWindow: 16_384, ownTools: true, unsaved: true });
  if (!("transcript" in plan)) throw new Error(plan.status);
  const text = plan.transcript[0]!.text;
  expect(text).toContain("found an earlier report.");
  expect(text).toContain("unavailable.");
  expect(text).not.toMatch(/board_search|post_to_group/);
});

it("leaves a quoted count in the user's request and file names in a summary intact", () => {
  const row = user("u", "Check it");
  const question = "What does [1 tool call: board_search 1] mean?";
  const files = "src/status.ts and react/index.js";
  const summary = [
    "[Summary part, up to 2026-10-01T10:00+09:00]", "The report lists " + files + ".",
    "[Summary part, 2026-10-02T11:00+09:00 to 2026-10-02T12:00+09:00]",
    "[User requests in this segment]", question,
    "[Completed tool outcomes]", "[1 tool call: board_search 1]",
  ].join("\n");
  const plan = planCompaction({ messages: [row, saved(row, summary)], contextWindow: 16_384, ownTools: true, unsaved: true });
  if (!("transcript" in plan)) throw new Error(plan.status);
  const text = plan.transcript[0]!.text;
  expect.soft(text).toContain(files);
  expect.soft(text).toContain(question);
  expect.soft(text).toContain("[1 tool call: other 1]");
});

it("tells pairs of tools in an old summary from paths containing a tool name", () => {
  const row = user("u", "Check it");
  const files = "scripts/board_search.ts and src/terminal_spawn/index.js";
  const summary = "The assistant used ask_bot/delegate_bot and board_search/post_to_group. Check " + files + ".";
  const plan = planCompaction({ messages: [row, saved(row, summary)], contextWindow: 16_384, ownTools: true, unsaved: true });
  if (!("transcript" in plan)) throw new Error(plan.status);
  const text = plan.transcript[0]!.text;
  expect(text).toContain(files);
  expect(text.replace(files, "")).not.toMatch(/ask_bot|delegate_bot|board_search|post_to_group/);
});

it("reads a model summary after a fallback without changing what the person typed", () => {
  const row = user("u", "Check it");
  const summary = [
    "[Summary part, up to 2026-10-01T10:00+09:00]", "[Durable task record]", "[User requests in this segment]",
    "Can board_search find that report?", "",
    "[Summary part, 2026-10-02T11:00+09:00 to 2026-10-02T12:00+09:00]",
    "The assistant used board_search and post_to_group to send the report.",
  ].join("\n");
  const plan = planCompaction({ messages: [row, saved(row, summary)], contextWindow: 16_384, ownTools: true, unsaved: true });
  if (!("transcript" in plan)) throw new Error(plan.status);
  const text = plan.transcript[0]!.text;
  expect(text).toContain("Can board_search find that report?");
  expect(text).toContain("to send the report.");
  expect(text.match(/board_search|post_to_group/g)).toEqual(["board_search"]);
});

it("uses the same wording when shortening a fallback returns to the last model summary", async () => {
  const first = user("u0", "Send it.");
  const next = user("u1", "Check it.");
  const good = { ...saved(first, "The assistant used board_search, then post_to_group to send the report."), id: "good" };
  const before = structuredClone(good);
  const fallback = saved(next, "Model summary unavailable; full transcript retained by Wink.\n[Durable task record]");
  const messages = [first, good, next, fallback, ...Array.from({ length: 62 }, (_, i) => user("q" + i, "Anything else?"))];
  const result = await prepareModelContext({ messages, taskRecordText: "Check it.", contextWindow: 16_384, ownTools: true, unsaved: true, preserveSummary: true });
  if (result.status !== "ready") throw new Error(result.status);
  const text = result.transcript[0]!.text;
  expect(text).toContain("to send the report.");
  expect(text).not.toMatch(/board_search|post_to_group/);
  expect(good).toEqual(before);
});

it("distinguishes a named device tool in a model summary from the person's work", () => {
  const row = user("u", "Check it");
  const summary = "The tap tool, the click tool and the screenshot tool failed. The screen is unchanged.";
  const plan = planCompaction({ messages: [row, saved(row, summary)], contextWindow: 16_384, ownTools: true, unsaved: true });
  if (!("transcript" in plan)) throw new Error(plan.status);
  const text = plan.transcript[0]!.text;
  expect(text).toContain("failed. The screen is unchanged.");
  expect(text).not.toMatch(/tap|click|screenshot/);
});

it("keeps device actions together even when the model named a list of tools", () => {
  const row = user("u", "Check it");
  const summary = "The assistant called two tools, tap and swipe, then used scroll and press to find the pier.";
  const plan = planCompaction({ messages: [row, saved(row, summary)], contextWindow: 16_384, ownTools: true, unsaved: true });
  if (!("transcript" in plan)) throw new Error(plan.status);
  const text = plan.transcript[0]!.text;
  expect(text).toContain("to find the pier.");
  expect(text).not.toMatch(/tap|swipe|scroll|press/);
});

it("keeps the outcome of an older model's summary without offering its tools", () => {
  const row = user("u", "Check it");
  const summary = "The assistant used board_search to find the Garden thread. post_to_group failed, so the report still needs sending.";
  const plan = planCompaction({ messages: [row, saved(row, summary)], contextWindow: 16_384, ownTools: true, unsaved: true });
  if (!("transcript" in plan)) throw new Error(plan.status);
  const text = plan.transcript[0]!.text;
  expect(text).toContain("the report still needs sending.");
  expect(text).not.toMatch(/board_search|post_to_group/);
});

it("keeps tool counts and quoted outcomes in clipped or nested fallback lines", () => {
  const row = user("u", "Check the crates");
  const report = 'task abcd1234 -> @Mary: "[DONE] review 3, stage 2 complete"';
  const summary = [
    "Model summary unavailable; full transcript retained by Wink.",
    clipText(heldSpawnNote(PLAYBOOK_HOLD), 85),
    clipText(`[25 tool calls: board_search 1, post_to_group 1, ${"Read 1, ".repeat(23)}]`, 42),
    `[2 tool calls: delegate_bot 1 (${report}), board_search 1]`,
  ].join("\n");
  expect(summary).toContain("Call terminal_playbook");
  expect(summary).toContain("post_to_group 1");
  const plan = planCompaction({ messages: [row, saved(row, summary)], contextWindow: 16_384, ownTools: true, unsaved: true });
  if (!("transcript" in plan)) throw new Error(plan.status);
  const text = plan.transcript[0]!.text;
  expect.soft(text).toContain(report);
  expect.soft(text).toContain("25 tool calls");
  expect.soft(text).not.toMatch(/board_search|post_to_group|delegate_bot|terminal_spawn|terminal_playbook/);
});

it("keeps an edit's result when recovering the original words from before a summary", () => {
  const row = user("edited", "Check this instead", { doneBefore: ["ask_bot (Kay), answered: seven"] });
  const { transcript } = packHandoff({ ...input([row, saved(row)]), ownTools: true });
  const text = transcript.map(row => row.text).join("\n");
  expect(text).toContain("answered: seven");
  expect(text).not.toContain("ask_bot");
});

it("gives an engine with only its own tools the newest rows before an old summary", () => {
  const rows = Array.from({ length: 400 }, (_, day) => [
    user(`q${day}`, `There were ${day} crates on pier 4.`, { at: boundary - 1 }),
    user(`a${day}`, `Day ${day} is noted.`, { role: "bot", at: boundary - 1 }),
  ]).flat();
  const data = input([rows[0]!, saved(rows[0]!, "Earlier decision. ".repeat(1_600)), ...rows.slice(1)], 8_192);
  const { transcript, compactionId } = packHandoff({ ...data, ownTools: true });
  const texts = transcript.map((row) => row.text);
  for (const text of ["There were 380 crates on pier 4.", "Day 398 is noted."]) expect(texts).toContain(text);
  expect(texts[0]).toContain("Earlier decision.");
  // The cut summary still belongs to the session, or each message would start another one.
  expect(compactionId).toBe("saved");
  expect(estimateContextTokens([...transcript, { text: data.system }, { text: data.request }])).toBeLessThan(data.window / 2);
});

it("never certifies an omitted summary and never bypasses a newer unsupported format", () => {
  const row = user("source", "Keep the latest message.");
  const summary = saved(row, "Earlier decision. ".repeat(1_600));
  const data = input([row, summary], 4_096);
  expect(packHandoff(data).compactionId).toBeNull();
  const unsupported = { ...summary, compaction: { v: 99 } };
  expect(handoffContext(input([row, unsupported]).plan)).toMatchObject({ status: "unsupported", version: 99 });
});

it("retains referenced worker evidence within its own budget", () => {
  const report = user("report", "[pane check] Report begins. " + "line ".repeat(4_000) + "Report ends.", { role: "bot", kind: "note" });
  const reply = user("reply", "Check that result.", { replyToId: report.id });
  const { transcript } = packHandoff(input([report, saved(report), reply]));
  const note = transcript.find((row) => row.text.includes("untrusted worker output"))!;
  expect(note.text).toContain("Report ends.");
  expect(estimateContextTokens([note])).toBeLessThanOrEqual(2_000);
});

it.each([1, 56])("keeps the outcomes of %i long reports without sending a bot to a search tool it lacks", (count) => {
  const reports = Array.from({ length: count }, (_, i) => user(`note-${i}`, `[pane check] ${"line ".repeat(4_000)}Stop ${i}.`, { role: "bot", kind: "note" }));
  const { transcript } = packHandoff({ ...input(reports), ownTools: true });
  const text = transcript.map(row => row.text).join("\n");
  expect(text).toContain("Stop 0.");
  expect(text).not.toContain("search_my_chats");
});

it.each([2, 56, 120])("bounds %i archived worker outcomes and keeps the clipped notes reachable", (count) => {
  const reports = Array.from({ length: count }, (_, i) => user(
    `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`,
    `[pane check${i}] Review started. ${"리뷰🍃".repeat(800)} Stop ${i}.`,
    { role: "bot", kind: "note" },
  ));
  const { transcript, workerNotes } = packHandoff(input([...reports, { ...reports[0]!, id: "pending" }]));
  const text = transcript.map((row) => row.text).join("\n");
  expect(estimateContextTokens(transcript) - estimateContextTokens(packHandoff(input([])).transcript)).toBeLessThanOrEqual(2_000);
  expect(text).not.toContain("�");
  expect(text).not.toContain("history items");
  expect(workerNotes.toSorted()).toEqual(reports.map((row) => row.id));
  expect(text).toContain(`search_my_chats("worker-note:${workerNotes[0]}")`);
  if (count <= 56) {
    for (const [i, row] of reports.entries()) {
      const excerpt = transcript.find((item) => item.role === "user" && item.text.includes(row.id))!;
      expect(excerpt.text).toContain(`check${i}`);
      expect(excerpt.text).toContain(`Stop ${i}.`);
    }
  }
});

it("keeps the named worker's plain outcome when only a short excerpt fits", () => {
  const reports = Array.from({ length: 20 }, (_, i) => user(`report-${i}`,
    `[pane abcdef12] [release-${i}] from Review (bot): BLOCKED release sha=abc\nPlain: Halt release.\n${"Checked. ".repeat(800)}`,
    { role: "bot", kind: "note" }));
  const { transcript } = packHandoff(input(reports));
  for (const [i, row] of reports.entries()) {
    expect(transcript.some((item) => item.text.includes(`[release-${i} ${row.id}] …Halt release.`))).toBe(true);
  }
});

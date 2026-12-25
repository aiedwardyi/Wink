import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import { ATTACHMENTS_DIR } from "./attachments.ts";
import { estimateContextTokens, nativeReplayBudget, planCompaction } from "./context-compaction.ts";
import { redactSecretsInText } from "./redact.ts";
import type { Message } from "./store.ts";
import { handoffContext, handoffReferences, packHandoff } from "./switch-context.ts";
import { tidyNote } from "./tidy-note.ts";
import { buildResumeFallback, buildTurnContext, replayMessageText, REPLY_MARKER } from "./turn-context.ts";

const now = 10_000_000;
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

import { describe, expect, it } from "vitest";

import type { RuntimeEvent } from "./contracts.ts";
import { Store, type Message } from "./store.ts";
import { planCompaction } from "./context-compaction.ts";
import { doneForTurn, doneNote, doneSteps, stoppedAtLine, stoppedReplies, stoppedRepliesSinceLastUserTurn, turnEndRow, turnEndStamp, type GroupTurn, type SettledReply, type StoppedRow } from "./stopped-reply.ts";

const event = (turnId: string, patch: Record<string, unknown>) => ({
  provider: "claudeAgent", eventId: crypto.randomUUID(), createdAt: new Date().toISOString(), threadId: "t1", turnId, ...patch,
}) as RuntimeEvent;
const delta = (turnId: string, text: string) => event(turnId, { type: "content.delta", streamKind: "assistant_text", delta: text });
const done = (turnId: string, ok: boolean) => event(turnId, { type: "turn.completed", ok });

function rig() {
  const saved: Array<{ threadId: string; text?: string; engine?: string }> = [];
  const tracker = stoppedReplies((threadId, row) => saved.push({ threadId, ...row }));
  const feed = (e: RuntimeEvent) => tracker.observe(e, () => (e.type === "turn.completed" && !e.ok ? "failed" : undefined));
  return { saved, feed };
}

describe("stoppedReplies", () => {
  it("keeps the open reply once when the driver closes without a final event", () => {
    const saved: StoppedRow[] = [];
    const replies = stoppedReplies((_thread, row) => saved.push(row));
    replies.observe(delta("a", "The sky is"), () => undefined);
    replies.close();
    replies.observe(done("a", false), () => "failed");
    expect(saved).toEqual([{ text: "The sky is", engine: "claudeAgent", replyTurnId: "a" }]);
  });

  it.each([false, true])("saves only the current stopped reply with the first item completed = %s", completed => {
    const store = new Store(() => ({ instanceId: "stub", model: "sample" }));
    const { threadId } = store.createBot({ name: "River" }, { seedMessages: false });
    const tracker = stoppedReplies((id, row) => store.appendMessage(id, { role: "bot", kind: "text", ...row, stopped: true }));
    const emit = (fields: object) => tracker.observe({
      eventId: crypto.randomUUID(), createdAt: new Date().toISOString(), provider: "codex", threadId, turnId: "one", ...fields,
    } as RuntimeEvent, () => "cancelled");
    const write = (itemId: string, text: string) => emit({ type: "content.delta", streamKind: "assistant_text", itemId, delta: text });
    store.appendMessage(threadId, { role: "user", kind: "text", text: "Choose a color" });
    emit({ type: "turn.started" });
    write("original", "Blue");
    store.appendMessage(threadId, { role: "user", kind: "text", text: "Choose a warm tone", steered: true });
    if (completed) emit({ type: "item.completed", itemType: "assistant_text", itemId: "original", text: "Blue" });
    write("replacement", "Or");
    write("replacement", "ange");
    emit({ type: "turn.completed", ok: false });
    const rows = store.activePath(threadId);
    const resume = stoppedRepliesSinceLastUserTurn(rows, new Set()).join(" ");
    expect({ saved: rows.filter(row => row.stopped).map(row => row.text), resumed: resume.split("\n").at(-1) }).toEqual({ saved: ["Orange"], resumed: "Orange" });
  });

  it.each(["is stopped", "ends by itself"])("keeps a line sent while the answer was written below it when the answer %s", async (how) => {
    const client = "../src/lib/send-accept.ts";
    const { chatSendOrder }: { chatSendOrder(rows: Message[]): { messages: Message[] } } = await import(client);
    const store = new Store(() => ({ instanceId: "stub", model: "sample" }));
    const { threadId } = store.createBot({ name: "River" }, { seedMessages: false });
    const tracker = stoppedReplies((id, row) => store.appendMessage(id, { role: "bot", kind: "text", ...row, stopped: true }));
    const asked = store.appendMessage(threadId, { role: "user", kind: "text", text: "Tell me about pears", sendId: "s1", sendSeq: 1, sentAfterId: null });
    tracker.observe(event("one", { threadId, type: "content.delta", streamKind: "assistant_text", delta: "Pears are" }), () => undefined);
    const more = store.appendMessage(threadId, { role: "user", kind: "text", text: "And apples", steered: true, sendId: "s2", sendSeq: 2, sentAfterId: `stream:one:${asked.id}` });
    if (how === "is stopped") tracker.observe(event("one", { threadId, type: "turn.completed", ok: false }), () => "cancelled");
    else store.appendMessage(threadId, { role: "bot", kind: "text", text: "Pears are", replyTurnId: "one" });
    expect(chatSendOrder(store.activePath(threadId)).messages.map((row) => row.text)).toEqual([asked.text, "Pears are", more.text]);
  });

  it("saves only the new words when a restarted answer is stopped", () => {
    const saved: (string | undefined)[] = [];
    const replies = stoppedReplies((_thread, row) => { saved.push(row.text); });
    for (const [itemId, delta] of [["a", "Apple "], ["a", "Ban"], ["b", "Pear "], ["b", "Plum"]]) {
      replies.observe(event("turn", { type: "content.delta", streamKind: "assistant_text", itemId, delta }), () => undefined);
    }
    replies.observe(done("turn", false), () => "cancelled");
    expect(saved).toEqual(["Pear Plum"]);
  });

  it.each([["goes on", " grows", ["Maple grows"]], ["stays there", "", []]])("saves a message its line cut whole when it %s and the turn stops", (_how, more, expected) => {
    const { saved, feed } = rig();
    const write = (text: string) => feed(event("a", { type: "content.delta", streamKind: "assistant_text", itemId: "one", delta: text }));
    write("Maple");
    feed(event("a", { type: "item.completed", itemType: "assistant_text", itemId: "one", text: "Maple", beforeLine: true }));
    if (more) write(more);
    feed(done("a", false));
    expect(saved.map((row) => row.text)).toEqual(expected);
  });

  it.each([
    ["ends well", "", true, []],
    ["goes on after it", " One more look.", true, ["Nothing new. One more look."]],
    ["is cut", "", false, ["Nothing new."]],
  ])("a turn that chose no reply after its words and %s", (_how, more, ok, expected) => {
    const { saved, feed } = rig();
    feed(delta("a", "Nothing new."));
    feed(event("a", { type: "item.started", itemType: "tool", itemId: "quiet", title: "mcp__agents__no_reply_needed" }));
    feed(event("a", { type: "item.completed", itemType: "tool", itemId: "quiet", ok: true }));
    if (more) feed(delta("a", more));
    feed(done("a", ok));
    expect(saved.map((row) => row.text)).toEqual(expected);
  });

  it("saves the streamed words when the turn ends early", () => {
    const { saved, feed } = rig();
    feed(delta("a", "Half of "));
    feed(delta("a", "the answer"));
    feed(event("a", { type: "content.delta", streamKind: "reasoning_text", delta: "thinking" }));
    feed(done("a", false));
    expect(saved).toEqual([{ threadId: "t1", text: "Half of the answer", engine: "claudeAgent", replyTurnId: "a" }]);
  });

  it("saves nothing when nothing streamed", () => {
    const { saved, feed } = rig();
    feed(delta("a", "  "));
    feed(done("a", false));
    expect(saved).toEqual([]);
  });

  it("saves nothing once the block completed", () => {
    const { saved, feed } = rig();
    feed(delta("a", "Whole answer"));
    feed(event("a", { type: "item.completed", itemType: "assistant_text", text: "Whole answer" }));
    feed(done("a", false));
    expect(saved).toEqual([]);
  });

  it("keeps the last words once when the turn succeeds without finishing the message", () => {
    const { saved, feed } = rig();
    feed(delta("b", "Maple"));
    feed(done("b", true));
    feed(done("b", true));
    expect(saved).toMatchObject([{ text: "Maple", replyTurnId: "b", unfinished: true }]);
    expect(saved[0]).not.toHaveProperty("stopped");
  });

  it("keeps the replacement turn's block when the stopped turn settles late", () => {
    const { saved, feed } = rig();
    feed(delta("a", "old"));
    feed(delta("b", "new"));
    feed(done("a", false));
    feed(done("b", false));
    expect(saved.map((row) => row.text)).toEqual(["new"]);
  });
});

describe("a group turn's stopped row", () => {
  const pixel = { botId: "pixel", name: "Pixel", color: "blue" };
  const cut = (turn: GroupTurn, end: "failed" | "cancelled") => {
    const saved: StoppedRow[] = [];
    const tracker = stoppedReplies((_threadId, row) => saved.push(row), () => turn);
    tracker.observe(delta("a", "Half of the outline"), () => undefined);
    tracker.observe(done("a", false), () => end);
    return saved;
  };

  it("takes its bot, its line and how it ended from the turn", () => {
    expect(cut({ from: pixel, turnLineId: "m1", ask: false }, "cancelled")).toEqual([{ text: "Half of the outline", engine: "claudeAgent", replyTurnId: "a", from: pixel, turnLineId: "m1", askEnd: "cancelled" }]);
    expect(cut({ from: pixel, turnLineId: "m1", ask: false }, "failed")[0]).toMatchObject({ turnLineId: "m1", askEnd: "failed" });
  });

  it("of an ask takes no line or end: the ask's own end row ends it", () => {
    expect(cut({ from: pixel, turnLineId: "m1", ask: true }, "cancelled")).toEqual([{ text: "Half of the outline", engine: "claudeAgent", replyTurnId: "a", from: pixel }]);
  });

  it("takes a turn, never a bare speaker", () => {
    // @ts-expect-error a speaker with no turn line can't name a stopped row's bot
    stoppedReplies(() => {}, () => pixel);
  });
});

describe("turnEndRow", () => {
  const pixel = { botId: "pixel", name: "Pixel", color: "blue" };
  const turn: GroupTurn = { from: pixel, turnLineId: "m1", ask: false };
  const row = (id: string, patch: Partial<Message>): Message => ({ id, role: "bot", kind: "text", at: 1, from: pixel, turnLineId: "m1", ...patch });

  it("is the turn's last words, not its first line before a tool call", () => {
    const rows = [row("r1", { text: "Let me look at the files first." }), row("a1", { kind: "activity", tool: { name: "Read", ok: true } }), row("r2", { text: "Here is the plan: three steps." })];
    expect(turnEndRow(rows, turn)?.id).toBe("r2");
    expect(turnEndRow([...rows, row("s1", { text: "Half", stopped: true, askEnd: "cancelled" })], turn)?.id).toBe("s1");
  });

  it("is the answer, not a working note after it, and the last note of a turn without one", () => {
    const rows = [row("n1", { text: "Looking.", replySource: "commentary" }), row("r1", { text: "Done.", replySource: "final_answer" }), row("n2", { text: "Tidying.", replySource: "commentary" })];
    expect(turnEndRow(rows, turn)?.id).toBe("r1");
    expect(turnEndRow([rows[0]!, rows[2]!], turn)?.id).toBe("n2");
  });

  it("skips other bots, other lines, hidden notes and blank rows, and falls back to a picture", () => {
    const rows = [
      row("p1", { kind: "screen" }),
      row("q1", { text: "quick", quick: { state: "answer" } }),
      row("n1", { text: "note", summarized: true }),
      row("b1", { text: "  " }),
      row("o1", { text: "other", from: { botId: "mochi", name: "Mochi", color: "red" } }),
      row("l1", { text: "older", turnLineId: "m0" }),
    ];
    expect(turnEndRow(rows, turn)?.id).toBe("p1");
    expect(turnEndRow(rows.slice(1), turn)).toBeUndefined();
    expect(turnEndRow(rows, { ...turn, turnLineId: undefined })).toBeUndefined();
  });

  it("stamps a cut turn's end row with how it ended; an ask turn ends on its ask's own line", () => {
    const rows = [row("r1", { text: "Let me look at the files first." }), row("a1", { kind: "activity", tool: { name: "Read", ok: true } })];
    expect(turnEndStamp(rows, turn, undefined)).toEqual({ id: "r1", patch: { turnEnd: true } });
    expect(turnEndStamp(rows, turn, "cancelled")).toEqual({ id: "r1", patch: { turnEnd: true, askEnd: "cancelled" } });
    expect(turnEndStamp(rows, turn, "failed")).toEqual({ id: "r1", patch: { turnEnd: true, askEnd: "failed" } });
    expect(turnEndStamp(rows, { ...turn, ask: true }, "cancelled")).toEqual({ id: "r1", patch: { turnEnd: true } });
  });

  it("counts a finished answer as its seat's vote, but none from Jennova", () => {
    const line = row("m1", { role: "user", from: undefined, text: "Tea or coffee?", council: { seats: [{ botId: "pixel", name: "Pixel" }, { botId: "mochi", name: "Mochi" }] } });
    const patch = (engine: string) => turnEndStamp([row("r1", { text: "Tea, for me.", engine })], turn, undefined, line)!.patch;
    expect(patch("claudeAgent")).toEqual({ turnEnd: true, vote: { full: true } });
    expect(patch("glimmerAgent")).toEqual({ turnEnd: true });
  });
});

describe("stoppedRepliesSinceLastUserTurn", () => {
  const row = (id: string, patch: Partial<Message>): Message => ({ id, role: "bot", kind: "text", at: 1, ...patch });

  it("carries the stopped rows after the last user line, cut-off mark first", () => {
    const messages = [
      row("u0", { role: "user", text: "First" }),
      row("s0", { text: "Older stop", stopped: true }),
      row("u1", { role: "user", text: "Second" }),
      row("s1", { text: "Half of the answer", stopped: true }),
      row("u2", { role: "user", text: "Go on" }),
    ];
    const [note] = stoppedRepliesSinceLastUserTurn(messages, new Set(["u2"]));
    expect(note).toMatch(/stopped before you finished/);
    expect(note).toContain("Half of the answer");
    expect(note).not.toContain("Older stop");
  });

  it("carries them past a line said on a call", () => {
    const messages = [row("u1", { role: "user", text: "Second" }), row("s1", { text: "Half of the answer", stopped: true }), row("v1", { role: "user", text: "Hm", call: { id: "c-0123456789ab" } }), row("u2", { role: "user", text: "Go on" })];
    expect(stoppedRepliesSinceLastUserTurn(messages, new Set(["u2"]))[0]).toContain("Half of the answer");
  });

  it("is empty when the last reply finished", () => {
    expect(stoppedRepliesSinceLastUserTurn([row("u1", { role: "user", text: "Hi" }), row("b1", { text: "Hello" }), row("u2", { role: "user", text: "More" })], new Set(["u2"]))).toEqual([]);
  });
});

it("tells a bot the half above a line was its stopped reply, and settles on what it had said before", () => {
  const store = new Store(() => ({ instanceId: "stub", model: "sample" }));
  const { threadId } = store.createBot({ name: "River" }, { seedMessages: false });
  const say = (text: string, patch: Partial<Message> = {}) => store.appendMessage(threadId, { role: "bot", kind: "text", text, ...patch });
  store.appendMessage(threadId, { role: "user", kind: "text", text: "When does it leave?" });
  const settled = (row: Message, before?: SettledReply | null): SettledReply => ({ text: row.text!, messageId: row.id, at: row.at, ...(before !== undefined && { before }) });
  const note = settled(say("Checking."));
  const first = settled(say("The ferry leaves", { beforeLine: true }), note);
  store.appendMessage(threadId, { role: "user", kind: "text", text: "Add the date", steered: true });
  const half = settled(say("It is", { beforeLine: true }), first);
  store.appendMessage(threadId, { role: "user", kind: "text", text: "And the pier", steered: true });
  expect(stoppedAtLine(store, threadId, "turn", half)).toEqual(note);
  expect(stoppedRepliesSinceLastUserTurn(store.messagesFor(threadId), new Set())).toEqual([expect.stringMatching(/stopped before you finished[^]*\nIt is$/)]);
  expect(stoppedAtLine(store, threadId, "turn", note)).toEqual(note);
});

describe("what the replies an edit takes away had done", () => {
  let n = 0;
  const line = (patch: Partial<Message>): Message => ({ id: `d${n++}`, role: "bot", kind: "activity", at: 1, ...patch });
  const step = (name: string, tool: Partial<NonNullable<Message["tool"]>> = {}) => line({ tool: { name, ok: true, ...tool } });
  const ivy = { groupId: "g", withBotId: "ivy", withName: "Ivy", withColor: "blue" };

  it("names each step and what it was about, as every engine saves it", () => {
    expect(doneSteps([
      step("mcp__agents__post_to_group", { summary: "Garden" }),
      step("post_to_group", { detail: { input: '{"group":"Kitchen","text":"Check the pears"}' } }),
      step("agents__wake_me", { summary: "05:31" }),
      step("npm publish", { verb: "Bash" }),
      step("wake_me"),
      step("mcp__gmail__send_email", { summary: "To Ann\nabout pears" }),
      step("memory.save", { spoken: "Recorded pear shipment 41." }),
    ])).toEqual([
      "post_to_group (Garden)",
      'post_to_group ({"group":"Kitchen","text":"Check the pears"})',
      "wake_me (05:31)",
      "Bash (npm publish)",
      "wake_me",
      "mcp__gmail__send_email (To Ann about pears)",
      "memory note (Recorded pear shipment 41.)",
    ]);
  });

  it("leaves out what only read, failed, was still running or went with the reply, and Wink's own lines", () => {
    const names = ["Read", "WebSearch", "view_file", "list_dir", "mcp__agents__list_routines", "agents__board_search", "list_routines", "mcp__terminal__terminal_read", "ask_user", "mcp__agents__delegate_bot", "ask_bot", "show_image", "update_task_state", "Skill", "Searched your chats: pears"];
    expect(doneSteps([
      ...names.map((name) => step(name)),
      step("Bash"),
      step("write_to_file"),
      step("index.html", { verb: "Read" }),
      step("post_to_group", { ok: false }),
      step("post_to_group", { ok: undefined }),
      step("auto-approved Bash: npm publish", { approval: true }),
      step("memory.save", { spoken: "Tidied", memoryBotId: "b" }),
    ])).toEqual([]);
  });

  it("tells another bot's answer; a question still open was called off", () => {
    const ask = line({ tool: { name: "Message to @Ivy" }, comm: { ...ivy, peer: "message" }, text: "Are the pears here?" });
    expect(doneSteps([ask])).toEqual([]);
    expect(doneSteps([ask, line({ tool: { name: "Reply from @Ivy" }, comm: { ...ivy, peer: "reply", taskId: "t1" }, text: "Yes,\nall six." })])).toEqual(["ask_bot (Ivy: Are the pears here?), answered: Yes, all six."]);
  });

  it("puts each answer to its own question when the same bot was asked twice", () => {
    const row = (name: string, text: string, comm: object) => line({ tool: { name }, comm: { ...ivy, ...comm }, text });
    const pears = row("Message to @Ivy", "How many pears?", { peer: "message" });
    const came = [row("Reply from @Ivy", "Seven.", { peer: "reply", taskId: "t1" }), row("Reply from @Ivy", "Nine.", { peer: "reply", taskId: "t2" })];
    const told = ["ask_bot (Ivy: How many pears?), answered: Seven.", "ask_bot (Ivy: How many apples?), answered: Nine."];
    expect(doneSteps([pears, came[0]!, row("Message to @Ivy", "How many apples?", { peer: "message" }), came[1]!])).toEqual(told);
    // asked while Ivy was busy with the first: the row names its task and says no "message"
    expect(doneSteps([pears, row("@Ivy replied", "How many apples?", { taskId: "t2" }), ...came])).toEqual(told);
    // the first answer outlived the wait, the second came first
    expect(doneSteps([{ ...pears, comm: { ...pears.comm!, taskId: "t1" } }, row("Message to @Ivy", "How many apples?", { peer: "message" }), came[1]!, came[0]!])).toEqual(told.toReversed());
    // in a group the question is a line of its own
    expect(doneSteps([row("Message to @Ivy", "", { peer: "message" }), came[0]!])).toEqual(["ask_bot (Ivy), answered: Seven."]);
  });

  it("takes secrets out, names no file, and past the limit keeps the newest, shell steps last", () => {
    const secret = "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefg";
    expect(doneSteps([step("post_to_group", { summary: `Key ${secret}` })])[0]).not.toContain(secret);
    // Claude attaches the file an "@" names, unasked
    expect(doneSteps([step("post_to_group", { summary: "@notes.txt" })])).toEqual(["post_to_group (@\u200Bnotes.txt)"]);
    const many = Array.from({ length: 40 }, (_, index) => step(`run ${index} ${"x".repeat(90)}`, { verb: "Bash" }));
    const kept = doneSteps([step("post_to_group", { summary: "Garden" }), ...many]);
    expect(kept[0]).toBe("post_to_group (Garden)");
    expect(kept.at(-1)).toContain("run 39 ");
    expect(kept.join("").length).toBeLessThanOrEqual(2_000);
  });

  it("carries on what an earlier edit was told", () => {
    expect(doneSteps([line({ role: "user", kind: "text", doneBefore: ["post_to_group (Garden)"] }), step("wake_me", { summary: "05:31" })])).toEqual(["post_to_group (Garden)", "wake_me (05:31)"]);
  });

  it("keeps completed work without unavailable tool names on an edit and its replay", () => {
    const doneBefore = [
      "post_to_group (Garden)", "ask_bot (Kay), answered: seven", "propose_routine (Tide)", "Write (log)",
      "mcp__computer__click (X 10 Y 10)", "mcp__phone__tap (Save)", "mcp__phone__swipe (down)",
      "tap_text (Next)", "browser_click (Send)", "press_key (Enter)",
    ];
    const corrected = line({ id: "c", role: "user", kind: "text", text: "corrected", doneBefore });
    const messages = [corrected];
    const plan = planCompaction({ messages, contextWindow: 16_384, ownTools: true });
    if (!("transcript" in plan)) throw new Error(plan.status);
    for (const text of [doneForTurn(messages, corrected, () => false, true).join(""), plan.transcript[0]!.text]) {
      expect.soft(text).not.toMatch(/post_to_group|ask_bot|propose_routine|tap_text|browser_click|press_key|\b(click|tap|swipe|press)\b/);
      for (const work of ["Garden", "answered: seven", "Tide", "Write (log)", "X 10 Y 10", "Save", "down"]) expect(text).toContain(work);
    }
    expect(corrected.doneBefore).toEqual(doneBefore);
  });

  it("goes with the corrected line, a line asked again behind it and every later replay", () => {
    const user = (id: string, patch: Partial<Message> = {}) => line({ id, role: "user", kind: "text", text: id, ...patch });
    const path = [user("before"), user("corrected", { doneBefore: ["post_to_group (Garden)"] }), user("again", { sendId: "s1" }), user("new", { sendId: "s2" })];
    const note = doneNote(["post_to_group (Garden)"]);
    const told = (id: string) => doneForTurn(path, path.find((row) => row.id === id)!, (row) => row.sendId === "s1");
    expect(["before", "corrected", "again", "new"].map(told)).toEqual([[], note, note, []]);
    const plan = planCompaction({ messages: path, contextWindow: 200_000 });
    if (!("transcript" in plan)) throw new Error(plan.status);
    expect(plan.transcript.filter(({ text }) => text.includes(note[0]!)).map(({ text }) => text.split("\n")[0])).toEqual([expect.stringContaining("corrected")]);
  });
});

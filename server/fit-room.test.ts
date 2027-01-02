import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { planCompaction } from "./context-compaction.ts";
import { alongside, fewerAsks, fitRoom, refusedLine, textRoom, type StartText } from "./fit-room.ts";
import { finalPaneDelivery, planPaneDelivery } from "./pane-delivery.ts";
import type { Message } from "./store.ts";
import { asksBlock, type TaskAsk } from "./task-asks.ts";
import { memoryBlock, REPLY_MARKER, replayLine, taskRecordBlock, type TaskRecordContext } from "./turn-context.ts";

const now = Date.parse("2026-12-26T09:00:00Z");
const day = 24 * 60 * 60_000;
const WINDOW = 16_384;
const DOCK = "The harbor crew wrote the number on its lid. ";
const MESSAGE = "Which boat leaves first?";
const ALARM = "Tell the crew when the tide turns.";
const size = (text: string) => Buffer.byteLength(text);

const asks: TaskAsk[] = Array.from({ length: 40 }, (_, item) => ({
  id: `A${item + 1}`, ask: `Crate ${item + 1}: write the number on its lid`, ref: `day-1220/CRATE-${item + 1}.md`, at: now - day + item, changedAt: now - day + item,
  status: item % 10 === 3 ? "waiting-for-user" : item % 10 === 6 ? "building" : "open", ...(item % 10 === 8 && { until: now + 5 * day }),
}));
const taskRecord: TaskRecordContext = {
  goal: DOCK.repeat(6), nextAction: DOCK.repeat(3), plan: [{ step: "Count the crates", status: "active" }],
  completed: Array.from({ length: 5 }, (_, item) => ({ note: `${item}: ${DOCK.repeat(3)}` })), blockers: [{ note: "The tide is late" }], asks,
};
const record = taskRecordBlock(taskRecord, 6_000, { now });
const files = memoryBlock({ files: [], recorded: Array.from({ length: 40 }, (_, file) => `D:/dock/lists/LID-LIST-${file}.md`) });
const lines = Array.from({ length: 30 }, (_, turn) => [
  { role: "user" as const, text: `User: Line ${turn}: ${DOCK.repeat(2)}` }, { role: "assistant" as const, text: `Assistant: Answer ${turn}: ${DOCK.repeat(4)}` },
]).flat();
const text = (prompt = MESSAGE) => [record, files, "", "[The conversation so far:]", "", ...lines.map((line) => line.text), "", REPLY_MARKER, "", prompt].join("\n");
const start = (change: Partial<StartText> = {}): StartText => ({
  window: WINDOW, ownTools: true, system: "", text: text(change.prompt), prompt: MESSAGE, history: () => lines, files, record: [record], ...change,
});
const rows = (body: string, status: string) => body.match(new RegExp(`^- A\\d+ ${status}\\b`, "gm"))?.length ?? 0;

it.each([false, true])("keeps the person's exchanges on a fresh start and a refused resume, native history %s", (nativeHistory) => {
  const messages: Message[] = [
    { id: "a", at: 1, role: "user", kind: "text", text: "Hold the draft." },
    { id: "b", at: 2, role: "bot", kind: "text", text: "Held." },
    { id: "c", at: 3, role: "bot", kind: "note", text: "[pane helper] " + DOCK.repeat(200) },
    { id: "d", at: 4, role: "user", kind: "text", text: "Cancel it." },
    { id: "e", at: 5, role: "bot", kind: "text", text: "Cancelled." },
    { id: "f", at: 6, role: "bot", kind: "note", text: "[pane helper] " + DOCK.repeat(200) },
  ];
  const plan = planCompaction({ messages, contextWindow: 100_000 });
  if (!("transcript" in plan)) throw new Error(plan.status);
  const history = () => plan.transcript.map(row => ({ ...row, text: replayLine(row) }));
  const text = ["Earlier chat", history().map(row => row.text).join("\n"), REPLY_MARKER, MESSAGE].join("\n\n");
  const input = start({ window: 2_048, nativeHistory, ownTools: false, history, text, record: [], files: "" });
  const sent = fitRoom(input);
  const fallback = fitRoom({ ...input, held: 1_000, fallback: text, text: MESSAGE });
  expect(sent.text).toContain("User: Hold the draft.\nAssistant: Held.\n[Wink omitted 1 history items]\nUser: Cancel it.\nAssistant: Cancelled.\n[Wink omitted 1 history items]");
  expect(sent.text).not.toContain(DOCK);
  expect(sent.text.endsWith(`\n\n${REPLY_MARKER}\n\n${MESSAGE}`)).toBe(true);
  expect(fallback.text).toBe(MESSAGE);
  expect(fallback.fallback).toBe(sent.text);
  if (nativeHistory) {
    expect(sent.nativeHistory?.lines.map(row => row.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(fallback.nativeHistory).toEqual(sent.nativeHistory);
    const whole = fitRoom({ ...input, window: WINDOW });
    expect(whole.nativeHistory?.lines).toEqual(history().map(({ role, text }) => ({ role, text })));
  }
});

it.each([false, true])("cuts a receipt that cannot fit whole and never shows its request alone, native history %s", (nativeHistory) => {
  const history = () => [
    { role: "user" as const, text: "User: Send it." },
    { role: "assistant" as const, text: "Assistant: Waiting." },
    { role: "user" as const, helper: true as const, text: "User: [Pane note from worker]\n" + DOCK.repeat(200) },
    { role: "user" as const, text: "User: Cancel it." },
    { role: "assistant" as const, text: "Assistant: Cancelled. " + "🌱".repeat(6_000) },
  ];
  const text = ["Earlier chat", history().map(row => row.text).join("\n"), REPLY_MARKER, MESSAGE].join("\n\n");
  const sent = fitRoom(start({ window: 2_048, nativeHistory, ownTools: false, history, text, record: [], files: "" }));
  expect(sent.text).toMatch(/\[Wink omitted 3 history items\]\nUser: Cancel it\.\nAssistant: Cancelled\. 🌱/);
  expect(sent.text).not.toContain("Send it.");
  if (nativeHistory) expect(sent.nativeHistory?.lines.map(row => row.role)).toEqual(["user", "assistant"]);
  const none = fitRoom(start({ window: 60, nativeHistory, ownTools: false, history, text, record: [], files: "" }));
  expect(none.text).toBe(["Earlier chat", "[Wink omitted 5 history items]", REPLY_MARKER, MESSAGE].join("\n\n"));
  expect(none.nativeHistory).toBeUndefined();
});

it.each([false, true])("keeps the end of a long request with its short receipt beside an older helper note, native history %s", (nativeHistory) => {
  const history = () => [
    { role: "assistant" as const, helper: true as const, text: "Assistant: [pane worker] Draft ready." },
    { role: "user" as const, text: "User: " + "Draft wording. ".repeat(1_300) + "Correction, hold all invitations." },
    { role: "assistant" as const, text: "Assistant: Held." },
    { role: "user" as const, helper: true as const, text: "User: [Pane note from worker]\n" + DOCK.repeat(200) },
  ];
  const text = ["Earlier chat", history().map(row => row.text).join("\n"), REPLY_MARKER, MESSAGE].join("\n\n");
  const sent = fitRoom(start({ window: 2_048, nativeHistory, ownTools: false, history, text, record: [], files: "" }));
  expect(sent.text).toContain("Correction, hold all invitations.\nAssistant: Held.");
  expect(sent.text).not.toContain(DOCK);
  expect(size(sent.text)).toBeLessThanOrEqual(textRoom({ window: 2_048, ownTools: false, system: "" }));
});

it.each([false, true])("keeps a reply when the source and quote together do not fit, native history %s", (nativeHistory) => {
  const history = () => [
    { role: "user" as const, id: "a", text: "User: " + "A".repeat(nativeHistory ? 6_700 : 6_800) },
    { role: "assistant" as const, text: "Assistant: Received." },
    { role: "user" as const, replyToId: "a", text: `User: [replying to User: “${"A".repeat(220)}”]\nHow many?`, withoutQuote: "User: [replying to an older line of User, left out here]\nHow many?" },
    { role: "assistant" as const, text: "Assistant: Seven." },
    { role: "user" as const, helper: true as const, text: "User: [Pane note from worker]\n" + DOCK.repeat(200) },
  ];
  const text = ["Earlier chat", history().map(row => row.text).join("\n"), REPLY_MARKER, MESSAGE].join("\n\n");
  const sent = fitRoom(start({ window: 2_048, nativeHistory, ownTools: false, history, text, record: [], files: "" }));
  expect(sent.text.includes("left out here]\nHow many?\nAssistant: Seven.")).toBe(true);
});

it("charges the shorter quote when its source also fits on restart", () => {
  const history = () => [
    { role: "user" as const, helper: true as const, text: "User: " + DOCK.repeat(200) },
    { role: "user" as const, id: "a", text: "User: A" },
    { role: "assistant" as const, text: "Assistant: Answer 0" },
    ...[1, 2, 3].flatMap(i => [
      { role: "user" as const, replyToId: "a", text: `User: [replying to User: “A”]\nAsk ${i}`, withoutQuote: `User: [replying to an older line of User, left out here]\nAsk ${i}` },
      { role: "assistant" as const, text: "Assistant: " + (i === 3 ? "B".repeat(6_840) : "Answer " + i) },
    ]),
  ];
  const text = ["Earlier chat", history().map(row => row.text).join("\n"), REPLY_MARKER, MESSAGE].join("\n\n");
  const sent = fitRoom(start({ window: 2_048, ownTools: false, history, text, record: [], files: "" }));
  expect(sent.text.match(/User: /g)).toHaveLength(7);
  expect(sent.text.includes("left out here")).toBe(false);
});

it("keeps the last line as the message when the history carries it", () => {
  const history = () => [...[1, 2].flatMap(i => [
    { role: "user" as const, text: "User: Ask " + i },
    { role: "assistant" as const, text: "Assistant: Answer " + i },
    { role: "user" as const, helper: true as const, text: "User: " + DOCK.repeat(200) },
  ]), { role: "user" as const, text: "User: Ask 3" }];
  const text = ["Earlier chat", history().map(row => row.text).join("\n")].join("\n\n");
  const sent = fitRoom(start({ window: 2_048, ownTools: false, history, text, record: [], files: "", prompt: undefined }));
  expect(sent.text.match(/Ask \d/g)).toEqual(["Ask 1", "Ask 2", "Ask 3"]);
});

it("ignores a quoted reply marker in a goal and charges only the history that still fits", () => {
  const history = () => Array.from({ length: 48 }, () => Array.from({ length: 6 }, (_, i) =>
    i ? { role: "assistant" as const, text: "Assistant: " + i } : { role: "user" as const, text: "User: 0" })).flat();
  const prompt = ["Quote", "User: 0", "", REPLY_MARKER, "", "Now go"].join("\n");
  const before = "Goal: " + prompt + "\n\n[The conversation so far:]";
  const text = [before, history().map((row) => row.text).join("\n"), REPLY_MARKER, prompt].join("\n\n");
  const sent = fitRoom(start({ window: 4096, system: "s".repeat(6900), nativeHistory: true, ownTools: false, history, text, prompt }));
  expect(sent.nativeHistory?.before).toBe(before);
  expect(sent.nativeHistory?.lines.slice(-6)).toEqual(history().slice(-6));
  expect(sent.text.endsWith(prompt)).toBe(true);
});

it("keeps an exact copy of the history and prompt in the goal", () => {
  const history = () => lines.slice(0, 2);
  const exchange = [history().map((row) => row.text).join("\n"), REPLY_MARKER, MESSAGE].join("\n\n");
  const goal = "Goal: check this quote\n\n" + exchange + "\n\nKeep the original.";
  const before = goal + "\n\n[The conversation so far:]";
  const text = [before, exchange, "Late note", exchange].join("\n\n");
  const sent = fitRoom(start({ nativeHistory: true, ownTools: false, history, text, record: [goal] }));
  expect(sent.nativeHistory).toEqual({ before, lines: history() });
  expect(sent.text).toBe(text);
});

it("keeps a late quote with the current turn and prices each earlier item", () => {
  const earlier = lines.map((row) => row.text).join("\n");
  const late = [MESSAGE, earlier, MESSAGE].join("\n\n");
  const input = start({ nativeHistory: true, ownTools: false, text: text() + "\n\n" + late });
  const sent = fitRoom(input);
  expect(sent.nativeHistory).toEqual({ before: [record, files, "", "[The conversation so far:]"].join("\n"), lines });
  expect(sent.text).toBe(input.text);
  expect(sent.itemTokens).toBeGreaterThan(5 * lines.length);
  const fallback = fitRoom({ ...input, held: 1200, text: MESSAGE, fallback: input.text });
  expect(fallback.nativeHistory).toEqual(sent.nativeHistory);
  expect(fallback.text).toBe(MESSAGE);
});

it("lets old history go first, then the files, then the asks, then the record, and never the message", () => {
  const seen = new Set<string>();
  for (let filled = 0; filled <= 28_000; filled += 400) {
    const system = "s".repeat(filled);
    const sent = fitRoom(start({ system })).text;
    const kept = lines.filter((line) => sent.includes(line.text)).length;
    const [listed, all] = [rows(sent, "\\S+"), sent.includes("Blockers: ")];
    if (kept < lines.length) seen.add("history");
    if (!sent.includes(files)) {
      seen.add("files");
      expect(kept).toBeLessThan(10);
    }
    if (listed < asks.length) {
      seen.add("asks");
      expect(sent).not.toContain(files);
    }
    if (!all) {
      seen.add("record");
      expect(listed).toBe(0);
    }
    if (listed) expect(sent).toContain(lines.at(-1)!.text);
    expect(sent.endsWith(`${REPLY_MARKER}\n\n${MESSAGE}`)).toBe(true);
    if (all) expect(size(sent)).toBeLessThanOrEqual(textRoom({ window: WINDOW, ownTools: true, system }));
  }
  expect([...seen]).toEqual(["history", "files", "asks", "record"]);
});

it("keeps what waits on the user longest, then what is being built, and says how many asks it left out", () => {
  const list = asksBlock(asks, now);
  for (let max = size(list); max > 300; max -= 150) {
    const sent = fewerAsks(list, max);
    const [waiting, building, open, parked] = ["waiting-for-user", "building", "open", "parked"].map((status) => rows(sent, status));
    if (waiting! < 4) expect(building).toBe(0);
    if (building! < 4) expect(open).toBe(0);
    if (open! < 28) expect(parked).toBe(0);
    const left = asks.length - waiting! - building! - open! - parked!;
    expect(/ (\d+) more not shown\.\]/.exec(sent)?.[1]).toBe(left ? String(left) : undefined);
    expect(size(sent)).toBeLessThanOrEqual(max);
  }
});

it("takes an ask's parts along and adds to a count the heading already has", () => {
  const parts = [{ ask: "the red lid", status: "open" as const, changedAt: now }, { ask: "the blue lid", status: "open" as const, changedAt: now }];
  expect(fewerAsks(asksBlock([{ ...asks[0]!, parts }, asks[3]!], now), 200)).not.toContain("red lid");
  const cut = fewerAsks(`[Wink asks from the user's other chats with you - 60; update them in that chat. 20 more not shown.]\n${"- open 12-25: one lid\n".repeat(39)}- open 12-25: one lid`, 500);
  expect(cut).toContain(` ${60 - cut.split("\n- ").length + 1} more not shown.]`);
});

it("counts what a resumed session holds, and leaves any other engine's to that engine", () => {
  const sent = fitRoom(start({ held: 8_000, fallback: text() }));
  expect(size(sent.text)).toBeLessThanOrEqual((WINDOW * 0.7 - 8_000) * 3.5);
  expect(size(sent.fallback!)).toBeGreaterThan(size(sent.text));
  const other = start({ held: 8_000, ownTools: false, fallback: text() });
  expect(fitRoom(other)).toEqual({ text: other.text, fallback: other.fallback });
});

it("leaves a start that fits as it is", () => {
  const other = start({ ownTools: false, window: 200_000, system: "s".repeat(60_000) });
  expect(fitRoom(other).text).toBe(other.text);
  expect(fitRoom({ ...other, window: 3_000, system: "" }).text).not.toBe(other.text);
});

it("sends the waking note whole before anything else gets room, and measures the notes by the same sum", () => {
  const note = (id: string): Message => ({ id, role: "bot", kind: "note", text: `[pane worker] report ${id} ${"가".repeat(700)} ends`, at: 1 });
  for (const count of [1, 2, 12]) {
    const plan = planPaneDelivery(Array.from({ length: count }, (_, at) => note(`n${at}`)), new Set(), {}, WINDOW);
    const prompt = [...plan.notes, "A pane note arrived. Act on it."].join("\n\n");
    const system = "s".repeat(20_000);
    const delivery = finalPaneDelivery(plan, { window: WINDOW, system, systemUpdate: "", prompt, ...fitRoom(start({ system, prompt })) });
    expect(size(delivery.text)).toBeLessThanOrEqual(textRoom({ window: WINDOW, ownTools: true, system }));
    expect(delivery.text).toContain(note("n0").text!.slice("[pane worker] ".length));
    expect(delivery.ids).toHaveLength(Math.min(count, 2));
  }
});

it("sends every waiting note that fits, oldest first, and says that more wait", () => {
  const note = (id: string): Message => ({ id, role: "bot", kind: "note", text: `[pane worker] report ${id} ${"가".repeat(3_000)} ends`, at: 1 });
  const plan = planPaneDelivery(["n0", "n1", "n2"].map(note), new Set(), {}, WINDOW);
  const prompt = [...plan.notes, "Can we ship both?"].join("\n\n");
  const delivery = finalPaneDelivery(plan, { window: WINDOW, system: "", systemUpdate: "", prompt, ...fitRoom(start({ prompt })) });
  expect(delivery.ids).toEqual(["n0", "n1"]);
  for (const id of delivery.ids) expect(delivery.text).toContain(note(id).text!.slice("[pane worker] ".length));
  expect(delivery.text).toContain("[+1 worker note waiting, next turn]\n\nCan we ship both?");
  expect(size(delivery.text)).toBeLessThanOrEqual(textRoom({ window: WINDOW, ownTools: true, system: "" }));
});

it("lets a long note past the share go whole, and counts it only then", () => {
  const deliver = (letters: number, message: string, woken: boolean) => {
    const plan = planPaneDelivery([{ id: "long", role: "bot", kind: "note", text: `[pane worker] report ${"가".repeat(letters)} Do not ship this crate.`, at: 1 }], new Set(), {}, WINDOW);
    const prompt = [...plan.notes, message].join("\n\n");
    return finalPaneDelivery(plan, { window: WINDOW, system: "", systemUpdate: "", prompt, woken, ...fitRoom(start({ prompt })) });
  };
  for (const letters of [4_000, 8_000]) {
    const whole = deliver(letters, "A pane note arrived. Act on it.", true);
    expect(whole.text).toContain(`${"가".repeat(letters)} Do not ship this crate.`);
    expect(whole.ids).toEqual(["long"]);
  }
  // a long message leaves it no room, so it waits for the next turn
  const waits = deliver(8_000, "나".repeat(7_000), false);
  expect(waits.text).toContain(`[+1 worker note waiting, next turn]\n\n${"나".repeat(7_000)}`);
  expect(waits.text).not.toContain("가");
  expect(waits.ids).toEqual([]);
  // no turn of hers can take this one
  const never = deliver(20_000, "A pane note arrived. Act on it.", true);
  expect(never.text).toContain("[Full worker note in chat row long]");
  expect(size(never.text)).toBeLessThanOrEqual(textRoom({ window: WINDOW, ownTools: true, system: "" }, 1));
});

it("takes along only what leaves a message its room", () => {
  const [short, long] = [{ text: ALARM }, { text: "가".repeat(9_000) }];
  const jennova = { window: WINDOW, ownTools: true };
  expect(alongside([long, short], MESSAGE, jennova)).toEqual([short]);
  expect(alongside([short, long], MESSAGE, { window: 200_000, ownTools: false })).toEqual([short, long]);
  expect(alongside([short], "가".repeat(7_400), jennova)).toEqual([]);
});

it("keeps the correction at the end of a long Korean request on a smaller model", () => {
  const question = `User: 파란색으로 해 줘. ${"정리할 내용입니다. ".repeat(2_000)}정정할게요. 주황색으로 해 줘.`;
  const history = [{ role: "user" as const, text: question }, { role: "assistant" as const, text: "네." }];
  const sent = fitRoom(start({ history: () => history, text: [question, "네.", MESSAGE].join("\n"), record: [] })).text;
  expect(size(sent)).toBeLessThanOrEqual(textRoom(start()));
  expect(sent.includes("주황색으로 해 줘.")).toBe(true);
  expect(sent.includes("파란색으로 해 줘.")).toBe(false);
});

it("keeps the group's last question whole, as it is the message there", () => {
  const question = `User: ${"가".repeat(3_000)}`;
  const group = [...lines, { role: "user" as const, text: question }, ...lines.slice(-1)];
  const sent = fitRoom(start({ prompt: undefined, history: () => group, text: [record, group.map((line) => line.text).join("\n"), "(Reply as Bot)"].join("\n\n"), system: "s".repeat(20_000) })).text;
  expect(sent).toContain(question);
  expect(sent).toContain("(Reply as Bot)");
});

it("leaves an answer out when no word of it fits behind its label", () => {
  const kept = new Set<boolean>();
  for (let length = 6_950; length < 7_130; length++) {
    const group = [`User: ${DOCK.repeat(300)}`, `User: ${"q".repeat(length)}`, `Assistant (on Claude): ${DOCK.repeat(100)}`].map((text, at) => ({ role: at < 2 ? "user" as const : "assistant" as const, text }));
    const sent = fitRoom(start({ window: 2_048, ownTools: false, prompt: undefined, history: () => group, text: group.map((line) => line.text).join("\n"), record: [], files: "" })).text;
    const answer = sent.split("q\n")[1];
    if (answer !== undefined) expect(answer, String(length)).toMatch(/^Assistant \(on Claude\): T/);
    kept.add(answer !== undefined);
  }
  expect(kept.size).toBe(2);
});

it("never saves a text cut for a small model as the chat's summary", () => {
  const reads = readFileSync(new URL("./index.ts", import.meta.url), "utf8").split("prepareModelContext({").slice(1);
  expect(reads.length).toBeGreaterThan(1);
  // a group's short answers read without a record and save nothing
  for (const read of reads) expect(read.slice(0, read.search(/\n *\}\);/)), "pass unsaved, or a stay on that model costs the chat its summary").toMatch(/\bunsaved: |taskRecordText: ""/);
});

it.each<[string, Partial<StartText>, string, { ran?: boolean; resumed?: boolean }, string]>([
  ["a message bigger than the model's room", { system: "s".repeat(20_000) }, "w".repeat(60_000), {}, "This message is too big for Jennova 0.1"],
  ["a message that fills a new session", { ownTools: false, window: 32_768 }, "w".repeat(60_000), {}, "This message is too big for Jennova 0.1"],
  ["the same message in a session that was there", { ownTools: false, window: 32_768 }, "w".repeat(60_000), { resumed: true }, "This turn grew too long for Jennova 0.1"],
  ["a turn that read too much", {}, "w".repeat(60_000), { ran: true }, "This turn grew too long for Jennova 0.1"],
  ["a model with no room for the chat", { system: "s".repeat(20_000) }, MESSAGE, {}, "This chat needs more room than Jennova 0.1"],
  ["a model that is full before the message", { system: "s".repeat(50_000) }, "w".repeat(60_000), {}, "This chat needs more room than Jennova 0.1"],
])("says what was too much: %s", (_name, change, message, turn, line) => {
  expect(refusedLine(start(change), message, "Jennova 0.1", { ran: false, resumed: false, ...turn })).toBe(line);
});

it("sizes every send in index.ts by this one sum, with a line at hand for a refusal", () => {
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  const sends = [...source.matchAll(/guestTurnInput\(\{/g)];
  expect(sends.length).toBeGreaterThan(1);
  for (const { index } of sends) {
    expect(source.slice(index - 3_000, index), "size the text with fitRoom (fit-room.ts), or a small model refuses it").toContain("const fitted = fitRoom(start);");
    expect(/\n +text: (.+),/.exec(source.slice(index))?.[1], "send the text fitRoom gave back").toMatch(/^(?:delivery|fitted)\.text$/);
    expect(source.slice(index, source.indexOf("\n", source.indexOf(" cwd,", index))), "pass tooLong, or a refused message ends without a word").toContain(" tooLong: (turn) => ");
  }
});

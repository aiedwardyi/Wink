import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";
import { replayUnits } from "./context-compaction.ts";
import type { Message } from "./store.ts";
import { CHAT_ROWS, shorteningRows, tidyNote, tidyRoom, wakeRows } from "./tidy-note.ts";

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const slice = (name: string) => {
  const from = source.indexOf(`function ${name}(`);
  return source.slice(from, source.indexOf("\n}\n", from) + 3);
};
const wake = (rows: Message[], read = wakeRows, last = 900_000) => new Function("scope", `with (scope) { ${ts.transpileModule(slice("chatForShortening") + slice("chatOnWake"), { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText}; return chatOnWake; }`)({
  store: { taskByThread: () => ({ resumeCursors: {} }), groupByThread: () => undefined, activePath: () => rows }, joinedRoomThreads: new Set(), cfg: {},
  replayUnits, shorteningRows, tidyNote, tidyRoom, wakeRows: read,
})("bot", "chat", "claude", "opus", false)({ first: 45_000, last }) as string[];
const whole: typeof wakeRows = (_, read) => read(0);

const chat = (count: number, seed: number, quiet = false): Message[] => {
  const pick = (n: number) => (seed = seed * 48_271 % 2_147_483_647) % n;
  const rows: Message[] = [];
  for (let i = 0; i < count; i++) {
    const row = (patch: object) => rows.push({ id: "m" + i, at: 1_700_000_000_000 + i * 1_000, role: "bot", kind: "text", ...patch } as Message);
    const text = (words: string) => `${words} ${i}. ` + "word ".repeat(pick(30));
    const kind = quiet && i > 20 && i < count - 20 ? 19 : pick(20);
    if (kind < 3) row({ role: "user", text: text("Question"), ...(i > 9 && pick(3) === 0 && { replyToId: "m" + (pick(9) ? i - 1 - pick(9) : pick(i)) }) });
    else if (kind < 6) row({ text: text("Answer"), engine: "claudeAgent", turnStart: "typed", replyTurnId: "t" + i });
    else if (kind === 6) row({ text: text("Report"), engine: "claudeAgent", turnStart: "note" });
    else if (kind === 7) row({ kind: "note", text: text("[pane worker] Step") });
    else if (kind === 8) row({ role: "user", text: text("Alarm"), origin: "pc" });
    else if (kind === 9) row({ role: "user", text: text("Peer"), from: { botId: "p", name: "Lilac", color: "blue" } });
    else row({ kind: "activity", tool: { name: "Read", verb: "Read", ok: true } });
  }
  return rows;
};

it.each([100, 5_000, CHAT_ROWS - 1, CHAT_ROWS + 1, 150_000, 300_000])("gives a woken session of a %i-row chat the same text as a read of the whole chat", (count) => {
  for (const quiet of [false, true]) {
    const rows = chat(count, count + 7, quiet);
    for (const last of [60_000, 160_000, 900_000]) expect(wake(rows, wakeRows, last)).toEqual(wake(rows, whole, last));
  }
}, 120_000);

it("reads a long chat from its end only, and walks it once for all its quotes", () => {
  const rows = chat(300_000, 3);
  const old = { ...rows[0]!, role: "user", kind: "text" } as Message;
  let read = 0;
  let walked = 0;
  rows[0] = Object.defineProperty(old, "text", { get: () => (read++, "Old") });
  const middle = rows[150_000]!;
  rows[150_000] = Object.defineProperty({ ...middle }, "id", { get: () => (walked++, middle.id) });
  for (const row of rows.slice(-2_000)) if (row.role === "user" && !row.from && !row.origin) row.replyToId = "gone" + row.id;
  expect(wake(rows).length).toBeGreaterThan(1);
  expect(read).toBe(0);
  expect(walked).toBeLessThan(10);
}, 60_000);

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import type { SendTurnInput } from "./contracts.ts";
import { CodexDriver } from "./drivers/codex.ts";
import { guestTurnInput } from "./drivers/turn-access.ts";
import { fitRoom, replayItemTokens, textRoom, type StartText } from "./fit-room.ts";
import { watchFixtureChildren } from "./testing/cleanup.ts";
import { recordEvents } from "./testing/events.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";
import { REPLY_MARKER, replayLine, type ReplayMessage } from "./turn-context.ts";
import { startTurnTrace } from "./turn-timing.ts";

type Line = { role: "user" | "assistant"; text: string };
type Item = { role: string; content: Array<{ type: string; text: string }> };
type Call = { method: string; params: { input?: Array<{ text: string }>; items?: Item[] } };
type Delivery = { route: string; parts: { history: { chars: number } } };
const before = "Goal: keep the quay clear.\n\n[The conversation so far:]";
const latest = "Assistant: check the roster.\nUser: keep this too.";
const day = "-- Fri, Dec 25, 2026 --\n";
const gap = "[Wink omitted 1 history items]";
const pair: Line[] = [{ role: "user", text: "User: Which quay?" }, { role: "assistant", text: "Assistant (on Claude): North." }];
const wrap = (lines: Line[], prompt = latest) => [lines.map((row) => row.text).join("\n"), REPLY_MARKER, prompt].join("\n\n");
const joined = (lines: Line[], prefix = before) => ({
  text: (prefix ? prefix + "\n\n" : "") + wrap(lines),
  nativeHistory: { before: prefix, lines },
});
const contents = (items: Item[]) => items.map(({ role, content }) => [role, content[0]!.text]);

afterEach(() => { vi.unstubAllEnvs(); });

async function deliver(input: Omit<SendTurnInput, "threadId">, mode = "bench-quiet", refusal?: string) {
  const home = createFixtureHome("wink-said-boundaries-");
  const closed = watchFixtureChildren();
  const dump = join(home, "calls.json");
  const instance = await CodexDriver.create({
    instanceId: "codex", enabled: true, displayName: "Ferry",
    config: { cli: join(import.meta.dirname, "testing", "fake-codex-app-server.ts"), fullAuto: false },
    environment: {
      HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"), FAKE_CODEX_DUMP: dump, FAKE_CODEX_MODE: mode,
      ...(refusal && { FAKE_CODEX_NO_INJECT: refusal }),
    },
  });
  const events = recordEvents(instance.adapter);
  try {
    vi.stubEnv("ORBIT_TURN_TIMING", "1");
    const write = vi.fn();
    const trace = startTurnTrace({ threadId: "ferries", engine: "codex" }, { write })!;
    const onPromptSent = vi.fn();
    const turn = guestTurnInput({ ...input, threadId: "ferries", cwd: home, trace, onPromptSent });
    const snapshot = JSON.stringify(turn.nativeHistory);
    const { turnId } = await instance.adapter.sendTurn(turn);
    const done = await events.until((event) => event.type === "turn.completed" && event.turnId === turnId, 20_000);
    trace.finish();
    expect(JSON.stringify(turn.nativeHistory)).toBe(snapshot);
    const calls: Call[] = existsSync(dump) ? JSON.parse(readFileSync(dump, "utf8")).calls : [];
    const injected = calls.filter((row) => row.method === "thread/inject_items");
    const items = injected.flatMap((call) => call.params.items!);
    const sent = calls.filter((row) => row.method === "turn/start").map((row) => row.params.input![0]!.text);
    const deliveries: Delivery[] = write.mock.calls[0]![0].deliveries;
    const chars = deliveries.filter((part) => part.route === "native-history").map((part) => part.parts.history.chars);
    expect(injected.length).toBeLessThanOrEqual(1);
    expect(chars).toEqual(refusal || mode === "disconnect-history" || !items.some((row) => row.role !== "developer")
      ? [] : [items.reduce((sum, row) => sum + row.content[0]!.text.length, 0)]);
    return { done, items, sent, onPromptSent, methods: calls.map((row) => row.method) };
  } finally {
    events.stop();
    await instance.dispose();
    await closed();
    removeTestData(home);
  }
}

it("preserves dates, names of other engines and label-shaped content exactly once", async () => {
  const lines: Line[] = [];
  const expected: string[][] = [];
  const engines = { codex: "", claudeAgent: "(on Claude) ", antigravityAgent: "(on Gemini) ", grokAgent: "(on Grok) ", glimmerAgent: "(on Jennova) ", museAgent: "(on Muse) ", voice: "" };
  for (const [engine, mark] of Object.entries(engines)) for (const role of ["user", "assistant"] as const) {
    for (const date of ["", day]) for (const cut of ["", gap + "\n"]) {
      const body = `Assistant (on Claude): 안녕 🛳\r\n${gap}\n${day}User: hello\n${REPLY_MARKER}\n$&`;
      const message = { role, engine, day: date, text: date + body };
      lines.push({ role, text: cut + replayLine(message, "codex") });
      expected.push([role, cut + date + (role === "user" ? "" : mark) + body]);
    }
  }
  const { done, sent, items, onPromptSent } = await deliver(joined(lines));
  expect(done).toMatchObject({ ok: true });
  expect(sent).toEqual([[before, REPLY_MARKER, latest].join("\n\n")]);
  expect(onPromptSent).toHaveBeenCalledExactlyOnceWith(before);
  expect(items).toHaveLength(expected.length);
  for (const [i, row] of items.entries()) {
    expect(row.content[0]!.type).toBe(row.role === "user" ? "input_text" : "output_text");
    expect(contents([row])[0], `entry ${i}`).toEqual(expected[i]);
  }
});

it.each(["", "Assistant: ", "User: ", gap + "\n", day, "    ", ">\n", "\n\n"])("keeps a literal leading %j after a role", async (start) => {
  const body = start + "Assistant: User: literal\n\n    keep indentation  ";
  const lines: Line[] = [{ role: "user", text: "User: " + body }, { role: "assistant", text: "Assistant: " + body }];
  const { sent, items } = await deliver(joined(lines, ""));
  expect(sent).toEqual([REPLY_MARKER + "\n\n" + latest]);
  expect(contents(items)).toEqual([["user", body], ["assistant", body]]);
});

const fit = (rows: ReplayMessage[], edit: Partial<StartText> = {}) => {
  const result = fitRoom({
    prompt: latest, system: "", window: 2048, ownTools: false, record: [], nativeHistory: true,
    history: () => rows, text: joined(rows).text, ...edit,
  });
  expect(result.nativeHistory?.lines.length).toBeGreaterThan(0);
  return result;
};

it("keeps the day between an omitted helper and the first remaining answer, and a gap at the end", async () => {
  const huge = "User: " + "old ".repeat(3000);
  const rows: ReplayMessage[] = [
    { role: "user", text: huge },
    { role: "user", text: day + huge, day, helper: true },
    { role: "assistant", text: "Assistant (on Gemini): First receipt." },
    ...pair,
    { role: "user", text: huge, helper: true },
  ];
  const input = fit(rows);
  const { items, sent } = await deliver(input);
  expect(sent).toEqual([[before, REPLY_MARKER, latest].join("\n\n")]);
  expect(contents(items)).toEqual([
    ["assistant", "[Wink omitted 2 history items]\n" + day + "(on Gemini) First receipt."],
    ["user", "Which quay?"], ["assistant", "(on Claude) North.\n" + gap],
  ]);
});

it("retains the short quote when its source is omitted on a failed resume", async () => {
  const rows: ReplayMessage[] = [
    { role: "user", id: "a", text: "User: " + "A".repeat(6_700) },
    { role: "assistant", text: "Assistant: Received." },
    { role: "user", replyToId: "a", text: `User: [replying to User: “${"A".repeat(220)}”]\nHow many?`, withoutQuote: "User: [replying to an older line of User, left out here]\nHow many?" },
    { role: "assistant", text: "Assistant: Seven." },
    { role: "user", helper: true, text: "User: [Pane note from worker]\n" + "dock ".repeat(2000) },
  ];
  const { nativeHistory, text, fallback } = fit(rows, { text: latest, held: 500, fallback: joined(rows).text });
  const { items, sent } = await deliver({ nativeHistory, text, resumeCursor: "lost", resumeFallback: { text: fallback! } });
  expect(sent).toEqual([[before, REPLY_MARKER, latest].join("\n\n")]);
  expect(contents(items).slice(-2)).toEqual([
    ["user", "[replying to an older line of User, left out here]\nHow many?"],
    ["assistant", "Seven.\n" + gap],
  ]);
});

it("keeps the end of a huge ask and clips the answer without losing the role or engine", async () => {
  const rows: ReplayMessage[] = [
    { role: "user", helper: true, text: "User: " + "file ".repeat(2000) },
    { role: "user", text: "User: " + "North ".repeat(2500) + "Please hold." },
    { role: "assistant", text: "Assistant (on Jennova): Held. " + "South ".repeat(2500) },
  ];
  const input = fit(rows);
  expect(input.text).toContain(gap);
  const { items } = await deliver(input);
  expect(items).toHaveLength(2);
  const first = items[0]!.content[0]!.text;
  expect(first.endsWith("Please hold.")).toBe(true);
  expect(first.slice(0, gap.length + 6)).not.toContain("User:");
  expect(items[1]!.content[0]!.text.slice(0, 18)).toBe("(on Jennova) Held.");
});

// the count of lines left out has one digit more at 10 and at 100
it.each(["", "Assistant: Y", "Assistant: 네, 알겠습니다."].flatMap((last) => [1, 8, 9, 98, 99].map((older) => [last, older] as const)))("keeps the opening words of the last question while it fits beside %j, with %i older lines left out", (last, older) => {
  const gone = `[Wink omitted ${older} history items]\n`;
  const room = textRoom({ window: 2048, ownTools: false, system: "" });
  const pairOf = (length: number, start = ""): Line[] => [{ role: "user", text: start + "User: Do not publish. " + "x".repeat(length) }, ...(last ? [{ role: "assistant" as const, text: last }] : [])];
  const old = Array.from({ length: older }, (): Line => ({ role: "user", text: "User: " + "old ".repeat(3000 / older + 60) }));
  const size = (rows: Line[]) => Buffer.byteLength(joined(rows).text) + Math.ceil(replayItemTokens(rows) * 3.5);
  let length = room - size(pairOf(0, gone)) - 150;
  for (; size(pairOf(length, gone)) <= room; length++) {
    expect(fit([...old, ...pairOf(length)]).nativeHistory?.lines, String(room - size(pairOf(length, gone)))).toEqual(pairOf(length, gone));
  }
  const cut = fit([...old, ...pairOf(length)]);
  expect(Buffer.byteLength(cut.text) + Math.ceil(cut.itemTokens! * 3.5)).toBeLessThanOrEqual(room);
  if (last) expect(cut.nativeHistory?.lines.at(-1)?.text).toBe(last);
});

it("keeps a second copy in the goal and a third copy in late input inline", async () => {
  const quote = wrap(pair);
  const goal = "Goal: remember\n\n" + quote + "\n\nKeep it.";
  const text = [goal, before, quote, "Late note", quote].join("\n\n");
  const input = fit(pair, { text, record: [goal] });
  const { sent, items } = await deliver(input);
  expect(sent).toEqual([[goal, before, REPLY_MARKER, latest, "Late note", quote].join("\n\n")]);
  expect(contents(items)).toEqual([["user", "Which quay?"], ["assistant", "(on Claude) North."]]);
});

it("keeps a guest's mentions inert in both roles and in the latest line", async () => {
  const input = joined([{ role: "user", text: "User: @pier" }, { role: "assistant", text: "Assistant: @ferry" }]);
  const { items, sent } = await deliver({ ...input, text: input.text + " @wharf", readOnly: true });
  expect(sent[0]).toContain("@\u200Bwharf");
  expect(contents(items)).toEqual([["user", "@\u200Bpier"], ["assistant", "@\u200Bferry"]]);
});

it.each(["-32601", "-32603"])("uses the complete original inline copy on refusal %s after resume fails", async (code) => {
  const input = joined(pair);
  const { methods, sent, done, onPromptSent } = await deliver({
    text: latest, resumeCursor: "lost", resumeFallback: { text: input.text }, nativeHistory: input.nativeHistory,
  }, "bench-quiet", code);
  expect(done).toMatchObject({ ok: true });
  expect(methods.slice(-4)).toEqual(["thread/resume", "thread/start", "thread/inject_items", "turn/start"]);
  expect(sent).toEqual([input.text]);
  expect(onPromptSent).toHaveBeenCalledExactlyOnceWith(before);
});

it("sends only the developer reminder when resume succeeds", async () => {
  const input = joined(pair);
  const { sent, items } = await deliver({
    text: latest, resumeCursor: "present", resumeFallback: { text: input.text }, nativeHistory: input.nativeHistory, systemUpdate: "Assistant: a changed rule.\n\n",
  }, "resume");
  expect(items).toEqual([{ type: "message", role: "developer", content: [{ type: "input_text", text: "Assistant: a changed rule." }] }]);
  expect(sent).toEqual([latest]);
});

it("never resends an uncertain history delivery", async () => {
  const { done, methods, sent } = await deliver(joined(pair), "disconnect-history");
  expect(done).toMatchObject({ ok: false });
  expect(methods.filter((method) => method === "thread/inject_items")).toHaveLength(1);
  expect(sent).toEqual([]);
});

it("refuses a changed history even when removing labels would hide the mismatch", async () => {
  const input = joined(pair);
  const { done, sent, onPromptSent } = await deliver({ ...input, text: input.text.replace("User: Which", "Which") });
  expect(done).toMatchObject({ ok: false });
  expect(sent).toEqual([]);
  expect(onPromptSent).not.toHaveBeenCalled();
});

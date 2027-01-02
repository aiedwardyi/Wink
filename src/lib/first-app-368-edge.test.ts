// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Message } from "@/state/store";
import { autoShowStep, closeShow, showItem, useAutoShow, useShowItem, type ShowItem } from "./show-pane";
import * as stream from "./thread-stream";

type Read = (state: { streaming: Record<string, string> }) => unknown;
const live = vi.hoisted(() => ({ streaming: {} as Record<string, string>, read: (() => undefined) as Read }));
vi.mock("@/state/store", () => ({ useStreamSelect: (select: Read) => { live.read = select; return select(live); } }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const user = (id: string): Message => ({ id, role: "user", kind: "text", text: id, at: 1 });
const bot = (id: string, text: string): Message => ({ id, role: "bot", kind: "text", text, at: 2 });
const maker = { ...user("start"), text: "Make me something.", sendId: "app-maker-fresh" };
const picked = [maker, { ...user("Cafe"), answersCard: "ideas" }];
const link = "[Cafe](C:/work/cafe.html)";
const first = bot("first", link);
const last = bot("last", "[Again](C:/work/cafe.html)");
const work = (name: string): Message => ({
  ...bot("file", ""), kind: "activity", tool: { name, ok: true, writes: ["C:/work/draft.html"] },
});
const short: Message = { ...bot("short", "Checking."), replySource: "summary" };
const early: Message = { ...first, replySource: "commentary" };
const next = (before: Message[], ...arrived: Message[]) => {
  const { state } = autoShowStep({ seen: null }, "a", before, false);
  return autoShowStep(state, "a", [...before, ...arrived], false).item?.path;
};

it.each(["Edit", "Copy"])("a summary of %s alone leaves the existing page alone", name => {
  expect(next(picked, work(name), short)).toBeUndefined();
});

it("an idea turn before a pick cannot launch a scratch page", () => {
  expect(next([maker], work("Write"), short)).toBeUndefined();
});

it("a reference to an existing page while reviewing it does not open that page", () => {
  const read: Message = { ...bot("read", ""), kind: "activity", tool: { name: "Read", ok: true } };
  expect(next(picked, read, early)).toBeUndefined();
});

it("an unrelated typed turn takes precedence over the previous build", () => {
  expect(next(picked, user("Different task"), work("Write"), short, last)).toBeUndefined();
});

it("a later unrelated card answer cannot revive an abandoned first app", () => {
  const stopped: Message = { ...bot("stop", "Stopped"), stopped: true };
  const other: Message = { ...bot("other", "What export format?"), kind: "options" };
  expect(next([...picked, stopped, other, { ...user("HTML"), answersCard: other.id }], early)).toBeUndefined();
});

it("a stopped or failed reply by itself does not open a page", () => {
  expect(next(picked, { ...early, stopped: true }, { ...work("Write"), tool: { name: "Write", ok: false } }, short)).toBeUndefined();
});

it("an already delivered page and its alias stay closed on a late visit", () => {
  expect(next([...picked, first], bot("alias", "[New name](C:/work/copy.html)"))).toBeUndefined();
});

it("ignores a second name once a page has opened", () => {
  expect(next([...picked, early], bot("alias", "[Another](C:/work/copy.html)"))).toBeUndefined();
});

let root: Root;
let shown: ShowItem | null;
let body: string;
function Probe({ rows, thread, busy }: { rows: Message[]; thread: string; busy: boolean }) {
  const messages = "useRowsToPage" in stream ? stream.useRowsToPage(rows, thread) : rows;
  useAutoShow(thread, messages, true, { narrow: true, busy });
  shown = useShowItem();
  return null;
}
const render = (rows: Message[], thread = "a", busy = true) => act(async () => root.render(createElement(Probe, { rows, thread, busy })));
beforeEach(() => {
  live.streaming = {};
  live.read = () => undefined;
  body = "16 g";
  vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
  root = createRoot(document.createElement("div"));
  shown = null;
});
afterEach(() => {
  act(() => root.unmount());
  act(() => closeShow());
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("a complete streamed link in a different bot stays out of the current chat", async () => {
  await render(picked);
  live.streaming.b = link;
  await render(picked);
  expect(shown).toBeNull();
});

it("a completed streamed handoff cannot come back over a different chat", async () => {
  await render(picked);
  live.streaming.a = link;
  await render(picked);
  await act(async () => closeShow());
  await render([user("hi")], "b");
  live.streaming.a = "";
  await render([...picked, last], "a", false);
  expect(shown).toBeNull();
});

it.each(["stop", "failure"])("the bot's %s during a pending open leaves the preview closed", async end => {
  const answers: Array<() => void> = [];
  vi.stubGlobal("fetch", () => new Promise<Response>(resolve => answers.push(() => resolve(new Response(body)))));
  await render(picked);
  await render([...picked, first]);
  expect(answers).toHaveLength(1);
  const result: Message = end === "stop" ? { ...first, stopped: true } : { ...bot("err", ""), kind: "activity", tool: { name: "error", ok: false } };
  await render(end === "stop" ? [...picked, result] : [...picked, first, result], "a", false);
  await act(async () => { for (const answer of answers) answer(); });
  expect(shown).toBeNull();
});

it("a user who switched to another file keeps it in front", async () => {
  await render(picked);
  await render([...picked, first]);
  await act(async () => showItem({ threadId: "a", path: "C:/work/own.pdf", kind: "pdf" }));
  body = "18 g";
  await render([...picked, first, last], "a", false);
  expect(shown?.path).toBe("C:/work/own.pdf");
});

it.each(["changed task", "changed chat"])("a late preview check after a %s cannot open the old page", async change => {
  let answer!: (res: Response) => void;
  vi.stubGlobal("fetch", () => new Promise<Response>(resolve => { answer = resolve; }));
  await render(picked);
  await render([...picked, first]);
  expect(answer).toBeDefined();
  if (change === "changed task") await render([...picked, first, user("Cancel that and write a poem.")]);
  else await render([user("Hello.")], "b");
  await act(async () => answer(new Response(body)));
  expect(shown).toBeNull();
});

it("switching between two builds does not refresh the other bot's view", async () => {
  await render(picked);
  await render([...picked, first]);
  await act(async () => closeShow());
  await render(picked, "b");
  await render([...picked, first], "b");
  expect(shown?.threadId).toBe("b");
  body = "18 g";
  live.streaming.a = link;
  await render([...picked, first], "b");
  expect(shown?.threadId).toBe("b");
});

it("one more word costs about the same after a short or long list of references", async () => {
  await render(picked);
  const measure = (count: number) => {
    const text = "[Roasts](notes.txt) [menu] ".repeat(count);
    const samples: number[] = [];
    for (let n = 0; n < 7; n++) {
      const t = performance.now();
      for (let i = 0; i < 12; i++) live.read({ streaming: { a: text + " word " + i } });
      samples.push((performance.now() - t) / 12);
    }
    return samples.sort((a, b) => a - b)[3]!;
  };
  const costs = [32, 128, 512].map(measure);
  console.log("median ms per stream selection at 32, 128 and 512 references", costs);
  expect(costs[2]!).toBeLessThan(Math.max(0.1, costs[0]! * 4));
});

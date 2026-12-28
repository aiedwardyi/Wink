// @vitest-environment happy-dom
import { PRESENCE_EXIT_MS } from "@/lib/use-presence";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Bot } from "@/state/store";

import { landFold, spyReveal } from "./Fold.test-land";

// oxlint-disable-next-line anti-slop/no-module-mocking -- the panel reads only dispatch from the shared store.
vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), useStoreDispatch: () => vi.fn(), useStore: () => ({ state: {}, dispatch: vi.fn() }) }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- the live stream needs a server.
vi.mock("@/lib/live-events", () => ({ openLiveEvents: (stream: typeof live) => { live = stream; return () => undefined; } }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- each row writes its time once, so this counts the rows drawn.
vi.mock("@/lib/inspector", async (original) => {
  const actual = await original<typeof import("@/lib/inspector")>();
  return { ...actual, formatTime: (iso: string) => { drawn.count += 1; return actual.formatTime(iso); } };
});
import { InspectorPanel } from "./InspectorPanel";

const drawn = vi.hoisted(() => ({ count: 0 }));
let live: { onFrame: (frame: object) => void } | undefined;
let host: HTMLDivElement;
let root: Root;

// SAFETY: the panel reads only the bot's thread id.
const bot = { threadId: "t1" } as Bot;
const event = (eventId: string) => ({ kind: "runtime", at: "2026-11-20T00:00:00.000Z", data: { eventId, type: "turn.started", threadId: "t1", createdAt: "2026-11-20T00:00:00.000Z" } });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ entries: [event("e1"), event("e2")], total: { runtime: 2, native: 0 } })));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("brings an opened row's data into view once it has landed, never while closing", async () => {
  await act(async () => root.render(createElement(InspectorPanel, { bot })));
  const scrolled = spyReveal();
  try {
    const toggle = () => host.querySelectorAll<HTMLButtonElement>(".font-mono > div > div > button")[1]!;
    await act(async () => toggle().click());
    expect(scrolled).not.toHaveBeenCalled();
    await landFold(host.querySelector("pre")!);
    expect(scrolled).toHaveBeenCalledTimes(1);
    expect(scrolled.mock.contexts[0]).toBe(host.querySelector("pre"));
    expect(scrolled).toHaveBeenCalledWith({ block: "nearest", behavior: "smooth" });
    vi.useFakeTimers();
    await act(async () => toggle().click());
    await act(async () => vi.advanceTimersByTime(PRESENCE_EXIT_MS));
    vi.useRealTimers();
    expect(scrolled).toHaveBeenCalledTimes(1);
  } finally {
    scrolled.mockRestore();
  }
});

const AT = "2026-11-20T00:00:00.000Z";
const written = vi.fn();
const line = (eventId: string, more: object = { type: "turn.started" }) => {
  const data = { eventId, threadId: "t1", createdAt: AT, ...more };
  return { ...data, toJSON: () => { written(eventId); return data; } };
};
const push = (...events: object[]) => act(async () => { for (const event of events) live!.onFrame({ kind: "runtime", event }); });
const rows = () => [...host.querySelectorAll<HTMLElement>(".font-mono > div > div")];

it.each([300, 1_200])("draws only the new line with %i rows open, and writes out none that is closed", async (count) => {
  await act(async () => root.render(createElement(InspectorPanel, { bot })));
  await push(...Array.from({ length: count }, (_, i) => line(`l${i}`)));
  const before = rows();
  expect(before).toHaveLength(count + 2);
  expect(host.querySelector(".font-mono")!.childElementCount).toBe(Math.ceil((count + 2) / 100));
  drawn.count = 0;
  written.mockClear();
  await push(line("new"));
  expect(rows()).toEqual([...before, expect.anything()]);
  expect(drawn.count).toBe(1);
  expect(written).not.toHaveBeenCalled();
  await push(line("new"));
  expect(rows()).toHaveLength(count + 3);
});

it("shows an opened row's whole text, and keeps it current while the answer grows", async () => {
  await act(async () => root.render(createElement(InspectorPanel, { bot })));
  const delta = (id: string, text: string) => line(id, { type: "content.delta", streamKind: "assistant_text", delta: text });
  await push(delta("d1", "Hel"));
  await act(async () => rows().at(-1)!.querySelector("button")!.click());
  await push(delta("d2", "lo"));
  expect(rows()).toHaveLength(3);
  expect(rows().at(-1)!.textContent).toContain("content.delta ×2assistant_text: Hello");
  expect(rows().at(-1)!.querySelector("pre")!.textContent).toBe(JSON.stringify([
    { eventId: "d1", threadId: "t1", createdAt: AT, type: "content.delta", streamKind: "assistant_text", delta: "Hel" },
    { eventId: "d2", threadId: "t1", createdAt: AT, type: "content.delta", streamKind: "assistant_text", delta: "lo" },
  ], null, 2));
});

it("keeps the focused row in place over a reload that starts further down", async () => {
  await act(async () => root.render(createElement(InspectorPanel, { bot })));
  await push(...Array.from({ length: 250 }, (_, i) => line(`l${i}`)));
  const focused = rows()[180]!.querySelector("button")!;
  focused.focus();
  const kept = Array.from({ length: 200 }, (_, i) => event(`l${i + 50}`));
  vi.mocked(fetch).mockResolvedValue(Response.json({ entries: kept, total: { runtime: 252, native: 0 } }));
  await act(async () => host.querySelector<HTMLButtonElement>('button[title="Reload from disk"]')!.click());
  expect(rows()).toHaveLength(200);
  expect(host.textContent).toContain("last 200 of 252");
  expect(document.activeElement).toBe(focused);
});

it("keeps a line that comes in before the first answer from disk", async () => {
  let answer!: (response: Response) => void;
  vi.mocked(fetch).mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  await act(async () => root.render(createElement(InspectorPanel, { bot })));
  await push(line("e3"));
  await act(async () => answer(Response.json({ entries: [event("e1"), event("e2")], total: { runtime: 2, native: 0 } })));
  expect(rows()).toHaveLength(3);
});

it("leaves no old row behind when the disk brings a missed line and then another page", async () => {
  const page = (from: number, to: number) => Response.json({ entries: Array.from({ length: to - from }, (_, i) => event(`l${from + i}`)), total: { runtime: to, native: 0 } });
  const reload = async (response: Response) => {
    vi.mocked(fetch).mockResolvedValueOnce(response);
    await act(async () => host.querySelector<HTMLButtonElement>('button[title="Reload from disk"]')!.click());
  };
  vi.mocked(fetch).mockResolvedValueOnce(page(0, 98));
  await act(async () => root.render(createElement(InspectorPanel, { bot })));
  await push(line("l99"), line("l100"));
  await reload(page(0, 101));
  expect(rows()).toHaveLength(101);
  await reload(page(101, 501));
  expect(rows()).toHaveLength(400);
  vi.mocked(fetch).mockResolvedValueOnce(page(900, 901));
  // SAFETY: the panel reads only the bot's thread id.
  await act(async () => root.render(createElement(InspectorPanel, { bot: { threadId: "t2" } as Bot })));
  expect(rows()).toHaveLength(1);
});

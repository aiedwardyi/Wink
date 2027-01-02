// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { applyLocale } from "@/lib/i18n";
import * as usageStats from "@/lib/usage-stats";

import { MemorySaveChip } from "./MemorySaveChip";
import { MemoryTidyLine } from "./MemoryTidyLine";

const store = vi.hoisted(() => ({ dispatch: vi.fn(), state: { bots: [] as unknown[] } }));
vi.mock("@/state/store", () => ({ useStoreDispatch: () => store.dispatch, useStore: () => store }));

const rest = { goAheads: 24, choices: 8, notes: 0, back: 0, beforeBytes: 10_000, afterBytes: 8_000, kept: 75 };
const run = { runId: "r1", at: 1, files: [], beforeBytes: 0, afterBytes: 0, merged: 0, replaced: 0, moved: 0, undoneAt: null, undoable: true, rest: { ...rest, items: [] }, older: ["r0"] };
let root: ReturnType<typeof createRoot> | undefined;
let host: HTMLDivElement;
async function mount(node: React.ReactNode) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host ??= document.createElement("div");
  document.body.append(host);
  root ??= createRoot(host);
  await act(async () => root!.render(node));
}
const night = (props: Partial<Parameters<typeof MemoryTidyLine>[0]> = {}) => mount(createElement(MemoryTidyLine, { bot: "atlas", tidy: { runId: "r1", count: 0, rest }, run, onUndo: vi.fn(), ...props }));

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  applyLocale("en");
  vi.restoreAllMocks();
  store.dispatch.mockClear();
  document.body.innerHTML = "";
});

it("pressing the tidied line tracks memory.clean and opens the cleanup", async () => {
  const track = vi.spyOn(usageStats, "trackFeature");
  await night({ tidy: { runId: "r1", count: 3 }, run: null });
  expect(track).not.toHaveBeenCalled();
  await act(async () => host.querySelector("button")!.click());
  expect(track).toHaveBeenCalledExactlyOnceWith("memory.clean");
  expect(store.dispatch).toHaveBeenCalledWith({ type: "toggleSettings", open: true, memory: { cleanup: true } });
});

describe("a night that put notes to rest", () => {
  const setAside = { runId: "r1", count: 0, rest };
  const brought = (back: number, count = 0) => ({ runId: "r1", count, rest: { ...rest, goAheads: 0, choices: 0, back } });

  it.each([
    ["en", "set aside", setAside, "Memory tidied to stay sharp for you"],
    ["en", "set aside and back", { ...setAside, rest: { ...rest, back: 2 } }, "Memory tidied to stay sharp for you"],
    ["en", "archived and back", brought(2, 3), "Memory tidied to stay sharp for you"],
    ["en", "2 back", brought(2), "Brought back 2 things you need again"],
    ["en", "1 back", brought(1), "Brought back one thing you need again"],
    ["ko", "set aside", setAside, "더 잘 도와드리려고 메모리를 정리했어요"],
    ["ko", "2 back", brought(2), "다시 필요한 내용 2개를 꺼내 왔어요"],
    ["ko", "1 back", brought(1), "다시 필요한 내용 1개를 꺼내 왔어요"],
  ] as const)("is the moon, one calm sentence and Undo in %s: %s", async (locale, _, tidy, sentence) => {
    applyLocale(locale);
    await night({ tidy });
    expect(host.querySelector(".lucide-moon")).not.toBeNull();
    expect(host.textContent).toBe(sentence + (locale === "en" ? "Undo" : "되돌리기"));
    expect(host.querySelector(".mm-undo")!.textContent).toBe(locale === "en" ? "Undo" : "되돌리기");
  });

  it.each(["en", "ko"] as const)("never says in %s that the bot slept, forgot or deleted anything", async (locale) => {
    applyLocale(locale);
    for (const tidy of [setAside, brought(2), brought(1), { ...setAside, undoneAt: 1 }]) {
      await night({ tidy });
      const said = [host.textContent, ...[...host.querySelectorAll("[aria-label]")].map((each) => each.getAttribute("aria-label"))].join(" ");
      expect(said, "the chat says what the night does for the person").not.toMatch(/slept|sleep|dream|resting|forgot|deleted|잤|꿈|쉬는|삭제/i);
    }
  });

  it("opens the page with the list on a tap, and Undo opens nothing", async () => {
    const track = vi.spyOn(usageStats, "trackFeature");
    const onUndo = vi.fn();
    await night({ onUndo });
    await act(async () => host.querySelector<HTMLButtonElement>(".mm-undo")!.click());
    expect(onUndo).toHaveBeenCalledExactlyOnceWith();
    expect(store.dispatch).not.toHaveBeenCalled();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-row-button]")!.click());
    expect(track).toHaveBeenCalledExactlyOnceWith("memory.clean");
    expect(store.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "toggleSettings", open: true, memory: { cleanup: true } });
  });

  it.each([
    ["en", "in the chat", { tidy: { ...setAside, undoneAt: 1 } }, "Memory cleanup undone"],
    ["en", "on the page", { run: { ...run, undoneAt: 1, undoable: false } }, "Memory cleanup undone"],
    ["ko", "in the chat", { tidy: { ...setAside, undoneAt: 1 } }, "메모리 정리를 되돌렸어요"],
  ] as const)("in %s, undone %s, says so with nothing left to press", async (locale, _, props, sentence) => {
    applyLocale(locale);
    await night(props);
    expect(host.textContent).toBe(sentence);
    expect(host.querySelector("button")).toBeNull();
  });

  it("opens nothing for an older night, since the page shows the newest", async () => {
    await night({ tidy: { ...setAside, runId: "r0" } });
    expect(host.textContent).toBe("Memory tidied to stay sharp for youUndo");
    expect(host.querySelector("[data-row-button]")).toBeNull();
  });

  it("stands on the edge of a saved note's row, icon and text", async () => {
    await mount([createElement(MemorySaveChip, { key: "save", summary: "Likes tea", at: 1 }), createElement(MemoryTidyLine, { key: "night", bot: "atlas", tidy: setAside, run, onUndo: vi.fn() })]);
    const [save, row] = [host.querySelector(".lucide-brain")!, host.querySelector(".lucide-moon")!].map((icon) => ({ icon, box: icon.closest(".px-3")! }));
    const edge = (box: Element) => [...box.classList].filter((name) => /^(flex|gap-|border|p[xytblr]?-|m[xytblr]?-|text-)/.test(name));
    expect(edge(row!.box)).toEqual(edge(save!.box));
    expect(edge(save!.box)).toEqual(expect.arrayContaining(["flex", "gap-2", "px-3", "text-[13px]"]));
    expect(row!.icon.getAttribute("width")).toBe(save!.icon.getAttribute("width"));
  });
});

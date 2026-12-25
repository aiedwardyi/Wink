// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { applyLocale } from "@/lib/i18n";
import { NotedLines } from "./MemoryGroups";
import { MemoryCleanRow } from "./MemoryCleanRow";
import { MemoryTidyLine } from "./MemoryTidyLine";
import { MemoryCleanIcon } from "./MemoryCleanMotion";
import { noteMemoryFrame } from "@/lib/memory-clean-events";

const store = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("@/state/store", () => ({ useStoreDispatch: () => store.dispatch, useStore: () => store }));
const run = { runId: "r", at: new Date(2026, 10, 4).getTime(), files: ["MEMORY.md" as const], beforeBytes: 23757, afterBytes: 16388, merged: 5, replaced: 4, moved: 20, undoneAt: null, undoable: true };
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
async function mount(node: React.ReactNode) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div"); document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(node));
}
afterEach(async () => {
  await act(async () => root?.unmount()); host?.remove();
  applyLocale("en"); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
});

describe("cleanup copy", () => {
  it("offers Undo on an older night's line only while that night can be undone", async () => {
    const rest = { goAheads: 2, choices: 0, notes: 0, back: 0, beforeBytes: 9_000, afterBytes: 9_000 };
    const onUndo = vi.fn();
    const line = (runId: string) => createElement(MemoryTidyLine, { bot: "Ava", tidy: { runId, count: 0, rest }, run: { ...run, older: ["q"] }, onUndo });
    await mount(line("q"));
    expect(host.textContent).toBe("Memory tidied to stay sharp for youUndo");
    await act(async () => host.querySelector("button")!.click());
    expect(onUndo).toHaveBeenCalledOnce();
    await act(async () => root.render(line("p")));
    expect(host.textContent).toBe("Memory tidied to stay sharp for you");
  });
  it.each(["en", "ko"] as const)("keeps all parts in %s without sizes", async (locale) => {
    applyLocale(locale);
    await mount(createElement(MemoryCleanRow, { run, onUndo: vi.fn() }));
    expect(host.textContent).toContain(locale === "en" ? "Tidied Nov 4, nothing lost" : "11월 4일 정리, 빠진 내용 없음");
    expect(host.textContent).not.toContain("KB");
    for (const part of locale === "en" ? ["5 merged", "4 replaced by newer", "20 archived to memory/dreamed.md, still searchable"] : ["5줄 합침", "4줄 최신으로 교체", "20줄 memory/dreamed.md에 보관, 계속 검색돼요"]) expect(host.textContent).toContain(part);
    expect(host.querySelector(".whitespace-nowrap")?.textContent).toContain(locale === "en" ? "Undo" : "되돌리기");
    await act(async () => root.render(createElement(MemoryTidyLine, { bot: "Ava", tidy: { runId: "r", count: 3 }, run, onUndo: vi.fn() })));
    expect(host.textContent).not.toContain("KB");
    expect(host.textContent).toContain(locale === "en" ? "Ava: archived 3 old lines (still searchable). · Undo" : "Ava: 오래된 줄 3개 보관함 (계속 검색돼요). · 되돌리기");
    await act(async () => host.querySelector("button")!.click());
    expect(store.dispatch).toHaveBeenCalledWith({ type: "toggleSettings", open: true, memory: { cleanup: true } });
  });
  it.each(["en", "ko"] as const)("leaves what a night put to rest to its own line and says only what it archived in %s", async (locale) => {
    applyLocale(locale);
    const rest = { goAheads: 116, choices: 255, notes: 1, back: 2, beforeBytes: 88_000, afterBytes: 49_000, items: [{ text: "Sidebar width: 240 px", back: false }] };
    await mount(createElement(MemoryCleanRow, { run: { ...run, merged: 0, replaced: 0, moved: 3, rest }, onUndo: vi.fn() }));
    expect(host.textContent).toBe(locale === "en"
      ? "Tidied Nov 4, nothing lost · Undo3 archived to memory/dreamed.md, still searchable"
      : "11월 4일 정리, 빠진 내용 없음 · 되돌리기3줄 memory/dreamed.md에 보관, 계속 검색돼요");
  });
  it.each(["en", "ko"] as const)("shows a practice night the same line as would in %s", async (locale) => {
    applyLocale(locale);
    const rest = { goAheads: 116, choices: 255, notes: 1, back: 1, beforeBytes: 88_000, afterBytes: 49_000, items: [{ text: "Sidebar width: 240 px", back: false }] };
    const dream = { mode: "dry" as const, notes: { state: "checked" as const, items: [] }, asks: { threads: 0, skipped: 0, unchecked: 0, items: [] }, rest, runUntil: run.at, dropUntil: run.at };
    await mount(createElement(MemoryCleanRow, { run: { ...run, dream }, onUndo: vi.fn() }));
    expect(host.textContent).toContain(locale === "en"
      ? "116 old go-aheads, 255 small choices and 1 small note would no longer load (86 to 48 KB). Nothing deleted. 1 that rested would load again."
      : "이제 불러오지 않을 예정이에요: 지난 승인 116개, 작은 선택 255개, 작은 메모 1개 (86KB에서 48KB로). 지운 것은 없어요. 쉬던 1개는 다시 불러올 예정이에요.");
    expect(host.textContent).not.toMatch(/Would move 0|메모 0개/);
    expect(host.querySelectorAll("button")).toHaveLength(1);
    await act(async () => host.querySelector("button")!.click());
    expect(host.textContent).toContain("Sidebar width: 240 px");
  });
  it("keeps the details open to a dry run whose to-do checks did not finish", async () => {
    const dream = { mode: "dry" as const, notes: { state: "checked" as const, items: [] }, asks: { threads: 2, skipped: 1, unchecked: 2, items: [] }, runUntil: run.at, dropUntil: run.at };
    await mount(createElement(MemoryCleanRow, { run: { ...run, dream }, onUndo: vi.fn() }));
    expect(host.textContent).not.toContain("Nothing to move or close");
    await act(async () => host.querySelector("button")!.click());
    expect(host.textContent).toContain("1 busy chats not checked.");
    expect(host.textContent).toContain("2 to-dos' PRs not checked yet.");
  });
  it.each(["en", "ko"] as const)("names the judge that is out and when its usage resets in %s", async (locale) => {
    applyLocale(locale);
    const dream = { mode: "dry" as const, notes: { state: "no-model" as const, items: [], reason: { judge: "gemini" as const, why: "usage" as const, until: new Date(2026, 11, 3, 16).getTime() } }, asks: { threads: 0, skipped: 0, unchecked: 0, items: [] }, runUntil: run.at, dropUntil: run.at };
    await mount(createElement(MemoryCleanRow, { run: { ...run, dream }, onUndo: vi.fn() }));
    expect(host.textContent).toContain(locale === "en" ? "Notes not checked: Gemini is out of usage until Dec 3." : "메모를 확인하지 못했어요: Gemini 사용량이 12월 3일까지 소진됐어요.");
    await act(async () => root.render(createElement(MemoryCleanRow, { run: { ...run, dream: { ...dream, notes: { ...dream.notes, reason: { judge: "gemini" as const, why: "signed-out" as const } } } }, onUndo: vi.fn() })));
    expect(host.textContent).toContain(locale === "en" ? "Notes not checked: Gemini is signed out." : "메모를 확인하지 못했어요: Gemini에서 로그아웃됐어요.");
    await act(async () => root.render(createElement(MemoryCleanRow, { run: { ...run, dream: { ...dream, notes: { ...dream.notes, reason: { judge: "claude" as const, why: "usage" as const, until: new Date(2026, 11, 1, 9).getTime() } } } }, onUndo: vi.fn() })));
    expect(host.textContent).toContain(locale === "en" ? "Notes not checked: Claude is out of usage until Dec 1." : "메모를 확인하지 못했어요: Claude 사용량이 12월 1일까지 소진됐어요.");
  });
  it("omits zero-count details", async () => {
    await mount(createElement(MemoryCleanRow, { run: { ...run, merged: 0, replaced: 0 }, onUndo: vi.fn() }));
    expect(host.textContent).not.toContain("merged");
    expect(host.textContent).not.toContain("replaced");
  });
  it.each(["en", "ko"] as const)("words a line saved before it counted its lines without a number in %s", async (locale) => {
    applyLocale(locale);
    await mount(createElement(MemoryTidyLine, { bot: "Ava", tidy: { runId: "old" }, run, onUndo: vi.fn() }));
    expect(host.textContent).not.toContain("undefined");
    expect(host.textContent).toBe(locale === "en" ? "Tidied memory, nothing lost" : "메모리 정리됨, 빠진 내용 없음");
  });
  it("shows Undo only for the matching undoable run, and becomes inert after Undo", async () => {
    await mount(createElement(MemoryTidyLine, { bot: "Ava", tidy: { runId: "old", count: 1 }, run, onUndo: vi.fn() }));
    expect(host.querySelectorAll("button")).toHaveLength(1);
    await act(async () => root.render(createElement(MemoryTidyLine, { bot: "Ava", tidy: { runId: "r", count: 1, undoneAt: 1 }, run, onUndo: vi.fn() })));
    expect(host.textContent).toBe("Memory cleanup undone");
    expect(host.querySelector("button")).toBeNull();
    await act(async () => root.render(createElement(MemoryCleanRow, { run: { ...run, undoneAt: 1 }, onUndo: vi.fn() })));
    expect(host.textContent).toBe("Memory cleanup undone");
  });
});

describe("memory motion", () => {
  it("extends Recent to an older target and leaves a missing target untinted", async () => {
    const text = Array.from({ length: 8 }, (_, i) => `- Fact ${i} (noted 2026-11-0${i + 1})`).join("\n");
    const scroll = vi.fn();
    HTMLElement.prototype.scrollIntoView = scroll;
    await mount(createElement(NotedLines, { text, target: { target: { line: "- Fact 0 (noted 2026-11-01)" }, nonce: 1 } }));
    expect(host.querySelectorAll("li.mc-target")).toHaveLength(8);
    expect(host.querySelector(".mc-tint")?.parentElement?.textContent).toContain("Fact 0");
    expect(scroll).toHaveBeenCalledWith({ block: "center", behavior: "instant" });
    await act(async () => root.render(createElement(NotedLines, { text, target: { target: { line: "gone" }, nonce: 2 } })));
    expect(host.querySelector(".mc-tint")).toBeNull();
  });
  it("does not fade an existing line again when it is saved", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    await mount(createElement(NotedLines, { text: "- Existing (noted 2026-11-04)", botId: "existing", active: true }));
    await act(async () => noteMemoryFrame({ kind: "message", threadId: "e", message: { id: "again", tool: { name: "memory.save", lines: ["- Existing (noted 2026-11-04)"] } } }, { hydrated: true, bots: [{ id: "existing", threadId: "e", messages: [] }] }));
    expect(host.querySelector(".mc-in")).toBeNull();
  });
  it("never ripples on hydrate, replay or sync, and coalesces live saves", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    await mount(createElement(MemoryCleanIcon, { botId: "bot", active: true }));
    const message = { id: "new", at: Date.now(), role: "bot", kind: "activity", tool: { name: "memory.save", lines: ["- New"] } } as const;
    const bots = [{ id: "bot", threadId: "thread", messages: [] }];
    for (const frame of [{ kind: "hydrate", message }, { kind: "message", replayed: true, message }, { kind: "message", imported: true, message }, { kind: "memory.changed", botId: "bot" }]) {
      await act(async () => noteMemoryFrame({ ...frame, threadId: "thread" }, { hydrated: true, bots }));
      expect(host.querySelector(".mc-ripple")).toBeNull();
    }
    await act(async () => noteMemoryFrame({ kind: "message", threadId: "thread", message }, { hydrated: true, bots }));
    const ring = host.querySelector(".mc-ripple"); expect(ring).not.toBeNull();
    await act(async () => noteMemoryFrame({ kind: "message", threadId: "thread", message: { ...message, id: "new2" } }, { hydrated: true, bots }));
    expect(host.querySelector(".mc-ripple")).toBe(ring);
    await act(async () => ring!.dispatchEvent(new Event("animationend", { bubbles: true })));
    expect(host.querySelector(".mc-ripple")).toBeNull();
  });
  it("has no ripple in reduced motion and removes a still tint after two seconds", async () => {
    vi.useFakeTimers(); vi.stubGlobal("matchMedia", () => ({ matches: true }));
    await mount(createElement(NotedLines, { text: "- Seoul (noted 2026-11-04)", target: { target: { line: "Seoul" }, nonce: 1 } }));
    expect(host.querySelector(".mc-tint")).not.toBeNull();
    await act(async () => vi.advanceTimersByTime(2000));
    expect(host.querySelector(".mc-tint")).toBeNull();
  });
});

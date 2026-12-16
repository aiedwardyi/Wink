// @vitest-environment happy-dom
import { act, createElement, useImperativeHandle, type ComponentProps, type Ref } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import ChatRightPanel from "./ChatRightPanel";
import type { FileExplorerPane } from "./FileExplorerPane";

const { scrollTo, openMapFile } = vi.hoisted(() => ({ scrollTo: vi.fn(), openMapFile: vi.fn() }));
let select: ComponentProps<typeof FileExplorerPane>["onSelect"];
let folded: ReadonlySet<string>;
const renderDiff = vi.fn();
vi.mock("./CodePane", () => ({ useCodeWorkers: () => ({ reading: true }) }));
vi.mock("./CodeTree", () => ({ openMapFile }));
vi.mock("./FileExplorerPane", () => ({
  FileExplorerPane({ onSelect }: ComponentProps<typeof FileExplorerPane>) { select = onSelect; return null; },
}));
vi.mock("./StyledDiffCodeView", () => ({
  parseChanges: () => ({ files: [{ name: "index.ts", type: "change" }, { name: "gone.ts", type: "deleted" }] }),
  StyledDiffCodeView({ viewerRef, collapsed }: { viewerRef: Ref<{ scrollTo: typeof scrollTo }>; collapsed: ReadonlySet<string> }) {
    useImperativeHandle(viewerRef, () => ({ scrollTo }));
    renderDiff();
    folded = collapsed;
    return null;
  },
}));

it("jumps to changed and deleted diffs on desktop and edits the same file from All files", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ogb", { platform: "win32" });
  vi.stubGlobal("fetch", async () => Response.json({ git: true, patch: "", added: [] }));
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(ChatRightPanel, { botId: "bot", threadId: "task", active: true })));
    await act(async () => host.querySelector<HTMLButtonElement>(".project-toolbar [aria-expanded]")!.click());
    await vi.waitFor(async () => { await act(async () => {}); expect(select).toBeDefined(); });
    await act(async () => host.querySelector<HTMLButtonElement>(".project-toolbar button[aria-label]")!.click());
    for (const name of ["index.ts", "gone.ts"]) {
      expect(folded.has(name)).toBe(true);
      await act(async () => select(name, true));
      expect(scrollTo).toHaveBeenLastCalledWith({ type: "item", id: name, align: "start" });
      expect(folded.has(name)).toBe(false);
      // Another render here restores the old scroll anchor before the jump settles.
      expect(renderDiff.mock.invocationCallOrder.at(-1)).toBeLessThan(scrollTo.mock.invocationCallOrder.at(-1)!);
    }
    const paints = renderDiff.mock.calls.length;
    await act(async () => select("index.ts", true));
    expect(renderDiff).toHaveBeenCalledTimes(paints);
    expect(scrollTo).toHaveBeenLastCalledWith({ type: "item", id: "index.ts", align: "start" });
    expect(openMapFile).not.toHaveBeenCalled();
    await act(async () => select("index.ts", false));
    expect(openMapFile).toHaveBeenCalledWith("/api/bots/bot/map", "", "task", "index.ts");
    expect(scrollTo).toHaveBeenCalledTimes(3);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

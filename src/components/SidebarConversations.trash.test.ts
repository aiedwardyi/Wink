// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import * as store from "@/state/store";
import { applyLocale } from "@/lib/i18n";
import { RecentlyDeletedPanel } from "./SidebarConversations";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const box = "bot:fern:sprig";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

it("emptying the trash permanently removes private drafts in the open window", async () => {
  applyLocale("en");
  const saved = await import("@/lib/drafts");
  saved.setDraft(localStorage, box, "private");
  saved.setDraft(localStorage, "bot:fern2:other", "other");
  vi.spyOn(store, "useStoreDispatch").mockReturnValue(vi.fn());
  const api = vi.spyOn(store, "api").mockImplementation(async path => path === "/api/bot-trash/empty"
    ? { emptied: 1, removed: [{ botId: "fern", threadIds: ["sprig"] }] } : {});
  const changed = vi.fn();
  const root = createRoot(document.createElement("div"));
  const click = (label: string) => act(async () => {
    [...document.querySelectorAll("button")].find(el => el.textContent === label)!.click();
  });
  try {
    await act(async () => root.render(createElement(RecentlyDeletedPanel, {
      bots: [{ id: "fern", name: "Fern", color: "green", daysLeft: 2 }],
      closing: false, onClose: vi.fn(), onChanged: changed, onRestored: vi.fn(),
    })));
    await click("Empty now");
    await click("Delete for good");
    await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
    expect(api).toHaveBeenCalledWith("/api/bot-trash/empty", { method: "POST" });
    expect(saved.storedDraft("bot:fern2:other")).toBe("other");
    expect(saved.storedDraft(box)).toBe("");
  } finally {
    act(() => root.unmount());
  }
});

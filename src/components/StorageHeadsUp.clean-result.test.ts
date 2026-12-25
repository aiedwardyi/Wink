// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { resetAiUpdates } from "@/lib/ai-updates";
import { I18nProvider, persistPreference } from "@/lib/i18n";
import { publishStorageReport } from "@/lib/storage-headsup";
import * as stats from "@/lib/usage-stats";
import { StorageHeadsUp } from "./StorageHeadsUp";

afterEach(() => {
  Reflect.deleteProperty(window, "ogb");
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it("keeps a pending cleanup result on the first warning card press when an older report lands meanwhile", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", (media: string) => ({
    media, matches: false, addEventListener() {}, removeEventListener() {},
  }));
  Object.defineProperty(window, "ogb", { configurable: true, value: { platform: "win32" } });
  resetAiUpdates();
  persistPreference("en");
  const first = vi.fn(), second = vi.fn();
  const press = vi.spyOn(stats, "trackButton").mockReturnValueOnce(first).mockReturnValueOnce(second);
  const big = { at: 1, total: 42 * 1024 ** 3, bots: [], cleaned: null, measuring: false, cleaning: false };
  let posts = 0;
  let finish!: (response: Response) => void;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/storage") return Response.json(big);
    if (url === "/api/storage/clean" && init?.method === "POST") {
      posts++;
      return new Promise<Response>(resolve => { finish = resolve; });
    }
    return Response.json({}, { status: 404 });
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const click = (selector: string, label: string) => act(async () => {
    const button = [...document.querySelectorAll<HTMLButtonElement>(selector)].find(b => b.textContent?.trim() === label);
    expect(button?.disabled).toBe(false);
    button!.click();
  });
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(StorageHeadsUp))));
    await click("[data-storage-card] button", "Clean up");
    await click('[role="dialog"] button', "Clean up");
    expect(host.querySelector("[data-storage-card=cleaning]")).not.toBeNull();
    // Settings read the size before the cleanup reached the worker.
    await act(async () => publishStorageReport({ ...big, failed: false, drive: null }));
    await click("[data-storage-card] button", "Clean up");
    await click('[role="dialog"] button', "Cancel");
    expect(press).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledWith("cancelled");
    expect(posts).toBe(1);
    await act(async () => finish(Response.json({ ...big, cleaning: true })));
    expect([first.mock.calls, second.mock.calls]).toEqual([[["ok"]], [["cancelled"]]]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

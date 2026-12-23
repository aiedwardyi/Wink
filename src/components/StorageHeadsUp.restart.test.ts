// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { resetAiUpdates } from "@/lib/ai-updates";
import { I18nProvider, persistPreference } from "@/lib/i18n";
import { readStorageSnooze } from "@/lib/storage-headsup";
import { StorageHeadsUp } from "./StorageHeadsUp";

const day = 24 * 60 * 60_000;
const gb = 1024 ** 3;

afterEach(() => {
  resetAiUpdates();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each(["en", "ko"] as const)("the only X on an almost-full drive with zero leftovers snoozes across restarts (%s)", async (locale) => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ogb", { platform: "win32" });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("fetch", async (url: string) => {
    expect(url).toBe("/api/storage");
    return Response.json({
      measuring: false, cleaning: false, cleaned: null, at: Date.now(), total: 0, bots: [],
      drive: { free: 18 * gb, total: 500 * gb },
    });
  });
  persistPreference(locale);
  const host = document.createElement("div");
  const card = () => host.querySelector('[data-storage-card="full"]');
  async function start() {
    const root = createRoot(host);
    await act(async () => root.render(createElement(I18nProvider, null, createElement(StorageHeadsUp))));
    return root;
  }
  const first = await start();
  const now = Date.now();
  try {
    expect(card()?.textContent).toContain(locale === "en" ? "Nothing to clean" : "정리할 게 없어요");
    expect(card()?.querySelectorAll("button")).toHaveLength(1);
    await act(async () => card()!.querySelector("button")!.click());
    expect(card()).toBeNull();
    expect.soft(readStorageSnooze()).toBe(now + 7 * day);
  } finally {
    await act(async () => first.unmount());
  }
  resetAiUpdates();
  vi.setSystemTime(now + day);
  const second = await start();
  try {
    expect(card()).toBeNull();
  } finally {
    await act(async () => second.unmount());
  }
});

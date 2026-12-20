// @vitest-environment happy-dom
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { AI_DONE_CARD_MS, checkAiUpdate, resetAiUpdates } from "@/lib/ai-updates";
import * as stats from "@/lib/usage-stats";
import { HEADS_UP_GAP_MS } from "@/lib/heads-up-gap";
import { I18nProvider, persistPreference } from "@/lib/i18n";
import { readStorageSnooze } from "@/lib/storage-headsup";
import type { UpdaterState } from "@/lib/updater";
import { StoreProvider, useStore, type InstanceInfo } from "@/state/store";

import { StorageHeadsUp } from "./StorageHeadsUp";

const GB = 1024 ** 3;
const DAY_MS = 24 * 60 * 60 * 1000;

interface StubReport {
  measuring: boolean;
  cleaning: boolean;
  failed?: boolean;
  at: number | null;
  total: number;
  bots: { botId: string | null; bytes: number; folders: number }[];
  drive?: { free: number; total: number } | null;
  cleaned: {
    at: number;
    freed: number;
    removed: number;
    kept: { reason: "inUse" | "dirty" | "unpushed" | "pinned" | "unsure"; count: number; names: string[] }[];
  } | null;
}

const okReport: StubReport = {
  measuring: false,
  cleaning: false,
  at: 1,
  total: 8 * GB,
  bots: [{ botId: "bot-1", bytes: 8 * GB, folders: 4 }],
  drive: { free: 200 * GB, total: 500 * GB },
  cleaned: null,
};

const bigReport: StubReport = {
  ...okReport,
  total: 42 * GB,
  bots: [{ botId: "bot-1", bytes: 42 * GB, folders: 20 }],
};

const fullReport: StubReport = {
  ...okReport,
  total: 2 * GB,
  drive: { free: 18 * GB, total: 500 * GB },
};

const cleanedEmpty: StubReport = {
  ...okReport,
  total: 0,
  bots: [],
  cleaned: { at: 2, freed: 38 * GB, removed: 112, kept: [] },
};

const cleanedKept: StubReport = {
  ...okReport,
  total: 4 * GB,
  bots: [{ botId: "bot-1", bytes: 4 * GB, folders: 6 }],
  cleaned: {
    at: 2,
    freed: 38 * GB,
    removed: 112,
    kept: [
      { reason: "inUse", count: 2, names: ["a", "b"] },
      { reason: "dirty", count: 3, names: ["c", "d", "e"] },
      { reason: "unpushed", count: 1, names: ["f"] },
    ],
  },
};

// SAFETY: the update check and card read only these fields.
const claude = { instanceId: "claudeAgent-main", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available", version: "2.1.200" } } as InstanceInfo;
const aiOffer = { status: "available", installed: "2.1.200", latest: "2.1.204" };

class FakeEventSource {
  onmessage = null;
  close() {}
}

let phone = false;
let winkState: UpdaterState = { status: "idle" };
let pushUpdater: (state: UpdaterState) => void = () => {};
let onStorageGet: () => Promise<Response> | Response = () => Response.json(okReport);
let onStorageClean: () => Promise<Response> | Response = () => Response.json(cleanedEmpty);
let aiPostStatus = "failed";
const fetchCalls: { url: string; method: string }[] = [];

function stubDesktop(withUpdater = true) {
  // Every useUpdaterState subscribes on its own, so a push reaches each one.
  const listeners = new Set<(state: UpdaterState) => void>();
  pushUpdater = (state) => {
    for (const listener of listeners) listener(state);
  };
  const updater = {
    check: vi.fn(async () => {}),
    download: vi.fn(async () => {}),
    install: vi.fn(async () => {}),
    onState: (cb: (state: UpdaterState) => void) => {
      listeners.add(cb);
      cb(winkState);
      return () => void listeners.delete(cb);
    },
  };
  Object.defineProperty(window, "ogb", {
    value: withUpdater ? { platform: "win32", updater } : { platform: "win32" },
    configurable: true,
    writable: true,
  });
}

let host: HTMLDivElement;
let root: Root | null = null;

async function mount(withStore = false) {
  const SettingsProbe = () => {
    const { state } = useStore();
    return createElement("output", { "data-probe": "" }, JSON.stringify({
      open: state.appSettingsOpen,
      section: state.appSettingsSection,
      storage: state.appSettingsStorage,
    }));
  };
  const body = withStore
    ? createElement(StoreProvider, null, createElement(Fragment, null, createElement(StorageHeadsUp), createElement(SettingsProbe)))
    : createElement(StorageHeadsUp);
  root = createRoot(host);
  await act(async () => root!.render(createElement(I18nProvider, null, body)));
}

async function unmount() {
  if (!root) return;
  const current = root;
  root = null;
  await act(async () => current.unmount());
}

beforeEach(() => {
  phone = false;
  winkState = { status: "idle" };
  pushUpdater = () => {};
  onStorageGet = () => Response.json(okReport);
  onStorageClean = () => Response.json(cleanedEmpty);
  aiPostStatus = "failed";
  fetchCalls.length = 0;
  resetAiUpdates();
  localStorage.clear();
  persistPreference("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: phone && query.includes("max-width"),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    fetchCalls.push({ url, method });
    if (url === "/api/storage" && method === "GET") return onStorageGet();
    if (url === "/api/storage/clean" && method === "POST") return onStorageClean();
    if (url === "/api/instances/claudeAgent-main/update") return Response.json({ update: method === "POST" ? { ...aiOffer, status: aiPostStatus } : aiOffer });
    return Response.json({ error: `no route ${url}` }, { status: 404 });
  });
  host = document.body.appendChild(document.createElement("div"));
  stubDesktop();
});

afterEach(async () => {
  await unmount();
  host.remove();
  Reflect.deleteProperty(window, "ogb");
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const storageCalls = () => fetchCalls.filter((call) => call.url.startsWith("/api/storage"));

it("shows the card when old bot work passes 20 GB and stays quiet at 20 GB", async () => {
  onStorageGet = () => Response.json({ ...okReport, total: 20 * GB });
  await mount();
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  await unmount();

  onStorageGet = () => Response.json(bigReport);
  await mount();
  const card = host.querySelector("[data-storage-card]")!;
  expect(card.getAttribute("data-storage-card")).toBe("big");
  expect(card.textContent).toContain("Old bot work is using 42 GB");
  expect(card.querySelector("[data-update-logo]")?.className).toContain("text-warning");
  const buttons = [...card.querySelectorAll("button")];
  expect(buttons.map((button) => button.textContent?.trim() || button.getAttribute("title"))).toEqual(["Later", "Clean up", "Later"]);
});

it("shows the almost-full card when the drive drops under 10% free and stays quiet at 10%", async () => {
  onStorageGet = () => Response.json({ ...okReport, total: 2 * GB, drive: { free: 50 * GB, total: 500 * GB } });
  await mount();
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  await unmount();

  onStorageGet = () => Response.json(fullReport);
  await mount();
  const card = host.querySelector("[data-storage-card]")!;
  expect(card.getAttribute("data-storage-card")).toBe("full");
  expect(card.textContent).toContain("Only 18 GB left on this PC");
  await unmount();

  // Drive under 10% free takes precedence even when old bot work also passes 20 GB.
  onStorageGet = () => Response.json({ ...bigReport, drive: { free: 18 * GB, total: 500 * GB } });
  await mount();
  expect(host.querySelector("[data-storage-card]")?.getAttribute("data-storage-card")).toBe("full");
  expect(host.textContent).toContain("Only 18 GB left on this PC");
});

it("snoozes the almost-full card with only X when there is nothing to clean", async () => {
  vi.useFakeTimers();
  onStorageGet = () => Response.json({ ...fullReport, total: 0, bots: [] });
  await mount();
  const card = host.querySelector('[data-storage-card="full"]')!;
  expect(card.textContent).toContain("Only 18 GB left on this PC");
  expect(card.textContent).toContain("Nothing to clean");
  expect(card.textContent).not.toContain("0 B");
  expect(card.querySelectorAll("button")).toHaveLength(1);
  await act(async () => card.querySelector<HTMLButtonElement>('button[title="Later"]')!.click());
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  expect(readStorageSnooze()).toBe(Date.now() + 7 * DAY_MS);
  await act(async () => { await checkAiUpdate(claude); });
  expect(updateCard()).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(HEADS_UP_GAP_MS));
  expect(updateCard()).not.toBeNull();
});

it("renders Korean copy matching the drawing", async () => {
  persistPreference("ko");
  onStorageGet = () => Response.json(bigReport);
  await mount();
  const card = host.querySelector("[data-storage-card]")!;
  expect(card.textContent).toContain("오래된 봇 작업이 42 GB예요");
  expect([...card.querySelectorAll("button")].map((b) => b.textContent?.trim() || b.getAttribute("title"))).toEqual(["나중에", "정리", "나중에"]);
  await unmount();

  onStorageGet = () => Response.json(fullReport);
  await mount();
  expect(host.textContent).toContain("이 PC에 18 GB만 남았어요");
});

it("Later hides the card for 7 days and it returns after 7 days", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-18T12:00:00Z"));
  onStorageGet = () => Response.json(bigReport);
  await mount();
  const later = [...host.querySelectorAll<HTMLButtonElement>("[data-storage-card] button")].find((b) => b.textContent?.trim() === "Later")!;
  await act(async () => later.click());
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  await unmount();

  // A remount just before expiry waits for the scheduled check.
  fetchCalls.length = 0;
  vi.setSystemTime(new Date("2026-12-18T12:00:00Z").getTime() + 7 * DAY_MS - 60_000);
  await mount();
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  expect(storageCalls()).toEqual([]);
  await unmount();

  vi.setSystemTime(new Date("2026-12-18T12:00:00Z").getTime() + 7 * DAY_MS);
  await mount();
  expect(host.querySelector("[data-storage-card]")?.textContent).toContain("Old bot work is using 42 GB");
});

it.each([["big", bigReport], ["full", fullReport]] as const)("X keeps an unchanged %s warning quiet across restarts", async (_, report) => {
  vi.useFakeTimers();
  onStorageGet = () => Response.json(report);
  await mount();
  const now = Date.now();
  const closeX = host.querySelector<HTMLButtonElement>('[data-storage-card] button[title="Later"]')!;
  await act(async () => closeX.click());
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(30 * 60_000));
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  await unmount();

  vi.setSystemTime(now + 6 * DAY_MS);
  await mount();
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  expect(readStorageSnooze()).toBe(now + 7 * DAY_MS);
});

it("stays quiet on phones and non-desktop browsers", async () => {
  onStorageGet = () => Response.json(bigReport);

  phone = true;
  await mount();
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  expect(storageCalls()).toEqual([]);
  await unmount();

  phone = false;
  Reflect.deleteProperty(window, "ogb");
  await mount();
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  expect(storageCalls()).toEqual([]);
});

const updateCard = () => host.querySelector("[data-ai-update], img[data-update-logo]");
const laterOnUpdateCard = () => [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Later" && !b.closest("[data-storage-card]"))!;

it("shows one card at a time with an update card: update first, then storage an hour after Later", async () => {
  vi.useFakeTimers();
  winkState = { status: "available", version: "1.0.347" };
  onStorageGet = () => Response.json(bigReport);
  await mount();
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  expect(host.textContent).toContain("1.0.347");

  await act(async () => laterOnUpdateCard().click());
  expect(host.textContent).not.toContain("1.0.347");
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(HEADS_UP_GAP_MS - 1));
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(host.querySelector("[data-storage-card]")?.textContent).toContain("Old bot work is using 42 GB");
});

it("the storage card waiting behind an update round stays hidden for the hour after the done card closes itself", async () => {
  vi.useFakeTimers();
  aiPostStatus = "updated";
  await checkAiUpdate(claude);
  onStorageGet = () => Response.json(bigReport);
  await mount();
  const update = [...host.querySelectorAll<HTMLButtonElement>("[data-ai-update] button")].find((b) => b.textContent?.trim() === "Update")!;
  await act(async () => update.click());
  await act(async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); });
  expect(host.querySelector("[data-ai-update]")?.getAttribute("data-ai-update")).toBe("done");
  await act(async () => vi.advanceTimersByTimeAsync(AI_DONE_CARD_MS));
  expect(updateCard()).toBeNull();
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(HEADS_UP_GAP_MS));
  expect(host.querySelector("[data-storage-card]")?.getAttribute("data-storage-card")).toBe("big");
});

it("closing the storage card keeps an AI update found right after it quiet for the hour", async () => {
  vi.useFakeTimers();
  onStorageGet = () => Response.json(bigReport);
  await mount();
  const later = [...host.querySelectorAll<HTMLButtonElement>("[data-storage-card] button")].find((b) => b.textContent?.trim() === "Later")!;
  await act(async () => later.click());
  await act(async () => { await checkAiUpdate(claude); });
  expect(updateCard()).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(HEADS_UP_GAP_MS));
  expect(host.querySelector("[data-ai-update]")?.getAttribute("data-ai-update")).toBe("available");
});

it("does not replace an active Wink download or restart card", async () => {
  winkState = { status: "downloading", version: "1.0.347", percent: 40 };
  onStorageGet = () => Response.json(bigReport);
  await mount();
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  expect(host.textContent).toContain("40%");

  await act(async () => pushUpdater({ status: "downloaded", version: "1.0.347" }));
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  expect(host.textContent).toContain("1.0.347");
});

for (const [kind, report] of [["big", bigReport], ["full", fullReport]] as const) {
  for (const background of [false, true]) {
    it(`a downloaded Wink update waiting for Restart shows before the ${kind} storage card${background ? " (downloaded in the background)" : ""}`, async () => {
      winkState = { status: "downloaded", version: "1.0.347", background };
      onStorageGet = () => Response.json(report);
      await mount();
      expect(host.querySelector("[data-storage-card]")).toBeNull();
      expect(updateCard()).not.toBeNull();
      expect(host.textContent).toContain("1.0.347");

      await act(async () => laterOnUpdateCard().click());
      expect(updateCard()).toBeNull();
      expect(host.querySelector("[data-storage-card]")?.getAttribute("data-storage-card")).toBe(kind === "full" ? kind : undefined);
    });
  }
}

it("an AI update offer shows before the storage card; the storage card follows its Later", async () => {
  await checkAiUpdate(claude);
  onStorageGet = () => Response.json(fullReport);
  await mount();
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  expect(host.querySelector("[data-ai-update]")?.getAttribute("data-ai-update")).toBe("available");

  await act(async () => laterOnUpdateCard().click());
  expect(updateCard()).toBeNull();
  expect(host.querySelector("[data-storage-card]")?.getAttribute("data-storage-card")).toBe("full");
});

it("an AI update that didn't finish keeps the spot until its Later, then the almost-full storage card shows", async () => {
  await checkAiUpdate(claude);
  onStorageGet = () => Response.json(fullReport);
  await mount();
  const update = [...host.querySelectorAll<HTMLButtonElement>("[data-ai-update] button")].find((b) => b.textContent?.trim() === "Update")!;
  await act(async () => update.click());
  await act(async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); });
  expect(host.querySelector("[data-ai-update]")?.getAttribute("data-ai-update")).toBe("failed");
  expect(host.querySelector("[data-storage-card]")).toBeNull();

  await act(async () => laterOnUpdateCard().click());
  expect(updateCard()).toBeNull();
  expect(host.querySelector("[data-storage-card]")?.getAttribute("data-storage-card")).toBe("full");
});

it("an update error shows before the storage card, and the storage card shows once nothing is left to show", async () => {
  winkState = { status: "error", message: "net::ERR_INTERNET_DISCONNECTED" };
  onStorageGet = () => Response.json(bigReport);
  await mount();
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  expect(updateCard()).not.toBeNull();

  await act(async () => pushUpdater({ status: "checking" }));
  expect(updateCard()).toBeNull();
  expect(host.querySelector("[data-storage-card]")?.getAttribute("data-storage-card")).toBe("big");
});

for (const state of ["cleaning", "done"]) {
  it.each(["Wink", "AI"])(`shows the %s update before the ${state} card and brings it back after Later`, async (kind) => {
    let report = bigReport;
    onStorageGet = () => Response.json(report);
    onStorageClean = () => {
      report = state === "cleaning" ? { ...bigReport, cleaning: true } : cleanedEmpty;
      return Response.json(report);
    };
    await mount();
    await cleanUp();
    const storage = () => host.querySelector("[data-storage-card]")?.getAttribute("data-storage-card");
    expect(storage()).toBe(state);

    if (kind === "Wink") await act(async () => pushUpdater({ status: "downloaded", version: "1.0.347" }));
    else await act(async () => { await checkAiUpdate(claude); });
    expect(host.textContent).toContain(kind === "Wink" ? "1.0.347" : "Claude");
    expect(storage()).toBeUndefined();

    await act(async () => laterOnUpdateCard().click());
    expect(updateCard()).toBeNull();
    expect(storage()).toBe(state);
  });
}

it("phones show neither card", async () => {
  phone = true;
  Reflect.deleteProperty(window, "ogb");
  onStorageGet = () => Response.json(bigReport);
  await mount();
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  expect(updateCard()).toBeNull();
});

const askToClean = () => act(async () =>
  [...host.querySelectorAll<HTMLButtonElement>("[data-storage-card] button")].find((b) => b.textContent?.trim() === "Clean up")!.click());

async function cleanUp() {
  await askToClean();
  const dialog = document.querySelector('[role="dialog"]')!;
  const confirm = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Clean up")!;
  await act(async () => confirm.click());
}

it("asks before cleaning and shows old work, not free space, on an almost-full drive", async () => {
  onStorageGet = () => Response.json(fullReport);
  await mount();
  for (const dismiss of ["Escape", "backdrop"]) {
    await askToClean();
    expect(storageCalls()).toEqual([{ url: "/api/storage", method: "GET" }]);
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.querySelector("h2")?.textContent).toBe("Clean up old bot work?");
    expect(dialog.textContent).toContain("Old bot work is using 2.0 GB.");
    await act(async () => {
      if (dismiss === "Escape") window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      else dialog.parentElement!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(storageCalls()).toHaveLength(1);
    expect(host.querySelector("[data-storage-card]")).not.toBeNull();
  }
});

it("Clean up shows the progress bar with no buttons or X, then Freed with X", async () => {
  vi.useFakeTimers();
  let state: StubReport = bigReport;
  onStorageGet = () => Response.json(state);
  onStorageClean = () => {
    state = { ...bigReport, cleaning: true };
    return Response.json(state);
  };
  await mount();
  const press = vi.spyOn(stats, "trackButton");
  await cleanUp();
  expect(press).toHaveBeenCalledExactlyOnceWith("clean-up");
  press.mockRestore();
  expect(storageCalls().filter((call) => call.method === "POST")).toEqual([{ url: "/api/storage/clean", method: "POST" }]);
  const cleaning = host.querySelector("[data-storage-card]")!;
  expect(cleaning.getAttribute("data-storage-card")).toBe("cleaning");
  expect(cleaning.textContent).toContain("Cleaning up…");
  expect(cleaning.querySelectorAll("button")).toHaveLength(0);
  expect(cleaning.querySelector(".animate-pulse")).not.toBeNull();

  state = cleanedEmpty;
  await act(async () => vi.advanceTimersByTimeAsync(1500));
  const done = host.querySelector("[data-storage-card]")!;
  expect(done.getAttribute("data-storage-card")).toBe("done");
  expect(done.textContent).toContain("Freed 38 GB");
  expect(done.querySelector("[data-update-logo]")?.className).toContain("text-success");
  const close = done.querySelector<HTMLButtonElement>('button[title="Close"]')!;
  expect(done.querySelectorAll("button")).toHaveLength(1);
  await act(async () => close.click());
  expect(host.querySelector("[data-storage-card]")).toBeNull();
});

it("comes back once when the drive gets almost full after Close, and a second Close holds until Wink restarts", async () => {
  vi.useFakeTimers();
  let state: StubReport = bigReport;
  onStorageGet = () => Response.json(state);
  const card = () => host.querySelector("[data-storage-card]");
  const press = (label: string) => act(async () =>
    [...host.querySelectorAll<HTMLButtonElement>("[data-storage-card] button")].find((b) => b.textContent?.trim() === label || b.title === label)!.click());
  await mount();
  await cleanUp();
  expect(card()?.getAttribute("data-storage-card")).toBe("done");
  await press("Close");
  expect(card()).toBeNull();

  state = { ...okReport, drive: { free: 60 * GB, total: 500 * GB } };
  await act(async () => vi.advanceTimersByTimeAsync(30 * 60_000));
  expect(card()).toBeNull();

  state = fullReport;
  await act(async () => vi.advanceTimersByTimeAsync(30 * 60_000));
  expect(card()?.textContent).toContain("Only 18 GB left on this PC");
  await cleanUp();
  await press("Close");
  await act(async () => vi.advanceTimersByTimeAsync(60 * 60_000));
  expect(card()).toBeNull();
  await unmount();

  await mount();
  expect(card()?.getAttribute("data-storage-card")).toBe("full");
});

it.each(["Later", "X"])("after %s the almost-full card returns at the first half-hour check inside the quiet hour", async (label) => {
  vi.useFakeTimers();
  let state: StubReport = { ...bigReport, drive: { free: 70 * GB, total: 500 * GB } };
  onStorageGet = () => Response.json(state);
  const card = () => host.querySelector("[data-storage-card]");
  await mount();
  expect(card()?.getAttribute("data-storage-card")).toBe("big");
  const action = [...card()!.querySelectorAll("button")].find((b) => label === "X" ? b.title === "Later" : b.textContent?.trim() === label)!;
  await act(async () => action.click());
  state = { ...okReport, drive: { free: 40 * GB, total: 500 * GB } };
  await act(async () => vi.advanceTimersByTimeAsync(30 * 60_000 - 1));
  expect(card()).toBeNull();
  expect(storageCalls()).toHaveLength(1);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(card()?.getAttribute("data-storage-card")).toBe("full");
  expect(storageCalls()).toHaveLength(2);
  await act(async () => card()!.querySelector<HTMLButtonElement>('button[title="Later"]')!.click());
  await act(async () => vi.advanceTimersByTimeAsync(90 * 60_000));
  expect(card()).toBeNull();
});

it("Later checks unchanged 14% free every half hour and stays quiet for seven days", async () => {
  vi.useFakeTimers();
  onStorageGet = () => Response.json({ ...bigReport, drive: { free: 70 * GB, total: 500 * GB } });
  await mount();
  const later = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Later")!;
  await act(async () => later.click());
  await act(async () => vi.advanceTimersByTimeAsync(7 * DAY_MS - 1));
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  expect(storageCalls()).toHaveLength(7 * 48);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(host.querySelector("[data-storage-card]")?.getAttribute("data-storage-card")).toBe("big");
});

it("X keeps an unchanged big warning hidden past the quiet hour", async () => {
  vi.useFakeTimers();
  onStorageGet = () => Response.json(bigReport);
  await mount();
  await act(async () => host.querySelector<HTMLButtonElement>('[data-storage-card] button[title="Later"]')!.click());
  await act(async () => vi.advanceTimersByTimeAsync(90 * 60_000));
  expect(storageCalls()).toHaveLength(4);
  expect(host.querySelector("[data-storage-card]")).toBeNull();
});

it("X on the big card closes it and it comes back once when the drive gets almost full", async () => {
  vi.useFakeTimers();
  // 14% free with old work past 20 GB: the big card, not almost-full.
  let state: StubReport = { ...bigReport, drive: { free: 70 * GB, total: 500 * GB } };
  onStorageGet = () => Response.json(state);
  const card = () => host.querySelector("[data-storage-card]");
  await mount();
  expect(card()?.getAttribute("data-storage-card")).toBe("big");
  const closeX = card()!.querySelectorAll<HTMLButtonElement>("button")[0]!;
  await act(async () => closeX.click());
  expect(card()).toBeNull();

  // Unchanged warning stays closed.
  await act(async () => vi.advanceTimersByTimeAsync(30 * 60_000));
  expect(card()).toBeNull();

  // 8% free at the second check.
  state = { ...okReport, total: 2 * GB, drive: { free: 40 * GB, total: 500 * GB } };
  await act(async () => vi.advanceTimersByTimeAsync(30 * 60_000));
  expect(card()?.getAttribute("data-storage-card")).toBe("full");
  expect(card()?.textContent).toContain("Only 40 GB left on this PC");

  // A second close holds for the session.
  await act(async () => card()!.querySelectorAll<HTMLButtonElement>("button")[0]!.click());
  expect(card()).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(60 * 60_000));
  expect(card()).toBeNull();
});

it("closing a Clean up result while the drive is almost full keeps the unchanged card closed", async () => {
  vi.useFakeTimers();
  let state: StubReport = fullReport;
  onStorageGet = () => Response.json(state);
  onStorageClean = () => Response.json({
    ...fullReport,
    total: 0,
    bots: [],
    cleaned: { at: 2, freed: 38 * GB, removed: 5, kept: [] },
  });
  await mount();
  expect(host.querySelector("[data-storage-card]")?.getAttribute("data-storage-card")).toBe("full");
  await cleanUp();
  expect(host.querySelector("[data-storage-card]")?.getAttribute("data-storage-card")).toBe("done");
  const close = host.querySelector<HTMLButtonElement>('button[title="Close"]')!;
  await act(async () => close.click());
  expect(host.querySelector("[data-storage-card]")).toBeNull();

  // The drive is still almost full on the next report: the unchanged card stays closed.
  await act(async () => vi.advanceTimersByTimeAsync(30 * 60_000));
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(30 * 60_000));
  expect(host.querySelector("[data-storage-card]")).toBeNull();
});

it("shows Nothing to clean and the kept folders when cleanup frees no space", async () => {
  onStorageGet = () => Response.json(bigReport);
  onStorageClean = () => Response.json({
    ...bigReport,
    cleaned: { at: 2, freed: 0, removed: 0, kept: [{ reason: "dirty", count: 3, names: ["a", "b", "c"] }] },
  });
  await mount();
  await cleanUp();
  const card = host.querySelector('[data-storage-card="stayed"]')!;
  expect(card.textContent).toContain("Nothing to clean");
  expect(card.textContent).not.toContain("0 B");
  expect(card.textContent).toContain("Kept 3 folders a bot may still need.");
  expect(card.textContent).toContain("See why");
  expect(card.textContent).not.toContain("This PC has more room now.");
});

it("shows only Nothing to clean when cleanup frees no space and keeps no folders", async () => {
  onStorageGet = () => Response.json(bigReport);
  onStorageClean = () => Response.json({ ...cleanedEmpty, cleaned: { at: 2, freed: 0, removed: 0, kept: [] } });
  await mount();
  await cleanUp();
  const card = host.querySelector('[data-storage-card="done"]')!;
  expect(card.textContent).toBe("Nothing to clean");
  expect(card.textContent).not.toContain("0 B");
});

it("shows kept folders and See why opens Settings at the Storage row", async () => {
  onStorageGet = () => Response.json(bigReport);
  onStorageClean = () => Response.json(cleanedKept);
  await mount(true);
  await cleanUp();

  const stayed = host.querySelector("[data-storage-card]")!;
  expect(stayed.getAttribute("data-storage-card")).toBe("stayed");
  expect(stayed.textContent).toContain("Freed 38 GB");
  expect(stayed.textContent).toContain("Kept 6 folders a bot may still need.");
  expect(stayed.querySelector("[data-update-logo]")?.className).toContain("text-success");
  const seeWhy = [...stayed.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "See why")!;
  await act(async () => seeWhy.click());
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  expect(JSON.parse(host.querySelector("[data-probe]")!.textContent!)).toEqual({
    open: true,
    section: "general",
    storage: true,
  });
});

it("uses singular folder wording for 1 kept folder and recovers if Clean up POST fails", async () => {
  onStorageGet = () => Response.json(bigReport);
  onStorageClean = () => Response.json({ error: "boom" }, { status: 500 });
  await mount();
  await cleanUp();
  expect(host.querySelector("[data-storage-card]")?.getAttribute("data-storage-card")).toBe("big");

  onStorageClean = () => Response.json({
    ...cleanedKept,
    cleaned: { at: 3, freed: 38 * GB, removed: 5, kept: [{ reason: "dirty", count: 1, names: ["edits"] }] },
  });
  await cleanUp();
  expect(host.querySelector("[data-storage-card]")?.textContent).toContain("Kept 1 folder a bot may still need.");
});

it("polls while the initial storage measure is running before deciding to show", async () => {
  vi.useFakeTimers();
  let calls = 0;
  onStorageGet = () => Response.json(++calls === 1 ? { ...okReport, measuring: true, at: null, total: 0, bots: [], drive: null } : bigReport);
  await mount();
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(1500));
  expect(host.querySelector("[data-storage-card]")?.textContent).toContain("Old bot work is using 42 GB");
});

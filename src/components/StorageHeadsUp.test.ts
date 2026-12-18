// @vitest-environment happy-dom
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { I18nProvider, persistPreference } from "@/lib/i18n";
import type { UpdaterState } from "@/lib/updater";
import { StoreProvider, useStore } from "@/state/store";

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

class FakeEventSource {
  onmessage = null;
  close() {}
}

let phone = false;
let winkState: UpdaterState = { status: "idle" };
let pushUpdater: (state: UpdaterState) => void = () => {};
let onStorageGet: () => Promise<Response> | Response = () => Response.json(okReport);
let onStorageClean: () => Promise<Response> | Response = () => Response.json(cleanedEmpty);
const fetchCalls: { url: string; method: string }[] = [];

function stubDesktop(withUpdater = true) {
  const updater = {
    check: vi.fn(async () => {}),
    download: vi.fn(async () => {}),
    install: vi.fn(async () => {}),
    onState: (cb: (state: UpdaterState) => void) => {
      pushUpdater = cb;
      cb(winkState);
      return () => {};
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
  fetchCalls.length = 0;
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

it("Later and X hide the card for 7 days and it returns after 7 days", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-18T12:00:00Z"));
  onStorageGet = () => Response.json(bigReport);
  await mount();
  const later = [...host.querySelectorAll<HTMLButtonElement>("[data-storage-card] button")].find((b) => b.textContent?.trim() === "Later")!;
  await act(async () => later.click());
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  await unmount();

  // 6 days 23 hours later: still snoozed and never fetches /api/storage.
  fetchCalls.length = 0;
  vi.setSystemTime(new Date("2026-12-18T12:00:00Z").getTime() + 7 * DAY_MS - 60_000);
  await mount();
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  expect(storageCalls()).toEqual([]);
  await unmount();

  // At 7 days: returns, and X also acts as Later for 7 days.
  vi.setSystemTime(new Date("2026-12-18T12:00:00Z").getTime() + 7 * DAY_MS);
  await mount();
  expect(host.querySelector("[data-storage-card]")?.textContent).toContain("Old bot work is using 42 GB");
  const closeX = host.querySelector<HTMLButtonElement>('[data-storage-card] button[title="Later"]')!;
  await act(async () => closeX.click());
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  await unmount();

  vi.setSystemTime(new Date("2026-12-18T12:00:00Z").getTime() + 13 * DAY_MS);
  await mount();
  expect(host.querySelector("[data-storage-card]")).toBeNull();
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

it("shows one card at a time with an update card: storage first, then update after closing", async () => {
  winkState = { status: "available", version: "1.0.347" };
  onStorageGet = () => Response.json(bigReport);
  await mount();
  expect(host.querySelector("[data-storage-card]")?.textContent).toContain("Old bot work is using 42 GB");
  expect(host.textContent).not.toContain("1.0.347");

  const later = [...host.querySelectorAll<HTMLButtonElement>("[data-storage-card] button")].find((b) => b.textContent?.trim() === "Later")!;
  await act(async () => later.click());
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  expect(host.textContent).toContain("1.0.347");
});

it("does not replace an active Wink download or restart card", async () => {
  winkState = { status: "downloading", version: "1.0.347", percent: 40 };
  onStorageGet = () => Response.json(bigReport);
  await mount();
  expect(host.querySelector("[data-storage-card]")).toBeNull();
  expect(host.textContent).toContain("40%");

  await act(async () => pushUpdater({ status: "downloaded", version: "1.0.347" }));
  expect(host.querySelector("[data-storage-card]")?.textContent).toContain("Old bot work is using 42 GB");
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
  const cleanButton = [...host.querySelectorAll<HTMLButtonElement>("[data-storage-card] button")].find((b) => b.textContent?.trim() === "Clean up")!;
  await act(async () => cleanButton.click());
  expect(storageCalls().some((call) => call.url === "/api/storage/clean" && call.method === "POST")).toBe(true);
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

it("shows kept folders and See why opens Settings at the Storage row", async () => {
  onStorageGet = () => Response.json(bigReport);
  onStorageClean = () => Response.json(cleanedKept);
  await mount(true);
  const cleanButton = [...host.querySelectorAll<HTMLButtonElement>("[data-storage-card] button")].find((b) => b.textContent?.trim() === "Clean up")!;
  await act(async () => cleanButton.click());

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
  const cleanButton = [...host.querySelectorAll<HTMLButtonElement>("[data-storage-card] button")].find((b) => b.textContent?.trim() === "Clean up")!;
  await act(async () => cleanButton.click());
  expect(host.querySelector("[data-storage-card]")?.getAttribute("data-storage-card")).toBe("big");

  onStorageClean = () => Response.json({
    ...cleanedKept,
    cleaned: { at: 3, freed: 38 * GB, removed: 5, kept: [{ reason: "dirty", count: 1, names: ["edits"] }] },
  });
  const retry = [...host.querySelectorAll<HTMLButtonElement>("[data-storage-card] button")].find((b) => b.textContent?.trim() === "Clean up")!;
  await act(async () => retry.click());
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

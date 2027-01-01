// @vitest-environment happy-dom
import { act, createElement, type FunctionComponent } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { StoreProvider } from "@/state/store";

import { AboutYouCard } from "./AboutYouCard";
import { AnalyticsRow } from "./AnalyticsRow";
import { SavedKeys } from "./ApiKeys";
import { RoomFilesFolderRow } from "./RoomFilesFolderRow";
import { StorageRow } from "./StorageRow";

class FakeEventSource {
  static last: FakeEventSource;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() { FakeEventSource.last = this; }
}

const folder = { path: "C:\\Room files", error: null };
const storage = { at: 1, bots: [], total: 0, free: 1, measuring: false, cleaning: false, failed: false, cleaned: null };
let answers = false;
let reporting = true;
let reads: Record<string, number>;
let unmount: (() => Promise<void>) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  answers = false;
  reporting = true;
  reads = {};
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("ogb", { pickFolder: vi.fn() });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const path = String(url).split("?")[0]!;
    const body = {
      "/api/analytics": { enabled: reporting, capture: true, period: 7 }, "/api/room-files-folder": folder, "/api/storage": storage,
      "/api/about-you": { sources: [] }, "/api/key-uses": { uses: {} },
    }[path];
    if (body === undefined) return path === "/api/bots" ? Response.json({ bots: [], groups: [], computerControl: {} }) : Response.json({}, { status: 404 });
    reads[path] = (reads[path] ?? 0) + 1;
    if (!answers) throw new TypeError("Failed to fetch");
    return Response.json(body);
  }));
});

afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

let dropped: FakeEventSource | undefined;
/** The live connection to the PC being viewed drops, or comes back on a new stream. */
const line = (up: boolean) => act(async () => {
  if (!up) return void (dropped = FakeEventSource.last).onerror?.();
  while (FakeEventSource.last === dropped) await vi.advanceTimersByTimeAsync(100);
  FakeEventSource.last.onopen?.();
});

async function open(row: FunctionComponent) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  unmount = async () => { await act(async () => root.unmount()); host.remove(); };
  await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(row)))));
  return host;
}

it("reads the reporting setting again by itself once its PC is back, and shows no error while it is away", async () => {
  const host = await open(AnalyticsRow);
  await line(true);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Could not read the reporting setting.");
  const before = reads["/api/analytics"]!;
  await line(false);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(reads["/api/analytics"]).toBe(before);
  answers = true;
  await line(true);
  expect(reads["/api/analytics"]).toBe(before + 1);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
  await line(false);
  // another screen can move the switch meanwhile
  reporting = false;
  await line(true);
  expect(reads["/api/analytics"]).toBe(before + 2);
  expect(host.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
});

it("keeps the red line and Retry when the read fails with the PC there", async () => {
  const host = await open(AnalyticsRow);
  await line(false);
  await line(true);
  expect(host.querySelector('[role="alert"] button')?.textContent).toBe("Retry");
});

it.each([
  ["room files folder", RoomFilesFolderRow, "/api/room-files-folder", "C:\\Room files"],
  ["storage", StorageRow, "/api/storage", "Nothing to clean"],
  ["about you", AboutYouCard, "/api/about-you", ""],
  ["saved keys", SavedKeys, "/api/key-uses", ""],
] as const)("reads the %s again once its PC is back", async (_name, row, path, text) => {
  // SAFETY: none of these rows needs a prop.
  const host = await open(row as FunctionComponent);
  await line(true);
  await line(false);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  const before = reads[path]!;
  answers = true;
  await line(true);
  expect(reads[path]).toBe(before + 1);
  expect(host.textContent).toContain(text);
  expect(host.textContent).not.toContain("Could not load");
});

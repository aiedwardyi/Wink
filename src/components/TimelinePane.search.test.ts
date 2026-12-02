// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";

import { TimelinePane } from "./TimelinePane";

const old = { id: "2026-11-19 10:00", key: "Background", picked: "Purple", said: "보라색 배경", replacedBy: "2026-11-19 11:00", over: ["Blue"], overPictures: [], files: [], tweaks: [] };
const now = { id: "2026-11-19 11:00", key: "Background", picked: "Blue", over: ["Purple"], overPictures: [], files: [], tweaks: [] };
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const shown = (id: string) => Boolean(host.querySelector(`[data-timeline-pick="${id}"]`));
const search = (text: string) => act(async () => {
  const input = host.querySelector<HTMLInputElement>(".timeline-search input")!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});

beforeEach(() => {
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ entries: [old, now] })));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  root.unmount();
  host.remove();
  vi.unstubAllGlobals();
});

it("opens the replaced pick a search matched, and folds it back when the search clears", async () => {
  await act(async () => root.render(createElement(I18nProvider, null, createElement(TimelinePane, { botId: "bot-search", threadId: "t1", maximized: false, closing: false }))));
  expect(shown(now.id)).toBe(true);
  expect(shown(old.id)).toBe(false);
  await search("보라색");
  expect(shown(old.id)).toBe(true);
  const chip = host.querySelector<HTMLButtonElement>("[data-timeline-replaced]")!;
  expect(chip.getAttribute("aria-expanded")).toBe("true");
  await act(async () => chip.click());
  expect(shown(old.id)).toBe(false);
  await act(async () => chip.click());
  expect(shown(old.id)).toBe(true);
  await search("");
  expect(shown(old.id)).toBe(false);
});

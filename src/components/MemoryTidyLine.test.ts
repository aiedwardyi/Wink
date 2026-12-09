// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { applyLocale } from "@/lib/i18n";
import * as usageStats from "@/lib/usage-stats";

import { MemoryTidyLine } from "./MemoryTidyLine";

const store = vi.hoisted(() => ({ dispatch: vi.fn(), state: { bots: [] as unknown[] } }));
vi.mock("@/state/store", () => ({ useStoreDispatch: () => store.dispatch, useStore: () => store }));

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

it("pressing the tidied line tracks memory.clean and opens the cleanup", async () => {
  applyLocale("en");
  const track = vi.spyOn(usageStats, "trackFeature");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(MemoryTidyLine, { bot: "atlas", tidy: { runId: "r1", count: 3 }, run: null, onUndo: vi.fn() })));
  expect(track).not.toHaveBeenCalled();
  await act(async () => host.querySelector("button")!.click());
  expect(track).toHaveBeenCalledExactlyOnceWith("memory.clean");
  expect(store.dispatch).toHaveBeenCalledWith({ type: "toggleSettings", open: true, memory: { cleanup: true } });
  await act(async () => root.unmount());
});

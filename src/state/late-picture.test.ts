// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { ShownImage } from "@/components/AttachmentPreview";
import { StoreProvider } from "./store";

class FakeEventSource {
  static last: FakeEventSource;
  onopen: (() => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

let unmount: (() => Promise<void>) | undefined;

afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function waitingPicture() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({}, { status: 404 })));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => root.render(createElement(StoreProvider, null)));
  await act(async () => FakeEventSource.last.onopen?.());
  await act(async () => root.render(createElement(StoreProvider, null, createElement(ShownImage, { name: "late.png" }))));
  await act(async () => host.querySelector("img")!.dispatchEvent(new Event("error")));
  expect(host.querySelector("img") === null).toBe(true);
  return () => host.querySelector("img")?.getAttribute("src");
}

it("shows a picture whose arrival was missed once the server is heard again", async () => {
  const shown = await waitingPicture();
  await act(async () => FakeEventSource.last.onopen?.());
  expect(shown()).toBe("/api/attachments/late.png?retry=1");
});

it("shows a picture whose arrival was missed once the window is looked at again", async () => {
  const shown = await waitingPicture();
  const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  expect(shown()).toBe(undefined);
  visible.mockReturnValue("visible");
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  expect(shown()).toBe("/api/attachments/late.png?retry=1");
});

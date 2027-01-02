// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

// oxlint-disable-next-line anti-slop/no-module-mocking -- The DOM harness has no canvas.
vi.mock("@xterm/xterm", () => ({ Terminal: class {
  options = {};
  cols = 80;
  rows = 24;
  buffer = { active: { viewportY: 0, baseY: 0 } };
  getSelectionPosition() {}
  loadAddon() {}
  open() {}
  focus() {}
  dispose() {}
  refresh() {}
  resize() {}
  write(_data: string, done?: () => void) { done?.(); }
  onData() { return { dispose() {} }; }
  onBinary() { return { dispose() {} }; }
  attachCustomKeyEventHandler() {}
} }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- Sizing is checked in the browser.
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- Render counts do not need link detection.
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class { dispose() {} } }));
const renders = vi.hoisted(() => ({ count: 0 }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- TerminalWorkspace is its only caller here, so each call is one of its renders.
vi.mock("@/lib/sidebar-preferences", async (original) => {
  const actual = await original<typeof import("@/lib/sidebar-preferences")>();
  return { ...actual, useSidebarSide: () => { renders.count += 1; return actual.useSidebarSide(); } };
});

import { StoreProvider, useStoreDispatch, type Action } from "@/state/store";
import { TerminalWorkspace } from "./TerminalWorkspace";

class FakeEventSource {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

it("does not re-render the terminal for a store change it does not read", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (String(path).startsWith("/api/bots")) return Response.json({ bots: [], groups: [] });
    if (String(path).startsWith("/api/instances")) return Response.json({ instances: [] });
    return Response.json({});
  }));
  let dispatch: ((action: Action) => void) | null = null;
  function Probe() {
    dispatch = useStoreDispatch();
    return null;
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null,
    createElement(Probe),
    createElement(TerminalWorkspace, { bot: { id: "bot-1", name: "Desk", cwd: "C:\\work" }, visible: false, focusBlocked: false, onClose: () => {} }),
  )));
  await act(async () => { await Promise.resolve(); });
  try {
    expect(renders.count).toBeGreaterThan(0);
    renders.count = 0;
    for (let i = 0; i < 10; i += 1) await act(async () => dispatch!({ type: "togglePlugins", open: i % 2 === 0 }));
    expect(renders.count).toBe(0);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

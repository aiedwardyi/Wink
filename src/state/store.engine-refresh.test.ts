import "../components/ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { StoreProvider, useStore } from "./store";

it("exposes the passive focus probe for automatic engine setup checks", async () => {
  let store!: ReturnType<typeof useStore>;
  function Capture() { store = useStore(); return null; }
  vi.stubGlobal("EventSource", class { onmessage = null; close() {} });
  const fetchMock = vi.fn(async (url: string) => url.startsWith("/api/instances")
    ? Response.json({ instances: [] }) : new Promise<Response>(() => {}));
  vi.stubGlobal("fetch", fetchMock);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(StoreProvider, null, createElement(Capture))));
    fetchMock.mockClear();
    await act(async () => store.refreshInstances("passive"));
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("/api/instances?refresh=1", expect.any(Object));
    expect(fetchMock.mock.calls.some(([url]) => url.includes("rescan"))).toBe(false);
    fetchMock.mockClear();
    await act(async () => store.refreshInstances("failed"));
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("/api/instances?refresh=failed", expect.any(Object));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("runs one fresh check after the one in flight, a rescan if any asked for one", async () => {
  let store!: ReturnType<typeof useStore>;
  function Capture() { store = useStore(); return null; }
  vi.stubGlobal("EventSource", class { onmessage = null; close() {} });
  const answers: ((response: Response) => void)[] = [];
  const checks: string[] = [];
  vi.stubGlobal("fetch", vi.fn((url: string) => new Promise<Response>((resolve) => {
    if (!url.startsWith("/api/instances?")) return;
    checks.push(url);
    answers.push(resolve);
  })));
  const row = (state: "available" | "unavailable") => Response.json({ instances: [{ instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
    snapshot: { state }, models: { default: "", options: [] } }] });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const shown = () => store.state.instances[0]?.snapshot.state;
  try {
    await act(async () => root.render(createElement(StoreProvider, null, createElement(Capture))));
    let done = false;
    await act(async () => {
      void store.refreshInstances("passive");
      void store.refreshInstances("passive").then(() => { done = true; });
      void store.refreshInstances("passive");
    });
    expect(checks, "never two checks at once").toEqual(["/api/instances?refresh=1"]);
    await act(async () => answers[0]!(row("unavailable")));
    expect(checks).toEqual(["/api/instances?refresh=1", "/api/instances?refresh=1"]);
    expect(done, "a later ask waits for its own check").toBe(false);
    await act(async () => { void store.refreshInstances(true); void store.refreshInstances("passive"); });
    await act(async () => answers[1]!(row("available")));
    expect(done).toBe(true);
    expect(shown()).toBe("available");
    expect(checks.slice(2)).toEqual(["/api/instances?rescan=1"]);
    await act(async () => answers[2]!(row("available")));
    expect(checks).toHaveLength(3);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

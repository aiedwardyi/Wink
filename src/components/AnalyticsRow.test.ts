// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n";
import { statsSwitchMoved, usageStatsSwitched } from "@/lib/usage-stats";
import { AnalyticsRow } from "./AnalyticsRow";

vi.mock("@/lib/usage-stats", async (original) => ({ ...(await original<typeof import("@/lib/usage-stats")>()), usageStatsSwitched: vi.fn() }));
afterEach(() => { vi.unstubAllGlobals(); vi.mocked(usageStatsSwitched).mockClear(); });

it("starts off, reads the saved choice and writes only on a click", async () => {
  let saved = false;
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "PUT") saved = JSON.parse(String(init.body)).enabled;
    return new Response(JSON.stringify({ enabled: saved, capture: saved, period: 7 }));
  });
  vi.stubGlobal("fetch", fetchMock);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(AnalyticsRow))));
    const toggle = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(toggle.getAttribute("aria-label")).toBe("Crash reports and stats");
    expect(host.textContent).toContain("Anonymous speed, crash and feature stats. Never chats, files or names.");
    expect(toggle.disabled).toBe(false);
    expect(fetchMock.mock.calls.every(([, init]) => init?.method !== "PUT")).toBe(true);
    expect(usageStatsSwitched).not.toHaveBeenCalled();
    await act(async () => toggle.click());
    expect(saved).toBe(true);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(usageStatsSwitched).toHaveBeenLastCalledWith(true, 7);
    await act(async () => toggle.click());
    expect(saved).toBe(false);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(usageStatsSwitched).toHaveBeenLastCalledWith(false, 7);
  } finally {
    await act(async () => root.unmount());
  }
});

it("reads consent again when another screen moves the switch, even with capture off", async () => {
  let enabled = true;
  vi.stubGlobal("fetch", async () => Response.json({ enabled, capture: false }));
  const host = document.createElement("div");
  const root = createRoot(host);
  const shown = () => host.querySelector('[role="switch"]')?.getAttribute("aria-checked");
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(AnalyticsRow))));
    expect(shown()).toBe("true");
    enabled = false;
    await act(async () => statsSwitchMoved(false));
    expect(shown()).toBe("false");
    enabled = true;
    await act(async () => statsSwitchMoved(false));
    expect(shown()).toBe("true");
  } finally { await act(async () => root.unmount()); }
});

it("keeps a press pending when another screen changes the switch", async () => {
  let finish!: () => void;
  const save = new Promise<void>((resolve) => { finish = resolve; });
  let enabled = true;
  vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
    if (init?.method === "PUT") {
      await save;
      enabled = false;
    }
    return Response.json({ enabled, capture: false });
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(AnalyticsRow))));
    const toggle = host.querySelector("button")!;
    await act(async () => toggle.click());
    await act(async () => statsSwitchMoved(false));
    expect(toggle.disabled).toBe(true);
    await act(async () => finish());
    expect(toggle.disabled).toBe(false);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  } finally { await act(async () => root.unmount()); }
});

it("waits for a save still on its way before showing the reopened switch", async () => {
  let server = true;
  let land = () => {};
  const request = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "PUT") {
      const wanted = JSON.parse(String(init.body)).enabled;
      await new Promise<void>((resolve) => { land = resolve; });
      server = wanted;
    }
    return Response.json({ enabled: server, capture: server, period: 7 });
  });
  vi.stubGlobal("fetch", request);
  const open = async () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => root.render(createElement(I18nProvider, null, createElement(AnalyticsRow))));
    return { root, toggle: () => host.querySelector<HTMLButtonElement>('[role="switch"]') };
  };
  const closed = await open();
  await act(async () => closed.toggle()!.click());
  await act(async () => closed.root.unmount());
  const row = await open();
  try {
    expect(row.toggle()).toBeNull();
    await act(async () => { land(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(row.toggle()?.getAttribute("aria-checked")).toBe("false");
    expect(request.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
  } finally { await act(async () => row.root.unmount()); }
});

it.each([false, true])("hides the switch until the PC answers and warns with Retry when a read or save fails (save applied %s)", async (applied) => {
  const request = vi.fn().mockRejectedValueOnce(new Error("read failed"))
    .mockResolvedValueOnce(Response.json({ enabled: true, capture: true })).mockRejectedValueOnce(new Error("reply lost"))
    .mockResolvedValueOnce(Response.json({ enabled: !applied, capture: !applied }));
  vi.stubGlobal("fetch", request);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(AnalyticsRow))));
    const toggle = () => host.querySelector<HTMLButtonElement>('[role="switch"]');
    const refresh = async () => {
      const retry = host.querySelector<HTMLButtonElement>('[role="alert"] button');
      expect(retry).toBeTruthy();
      await act(async () => retry!.click());
    };
    expect(toggle()).toBeNull();
    expect(host.textContent).toContain("Could not read the reporting setting.");
    await refresh();
    expect(toggle()?.getAttribute("aria-checked")).toBe("true");
    expect(usageStatsSwitched).not.toHaveBeenCalled();
    await act(async () => toggle()!.click());
    expect(toggle()).toBeNull();
    expect(host.textContent).toContain("Could not confirm the change.");
    expect(usageStatsSwitched).toHaveBeenCalledExactlyOnceWith(false);
    await refresh();
    expect(toggle()?.getAttribute("aria-checked")).toBe(String(!applied));
    expect(usageStatsSwitched).toHaveBeenCalledOnce();
    expect(request.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
  } finally { await act(async () => root.unmount()); }
});

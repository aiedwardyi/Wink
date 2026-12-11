// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { YourPcs } from "./DeviceRows";

const DEVICES = [
  { deviceId: "a", name: "Workstation upstairs by the window", host: "work.wink.test", current: true, offline: false },
  { deviceId: "b", name: "Home", host: "home.wink.test", current: false, offline: false },
  { deviceId: "c", name: "Laptop", host: "laptop.wink.test", current: false, offline: true },
  { deviceId: "d", name: "Den", host: "den.wink.test", current: false, offline: false, checking: true },
];

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

async function renderView(devices = DEVICES) {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ devices })));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(YourPcs))));
  return { host, root };
}

const rows = (host: Element) => [...host.querySelectorAll("[data-account-row]")];

const nameText = (row: Element, name: string) => {
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) if (walker.currentNode.textContent?.includes(name)) return walker.currentNode;
  return null;
};

describe("Your PCs", () => {
  it("this pc not listed under your pcs", async () => {
    const { host, root } = await renderView();
    expect(rows(host).map((row) => row.querySelector("[data-device-name]")?.textContent)).toEqual(["Home", "Laptop", "Den"]);
    expect(host.textContent).not.toContain("This PC");
    await act(async () => root.unmount());
  });

  it("hides with no other PCs", async () => {
    const { host, root } = await renderView(DEVICES.slice(0, 1));
    expect(host.querySelector("[data-your-pcs]")).toBeNull();
    await act(async () => root.unmount());
  });

  it("check only on online pcs, before the name", async () => {
    const { host, root } = await renderView();
    expect(rows(host).map((row) => row.querySelectorAll('[aria-label="Online"]').length)).toEqual([1, 0, 0]);
    const home = rows(host)[0]!;
    const check = home.querySelector('[aria-label="Online"]')!;
    expect(check.closest(".usage-control")).toBeNull();
    expect(check.compareDocumentPosition(nameText(home, "Home")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(rows(host).map((row) => row.textContent)).toEqual(["HomeOpen", "LaptopOfflineRemove", "DenChecking"]);
    await act(async () => root.unmount());
  });

  it("leaves an offline PC's Remove to this PC when viewed from another device", async () => {
    vi.stubGlobal("location", { hostname: "pc.fixture.invalid" });
    const { host, root } = await renderView();
    expect(rows(host).map((row) => row.textContent)).toEqual(["HomeOpen", "LaptopOffline", "DenChecking"]);
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  it("open uses primary style", async () => {
    const open = vi.fn().mockResolvedValue(true);
    vi.stubGlobal("ogb", { deviceWindow: { open } });
    const { host, root } = await renderView();
    const [home, laptop, den] = rows(host);
    expect(home!.querySelector("button")?.className).toContain("bg-accent");
    expect(laptop!.querySelector("button")?.className).not.toContain("bg-accent");
    expect(den!.querySelector("button")).toBeNull();
    await act(async () => home!.querySelector("button")!.click());
    expect(open).toHaveBeenCalledWith("home.wink.test", "Home", undefined);
    await act(async () => root.unmount());
  });

  it("shows CPU and memory under each online PC, warmer as load rises, and refreshes with the list", async () => {
    const GB = 1024 ** 3;
    const load = { cpu: 37, memUsed: 12 * GB, memTotal: 32 * GB, at: Date.now() };
    let devices = DEVICES.map((device) => ({ ...device, load }));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ devices })));
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(I18nProvider, null, createElement(YourPcs))));
    const meters = (row: Element) => [...row.querySelectorAll("[data-load]")];
    const [home, laptop, den] = rows(host);
    expect(meters(home!).map((meter) => meter.getAttribute("aria-label"))).toEqual(["CPU: 37% in use", "Memory: 38% in use"]);
    expect(meters(home!).map((meter) => meter.textContent)).toEqual(["CPU37%", "Memory38%12.0 / 32.0 GB"]);
    expect(home!.querySelector('[data-load="cpu"] svg')?.getAttribute("class")).toContain("text-accent");
    expect(laptop!.querySelector("[data-pc-load]")).toBeNull();
    expect(den!.querySelector("[data-pc-load]")).toBeNull();
    devices = devices.map((device) => ({ ...device, load: { ...load, cpu: 93, at: Date.now() } }));
    await act(async () => void window.dispatchEvent(new Event("orbit-devices-change")));
    await act(async () => {});
    expect(rows(host)[0]!.querySelector('[data-load="cpu"]')?.getAttribute("aria-label")).toBe("CPU: 93% in use");
    expect(rows(host)[0]!.querySelector('[data-load="cpu"] svg')?.getAttribute("class")).toContain("text-danger");
    await act(async () => root.unmount());
  });

  it("expires load in open Settings through failed device polls", async () => {
    vi.useFakeTimers();
    const load = { cpu: 91, memUsed: 81, memTotal: 100, at: Date.now() - 3 * 60_000 + 1_500 };
    const fetch = vi.fn(async () => Response.json({ devices: DEVICES.map((device) => ({ ...device, load })) }));
    vi.stubGlobal("fetch", fetch);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(I18nProvider, null, createElement(YourPcs))));
      const [home] = rows(host);
      expect(home!.querySelector("[data-pc-load]")).not.toBeNull();
      fetch.mockClear().mockImplementation(async () => Response.json({ error: "Device refresh failed" }, { status: 503 }));
      await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
      expect(fetch).toHaveBeenCalledWith("/api/devices", expect.anything());
      expect(home!.querySelector("[data-pc-load]")).not.toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(home!.querySelector("[data-pc-load]")).toBeNull();
      expect(home!.textContent).toBe("HomeOpen");
      expect(home!.querySelector("button")?.disabled).toBe(false);
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
    }
  });

  it("names memory in Korean", async () => {
    localStorage.setItem("omb-locale", "ko");
    const load = { cpu: 5, memUsed: 1024 ** 3, memTotal: 4 * 1024 ** 3, at: Date.now() };
    const { host, root } = await renderView(DEVICES.map((device) => ({ ...device, load })));
    expect(rows(host)[0]!.querySelector('[data-load="memory"]')?.getAttribute("aria-label")).toBe("메모리: 25% 사용 중");
    await act(async () => root.unmount());
  });

  it("speaks Korean", async () => {
    localStorage.setItem("omb-locale", "ko");
    const { host, root } = await renderView();
    expect(host.textContent).toContain("내 PC");
    expect(rows(host)[0]?.textContent).toBe("Home열기");
    await act(async () => root.unmount());
  });

  it("removes only an offline pc, after confirming, then reloads the list", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    let devices = DEVICES;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? "GET" });
      if (init?.method === "DELETE") devices = DEVICES.filter((device) => device.deviceId !== "c");
      return Response.json(init?.method === "DELETE" ? { ok: true } : { devices });
    }));
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(I18nProvider, null, createElement(YourPcs))));
    const removeButtons = [...host.querySelectorAll("button")].filter((button) => button.textContent === "Remove");
    expect(removeButtons.map((button) => button.getAttribute("aria-label"))).toEqual(["Remove Laptop"]);
    await act(async () => removeButtons[0]!.click());
    const dialog = document.querySelector('[role="dialog"], [role="alertdialog"]')!;
    expect(dialog.textContent).toContain("Remove Laptop?");
    expect(dialog.textContent).toContain("If that PC opens Wink again, it shows up again.");
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    const confirm = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Remove")!;
    await act(async () => confirm.click());
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.url)).toEqual(["/api/devices/c"]);
    expect(rows(host).map((row) => row.querySelector("[data-device-name]")?.textContent)).toEqual(["Home", "Den"]);
    await act(async () => root.unmount());
  });

  it("says why a refused remove failed, and stays quiet when another tab removed it", async () => {
    let gone = false;
    let code = "pc-online";
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "DELETE") return Response.json({ error: "refused", code }, { status: 409 });
      return Response.json({ devices: gone ? DEVICES.filter((device) => device.deviceId !== "c") : DEVICES });
    }));
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(I18nProvider, null, createElement(YourPcs))));
    const removeLaptop = async () => {
      await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "Remove")!.click());
      const dialog = document.querySelector('[role="dialog"], [role="alertdialog"]')!;
      await act(async () => [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Remove")!.click());
    };
    await removeLaptop();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Laptop is online again, so it stays.");
    code = "no-own-record";
    await removeLaptop();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Could not remove Laptop. Turn on Connect from my devices or Tailscale on this PC first.");
    gone = true;
    code = "pc-gone";
    await removeLaptop();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(rows(host).map((row) => row.querySelector("[data-device-name]")?.textContent)).toEqual(["Home", "Den"]);
    await act(async () => root.unmount());
  });

  it.each([
    ["pc-online", "Laptop is online again, so it stays."],
    ["no-own-record", "Could not remove Laptop. Turn on Connect from my devices or Tailscale on this PC first."],
  ])("shows a %s refusal even if the refresh no longer lists that PC", async (code, message) => {
    let refused = false;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "DELETE") {
        refused = true;
        return Response.json({ error: "refused", code }, { status: 409 });
      }
      return Response.json({ devices: refused ? [DEVICES[0]] : [DEVICES[0], DEVICES[2]] });
    }));
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(I18nProvider, null, createElement(YourPcs))));
      await act(async () => host.querySelector("button")!.click());
      const dialog = document.querySelector('[role="dialog"], [role="alertdialog"]')!;
      await act(async () => [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Remove")!.click());
      expect(rows(host)).toHaveLength(0);
      expect(host.querySelector('[role="alert"]')?.textContent).toBe(message);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps the name in the title while the dialog fades out", async () => {
    const { host, root } = await renderView();
    await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "Remove")!.click());
    const dialog = document.querySelector('[role="dialog"], [role="alertdialog"]')!;
    await act(async () => [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!.click());
    expect(document.body.textContent).not.toContain("Remove ?");
    if (document.querySelector('[role="dialog"], [role="alertdialog"]')) expect(document.body.textContent).toContain("Remove Laptop?");
    await act(async () => root.unmount());
  });

  it("asks in Korean", async () => {
    localStorage.setItem("omb-locale", "ko");
    const { host, root } = await renderView();
    await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "삭제")!.click());
    expect(document.body.textContent).toContain("Laptop 기기를 삭제할까요?");
    expect(document.body.textContent).toContain("그 PC에서 Wink를 다시 열면 다시 나타나요.");
    await act(async () => root.unmount());
  });

  it("paints the last list without expired load before the PC answers, then updates it in place", async () => {
    const load = { cpu: 91, memUsed: 81, memTotal: 100, at: Date.now() - 3 * 60_000 - 1 };
    localStorage.setItem("omb-devices", JSON.stringify(DEVICES.map((device) => ({ ...device, load }))));
    let answer = (_: Response) => {};
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; })));
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(I18nProvider, null, createElement(YourPcs))));
      expect(host.querySelector("[data-pc-load]")).toBeNull();
      expect(rows(host).map((row) => row.textContent)).toEqual(["HomeOpen", "LaptopOfflineRemove", "DenChecking"]);
      const first = rows(host)[0];
      await act(async () => answer(Response.json({ devices: DEVICES.map((device) => ({ ...device, offline: false, checking: false })) })));
      expect(rows(host).map((row) => row.textContent)).toEqual(["HomeOpen", "LaptopOpen", "DenOpen"]);
      expect(rows(host)[0]).toBe(first);
      expect(JSON.parse(localStorage.getItem("omb-devices")!)[2].offline).toBe(false);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("holds one quiet row before the first answer with nothing saved", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(I18nProvider, null, createElement(YourPcs))));
    expect(rows(host)).toHaveLength(1);
    expect(rows(host)[0]!.textContent!.trim()).toBe("");
    expect(host.querySelector(".animate-spin, .animate-pulse")).toBeNull();
    await act(async () => root.unmount());
  });
});

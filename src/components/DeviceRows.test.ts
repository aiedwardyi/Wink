// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import type { PcLoad } from "./PcLoadBars";
import { YourDevices } from "./DeviceRows";

const DEVICES = [
  { deviceId: "a", name: "Workstation upstairs by the window", host: "work.wink.test", current: true, offline: false },
  { deviceId: "b", name: "Home", host: "home.wink.test", current: false, offline: false },
  { deviceId: "c", name: "Laptop", host: "laptop.wink.test", current: false, offline: true },
  { deviceId: "d", name: "Den", host: "den.wink.test", current: false, offline: false, checking: true },
];

afterEach(() => {
  window.dispatchEvent(new CustomEvent("orbit-devices-change", { detail: { reset: true } }));
  localStorage.clear();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  vi.useRealTimers();
});

const tick = (ms = 1_000) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

async function renderView(devices = DEVICES, loads: Record<string, PcLoad> = {}, props: Partial<Parameters<typeof YourDevices>[0]> = {}) {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json({ devices, ...(url === "/api/devices?load=1" && { loads }) })));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(YourDevices, { alone: false, ...props }))));
  if (Object.keys(loads).length) await tick();
  return { host, root };
}

const all = (host: Element) => [...host.querySelectorAll("[data-account-row]")];
// Every row after this PC's own.
const rows = (host: Element) => all(host).slice(1);
const signedIn = "This PC is still signed in. Sign out of Wink on it first, then remove it.";
const tryAgain = "Couldn't remove it. Try again in a moment.";

async function removeLaptop(host: Element) {
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Remove Laptop"]')!.click());
  const dialog = document.querySelector('[role="dialog"], [role="alertdialog"]')!;
  await act(async () => [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Remove")!.click());
}

describe("This PC's CPU and memory", () => {
  const GB = 1024 ** 3;
  const load = { cpu: 37, memUsed: 12 * GB, memTotal: 32 * GB };
  const LABELS = ["CPU: 37% in use", "Memory: 38% in use"];
  const labels = (host: Element) => [...all(host)[0]!.querySelectorAll("[data-load]")].map((meter) => meter.getAttribute("aria-label"));
  const shown = (host: Element) => all(host)[0]!.querySelector("[data-pc-load]") ? "lines" : all(host)[0]!.querySelector("[data-load-room]") ? "room" : "";
  const requests = () => vi.mocked(window.fetch).mock.calls.map(([path]) => path);

  it("shows the same lines as the other PCs, every 30 seconds, in the requests the list already makes", async () => {
    vi.useFakeTimers();
    const loads = { a: load, b: load };
    const { host, root } = await renderView(DEVICES, loads);
    try {
      expect(labels(host)).toEqual(LABELS);
      expect(all(host)[0]!.querySelector("[data-pc-load]")!.outerHTML).toBe(rows(host)[0]!.querySelector("[data-pc-load]")!.outerHTML);
      loads.a = { ...load, cpu: 93 };
      await tick(29_000);
      expect(labels(host)).toEqual(LABELS);
      await tick();
      expect(labels(host)[0]).toBe("CPU: 93% in use");
      expect(requests()).toHaveLength(32);
      expect(requests().flatMap((path, second) => path === "/api/devices?load=1" ? second : [])).toEqual([1, 31]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each([
    ["is the only one", DEVICES.slice(0, 1), { loads: { a: load } }],
    ["has only offline or checking PCs beside it", [DEVICES[0]!, DEVICES[2]!, DEVICES[3]!], { loads: { a: load } }],
    ["is not in the synced list", [], { ownLoad: load }],
  ])("shows them when this PC %s", async (_case, devices, answer) => {
    vi.useFakeTimers();
    const { host, root } = await renderView(devices);
    try {
      vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json({ devices, ...(url === "/api/devices?load=1" && answer) })));
      expect(shown(host)).toBe("room");
      await tick();
      expect(labels(host)).toEqual(LABELS);
      await tick(30_000);
      expect(requests()).toHaveLength(31);
      expect(requests().filter((path) => path === "/api/devices?load=1")).toHaveLength(2);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each([["the first visit", null], ["the saved list", DEVICES.slice(0, 1)]])("keeps their room from %s until late numbers arrive", async (_case, saved) => {
    vi.useFakeTimers();
    if (saved) localStorage.setItem("omb-devices", JSON.stringify(saved));
    const devices = DEVICES.slice(0, 1);
    let roster!: (body: Response) => void;
    let numbers!: (body: Response) => void;
    vi.stubGlobal("fetch", vi.fn((url: string) => new Promise((resolve) => { if (url === "/api/devices?load=1") numbers = resolve; else roster = resolve; })));
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(I18nProvider, null, createElement(YourDevices, { alone: false }))));
      expect(shown(host)).toBe("room");
      await act(async () => roster(Response.json({ devices })));
      expect(shown(host)).toBe("room");
      await tick(5_000);
      expect(shown(host)).toBe("room");
      await act(async () => numbers(Response.json({ devices, loads: { a: load } })));
      expect(labels(host)).toEqual(LABELS);
      expect(all(host)[0]!.querySelector("[data-fold]")?.getAttribute("data-fold")).toBe("open");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("asks again no faster than with another PC online while the numbers fail", async () => {
    vi.useFakeTimers();
    const loadRequests = async (devices: typeof DEVICES) => {
      const { root } = await renderView(devices);
      vi.stubGlobal("fetch", vi.fn(async (url: string) => url === "/api/devices?load=1" ? Response.json({}, { status: 503 }) : Response.json({ devices })));
      await tick(20_000);
      const asked = requests().filter((path) => path === "/api/devices?load=1").length;
      await act(async () => root.unmount());
      window.dispatchEvent(new CustomEvent("orbit-devices-change", { detail: { reset: true } }));
      return asked;
    };
    const others = await loadRequests(DEVICES);
    expect(others).toBeGreaterThan(0);
    expect(await loadRequests(DEVICES.slice(0, 1))).toBe(others);
  });
});

describe("Your computers", () => {
  it("puts this PC first, then the computers you can open, with offline ones last", async () => {
    const office = { ...DEVICES[1]!, deviceId: "e", name: "Office" };
    const { host, root } = await renderView([DEVICES[2]!, DEVICES[1]!, DEVICES[0]!, DEVICES[3]!, office]);
    expect(host.querySelectorAll("section")).toHaveLength(1);
    expect(host.querySelector("h3")?.textContent).toBe("Your computers");
    expect(all(host).map((row) => row.textContent)).toEqual([
      "Workstation upstairs by the windowThis PC", "HomeOnlineOpen", "OfficeOnlineOpen", "DenChecking", "LaptopOfflineRemove",
    ]);
    expect(rows(host).at(-1)?.querySelector("[data-device-name]")?.className).toContain("text-ink-secondary");
    expect(rows(host).at(-1)?.querySelector("svg")?.getAttribute("class")).toContain("opacity-");
    expect(all(host)[0]!.querySelector("button")).toBeNull();
    await act(async () => root.unmount());
  });

  it("says how other PCs get here only while this PC is the one device", async () => {
    const line = (host: Element) => host.querySelector("[data-only-this]")?.textContent;
    for (const [devices, alone, shown] of [[DEVICES.slice(0, 1), true, true], [[], true, true], [DEVICES.slice(0, 1), false, false], [DEVICES, true, false]] as const) {
      const { host, root } = await renderView([...devices], {}, { alone });
      expect(line(host)).toBe(shown ? "Your other PCs show up here once you sign in to Wink on them with the same Google account." : undefined);
      expect(all(host)[0]!.textContent).toContain("This PC");
      await act(async () => root.unmount());
      localStorage.clear();
    }
  });

  it("tells a laptop from a PC, and only an online one is green", async () => {
    const { host, root } = await renderView(DEVICES.map((device) => ({ ...device, laptop: device.deviceId === "c" })));
    expect(all(host).map((row) => Boolean(row.querySelector(".lucide-laptop")))).toEqual([false, false, false, true]);
    expect(all(host).map((row) => row.querySelector(".text-success")?.textContent)).toEqual([undefined, "Online", undefined, undefined]);
    await act(async () => root.unmount());
  });

  it("leaves an offline PC's Remove to this PC when viewed from another device", async () => {
    vi.stubGlobal("location", { hostname: "pc.fixture.invalid" });
    const { host, root } = await renderView();
    expect(rows(host).map((row) => row.textContent)).toEqual(["HomeOnlineOpen", "DenChecking", "LaptopOffline"]);
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  it("open uses primary style", async () => {
    const open = vi.fn().mockResolvedValue(true);
    vi.stubGlobal("ogb", { deviceWindow: { open } });
    const { host, root } = await renderView();
    const [home, den, laptop] = rows(host);
    expect(home!.querySelector("button")?.className).toContain("bg-accent");
    expect(laptop!.querySelector("button")?.className).not.toContain("bg-accent");
    expect(den!.querySelector("button")).toBeNull();
    await act(async () => home!.querySelector("button")!.click());
    expect(open).toHaveBeenCalledWith("home.wink.test", "Home", undefined);
    await act(async () => root.unmount());
  });

  it("keeps Settings load while snapshots stall and keeps Open enabled", async () => {
    vi.useFakeTimers();
    const { host, root } = await renderView(DEVICES, { b: { cpu: 91, memUsed: 81, memTotal: 100 } });
    try {
      const home = rows(host)[0]!;
      vi.stubGlobal("fetch", vi.fn((path: string) => path === "/api/devices?load=1"
        ? new Promise(() => {}) : Promise.resolve(Response.json({ devices: DEVICES }))));
      await tick(179_999);
      expect(home.querySelector("[data-pc-load]")).not.toBeNull();
      await tick(1);
      expect(home.querySelector("[data-pc-load]")).not.toBeNull();
      expect(home.querySelector("button")?.disabled).toBe(false);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps the room of a PC's CPU and memory lines until the next reading", async () => {
    vi.useFakeTimers();
    const shown = (host: Element) => rows(host).map((row) => (row.querySelector("[data-pc-load]") ? "lines" : row.querySelector("[data-load-room]") ? "room" : ""));
    const pcs = DEVICES.map((device) => ({ ...device, checking: false }));
    const first = await renderView(pcs, { b: { cpu: 23, memUsed: 41, memTotal: 100 } });
    expect(shown(first.host)).toEqual(["lines", "", ""]);
    await act(async () => first.root.unmount());
    window.dispatchEvent(new CustomEvent("orbit-devices-change", { detail: { reset: true } }));

    const { host, root } = await renderView(pcs);
    try {
      expect(shown(host)).toEqual(["room", "", ""]);
      await tick();
      await tick(500);
      expect(shown(host)).toEqual(["", "", ""]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("folds a PC's first CPU and memory lines in, and out once it goes offline", async () => {
    vi.useFakeTimers();
    const { host, root } = await renderView();
    const fold = () => rows(host)[0]!.querySelector("[data-fold]")?.getAttribute("data-fold");
    const answer = (devices: typeof DEVICES) => vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      Response.json({ devices, ...(url === "/api/devices?load=1" && { loads: { b: { cpu: 23, memUsed: 41, memTotal: 100 } } }) })));
    try {
      answer(DEVICES);
      await tick();
      expect(fold()).toBe("opening");
      answer(DEVICES.map((device) => ({ ...device, offline: true })));
      await tick();
      expect(fold()).toBe("closing");
      expect(host.querySelector("[data-pc-load]")).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("polls only the roster while replies stall after an online reading", async () => {
    vi.useFakeTimers();
    const { host, root } = await renderView(DEVICES, { b: { cpu: 91, memUsed: 81, memTotal: 100 } });
    try {
      expect(rows(host)[0]?.querySelector("[data-pc-load]")).not.toBeNull();
      await tick();
      const request = vi.fn((_path: string) => new Promise<Response>(() => {}));
      vi.stubGlobal("fetch", request);
      await tick(100_000);
      expect(request.mock.calls.map(([path]) => path)).toEqual(Array<string>(100).fill("/api/devices"));
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("shows CPU and memory under each online PC and refreshes the meters every 30 seconds", async () => {
    vi.useFakeTimers();
    const GB = 1024 ** 3;
    const load = { cpu: 37, memUsed: 12 * GB, memTotal: 32 * GB };
    const loads = { b: load, c: load, d: load };
    const { host, root } = await renderView(DEVICES, loads);
    try {
      const meters = (row: Element) => [...row.querySelectorAll("[data-load]")];
      const [home, den, laptop] = rows(host);
      expect(meters(home!).map((meter) => meter.getAttribute("aria-label"))).toEqual(["CPU: 37% in use", "Memory: 38% in use"]);
      expect(meters(home!).map((meter) => meter.textContent)).toEqual(["CPU37%", "Memory38%12.0 / 32.0 GB"]);
      expect(home!.querySelector('[data-load="cpu"] svg')?.getAttribute("class")).toContain("text-accent");
      expect(laptop!.querySelector("[data-pc-load]")).toBeNull();
      expect(den!.querySelector("[data-pc-load]")).toBeNull();
      loads.b = { ...load, cpu: 93 };
      await act(async () => { await vi.advanceTimersByTimeAsync(29_999); });
      expect(meters(home!)[0]?.getAttribute("aria-label")).toBe("CPU: 37% in use");
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(meters(home!)[0]?.getAttribute("aria-label")).toBe("CPU: 93% in use");
      expect(home!.querySelector('[data-load="cpu"] svg')?.getAttribute("class")).toContain("text-danger");
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
    }
  });

  it("keeps load after a failed 30-second refresh and keeps the PC openable", async () => {
    vi.useFakeTimers();
    const load = { cpu: 91, memUsed: 81, memTotal: 100 };
    const { host, root } = await renderView(DEVICES, { b: load });
    try {
      const fetch = vi.mocked(window.fetch);
      const [home] = rows(host);
      expect(home!.querySelector("[data-pc-load]")).not.toBeNull();
      fetch.mockClear().mockImplementation(async (url) => url === "/api/devices?load=1" ? Response.json({}, { status: 503 }) : Response.json({ devices: DEVICES }));
      await act(async () => { await vi.advanceTimersByTimeAsync(29_999); });
      expect(fetch).toHaveBeenCalledWith("/api/devices", expect.anything());
      expect(home!.querySelector("[data-pc-load]")).not.toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(fetch).toHaveBeenCalledWith("/api/devices?load=1", expect.anything());
      expect(fetch).toHaveBeenCalledTimes(30);
      expect(home!.querySelector("[data-pc-load]")).not.toBeNull();
      expect(home!.textContent).toContain("HomeOnlineOpen");
      expect(home!.querySelector("button")?.disabled).toBe(false);
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
    }
  });

  it("shows Open for a returning PC in Settings while waiting for its new load snapshot", async () => {
    vi.useFakeTimers();
    const oldLoad = { cpu: 91, memUsed: 81, memTotal: 100 };
    const freshLoad = { cpu: 14, memUsed: 32, memTotal: 100 };
    const { host, root } = await renderView(DEVICES, { b: oldLoad });
    try {
      const [home] = rows(host);
      const labels = () => [...home!.querySelectorAll("[data-load]")].map((meter) => meter.getAttribute("aria-label"));
      expect(labels()).toEqual(["CPU: 91% in use", "Memory: 81% in use"]);

      let offline = true;
      let laptopOnline = false;
      let answer: ((body: Response) => void) | undefined;
      const roster = () => DEVICES.map((pc) => ({ ...pc, offline: pc.deviceId === "b" ? offline : pc.offline && !laptopOnline }));
      vi.mocked(window.fetch).mockImplementation((url) => url === "/api/devices?load=1"
        ? new Promise((resolve) => { answer = resolve; })
        : Promise.resolve(Response.json({ devices: roster() })));
      await tick();
      await tick(500);
      expect(home!.textContent).toBe("HomeOfflineRemove");
      expect(labels()).toEqual([]);
      expect(answer).toBeUndefined();

      offline = false;
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
      expect(home!.textContent).toBe("HomeOnlineOpen");
      expect(home!.querySelector("button")?.disabled).toBe(false);
      expect(answer).toBeDefined();
      await act(async () => answer!(Response.json({ devices: roster(), loads: { b: freshLoad } })));
      expect(labels()).toEqual(["CPU: 14% in use", "Memory: 32% in use"]);

      answer = undefined;
      laptopOnline = true;
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      const [, laptop] = rows(host);
      expect(laptop!.textContent).toBe("LaptopOnlineOpen");
      await tick();
      expect(answer).toBeDefined();
      await act(async () => answer!(Response.json({ devices: roster(), loads: { b: freshLoad, c: freshLoad } })));
      expect(laptop!.querySelector('[data-load="cpu"]')?.getAttribute("aria-label")).toBe("CPU: 14% in use");
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
    }
  });

  it("names memory in Korean", async () => {
    vi.useFakeTimers();
    localStorage.setItem("omb-locale", "ko");
    const load = { cpu: 5, memUsed: 1024 ** 3, memTotal: 4 * 1024 ** 3 };
    const { host, root } = await renderView(DEVICES, { b: load });
    expect(rows(host)[0]!.querySelector('[data-load="memory"]')?.getAttribute("aria-label")).toBe("메모리: 25% 사용 중");
    await act(async () => root.unmount());
  });

  it("speaks Korean", async () => {
    localStorage.setItem("omb-locale", "ko");
    const { host, root } = await renderView();
    expect(host.textContent).toContain("내 컴퓨터");
    expect(rows(host)[0]?.textContent).toBe("Home온라인열기");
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
    await act(async () => root.render(createElement(I18nProvider, null, createElement(YourDevices))));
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

  it.each([
    ["pc-gone", "link:laptop", 409, signedIn],
    ["pc-online", "c", 409, signedIn],
    ["no-own-host", "c", 409, "Could not remove Laptop. Turn on 'Let my devices use this PC' or Tailscale first."],
    ["no-own-record", "c", 409, tryAgain],
    ["network", "c", 0, tryAgain],
    ["server", "link:laptop", 503, tryAgain],
  ] as const)("explains a %s failure under the PC that stayed", async (code, deviceId, status, message) => {
    const laptop = { ...DEVICES[2]!, deviceId, directory: deviceId.startsWith("link:") };
    const { host, root } = await renderView([DEVICES[0]!, laptop, { ...laptop, deviceId: "e", name: "Office" }]);
    try {
      const request = vi.mocked(window.fetch);
      if (status) request.mockResolvedValueOnce(Response.json({ error: "refused", code }, { status }));
      else request.mockRejectedValueOnce(new TypeError("offline"));
      await removeLaptop(host);
      expect(request).toHaveBeenCalledWith(`/api/devices/${encodeURIComponent(deviceId)}`, expect.objectContaining({ method: "DELETE" }));
      expect(rows(host)[0]?.querySelector("[data-device-name]")?.textContent).toBe("Laptop");
      expect(rows(host)[0]?.querySelector('[role="alert"]')?.textContent).toBe(message);
      expect(host.querySelectorAll('[role="alert"]')).toHaveLength(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("explains a successful removal where the PC was", async () => {
    const office = { ...DEVICES[2]!, deviceId: "e", name: "Office" };
    const { host, root } = await renderView([...DEVICES, office]);
    try {
      vi.mocked(window.fetch).mockImplementation(async (_url, init) => Response.json(init?.method === "DELETE"
        ? { ok: true } : { devices: [...DEVICES.filter((device) => device.deviceId !== "c"), office] }));
      await removeLaptop(host);
      expect(host.textContent).not.toContain("Laptop");
      const note = host.querySelector('[role="status"]');
      expect(note?.textContent).toBe("Removed. If that PC is still signed in, it comes back until you sign out of Wink on it.");
      expect(note?.previousElementSibling?.textContent).toContain("Den");
      expect(note?.nextElementSibling?.textContent).toContain("Office");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("replaces the previous refusal and clears pc-gone when another tab removes the PC", async () => {
    let gone = false;
    let code = "pc-online";
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "DELETE") return Response.json({ error: "refused", code }, { status: 409 });
      return Response.json({ devices: gone ? DEVICES.filter((device) => device.deviceId !== "c") : DEVICES });
    }));
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(I18nProvider, null, createElement(YourDevices))));
    await removeLaptop(host);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(signedIn);
    code = "no-own-record";
    await removeLaptop(host);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(tryAgain);
    code = "pc-gone";
    await removeLaptop(host);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(signedIn);
    gone = true;
    await removeLaptop(host);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(rows(host).map((row) => row.querySelector("[data-device-name]")?.textContent)).toEqual(["Home", "Den"]);
    await act(async () => root.unmount());
  });

  it.each([
    ["pc-online", signedIn],
    ["no-own-record", tryAgain],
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
      await act(async () => root.render(createElement(I18nProvider, null, createElement(YourDevices))));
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
    vi.mocked(window.fetch).mockResolvedValueOnce(Response.json({ code: "no-own-host" }, { status: 409 }));
    const dialog = document.querySelector('[role="dialog"], [role="alertdialog"]')!;
    await act(async () => [...dialog.querySelectorAll("button")].find((button) => button.textContent === "삭제")!.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Laptop 기기를 삭제하지 못했어요. '내 기기에서 이 PC 사용하기'나 Tailscale을 먼저 켜 주세요.");
    await act(async () => root.unmount());
  });

  it("paints the last list without legacy load before the PC answers, then updates it in place", async () => {
    const load = { cpu: 91, memUsed: 81, memTotal: 100, at: Date.now() + 10 * 60_000 };
    localStorage.setItem("omb-devices", JSON.stringify(DEVICES.map((device) => ({ ...device, load }))));
    let answer = (_: Response) => {};
    vi.stubGlobal("fetch", vi.fn((url: string) => new Promise<Response>((resolve) => { if (url === "/api/devices") answer = resolve; })));
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(I18nProvider, null, createElement(YourDevices))));
      expect(host.querySelector("[data-pc-load]")).toBeNull();
      expect(rows(host).map((row) => row.textContent)).toEqual(["HomeOnlineOpen", "DenChecking", "LaptopOfflineRemove"]);
      const first = rows(host)[0];
      await act(async () => answer(Response.json({ devices: DEVICES.map((device) => ({ ...device, offline: false, checking: false })) })));
      expect(rows(host).map((row) => row.textContent)).toEqual(["HomeOnlineOpen", "LaptopOnlineOpen", "DenOnlineOpen"]);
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
    await act(async () => root.render(createElement(I18nProvider, null, createElement(YourDevices))));
    expect(all(host)).toHaveLength(1);
    expect(all(host)[0]!.textContent!.trim()).toBe("");
    expect(host.querySelector(".animate-spin, .animate-pulse")).toBeNull();
    await act(async () => root.unmount());
  });

  it("waits for a live list before polling load, and for a returning PC to be online before asking again", async () => {
    vi.useFakeTimers();
    localStorage.setItem("omb-devices", JSON.stringify(DEVICES));
    let roster: Response | undefined;
    const fetch = vi.fn(async (url: string) => url === "/api/devices" && roster
      ? roster.clone() : Response.json({}, { status: 503 }));
    vi.stubGlobal("fetch", fetch);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const loadRequests = () => fetch.mock.calls.filter(([path]) => path === "/api/devices?load=1");
    try {
      await act(async () => root.render(createElement(I18nProvider, null, createElement(YourDevices))));
      const [home] = rows(host);
      expect(home!.textContent).toBe("HomeOnlineOpen");
      await act(async () => { await vi.advanceTimersByTimeAsync(65_000); });
      expect(loadRequests()).toHaveLength(0);

      roster = Response.json({ devices: DEVICES.map((pc) => ({ ...pc, offline: true, checking: false })) });
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(home!.textContent).toBe("HomeOfflineRemove");
      expect(loadRequests()).toHaveLength(0);
      // This PC's own numbers, which fail here.
      await tick();
      expect(home!.textContent).toBe("HomeOfflineRemove");
      expect(loadRequests()).toHaveLength(1);

      roster = Response.json({ devices: DEVICES });
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(home!.textContent).toBe("HomeOnlineOpen");
      expect(loadRequests()).toHaveLength(1);
      await tick();
      expect(loadRequests()).toHaveLength(2);
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
    }
  });
});

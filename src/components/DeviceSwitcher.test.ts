// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn(), useStoreDispatch: () => store.dispatch }));
vi.mock("@/state/store", () => store);

import { leaveFor } from "@/lib/back-navigation";
import pkg from "../../package.json";
import { I18nProvider } from "@/lib/i18n";
import { YourDevices } from "./DeviceRows";
import type { PcLoad } from "./PcLoadBars";
import { DeviceSwitcher, DeviceTag, type DeviceItem } from "./DeviceSwitcher";

const roots = new Set<Root>();
function renderRoot(host: Element) {
  const root = createRoot(host);
  roots.add(root);
  return root;
}

const device = (id: string, over: Partial<DeviceItem> = {}): DeviceItem => ({
  deviceId: id,
  name: id,
  host: `${id}.tail1234.ts.net`,
  current: false,
  offline: false,
  ...over,
});

function setPhone(phone: boolean) {
  window.matchMedia = ((query: string) => ({ matches: phone && query.includes("max-width"), media: query })) as never;
}

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));

afterEach(async () => {
  await act(async () => {
    for (const root of roots) root.unmount();
  });
  roots.clear();
  store.api.mockReset();
  store.dispatch.mockReset();
  window.dispatchEvent(new CustomEvent("orbit-devices-change", { detail: { reset: true } }));
  localStorage.clear();
  delete window.ogb;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function renderView(
  devices: DeviceItem[],
  navigate = vi.fn(),
  view: typeof DeviceSwitcher | typeof DeviceTag = DeviceSwitcher,
  labeled = false,
  drawerOpen?: boolean,
  iconOnly = false,
  loads: Record<string, PcLoad> = {},
) {
  store.api.mockImplementation(async (path) => ({ devices, ...(path === "/api/devices?load=1" && { loads }) }));
  const host = document.createElement("div");
  document.body.append(host);
  const root = renderRoot(host);
  const node = view === DeviceTag
    ? createElement(DeviceTag)
    : createElement(DeviceSwitcher, { navigate, labeled, drawerOpen, iconOnly });
  await act(async () => root.render(createElement(I18nProvider, null, node)));
  return { host, root, navigate };
}

function setDesktop() {
  const open = vi.fn().mockResolvedValue(true);
  window.ogb = { deviceWindow: { open } } as never;
  return open;
}

const click = (target: Element) => target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
const tick = (ms = 1_000) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const key = (target: Element, name: string) => target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true }));

describe("Devices in Settings", () => {
  const home = device("home", { current: true });
  const work = device("work", { presence: 1 });
  const reading = { cpu: 23, memUsed: 41, memTotal: 100 };
  const page = createElement(I18nProvider, null, createElement(YourDevices, { alone: false }));
  const reset = () => window.dispatchEvent(new CustomEvent("orbit-devices-change", { detail: { reset: true } }));
  const cpu = () => document.querySelector('[data-load="cpu"] [data-left]')?.textContent;

  async function measured() {
    vi.useFakeTimers();
    const root = renderRoot(document.body.appendChild(document.createElement("div")));
    store.api.mockResolvedValue({ devices: [home, work], loads: { work: reading } });
    await act(async () => root.render(page));
    await tick();
    expect(cpu()).toBe("23%");
    return root;
  }

  it("shows the reading on reopening before any request answers", async () => {
    const root = await measured();
    await act(async () => root.render(null));
    store.api.mockReturnValue(new Promise(() => {}));
    await act(async () => root.render(page));
    expect(cpu()).toBe("23%");
  });

  it("forgets a reading if the menu sees the PC go offline while Settings is closed", async () => {
    const root = await measured();
    await act(async () => root.render(null));
    await renderView([home, { ...work, offline: true }]);
    store.api.mockResolvedValue({ devices: [home, work] });
    await act(async () => root.render(page));
    expect(cpu()).toBeUndefined();
  });

  it("keeps the reading on a failed roster request", async () => {
    await measured();
    store.api.mockRejectedValue(new Error("Unavailable"));
    await tick();
    expect(cpu()).toBe("23%");
  });

  it("keeps the reading through Checking and a new connection", async () => {
    await measured();
    store.api.mockResolvedValue({ devices: [home, { ...work, checking: true }] });
    await tick();
    await tick(500);
    expect(document.body.textContent).toContain("Checking");
    expect.soft(cpu()).toBe("23%");
    store.api.mockResolvedValue({ devices: [home, { ...work, presence: 2 }] });
    await tick();
    expect(cpu()).toBe("23%");
  });

  it("keeps the reading after hiding and showing the window", async () => {
    await measured();
    const visibility = vi.spyOn(document, "visibilityState", "get");
    try {
      for (const state of ["hidden", "visible"] as const) {
        visibility.mockReturnValue(state);
        await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      }
      expect(cpu()).toBe("23%");
    } finally {
      visibility.mockRestore();
    }
  });

  it("keeps a reading missing from a later snapshot and saves only its height", async () => {
    await measured();
    store.api.mockResolvedValue({ devices: [home, work], loads: {} });
    await tick(30_000);
    expect.soft(cpu()).toBe("23%");
    expect(JSON.parse(localStorage.getItem("omb-devices")!)).toEqual([home, { ...work, measured: true }]);
  });

  it("keeps a reading when the PC stays online with a different presence revision", async () => {
    await measured();
    store.api.mockResolvedValue({ devices: [home, { ...work, presence: 2 }] });
    await tick();
    expect(cpu()).toBe("23%");
  });

  it("ignores an older reply after a slow refresh", async () => {
    await measured();
    const replies: ((value: unknown) => void)[] = [];
    store.api.mockImplementation((path) => path === "/api/devices?load=1"
      ? new Promise((resolve) => replies.push(resolve)) : Promise.resolve({ devices: [home, work] }));
    await tick(31_000);
    expect(cpu()).toBe("23%");
    await tick(29_000);
    await act(async () => replies[1]({ devices: [home, work], loads: { work: { ...reading, cpu: 51 } } }));
    await act(async () => replies[0]({ devices: [home, work], loads: { work: reading } }));
    expect(cpu()).toBe("51%");
  });

  it("drops a removed PC's reading even when another PC takes its name and row", async () => {
    await measured();
    store.api.mockResolvedValue({ devices: [home, device("other", { name: "work" })] });
    await tick();
    expect(cpu()).toBeUndefined();
    store.api.mockResolvedValue({ devices: [home, work] });
    await tick();
    expect(cpu()).toBeUndefined();
  });

  it.each([false, true])("forgets readings on account reset (page closed %s)", async (closed) => {
    const root = await measured();
    let reply!: (value: unknown) => void;
    store.api.mockImplementation((path) => path === "/api/devices?load=1"
      ? new Promise((resolve) => { reply = resolve; }) : Promise.resolve({ devices: [home, work] }));
    await tick(30_000);
    if (closed) await act(async () => root.render(null));
    store.api.mockReturnValue(new Promise(() => {}));
    await act(async () => { reset(); });
    if (closed) await act(async () => root.render(page));
    await act(async () => reply({ devices: [home, work], loads: { work: reading } }));
    expect(cpu()).toBeUndefined();
  });
});

describe("DeviceSwitcher", () => {
  it("opens an account PC without saving it for the next sign-in", async () => {
    const open = setDesktop();
    const peer = { ...device("link:b"), host: "bbbbbbbbbbbbbbbb.link.invalid", directory: true };
    const here = device("a", { current: true });
    const { host } = await renderView([]);
    expect(host.querySelector("button[aria-expanded]")).toBeNull();
    store.api.mockResolvedValue({ devices: [here, peer] });
    await act(async () => { window.dispatchEvent(new CustomEvent("orbit-devices-change")); });
    await act(async () => click(host.querySelector("button[aria-expanded]")!));
    await act(async () => click(document.querySelector('[data-device-id="link:b"]')!));
    expect(open).toHaveBeenCalledWith(peer.host, peer.name, undefined);
    expect(JSON.parse(localStorage.getItem("omb-devices")!)).toEqual([here]);
    store.api.mockImplementation(() => new Promise(() => {}));
    await act(async () => { window.dispatchEvent(new CustomEvent("orbit-devices-change", { detail: { reset: true } })); });
    expect(host.querySelector("button[aria-expanded]")).toBeNull();
  });

  it.each([false, true])("updates the menu without requesting or showing load (phone %s)", async (phone) => {
    vi.useFakeTimers();
    if (phone) setPhone(true); else setDesktop();
    const devices = [device("home", { current: true }), device("work")];
    const { host } = await renderView(devices, vi.fn(), DeviceSwitcher, phone, undefined, false, {
      home: { cpu: 34, memUsed: 57, memTotal: 100 },
    });
    await act(async () => click(host.querySelector("button[aria-expanded]")!));
    devices[1] = device("work", { offline: true });
    await tick();
    expect(document.querySelector('[data-device-id="work"]')?.textContent).toBe("workOffline");
    expect.soft(document.querySelector('[data-device-id="home"]')?.textContent).toBe("homeThis PC");
    expect.soft(document.querySelector("[data-pc-load]")).toBeNull();
    expect(store.api.mock.calls.every(([path]) => path === "/api/devices")).toBe(true);
  });

  it("keeps the menu free of the numbers Settings shows", async () => {
    vi.useFakeTimers();
    setDesktop();
    const devices = [device("home", { current: true }), device("work")];
    const load = { cpu: 34, memUsed: 57, memTotal: 100 };
    const { host } = await renderView(devices, vi.fn(), DeviceSwitcher, false, undefined, false, { home: load, work: load });
    const settings = document.body.appendChild(document.createElement("div"));
    await act(async () => renderRoot(settings).render(createElement(I18nProvider, null, createElement(YourDevices, { alone: false }))));
    await act(async () => click(host.querySelector("button[aria-expanded]")!));
    await tick(31_000);
    expect(settings.querySelectorAll("[data-pc-load]")).toHaveLength(2);
    expect([...host.querySelectorAll("[data-device-id]")].map((row) => row.textContent)).toEqual(["homeThis PC", "work"]);
    expect(host.querySelector("[data-pc-load], [data-load-room]")).toBeNull();
  });

  it.each([false, true])("saves this PC with the rename check (phone %s)", async (phone) => {
    if (phone) setPhone(true); else setDesktop();
    const { host } = await renderView([device("home", { current: true }), device("work")], vi.fn(), DeviceSwitcher, phone);
    await act(async () => click(host.querySelector("button[aria-expanded]")!));
    await act(async () => click(document.querySelector("button[aria-label='Rename this PC']")!));
    const input = document.querySelector("input")!;
    input.value = " Home studio ";
    const save = document.querySelector('button[aria-label="Save"]');
    expect(save).not.toBeNull();
    expect(save!.querySelector("svg.lucide-check")).not.toBeNull();
    await act(async () => click(save!));
    expect(store.api).toHaveBeenCalledWith("/api/devices/name", { method: "PUT", body: JSON.stringify({ name: "Home studio" }) });
    expect(document.querySelector("input")).toBeNull();
  });

  it.each([false, true])("keeps newer PC status when overlapping polls finish out of order (phone %s)", async (phone) => {
    vi.useFakeTimers();
    try {
      if (phone) setPhone(true); else setDesktop();
      const pcs = [device("home", { current: true }), device("work", { checking: true })];
      const { host } = await renderView(pcs, vi.fn(), DeviceSwitcher, phone);
      const answers: ((body: { devices: DeviceItem[] }) => void)[] = [];
      store.api.mockImplementation((path) => path === "/api/devices" ? new Promise((done) => answers.push(done)) : Promise.resolve({}));
      await act(async () => click(host.querySelector("button[aria-expanded]")!));
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(answers).toHaveLength(3);
      const row = () => document.querySelector('[data-device-id="work"]')!;
      await act(async () => answers[1]({ devices: [pcs[0], { ...pcs[1], name: "Studio", checking: false }] }));
      expect(row().textContent).toBe("Studio");
      await act(async () => answers[0]({ devices: [pcs[0], { ...pcs[1], name: "Old PC", checking: false, offline: true }] }));
      expect(row().textContent).toBe("Studio");
      expect(row().className).not.toContain("opacity-50");
      await act(async () => answers[2]({ devices: [pcs[0], { ...pcs[1], name: "Office", checking: false }] }));
      expect(row().textContent).toBe("Office");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])("refreshes checking PCs and renames while the picker stays open (phone %s)", async (phone) => {
    vi.useFakeTimers();
    try {
      if (phone) setPhone(true); else setDesktop();
      const pcs = [device("home", { current: true }), device("work", { checking: true } as Partial<DeviceItem>), device("laptop", { offline: true })];
      const { host } = await renderView(pcs, vi.fn(), DeviceSwitcher, phone);
      await act(async () => click(host.querySelector("button[aria-expanded]")!));
      const row = () => document.querySelector('[data-device-id="work"]')!;
      expect(row().textContent).toContain("Checking");
      expect(row().className).toContain("opacity-50");
      store.api.mockResolvedValue({ devices: [pcs[0], { ...pcs[1], name: "Studio", checking: false }, { ...pcs[2], offline: false }] });
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(row().textContent).toBe("Studio");
      expect(row().className).not.toContain("opacity-50");
      expect(document.body.textContent).not.toContain("Offline");
    } finally {
      vi.useRealTimers();
    }
  });

  it("paints the saved PCs and removes all legacy load before either endpoint answers", async () => {
    setDesktop();
    const load = { cpu: 91, memUsed: 81, memTotal: 100, at: Date.now() };
    localStorage.setItem("omb-devices", JSON.stringify([
      { ...device("home", { current: true }), load },
      { ...device("work"), load: { ...load, at: load.at + 10 * 60_000 } },
    ]));
    store.api.mockReturnValue(new Promise(() => {}));
    const host = document.createElement("div");
    document.body.append(host);
    await act(async () => renderRoot(host).render(createElement(I18nProvider, null, createElement(DeviceSwitcher))));
    await act(async () => click(host.querySelector("button[aria-expanded]")!));
    expect(host.querySelector('[data-device-id="home"] [data-pc-load]')).toBeNull();
    const row = host.querySelector<HTMLButtonElement>('[data-device-id="work"]')!;
    expect(row.querySelector("[data-pc-load]")).toBeNull();
    expect(row.textContent).toBe("work");
    expect(row.disabled).toBe(false);
    expect(localStorage.getItem("omb-devices")).not.toContain('"load"');
  });

  it("opens Devices from the final Connect a Device row", async () => {
    setDesktop();
    const { host, root } = await renderView([device("home", { current: true }), device("work")]);
    await act(async () => click(host.querySelector("button")!));
    const connect = host.querySelector("[data-connect-device]")!;
    expect(connect.textContent).toBe("Connect a Device");
    expect(connect.closest("li")).toBe(host.querySelector("ul")?.lastElementChild);
    await act(async () => click(connect));
    expect(store.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "companion" });
    await act(async () => root.unmount());
  });

  it("connect a device hidden off this PC", async () => {
    setPhone(true);
    vi.stubGlobal("location", { hostname: "abcdefghijklmnop.wink.test" });
    const { host, root } = await renderView([device("home", { current: true }), device("work")], vi.fn(), DeviceSwitcher, true);
    await act(async () => click(host.querySelector("button")!));
    expect(document.querySelector("[data-device-id]")).not.toBeNull();
    expect(document.querySelector("[data-connect-device]")).toBeNull();
    await act(async () => root.unmount());
  });

  it("opens Devices when the native PC opener has no local Tailscale", async () => {
    const open = setDesktop();
    open.mockResolvedValue(false);
    const { host, root } = await renderView([device("home", { current: true }), device("work")]);
    await act(async () => click(host.querySelector("button")!));
    await act(async () => click(host.querySelector('[data-device-id="work"]')!));
    expect(store.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "companion" });
    await act(async () => root.unmount());
  });

  it("is hidden with fewer than 2 devices", async () => {
    setPhone(true);
    const { host } = await renderView([device("home", { current: true })], vi.fn(), DeviceTag);
    expect(host.textContent).toBe("");
  });

  it("jumps in place from a desktop browser", async () => {
    setPhone(false);
    const { host, navigate } = await renderView([device("home", { current: true }), device("work")]);
    await act(async () => click(host.querySelector("button[aria-expanded]")!));
    expect(host.querySelector("ul")?.className).toContain("absolute");
    await act(async () => click(document.querySelector("[data-device-id=work]")!));
    expect(navigate).toHaveBeenCalledWith("https://work.tail1234.ts.net/");
  });

  // The packaged app names itself after package.json, not after productName.
  it.each([
    ["this PC", "home", pkg.name, true],
    ["another PC", "laptop", pkg.name, true],
    ["another PC, in another app's browser", "laptop", "Code", false],
  ])("jumps at once and shuts the menu only in a PC window: %s", async (_label, id, app, stays) => {
    setPhone(false);
    const agent = vi.spyOn(navigator, "userAgent", "get").mockReturnValue(`Mozilla/5.0 (Windows NT 10.0) ${app}/1.0.357 Chrome/138.0.0.0 Electron/38.0.0 Safari/537.36`);
    const replace = vi.spyOn(window.location, "replace").mockImplementation(() => {});
    const leave = vi.fn();
    window.addEventListener("orbit:leave", leave);
    try {
      const { host } = await renderView([device("work", { current: true }), device("home"), device("laptop")], vi.fn(leaveFor));
      const button = host.querySelector("button[aria-expanded]")!;
      await act(async () => click(button));
      await act(async () => click(document.querySelector(`[data-device-id=${id}]`)!));
      expect(replace.mock.calls).toEqual(stays ? [[`https://${id}.tail1234.ts.net/`]] : []);
      expect(leave).toHaveBeenCalledTimes(stays ? 0 : 1);
      expect(button.getAttribute("aria-expanded")).toBe(String(!stays));
    } finally {
      window.removeEventListener("orbit:leave", leave);
      replace.mockRestore();
      agent.mockRestore();
    }
  });

  it("leaves the sidebar to the phone header", async () => {
    setPhone(true);
    const { host } = await renderView([device("home", { current: true }), device("work")]);
    expect(host.textContent).toBe("");
  });

  it("marks the current PC and jumps to another from the phone drawer", async () => {
    setPhone(true);
    const { host, navigate } = await renderView(
      [device("home", { current: true }), device("laptop", { offline: true }), device("work")],
      vi.fn(),
      DeviceSwitcher,
      true,
    );
    const toggle = host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    expect(toggle.getAttribute("aria-label")).toBe("Your PCs");
    expect(toggle.textContent).toBe("home");
    expect(document.querySelector("ul")).toBeNull();
    await act(async () => click(toggle));
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(document.body.textContent).toContain("This PC");
    expect(document.body.textContent).toContain("Offline");
    await act(async () => click(document.querySelector("[data-device-id=home]")!));
    expect(navigate).not.toHaveBeenCalled();
    expect(document.querySelector("ul:not([inert])")).toBeNull();
    await act(async () => click(toggle));
    await act(async () => click(document.querySelector("[data-device-id=work]")!));
    expect(navigate).toHaveBeenCalledWith("https://work.tail1234.ts.net/");
  });

  it.each([["desktop", false], ["phone", true]])("marks an offline PC in the %s list", async (_label, phone) => {
    setPhone(phone);
    const open = phone ? vi.fn() : setDesktop();
    const { host, navigate } = await renderView(
      [device("home", { current: true, offline: true }), device("laptop", { offline: true })],
      vi.fn(),
      DeviceSwitcher,
      phone,
    );
    await act(async () => click(host.querySelector("button[aria-expanded]")!));
    const offline = document.querySelector<HTMLButtonElement>("[data-device-id=laptop]")!;
    expect(offline.disabled).toBe(false);
    expect(offline.className).toContain("opacity-50");
    expect(offline.textContent).toContain("Offline");
    const current = document.querySelector<HTMLButtonElement>("[data-device-id=home]")!;
    expect(current.disabled).toBe(false);
    expect(current.className).not.toContain("opacity-50");
    expect(current.textContent).toContain("This PC");
    expect(current.textContent).not.toContain("Offline");
    await act(async () => click(offline));
    if (phone) {
      expect(navigate).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    } else {
      expect(open).toHaveBeenCalledWith("laptop.tail1234.ts.net", "laptop", undefined);
      expect(navigate).not.toHaveBeenCalled();
      expect(host.querySelector("ul:not([inert])")).toBeNull();
    }
  });

  it.each([["phone", true], ["desktop browser", false]])("says an offline PC is offline instead of leaving from a %s", async (_label, phone) => {
    setPhone(phone);
    const { host, navigate } = await renderView(
      [device("home", { current: true }), device("work", { name: "Work", offline: true })],
      vi.fn(),
      DeviceSwitcher,
      phone,
    );
    await act(async () => click(host.querySelector("button[aria-expanded]")!));
    await act(async () => click(document.querySelector("[data-device-id=work]")!));
    expect(navigate).not.toHaveBeenCalled();
    expect(document.querySelector("[data-device-note]")?.textContent).toBe("Work is offline.");
    await act(async () => click(document.querySelector("[data-device-id=home]")!));
    await act(async () => click(host.querySelector("button[aria-expanded]")!));
    expect(document.querySelector("[data-device-note]")).toBeNull();
  });

  it("claims no PC as this one in another PC's desktop app window", async () => {
    setPhone(false);
    const agent = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0) Chrome/138.0.0.0 Electron/38.0.0 Safari/537.36");
    try {
      const { host, navigate } = await renderView([device("home", { current: true }), device("work")]);
      await act(async () => click(host.querySelector("button[aria-expanded]")!));
      expect(document.querySelector("[data-device-id=home]")!.textContent).not.toContain("This PC");
      await act(async () => click(document.querySelector("[data-device-id=work]")!));
      expect(navigate).toHaveBeenCalledWith("https://work.tail1234.ts.net/");
    } finally {
      agent.mockRestore();
    }
  });

  it("hands the phone jump to Back navigation", async () => {
    setPhone(true);
    store.api.mockResolvedValue({ devices: [device("home", { current: true }), device("work")] });
    const host = document.createElement("div");
    document.body.append(host);
    await act(async () => renderRoot(host).render(createElement(I18nProvider, null, createElement(DeviceSwitcher, { labeled: true }))));
    const leave = vi.fn();
    window.addEventListener("orbit:leave", leave);
    await act(async () => click(host.querySelector("button[aria-expanded]")!));
    await act(async () => click(document.querySelector("[data-device-id=work]")!));
    window.removeEventListener("orbit:leave", leave);
    expect(leave).toHaveBeenCalledOnce();
    expect(leave.mock.calls[0][0].detail).toBe("https://work.tail1234.ts.net/");
  });

  it("refreshes devices when the menu opens", async () => {
    setPhone(false);
    setDesktop();
    const { host } = await renderView([device("laptop", { current: true }), device("work")]);
    expect(host.querySelector("button[aria-expanded] .lucide-monitor")).not.toBeNull();
    store.api.mockResolvedValue({ devices: [device("laptop", { current: true, laptop: true }), device("work")] });
    await act(async () => click(host.querySelector("button[aria-expanded]")!));
    expect(store.api.mock.calls.filter(([path]) => path === "/api/devices")).toHaveLength(2);
    expect(host.querySelector("[data-device-id=laptop] .lucide-laptop")).not.toBeNull();
  });

  it("renames this PC inline", async () => {
    setPhone(true);
    const { host } = await renderView([device("home", { current: true, name: "EDWARD-PC" }), device("work")], vi.fn(), DeviceSwitcher, true);
    await act(async () => click(host.querySelector("button[aria-expanded]")!));
    expect(document.querySelectorAll("button[aria-label='Rename this PC']")).toHaveLength(1);
    await act(async () => click(document.querySelector("button[aria-label='Rename this PC']")!));
    let input = document.querySelector("input")!;
    expect(input.value).toBe("EDWARD-PC");
    await act(async () => key(input, "Escape"));
    expect(document.querySelector("input")).toBeNull();
    expect(store.api).toHaveBeenCalledTimes(2);

    await act(async () => click(document.querySelector("button[aria-label='Rename this PC']")!));
    input = document.querySelector("input")!;
    input.value = "   ";
    await act(async () => key(input, "Enter"));
    expect(store.api).toHaveBeenCalledTimes(2);

    store.api.mockResolvedValueOnce({ name: "Home" });
    store.api.mockResolvedValue({ devices: [device("home", { current: true, name: "Home" }), device("work")] });
    input.value = " Home ";
    await act(async () => key(input, "Enter"));
    expect(store.api).toHaveBeenCalledWith("/api/devices/name", { method: "PUT", body: JSON.stringify({ name: "Home" }) });
    expect(store.api).toHaveBeenLastCalledWith("/api/devices");
    expect(document.querySelector("input")).toBeNull();
    expect(document.querySelector("[data-device-id=home]")!.textContent).toContain("Home");
  });

  it("closes the phone menu when the drawer shuts", async () => {
    setPhone(true);
    const { host, root } = await renderView(
      [device("home", { current: true }), device("work")],
      vi.fn(),
      DeviceSwitcher,
      true,
      true,
    );
    const toggle = host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    await act(async () => click(toggle));
    expect(document.querySelector("ul:not([inert])")).not.toBeNull();
    await act(async () => root.render(createElement(I18nProvider, null, createElement(DeviceSwitcher, { labeled: true, drawerOpen: false }))));
    expect(document.querySelector("ul:not([inert])")).toBeNull();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await act(async () => root.render(createElement(I18nProvider, null, createElement(DeviceSwitcher, { labeled: true, drawerOpen: true }))));
    expect(document.querySelector("ul:not([inert])")).toBeNull();
    expect(host.querySelector("button[aria-expanded]")!.getAttribute("aria-expanded")).toBe("false");
  });

  it("shows in the desktop app and opens another PC in its own window", async () => {
    setPhone(false);
    const open = setDesktop();
    const { host, navigate } = await renderView([device("home", { current: true }), device("work", { name: "Work" })]);
    const toggle = host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    await act(async () => click(toggle));
    await act(async () => click(host.querySelector("[data-device-id=home]")!));
    expect(open).not.toHaveBeenCalled();
    expect(host.querySelector("ul:not([inert])")).toBeNull();
    await act(async () => click(toggle));
    await act(async () => click(host.querySelector("[data-device-id=work]")!));
    expect(open).toHaveBeenCalledWith("work.tail1234.ts.net", "Work", undefined);
    expect(navigate).not.toHaveBeenCalled();
    expect(host.querySelector("ul:not([inert])")).toBeNull();
  });

  it("keeps the desktop menu on screen beside a narrow sidebar", async () => {
    setPhone(false);
    setDesktop();
    const { host } = await renderView([device("home", { current: true }), device("work")]);
    const aside = document.createElement("aside");
    document.body.append(aside);
    aside.append(host);
    const box = (left: number, right: number) => new DOMRect(left, 0, right - left, 40);
    vi.spyOn(aside, "getBoundingClientRect").mockReturnValue(box(0, 220));
    vi.spyOn(host, "getBoundingClientRect").mockReturnValue(box(0, 204));
    const toggle = host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    Object.defineProperty(toggle, "offsetParent", { value: host });
    await act(async () => click(toggle));
    expect(host.querySelector("ul")!.style.right).toBe("-44px");
  });

  it("clamps the desktop menu to a wide sidebar's own edges", async () => {
    setPhone(false);
    setDesktop();
    const { host } = await renderView([device("home", { current: true }), device("work")]);
    const aside = document.createElement("aside");
    document.body.append(aside);
    aside.append(host);
    const box = (left: number, right: number) => new DOMRect(left, 0, right - left, 40);
    vi.spyOn(aside, "getBoundingClientRect").mockReturnValue(box(100, 400));
    vi.spyOn(host, "getBoundingClientRect").mockReturnValue(box(100, 204));
    const toggle = host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    Object.defineProperty(toggle, "offsetParent", { value: host });
    await act(async () => click(toggle));
    expect(host.querySelector("ul")!.style.right).toBe("-144px");
  });
});

describe("DeviceTag", () => {
  const pcs = [device("home", { current: true, name: "Home" }), device("work")];

  it("names this PC in remote windows", async () => {
    setPhone(false);
    const { host } = await renderView(pcs, vi.fn(), DeviceTag);
    expect(host.querySelector("[data-device-tag]")!.textContent).toBe("Home");
    expect(host.querySelector("[data-device-tag] .lucide-monitor")).not.toBeNull();
  });

  it("stays out of the phone header", async () => {
    setPhone(true);
    const { host } = await renderView(pcs, vi.fn(), DeviceTag);
    expect(host.querySelector("[data-device-tag]")).toBeNull();
    expect(host.querySelector("[data-device-switcher]")).toBeNull();
    expect(host.textContent).toBe("");
    expect(store.api).not.toHaveBeenCalled();
  });

  it("shows this PC's icon and name on the phone drawer", async () => {
    setPhone(true);
    const { host } = await renderView(pcs, vi.fn(), DeviceSwitcher, true);
    const tag = host.querySelector("button[data-device-tag]")!;
    expect(tag.getAttribute("title")).toBe("Home");
    expect(tag.textContent).toBe("Home");
    expect(tag.querySelector(".lucide-monitor")).not.toBeNull();
    expect(store.api).toHaveBeenCalledTimes(1);
  });

  it("shows a laptop icon on a laptop", async () => {
    setPhone(true);
    const { host } = await renderView([device("laptop", { current: true, laptop: true, name: "Laptop" }), device("work")], vi.fn(), DeviceSwitcher, true);
    expect(host.querySelector("[data-device-tag] .lucide-laptop")).not.toBeNull();
    expect(host.querySelector("[data-device-tag]")!.textContent).toBe("Laptop");
  });

  it("shows only a 40 px icon in the phone icon rail and names the PC in its tooltip", async () => {
    setPhone(true);
    const { host } = await renderView(pcs, vi.fn(), DeviceSwitcher, true, undefined, true);
    const tag = host.querySelector("button[data-device-tag]")!;
    expect(tag.textContent).toBe("");
    expect(tag.className).toContain("size-10");
    expect(tag.getAttribute("title")).toBe("Your PCs: Home");
    expect(tag.getAttribute("aria-label")).toBe("Your PCs: Home");
    expect(tag.querySelector(".lucide-monitor")?.getAttribute("width")).toBe("20");
    await act(async () => click(tag));
    expect(document.querySelector("ul")?.className).toContain("fixed");
    expect(document.querySelector("[data-device-id=home]")!.textContent).toContain("This PC");
  });

  it("hides the phone drawer picker with one PC", async () => {
    setPhone(true);
    const { host } = await renderView([pcs[0]], vi.fn(), DeviceSwitcher, true);
    expect(host.textContent).toBe("");
    expect(host.querySelector("[data-device-switcher]")).toBeNull();
  });

  it("portals the phone menu so the drawer cannot clip it", async () => {
    setPhone(true);
    const { host } = await renderView(pcs, vi.fn(), DeviceSwitcher, true);
    const drawer = document.createElement("div");
    drawer.setAttribute("data-phone-drawer", "");
    drawer.append(host);
    await act(async () => click(host.querySelector("button[aria-expanded]")!));
    const menu = document.querySelector("ul");
    expect(menu).not.toBeNull();
    expect(drawer.contains(menu)).toBe(false);
    expect(menu?.className).toContain("fixed");
  });

  it("is hidden in the local desktop app", async () => {
    setPhone(false);
    setDesktop();
    const { host } = await renderView(pcs, vi.fn(), DeviceTag);
    expect(host.textContent).toBe("");
    expect(store.api).not.toHaveBeenCalled();
  });

  it("is hidden with a single PC", async () => {
    setPhone(true);
    const { host } = await renderView([pcs[0]], vi.fn(), DeviceTag);
    expect(host.textContent).toBe("");
  });
});

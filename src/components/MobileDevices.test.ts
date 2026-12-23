// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { resetRelay } from "./PhoneAccessSettings";
import { PhoneLinkSettings } from "./PhoneLinkSettings";

const request = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>();
const host = "abcdefghijklmnop.app.getwink.dev";
const relay = { enabled: true, configured: true, state: "connected", host };
const denied = () => Response.json({ error: "not found" }, { status: 404 });
const phones = [{ id: "p1", name: "Phone", createdAt: 10, lastSeenAt: 20 }];
const devices = [
  { deviceId: "current", name: "Studio", current: true, host },
  { deviceId: "other", name: "Office", current: false, host: "other.fixture.invalid" },
];
let root: Root;
let view: HTMLElement;
let status: () => Response | Promise<Response>;
let roster: typeof devices;
const copy = vi.fn();
const button = (text: string, container: ParentNode = view) =>
  [...container.querySelectorAll("button")].find((node) => node.textContent === text);
const click = async (text: string, container?: ParentNode) => act(async () => button(text, container)!.click());

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("location", { hostname: host });
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: copy } });
  localStorage.setItem("omb-locale", "en");
  view = document.body.appendChild(document.createElement("div"));
  root = createRoot(view);
  status = () => Response.json(relay);
  roster = devices;
  vi.stubGlobal("fetch", request);
  request.mockImplementation(async (path: string) => {
    if (path.startsWith("/api/devices")) return Response.json({ devices: roster });
    if (path === "/api/phone-relay/status") return status();
    if (path === "/api/phone-relay/code") return Response.json({ code: "ABCDEF" });
    if (path === "/api/phone/devices") return Response.json({ phones });
    if (path === "/api/phone/devices/p1") return Response.json({ ok: true });
    return denied();
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  view.remove();
  resetRelay();
  request.mockReset();
  copy.mockReset();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const render = () => act(async () => root.render(createElement(I18nProvider, null, createElement(PhoneLinkSettings))));

describe("Devices on a phone", () => {
  it("puts Get Code below the warning and keeps the two sign-in shortcuts separate from pairing", async () => {
    await render();
    const get = button("Get Code")!;
    expect(get.closest(".usage-control")).toBeNull();
    expect(get.closest("[data-account-row]")?.textContent).toContain("Only share it with someone you trust.Get Code");
    expect(view.textContent).toContain("Connected to Studio");
    expect(view.textContent).toContain("Your other PCs");
    expect(view.textContent).toContain("Signed in to Studio");
    expect(view.querySelector("[data-relay-qr], [data-room-code-text]")).toBeNull();
    await click("Show QR code");
    expect(view.querySelector("[data-relay-qr]")?.getAttribute("data-url")).toBe(`https://${host}/`);
    await click("Copy link");
    expect(copy).toHaveBeenLastCalledWith(`https://${host}/`);
    await click("Find Studio by code");
    expect(view.querySelector("[data-room-code-text]")?.textContent).toBe("ABCDEF");
    await click("Copy");
    expect(copy).toHaveBeenLastCalledWith("ABCDEF");
    expect(request.mock.calls.flat()).not.toContain("/api/phone/pairing");
  });

  it("waits for access before showing anything saved and still opens other PCs after a refusal", async () => {
    localStorage.setItem("omb-phone-relay", JSON.stringify({ status: relay, phones }));
    localStorage.setItem("omb-devices", JSON.stringify([{ ...devices[0], name: "Old PC" }]));
    let refuse!: () => void;
    status = () => new Promise((resolve) => { refuse = () => resolve(denied()); });
    await render();
    expect(view.textContent).not.toMatch(/Old PC|can’t add|Get Code|Signed in to|Do this on/);
    expect(view.querySelector("[data-relay-qr], [data-signed-in], [role=switch]")).toBeNull();
    await act(async () => refuse());
    expect(view.textContent).toContain("This phone can’t add devices to Studio. On the Studio PC, open Wink → Settings → Devices.");
    expect(view.querySelector("[data-this-pc] button, [data-signed-in], [data-phone-access-setup]")).toBeNull();
    expect(request.mock.calls.flat()).not.toContain("/api/phone/devices");
    await click("Other ways to connect");
    expect(view.textContent).toContain("open Wink on the Studio PC and go to Settings → Devices → Other ways to connect.");
    expect(button("Set Up")).toBeUndefined();
    const leave = vi.fn();
    window.addEventListener("orbit:leave", leave, { once: true });
    await click("Open");
    expect(leave).toHaveBeenCalledWith(expect.objectContaining({ detail: "https://other.fixture.invalid/" }));
  });

  it("uses the same roster for the directions and the picker as the current PC name arrives", async () => {
    roster = devices.slice(1);
    status = denied;
    await render();
    expect(view.textContent).toContain("On this PC, open Wink → Settings → Devices.");
    expect(request.mock.calls.filter(([path]) => path === "/api/devices")).toHaveLength(1);
    roster = devices;
    await act(async () => window.dispatchEvent(new Event("orbit-devices-change")));
    expect(view.textContent).toContain("On the Studio PC, open Wink → Settings → Devices.");
    expect(view.querySelector("[data-your-pcs]")?.textContent).not.toContain("Studio");
  });

  it("accepts a slow status but never lets an older response undo a refusal", async () => {
    const replies: Array<(response: Response) => void> = [];
    status = () => new Promise((resolve) => replies.push(resolve));
    await render();
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    await act(async () => replies[0]!(Response.json(relay)));
    expect(button("Get Code")).toBeDefined();
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    await act(async () => replies[2]!(denied()));
    await act(async () => replies[1]!(Response.json(relay)));
    expect(button("Get Code")).toBeUndefined();
    expect(view.querySelector("[data-signed-in]")).toBeNull();
  });

  it("drops the QR, code, list and removal prompt when the next status denies access", async () => {
    await render();
    await click("Show QR code");
    await click("Find Studio by code");
    await click("Remove");
    status = denied;
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(view.textContent).toContain("This phone can’t add devices to Studio.");
    expect(document.querySelector("[data-relay-qr], [data-open-code], [data-signed-in], [role=dialog]")).toBeNull();
    expect(button("Get Code")).toBeUndefined();
  });

  it("does not present a network failure as a restriction", async () => {
    status = () => Response.json({ error: "unavailable" }, { status: 503 });
    await render();
    expect(view.textContent).not.toMatch(/can’t add|Get Code/);
    expect(view.querySelector("[data-this-pc] .usage-email")?.textContent?.trim()).toBeTruthy();
    expect(button("Open")).toBeDefined();
  });

  it("asks for CPU and memory only while a PC it lists is online", async () => {
    const asked = () => request.mock.calls.filter(([path]) => path === "/api/devices?load=1").length;
    const away = { ...devices[1]!, offline: true };
    roster = [devices[0]!, away];
    await render();
    await act(async () => { await vi.advanceTimersByTimeAsync(40_000); });
    expect(asked()).toBe(0);
    roster = devices;
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(asked()).toBe(1);
    expect(view.querySelector("[data-your-pcs]")?.textContent).not.toContain("Studio");
  });

  it("requires confirmation before removing a signed-in device", async () => {
    await render();
    const removed = () => request.mock.calls.filter(([path]) => path === "/api/phone/devices/p1");
    await click("Remove");
    expect(removed()).toHaveLength(0);
    await click("Cancel", document);
    expect(removed()).toHaveLength(0);
    await click("Remove");
    await click("Remove", document.querySelector("[role=dialog]")!);
    expect(removed()).toEqual([["/api/phone/devices/p1", expect.objectContaining({ method: "DELETE" })]]);
    expect(view.textContent).toContain("No devices yet.");
  });
});

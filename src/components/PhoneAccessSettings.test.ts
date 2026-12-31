// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { ServerError } from "@/lib/server-error-text";
import type { api } from "@/state/store";
import { PhoneAccessSettings, resetRelay, warmRelay, type RelayStatus } from "./PhoneAccessSettings";

const request = vi.fn<typeof api>();
const HOST = "abcdefghijklmnop.wink.test";
const status = (over: Partial<RelayStatus> = {}): RelayStatus => ({
  configured: true,
  enabled: true,
  state: "connected",
  host: HOST,
  relayRttMs: 31,
  certNotAfter: Date.UTC(2027, 0, 5),
  lastError: null,
  nextRetryAt: null,
  problem: null,
  ...over,
});
const joinable = () => status({ available: true, configured: false, enabled: false, state: "off", host: null, joinable: true });
const DOOR = "app.getwink.dev";
const DOOR_HOST = `abcdefghijklmnop.${DOOR}`;

type Route = (init?: RequestInit) => Awaited<ReturnType<typeof api>>;

function serve(routes: Record<string, Route>) {
  request.mockImplementation(async (path: string, init?: RequestInit) => {
    const route = routes[`${init?.method ?? "GET"} ${path}`];
    if (!route) throw new Error(`no route ${init?.method ?? "GET"} ${path}`);
    return route(init);
  });
}

const pcs = (...devices: object[]) => vi.stubGlobal("fetch", vi.fn(async () => Response.json({ devices })));

beforeEach(() => pcs());

afterEach(() => {
  request.mockReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  resetRelay();
  document.body.innerHTML = "";
});

async function renderView(props: object = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(PhoneAccessSettings, { request, onNoRelay: () => {}, ...props }))));
  return { host, root };
}

const click = (target: Element) => target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
const button = (host: Element, name: string) =>
  [...host.querySelectorAll("button")].find((candidate) => candidate.textContent === name || candidate.getAttribute("aria-label") === name)!;

const rows = (host: Element) => [...host.querySelectorAll("[data-account-row]")];
const names = (host: Element) => [...host.querySelectorAll("[data-device-name]")].map((name) => name.textContent);
const phone = (id: string, name: string, lastSeenAt = Date.now()) => ({ id, name, createdAt: lastSeenAt, lastSeenAt });
const reachRow = (host: Element) => host.querySelector("[data-reach] [data-reach-row]")!;

function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("PhoneAccessSettings", () => {
  it.each([
    ["reconnecting", status({ state: "reconnecting" }), false],
    ["enrolling", status({ state: "enrolling", host: null }), false],
    ["connected", status(), true],
  ])("lets a code be made only once this PC is connected with a host: %s", async (_name, relay, ready) => {
    serve({ "GET /api/phone-relay/status": () => relay, "GET /api/google-account": () => ({ state: "signed-in" }), "GET /api/phone/devices": () => ({ phones: [] }) });
    const onPairable = vi.fn();
    const { root } = await renderView({ onPairable });
    expect(onPairable).toHaveBeenLastCalledWith(ready);
    await act(async () => root.unmount());
  });

  it("says not available without a relay this PC can set up, or when the PC refuses the status", async () => {
    serve({ "GET /api/phone-relay/status": () => status({ configured: false, enabled: false, state: "off", host: null }) });
    const off = await renderView();
    expect(off.host.textContent).toContain("Not available on this PC yet. Use Tailscale below.");
    expect(off.host.querySelector('[role="switch"]')).toBeNull();
    await act(async () => off.root.unmount());

    request.mockRejectedValue(new Error("not found"));
    const refused = await renderView();
    expect(refused.host.textContent).toContain("Not available on this PC yet. Use Tailscale below.");
    await act(async () => refused.root.unmount());
  });

  it.each([
    ["en", "This Mac", "Let my devices use this Mac", "Not available on this Mac yet. Use Tailscale below."],
    ["ko", "이 Mac", "내 기기에서 이 Mac 사용하기", "이 Mac에서는 아직 사용할 수 없어요. 아래 Tailscale을 사용하세요."],
  ])("names this computer a Mac on a Mac in %s", async (locale, here, reach, unavailable) => {
    localStorage.setItem("omb-locale", locale);
    vi.stubGlobal("ogb", { platform: "darwin" });
    serve({ "GET /api/phone-relay/status": () => status({ configured: false, enabled: false, state: "off", host: null }) });
    const { host, root } = await renderView();
    expect(names(host)).toEqual([here]);
    expect(reachRow(host).textContent).toContain(reach + unavailable);
    expect(host.textContent).not.toMatch(/this PC|이 PC/i);
    await act(async () => root.unmount());
  });

  it.each([
    ["en", "setup code", "Set Up Tailscale"],
    ["ko", "설정 코드", "Tailscale 설정하기"],
  ])("with no relay, one button in the switch's place offers Tailscale, never a setup code, in %s", async (locale, copy, offer) => {
    localStorage.setItem("omb-locale", locale);
    const onNoRelay = vi.fn();
    const setup = vi.fn();
    serve({
      "GET /api/phone-relay/status": () => status({ available: true, configured: false, enabled: false, state: "off", host: null }),
      "GET /api/google-account": () => ({ state: "signed-in", email: "fixture@example.invalid" }),
      "POST /api/phone-relay/setup": setup,
    });
    const { host, root } = await renderView({ onNoRelay });
    expect([...reachRow(host).querySelectorAll("button")].map((control) => control.textContent)).toEqual([offer]);
    await act(async () => click(button(host, offer)));
    expect(onNoRelay).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.querySelector("input")).toBeNull();
    expect(document.body.textContent?.toLowerCase()).not.toContain(copy);
    expect(setup).not.toHaveBeenCalled();
    await act(async () => root.unmount());
  });

  it("with no relay, never asks a signed-out user to sign in to turn it on", async () => {
    const onNoRelay = vi.fn();
    vi.stubGlobal("ogb", { googleAccount: { signIn: vi.fn(), cancel: vi.fn(), signOut: vi.fn() } });
    serve({
      "GET /api/phone-relay/status": () => status({ available: true, configured: false, enabled: false, state: "off", host: null }),
      "GET /api/google-account": () => ({ state: "signed-out" }),
    });
    const { host, root } = await renderView({ onNoRelay });
    expect(host.textContent).not.toContain("Sign in with Google to turn this on.");
    expect(host.textContent).toContain("Not available on this PC yet. Use Tailscale below.");
    await act(async () => click(button(host, "Set Up Tailscale")));
    expect(onNoRelay).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
  });


  it.each([
    ["en", "Connect to this PC from your devices?", "Turn On", "Point your phone's camera at the code."],
    ["ko", "내 기기에서 이 PC에 연결할까요?", "켜기", "휴대폰 카메라로 코드를 비추세요."],
  ])("with a relay to join, the switch asks once, joins with Google and shows the QR, in %s", async (locale, ask, turnOn, open) => {
    localStorage.setItem("omb-locale", locale);
    const onNoRelay = vi.fn();
    let relay = joinable();
    const enroll = vi.fn(() => (relay = status()));
    serve({
      "GET /api/phone-relay/status": () => relay,
      "GET /api/google-account": () => ({ state: "signed-in", email: "fixture@example.invalid" }),
      "GET /api/phone/devices": () => ({ phones: [] }),
      "POST /api/phone-relay/google-enroll": enroll,
    });
    const { host, root } = await renderView({ onNoRelay });
    expect(host.textContent).toContain("fixture@example.invalid");
    const toggle = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(toggle.disabled).toBe(false);
    await act(async () => click(toggle));
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain(ask);
    expect(enroll).not.toHaveBeenCalled();
    await act(async () => click(button(dialog, turnOn)));
    expect(enroll).toHaveBeenCalledTimes(1);
    expect(enroll).toHaveBeenCalledWith({ method: "POST" });
    expect(onNoRelay).not.toHaveBeenCalled();
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(host.querySelector("[data-relay-qr]")?.getAttribute("data-url")).toBe(`https://${HOST}/`);
    expect(host.textContent).toContain(open);
    await act(async () => root.unmount());
  });

  it.each([
    ["en", "relay-full", "The fast phone link is full this week. Use Tailscale for now."],
    ["en", "relay-unavailable", "Not available on this PC yet. Use Tailscale below."],
    ["en", "enroll-failed", "Not available on this PC yet. Use Tailscale below."],
    ["ko", "relay-full", "빠른 휴대폰 연결이 이번 주에는 꽉 찼어요. 지금은 Tailscale을 사용하세요."],
  ])("a join refused in %s with %s goes to the other ways with one line", async (locale, refusal, line) => {
    localStorage.setItem("omb-locale", locale);
    const onNoRelay = vi.fn();
    serve({
      "GET /api/phone-relay/status": joinable,
      "GET /api/google-account": () => ({ state: "signed-in", email: "fixture@example.invalid" }),
      "POST /api/phone-relay/google-enroll": () => {
        throw new ServerError(refusal);
      },
    });
    const { host, root } = await renderView({ onNoRelay });
    const toggle = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
    await act(async () => click(toggle));
    await act(async () => click(document.querySelector<HTMLElement>('[role="dialog"] button:last-of-type')!));
    expect(onNoRelay).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(line);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await act(async () => root.unmount());
  });

  it("with a relay to join, a signed-out PC signs in first", async () => {
    const signIn = vi.fn(async () => ({ ok: true as const, email: "fixture@example.invalid" }));
    vi.stubGlobal("ogb", { googleAccount: { signIn, finish: vi.fn(async () => {}), cancel: vi.fn(), signOut: vi.fn() } });
    serve({ "GET /api/phone-relay/status": joinable, "GET /api/google-account": () => ({ state: "signed-out" }) });
    const { host, root } = await renderView();
    expect(host.textContent).toContain("Sign in with Google to turn this on.");
    await act(async () => click(button(host, "Let my devices use this PC")));
    await act(async () => click(button(document.body, "Turn On")));
    expect(signIn).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
  });

  it("says not available when the relay is forced off", async () => {
    serve({ "GET /api/phone-relay/status": () => status({ available: false, configured: false, enabled: false, state: "off", host: null }) });
    const off = await renderView();
    expect(off.host.textContent).toContain("Not available on this PC yet. Use Tailscale below.");
    await act(async () => off.root.unmount());
  });

  it.each(["setup", "enroll"])("keeps another code entered during %s", async (path) => {
    const relay = status({ available: true, state: path === "setup" ? "off" : "enrolling", host: null, lastError: "test" });
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    serve({
      "GET /api/phone-relay/status": () => relay,
      "GET /api/phone/devices": () => ({ phones: [] }),
      [`POST /api/phone-relay/${path}`]: () => pending.then(() => relay),
    });
    const { host, root } = await renderView();
    const input = () => host.querySelector<HTMLInputElement>("[data-phone-access-setup] input")!;
    try {
      await act(async () => type(input(), "first"));
      await act(async () => click(button(host, "Set Up")));
      await act(async () => type(input(), "second"));
      await act(async () => finish());
      expect(input().value).toBe("second");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("shows why the relay client could not start next to a setup code box", async () => {
    const CODE = "wks1:wink.test:wki1.invite.sig";
    const setup = vi.fn(() => status({ state: "reconnecting", host: null, base: "wink.test" }));
    serve({
      "GET /api/phone-relay/status": () =>
        status({ available: true, base: "wink.test", state: "off", host: null, lastError: 'Dynamic require of "crypto" is not supported' }),
      "GET /api/phone/devices": () => ({ phones: [] }),
      "POST /api/phone-relay/setup": setup,
    });
    const { host, root } = await renderView();
    expect(host.querySelector("[data-phone-access-error]")?.textContent).toBe('Dynamic require of "crypto" is not supported');
    expect(host.querySelector("[data-phone-access-setup]")).not.toBeNull();
    await act(async () => type(host.querySelector<HTMLInputElement>('input[aria-label="Setup Code"]')!, CODE));
    await act(async () => click(button(host, "Set Up")));
    expect(setup).toHaveBeenCalledWith({ method: "POST", body: JSON.stringify({ code: CODE }) });
    expect(host.textContent).toContain("Connecting...");
    await vi.waitFor(() => expect(host.querySelector("[data-phone-access-setup]")).toBeNull());
    await act(async () => root.unmount());
  });

  it("names a used, expired or failed setup code in plain words", async () => {
    let answer = "invite-used";
    serve({
      "GET /api/phone-relay/status": () => status({ available: true, base: "wink.test", state: "off", host: null, lastError: "relay client failed" }),
      "GET /api/phone/devices": () => ({ phones: [] }),
      "POST /api/phone-relay/setup": () => {
        throw new ServerError(answer);
      },
    });
    const { host, root } = await renderView();
    await act(async () => type(host.querySelector<HTMLInputElement>('input[aria-label="Setup Code"]')!, "wks1:wink.test:wki1.invite.sig"));
    for (const [code, text] of [
      ["invite-used", "This setup code was already used. Ask for a new one."],
      ["invite-expired", "This setup code has expired. Ask for a new one."],
      ["enroll-failed", "Could not set up phone access. Try again, or ask for a new setup code."],
    ]) {
      answer = code;
      await act(async () => click(button(host, "Set Up")));
      expect(host.querySelector('[role="alert"]')?.textContent).toBe(text);
    }
    await act(async () => root.unmount());
  });

  it("keeps the service's own words under Details when a setup code is refused for another reason", async () => {
    serve({
      "GET /api/phone-relay/status": () => status({ available: true, base: "wink.test", state: "off", host: null, lastError: "relay client failed" }),
      "GET /api/phone/devices": () => ({ phones: [] }),
      "POST /api/phone-relay/setup": () => {
        throw new ServerError("the setup code names an invalid relay address");
      },
    });
    const { host, root } = await renderView();
    await act(async () => type(host.querySelector<HTMLInputElement>('input[aria-label="Setup Code"]')!, "wks1:wink.test:wki1.invite.sig"));
    await act(async () => click(button(host, "Set Up")));
    const alert = host.querySelector('[role="alert"]')!;
    expect(alert.querySelector("p")?.textContent).toBe("Phone access didn't finish setting up. Try again, or get a new setup code.");
    expect(alert.querySelector("details > div")?.textContent).toBe("the setup code names an invalid relay address");
    expect(alert.textContent).not.toContain("Wink couldn't finish that.");
    await act(async () => root.unmount());
  });

  it("clears a refusal as soon as the code is edited, in either setup box", async () => {
    for (const [relay, route] of [
      [status({ available: true, state: "off", host: null, lastError: "relay client failed" }), "POST /api/phone-relay/setup"],
      [status({ state: "enrolling", host: null }), "POST /api/phone-relay/enroll"],
    ] as const) {
      serve({
        "GET /api/phone-relay/status": () => relay,
        "GET /api/phone/devices": () => ({ phones: [] }),
        [route]: () => {
          throw new ServerError("the setup code names an invalid relay address");
        },
      });
      const { root } = await renderView();
      const input = document.querySelector("input")!;
      await act(async () => type(input, "wks1:localhost:wki1.a.b"));
      await act(async () => input.form!.requestSubmit());
      expect(document.querySelector('[role="alert"]'), route).not.toBeNull();
      await act(async () => type(input, "wks1:wink.test:wki1.a.b"));
      expect(document.querySelector('[role="alert"]'), route).toBeNull();
      await act(async () => root.unmount());
    }
  });

  it("takes a setup code in the retry box", async () => {
    const CODE = "wks1:wink.test:wki1.invite.sig";
    const enroll = vi.fn(() => status({ base: "wink.test" }));
    serve({
      "GET /api/phone-relay/status": () => status({ state: "enrolling", host: null, base: "wink.test" }),
      "GET /api/phone/devices": () => ({ phones: [] }),
      "POST /api/phone-relay/enroll": enroll,
    });
    const { host, root } = await renderView();
    await act(async () => type(host.querySelector<HTMLInputElement>('input[aria-label="Setup Code"]')!, CODE));
    await act(async () => click(button(host, "Set Up")));
    expect(enroll).toHaveBeenCalledWith({ method: "POST", body: JSON.stringify({ invite: CODE }) });
    await vi.waitFor(() => expect(host.querySelector('input[aria-label="Setup Code"]')).toBeNull());
    await act(async () => root.unmount());
  });

  it("asks for a setup code again after a refused one, by the same name", async () => {
    const enroll = vi.fn(() => {
      throw new ServerError("invite-used");
    });
    serve({
      "GET /api/phone-relay/status": () => status({ state: "enrolling", host: null }),
      "GET /api/phone/devices": () => ({ phones: [] }),
      "POST /api/phone-relay/enroll": enroll,
    });
    const { host, root } = await renderView();
    expect(host.querySelector("[data-phone-access-state]")?.textContent).toBe("Paste the setup code you were sent to reach this PC from your phone.");
    expect(host.textContent).not.toMatch(/invite|join/i);
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Setup Code"]')!;
    expect(input.placeholder).toBe("Setup code");
    await act(async () => type(input, " wki1.invite.sig "));
    await act(async () => click(button(host, "Set Up")));
    expect(enroll).toHaveBeenCalledWith({ method: "POST", body: JSON.stringify({ invite: "wki1.invite.sig" }) });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("This setup code was already used. Ask for a new one.");
    await act(async () => root.unmount());
  });

  it.each(["phone", "friend"])("offers Devices in chat when %s cannot connect", async (kind) => {
    const starter = { kind, ready: vi.fn(), left: () => false, close: vi.fn() };
    const onNoRelay = vi.fn();
    serve({ "GET /api/phone-relay/status": () => status({ enabled: false, configured: false, available: false, state: "off" }) });
    const { root } = await renderView({ starter, onNoRelay });
    expect(onNoRelay).toHaveBeenCalledOnce();
    expect(starter.ready).not.toHaveBeenCalled();
    expect(starter.close).toHaveBeenCalledWith("This PC can't connect.");
    await act(async () => root.unmount());
  });

  it.each([["phone", "signed-in"], ["friend", "signed-in"], ["phone", "signed-out"], ["friend", "signed-out"]])("turns on for %s at once on a %s PC, and only Google asks", async (kind, state) => {
    const starter = { kind, ready: vi.fn(), left: () => false, close: vi.fn(), waiting: () => null };
    const order: string[] = [];
    let google = state;
    vi.stubGlobal("ogb", { platform: "win32", googleAccount: { signIn: async () => { order.push("google"); google = "signed-in"; return { ok: true }; }, finish: async () => {} } });
    let relay = status({ enabled: false, state: "off" });
    serve({
      "GET /api/phone-relay/status": () => relay,
      "GET /api/google-account": () => ({ state: google }),
      "GET /api/phone/devices": () => ({ phones: [] }),
      "PUT /api/phone-relay": () => { order.push("on"); return relay = status(); },
    });
    const { root } = await renderView({ starter });
    await vi.waitFor(() => expect(starter.ready).toHaveBeenCalled());
    expect(order).toEqual(state === "signed-out" ? ["google", "on"] : ["on"]);
    expect(starter.close).not.toHaveBeenCalled();
    await act(async () => root.unmount());
  });

  it("opens no login for a start card that was left before the account was read", async () => {
    const signIn = vi.fn();
    vi.stubGlobal("ogb", { platform: "win32", googleAccount: { signIn, cancel: vi.fn(), finish: vi.fn() } });
    let read: (google: object) => void = () => {};
    const account = new Promise<object>((resolve) => { read = resolve; });
    serve({
      "GET /api/phone-relay/status": () => status({ enabled: false, state: "off" }),
      "GET /api/google-account": () => account,
      "GET /api/phone/devices": () => ({ phones: [] }),
    });
    const { root } = await renderView({ starter: { ready: vi.fn(), left: () => false, close: vi.fn(), waiting: () => null } });
    await act(async () => root.unmount());
    await act(async () => read({ state: "signed-out" }));
    expect(signIn).not.toHaveBeenCalled();
  });

  it.each(["phone", "friend"])("releases %s on a failed connection and waits through the first connection", async (kind) => {
    vi.useFakeTimers();
    const starter = { kind, ready: vi.fn(), left: () => false, close: vi.fn() };
    let relay = status({ state: "reconnecting" });
    serve({ "GET /api/phone-relay/status": () => relay });
    const { root } = await renderView({ starter });
    try {
      expect(starter.close).not.toHaveBeenCalled();
      relay = status({ state: "reconnecting", lastError: "connection to relay closed", nextRetryAt: Date.now() + 9_500 });
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      expect(starter.close).toHaveBeenCalledWith("Can't connect. Trying again in 7s");
      expect(starter.ready).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("shows the relay's own error when no known problem explains it", async () => {
    serve({
      "GET /api/phone-relay/status": () => status({ state: "reconnecting", lastError: "connection to relay closed", nextRetryAt: Date.now() + 9_500 }),
      "GET /api/phone/devices": () => ({ phones: [] }),
    });
    const { host, root } = await renderView();
    expect(host.querySelector("[data-phone-access-state]")?.textContent).toMatch(/^Can't connect\. Trying again in (9|10)s$/);
    expect(host.querySelector("[data-phone-access-error]")?.textContent).toBe("connection to relay closed");
    await act(async () => root.unmount());
  });

  it("counts a retry down from when it was scheduled, however long Settings has been open", async () => {
    vi.useFakeTimers();
    let relay = status();
    serve({ "GET /api/phone-relay/status": () => relay, "GET /api/phone/devices": () => ({ phones: [] }) });
    const { host, root } = await renderView();
    const state = () => host.querySelector("[data-phone-access-state]")?.textContent;
    try {
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      relay = status({ state: "reconnecting", lastError: "connection to relay closed", nextRetryAt: Date.now() + 9_500 });
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      expect(state()).toBe("Can't connect. Trying again in 7s");
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(state()).toBe("Can't connect. Trying again in 6s");
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
    }
  });

  it("warns about a failing certificate renewal while still connected", async () => {
    serve({
      "GET /api/phone-relay/status": () => status({ lastError: "certificate request failed: CA did not answer in time" }),
      "GET /api/phone/devices": () => ({ phones: [] }),
    });
    const { host, root } = await renderView();
    expect(host.querySelector("[data-phone-access-state]")).toBeNull();
    expect(host.querySelector("[data-phone-access-error] > p")?.textContent).toBe(
      "Phone access security renewal didn't go through. Wink will try again on its own.",
    );
    expect(host.querySelector("[data-phone-access-error] details")?.textContent).toContain(
      "certificate request failed: CA did not answer in time",
    );
    await act(async () => root.unmount());
  });

  it("explains a superseded address and an unknown certificate", async () => {
    serve({
      "GET /api/phone-relay/status": () => status({ state: "rejected", problem: "superseded", lastError: "superseded: this phone address is in use on another computer" }),
      "GET /api/phone/devices": () => ({ phones: [] }),
    });
    const superseded = await renderView();
    expect(superseded.host.querySelector('[role="alert"]')?.textContent).toBe(
      "This phone address is in use on another computer. Turn phone access off and on here to take it back.",
    );
    expect(button(superseded.host, "Add a Phone")).toBeUndefined();
    await act(async () => superseded.root.unmount());

    serve({
      "GET /api/phone-relay/status": () => status({ problem: "unknown-certificate", lastError: "CT log shows a certificate for x" }),
      "GET /api/phone/devices": () => ({ phones: [] }),
    });
    const warned = await renderView();
    expect(warned.host.querySelector('[role="alert"]')?.textContent).toMatch(/^Security check: /);
    await act(async () => warned.root.unmount());
  });

  it("tells two phones with one name apart by when they were added, before either is removed", async () => {
    const first = Date.UTC(2026, 9, 1, 9, 5);
    const second = Date.UTC(2026, 9, 1, 18, 40);
    vi.useFakeTimers({ toFake: ["Date"], now: second });
    serve({
      "GET /api/phone-relay/status": () => status(),
      "GET /api/phone/devices": () => ({
        phones: [
          { id: "p1", name: "iPhone", createdAt: first, lastSeenAt: second },
          { id: "p2", name: "iPhone", createdAt: second, lastSeenAt: second },
          { id: "p3", name: "Pixel", createdAt: first, lastSeenAt: first },
        ],
      }),
    });
    const { host, root } = await renderView();
    const at = (ms: number) => new Date(ms).toLocaleString("en", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    expect(host.textContent).toContain(`Added ${at(first)} · Last used ${at(second)}`);
    expect(host.textContent).toContain(`Added ${at(second)} · Last used ${at(second)}`);
    const labels = [...host.querySelectorAll("button[aria-label^='Remove']")].map((each) => each.getAttribute("aria-label"));
    expect(new Set(labels).size).toBe(3);
    expect(labels).toContain("Remove Pixel");
    expect(rows(host)[3]?.textContent).toMatch(/^PixelLast used (today|yesterday)Remove$/);
    await act(async () => root.unmount());
  });

  it.each([
    ["en", ["today", "today", "yesterday", "3 days ago", "Sep 1"], (when: string) => `Last used ${when}`],
    ["ko", ["오늘", "오늘", "어제", "3일 전", "9월 1일"], (when: string) => `${when} 사용`],
  ])("says when each phone was last used by the day, in %s", async (locale, when, line) => {
    localStorage.setItem("omb-locale", locale);
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 9, 10, 12) });
    const seen = [new Date(2026, 9, 10, 0, 5), new Date(2026, 9, 9, 23, 55), new Date(2026, 9, 7, 8), new Date(2026, 8, 1), new Date(2026, 9, 10, 23)];
    serve({ "GET /api/phone-relay/status": () => status(), "GET /api/phone/devices": () => ({ phones: seen.map((at, id) => ({ id: String(id), name: `Phone ${id}`, createdAt: 0, lastSeenAt: at.getTime() })) }) });
    const { host, root } = await renderView();
    try {
      await act(async () => host.querySelector<HTMLButtonElement>('[aria-controls="older-sign-ins"]')!.click());
      expect(rows(host).slice(1).map((row) => row.querySelector(".usage-email")?.textContent)).toEqual(when.map(line));
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
    }
  });

  it("lists phones and removes one", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 9, 7) });
    const remove = vi.fn(() => ({ ok: true }));
    serve({
      "GET /api/phone-relay/status": () => status(),
      "GET /api/phone/devices": () => ({
        phones: [
          { id: "p1", name: "Pixel", createdAt: Date.UTC(2026, 9, 1), lastSeenAt: Date.UTC(2026, 9, 6) },
          { id: "p2", name: "iPhone", createdAt: Date.UTC(2026, 9, 2), lastSeenAt: Date.UTC(2026, 9, 7) },
        ],
      }),
      "DELETE /api/phone/devices/p1": remove,
    });
    const { host, root } = await renderView();
    expect(host.textContent).toContain("Pixel");
    await act(async () => click(button(host, "Remove Pixel")));
    expect(remove).toHaveBeenCalledWith({ method: "DELETE" });
    expect(host.textContent).not.toContain("Pixel");
    expect(host.textContent).toContain("iPhone");
    expect(JSON.parse(localStorage.getItem("omb-phone-relay")!).phones.map((phone: { name: string }) => phone.name)).toEqual(["iPhone"]);
    await act(async () => root.unmount());
  });

  describe("a list that answers late", () => {
    const kept = () => JSON.parse(localStorage.getItem("omb-phone-relay")!).phones.map((phone: { name: string }) => phone.name);
    // the page also lists this PC
    const listed = (host: Element) => names(host).filter((name) => /Pixel|iPhone|Galaxy|iPad/.test(name!)).sort();

    // reads answer with the phones of the moment they were asked; a held one arrives when it is let go
    async function openList(phones: ReturnType<typeof phone>[]) {
      vi.useFakeTimers();
      let hold = false;
      let letGo = () => {};
      const read = () => {
        const body = { phones };
        return hold ? new Promise((resolve) => { letGo = () => resolve(body); }) : body;
      };
      serve({
        "GET /api/phone-relay/status": () => status(),
        "GET /api/google-account": () => ({ state: "signed-out" }),
        "GET /api/phone/devices": read,
        "DELETE /api/phone/devices/p1": () => { phones = phones.filter(({ id }) => id !== "p1"); return { ok: true }; },
      });
      const view = await renderView();
      return {
        ...view,
        pass: (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); }),
        held: async (ask: () => unknown) => { hold = true; await ask(); hold = false; },
        answer: () => act(async () => letGo()),
        signIn: (next: ReturnType<typeof phone>) => { phones = [...phones, next]; },
        read,
      };
    }

    it.each(["the page", "the idle read"])("keeps a removed phone off, asked by %s before the removal", async (reader) => {
      const ui = await openList([phone("p1", "Pixel"), phone("p2", "iPhone")]);
      expect(listed(ui.host)).toEqual(["Pixel", "iPhone"]);
      vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(String(url).endsWith("/api/phone/devices") ? await ui.read() : {})));
      await ui.held(() => reader === "the page" ? ui.pass(3_000) : act(async () => { void warmRelay(); }));
      await act(async () => click(button(ui.host, "Remove Pixel")));
      expect(listed(ui.host)).toEqual(["iPhone"]);
      await ui.answer();
      expect(listed(ui.host)).toEqual(["iPhone"]);
      expect(kept()).toEqual(["iPhone"]);
      await act(async () => ui.root.unmount());
    });

    it("keeps a phone that signed in after an older read went out, and still follows the next one", async () => {
      const ui = await openList([phone("p2", "iPhone")]);
      await ui.held(() => ui.pass(3_000));
      ui.signIn(phone("p3", "Galaxy"));
      await ui.pass(3_000);
      expect(listed(ui.host)).toEqual(["Galaxy", "iPhone"]);
      await ui.answer();
      expect(listed(ui.host)).toEqual(["Galaxy", "iPhone"]);
      ui.signIn(phone("p4", "iPad"));
      await ui.pass(3_000);
      expect(listed(ui.host)).toEqual(["Galaxy", "iPad", "iPhone"]);
      await act(async () => ui.root.unmount());
    });
  });
});

describe("Device picture", () => {
  const desk = { deviceId: "a", name: "Desk", current: true, offline: false };
  const home = { deviceId: "b", name: "Home", current: false, offline: false };
  const travel = { deviceId: "c", name: "Travel", current: false, offline: true, laptop: true };
  const picture = (host: Element) => host.querySelector("[data-device-picture]")!;
  const drawn = (host: Element) => [...picture(host).querySelectorAll("[data-kind]")].map((el) =>
    [el.getAttribute("data-kind"), el.getAttribute("data-status"), el.textContent]);

  it("uses the same computers and recent sign-ins as the list, with one request for each", async () => {
    vi.useFakeTimers();
    pcs(travel, desk, home);
    const edge = Date.now() - 7 * 86_400_000;
    const phones = [phone("old", "Safari", edge - 1), phone("p1", "iPhone", edge), phone("p2", "Chrome")];
    serve({ "GET /api/phone-relay/status": () => status(), "GET /api/phone/devices": () => ({ phones }) });
    const { host, root } = await renderView();
    expect(picture(host)?.getAttribute("aria-hidden")).toBe("true");
    expect(drawn(host)).toHaveLength(5);
    expect(drawn(host)).toEqual(expect.arrayContaining([
      ["desktop", "current", "Desk"], ["desktop", "online", "Home"], ["laptop", "offline", "Travel"],
      ["phone", "signed-in", "iPhone"], ["browser", "signed-in", "Chrome"],
    ]));
    expect(picture(host).querySelectorAll("[data-online-link]")).toHaveLength(1);
    await act(async () => button(host, "Show 1 older").click());
    expect(names(host)).toContain("Safari");
    expect(picture(host).textContent).not.toContain("Safari");
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual(["/api/devices"]);
    expect(request.mock.calls.filter(([url]) => url === "/api/phone/devices")).toHaveLength(1);
    await act(async () => root.unmount());
  });

  it.each([false, true])("shows only this computer and a phone outline without a peer, enabled %s", async (enabled) => {
    const laptop = { ...desk, laptop: true };
    pcs(...(enabled ? [laptop] : [laptop, home]));
    const relay = enabled ? status() : status({ enabled, state: "off", host: null });
    const phones = [phone("p1", "iPhone", enabled ? 0 : Date.now())];
    localStorage.setItem("omb-phone-relay", JSON.stringify({ status: relay, phones }));
    serve({ "GET /api/phone-relay/status": () => relay, "GET /api/phone/devices": () => ({ phones }) });
    const { host, root } = await renderView();
    expect(drawn(host)).toEqual([["laptop", "current", "Desk"], ["phone", "placeholder", "Phone"]]);
    expect(picture(host).querySelector("[data-online-link]")).toBeNull();
    await act(async () => root.unmount());
  });

  it("counts only the devices beyond five and follows the existing refresh", async () => {
    vi.useFakeTimers();
    pcs(desk, { ...home, checking: true }, travel);
    const phones = [phone("p1", "iPad"), phone("p2", "Android"), phone("p3", "Safari"), phone("p4", "Edge"), phone("p5", "Firefox", 0)];
    serve({ "GET /api/phone-relay/status": () => status(), "GET /api/phone/devices": () => ({ phones }) });
    const { host, root } = await renderView();
    expect(drawn(host)).toHaveLength(5);
    expect(drawn(host)).toContainEqual(["tablet", "signed-in", "iPad"]);
    expect(picture(host).textContent).toContain("+2");
    expect(picture(host).querySelector("[data-online-link]")).toBeNull();
    phones.splice(0, 4);
    pcs(desk, home);
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(drawn(host)).toHaveLength(2);
    expect(picture(host).textContent).not.toContain("+2");
    expect(picture(host).querySelector("[data-online-link]")).not.toBeNull();
    await act(async () => root.unmount());
  });
});

describe("This PC", () => {
  const EMAIL = "person@example.test";
  const signedIn = () => ({ state: "signed-in", email: EMAIL });
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');

  it.each([
    ["en", "Turn On", "Your drive is full. Free up some space, then try again."],
    ["ko", "켜기", "저장 공간이 가득 찼어요. 공간을 비운 뒤 다시 시도해 주세요."],
  ])("explains a full drive when the switch returns a relay error in %s", async (locale, turnOn, line) => {
    localStorage.setItem("omb-locale", locale);
    serve({
      "GET /api/phone-relay/status": () => status({ enabled: false, state: "off", host: null }),
      "GET /api/google-account": signedIn,
      "GET /api/phone/devices": () => ({ phones: [] }),
      "PUT /api/phone-relay": () => status({ state: "off", host: null, lastError: "ENOSPC: no space left on device, write" }),
    });
    const { host, root } = await renderView();
    await act(async () => click(host.querySelector('[role="switch"]')!));
    await act(async () => click(button(dialog()!, turnOn)));
    expect(host.textContent).toContain(line);
    expect(host.textContent).not.toMatch(/ENOSPC|no space left/);
    expect(host.querySelector('[role="alert"], .text-danger')).toBeNull();
    await act(async () => root.unmount());
  });

  it("keeps the switch on Devices when joining needs more drive space", async () => {
    const onNoRelay = vi.fn();
    serve({
      "GET /api/phone-relay/status": joinable,
      "GET /api/google-account": signedIn,
      "POST /api/phone-relay/google-enroll": () => { throw new ServerError("disk_full"); },
    });
    const { host, root } = await renderView({ onNoRelay });
    await act(async () => click(host.querySelector('[role="switch"]')!));
    await act(async () => click(button(dialog()!, "Turn On")));
    expect(host.textContent).toContain("Your drive is full. Free up some space, then try again.");
    expect(onNoRelay).not.toHaveBeenCalled();
    await act(async () => root.unmount());
  });

  it("explains a full drive when saving the switch fails", async () => {
    serve({
      "GET /api/phone-relay/status": () => status(),
      "GET /api/google-account": signedIn,
      "GET /api/phone/devices": () => ({ phones: [] }),
      "PUT /api/phone-relay": () => { throw new ServerError("ENOSPC: write"); },
    });
    const { host, root } = await renderView();
    await act(async () => click(host.querySelector('[role="switch"]')!));
    expect(host.textContent).toContain("Your drive is full. Free up some space, then try again.");
    expect(host.querySelector('[role="alert"], .text-danger')).toBeNull();
    await act(async () => root.unmount());
  });

  it("switch on asks once, off never asks", async () => {
    let relay = status({ enabled: false, state: "off", host: null });
    const put = vi.fn((init?: RequestInit) => {
      relay = JSON.parse(String(init?.body)).enabled ? status() : status({ enabled: false, state: "off", host: null });
      return relay;
    });
    serve({ "GET /api/phone-relay/status": () => relay, "GET /api/google-account": signedIn, "GET /api/phone/devices": () => ({ phones: [] }), "PUT /api/phone-relay": put });
    const { host, root } = await renderView();
    expect(host.textContent).toContain("Let my devices use this PC");
    expect(host.textContent).toContain(EMAIL);
    const toggle = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
    await act(async () => click(toggle));
    expect(dialog()?.textContent).toContain("Connect to this PC from your devices?");
    expect(dialog()?.textContent).toContain("Full access to this PC, like SSH.");
    await act(async () => click(button(dialog()!, "Cancel")));
    expect(dialog()).toBeNull();
    expect(put).not.toHaveBeenCalled();
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await act(async () => click(toggle));
    await act(async () => click(button(dialog()!, "Turn On")));
    expect(put).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledWith({ method: "PUT", body: JSON.stringify({ enabled: true }) });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await act(async () => click(toggle));
    expect(dialog()).toBeNull();
    expect(put).toHaveBeenLastCalledWith({ method: "PUT", body: JSON.stringify({ enabled: false }) });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await act(async () => root.unmount());
  });

  it("paints the card and the switch's row before the status answers, with no switch yet", async () => {
    serve({ "GET /api/phone-relay/status": () => new Promise(() => {}), "GET /api/google-account": signedIn });
    const { host, root } = await renderView();
    expect(host.querySelector("[data-reach]")?.textContent).toContain("Use Wink on your phone and other computers");
    expect(reachRow(host).textContent).toContain("Let my devices use this PC");
    expect(host.querySelector('[role="switch"], [data-add-device]')).toBeNull();
    expect(host.textContent).not.toContain("Not available on this PC yet.");
    await act(async () => root.unmount());
  });

  it("paints the last status at once after a restart", async () => {
    localStorage.setItem("omb-phone-relay", JSON.stringify({ status: status() }));
    serve({ "GET /api/phone-relay/status": () => new Promise(() => {}), "GET /api/google-account": signedIn, "GET /api/phone/devices": () => ({ phones: [] }) });
    const { host, root } = await renderView();
    expect(host.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
    expect(host.querySelector("[data-relay-qr]")?.getAttribute("data-url")).toBe(`https://${HOST}/`);
    await act(async () => root.unmount());
  });

  it("paints the last signed-in phones before the PC answers", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 9, 10) });
    const pixel = { id: "p1", name: "Pixel", createdAt: Date.UTC(2026, 9, 1), lastSeenAt: Date.UTC(2026, 9, 6) };
    localStorage.setItem("omb-phone-relay", JSON.stringify({ status: status(), phones: [pixel] }));
    let answer = (_: unknown) => {};
    serve({
      "GET /api/phone-relay/status": () => new Promise(() => {}),
      "GET /api/google-account": signedIn,
      "GET /api/phone/devices": () => new Promise((resolve) => { answer = resolve; }),
    });
    const { host, root } = await renderView();
    expect(names(host)).toEqual(["This PC", "Pixel", "Add a Device"]);
    const first = rows(host)[1];
    await act(async () => answer({ phones: [{ ...pixel, lastSeenAt: Date.UTC(2026, 9, 9) }] }));
    expect(rows(host)[1]).toBe(first);
    expect(rows(host)[1]?.textContent).toContain("Last used yesterday");
    expect(JSON.parse(localStorage.getItem("omb-phone-relay")!).phones[0].lastSeenAt).toBe(Date.UTC(2026, 9, 9));
    await act(async () => root.unmount());
  });

  it("holds a quiet row, not None, until the phones first answer", async () => {
    localStorage.setItem("omb-phone-relay", JSON.stringify({ status: status() }));
    serve({ "GET /api/phone-relay/status": () => new Promise(() => {}), "GET /api/google-account": signedIn, "GET /api/phone/devices": () => new Promise(() => {}) });
    const { host, root } = await renderView();
    expect(rows(host)).toHaveLength(2);
    expect(rows(host)[1]!.textContent!.trim()).toBe("");
    expect(host.querySelector("[data-your-pcs] .animate-pulse")).toBeNull();
    expect(host.querySelector("[data-relay-qr]")).toBeNull();
    expect(button(host, "Add a Device").disabled).toBe(true);
    await act(async () => root.unmount());
  });

  it("shows the code when the phone list cannot load", async () => {
    serve({ "GET /api/phone-relay/status": () => status(), "GET /api/google-account": signedIn, "GET /api/phone/devices": () => Promise.reject(new Error("timeout")) });
    const { host, root } = await renderView();
    expect(host.querySelector("[data-relay-qr]")).not.toBeNull();
    await act(async () => root.unmount());
  });

  it("warms the signed-in phones with the relay state", async () => {
    const pixel = phone("p1", "Pixel");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(url.includes("google") ? signedIn() : url.includes("phone/devices") ? { phones: [pixel] } : status())));
    await warmRelay();
    serve({ "GET /api/phone-relay/status": () => new Promise(() => {}), "GET /api/google-account": () => new Promise(() => {}), "GET /api/phone/devices": () => new Promise(() => {}) });
    const { host, root } = await renderView();
    expect(names(host)).toContain("Pixel");
    await act(async () => root.unmount());
  });

  it("paints the warmed state on the first open with nothing saved", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(url.includes("google") ? signedIn() : status()))));
    await warmRelay();
    serve({ "GET /api/phone-relay/status": () => new Promise(() => {}), "GET /api/google-account": () => new Promise(() => {}), "GET /api/phone/devices": () => ({ phones: [] }) });
    const { host, root } = await renderView();
    expect(host.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
    expect(host.textContent).toContain(EMAIL);
    await act(async () => root.unmount());
  });

  it("warms off this PC too, where its own Google sign-in can manage it", async () => {
    const fetch = vi.fn(async () => Response.json({}));
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("location", { hostname: "pc.fixture.invalid" });
    await warmRelay();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("shows the QR and link off this PC too, and says On and where to change it, with no switch", async () => {
    serve({ "GET /api/phone-relay/status": () => status(), "GET /api/google-account": signedIn, "GET /api/phone/devices": () => ({ phones: [] }), "GET /api/phone-relay/code": () => ({ code: "ABC123" }) });
    const { host, root } = await renderView({ onPc: "Do this on Desk PC." });
    expect(host.querySelectorAll("[data-add-device] :is([data-relay-qr], [data-relay-link])")).toHaveLength(2);
    expect(host.querySelector('[role="switch"]')).toBeNull();
    expect(reachRow(host).textContent).toBe("Let my devices use this PCDo this on Desk PC.On");
    await act(async () => root.unmount());
  });

  it("off this PC and off, says once where to turn it on, with no button that could do nothing", async () => {
    serve({ "GET /api/phone-relay/status": () => status({ enabled: false, state: "off", host: null }), "GET /api/google-account": signedIn });
    const { host, root } = await renderView({ onPc: "Do this on Desk PC." });
    expect(reachRow(host).textContent).toBe("Let my devices use this PCDo this on Desk PC.Off");
    expect(host.textContent!.match(/Do this on/g)).toHaveLength(1);
    expect(host.querySelector("button")).toBeNull();
    await act(async () => root.unmount());
  });

  it("names the PC instead of a dead switch when it refuses another device", async () => {
    serve({ "GET /api/phone-relay/status": () => Promise.reject(new Error("not found")), "GET /api/google-account": signedIn });
    const { host, root } = await renderView({ onPc: "Do this on Desk PC." });
    expect(host.querySelector('[role="switch"]')).toBeNull();
    expect(host.textContent).toContain("Do this on Desk PC.");
    expect(host.textContent).not.toContain("Not available on this PC yet");
    await act(async () => root.unmount());
  });

  it("not available offers the Tailscale steps with one button, not a dead switch", async () => {
    const onNoRelay = vi.fn();
    serve({ "GET /api/phone-relay/status": () => status({ available: false, configured: false, enabled: false, state: "off", host: null }), "GET /api/google-account": signedIn });
    const { host, root } = await renderView({ onNoRelay });
    expect(reachRow(host).textContent).toBe("Let my devices use this PCNot available on this PC yet. Use Tailscale below.Set Up Tailscale");
    expect(host.querySelector('[role="switch"]')).toBeNull();
    await act(async () => click(button(host, "Set Up Tailscale")));
    expect(onNoRelay).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
  });

  it.each([
    ["abcdefghijklmnop.app.getwink.dev", "app.getwink.dev", "https://app.getwink.dev/"],
    // A PC set up before the move keeps its own link: the old front door is gone.
    ["abcdefghijklmnop.wink.edwardyi.dev", "abcd….wink.edwardyi.dev", "https://abcdefghijklmnop.wink.edwardyi.dev/"],
    [HOST, "abcd….wink.test", `https://${HOST}/`],
  ])("shows and copies the front door when it can open %s", async (host, shown, copied) => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    serve({ "GET /api/phone-relay/status": () => status({ host }), "GET /api/google-account": signedIn, "GET /api/phone/devices": () => ({ phones: [] }) });
    const view = await renderView();
    expect(view.host.querySelector("[data-relay-link]")?.textContent).toBe(`On a computer, open ${shown}`);
    await act(async () => click(button(view.host, "Copy Link")));
    expect(writeText).toHaveBeenCalledWith(copied);
    await act(async () => view.root.unmount());
  });

  it("signed out keeps the switch, which starts the sign-in by itself", async () => {
    const signIn = vi.fn(async () => ({ ok: true as const, email: EMAIL }));
    vi.stubGlobal("ogb", { googleAccount: { signIn, finish: vi.fn(async () => {}), cancel: vi.fn(), signOut: vi.fn() } });
    serve({ "GET /api/phone-relay/status": () => status({ enabled: false, state: "off", host: null }), "GET /api/google-account": () => ({ state: "signed-out" }) });
    const { host, root } = await renderView();
    expect(button(host, "Let my devices use this PC").getAttribute("aria-checked")).toBe("false");
    expect(reachRow(host).textContent).toContain("Sign in with Google to turn this on.");
    expect(button(host, "Sign In")).toBeUndefined();
    await act(async () => click(button(host, "Let my devices use this PC")));
    await act(async () => click(button(document.body, "Turn On")));
    expect(signIn).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  it("hands its sign-in out only while it shows one", async () => {
    const signIn = vi.fn(async () => ({ ok: true as const, email: EMAIL }));
    vi.stubGlobal("ogb", { googleAccount: { signIn, finish: vi.fn(async () => {}), cancel: vi.fn(), signOut: vi.fn() } });
    const onSignIn = vi.fn<(open: (() => void) | null) => void>();
    let google = "signed-out";
    let relay = status({ enabled: false, state: "off", host: null });
    serve({ "GET /api/phone-relay/status": () => relay, "GET /api/google-account": () => ({ state: google, email: EMAIL }) });
    const { root } = await renderView({ onSignIn });
    const open = onSignIn.mock.lastCall?.[0];
    expect(open).toBeTypeOf("function");
    await act(async () => open!());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Connect to this PC from your devices?");
    await act(async () => click(button(document.body, "Turn On")));
    expect(signIn).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    for (const [state, answer] of [["signed-in", relay], ["signed-out", status({ available: true, configured: false, enabled: false, state: "off", host: null })]] as const) {
      onSignIn.mockClear();
      resetRelay();
      google = state;
      relay = answer;
      const view = await renderView({ onSignIn });
      expect(onSignIn.mock.lastCall?.[0], state).toBeNull();
      await act(async () => view.root.unmount());
    }
  });

  it.each([
    ["en", "Sign in with Google to turn this on.", "Sign in with Google on this computer, then select Get Code again. The other device can connect with the code.", "sign in with this Google account"],
    ["ko", "Google로 로그인하면 켤 수 있어요.", "이 컴퓨터에서 Google로 로그인한 뒤 코드 받기를 다시 선택하세요. 다른 기기는 받은 코드로 연결할 수 있어요.", "같은 Google 계정으로 로그인하세요"],
  ])("Get Code asks to turn on in code words, not Google ones, in %s", async (locale, row, body, google) => {
    localStorage.setItem("omb-locale", locale);
    vi.stubGlobal("ogb", { googleAccount: { signIn: vi.fn(), finish: vi.fn(async () => {}), cancel: vi.fn(), signOut: vi.fn() } });
    const onSignIn = vi.fn<(open: (() => void) | null) => void>();
    serve({ "GET /api/phone-relay/status": () => status({ enabled: false, state: "off", host: null }), "GET /api/google-account": () => ({ state: "signed-out" }) });
    const { host, root } = await renderView({ onSignIn });
    expect(host.textContent).toContain(row);
    await act(async () => onSignIn.mock.lastCall![0]!());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain(body);
    expect(dialog.textContent).not.toContain(google);
    await act(async () => root.unmount());
  });

  it("signing in waits for Google, then says why it failed in plain words", async () => {
    let finish: (value: { ok: false; error: string }) => void = () => {};
    const signIn = vi.fn(() => new Promise<{ ok: false; error: string }>((resolve) => (finish = resolve)));
    vi.stubGlobal("ogb", { googleAccount: { signIn, finish: vi.fn(async () => {}), cancel: vi.fn(), signOut: vi.fn() } });
    serve({ "GET /api/phone-relay/status": () => status({ enabled: false, state: "off", host: null }), "GET /api/google-account": () => ({ state: "signed-out" }) });
    const { host, root } = await renderView();
    const toggle = button(host, "Let my devices use this PC");
    await act(async () => click(toggle));
    await act(async () => click(button(document.body, "Turn On")));
    expect(reachRow(host).textContent).toContain("Waiting for Google…");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(toggle.disabled).toBe(false);
    await act(async () => finish({ ok: false, error: "drive-permission-missing" }));
    expect(host.textContent).not.toContain("Waiting for Google…");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Tick the Google Drive box on Google's page, then sign in again.");
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  describe("signing in from the switch", () => {
    let google = "signed-out";
    const setUp = (result: { ok: true; email: string } | { ok: false; error: string }) => {
      google = "signed-out";
      const signIn = vi.fn(async () => {
        if (result.ok) google = "signed-in";
        return result;
      });
      const finish = vi.fn(async () => {});
      vi.stubGlobal("ogb", { googleAccount: { signIn, finish, cancel: vi.fn(), signOut: vi.fn() } });
      const put = vi.fn((_init?: RequestInit) => status({ host: DOOR_HOST, base: DOOR }));
      serve({
        "GET /api/phone-relay/status": () => status({ enabled: false, state: "off", host: null }),
        "GET /api/google-account": () => (google === "signed-in" ? { state: "signed-in", email: EMAIL } : { state: "signed-out" }),
        "GET /api/phone/devices": () => ({ phones: [] }),
        "PUT /api/phone-relay": put,
      });
      return { signIn, finish, put };
    };
    const dialog = () => document.querySelector('[role="dialog"]');

    it("asks first, then signs in, then turns on without a second dialog", async () => {
      const { signIn, finish, put } = setUp({ ok: true, email: EMAIL });
      const { host, root } = await renderView();
      await act(async () => click(button(host, "Let my devices use this PC")));
      expect(dialog()?.textContent).toContain("Connect to this PC from your devices?");
      expect(dialog()?.textContent).toContain("Then open app.getwink.dev on your phone or another PC and sign in with this Google account.");
      expect(signIn).not.toHaveBeenCalled();
      await act(async () => click(button(document.body, "Turn On")));
      expect(signIn).toHaveBeenCalledExactlyOnceWith({ hold: true });
      expect(dialog()).toBeNull();
      expect(put).toHaveBeenCalledTimes(1);
      expect(put).toHaveBeenCalledWith(expect.objectContaining({ body: JSON.stringify({ enabled: true }) }));
      expect(finish).toHaveBeenCalledExactlyOnceWith(DOOR);
      expect(finish.mock.invocationCallOrder[0]).toBeGreaterThan(put.mock.invocationCallOrder[0]!);
      await act(async () => root.unmount());
    });

    it.each([
      ["an expired ticket", { state: "rejected" as const, problem: "ticket-expired" as const, lastError: "ticket expired, enter an invite", host: DOOR_HOST }],
      ["no ticket yet", { state: "enrolling" as const, host: null }],
    ])("with %s, Turn On answers enabled but the tab stays off the dashboard", async (_name, answer) => {
      const { finish, put } = setUp({ ok: true, email: EMAIL });
      put.mockImplementation(() => status({ base: DOOR, ...answer }));
      const { host, root } = await renderView();
      await act(async () => click(button(host, "Let my devices use this PC")));
      await act(async () => click(button(document.body, "Turn On")));
      expect(put).toHaveBeenCalledTimes(1);
      expect(host.querySelector("[data-phone-access-setup]")).not.toBeNull();
      expect(finish).toHaveBeenCalledExactlyOnceWith(null);
      await act(async () => root.unmount());
    });

    it("a failed first enrollment releases the tab without the dashboard", async () => {
      let signed = false;
      const signIn = vi.fn(async () => {
        signed = true;
        return { ok: true as const, email: EMAIL };
      });
      const finish = vi.fn(async () => {});
      vi.stubGlobal("ogb", { googleAccount: { signIn, finish, cancel: vi.fn(), signOut: vi.fn() } });
      const onNoRelay = vi.fn();
      serve({
        "GET /api/phone-relay/status": joinable,
        "GET /api/google-account": () => (signed ? { state: "signed-in", email: EMAIL } : { state: "signed-out" }),
        "POST /api/phone-relay/google-enroll": () => {
          throw new ServerError("relay-full");
        },
      });
      const { host, root } = await renderView({ onNoRelay });
      await act(async () => click(button(host, "Let my devices use this PC")));
      await act(async () => click(button(document.body, "Turn On")));
      expect(signIn).toHaveBeenCalledExactlyOnceWith({ hold: true });
      expect(finish).toHaveBeenCalledExactlyOnceWith(null);
      expect(onNoRelay).toHaveBeenCalledTimes(1);
      expect(host.querySelector('[role="alert"]')?.textContent).toBe("The fast phone link is full this week. Use Tailscale for now.");
      await act(async () => root.unmount());
    });

    it.each(["signing in", "joining"])("closing Devices while %s still lets the tab go", async (step) => {
      let signed: (result: { ok: true; email: string }) => void = () => {};
      const signIn = vi.fn(() => new Promise<{ ok: true; email: string }>((resolve) => (signed = resolve)));
      const finish = vi.fn(async () => {});
      vi.stubGlobal("ogb", { googleAccount: { signIn, finish, cancel: vi.fn(), signOut: vi.fn() } });
      let joined: (body: RelayStatus) => void = () => {};
      const enroll = vi.fn(() => new Promise<RelayStatus>((resolve) => (joined = resolve)));
      serve({
        "GET /api/phone-relay/status": joinable,
        "GET /api/google-account": () => (signIn.mock.calls.length ? { state: "signed-in", email: EMAIL } : { state: "signed-out" }),
        "GET /api/phone/devices": () => ({ phones: [] }),
        "POST /api/phone-relay/google-enroll": enroll,
      });
      const { host, root } = await renderView();
      await act(async () => click(button(host, "Let my devices use this PC")));
      await act(async () => click(button(document.body, "Turn On")));
      if (step === "joining") await act(async () => signed({ ok: true, email: EMAIL }));
      await act(async () => root.unmount());
      if (step === "signing in") await act(async () => signed({ ok: true, email: EMAIL }));
      expect(finish).not.toHaveBeenCalled();
      await act(async () => joined(status({ host: DOOR_HOST, base: DOOR, state: "reconnecting" })));
      expect(enroll).toHaveBeenCalledTimes(1);
      expect(finish).toHaveBeenCalledExactlyOnceWith(null);
    });

    it("on a private relay, sends the tab to that relay's own dashboard", async () => {
      const { signIn, finish, put } = setUp({ ok: true, email: EMAIL });
      put.mockImplementation(() => status({ base: "wink.test" }));
      serve({
        "GET /api/phone-relay/status": () => status({ enabled: false, state: "off", host: null, base: "wink.test" }),
        "GET /api/google-account": () => (google === "signed-in" ? { state: "signed-in", email: EMAIL } : { state: "signed-out" }),
        "GET /api/phone/devices": () => ({ phones: [] }),
        "PUT /api/phone-relay": put,
      });
      const { host, root } = await renderView();
      await act(async () => click(button(host, "Let my devices use this PC")));
      await act(async () => click(button(document.body, "Turn On")));
      expect(signIn).toHaveBeenCalledTimes(1);
      expect(put).toHaveBeenCalledTimes(1);
      expect(finish).toHaveBeenCalledExactlyOnceWith("wink.test");
      expect(host.querySelector("[data-relay-qr]")?.getAttribute("data-url")).toBe(`https://${HOST}/`);
      await act(async () => root.unmount());
    });

    it("on first open, Turn On waits for the account read and signs in first, and the tab waits for this PC to connect", async () => {
      vi.useFakeTimers();
      let signed = false;
      const signIn = vi.fn(async () => {
        signed = true;
        return { ok: true as const, email: EMAIL };
      });
      const finish = vi.fn(async () => {});
      vi.stubGlobal("ogb", { googleAccount: { signIn, finish, cancel: vi.fn(), signOut: vi.fn() } });
      let answer: (body: { state: string }) => void = () => {};
      const first = new Promise<{ state: string }>((resolve) => (answer = resolve));
      let answered = false;
      const enroll = vi.fn(() => status({ host: DOOR_HOST, base: DOOR, state: "reconnecting" }));
      let relay = joinable();
      serve({
        "GET /api/phone-relay/status": () => relay,
        "GET /api/google-account": () => (!answered ? first : signed ? { state: "signed-in", email: EMAIL } : { state: "signed-out" }),
        "GET /api/phone/devices": () => ({ phones: [] }),
        "POST /api/phone-relay/google-enroll": enroll,
      });
      const { host, root } = await renderView();
      await act(async () => click(host.querySelector('[role="switch"]')!));
      await act(async () => click(button(document.body, "Turn On")));
      expect(enroll).not.toHaveBeenCalled();
      await act(async () => {
        answered = true;
        answer({ state: "signed-out" });
      });
      expect(signIn).toHaveBeenCalledExactlyOnceWith({ hold: true });
      expect(enroll).toHaveBeenCalledTimes(1);
      expect(enroll.mock.invocationCallOrder[0]).toBeGreaterThan(signIn.mock.invocationCallOrder[0]!);
      expect(host.textContent).not.toContain("Sign in with Google to turn this on.");
      expect(host.textContent).not.toContain("Not available on this PC yet.");
      try {
        expect(finish).not.toHaveBeenCalled();
        relay = status({ host: DOOR_HOST, base: DOOR, state: "certifying" });
        await act(() => vi.advanceTimersByTimeAsync(3_000));
        expect(finish).not.toHaveBeenCalled();
        relay = status({ host: DOOR_HOST, base: DOOR });
        await act(() => vi.advanceTimersByTimeAsync(3_000));
        expect(finish).toHaveBeenCalledExactlyOnceWith(DOOR);
      } finally {
        await act(async () => root.unmount());
        vi.useRealTimers();
      }
      expect(finish).toHaveBeenCalledTimes(1);
    });

    it("on another relay base, points to this PC's own link instead of app.getwink.dev", async () => {
      vi.stubGlobal("ogb", { googleAccount: { signIn: vi.fn(), cancel: vi.fn(), signOut: vi.fn() } });
      serve({
        "GET /api/phone-relay/status": () => status({ enabled: false, state: "off", host: null, base: "wink.test" }),
        "GET /api/google-account": () => ({ state: "signed-out" }),
        "GET /api/phone/devices": () => ({ phones: [] }),
      });
      const { host, root } = await renderView();
      await act(async () => click(button(host, "Let my devices use this PC")));
      expect(dialog()?.textContent).toContain("open this PC's link from here");
      expect(dialog()?.textContent).not.toContain("app.getwink.dev");
      await act(async () => root.unmount());
    });

    it("cancel signs nobody in and leaves it off", async () => {
      const { signIn, put } = setUp({ ok: true, email: EMAIL });
      const { host, root } = await renderView();
      await act(async () => click(button(host, "Let my devices use this PC")));
      await act(async () => click(button(document.body, "Cancel")));
      expect(dialog()).toBeNull();
      expect(signIn).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
      await act(async () => root.unmount());
    });

    it("a sign-in made elsewhere does not open the dialog or turn it on", async () => {
      const { put } = setUp({ ok: true, email: EMAIL });
      const { host, root } = await renderView();
      google = "signed-in";
      await act(async () => root.render(createElement(I18nProvider, null, createElement(PhoneAccessSettings, { request, onNoRelay: () => {}, refresh: 1 }))));
      expect(dialog()).toBeNull();
      expect(put).not.toHaveBeenCalled();
      expect(host.querySelector('[role="switch"][aria-checked="true"]')).toBeNull();
      await act(async () => root.unmount());
    });

    it("a failed sign-in stays off with the error", async () => {
      const { put } = setUp({ ok: false, error: "drive-permission-missing" });
      const { host, root } = await renderView();
      await act(async () => click(button(host, "Let my devices use this PC")));
      await act(async () => click(button(document.body, "Turn On")));
      expect(put).not.toHaveBeenCalled();
      expect(dialog()).toBeNull();
      expect(host.querySelector('[role="alert"]')?.textContent).toBe("Tick the Google Drive box on Google's page, then sign in again.");
      await act(async () => root.unmount());
    });
  });

  it("keeps the switch when signed out without the desktop sign-in", async () => {
    serve({ "GET /api/phone-relay/status": () => status({ enabled: false, state: "off", host: null }), "GET /api/google-account": () => ({ state: "signed-out" }) });
    const { host, root } = await renderView();
    expect(host.querySelector<HTMLButtonElement>('[role="switch"]')?.disabled).toBe(false);
    await act(async () => root.unmount());
  });

  it("a failed poll keeps the last status, and the list follows new sign-ins", async () => {
    vi.useFakeTimers();
    let up = true;
    let phones: { id: string; name: string; createdAt: number; lastSeenAt: number }[] = [];
    serve({
      "GET /api/phone-relay/status": () => {
        if (!up) throw new Error("timeout");
        return status();
      },
      "GET /api/google-account": signedIn,
      "GET /api/phone/devices": () => ({ phones }),
    });
    const { host, root } = await renderView();
    up = false;
    phones = [phone("p1", "iPhone")];
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(host.textContent).not.toContain("Not available on this PC yet.");
    expect(host.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
    expect(names(host)).toContain("iPhone");
    await act(async () => root.unmount());
    vi.useRealTimers();
  });

  it("no check on the switch row", async () => {
    serve({ "GET /api/phone-relay/status": () => status(), "GET /api/google-account": signedIn, "GET /api/phone/devices": () => ({ phones: [{ id: "p1", name: "iPhone", createdAt: Date.UTC(2026, 10, 8), lastSeenAt: Date.UTC(2026, 10, 10) }] }) });
    const { host, root } = await renderView();
    expect(host.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
    expect(host.querySelector(".animate-pop-in")).toBeNull();
    await act(async () => root.unmount());
  });

  it.each([
    ["off", status({ enabled: false, state: "off", host: null }), [], "Turn this on, then scan one code with your phone."],
    ["on with nobody", status(), [], "Scan one code. Your bots and chats are right there."],
    ["on with a phone", status(), [{ id: "p1", name: "iPhone", createdAt: Date.UTC(2026, 10, 8), lastSeenAt: Date.UTC(2026, 10, 10) }], undefined],
  ])("keeps the switch in the top card, with one line on what to do next: %s", async (_name, relay, phones, line) => {
    localStorage.setItem("omb-phone-relay", JSON.stringify({ status: relay, phones }));
    serve({ "GET /api/phone-relay/status": () => relay, "GET /api/google-account": signedIn, "GET /api/phone/devices": () => ({ phones }) });
    const { host, root } = await renderView();
    const card = host.querySelector("section")!;
    expect(card.querySelector("h3")?.textContent).toBe("Use Wink on your phone and other computers");
    expect(card.querySelector("[data-reach-line]")?.textContent).toBe(line);
    expect(reachRow(card).textContent).toBe(`Let my devices use this PC${EMAIL}`);
    expect([...host.querySelectorAll('[role="switch"]')]).toEqual([reachRow(card).querySelector(`[aria-checked="${relay.enabled}"]`)]);
    expect(names(host).at(-1)).toBe(relay.enabled ? "Add a Device" : "This PC");
    await act(async () => root.unmount());
  });

  it("keeps phones and browsers out of Your computers, with Add a Device last", async () => {
    pcs(
      { deviceId: "a", name: "Desk PC", host: "desk.wink.test", current: true, offline: false },
      { deviceId: "b", name: "Den", host: "den.wink.test", current: false, offline: false },
      { deviceId: "c", name: "Laptop", host: "laptop.wink.test", current: false, offline: true, laptop: true },
    );
    const now = Date.now();
    serve({ "GET /api/phone-relay/status": () => status(), "GET /api/google-account": signedIn, "GET /api/phone/devices": () => ({ phones: [phone("p3", "Windows PC", now - 2), phone("p1", "iPhone", now), phone("p2", "iPad", now - 1)] }) });
    const { host, root } = await renderView();
    expect(names(host.querySelector("[data-your-pcs]")!)).toEqual(["Desk PC", "Den", "Laptop"]);
    expect(host.querySelector("[data-signed-in] h3")?.textContent).toBe("Phones and browsers signed in to this PC");
    expect(names(host.querySelector("[data-signed-in]")!)).toEqual(["iPhone", "iPad", "Windows PC", "Add a Device"]);
    expect(names(host)).toEqual(["Desk PC", "Den", "Laptop", "iPhone", "iPad", "Windows PC", "Add a Device"]);
    const icons = ["monitor", "monitor", "laptop", "smartphone", "tablet", "globe"];
    expect(rows(host).map((row, index) => Boolean(row.querySelector(`.lucide-${icons[index]}`)))).toEqual(icons.map(() => true));
    expect(host.querySelector("[data-add-device]")?.textContent).toBe("Add a Device");
    await act(async () => root.unmount());
  });

  it.each([
    ["certifying", "Getting a security certificate..."],
    ["cert-error", "Phone access hit a security hiccup. Wink keeps trying, so there's nothing to do yet."],
  ] as const)("hides the QR and link while %s", async (state, line) => {
    serve({ "GET /api/phone-relay/status": () => status({ state }), "GET /api/google-account": signedIn, "GET /api/phone/devices": () => ({ phones: [] }) });
    const { host, root } = await renderView();
    try {
      expect(host.querySelector("[data-phone-access-state]")?.textContent).toBe(line);
      expect(host.querySelector("[data-relay-qr], [data-relay-link]")).toBeNull();
      expect(button(host, "Copy Link")).toBeUndefined();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("includes the seven-day edge and folds older sign-ins without removing them", async () => {
    vi.useFakeTimers();
    const edge = Date.now() - 7 * 86_400_000;
    const phones = [phone("old", "iPhone", edge - 1), phone("new", "iPhone", edge), phone("first", "Firefox", edge - 2)];
    serve({ "GET /api/phone-relay/status": () => status(), "GET /api/phone/devices": () => ({ phones }) });
    const { host, root } = await renderView();
    const group = host.querySelector("[data-signed-in]")!;
    expect(names(group)).toEqual(["iPhone", "Add a Device"]);
    expect(group.textContent).toContain("Added ");
    const toggle = button(group, "Show 2 older");
    toggle.focus();
    expect(document.activeElement).toBe(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const older = document.getElementById(toggle.getAttribute("aria-controls")!)!;
    expect(names(older)).toEqual(["iPhone", "Firefox"]);
    expect(older.querySelectorAll("button")).toHaveLength(2);
    expect(names(group).at(-1)).toBe("Add a Device");
    expect(group.querySelectorAll("[data-add-device]")).toHaveLength(1);
    await act(async () => toggle.click());
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(names(group)).toEqual(["iPhone", "Add a Device"]);
    expect(request.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
    await act(async () => root.unmount());
  });

  it("shows only the older toggle and Add a Device when no sign-in is recent", async () => {
    const phones = [phone("p1", "Android", Date.now() - 8 * 86_400_000)];
    serve({ "GET /api/phone-relay/status": () => status(), "GET /api/phone/devices": () => ({ phones }) });
    const { host, root } = await renderView();
    const group = host.querySelector("[data-signed-in]")!;
    expect(names(group)).toEqual(["Add a Device"]);
    expect([...group.querySelectorAll("button")].map((el) => el.textContent)).toEqual(["Show 1 older", "Add a Device"]);
    expect(group.querySelector("[data-relay-qr]")).toBeNull();
    await act(async () => root.unmount());
  });

  it("hides the whole sign-in group while off, even with saved phones", async () => {
    const off = status({ enabled: false, state: "off", host: null });
    localStorage.setItem("omb-phone-relay", JSON.stringify({ status: off, phones: [phone("p1", "iPhone")] }));
    serve({ "GET /api/phone-relay/status": () => off });
    const { host, root } = await renderView();
    expect(host.querySelector("[data-signed-in], [data-add-device]")).toBeNull();
    expect(names(host)).toEqual(["This PC"]);
    await act(async () => root.unmount());
  });

  it("keeps the devices of the Tailscale link listed while off, each with Remove", async () => {
    const off = status({ enabled: false, state: "off", host: null });
    const pixel = { ...phone("p2", "Android phone"), tailnet: true };
    let phones = [phone("p1", "iPhone"), pixel];
    serve({
      "GET /api/phone-relay/status": () => off,
      "GET /api/phone/devices": () => ({ phones }),
      "DELETE /api/phone/devices/p2": () => { phones = phones.filter((one) => one.id !== "p2"); return { ok: true }; },
    });
    const { host, root } = await renderView();
    const group = host.querySelector("[data-signed-in]")!;
    expect(names(group)).toEqual(["Android phone"]);
    expect(group.textContent).toContain("Last used today");
    expect(group.querySelector("[data-add-device]")).toBeNull();
    await act(async () => click(button(host, "Remove Android phone")));
    expect(request).toHaveBeenCalledWith("/api/phone/devices/p2", { method: "DELETE" });
    expect(group.closest("[inert]")).not.toBeNull();
    await act(async () => root.unmount());
  });

  it("opens the code by itself in the list's last row until the first device signs in, then folds it behind the row", async () => {
    vi.useFakeTimers();
    let phones: object[] = [];
    serve({ "GET /api/phone-relay/status": () => status(), "GET /api/google-account": signedIn, "GET /api/phone/devices": () => ({ phones }) });
    const { host, root } = await renderView();
    const card = host.querySelector("[data-signed-in] [data-add-device]")!;
    const url = () => card.querySelector("[data-relay-qr]")?.getAttribute("data-url");
    try {
      expect(host.querySelector('[data-signed-in] [role="group"]')?.lastElementChild).toBe(card);
      expect(rows(host).at(-1)?.textContent).toBe("Add a Device");
      expect(url()).toBe(`https://${HOST}/`);
      expect([...card.querySelectorAll("li")].map((step) => step.textContent)).toEqual(["1Point your phone's camera at the code.", `2Sign in as ${EMAIL}.`]);
      expect(button(card, "Add a Device")).toBeUndefined();
      phones = [phone("p1", "iPhone")];
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(names(host)).toEqual(["This PC", "iPhone", "Add a Device"]);
      expect(card.textContent).toBe("Add a Device");
      expect(button(host, "Remove iPhone")).toBeDefined();
      const show = button(card, "Add a Device");
      expect(show.getAttribute("aria-expanded")).toBe("false");
      await act(async () => click(show));
      expect(document.getElementById(show.getAttribute("aria-controls")!)?.contains(card.querySelector("[data-relay-qr]"))).toBe(true);
      expect(url()).toBe(`https://${HOST}/`);
      expect(button(card, "Copy Link")).toBeDefined();
      expect(show.textContent).toBe("Add a Device");
      expect(show.getAttribute("aria-expanded")).toBe("true");
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
    }
  });

  it.each([["the switch", false], ["Add a Device", true]])("brings the code into view once %s opened it", async (_name, had) => {
    const reveal = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    const phones = had ? [{ id: "p1", name: "iPhone", createdAt: Date.UTC(2026, 10, 8), lastSeenAt: Date.UTC(2026, 10, 10) }] : [];
    const before = had ? status() : status({ enabled: false, state: "off", host: null });
    localStorage.setItem("omb-phone-relay", JSON.stringify({ status: before, phones }));
    serve({ "GET /api/phone-relay/status": () => before, "GET /api/google-account": signedIn, "GET /api/phone/devices": () => ({ phones }), "PUT /api/phone-relay": () => status() });
    const { host, root } = await renderView();
    await act(async () => click(button(host, had ? "Add a Device" : "Let my devices use this PC")));
    if (!had) await act(async () => click(button(dialog()!, "Turn On")));
    const opened = Object.assign(new Event("animationend", { bubbles: true }), { animationName: "fold-open" });
    await act(async () => host.querySelector("[data-relay-qr]")!.closest('[data-fold="opening"]')!.dispatchEvent(opened));
    expect(reveal.mock.contexts).toEqual([host.querySelector("[data-add-device]")]);
    await act(async () => root.unmount());
  });

  it("opens at its top when the PC was on already", async () => {
    const reveal = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    serve({ "GET /api/phone-relay/status": () => status(), "GET /api/google-account": signedIn, "GET /api/phone/devices": () => ({ phones: [] }) });
    const { host, root } = await renderView();
    const opened = Object.assign(new Event("animationend", { bubbles: true }), { animationName: "fold-open" });
    await act(async () => host.querySelector("[data-add-device]")!.closest('[data-fold="opening"]')!.dispatchEvent(opened));
    expect(host.querySelector("[data-relay-qr]")).not.toBeNull();
    expect(reveal).not.toHaveBeenCalled();
    await act(async () => root.unmount());
  });

  it("turned on again, waits for the devices from before, so the code never flashes by", async () => {
    const iphone = phone("p1", "iPhone");
    const off = status({ enabled: false, state: "off", host: null });
    localStorage.setItem("omb-phone-relay", JSON.stringify({ status: off, phones: [] }));
    let answer: (body: { phones: [typeof iphone] }) => void = () => {};
    serve({ "GET /api/phone-relay/status": () => off, "GET /api/google-account": signedIn, "GET /api/phone/devices": () => new Promise((resolve) => { answer = resolve; }), "PUT /api/phone-relay": () => status() });
    const { host, root } = await renderView();
    const toggle = button(host, "Let my devices use this PC");
    await act(async () => click(toggle));
    await act(async () => click(button(dialog()!, "Turn On")));
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(reachRow(host).textContent).toBe("Let my devices use this PCConnecting...");
    expect(names(host)).toEqual(["This PC"]);
    await act(async () => answer({ phones: [iphone] }));
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(names(host)).toEqual(["This PC", "iPhone", "Add a Device"]);
    expect(host.querySelector("[data-relay-qr], [data-code-pending]")).toBeNull();
    expect(button(host, "Add a Device").disabled).toBe(false);
    await act(async () => root.unmount());
  });

  it("keeps Add a Device while this PC reconnects, with why under the switch and nothing to open", async () => {
    serve({
      "GET /api/phone-relay/status": () => status({ state: "reconnecting" }),
      "GET /api/google-account": signedIn,
      "GET /api/phone/devices": () => ({ phones: [{ id: "p1", name: "iPhone", createdAt: Date.UTC(2026, 10, 8), lastSeenAt: Date.UTC(2026, 10, 10) }] }),
    });
    const { host, root } = await renderView();
    expect(reachRow(host).textContent).toBe("Let my devices use this PCConnecting...");
    const card = host.querySelector("[data-add-device]")!;
    expect(card.textContent).toBe("Add a Device");
    const add = button(card, "Add a Device");
    expect(add.disabled).toBe(true);
    await act(async () => add.click());
    expect(add.getAttribute("aria-expanded")).toBe("false");
    expect(card.querySelector("[data-relay-qr], [data-code-pending]")).toBeNull();
    await act(async () => root.unmount());
  });

  it.each([
    ["far left, on the plus", (card: Element) => card.querySelector(".lucide-plus")!],
    ["middle, on the words", (card: Element) => card.querySelector("[data-device-name]")!],
    ["far right, past the words", (card: Element) => card.firstElementChild!],
  ])("opens and folds the code from the Add a Device row's %s", async (_name, spot) => {
    vi.useFakeTimers();
    serve({ "GET /api/phone-relay/status": () => status(), "GET /api/google-account": signedIn, "GET /api/phone/devices": () => ({ phones: [phone("p1", "iPhone")] }) });
    const { host, root } = await renderView();
    const card = host.querySelector("[data-add-device]")!;
    const add = button(card, "Add a Device");
    for (const open of [true, false]) {
      await act(async () => click(spot(card)));
      await act(() => vi.advanceTimersByTimeAsync(500));
      expect(add.getAttribute("aria-expanded")).toBe(String(open));
      expect(card.querySelector("[data-relay-qr]") !== null).toBe(open);
    }
    await act(async () => root.unmount());
  });

  it("makes Add a Device one more row like Show older: a real button for the keyboard, with nothing beside it", async () => {
    const old = Date.now() - 8 * 86_400_000;
    serve({ "GET /api/phone-relay/status": () => status(), "GET /api/google-account": signedIn, "GET /api/phone/devices": () => ({ phones: [phone("p1", "iPhone"), phone("p2", "iPad", old)] }) });
    const { host, root } = await renderView();
    const card = host.querySelector("[data-add-device]")!;
    expect([...card.querySelectorAll("button")]).toEqual([card.firstElementChild]);
    const add = button(card, "Add a Device");
    expect(add.type).toBe("button");
    expect(add.tabIndex).toBe(0);
    const older = button(host, "Show 1 older");
    expect(add.className).toBe(older.className);
    // src/motion.css keeps such a row pressable to its ends.
    expect([add, older].map((row) => row.hasAttribute("data-row-button"))).toEqual([true, true]);
    await act(async () => root.unmount());
  });

  it("holds an open code's place while this PC reconnects, and says it folded once the PC is off the relay", async () => {
    vi.useFakeTimers();
    let relay = status();
    serve({ "GET /api/phone-relay/status": () => relay, "GET /api/google-account": signedIn, "GET /api/phone/devices": () => ({ phones: [phone("p1", "iPhone")] }) });
    const { host, root } = await renderView();
    const card = host.querySelector("[data-add-device]")!;
    const add = button(card, "Add a Device");
    await act(async () => add.click());
    expect(add.getAttribute("aria-expanded")).toBe("true");
    for (const [state, open] of [["reconnecting", true], ["enrolling", false]] as const) {
      relay = status({ state });
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(add.disabled).toBe(true);
      expect(add.getAttribute("aria-expanded")).toBe(String(open));
      expect(card.querySelector("[data-code-pending]") !== null).toBe(open);
      expect(card.querySelector("[data-relay-qr]")).toBeNull();
    }
    await act(async () => root.unmount());
  });

  it.each([
    ["en", ["Scan one code. Your bots and chats are right there.", `Sign in as ${EMAIL}.`, "On a computer, open abcd….wink.test", "Your computers", "This PC", "Let my devices use this PC", "Add a Device"],
      ["Turn this on, then scan one code with your phone.", "Your other PCs show up here once you sign in to Wink on them with the same Google account."]],
    ["ko", ["코드 하나만 스캔하면 내 봇과 채팅이 그대로 보여요.", `${EMAIL} 계정으로 로그인하세요.`, "컴퓨터에서는 abcd….wink.test 주소를 여세요", "내 컴퓨터", "이 PC", "내 기기에서 이 PC 사용하기", "기기 추가"],
      ["아래 스위치를 켜고 휴대폰으로 코드 하나만 스캔하세요.", "다른 PC의 Wink에서 같은 Google 계정으로 로그인하면 여기에 나타나요."]],
  ])("labels the page on and off in %s", async (locale, on, off) => {
    localStorage.setItem("omb-locale", locale);
    for (const [relay, shown, hidden] of [[status(), on, off], [status({ enabled: false, state: "off", host: null }), off, on.slice(0, 3)]] as const) {
      resetRelay();
      localStorage.setItem("omb-phone-relay", JSON.stringify({ status: relay, phones: [] }));
      serve({ "GET /api/phone-relay/status": () => relay, "GET /api/google-account": signedIn, "GET /api/phone/devices": () => ({ phones: [] }) });
      const { host, root } = await renderView();
      for (const label of shown) expect(host.textContent).toContain(label);
      for (const label of hidden) expect(host.textContent).not.toContain(label);
      await act(async () => root.unmount());
    }
  });
  describe("short code", () => {
    const DOOR = "abcdefghijklmnop.app.getwink.dev";

    it("hands this PC's code to the other ways on app.getwink.dev, and keeps it off the card", async () => {
      const onOpenCode = vi.fn();
      serve({
        "GET /api/phone-relay/status": () => status({ host: DOOR }),
        "GET /api/phone-relay/code": () => ({ code: "ABCDEF" }),
        "GET /api/google-account": signedIn,
        "GET /api/phone/devices": () => ({ phones: [] }),
      });
      const { host, root } = await renderView({ onOpenCode });
      await vi.waitFor(() => expect(onOpenCode).toHaveBeenLastCalledWith("ABCDEF"));
      expect(host.querySelector("[data-relay-qr]")).not.toBeNull();
      expect(host.textContent).not.toContain("ABCDEF");
      await act(async () => root.unmount());
    });

    it.each([
      { on: "another relay base", relay: status() },
      { on: "phone access off", relay: status({ host: DOOR, enabled: false, state: "off" }) },
      { on: "not connected yet", relay: status({ host: DOOR, state: "reconnecting" }) },
    ])("asks for no code on $on", async ({ relay }) => {
      serve({ "GET /api/phone-relay/status": () => relay, "GET /api/google-account": signedIn, "GET /api/phone/devices": () => ({ phones: [] }) });
      const onOpenCode = vi.fn();
      const { root } = await renderView({ onOpenCode });
      expect(request.mock.calls.map(([path]) => path)).not.toContain("/api/phone-relay/code");
      expect(onOpenCode).toHaveBeenCalledExactlyOnceWith(null);
      await act(async () => root.unmount());
    });
  });
});

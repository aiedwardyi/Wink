// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import type { api } from "@/state/store";
import { PhonePairing, pairingOwner } from "./PhonePairing";

const request = vi.fn<typeof api>();
const HOST = "abcdefghijklmnop.wink.test";

function serve(routes: Record<string, (init?: RequestInit) => Awaited<ReturnType<typeof api>>>) {
  request.mockImplementation(async (path: string, init?: RequestInit) => {
    const route = routes[`${init?.method ?? "GET"} ${path}`];
    if (!route) throw new Error(`no route ${init?.method ?? "GET"} ${path}`);
    return route(init);
  });
}

afterEach(() => {
  request.mockReset();
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.innerHTML = "";
});

async function renderView(onPaired = vi.fn(), onClose = vi.fn()) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(PhonePairing, { owner: pairingOwner(), bot: null, request, onPaired, onClose }))));
  return { host, root };
}

const click = (target: Element) => target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
const button = (host: Element, name: string) => [...host.querySelectorAll("button")].find((candidate) => candidate.textContent === name)!;

describe("PhonePairing", () => {
  it.each([0, -3_600_000])("keeps the code through a clock change, with a server offset of %i ms", async (offset) => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    serve({
      "GET /api/phone/devices": () => ({ phones: [] }),
      "POST /api/phone/pairing": () => ({ id: "pair-1", url: `https://${HOST}/pair#k=x`, code: "123456", expiresAt: Date.now() + offset + 120_000, remainingMs: 120_000 }),
    });
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    const { host, root } = await renderView();
    vi.setSystemTime(Date.now() + 365 * 86_400_000);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(host.querySelector("[data-pairing-code]")?.textContent).toBe("123456");
    await act(async () => root.unmount());
  });

  it("opens on a QR and a 6 digit code, and cancels it", async () => {
    const url = `https://${HOST}/pair#k=wkp_${"x".repeat(43)}`;
    const cancel = vi.fn((_init?: RequestInit) => ({ ok: true }));
    const onClose = vi.fn();
    serve({
      "GET /api/phone/devices": () => ({ phones: [] }),
      "POST /api/phone/pairing": () => ({ id: "pair-1", url, code: "123456", expiresAt: Date.now() + 120_000 }),
      "DELETE /api/phone/pairing": cancel,
    });
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    const { host, root } = await renderView(vi.fn(), onClose);
    expect(host.querySelector('[aria-label="QR Code for Your Phone"] svg')).not.toBeNull();
    expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
    expect(host.querySelector("[data-pairing-code]")?.textContent).toBe("123456");
    expect(host.textContent).toMatch(/Expires in [12]:\d\d/);
    expect(host.textContent).not.toContain("wkp_");
    expect(host.querySelector("[data-pairing-address]")?.textContent).toBe(`${HOST}/pair`);
    const write = vi.fn(async () => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: write } });
    await act(async () => click(button(host, "Copy Link")));
    expect(write).toHaveBeenCalledWith(`https://${HOST}/pair`);
    expect(button(host, "Copied")).toBeDefined();
    vi.unstubAllGlobals();
    await act(async () => click(button(host, "Cancel")));
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(cancel.mock.calls[0]![0]?.body))).toEqual({ id: "pair-1" });
    expect(onClose).toHaveBeenCalled();
    await act(async () => root.unmount());
  });

  it("stays open with an error until the PC confirms the cancel", async () => {
    let reachable = false;
    const cancel = vi.fn(() => {
      if (!reachable) throw new Error("offline");
      return { ok: true };
    });
    const onClose = vi.fn();
    serve({
      "GET /api/phone/devices": () => ({ phones: [] }),
      "POST /api/phone/pairing": () => ({ id: "pair-1", url: `https://${HOST}/pair#k=x`, code: "123456", expiresAt: Date.now() + 120_000 }),
      "DELETE /api/phone/pairing": cancel,
    });
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    const { host, root } = await renderView(vi.fn(), onClose);
    await act(async () => click(button(host, "Cancel")));
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Could not cancel the code on this PC. Try again.");
    expect(host.querySelector("[data-pairing-code]")?.textContent).toBe("123456");
    reachable = true;
    await act(async () => click(button(host, "Cancel")));
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
  });

  it("cancels a code still being made once it exists, then closes", async () => {
    let mint!: (body: { id: string; url: string; code: string; expiresAt: number }) => void;
    const cancel = vi.fn((_init?: RequestInit) => ({ ok: true }));
    const onClose = vi.fn();
    serve({
      "GET /api/phone/devices": () => ({ phones: [] }),
      "POST /api/phone/pairing": () => new Promise((resolve) => { mint = resolve; }),
      "DELETE /api/phone/pairing": cancel,
    });
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    const { host, root } = await renderView(vi.fn(), onClose);
    await act(async () => click(button(host, "Cancel")));
    expect(cancel).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => mint({ id: "pair-1", url: `https://${HOST}/pair#k=x`, code: "123456", expiresAt: Date.now() + 120_000 }));
    expect(JSON.parse(String(cancel.mock.calls[0]![0]?.body))).toEqual({ id: "pair-1" });
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
  });

  it("makes no new code behind a cancel the PC then confirms", async () => {
    let ack!: (body: { ok: boolean }) => void;
    const mint = vi.fn()
      .mockReturnValueOnce({ id: "old", url: `https://${HOST}/pair#k=x`, code: "111111", expiresAt: Date.now() - 1_000 })
      .mockReturnValueOnce({ id: "new", url: `https://${HOST}/pair#k=y`, code: "222222", expiresAt: Date.now() + 120_000 });
    const onClose = vi.fn();
    serve({
      "GET /api/phone/devices": () => ({ phones: [] }),
      "POST /api/phone/pairing": mint,
      "DELETE /api/phone/pairing": () => new Promise((resolve) => { ack = resolve; }),
    });
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    const { host, root } = await renderView(vi.fn(), onClose);
    await act(async () => click(button(host, "Cancel")));
    await act(async () => click(button(host, "Make a New Code")));
    expect(host.querySelector("[data-pairing-code]")).toBeNull();
    await act(async () => ack({ ok: true }));
    expect(mint).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
  });

  it("disables New Code while a cancel waits on the PC", async () => {
    let ack!: (body: { ok: boolean }) => void;
    serve({
      "GET /api/phone/devices": () => ({ phones: [] }),
      "POST /api/phone/pairing": () => ({ id: "old", url: `https://${HOST}/pair#k=x`, code: "111111", expiresAt: Date.now() - 1_000 }),
      "DELETE /api/phone/pairing": () => new Promise((resolve) => { ack = resolve; }),
    });
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    const { host, root } = await renderView();
    expect((button(host, "Make a New Code") as HTMLButtonElement).disabled).toBe(false);
    await act(async () => click(button(host, "Cancel")));
    expect((button(host, "Make a New Code") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => ack({ ok: true }));
    await act(async () => root.unmount());
  });

  it("does not close for a cancel that finishes after the panel unmounted", async () => {
    let ack!: (body: { ok: boolean }) => void;
    const onClose = vi.fn();
    serve({
      "GET /api/phone/devices": () => ({ phones: [] }),
      "POST /api/phone/pairing": () => ({ id: "pair-1", url: `https://${HOST}/pair#k=x`, code: "123456", expiresAt: Date.now() + 120_000 }),
      "DELETE /api/phone/pairing": () => new Promise((resolve) => { ack = resolve; }),
    });
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    const { host, root } = await renderView(vi.fn(), onClose);
    await act(async () => click(button(host, "Cancel")));
    await act(async () => root.unmount());
    await act(async () => ack({ ok: true }));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("clears a failed cancel's error when a new code replaces it", async () => {
    const mint = vi.fn()
      .mockReturnValueOnce({ id: "old", url: `https://${HOST}/pair#k=x`, code: "111111", expiresAt: Date.now() - 1_000 })
      .mockReturnValueOnce({ id: "new", url: `https://${HOST}/pair#k=y`, code: "222222", expiresAt: Date.now() + 120_000 });
    serve({
      "GET /api/phone/devices": () => ({ phones: [] }),
      "POST /api/phone/pairing": mint,
      "DELETE /api/phone/pairing": () => { throw new Error("offline"); },
    });
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    const { host, root } = await renderView();
    await act(async () => click(button(host, "Cancel")));
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    await act(async () => click(button(host, "Make a New Code")));
    expect(host.querySelector("[data-pairing-code]")?.textContent).toBe("222222");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    await act(async () => root.unmount());
  });

  it("names the phone that used the code and refreshes the list", async () => {
    vi.useFakeTimers();
    let phones: { id: string; name: string }[] = [{ id: "p1", name: "Pixel" }];
    let paired: { id: string; phone: { id: string; name: string } } | null = null;
    const onPaired = vi.fn();
    serve({
      "GET /api/phone/devices": () => ({ phones, paired }),
      "POST /api/phone/pairing": () => ({ id: "pair-1", url: `https://${HOST}/pair#k=x`, code: "123456", expiresAt: Date.now() + 120_000 }),
    });
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    const { host, root } = await renderView(onPaired);
    phones = [...phones, { id: "p2", name: "iPhone" }];
    paired = { id: "pair-1", phone: { id: "p2", name: "iPhone" } };
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(host.textContent).toContain("iPhone is connected.");
    expect(onPaired).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
  });

  it("never calls a phone removed before the next poll paired", async () => {
    vi.useFakeTimers();
    let paired: { id: string; phone: { id: string; name: string } } | null = null;
    serve({
      "GET /api/phone/devices": () => ({ phones: [{ id: "p1", name: "Pixel" }], paired }),
      "POST /api/phone/pairing": () => ({ id: "pair-1", url: `https://${HOST}/pair#k=x`, code: "123456", expiresAt: Date.now() + 120_000 }),
    });
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    const { host, root } = await renderView();
    paired = { id: "pair-1", phone: { id: "p2", name: "iPhone" } };
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(host.textContent).not.toContain("iPhone is connected.");
    await act(async () => root.unmount());
  });

  it("keeps the code open when another phone signs in through Google", async () => {
    vi.useFakeTimers();
    let phones: { id: string; name: string }[] = [{ id: "p1", name: "Pixel" }];
    let paired: { id: string; phone: { id: string; name: string } } | null = null;
    const onPaired = vi.fn();
    serve({
      "GET /api/phone/devices": () => ({ phones, paired }),
      "POST /api/phone/pairing": () => ({ id: "pair-1", url: `https://${HOST}/pair#k=x`, code: "123456", expiresAt: Date.now() + 120_000 }),
    });
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    const { host, root } = await renderView(onPaired);

    // Phone B signs in via Google: appears in device list, but has no receipt for pair-1
    phones = [...phones, { id: "p2", name: "Galaxy S25" }];
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(host.querySelector("[data-pairing-code]")?.textContent).toBe("123456");
    expect(host.textContent).not.toContain("Galaxy S25 is connected.");
    expect(onPaired).toHaveBeenCalledTimes(1);

    // Phone A then redeems pair-1
    phones = [...phones, { id: "p3", name: "iPhone" }];
    paired = { id: "pair-1", phone: { id: "p3", name: "iPhone" } };
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(host.textContent).toContain("iPhone is connected.");
    expect(host.querySelector("[data-pairing-code]")).toBeNull();
    expect(onPaired).toHaveBeenCalledTimes(2);
    await act(async () => root.unmount());
  });

  it("says so when the PC cannot make a code", async () => {
    serve({ "GET /api/phone/devices": () => ({ phones: [] }) });
    const { host, root } = await renderView();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Could not make a code.");
    expect(button(host, "Make a New Code")).toBeDefined();
    await act(async () => root.unmount());
  });
});

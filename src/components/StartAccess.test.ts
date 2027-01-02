// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { webPushTarget } from "@/lib/web-push";
import { openNotificationTarget, type Bot } from "@/state/store";
import StartAccess from "./StartAccess";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const nova: Bot = {
  id: "nova", threadId: "thread-nova", name: "Nova", title: "", description: "", notifications: false, color: "blue",
  unread: false, busy: false, activity: "idle", modelSelection: { instanceId: "claude", model: "m" }, messages: [],
};

let unmount: (() => Promise<void>) | undefined;
afterEach(async () => {
  await unmount?.();
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function open() {
  vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
  let made = 0;
  let phone: string | undefined;
  const closed: unknown[] = [];
  const asked: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/phone/devices") return Response.json(phone ? { phones: [{ id: "p", name: "My phone" }], paired: { id: phone, phone: { id: "p", name: "My phone" } } } : { phones: [] });
    if (init?.method === "DELETE") closed.push(JSON.parse(String(init.body)));
    if (init?.method !== "POST") return Response.json({ ok: true });
    asked.push(JSON.parse(String(init.body ?? "null")));
    const id = `code-${++made}`;
    return Response.json({ id, url: `https://pc.wink.test/pair#k=${id}`, code: `12345${made}`, expiresAt: Date.now() + 120_000, remainingMs: 120_000 });
  }));
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
  const tell = vi.fn();
  const close = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(StartAccess, { bot: nova, kind: "pair", ready: vi.fn(), left: () => false, onNoRelay: vi.fn(), tell, close }))));
  unmount = () => act(async () => root.unmount());
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  return { host, tell, close, closed, asked, pass, scan: () => { phone = `code-${made}`; } };
}
const press = (host: Element, name: string) => act(async () => [...host.querySelectorAll("button")].find(({ textContent }) => textContent === name)?.click());

it("shows the code, where its digits go and that a phone came in", async () => {
  const { host, tell, pass, scan } = await open();
  expect(host.querySelector('[role="img"] svg')).not.toBeNull();
  expect(host.querySelector("[data-pairing-code]")?.textContent).toBe("123451");
  expect(host.querySelector("[data-pairing-address]")?.textContent).toBe("pc.wink.test/pair");
  expect(host.textContent).toContain("2:00left");
  expect(tell).toHaveBeenLastCalledWith("scan");
  scan();
  await pass(2_000);
  expect(tell).toHaveBeenLastCalledWith("phoneIn");
  expect(host.textContent).toBe("Your phone is in.");
});

it("offers a new code when the first ran out", async () => {
  const { host, tell, pass } = await open();
  await pass(121_000);
  expect(tell).toHaveBeenLastCalledWith("expired");
  expect(host.querySelector("[data-pairing-code]")).toBeNull();
  await press(host, "New code");
  expect(host.querySelector("[data-pairing-code]")?.textContent).toBe("123452");
  expect(tell).toHaveBeenLastCalledWith("scan");
});

it("closes the code on the PC with Cancel and says no more about it", async () => {
  const { host, tell, close, closed } = await open();
  await press(host, "Cancel");
  expect(closed).toEqual([{ id: "code-1" }]);
  expect(close).toHaveBeenCalledOnce();
  expect(tell.mock.lastCall?.[0]).toBeUndefined();
});

it("makes every code for the chat it stands in", async () => {
  const { host, asked, pass } = await open();
  await pass(121_000);
  await press(host, "New code");
  expect(asked).toEqual([{ bot: "nova" }, { bot: "nova" }]);
});

it("opens the chat a code names without moving the PC to another conversation", () => {
  const far: Bot = { ...nova, id: "far", threadId: "far-2", tasks: ["far-1", "far-2"].map((threadId) => ({ threadId, title: threadId, createdAt: 1 })) };
  const open = (id: string) => {
    const dispatch = vi.fn();
    openNotificationTarget(dispatch, webPushTarget(`?bot=${id}&thread=${id}`)!, { bots: [nova, far], groups: [], hydrated: true }, true);
    return dispatch.mock.calls.flat();
  };
  expect(open("far")).toEqual([{ type: "select", id: "far", reveal: true }]);
  expect(open("gone")).toEqual([]);
});

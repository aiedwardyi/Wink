// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { applyLocale } from "@/lib/i18n";
import { StoreProvider, useStore } from "@/state/store";

import { AppErrorBanner } from "./AppErrorBanner";

class FakeEventSource {
  static last: FakeEventSource;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close() {}
  constructor() { FakeEventSource.last = this; }
}

const bot = { id: "b1", threadId: "t-b1", name: "Atlas", busy: false, activity: "idle", messages: [], modelSelection: { instanceId: "inst", model: "m" } };
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let edit: ReturnType<typeof useStore>["dispatch"] = () => {};
let refusal = { status: 404, error: "no such bot" };

function Banner() {
  edit = useStore().dispatch;
  return createElement(AppErrorBanner);
}

beforeEach(async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/bots?messages=200") return Response.json({ bots: [bot], groups: [], computerControl: {} });
    if (url.endsWith("/edit") && init?.method === "POST") return Response.json({ error: refusal.error }, { status: refusal.status });
    if (url.startsWith("/api/threads/")) return Response.json({ messages: [], hasMore: false });
    return Response.json({ error: "not in this test" }, { status: 404 });
  }));
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Banner))));
  await act(async () => {
    FakeEventSource.last.onopen?.();
    FakeEventSource.last.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" });
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  applyLocale("en");
});

const refuse = async (status: number, error: string) => {
  refusal = { status, error };
  await act(async () => edit({ type: "editMessage", botId: bot.id, messageId: "m1", text: "hello" }));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
};
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const details = () => {
  const found = host.querySelector("details");
  if (!found) throw new Error("no Details in the banner");
  return found;
};
const toggle = (open: boolean) => act(async () => {
  details().open = open;
  details().dispatchEvent(new Event("toggle"));
});
const point = (type: "pointerover" | "pointerout") => act(async () => {
  details().parentElement?.parentElement?.dispatchEvent(new PointerEvent(type, { bubbles: true, relatedTarget: document.body }));
});

it("routes component errors through createErrorBanner so each gets six seconds", async () => {
  await act(async () => edit({ type: "error", message: "Search failed" }));
  await wait(5000);
  await act(async () => edit({ type: "error", message: "Copy failed" }));
  await wait(5999);
  expect(host.textContent).toBe("Copy failed");
  await wait(1);
  expect(host.textContent).toBe("");
});

it("shows the calm line with the service's words folded shut under Details", async () => {
  await refuse(404, "no such bot");
  expect(host.textContent).toContain("That bot isn't here anymore. It may have been deleted or moved.");
  expect(details().open).toBe(false);
  expect(details().querySelector("summary")?.textContent).toBe("Details");
  expect(details().textContent).toContain("no such bot");
  await wait(6000);
  expect(host.textContent).toBe("");
});

it("waits while Details is open and hides six seconds after it folds", async () => {
  await refuse(409, "the bot is working - stop it before editing");
  await toggle(true);
  expect(details().open).toBe(true);
  await wait(30_000);
  expect(host.textContent).toContain("The bot is busy right now. Stop it or let it finish, then edit.");
  await toggle(false);
  await wait(5999);
  expect(host.textContent).toContain("The bot is busy right now.");
  await wait(1);
  expect(host.textContent).toBe("");
});

it.each([false, true])("releases open Details on a new error with details=%s", async (withDetails) => {
  await refuse(404, "no such bot");
  await toggle(true);
  if (withDetails) await refuse(409, "the bot is working - stop it before editing");
  else await act(async () => edit({ type: "error", message: "Connection lost" }));
  expect(host.querySelector("details")?.open).toBe(withDetails ? false : undefined);
  await wait(5999);
  expect(host.textContent).not.toBe("");
  await wait(1);
  expect(host.textContent).toBe("");
});

it.each(["en", "ko"] as const)("resets Details when the same refusal comes back in %s", async (locale) => {
  await refuse(404, "no such bot");
  await toggle(true);
  applyLocale(locale);
  await refuse(404, "no such bot");
  expect(details().open).toBe(false);
  await wait(6000);
  expect(host.textContent).toBe("");
});

it("keeps the pointer hold when replacing open Details", async () => {
  await refuse(404, "no such bot");
  await point("pointerover");
  await toggle(true);
  await refuse(409, "the bot is working - stop it before editing");
  await wait(6000);
  expect(details().open).toBe(false);
  await point("pointerout");
  await wait(6000);
  expect(host.textContent).toBe("");
});

it("waits while the pointer is on it", async () => {
  await refuse(404, "no such bot");
  await point("pointerover");
  await wait(30_000);
  expect(host.textContent).toContain("That bot isn't here anymore.");
  await point("pointerout");
  await wait(5999);
  expect(host.textContent).toContain("That bot isn't here anymore.");
  await wait(1);
  expect(host.textContent).toBe("");
});

it("speaks Korean", async () => {
  applyLocale("ko");
  await refuse(409, "the bot is working - stop it before editing");
  expect(host.textContent).toContain("봇이 지금 일하는 중이에요. 멈추거나 끝난 뒤에 고쳐 주세요.");
  expect(details().open).toBe(false);
  expect(details().querySelector("summary")?.textContent).toBe("자세히");
  expect(details().textContent).toContain("the bot is working - stop it before editing");
});

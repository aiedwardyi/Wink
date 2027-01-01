// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { applyLocale } from "@/lib/i18n";
import { forgetJoinedRoom, noteJoinedRoom } from "@/lib/joined-rooms";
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
    if (url === "/api/bots?messages=200") return Response.json({ bots: [bot, { ...bot, id: "b2", threadId: "t-b2" }], groups: [{ id: "g", threadId: "t-g", name: "Team", botIds: [], messages: [] }], computerControl: {} });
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

it.each(["b2", "g"])("drops a held warning when switching to %s and lets the next one expire", async (id) => {
  await act(async () => edit({ type: "select", id: bot.id }));
  await refuse(409, "This account's sign-in isn't confirmed yet.");
  await toggle(true);
  await point("pointerover");
  await act(async () => edit({ type: "select", id: bot.id }));
  await wait(7000);
  expect(details().open).toBe(true);
  await act(async () => edit({ type: "select", id }));
  expect(host.textContent).toBe("");
  await refuse(404, "no such bot");
  await wait(6000);
  expect(host.textContent).toBe("");
});

it("keeps a full drive warning when switching chats", async () => {
  await refuse(507, "ENOSPC: no space left on device");
  await toggle(true);
  await act(async () => edit({ type: "select", id: "b2" }));
  expect(details().open).toBe(true);
});

it("leaves a late edit refusal in the chat where the edit started", async () => {
  await act(async () => edit({ type: "select", id: bot.id }));
  let answer!: (response: Response) => void;
  const reply = new Promise<Response>(resolve => { answer = resolve; });
  vi.mocked(fetch).mockImplementationOnce(() => reply);
  await act(async () => edit({ type: "editMessage", botId: bot.id, messageId: "m1", text: "hello" }));
  await act(async () => edit({ type: "select", id: "b2" }));
  const error = "This account is signed out. Sign in again, then send your message.";
  answer(Response.json({ error }, { status: 409 }));
  await wait(0);
  expect(host.textContent).toBe("");
  await act(async () => edit({ type: "select", id: bot.id }));
  expect(host.textContent).toContain(error);
  await wait(5999);
  expect(host.textContent).toContain(error);
  await wait(1);
  expect(host.textContent).toBe("");
  await act(async () => edit({ type: "select", id: "g" }));
  await act(async () => edit({ type: "select", id: bot.id }));
  expect(host.textContent).toBe("");
});

it.each(["b1", "g", "joined:r1"])("returns a delayed save or room failure to %s", async (id) => {
  await act(async () => edit({ type: "select", id }));
  const sent = vi.fn();
  const fallback = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((url, init) => {
    if (init?.method !== "PATCH" && !String(url).endsWith("/send")) return fallback(url, init);
    sent();
    return Promise.resolve(Response.json({ error: "no such bot" }, { status: 400 }));
  });
  await act(async () => {
    if (id === "b1") edit({ type: "updateBot", botId: id, patch: { name: "Rose" } });
    else if (id === "g") edit({ type: "patchGroup", groupId: id, patch: { name: "Rose" } });
    else edit({ type: "sendRoom", threadId: "/api/joined/rooms/r1", text: "hello", sendId: "send-0123456789abcdef", posted: false, reached: false, keep: { draftId: id, text: "hello" } });
    edit({ type: "select", id: "b2" });
  });
  await wait(500);
  expect(sent).toHaveBeenCalledOnce();
  expect(host.textContent).toBe("");
  await act(async () => edit({ type: "select", id }));
  expect(host.textContent).not.toBe("");
});

it.each(["pin", "rename", "archive"])("shows a refused sidebar %s without opening the affected chat", async (change) => {
  await act(async () => edit({ type: "select", id: "b1" }));
  await act(async () => {
    if (change === "pin") edit({ type: "updateBot", botId: "b2", patch: { pinned: true } });
    else if (change === "rename") edit({ type: "patchGroup", groupId: "g", patch: { name: "Rose" } });
    else {
      edit({ type: "updateBot", botId: "b1", patch: { hidden: true } });
      edit({ type: "select", id: "b2" });
    }
  });
  await wait(500);
  expect(host.textContent).not.toBe("");
  await act(async () => edit({ type: "select", id: change === "pin" ? "b2" : change === "rename" ? "g" : "b1" }));
  expect(host.textContent).toBe("");
});

it.each(["b1", "g"])("shows a refused deletion of %s in the chat that opened", async (id) => {
  await act(async () => edit({ type: "select", id }));
  let finish!: (response: Response) => void;
  const reply = new Promise<Response>(resolve => { finish = resolve; });
  vi.mocked(fetch).mockImplementationOnce(() => reply);
  await act(async () => edit(id === "g" ? { type: "deleteGroup", groupId: id } : { type: "deleteBot", botId: id }));
  finish(Response.json({ error: "no such bot" }, { status: 404 }));
  await wait(0);
  expect(host.textContent).toContain("That bot isn't here anymore.");
  await wait(6000);
  expect(host.textContent).toBe("");
});

const gone = {
  "deleted bot": ["b1", () => FakeEventSource.last.onmessage?.({ data: JSON.stringify({ kind: "bot.deleted", botId: "b1" }), lastEventId: "" })],
  "archived bot": ["b1", () => FakeEventSource.last.onmessage?.({ data: JSON.stringify({ kind: "bot", bot: { ...bot, hidden: true } }), lastEventId: "" })],
  "deleted group": ["g", () => FakeEventSource.last.onmessage?.({ data: JSON.stringify({ kind: "group.deleted", groupId: "g" }), lastEventId: "" })],
  "left group": ["joined:r9", () => forgetJoinedRoom("r9")],
} satisfies Record<string, [string, () => void]>;

it.each((Object.keys(gone) as (keyof typeof gone)[]).flatMap((what) => [[what, "before"], [what, "after"]] as const))("says what is refused for a %s in the open chat when it goes %s the answer", async (what, when) => {
  const [id, leave] = gone[what];
  if (id === "joined:r9") noteJoinedRoom({ roomId: "r9", status: "joined", link: null, me: { id: "me", name: "Me" }, state: null });
  await act(async () => edit({ type: "select", id }));
  let answer!: (response: Response) => void;
  const reply = new Promise<Response>(resolve => { answer = resolve; });
  const fallback = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((url, init) => init?.method === "PATCH" || /\/(send|edit)$/.test(String(url)) ? reply : fallback(url, init));
  await act(async () => {
    if (id === "b1") edit({ type: "editMessage", botId: id, messageId: "m1", text: "hello" });
    else if (id === "g") edit({ type: "patchGroup", groupId: id, patch: { name: "Rose" } });
    else edit({ type: "sendRoom", threadId: "/api/joined/rooms/r9", text: "hello", sendId: "send-9123456789abcdef", posted: false, reached: false, keep: { draftId: id, text: "hello" } });
    edit({ type: "select", id: "b2" });
  });
  await wait(500);
  const refused = async () => { answer(Response.json({ error: "no such bot" }, { status: 404 })); await wait(0); };
  if (when === "after") {
    await refused();
    expect(host.textContent).toBe("");
  }
  await act(async () => leave());
  if (when === "before") await refused();
  expect(host.textContent).not.toBe("");
  await wait(6000);
  expect(host.textContent).toBe("");
});

it("keeps a refusal its six seconds when the chat it is about is deleted under it", async () => {
  await act(async () => edit({ type: "select", id: "b1" }));
  await refuse(404, "no such bot");
  await act(async () => gone["deleted bot"][1]());
  await wait(5999);
  expect(host.textContent).toContain("That bot isn't here anymore.");
  await wait(1);
  expect(host.textContent).toBe("");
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

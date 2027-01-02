// @vitest-environment happy-dom
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { beginStartFlow, endStartFlows, landStart } from "@/lib/start-flow";
import { StoreProvider, type Bot, type Message } from "@/state/store";
import { createBotChatRoutes } from "../../server/bot-chat-routes";
import { SendSequencer } from "../../server/send-idempotency";
import { Store } from "../../server/store";
import { askStates } from "../../shared/open-question";
import { Composer } from "./Composer";

class Events {
  static current: Events;
  onmessage?: (event: { data: string; lastEventId: string }) => void;
  close = vi.fn();
  constructor() { Events.current = this; }
}

let root: ReturnType<typeof createRoot> | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  endStartFlows();
  document.body.innerHTML = "";
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function screen(view: "code" | "permission" | "chat") {
  const store = new Store(() => ({ instanceId: "test", model: "test" }));
  const { id, threadId } = store.createBot({}, { seedMessages: false });
  if (view === "code") beginStartFlow(threadId, "phone", { sign: "scan" });
  if (view === "permission") {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("iPhone");
    landStart(threadId, "asked");
  }
  if (view !== "chat") store.appendMessage(threadId, { role: "user", kind: "text", text: "Make me something.", sendId: "app-maker-1" });
  const ask = (subtitle: string) => store.appendMessage(threadId, {
    role: "bot", kind: "options", card: { title: "Choose", subtitle, options: ["일기", "사진"], askUser: true, staysOpen: true },
  });
  ask("Keep which one?");
  if (view === "chat") ask("Remove which one?");
  const bot: Bot = {
    id, threadId, name: "Ada", title: "", description: "", notifications: false, color: "blue", unread: false,
    messages: store.activePath(threadId) as Message[], modelSelection: { instanceId: "test", model: "test" },
  };
  const posts: string[] = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", Events);
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/bots?messages=200") return Response.json({ bots: [bot], groups: [] });
    if (init?.method === "POST" && url.endsWith("/messages")) {
      posts.push(String(init.body));
      return Response.json({ ok: true, threadId }, { status: 202 });
    }
    return Response.json({});
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(createElement(StoreProvider, null, createElement(Composer, { bot }))));
  await act(async () => Events.current.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }), lastEventId: "" }));
  const noop = () => {};
  type Deps = Parameters<typeof createBotChatRoutes>[0];
  const deps: Partial<Deps> = {
    store, sendSequencer: new SendSequencer(), clientMessage: m => m, botHasActiveTurn: () => false,
    resolveReplyTarget: () => undefined, noteTalked: noop, pullSyncedThread: noop, clearUnattended: noop, resumePaneWakes: noop,
    paneNoteTurnThreads: new Set(), busyResumeThreads: new Set(), drainQueuedSends: noop, ensureChatLatency: noop, markChatLatency: noop,
    startTurn: async (_, text, opts) => ({
      message: store.appendMessage(threadId, { role: "user", kind: "text", text, sendId: opts?.sendId, answersCard: opts?.answersCard }),
    }),
  };
  const routes = createBotChatRoutes(Object.assign(deps, { cfg: {}, threadSyncGate: { enabled: true }, instanceForBot: () => null }) as Deps);
  return async () => {
    const input = document.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "일기");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(posts).toHaveLength(1);
    for (const body of [posts[0]!, posts[0]!]) {
      const res = { writeHead: vi.fn(), end: vi.fn() };
      await routes.send(Readable.from([body]) as IncomingMessage, res as unknown as ServerResponse, ["", id] as RegExpMatchArray);
      expect(res.writeHead).toHaveBeenCalledWith(202, expect.anything());
    }
    const path = store.activePath(threadId);
    expect(path.filter(row => row.role === "user" && row.text === "일기")).toHaveLength(1);
    return [...askStates(path).values()].map(state => state.state);
  };
}

it.each(["code", "permission"] as const)("leaves a hidden idea open when a Korean label is sent twice at the %s screen", async view => {
  const send = await screen(view);
  expect(document.querySelector("[data-pending-question]")).toBeNull();
  expect(await send()).toEqual(["waiting"]);
});

it("answers only the earlier question after Previous, even when the Korean label is delivered twice", async () => {
  const send = await screen("chat");
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Previous question"]')!.click());
  expect(document.querySelector("[data-pending-question]")?.textContent).toContain("Keep which one?");
  expect(await send()).toEqual(["answered", "waiting"]);
});

// @vitest-environment happy-dom
import { chmodSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";

import { StoreProvider, useStore, type Bot } from "@/state/store";
import { createBotChatRoutes } from "../../server/bot-chat-routes.ts";
import { CodexDriver } from "../../server/drivers/codex.ts";
import { SendSequencer } from "../../server/send-idempotency.ts";
import { _resetSteerQueue, waitingSends } from "../../server/steer-queue.ts";
import { Store } from "../../server/store.ts";
import { recordEvents } from "../../server/testing/events.ts";

import { Composer } from "./Composer";

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  _resetSteerQueue();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

/** A bot in the middle of a Codex answer that takes every line it is given. */
async function answering() {
  const cli = resolve("server/testing/fake-codex-app-server.ts");
  chmodSync(cli, 0o755);
  const instance = await CodexDriver.create({
    instanceId: "codex", displayName: "Codex", enabled: true, config: { cli, fullAuto: false },
    environment: { FAKE_CODEX_MODE: "steer", FAKE_CODEX_STEERS: JSON.stringify([["accept", "read:0"], ["accept", "read:1"]]) },
  });
  const store = new Store(() => ({ instanceId: "codex", model: "gpt-fake-default" }));
  const { id, threadId } = store.createBot({ name: "Scout" }, { seedMessages: false });
  store.appendMessage(threadId, { role: "user", kind: "text", text: "Build the settings page" });
  store.setActivity(id, "working", threadId);
  const noop = () => {};
  const routes = createBotChatRoutes({
    cfg: {}, threadSyncGate: { enabled: false }, store, registry: new Map([["codex", instance]]),
    wireBot: () => ({}), wireTask: () => ({}),
    sendSequencer: new SendSequencer(), startTurn: vi.fn(), noteTalked: noop, pullSyncedThread: noop, resolveReplyTarget: () => undefined,
    ensureChatLatency: noop, markChatLatency: noop, broadcast: noop, clearUnattended: noop, resumePaneWakes: noop,
    botHasActiveTurn: () => true, paneNoteTurnThreads: new Set(), busyResumeThreads: new Set(), drainQueuedSends: noop,
    routines: { activeRunForBot: () => null }, taskResumes: { forgetThread: noop }, closeOpenApprovals: noop,
    turnStartClaims: new Map(), dispatchedAt: () => undefined,
  } as unknown as Parameters<typeof createBotChatRoutes>[0]);
  const events = recordEvents(instance.adapter);
  onTestFinished(async () => {
    await instance.adapter.interruptTurn(threadId);
    await events.until((event) => event.type === "turn.completed");
    await instance.dispose();
  });
  await instance.adapter.sendTurn({ threadId, text: "Build the settings page" });
  await events.until((event) => event.type === "content.delta");
  const post = async (body: string) => {
    let status = 0;
    let data = "";
    const res = { writeHead: (code: number) => { status = code; }, end: (raw: string) => { data = raw; } } as unknown as ServerResponse;
    await routes.send(Readable.from([body]) as IncomingMessage, res, ["", id] as RegExpMatchArray);
    return Response.json(JSON.parse(data), { status });
  };
  const joined = () => store.messagesFor(threadId).filter((row) => row.steered).map((row) => row.text);
  const waiting = () => (waitingSends()[threadId] ?? []).map(({ text, waited }) => ({ text, waited }));
  return { bot: { ...store.bot(id)!, messages: [], busy: true, activity: "working" } as unknown as Bot, post, joined, waiting };
}

async function openBox(bot: Bot, post: (body: string) => Promise<Response>) {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path === "/api/bots?messages=200") return Response.json({ bots: [bot], groups: [], computerControl: {} });
    if (path === "/api/instances") return Response.json({ instances: [{ instanceId: "codex", capabilities: { queueing: true }, models: { options: [] } }] });
    if (init?.method === "POST" && path.endsWith("/messages")) return post(String(init.body));
    return Response.json({ error: "not in this test" }, { status: 404 });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let store!: ReturnType<typeof useStore>;
  function Probe() {
    store = useStore();
    return createElement(Composer, { bot });
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => {
    FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" });
  });
  await vi.waitFor(() => expect(store.state.hydrated).toBe(true));
  await vi.waitFor(() => expect(store.state.instances).toHaveLength(1));
  const box = host.querySelector("textarea")!;
  const key = (kind: "keydown" | "keyup", name: string, code: string, keyCode: number, ctrlKey = false) =>
    act(async () => box.dispatchEvent(new KeyboardEvent(kind, { key: name, code, keyCode, ctrlKey, bubbles: true, cancelable: true })));
  const paste = async (text: string) => {
    await key("keydown", "Control", "ControlLeft", 17, true);
    await key("keydown", "v", "KeyV", 86, true);
    await act(async () => {
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: { files: [], getData: () => text } });
      box.dispatchEvent(event);
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, box.value + text);
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  return { key, paste };
}

it("puts a pasted line into the running Codex answer though Ctrl is still down at Enter, and holds a Ctrl+Enter one", async () => {
  const turn = await answering();
  const { key, paste } = await openBox(turn.bot, turn.post);
  await paste("why does the second one stop");
  await key("keydown", "Enter", "Enter", 13, true);
  await key("keyup", "v", "KeyV", 86, true);
  await key("keyup", "Enter", "Enter", 13, true);
  await key("keyup", "Control", "ControlLeft", 17);
  await vi.waitFor(() => expect([...turn.joined(), ...turn.waiting()]).toEqual(["why does the second one stop"]));

  await paste("then update the notes");
  await key("keyup", "v", "KeyV", 86, true);
  await key("keyup", "Control", "ControlLeft", 17);
  await key("keydown", "Control", "ControlLeft", 17, true);
  await key("keydown", "Enter", "Enter", 13, true);
  await vi.waitFor(() => expect(turn.waiting()).toEqual([{ text: "then update the notes", waited: true }]));
  expect(turn.joined()).toEqual(["why does the second one stop"]);
});

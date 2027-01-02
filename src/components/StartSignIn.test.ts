// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { StoreProvider, useStoreSelect, type Bot, type InstanceInfo } from "@/state/store";

import { ChatView } from "./ChatView";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const engine = (instanceId: string, driverKind: string, authenticated: boolean): InstanceInfo => ({
  instanceId, driverKind, displayName: instanceId, snapshot: { state: "available", authenticated, authChecked: true },
  models: { default: `${instanceId}-model`, options: [{ id: `${instanceId}-model`, label: instanceId }] },
  install: { command: {}, docsUrl: "", login: { args: ["login"] } },
});
const nova: Bot = {
  id: "nova", threadId: "thread-nova", name: "Nova", title: "", description: "", notifications: false, color: "blue",
  unread: false, busy: false, activity: "idle", modelSelection: { mode: "automatic", instanceId: "claude", model: "claude-model" }, messages: [],
};

const Chat = () => createElement(ChatView, { bot: useStoreSelect((state) => state.bots.find(({ id }) => id === nova.id)) ?? nova });

let asked: { method: string; url: string; body?: { text?: string; modelSelection?: Bot["modelSelection"] } }[] = [];
let instances: InstanceInfo[] = [];
let refuse = false;
let host: HTMLElement;
let unmount: () => Promise<void>;

const frame = (data: object, id: string) => act(async () => FakeEventSource.last?.onmessage?.({ data: JSON.stringify(data), lastEventId: id }));
const button = (text: string) => [...host.querySelectorAll<HTMLButtonElement>("[data-start-step] button, [data-start-line]")].find((each) => each.textContent?.includes(text));
const press = async (text: string) => {
  await vi.waitFor(() => expect(button(text), text).toBeDefined());
  await act(async () => button(text)?.click());
};
const said = () => asked.filter(({ url }) => url.endsWith("/messages")).map(({ body }) => body?.text);
const line = () => host.querySelector("[data-start-bar] [role=status]")?.textContent;

beforeEach(async () => {
  asked = [];
  refuse = false;
  instances = [engine("claude", "claudeAgent", false), engine("codex", "codex", true)];
  localStorage.clear();
  vi.stubGlobal("ogb", { platform: "win32" });
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    if (method !== "GET") asked.push({ method, url, body });
    if (method === "PATCH") return refuse ? Response.json({ error: "no" }, { status: 500 }) : Response.json({ bot: { ...nova, ...body } });
    if (url.startsWith("/api/bots?")) return Response.json({ bots: [nova], groups: [], computerControl: {} });
    if (url.startsWith("/api/instances")) return Response.json({ instances });
    if (url.startsWith("/api/about-you")) return Response.json({ sources: [], declined: true, startCard: "show" });
    return Response.json({ ok: true, threadId: nova.threadId });
  }));
  host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(Chat)))));
  unmount = () => act(async () => root.unmount());
  await act(async () => FakeEventSource.last?.onopen?.());
  await frame({ kind: "hello", resumed: false, cursor: "s:1" }, "s:1");
  await act(async () => { await vi.dynamicImportSettled(); });
});
afterEach(async () => {
  await unmount();
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("moves the bot to an AI that is ready, then goes on with the pressed line", async () => {
  await press("Make me something.");
  await press("ChatGPT");
  await vi.waitFor(() => expect(said()).toEqual(["Make me something."]));
  const [moved, sent] = asked.filter(({ url }) => url.startsWith("/api/bots/nova"));
  expect(moved).toMatchObject({ method: "PATCH", body: { modelSelection: { instanceId: "codex", model: "codex-model" } } });
  expect(sent?.url).toBe("/api/bots/nova/messages");
});

it("signs in for real and goes on by itself", async () => {
  await press("Make me something.");
  await press("Claude");
  expect(host.querySelector("[data-start-step] h3")?.textContent).toBe("Use your Claude plan in Wink?");
  expect(line()).toBe("Your turn: yes or no?");
  await press("Allow");
  expect(asked.at(-1)).toMatchObject({ method: "POST", url: "/api/instances/claude/sign-in" });
  expect(line()).toBe("Your turn: finish signing in");
  expect(said()).toEqual([]);
  instances = [engine("claude", "claudeAgent", true), instances[1]!];
  await frame({ kind: "instances", instances }, "s:2");
  await vi.waitFor(() => expect(said()).toEqual(["Make me something."]));
  expect(asked.some(({ method }) => method === "PATCH")).toBe(false);
});

it("leads back from a no and from a move that failed, and starts only the last pressed line", async () => {
  await press("Make me something.");
  await press("Claude");
  await press("Cancel");
  refuse = true;
  await press("ChatGPT");
  await vi.waitFor(() => expect(button("ChatGPT")?.disabled).toBe(false));
  expect(said()).toEqual([]);
  await act(async () => host.querySelector<HTMLButtonElement>("[data-start-bar] button")?.click());
  await press("Switch AI model.");
  instances = [engine("claude", "claudeAgent", true), instances[1]!];
  await frame({ kind: "instances", instances }, "s:2");
  expect(said()).toEqual([]);
});

it("clears Your turn: pick an AI after typing a first question, picking an AI, and receiving the answer", async () => {
  localStorage.setItem("omb-no-ai-yet", "true");
  instances = [engine("claude", "claudeAgent", false)];
  await frame({ kind: "instances", instances }, "s:2");
  const box = host.querySelector<HTMLTextAreaElement>("[data-orbit-composer]")!;
  await act(async () => {
    const before = box.value;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "What can you help me with?");
    (box as unknown as { _valueTracker?: { setValue: (v: string) => void } })._valueTracker?.setValue(before);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true }));
  });
  await press("Claude");
  await press("Allow");
  instances = [engine("claude", "claudeAgent", true)];
  await frame({ kind: "instances", instances }, "s:3");
  await vi.waitFor(() => expect(said()).toEqual(["What can you help me with?"]));
  await frame({
    kind: "message",
    botId: nova.id,
    threadId: nova.threadId,
    message: { id: "u1", role: "user", kind: "text", text: "What can you help me with?", at: 1 },
  }, "s:4");
  await frame({
    kind: "message",
    botId: nova.id,
    threadId: nova.threadId,
    message: { id: "b1", role: "bot", kind: "text", text: "Hello! Ready to help.", at: 2 },
  }, "s:5");
  expect(line()).not.toBe("Your turn: pick an AI");
  expect(line()).toBe("Done. What comes next?");
});

// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { findRowSelector, setFindCurrent } from "@/lib/chat-find";
import { messageVisible } from "@/lib/chat-transcript";
import { I18nProvider } from "@/lib/i18n";
import { StoreProvider, useStore, type Bot, type InstanceInfo, type Message } from "@/state/store";
import { runtimeErrorTool } from "../../server/chat-error";
import type { UsageWaitView } from "../../server/limit-wait-store";
import { ChatView } from "./ChatView";

afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

const instance: InstanceInfo = {
  instanceId: "codex", driverKind: "codex", displayName: "Codex",
  snapshot: { state: "available", authenticated: true, authChecked: true },
  models: { default: "model", options: [{ id: "model", label: "Model" }] },
};
const threadId = "thread";
const turnModel = { instanceId: instance.instanceId, model: instance.models.default };
const account = "Paper Lantern";

function history() {
  const at = Date.now();
  const resetsAt = at + 3600_000;
  const ownerDeviceId = "pc-a";
  const limit = (id: string, parentId: string, usageWait?: UsageWaitView) => ({
    id, parentId, at, role: "bot", kind: "activity",
    tool: { ...runtimeErrorTool({
      type: "runtime.error", provider: "codex", threadId, eventId: id, createdAt: new Date(at).toISOString(),
      message: "Plan limit", usageLimit: { resetsAt },
    }, () => false, ownerDeviceId), usageWait },
  } satisfies Message);
  const wait: UsageWaitView = { id: "a", ownerDeviceId, state: "finished", weekly: false, resumesAt: resetsAt + 30_000, cancelable: false };
  const first = limit("first", "ask", wait);
  const repeat = limit("repeat", "first");
  const note: Message = { id: "note", parentId: "repeat", role: "bot", kind: "note", text: "[pane abcd1234] Draft saved", at };
  const switched = { ...wait, id: "b", resumesAt: null, account };
  const last = { ...limit("last", "note", switched), turnModel };
  const ask: Message = { id: "ask", role: "user", kind: "text", text: "Check the draft", turnModel, at };
  return { ask, first, repeat, note, last, wait, switched, limit };
}

it.each(["en", "ko"] as const)("keeps one handoff and the pane note after a live patch and reload (%s)", async locale => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", class { close() {} });
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  localStorage.setItem("omb-locale", locale);
  let store: ReturnType<typeof useStore>;
  function Chat() {
    store = useStore();
    const bot = store.state.bots[0];
    return bot ? createElement(ChatView, { bot }) : null;
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const { ask, first, repeat, note, last, switched, limit } = history();
  const bot: Bot = {
    id: "bot", threadId, name: "Wink", title: "", description: "", color: "blue", cwd: "/repo",
    notifications: false, unread: false, busy: false, modelSelection: turnModel,
    messages: [ask, first, repeat, note, last], activeLeafId: last.id,
  };
  const load = (current: Bot) => act(async () => {
    store.dispatch({ type: "instances", instances: [instance] });
    store.dispatch({ type: "connected", value: true });
    store.dispatch({ type: "hydrate", bots: [current], groups: [], sidebarOrder: { sectionOrder: [], itemOrder: {} } });
  });
  const check = () => {
    expect(host.querySelectorAll("[data-usage-wait]")).toHaveLength(1);
    const status = host.querySelector('[role="status"][data-usage-wait]');
    expect(status?.querySelector("[data-handoff-provider=codex] svg")).toBeTruthy();
    expect(status?.querySelector("strong")?.textContent).toBe(account);
    expect(status?.querySelector("strong")?.title).toBe(account);
    expect(status?.textContent).toBe(locale === "en" ? "Limit reached. Switched to Paper Lantern." : "한도 도달 · Paper Lantern 계정으로 전환");
    expect(host.querySelector("[data-engine-details-body], [data-all-usage], [data-chat-notice]")).toBeNull();
    expect(host.querySelector('[data-mid="note"]')).not.toBeNull();
    expect(host.textContent).toContain(ask.text);
    expect(store.state.bots[0].messages).toEqual(bot.messages);
  };
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(Chat)))));
    const pending = { ...limit("last", "note", { ...switched, state: "dispatching", cancelable: true }), turnModel };
    await load({ ...bot, messages: [ask, first, repeat, note, pending] });
    expect(host.querySelectorAll("[data-engine-details-body]")).toHaveLength(2);
    await act(async () => store.dispatch({ type: "messagePatched", threadId, message: last }));
    check();
    await load(structuredClone(bot));
    check();
    await act(async () => store.dispatch({ type: "threadActive", threadId, activeLeafId: note.id }));
    expect(host.querySelectorAll("[data-engine-details-body]")).toHaveLength(2);
    await act(async () => store.dispatch({ type: "threadActive", threadId, activeLeafId: last.id }));
    check();
    await act(async () => store.dispatch({ type: "messageAdded", threadId, message: limit("fresh", "last") }));
    expect(host.querySelectorAll("[data-chat-notice][data-usage-wait]")).toHaveLength(1);
    expect(host.querySelectorAll("[data-orbit-transcript] [data-usage-wait]")).toHaveLength(1);
    expect(host.querySelector("[data-chat-notice] [data-engine-details-body]")?.textContent).toBeTruthy();
    await load({ ...bot, threadId: "other", messages: [ask, first, repeat, note], activeLeafId: note.id });
    expect(host.querySelectorAll("[data-engine-details-body]")).toHaveLength(2);
    expect(host.textContent).not.toContain(account);
    await load(bot);
    await act(async () => setFindCurrent({ messageId: repeat.id, query: "Plan limit" }));
    check();
    for (const row of [first, repeat]) expect(host.querySelector(findRowSelector(row.id))?.getAttribute("data-mid")).toBe(last.id);
    const signedOut = { ...last, parentId: ask.id, tool: { name: "error: Signed out", engineId: "codex", usageWait: { ...switched, signedOut: true } } };
    await load({ ...bot, messages: [ask, signedOut] });
    expect(host.querySelectorAll("[data-usage-wait]")).toHaveLength(1);
    expect(host.querySelector("[data-usage-wait]")?.textContent).toBe(locale === "en" ? "Signed out. Switched to Paper Lantern." : "로그아웃됨 · Paper Lantern 계정으로 전환");
    expect(host.querySelector("[data-usage-wait] strong")?.getAttribute("title")).toBe(account);
  } finally {
    await act(async () => setFindCurrent(null));
    await act(async () => root.unmount());
    host.remove();
  }
});

function visible(transcript: Message[]) {
  return transcript.filter(row => messageVisible(row, { transcript, showToolCalls: true })).map(row => row.id);
}

it("leaves the limits until the switch finishes on a named account", () => {
  const { first, repeat, note, switched, limit } = history();
  const unresolved: Partial<UsageWaitView>[] = [
    { state: "waiting" }, { state: "manual" }, { state: "dispatching" }, { scanning: true },
    { cancelable: true }, { resumesAt: first.at }, { account: undefined }, { ownerDeviceId: "pc-b" },
  ];
  for (const patch of unresolved) {
    const last = limit("last", "note", { ...switched, ...patch });
    expect(visible([first, repeat, note, last])).toEqual(["first", "repeat", "note", "last"]);
  }
});

it("uses the recorded plan limit across different provider wording and arrival times", () => {
  const { first, repeat, note, last } = history();
  const changed = { ...last, at: last.at + 60_000, tool: { ...last.tool, name: "error: 한도 도달" } };
  expect(visible([first, repeat, note, changed])).toEqual(["note", "last"]);
  const unlinked = [
    { ...last.tool, usageLimit: undefined },
    { ...last.tool, engineId: undefined },
    { ...last.tool, usageLimit: { resetsAt: first.at } },
    { ...last.tool, otherPc: {} },
    { ...last.tool, accountRefused: true },
  ];
  for (const tool of unlinked) {
    expect(visible([first, repeat, note, { ...last, tool }])).toEqual(["first", "repeat", "note", "last"]);
  }
});

it("does not join a different provider, device, reset, model or turn even with identical text and time", () => {
  const { repeat, note, last } = history();
  const { tool } = repeat;
  const usageLimit = tool.usageLimit!;
  const others: Message[] = [
    { ...repeat, tool: { ...tool, engineId: "other" } },
    { ...repeat, tool: { ...tool, otherPc: {} } },
    { ...repeat, tool: { ...tool, usageLimit: { ...usageLimit, ownerDeviceId: "pc-b" } } },
    { ...repeat, tool: { ...tool, usageLimit: { ...usageLimit, resetsAt: repeat.at } } },
    { ...repeat, tool: { ...tool, usageLimit: { ...usageLimit, model: true } } },
    { ...repeat, turnModel: { ...turnModel, model: "other" } },
    { ...repeat, replyTurnId: "other" },
    { ...repeat, tool: { ...tool, signIn: true } },
    { ...repeat, tool: { ...tool, accountRefused: true } },
    { ...repeat, tool: { name: tool.name, ok: false } },
  ];
  for (const other of others) expect(visible([other, note, last])).toContain(other.id);
  expect(visible([repeat, { ...note, parentId: "sibling" }, last])).toContain(repeat.id);
  for (const role of ["user", "bot"] as const) {
    expect(visible([repeat, { ...note, kind: "text", role }, last])).toEqual(["repeat", "note", "last"]);
  }
  for (const ambiguous of [{ ...usageLimit, resetsAt: null }, { ...usageLimit, model: true }]) {
    const rows = [repeat, last].map(row => ({ ...row, tool: { ...row.tool, usageLimit: ambiguous } }));
    expect(visible([rows[0], note, rows[1]])).toContain(repeat.id);
  }
});

it("preserves active waits and earlier switches while resolving only the linked repeat", () => {
  const { wait, repeat, note, last, limit } = history();
  const prior: Partial<UsageWaitView>[] = [
    { state: "manual" }, { state: "waiting" }, { state: "dispatching" }, { scanning: true },
    { cancelable: true }, { resumesAt: null }, { ownerDeviceId: "pc-b" }, { resumesAt: null, account: "Studio" },
  ];
  for (const patch of prior) {
    const first = limit("first", "ask", { ...wait, ...patch });
    expect(visible([first, repeat, note, last])).toEqual(["first", "note", "last"]);
  }
});

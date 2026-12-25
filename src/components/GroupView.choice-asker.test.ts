// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { steerRoomSend } from "../../server/room-steer.ts";
import { groupResponders } from "../../server/group-responders.ts";
import type { BotRecord, GroupRecord, Message as ServerRow } from "../../server/store.ts";
import type { ProviderInstance } from "../../server/contracts.ts";
import { StoreProvider, useStore, type Bot, type Group, type Message } from "@/state/store";

import { GroupView } from "./GroupView";

class FakeEventSource {
  static last: FakeEventSource;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const bot = (id: string, name: string, busy = false): Bot => ({
  id, threadId: `t-${id}`, name, title: "", description: "", notifications: false,
  color: "blue", unread: false, busy, activity: busy ? "working" : undefined, workingThreadId: busy ? "gt" : undefined, modelSelection: { instanceId: "inst", model: "m" }, messages: [],
});
const from = (id: string, name: string) => ({ botId: id, name, color: "blue" as const });
const line = (id: string, at: number, text = id): Message => ({ id, at, role: "user", kind: "text", text });
const long = line("u1", 10_000, "@Atlas edit the video");
const quick = line("u2", 95_000, "@Bolt quickly make me an avatar");
const slot = "room-reply-r1";
// Atlas holds the main chat since a long time, Bolt has just started beside it
const both = { busyBotId: "a", working: true, replying: [{ id: "b", since: 97_000, slot, lineId: "u2", beside: true }], mainTurn: { lineId: "u1", at: 10_000 } };
const alone = { ...both, replying: [] };
const room = (extra: Partial<Group>, messages: Message[]): Group => ({
  id: "g1", threadId: "gt", name: "Room", memberIds: ["a", "b"], defaultResponder: { kind: "everyone" }, bulletin: "",
  unread: false, createdAt: 1, setupCompletedAt: 1, busyBotId: null, messages, ...extra,
});

let store: ReturnType<typeof useStore>;
let host: HTMLDivElement;
let unmount: (() => Promise<void>) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  document.documentElement.dataset.skin = "terminal";
});

afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  delete document.documentElement.dataset.skin;
});

const frame = <T,>(value: T) => act(async () => FakeEventSource.last.onmessage?.({ data: JSON.stringify(value), lastEventId: "" }));

async function mount(groups: Group[], bots: Bot[] = [bot("a", "Atlas", true), bot("b", "Bolt", true)]) {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url) === "/api/bots?messages=200"
    ? Response.json({ bots, groups, computerControl: {} })
    : String(url).includes("/messages")
      ? new Promise<Response>(() => {})
      : Response.json({}, { status: 404 })));
  function Probe() {
    store = useStore();
    const current = store.state.groups.find((candidate) => candidate.id === store.state.selectedId);
    return current ? createElement(GroupView, { group: current }) : null;
  }
  host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(Probe)))));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await frame({ kind: "hello", resumed: false, cursor: "s:0" });
  await frame({ kind: "instances", instances: [{
    instanceId: "inst", driverKind: "codex", displayName: "Engine", snapshot: { state: "available" },
    models: { default: "m", options: [{ id: "m", label: "Model" }] },
  }] });
  await act(async () => store.dispatch({ type: "select", id: "g1" }));
}

it("selecting Birch's numbered option should never send the choice to the video editor", async () => {
  const choice: Message = { id: "b1", at: 99_000, role: "bot", kind: "text", from: from("b", "Birch"), turnLineId: "u2",
    roomReplyId: "r1", turnEnd: true, text: "Which style do you want?\n\n1. Round\n2. Square" };
  const members = [bot("a", "Atlas", true), bot("b", "Birch")];
  const data = room(alone, [long, { ...quick, text: "@Birch draw an avatar" }, choice]);
  await mount([data], members);
  const pick = [...host.querySelectorAll("button")].find(button => button.textContent?.includes("Round"))!;
  expect(pick).toBeDefined();
  // A disabled choice cannot interrupt the other bot on the old client.
  if (pick.disabled) return;
  await act(async () => pick.click());
  const request = vi.mocked(fetch).mock.calls.find(([path, opts]) => String(path).endsWith("/groups/g1/messages") && opts?.method === "POST");
  expect(request).toBeDefined();
  const sent = JSON.parse(String(request![1]!.body));
  expect(sent.text).toContain("Round");
  // the same group as the server holds it
  const { rows, current, roster }: { rows: ServerRow[]; current: GroupRecord; roster: BotRecord[] } = JSON.parse(JSON.stringify({ rows: data.messages, current: data, roster: members }));
  const reply = rows.find(row => row.id === sent.replyToId);
  const deliveries: string[] = [];
  const steered = await steerRoomSend({
    store: {
      group: () => current, bot: id => roster.find(b => b.id === id) ?? null, activePath: () => rows, groupTaskByThread: () => undefined,
      appendMessage: (_, row) => ({ ...row, id: "selection", at: 100_000 }),
    },
    instanceForBot: (asked): ProviderInstance => Object.assign(JSON.parse("{}"), { adapter: { capabilities: { queueing: true }, steer: async () => { deliveries.push(asked.id); return true; } } }),
    userName: () => "User",
  }, current, sent.text, reply, sent.sendId, sent.cardId, undefined, sent.actedAt, sent.waited, sent.sendSeq, sent.sentAfterId, sent.mentionIds);
  if (!steered) deliveries.push(...groupResponders(current, sent.text, roster, current.defaultResponder, reply, sent.mentionIds).map(b => b.id));
  expect(deliveries).toEqual(["b"]);
});

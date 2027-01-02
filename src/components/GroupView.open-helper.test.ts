// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import App from "../App";
import { closeShow } from "../lib/show-pane";
import { PHONE_QUERY } from "../lib/phone-swipe";
import { forgetJoinedRoom, type JoinedRoomDetail } from "@/lib/joined-rooms";
import { joinedSelection } from "@/lib/team-rooms";
import { JoinedRoomView } from "./JoinedRoomView";
import { activeMemberWorkers } from "./MemberWorkers";
import { PeoplePage, useSharedWorkers } from "./WorkerRows";
import { StoreProvider, type Bot, type Group, type useStore } from "../state/store";

const store = vi.hoisted(() => {
  vi.stubGlobal("fetch", () => new Promise<Response>(() => {}));
  vi.stubGlobal("EventSource", class { close() {} });
  return { dispatch: null as ReturnType<typeof useStore>["dispatch"] | null };
});

vi.mock("../state/store", async (load) => {
  const actual = await load<typeof import("../state/store")>();
  return {
    ...actual,
    useStore: () => {
      const current = actual.useStore();
      store.dispatch = current.dispatch;
      return current;
    },
  };
});

const sessionId = "00000042-0aaa-4bbb-8ccc-0123456789ab";
const label = "Review | Claude | high";
const bots: Bot[] = ["one", "two"].map(id => ({
  id, name: id, threadId: "thread-" + id, color: "blue", title: "", description: "", notifications: true, unread: false,
  modelSelection: { instanceId: "claude", model: "opus" }, messages: [],
}));
const group: Group = {
  id: "local", name: "Local", memberIds: ["one", "two"], threadId: "local-thread",
  defaultResponder: { kind: "member", botId: "one" }, bulletin: "", unread: false, createdAt: 1, setupSkippedAt: 1,
  messages: [{
    id: "launch", role: "bot", kind: "launch", at: 1, from: { botId: "one", name: "one", color: "blue" },
    text: `Launched ${label}\nLabel: ${label}\nSession: ${sessionId}`, workerActivity: { open: true, state: "working", at: 1 },
  }],
};

const find = (selector: string) => vi.waitFor(() => {
  const item = document.querySelector<HTMLElement>(selector);
  if (!item) throw new Error("Missing " + selector);
  return item;
});

it.each([false, true])("opens my running helper's terminal from its row in Members, on the phone: %s", async phone => {
  localStorage.setItem("omb-onboarding-done", "true");
  localStorage.setItem("omb-locale", "en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: phone && (query === PHONE_QUERY || query === "(pointer: coarse)") || query === "(prefers-reduced-motion: reduce)",
    media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  }));
  vi.stubGlobal("fetch", async (path: string) => {
    if (path === "/api/joined/rooms") return Response.json({ rooms: [] });
    if (path.includes("/terminal")) {
      return Response.json({ sessionId, screenText: "Review output", generation: 1, panes: [{ main: false, label, sessionId }] });
    }
    return new Promise<Response>(() => {});
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(App)));
    await act(async () => {
      store.dispatch!({ type: "instances", instances: [{ instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available", authenticated: true }, models: { default: "opus", options: [{ id: "opus", label: "Opus" }] } }] } as never);
      store.dispatch!({ type: "connected", value: true });
      store.dispatch!({ type: "configStatus", config: { features: {}, profile: { name: "Tester" } } } as never);
      store.dispatch!({ type: "hydrate", bots, groups: [group], botsUnreadable: false, computerControl: {}, sidebarOrder: { sectionOrder: [], itemOrder: {} } } as never);
    });
    await act(async () => {
      store.dispatch!({ type: "setTerminalPanes", panes: { one: [label] }, threads: { [group.threadId]: [{ label, sessionId, botId: "one" }] } });
      store.dispatch!({ type: "select", id: group.id });
    });
    const header = await find("main [data-show-pane-button]");
    await act(async () => header.click());
    const row = await find(`[data-people-list] [data-member-worker="${sessionId}"]`);
    expect(row.getAttribute("data-worker-session")).toBe(sessionId);
    expect(row.textContent).toContain("Review");
    const action = row.querySelector<HTMLElement>("button,[role=button],a");
    await act(async () => (action ?? row).click());
    expect(action, "Local live helper has no control to open its terminal").not.toBeNull();
    await vi.waitFor(() => expect(document.querySelector("pre.orbit-remote-terminal")?.textContent).toContain("Review output"));
  } finally {
    await act(async () => { closeShow(); root.unmount(); });
    host.remove();
    localStorage.clear();
  }
});

const me = { id: "mina", name: "Mina" };
const helper = { nick: "Review", botId: "shared", pc: "Desk", state: "working", at: 1 } as const;
const room: JoinedRoomDetail = {
  roomId: "r1", status: "joined", link: "live", me, entries: [], online: [me.id],
  myBots: [{ id: "shared", botId: "local" }],
  state: {
    roomName: "Design", host: "Ben", people: [me],
    bots: [{ id: "other", name: "Dove", color: "blue" }],
    teamBots: [{ id: "shared", name: "Jay", color: "blue", owner: me.id }],
  },
  helpers: [
    { ...helper, id: "first", sessionId: "pane-a" },
    { ...helper, id: "second", state: "queued", after: "first" },
    { ...helper, id: "third", sessionId: "pane-b" },
    { ...helper, id: "custom", nick: undefined, sessionId: "pane-c" },
    { ...helper, id: "theirs", botId: "other" },
  ],
};

it("opens only the joined helper's own pane, even with a duplicate label or no nickname", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", class { close() {} });
  vi.stubGlobal("fetch", async (path: string) => path === "/api/joined/rooms/r1" ? Response.json({ room }) : new Promise<Response>(() => {}));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const open = vi.fn();
  function Members() {
    const source = useSharedWorkers(joinedSelection(room.roomId));
    const roster = source?.readRoster?.();
    return roster ? createElement(PeoplePage, { roster, workers: activeMemberWorkers(source), maximized: false }) : null;
  }
  const tap = async (id: string) => {
    const row = host.querySelector<HTMLElement>(`[data-people-list] [data-group-job="helper:${id}"]`)!;
    await act(async () => row.click());
  };
  try {
    await act(async () => root.render(createElement(StoreProvider, null,
      createElement(JoinedRoomView, { roomId: room.roomId, onOpenTerminalPane: open }), createElement(Members))));
    const panes = [
      { botId: "local", sessionId: "pane-a", label: "Review" },
      { botId: "local", sessionId: "pane-c", label: "Notes" },
    ];
    await act(async () => store.dispatch!({ type: "setTerminalPanes", panes: {}, threads: { task: panes } }));
    await vi.waitFor(() => expect(host.querySelectorAll("[data-people-list] [data-group-job]")).toHaveLength(5));
    await tap("second");
    await tap("third");
    await tap("theirs");
    expect(open).not.toHaveBeenCalled();
    const both = [...panes, { botId: "local", sessionId: "pane-b", label: "Review" }];
    await act(async () => store.dispatch!({ type: "setTerminalPanes", panes: {}, threads: { task: both } }));
    await tap("first");
    await tap("third");
    await tap("custom");
    expect(open.mock.calls).toEqual([["local", "pane-a"], ["local", "pane-b"], ["local", "pane-c"]]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    forgetJoinedRoom(room.roomId);
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});

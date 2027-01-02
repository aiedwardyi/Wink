// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PHONE_QUERY } from "@/lib/phone-swipe";
import { closeAllTabs, closeShow, showMedia, showPane, showWorkers } from "@/lib/show-pane";
import * as questions from "../shared/open-question";
import * as groupJobs from "@/lib/group-jobs";
import * as paneTabs from "./components/PaneTabs";
import * as workerRows from "./components/WorkerRows";
import type { useStore } from "@/state/store";
import type { Group, Message } from "@/state/store-types";
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { onTestFinished } from "vitest";
import { configureRoomDoor, type RoomDoorDeps } from "../server/rooms/door.ts";
import { onDoorStreamsChanged, onlinePeople, openDoorStream, setTeamBotsWorking, teamBotsWorking } from "../server/rooms/door-streams.ts";
import { GuestClient } from "../server/rooms/guest-client.ts";
import { saveJoined } from "../server/rooms/joined.ts";
import { expectBehavior, fragile } from "../server/testing/fragile.ts";

const store = vi.hoisted(() => ({ dispatch: null as ReturnType<typeof useStore>["dispatch"] | null, selectedId: "", groups: [] as Group[] }));
const renderPeople = vi.hoisted(() => vi.fn());
vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return { ...actual, useStore: () => {
    const value = actual.useStore();
    store.dispatch = value.dispatch;
    store.selectedId = value.state.selectedId;
    store.groups = value.state.groups;
    return value;
  } };
});
vi.mock("./components/WorkerRows", async (importOriginal) => {
  const actual = await importOriginal<typeof workerRows>();
  const { createElement, memo } = await import("react");
  return { ...actual, PeoplePage: memo(function PeoplePage(props: ComponentProps<typeof actual.PeoplePage>) {
    renderPeople();
    return createElement(actual.PeoplePage, props);
  }) };
});

import App from "./App";
import { endSelectMode } from "./components/MessageMenu";

const CODE = `wkr1:edward-pc.tail1234.ts.net:inv_mina.wki_${"A".repeat(43)}`;

class FakeEventSource {
  static all: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor(readonly url: string) {
    FakeEventSource.all.push(this);
  }
}

type Call = { path: string; method: string; body: unknown };
type Answer = Response | Promise<Response> | undefined;

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const nova = { id: "nova", threadId: "nova-thread", name: "Nova", modelSelection: { instanceId: "claude", model: "default" }, messages: [] };

const line = (id: string, author: { kind: "host" | "person"; id: string; name: string }, text: string, roomFiles: Message["roomFiles"] = []): Message =>
  ({ id, role: "user", kind: "text", text, at: Date.UTC(2026, 10, 11, 9, 0), author, roomEntryId: `e-${id}`, roomFiles });

const teamRoom = (people: Array<{ id: string; name: string }> = [], messages: Message[] = []) =>
  ({ id: "g1", threadId: "g1-thread", name: "Design team", memberIds: [], defaultResponder: { kind: "everyone" }, bulletin: "", messages, hosted: { roomId: "r1" }, room: { name: "Design team", people } }) as unknown as Group;

const joinedView = (status: "joined" | "removed" | "left", link: "connecting" | "live" | "offline" | null) => ({
  roomId: "r9",
  status,
  link,
  me: { id: "p-mina", name: "Mina" },
  state: { roomName: "Design team", host: "Edward", people: [{ id: "p-mina", name: "Mina" }] },
});

const joinedEntries = [
  { seq: 1, id: "j1", at: Date.UTC(2026, 10, 11, 9, 0), author: { kind: "host", id: "host", name: "Edward" }, text: "Welcome", files: [{ id: "F".repeat(24), name: "map.png", type: "image/png", bytes: 2048, sha256: "a" }] },
  { seq: 2, id: "j2", at: Date.UTC(2026, 10, 11, 9, 1), author: { kind: "person", id: "p-mina", name: "Mina" }, text: "Thanks", files: [{ id: "G".repeat(24), name: "notes.pdf", type: "application/pdf", bytes: 4096, sha256: "b" }] },
];

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let calls: Call[] = [];

async function boot({ groups = [], route = () => undefined, locale = "en" }: {
  groups?: Group[];
  route?: (call: Call, init?: RequestInit) => Answer;
  locale?: "en" | "ko";
}) {
  localStorage.setItem("omb-onboarding-done", "true");
  localStorage.setItem("omb-locale", locale);
  calls = [];
  FakeEventSource.all = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn((path: string, init?: RequestInit) => {
    const call = { path, method: init?.method ?? "GET", body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body };
    calls.push(call);
    return route(call, init) ?? new Promise<Response>(() => {});
  }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(createElement(App)));
  await act(async () => {
    store.dispatch!({ type: "instances", instances: [{
      instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
      snapshot: { state: "available" }, models: { default: "default", options: [] },
    }] } as never);
    store.dispatch!({ type: "connected", value: true });
    store.dispatch!({ type: "configStatus", config: { features: {} } as never });
    store.dispatch!({ type: "hydrate", bots: [nova], groups, botsUnreadable: false, computerControl: {}, sidebarOrder: { sectionOrder: [], itemOrder: {} } } as never);
  });
}

const $ = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((each) => each.getAttribute("aria-label") === label || each.textContent?.trim() === label);
const found = <T,>(get: () => T | null | undefined) => vi.waitFor(() => {
  const value = get();
  if (!value) throw new Error("not on screen yet");
  return value;
});
// the sidebar folds for Room details, and happy-dom reports a canceled fold as unhandled
async function openDetails(name = "Design team, Open group details") {
  const matchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((query) => query === "(prefers-reduced-motion: reduce)" ? { matches: true } as MediaQueryList : matchMedia(query));
  await click(button(name)!);
  return found(() => $("aside[data-room-details]"));
}
async function click(target: Element | null | undefined) {
  expect(target, "control on screen").toBeTruthy();
  await act(async () => { (target as HTMLElement).click(); });
}

async function type(target: HTMLInputElement | HTMLTextAreaElement | null, value: string) {
  expect(target, "field on screen").toBeTruthy();
  await act(async () => {
    if (!target) return;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(target), "value")!.set!.call(target, value);
    target.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function paste(target: HTMLInputElement | null, text: string) {
  expect(target, "field on screen").toBeTruthy();
  await act(async () => {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { files: [], getData: () => text } });
    target!.dispatchEvent(event);
  });
}

async function enter(target: Element | null) {
  expect(target, "field on screen").toBeTruthy();
  await act(async () => {
    target!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true }));
  });
}

async function openPlus() {
  await click(button("New or share") ?? button("새로 만들기 또는 공유"));
}

const joinedSource = () => FakeEventSource.all.at(-1);
const sendFrame = (frame: unknown) => act(async () => joinedSource()!.onmessage?.({ data: JSON.stringify(frame), lastEventId: "" }));

async function joinedFrame(roomId: string) {
  await act(async () => joinedSource()!.onmessage?.({ data: JSON.stringify({ kind: "joined", hosted: true, roomId }), lastEventId: `${Date.now()}` }));
}

const asked = (method: string, path: string) => calls.filter((call) => call.method === method && call.path === path);

afterEach(async () => {
  vi.useRealTimers();
  if (root) await act(async () => root!.unmount());
  closeShow();
  endSelectMode();
  host?.remove();
  root = null;
  host = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  store.dispatch = null;
  store.groups = [];
});

fragile("G3 a group lists a live helper launched in a member's chat", async () => {
  const label = "REVIEW | Opus 5.5 | high";
  const from = { botId: nova.id, name: nova.name, color: "blue" } as const;
  const launch: Message = {
    id: "review", role: "bot", kind: "launch", at: Date.now(), from,
    text: `Launched ${label}\nLabel: ${label}\nSession: 33333333-0000-4000-8000-000000000003`,
  };
  const group = { ...teamRoom(), memberIds: [nova.id], setupCompletedAt: 1 };
  const bot = { ...nova, messages: [launch] };
  await boot({ groups: [group], route: (call) => {
    if (call.path === "/api/bots?messages=200") return reply({ bots: [bot], groups: [group] });
    if (call.path === "/api/terminal/pane-counts") return reply({ panes: { [bot.id]: [label] } });
    return undefined;
  } });
  await sendFrame({ kind: "hello", resumed: false, cursor: "c0" });
  await act(async () => store.dispatch!({ type: "select", id: bot.id }));
  await vi.waitFor(() => expect($("[data-worker-run]")?.textContent).toContain("REVIEW"));
  await act(async () => store.dispatch!({ type: "select", id: group.id }));
  expect(store.selectedId).toBe(group.id);
  await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyW", altKey: true, bubbles: true, cancelable: true })));
  await vi.waitFor(() => expect($("[data-worker-list] h2")?.textContent).toContain(group.name));
  const groupList = $("[data-worker-list]")!;
  expectBehavior("G3", [...groupList.querySelectorAll("li")].filter((item) => item.textContent?.includes("REVIEW")).length, 1, 0);
});

async function mountHost(messages: Message[] = [], hasMore = false, threadId?: string) {
  const groups = [{ ...teamRoom([], messages), ...(threadId ? { threadId } : {}), memberIds: [nova.id], setupCompletedAt: 1, hasMore }];
  await boot({ groups, route: (call) => call.path === "/api/bots?messages=200" ? reply({ bots: [nova], groups }) : undefined });
  await sendFrame({ kind: "hello", resumed: false, cursor: "c0" });
  await act(async () => store.dispatch!({ type: "select", id: "g1" }));
  return groups[0].threadId;
}

it.each([160, 5000])("defers host approval scans until a pane reads the %i messages", async (size) => {
  const threadId = await mountHost();

  const author = { kind: "host", id: "host", name: "Host" } as const;
  const rest = Array.from({ length: size - 1 }, (_, i) => line(`msg-${i}`, author, "Check"));
  const from = { botId: nova.id, name: nova.name, color: "blue" } as const;
  const card = { requestId: "req", tool: "Read", title: "Approval", subtitle: "Review", options: ["Allow", "Deny"] };
  const approval: Message = { id: "approval", role: "bot", kind: "options", at: rest[0].at, from, card };
  const pending = [approval, ...rest];
  const answered = [{ ...approval, card: { ...card, answered: "Allow" } }, ...rest];
  const patch = (messages: Message[]) => sendFrame({ kind: "group", group: { id: "g1", busyBotId: nova.id, working: true, messages } });
  const history = vi.spyOn(groupJobs, "hostJobLines");
  const checks = vi.spyOn(questions, "isOpenRequest");
  const pastFirst = () => checks.mock.calls.filter(([row]) => row.id !== approval.id).length;
  await patch([{ ...approval, from: undefined }, ...rest]);
  expect($(`[data-mid=msg-${size - 2}]`)).not.toBeNull();
  expect(store.groups.find(group => group.id === "g1")?.messages).toHaveLength(size);
  expect($("[data-worker-list], [data-people-list]")).toBeNull();
  expect(pastFirst()).toBe(0);
  await patch(answered);
  checks.mockClear();
  await patch(pending);
  expect(pastFirst()).toBe(0);
  expect(history).not.toHaveBeenCalled();

  await act(async () => showWorkers(threadId));
  await act(async () => { await vi.dynamicImportSettled(); });
  await click($("[data-pane-activity] > [role=tab]"));
  const jobs = () => [...document.querySelectorAll("[data-activity-row]")].map(row => row.getAttribute("data-job-state"));
  expect(jobs()).toEqual(["waiting"]);
  expect(pastFirst()).toBe(size - 1);
  await click($("[data-pane-people] > [role=tab]"));
  const list = $("[data-people-list]")!;
  const status = () => botSign(list.querySelector("[data-member=bot]"));
  expect(status()).toBe("Needs someone");
  expect(pastFirst()).toBe(size - 1);
  await patch(answered);
  expect(status()).toBe("Working");
  await click($("[data-pane-activity] > [role=tab]"));
  expect(jobs()).toEqual(["working"]);
  await click($("[data-pane-people] > [role=tab]"));
  const reopened = $("[data-people-list]")!;
  await patch(pending);
  await patch(pending);
  checks.mockClear();
  await sendFrame({ kind: "group", group: { id: "g1", busyBotId: nova.id, working: true } });
  expect(pastFirst()).toBe(0);
  expect(botSign(reopened.querySelector("[data-member=bot]"))).toBe("Needs someone");
  expect($("[data-people-list]")).toBe(reopened);
  await click($("[data-pane-activity] > [role=tab]"));
  expect(jobs()).toEqual(["waiting"]);
});

it("keeps the current host question through a late cancellation, stale page and duplicate frames", async () => {
  const author = { kind: "host", id: "host", name: "Host" } as const;
  const old = line("old", author, "Earlier task");
  const ask = line("current", author, "Current task");
  const from = { botId: nova.id, name: nova.name, color: "blue" } as const;
  const answer: Message = { id: "reply", role: "bot", kind: "text", at: ask.at + 1, from, text: "Confirm?", turnLineId: ask.id, roomEntryId: "e-reply" };
  const card = { askUser: true as const, title: "Question", subtitle: "Confirm?", options: ["Yes", "No"] };
  const question: Message = { id: "question", role: "bot", kind: "options", at: ask.at + 2, from, card };
  const cancel: Message = { ...answer, id: "stop", at: ask.at + 3, roomEntryId: "e-stop", turnLineId: old.id, askEnd: "cancelled", text: "Stopped" };
  const threadId = await mountHost([ask, answer, question], true, "host-question-thread");
  await sendFrame({ kind: "message", threadId, message: cancel });
  const page = (message: Message) => act(async () => store.dispatch!({ type: "olderMessages", threadId, before: ask.id, messages: [message], hasMore: false }));
  const ids = () => store.groups.find(group => group.threadId === threadId)?.messages.map(message => message.id);
  await page(old);
  expect(ids()).toEqual(["old", "current", "reply", "question", "stop"]);
  await act(async () => showPane(threadId));
  await act(async () => { await vi.dynamicImportSettled(); });
  await click($("[data-pane-people] > [role=tab]"));
  expect($("[data-worker-list]")).toBeNull();
  const list = $("[data-people-list]")!;
  const waiting = () => list.querySelector("[data-worker-state=waiting]");
  expect(waiting()).not.toBeNull();
  const update = (dismissed: boolean) => sendFrame({ kind: "message.patch", threadId, message: { ...question, card: { ...card, dismissed } } });
  await update(true);
  expect(waiting()).toBeNull();
  await update(false);
  expect(waiting()).not.toBeNull();
  expect($("[data-people-list]")).toBe(list);

  await click($("[data-pane-activity] > [role=tab]"));
  const activeRows = () => [...document.querySelectorAll<HTMLElement>("[data-activity-row]")]
    .filter(row => !["done", "failed", "cancelled"].includes(row.dataset.jobState ?? ""))
    .map(row => [row.dataset.activityRow, row.dataset.jobState]);
  const helperRows = () => [...document.querySelectorAll<HTMLElement>("[data-people-list] [data-group-job]")].map(row => [row.dataset.groupJob, row.dataset.jobState]);
  const current = ["reply", "waiting"];
  expect(activeRows()).toEqual([current]);
  await page(line("stale", author, "Late page"));
  expect(ids()).toEqual(["old", "current", "reply", "question", "stop"]);
  const stale = { id: "task", botId: nova.id, pc: "Home", state: "working", at: 10 };
  const done = { ...stale, state: "done", at: 20 };
  const frame = { kind: "group", group: { id: "g1", helpers: [done, stale, done] } };
  await sendFrame(frame);
  await sendFrame(frame);
  expect(activeRows()).toEqual([current]);
  await act(async () => showWorkers(threadId));
  // Finished helpers leave Members, and a replayed older working receipt cannot reopen them.
  expect(helperRows()).toEqual([]);
  await update(true);
  expect(helperRows()).toEqual([]);
  await click($("[data-pane-activity] > [role=tab]"));
  expect(activeRows()).toEqual([]);
});

describe.each(["group", "joined"] as const)("%s room pane history", (side) => {
  it("leaves activity history unread with Members visible", async () => {
    const history = vi.spyOn(groupJobs, side === "group" ? "hostJobLines" : "joinedJobLines");
    const roster = vi.spyOn(workerRows, "buildPeopleRoster");
    const source = vi.spyOn(workerRows, "useSharedWorkers");
    const workers = vi.spyOn(workerRows, "WorkerPage");
    const tabs = vi.spyOn(paneTabs, "PaneTabs");
    const author = { kind: "host", id: "host", name: "Ada" } as const;
    const messages = Array.from({ length: 160 }, (_, i) => line(`msg-${i}`, author, `Message ${i}`));
    let entries = messages.map((message, i) => ({ seq: i + 1, id: message.id, at: message.at, author, text: message.text, files: [] }));
    const view = { ...joinedView("joined", "live"), working: [], myBots: [], online: [] };
    const groups = [{ ...teamRoom([], messages), hosted: undefined, room: undefined, memberIds: ["nova"] }];
    await boot({
      groups,
      route: (call) => {
        if (call.path === "/api/bots?messages=200") return reply({ bots: [nova], groups });
        if (call.path === "/api/joined/rooms") return reply({ rooms: [view] });
        if (call.path === "/api/joined/rooms/r9") return reply({ room: { ...view, entries } });
        return undefined;
      },
    });
    await sendFrame({ kind: "hello", resumed: false, cursor: "c0" });
    await act(async () => store.dispatch!({ type: "select", id: side === "group" ? "g1" : "joined:r9" }));
    await found(() => $("[data-mid=msg-159]"));
    const key = () => window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyW", altKey: true, bubbles: true, cancelable: true }));
    await act(async () => { key(); });
    await found(() => $("[data-people-list]"));

    const counts = () => [history.mock.calls.length, history.mock.calls.reduce((sum, [rows]) => sum + rows.length, 0)];
    const initialSource = source.mock.results.at(-1)?.value;
    expect(initialSource).toBeDefined();
    history.mockClear();
    roster.mockClear();
    renderPeople.mockClear();
    source.mockClear();
    workers.mockClear();
    tabs.mockClear();
    for (let i = 0; i < 8; i++) {
      await sendFrame({ kind: "task.packet", threadId: "g1-thread", packet: { goal: `Task ${i}` } });
      expect(store.groups.find(group => group.id === "g1")?.taskState?.goal).toBe(`Task ${i}`);
    }
    const packets = counts();
    const renders = { workers: workers.mock.calls.length, tabs: tabs.mock.calls.length };
    const publications = new Set(source.mock.results.map(({ value }) => value).filter(value => value && value !== initialSource)).size;
    history.mockClear();
    for (let i = 0; i < 8; i++) {
      const note = line(`note-${i}`, author, `Worker note ${i}`);
      if (side === "group") {
        await sendFrame({ kind: "message", threadId: "g1-thread", message: { ...note, role: "bot", kind: "note" } });
      } else {
        entries = [...entries, { seq: entries.length + 1, id: note.id, at: note.at, author, text: note.text, files: [] }];
        await joinedFrame("r9");
        await found(() => $(`[data-mid=${note.id}]`));
      }
    }
    expect({ packets, notes: counts() }).toEqual({ packets: [0, 0], notes: [0, 0] });
    // a pane that compares its props draws no tabs at all, one that does not draws them once per packet
    if (side === "joined") {
      expect({ publications, workers: renders.workers }).toEqual({ publications: 0, workers: 0 });
      expect(renders.tabs).toBeLessThanOrEqual(8);
    }
    expect(roster).not.toHaveBeenCalled();
    expect(renderPeople).not.toHaveBeenCalled();
  });
});

/** What a Members row says at its end, a working one without its time. */
const botSign = (row: Element | null | undefined) => row?.querySelector<HTMLElement>("[data-worker-state]")?.title.split(" since ")[0] ?? "";
const peopleBots = () => [...document.querySelectorAll("[data-people-list] [data-member=bot]")].map(row => [row.querySelector(".font-medium")?.textContent, Boolean(row.textContent?.includes("Lead"))]);

it.each(["host", "joined"])("keeps open %s People in sync with Workers across duplicate status IDs", async side => {
  const owner = { id: "owner", name: "Member" };
  const teamBots = ["one", "two"].map(id => ({ id, name: id, color: "blue", owner: owner.id }));
  const room = { name: "Group", people: [owner], joins: [], teamBots, online: [owner.id] };
  const groups = [{ ...teamRoom(), memberIds: [nova.id], room }];
  const view = joinedView("joined", "live");
  const state = { ...view.state, people: [...view.state.people, owner], bots: [nova], teamBots };
  let working: { id: string; since: number }[] = [];
  await boot({ groups, route: call => {
    if (call.path === "/api/bots?messages=200") return reply({ bots: [nova], groups });
    if (call.path === "/api/joined/rooms") return reply({ rooms: [{ ...view, state }] });
    if (call.path === "/api/joined/rooms/r9") return reply({ room: { ...view, state, online: room.online, working, entries: [] } });
    return undefined;
  } });
  await sendFrame({ kind: "hello", resumed: false, cursor: "c0" });
  await act(async () => store.dispatch!({ type: "select", id: side === "host" ? "g1" : "joined:r9" }));
  await import("./components/ShowPane");
  await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyW", altKey: true, bubbles: true, cancelable: true })));
  await click($("[data-pane-people] > [role=tab]"));
  let people = $("[data-people-list]")!;

  async function frame(ids: string[], changed: boolean) {
    renderPeople.mockClear();
    working = ids.map(id => ({ id, since: 1 }));
    if (side === "host") await sendFrame({ kind: "group", group: { id: "g1", room: { ...room, working } } });
    else await joinedFrame("r9");

    expect($("[data-people-list]")).toBe(people);
    const labels = [...people.querySelectorAll("[data-member=bot]")].map(row => [
      row.querySelector(".font-medium")?.textContent, botSign(row),
    ]);
    expect(labels).toEqual([nova, ...teamBots].map(bot => [bot.name, ids.includes(bot.id) ? "Working" : ""]));
    if (!changed) expect(renderPeople).not.toHaveBeenCalled();
  }

  await frame(["one", "one"], true);
  await frame(["one", "two"], true);
  await frame(["one", "two"], false);
  await click($("[data-pane-activity] > [role=tab]"));
  expect([...document.querySelectorAll("[data-activity-row]")].map(row => [row.getAttribute("data-activity-row"), row.getAttribute("data-job-state")]))
    .toEqual([["live:one", "working"], ["live:two", "working"]]);
  await click($("[data-pane-people] > [role=tab]"));
  people = $("[data-people-list]")!;
  renderPeople.mockClear();
  working = ["two", "one"].map(id => ({ id, since: 1 }));
  if (side === "host") await sendFrame({ kind: "group", group: { id: "g1", room: { ...room, working } } });
  else await joinedFrame("r9");
  expect($("[data-people-list]")).toBe(people);
  expect(renderPeople).not.toHaveBeenCalled();
  await frame(["one", "two", "one"], false);
  await frame(["two", "two"], true);
  await frame(["two"], false);
  await frame([], true);
});

it("updates local People in place as members and the Lead change", async () => {
  const scout = { ...nova, id: "scout", threadId: "scout-thread", name: "Scout" };
  const extra = { ...nova, id: "extra", threadId: "extra-thread", name: "Extra" };
  const archive = { ...nova, id: "archive", threadId: "archive-thread", name: "Archive", hidden: true };
  const group: Group = { ...teamRoom(), hosted: undefined, room: undefined, memberIds: ["scout", "nova", "archive"], defaultResponder: { kind: "member", botId: "nova" } };
  await boot({ groups: [group], route: call => call.path === "/api/bots?messages=200" ? reply({ bots: [nova, scout, extra, archive], groups: [group] }) : undefined });
  await sendFrame({ kind: "hello", resumed: false, cursor: "c0" });
  await act(async () => store.dispatch!({ type: "select", id: "g1" }));
  await click(await found(() => $("main [data-show-pane-button]")));
  await click(await found(() => $("[data-pane-people] > [role=tab]")));
  expect(peopleBots()).toEqual([["Nova", true], ["Scout", false], ["Archive", false]]);

  const expanded = { ...group, memberIds: [...group.memberIds, "extra"] };
  await sendFrame({ kind: "group", group: expanded });
  expect(peopleBots()).toEqual([["Nova", true], ["Scout", false], ["Archive", false], ["Extra", false]]);

  await sendFrame({ kind: "group", group: { ...expanded, defaultResponder: { kind: "member", botId: "scout" } } });
  expect(peopleBots()).toEqual([["Scout", true], ["Nova", false], ["Archive", false], ["Extra", false]]);

  await sendFrame({ kind: "bot", bot: { ...scout, hidden: true } });
  expect(peopleBots()).toContainEqual(["Scout", true]);
  await sendFrame({ kind: "group", group: { ...group, memberIds: ["scout", "archive", "extra"], defaultResponder: { kind: "member", botId: "extra" } } });
  expect(peopleBots()).toEqual([["Extra", true], ["Scout", false], ["Archive", false]]);
});

it("updates joined People in place when the host replaces the Lead", async () => {
  const first = { id: "first", name: "First", color: "blue" };
  const captain = { id: "captain", name: "Captain", color: "pink" };
  const extra = { id: "extra", name: "Extra", color: "green" };
  const summary = joinedView("joined", "live");
  let state = { ...summary.state, bots: [first, captain], teamBots: [], answers: { kind: "member", botId: "captain" } };
  let entries: typeof joinedEntries = [];
  await boot({ route: call => {
    if (call.path === "/api/joined/rooms") return reply({ rooms: [{ ...summary, state }] });
    if (call.path === "/api/joined/rooms/r9") return reply({ room: { ...summary, state, entries } });
    return undefined;
  } });
  await act(async () => store.dispatch!({ type: "select", id: "joined:r9" }));
  await click(await found(() => $("main [data-show-pane-button]")));
  await click(await found(() => $("[data-pane-people] > [role=tab]")));
  expect(peopleBots()).toEqual([["Captain", true], ["First", false]]);

  state = { ...state, bots: [first, extra], answers: { kind: "member", botId: "extra" } };
  entries = joinedEntries;
  await joinedFrame("r9");
  await found(() => $("[data-mid=j2]"));
  expect(peopleBots()).toEqual([["Extra", true], ["First", false]]);
});

it("shows unreachable bots in joined People and keeps their status current while open", async () => {
  let link: "live" | "offline" = "live";
  let online = ["p-mina", "p-ben"];
  let waiting: string[] = [];
  let active = true;
  const summary = joinedView("joined", "live");
  const state = {
    ...summary.state,
    host: "Ada",
    people: [...summary.state.people, { id: "p-ben", name: "Ben" }],
    bots: [{ id: "captain", name: "Captain", color: "blue" }],
    teamBots: [{ id: "scout", name: "Scout", color: "pink", owner: "p-ben" }, { id: "local", name: "Local", color: "green", owner: "p-mina" }],
  };
  const myBots = [{ id: "local", botId: "nova", working: true }];
  await boot({ route: call => {
    if (call.path === "/api/joined/rooms") return reply({ rooms: [{ ...summary, link, state }] });
    if (call.path === "/api/joined/rooms/r9") return reply({ room: { ...summary, link, state, online, myBots, waiting, entries: [], working: link === "live" && active ? [{ id: "captain" }, { id: "scout" }] : [] } });
    return undefined;
  } });
  await act(async () => store.dispatch!({ type: "select", id: "joined:r9" }));
  await click(await found(() => $("main [data-show-pane-button]")));
  await click(await found(() => $("[data-pane-activity] > [role=tab]")));
  expect($('[data-activity-row="live:captain"]')?.textContent).toContain("Captain is working");

  link = "offline";
  await joinedFrame("r9");
  await vi.waitFor(() => expect($("main [role=status]")?.textContent).toBe("Unavailable. Ada is offline."));
  await click(await found(() => $("[data-pane-people] > [role=tab]")));
  const statuses = () => [...document.querySelectorAll("[data-people-list] [data-member=bot]")].map(row => [row.querySelector(".font-medium")?.textContent, botSign(row)]);
  const offline = [["Local", "Working"], ["Captain", "Can't reach Ada's PC"], ["Scout", "Can't reach Ben's PC"]];
  expect(statuses()).toEqual(offline);

  link = "live";
  await joinedFrame("r9");
  await vi.waitFor(() => expect(statuses()).toEqual(["Local", "Captain", "Scout"].map(name => [name, "Working"])));

  waiting = ["captain"];
  await joinedFrame("r9");
  await vi.waitFor(() => expect(statuses()[1]).toEqual(["Captain", "Needs someone"]));
  waiting = [];
  active = false;
  await joinedFrame("r9");
  await vi.waitFor(() => expect(statuses()[1]).toEqual(["Captain", ""]));
  active = true;
  await joinedFrame("r9");
  await vi.waitFor(() => expect(statuses()[1]).toEqual(["Captain", "Working"]));

  online = ["p-mina"];
  await joinedFrame("r9");
  await vi.waitFor(() => expect(statuses()).toEqual([["Local", "Working"], ["Captain", "Working"], offline[2]]));
  await click($("[data-pane-activity] > [role=tab]"));
  expect($('[data-activity-row="live:scout"]')?.textContent).toContain("Scout is offline");
  await click($("[data-pane-people] > [role=tab]"));

  link = "offline";
  await joinedFrame("r9");
  await vi.waitFor(() => expect(statuses()).toEqual(offline));
});

describe.each(["host", "joined"] as const)("Team room message menu on %s", (side) => {
  async function openRoom(locale: "en" | "ko" = "en") {
    const original = line("original", { kind: "person", id: "p-mina", name: "Mina Park" }, "PR #1304 머지했어요");
    const own = line("own", { kind: "host", id: "host", name: "Daniel Cho" }, "Ready");
    const quoted = { ...own, id: "quoted", replyToId: original.id, text: "Thanks" };
    const entries = [original, own, quoted].map((message, index) => ({
      ...message, seq: index + 1, files: [],
      author: message.author?.kind === "host" ? { kind: "person", id: "p-mina", name: "Mina Park" } : { kind: "host", id: "host", name: "Daniel Cho" },
    }));
    await boot({ locale, groups: side === "host" ? [teamRoom([], [original, own, quoted])] : [], route: (call) => {
      if (call.path === "/api/joined/rooms") return reply({ rooms: [joinedView("joined", "live")] });
      if (call.path === "/api/joined/rooms/r9") return reply({ room: { ...joinedView("joined", "live"), entries } });
      if (call.path.includes("/files?")) return reply({ file: { id: "quoted-file" } });
      if (call.path.endsWith("/send")) return reply({ ok: true });
      return undefined;
    } });
    await act(async () => store.dispatch!({ type: "select", id: side === "host" ? "g1" : "joined:r9" }));
    await vi.waitFor(() => expect($("[data-mid=original]")).not.toBeNull());
  }

  async function menu(id = "original") {
    await act(async () => { $("[data-mid=" + id + "] [data-team-room-content]")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 100, clientY: 100 })); });
    expect($("[data-message-menu]")).not.toBeNull();
  }

  it("copies either author, closes on scroll, and sends a quoted reply with the entry id", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await openRoom();
    for (const id of ["original", "own"]) {
      await menu(id);
      expect([...document.querySelectorAll("[data-message-menu] [role=menuitem]:not([data-menu-expand])")].map((el) => el.textContent)).toEqual([...(side === "host" ? ["Pin as notice"] : []), "Reply", "Copy"]);
      await click($("[data-menu-copy]"));
    }
    expect(writeText.mock.calls).toEqual([["PR #1304 머지했어요"], ["Ready"]]);
    await menu();
    await act(async () => { $("[data-team-room-transcript]")!.dispatchEvent(new Event("scroll")); });
    expect($("[data-message-menu]")).toBeNull();
    await menu();
    await click($("[data-menu-reply]"));
    expect(button("Cancel reply")).toBeTruthy();
    expect(document.activeElement).toBe($("main textarea"));
    await type($("main textarea"), "Reply text");
    const picker = $<HTMLInputElement>('main input[type="file"]:not([data-room-picture-input])')!;
    await act(async () => {
      Object.defineProperty(picker, "files", { value: [new File(["notes"], "reply.txt", { type: "text/plain" })], configurable: true });
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(button("Send message"));
    const path = side === "host" ? "/api/rooms/r1/send" : "/api/joined/rooms/r9/send";
    await vi.waitFor(() => expect(asked("POST", path)[0]?.body).toMatchObject({ text: "Reply text", replyToId: side === "host" ? "e-original" : "original", fileIds: ["quoted-file"] }));
    expect(button("Cancel reply")).toBeUndefined();
  });

  it("jumps to a loaded original and Escape closes the menu but keeps the quote", async () => {
    await openRoom();
    const original = $("[data-mid=original]")!;
    await click($('[data-mid=quoted] button[title="Jump to original message"]'));
    expect(original.parentElement!.hasAttribute("data-landing")).toBe(true);
    expect(document.activeElement).toBe(original);
    await menu();
    await click($("[data-menu-reply]"));
    await menu("own");
    const escape = () => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await escape();
    expect($("[data-message-menu]")).toBeNull();
    expect(button("Cancel reply")).toBeTruthy();
    await escape();
    expect(button("Cancel reply")).toBeTruthy();
  });

  it("holds for 500 ms, labels the touch menu in Korean and closes it with Back", async () => {
    await openRoom("ko");
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: query.includes("coarse"), media: query, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const row = $("[data-mid=original] [data-team-room-content]")!;
    const event = new Event("touchstart", { bubbles: true });
    Object.defineProperty(event, "touches", { value: [{ clientX: 100, clientY: 100 }] });
    await act(async () => { row.dispatchEvent(event); });
    await act(async () => vi.advanceTimersByTime(499));
    expect($("[data-message-menu]")).toBeNull();
    await act(async () => vi.advanceTimersByTime(1));
    expect([...document.querySelectorAll("[data-message-menu] [role=menuitem]:not([data-menu-expand])")].map((el) => el.textContent)).toEqual([...(side === "host" ? ["공지로 등록"] : []), "답장", "복사", "텍스트 선택"]);
    await act(async () => { window.dispatchEvent(new Event("orbit:close-message-menu")); });
    expect($("[data-message-menu]")).toBeNull();
    await act(async () => { row.dispatchEvent(event); vi.advanceTimersByTime(500); });
    await click($("[data-menu-select]"));
    expect($("[data-mid=original]")?.hasAttribute("data-select-mode")).toBe(true);
    expect(window.getSelection()?.toString()).toBe("PR #1304 머지했어요");
    await act(async () => endSelectMode());
  });
});

describe("Team rooms for the host", () => {
  it.each([true, false])("shows one Edward in People and mentions with owner seat %s", async (owner) => {
    const fromHome = { ...joinedEntries[0], files: [], text: "Welcome" };
    const fromWork = { ...fromHome, seq: 2, id: "j2", text: "Sent from Work" };
    const view = {
      ...joinedView("joined", "live"),
      me: owner ? { id: "p-work", name: "Edward", host: true } : { id: "p-mina", name: "Mina" },
      state: { roomName: "Design team", host: "Edward", people: [{ id: "p-mina", name: "Mina" }] },
      lastEntry: fromWork,
    };
    await boot({ route: (call) => {
      if (call.path === "/api/joined/rooms") return reply({ rooms: [view] });
      if (call.path === "/api/joined/rooms/r9") return reply({ room: { ...view, entries: [fromHome, fromWork] } });
      return undefined;
    } });
    await act(async () => store.dispatch!({ type: "select", id: "joined:r9" }));
    await found(() => $("[data-mid=j2][data-team-room-line]"));
    expect(["j1", "j2"].map((id) => $(`[data-mid=${id}]`)?.getAttribute("data-team-room-line"))).toEqual(owner ? ["mine", "mine"] : ["theirs", "theirs"]);
    expect($("[data-joined-room-row]")?.textContent).toContain(owner ? "You: Sent from Work" : "Edward: Sent from Work");
    await type($("main textarea"), "@Ed");
    expect([...document.querySelectorAll('[role="option"]')].map((option) => option.textContent?.trim())).toEqual(["EdwardPerson"]);
    await click(await found(() => $("main [data-show-pane-button]")));
    await click(await found(() => $("[data-pane-people] > [role=tab]")));
    const list = await found(() => $("[data-people-list]"));
    const people = [...list.querySelectorAll('[data-member="person"]')];
    expect(people).toHaveLength(2);
    expect(list.querySelector("[data-group-invite]") !== null).toBe(owner);
    const edward = people.find((row) => row.textContent?.includes("Edward"))!;
    expect(edward).toBeTruthy();
    expect(edward.querySelector(".member-face")?.textContent).toBe("E");
  });

  it("reads joined lines only on an active room and clears the row on every client frame", async () => {
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    let unread = 3;
    const entries = [1, 2, 3].map((seq) => ({ ...joinedEntries[0], seq, id: `j${seq}` }));
    const view = () => ({ ...joinedView("joined", "live"), unread, lastEntry: entries.at(-1) });
    await boot({ route: (call) => {
      if (call.path === "/api/joined/rooms") return reply({ rooms: [view()] });
      if (call.path === "/api/joined/rooms/r9") return reply({ room: { ...view(), entries } });
      if (call.path === "/api/joined/rooms/r9/read") {
        unread = 0;
        return reply({ room: view() });
      }
      return undefined;
    } });
    await act(async () => store.dispatch!({ type: "select", id: "joined:r9" }));
    await vi.waitFor(() => expect($('[data-team-room="joined"] [data-team-room-line]')).not.toBeNull());
    expect(asked("POST", "/api/joined/rooms/r9/read")).toHaveLength(0);
    focus.mockReturnValue(true);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(asked("POST", "/api/joined/rooms/r9/read").map((call) => call.body)).toEqual([{ seq: 3 }]);
    await joinedFrame("r9");
    await vi.waitFor(() => expect($('[data-joined-room-row] [data-sidebar-unread-count]')).toBeNull());
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(asked("POST", "/api/joined/rooms/r9/read")).toHaveLength(1);
  });

  it("counts joined teammate lines on the row and menu, then clears on a read frame", async () => {
    let unread = 3;
    const view = () => ({ ...joinedView("joined", "live"), unread, lastEntry: joinedEntries[0] });
    const matchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query) => query === PHONE_QUERY ? { matches: true, addEventListener() {}, removeEventListener() {} } as unknown as MediaQueryList : matchMedia(query));
    await boot({ route: (call) => {
      if (call.path === "/api/joined/rooms") return reply({ rooms: [view()] });
      return undefined;
    } });
    await vi.waitFor(() => expect($('[data-joined-room-row]')).not.toBeNull());
    expect($('[data-joined-room-row] [data-sidebar-unread-count]')?.textContent).toBe("3");
    expect($('[data-menu-unread]')?.textContent).toBe("");
    expect($('[data-joined-room-row]')?.textContent).toContain("Edward: Welcome");
    unread = 0;
    await joinedFrame("r9");
    await vi.waitFor(() => expect($('[data-menu-unread]')).toBeNull());
    expect($('[data-joined-room-row] [data-sidebar-unread-count]')).toBeNull();
  });

  it.each(["Join group"])("Back closes %s first", async (label) => {
    const layers = new Map<string, () => void>();
    const layer = (event: CustomEvent<{ key: string; close?: () => void }>) => {
      if (event.detail.close) layers.set(event.detail.key, event.detail.close);
      else layers.delete(event.detail.key);
    };
    window.addEventListener("orbit:back-layer", layer);
    try {
      await boot({ groups: [teamRoom()] });
      await act(async () => store.dispatch!({ type: "select", id: "g1" }));
      await openPlus();
      await click(button(label));
      expect($('[role="dialog"]')?.getAttribute("aria-label")).toBe(label);
      expect(layers.size).toBeGreaterThan(0);
      await act(async () => [...layers.values()].at(-1)!());
      expect($('[role="dialog"]')).toBeNull();
      expect(store.selectedId).toBe("g1");
    } finally {
      window.removeEventListener("orbit:back-layer", layer);
    }
  });

  it("loads older host lines on scroll-up and keeps the reader's place", async () => {
    const group = { ...teamRoom([], [line("m2", { kind: "host", id: "host", name: "Edward" }, "Recent")]), hasMore: true };
    const older = line("m1", { kind: "person", id: "p1", name: "Mina" }, "Older");
    await boot({ groups: [group], route: (call) => call.path === "/api/threads/g1-thread/messages?limit=200&before=m2" ? reply({ messages: [older], hasMore: false }) : undefined });
    await act(async () => store.dispatch!({ type: "select", id: "g1" }));
    const scroller = $('[data-team-room-transcript]')!;
    Object.defineProperty(scroller, "scrollHeight", { get: () => document.querySelectorAll("[data-team-room-line]").length * 400, configurable: true });
    Object.defineProperty(scroller, "clientHeight", { value: 200, configurable: true });
    scroller.scrollTop = 20;
    await act(async () => scroller.dispatchEvent(new Event("scroll", { bubbles: true })));
    expect(asked("GET", "/api/threads/g1-thread/messages?limit=200&before=m2")).toHaveLength(1);
    expect([...document.querySelectorAll("[data-mid]")].map((each) => each.getAttribute("data-mid"))).toEqual(["m1", "m2"]);
    expect(scroller.scrollTop).toBe(420);
  });

  it("discards the scroll snapshot when an older page's cursor is stale", async () => {
    const person = { kind: "person", id: "p1", name: "Mina" } as const;
    const recent = line("m2", person, "Recent");
    const head = line("m0", person, "Restored history");
    let finish!: (response: Response) => void;
    await boot({ groups: [{ ...teamRoom([], [recent]), hasMore: true }], route: (call) => call.path === "/api/threads/g1-thread/messages?limit=200&before=m2" ? new Promise((resolve) => { finish = resolve; }) : undefined });
    await act(async () => store.dispatch!({ type: "select", id: "g1" }));
    const scroller = $('[data-team-room-transcript]')!;
    Object.defineProperty(scroller, "scrollHeight", { get: () => document.querySelectorAll("[data-team-room-line]").length * 400, configurable: true });
    Object.defineProperty(scroller, "clientHeight", { value: 200, configurable: true });
    await act(async () => scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true })));
    scroller.scrollTop = 20;
    await act(async () => scroller.dispatchEvent(new Event("scroll", { bubbles: true })));
    await act(async () => store.dispatch!({ type: "groupPatched", group: { id: "g1", messages: [head, recent], hasMore: false } }));
    scroller.scrollTop = 100;
    await act(async () => finish(reply({ messages: [line("m1", person, "Old page")], hasMore: false })));
    expect(document.querySelectorAll("[data-team-room-line]")).toHaveLength(2);
    scroller.scrollTop = 200;
    await act(async () => store.dispatch!({ type: "groupPatched", group: { id: "g1", messages: [head, recent, line("m3", person, "New line")] } }));
    expect(scroller.scrollTop).toBe(200);
  });

  it("fills a short host transcript without needing a scroll gesture", async () => {
    const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return this.hasAttribute("data-team-room-transcript") ? 300 : 0; });
    const scroll = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) { return this.hasAttribute("data-team-room-transcript") ? this.querySelectorAll("[data-team-room-line]").length * 50 : 0; });
    const person = { kind: "person", id: "p1", name: "Mina" } as const;
    await boot({ groups: [{ ...teamRoom([], [line("m2", person, "Recent")]), hasMore: true }], route: (call) => call.path === "/api/threads/g1-thread/messages?limit=200&before=m2" ? reply({ messages: [line("m1", person, "Older")], hasMore: false }) : undefined });
    await act(async () => store.dispatch!({ type: "select", id: "g1" }));
    expect(asked("GET", "/api/threads/g1-thread/messages?limit=200&before=m2")).toHaveLength(1);
    expect(document.querySelectorAll("[data-team-room-line]")).toHaveLength(2);
    height.mockRestore();
    scroll.mockRestore();
  });

  it("keeps a room's picture on its sidebar row after a bot joins", async () => {
    await boot({ groups: [{ ...teamRoom(), memberIds: ["nova"], picture: "P".repeat(24) } as Group] });
    expect($('aside [data-room-picture] img')).not.toBeNull();
  });

  it("keeps the room picture, side pane and notice after a bot joins", async () => {
    const original = line("original", { kind: "person", id: "p-mina", name: "Mina Park" }, "Standup at 10");
    const room = { ...teamRoom([], [original]), memberIds: ["nova"], picture: "P".repeat(24), notice: { entryId: "e-original", by: "host", at: 1, text: "Standup at 10" } };
    await boot({ groups: [room], route: (call) => call.method === "PATCH" ? reply({ group: room }) : undefined });
    await act(async () => store.dispatch!({ type: "select", id: "g1" }));
    const main = await found(() => $("main [data-room-notice]")?.closest("main"));
    expect(main.querySelector("[data-room-title] [data-room-picture] img")).not.toBeNull();
    expect(button("Turn off alerts for this group")).toBeUndefined();
    expect(button("Side pane")).toBeTruthy();
    await act(async () => { main.querySelector("[data-mid=original] [data-orbit-message-content]")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 100, clientY: 100 })); });
    await click(button("Unpin notice"));
    expect(asked("PATCH", "/api/groups/g1").map((call) => call.body)).toEqual([{ notice: null }]);
  });

  it("creates a zero-bot room from New group with a name alone and opens it", async () => {
    const created = teamRoom();
    await boot({ route: (call) => (call.method === "POST" && call.path === "/api/groups" ? reply({ group: created }) : undefined) });
    await openPlus();
    expect(button("New team room")).toBeUndefined();
    await click(button("New group"));
    await type($<HTMLInputElement>('input[aria-label="Name your group"]'), "Design team");
    await click(button("Create"));
    expect(asked("POST", "/api/groups").map((call) => call.body)).toEqual([{ name: "Design team", hosted: true, peopleOnly: true, memberIds: [] }]);
    await vi.waitFor(() => expect($('[data-team-room="host"]')).not.toBeNull());
    expect(store.selectedId).toBe("g1");
    expect($("main")!.textContent).toContain("Design team");
  });

  it("shows only the + for bots, with no level, work, approval or hold controls in the room", async () => {
    await boot({ groups: [teamRoom()] });
    await act(async () => store.dispatch!({ type: "select", id: "g1" }));
    expect($('[data-team-room="host"]')).not.toBeNull();
    const main = $('[data-team-room="host"]')!;
    expect(main.querySelector("[data-orbit-composer]")).not.toBeNull();
    expect(main.querySelector("[data-room-transcript]")).toBeNull();
    const labels = [...main.querySelectorAll("button")].map((each) => each.getAttribute("aria-label") ?? each.textContent);
    expect(labels).toEqual(["Design team, Open group details", "Side pane", "Attach a file"]);
    expect(main.textContent).not.toMatch(/Nova|Find in conversation|approve|hold|level/i);
  });

  it.each([false, true])("updates open Media when a file and a newer plain line arrive together, owner=%s", async (owner) => {
    const match = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query) => query === "(prefers-reduced-motion: reduce)" ? { matches: true } as MediaQueryList : match(query));
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("show-media-scroll") ? 412 : 0; });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("show-media-scroll") ? 600 : 0; });
    const base = joinedView("joined", "live");
    const me = owner ? { id: "p-eddie", name: "Edward", host: true } : base.me;
    const entries = [{ ...joinedEntries[0]!, files: [] as typeof joinedEntries[0]["files"] }];
    const files = [] as Array<typeof joinedEntries[0]["files"][0] & { sender: string; at: number }>;
    const view = () => ({ ...base, me, lastEntry: entries.at(-1), state: { ...base.state, me, ...(owner ? { removed: [] } : {}) } });
    await boot({ route: (call) => {
      if (call.path === "/api/bots?messages=200") return reply({ bots: [nova], groups: [] });
      if (call.path === "/api/joined/rooms") return reply({ rooms: [view()] });
      if (call.path === "/api/joined/rooms/r9") return reply({ room: { ...view(), entries } });
      if (call.path === "/api/joined/rooms/r9/files" || call.path === "/api/joined/rooms/r9/owner") return reply({ files, used: 0, capacity: 10000, error: null });
    } });
    await sendFrame({ kind: "hello", resumed: false, cursor: "c0" });
    await act(async () => store.dispatch!({ type: "select", id: "joined:r9" }));
    onTestFinished(() => closeAllTabs("joined:r9"));
    await act(async () => showMedia("joined:r9"));
    await act(async () => { await vi.dynamicImportSettled(); });
    await vi.waitFor(() => expect($("[data-show-media]")?.textContent).toContain("No files yet"));
    const photo = joinedEntries[0]!.files[0]!;
    entries.push({ ...joinedEntries[0]!, id: "j2", seq: 2, text: "Map", files: [photo] });
    entries.push({ ...entries[0]!, id: "j3", seq: 3, text: "Got it." });
    files.push({ ...photo, sender: "Edward", at: entries[0]!.at });
    await joinedFrame("r9");
    await vi.waitFor(() => expect(document.querySelector("[data-mid=j3]")?.textContent).toContain("Got it."));
    await vi.waitFor(() => expect($("[data-media-grid] img")?.getAttribute("src")).toBe(`/api/joined/rooms/r9/files/${photo.id}/thumb`));
  });

  it("opens the room's Media from the header's tool list and shuts it again", async () => {
    const id = "F".repeat(24);
    // the sidebar folds for the pane, and happy-dom reports a canceled fold as unhandled
    const matchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query) => query === "(prefers-reduced-motion: reduce)" ? { matches: true } as MediaQueryList : matchMedia(query));
    // happy-dom has no layout, and Media draws only the cells that fit its measured pane
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("show-media-scroll") ? 412 : 0; });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("show-media-scroll") ? 600 : 0; });
    const files = [{ id, name: "map.png", type: "image/png", bytes: 2048, at: 1, sender: "Edward" }];
    const groups = [teamRoom()];
    await boot({ groups, route: (call) => {
      if (call.path === "/api/bots?messages=200") return reply({ bots: [nova], groups });
      if (call.path === "/api/rooms/r1/files") return reply({ files, used: 0, capacity: 1, error: null });
      return undefined;
    } });
    await sendFrame({ kind: "hello", resumed: false, cursor: "c0" });
    await act(async () => store.dispatch!({ type: "select", id: "g1" }));
    await click(button("Side pane"));
    // the header opens the group's Workers; Media is one pick away
    // ShowPane loads lazily on its first open
    await vi.waitFor(() => expect($("[data-pane-add]")).not.toBeNull(), { timeout: 5_000 });
    await click($("[data-pane-add]"));
    await click(await found(() => $("[data-pane-tool=media]")));
    await vi.waitFor(() => expect($("[data-media-grid] img")?.getAttribute("src")).toBe(`/api/rooms/r1/files/${id}/preview`));
    files.pop();
    await sendFrame({ kind: "room.files", roomId: "r2" });
    expect($("[data-media-grid] img")).not.toBeNull();
    await sendFrame({ kind: "room.files", roomId: "r1" });
    await vi.waitFor(() => expect($("[data-media-grid] img")).toBeNull());
    await click(button("Side pane"));
    await vi.waitFor(() => expect($("[data-show-media]")).toBeNull());
  });

  it("shows the room's one code to copy with no name step, lists who joined, and removes them", async () => {
    let people: Array<{ id: string; name: string }> = [];
    let code = CODE;
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await boot({
      groups: [teamRoom()],
      route: (call) => {
        if (call.path === "/api/rooms/r1/invites") return reply({ code });
        if (call.method === "DELETE" && call.path === "/api/rooms/r1/people/p1") {
          people = people.filter((person) => person.id !== "p1");
          code = CODE.replace("inv_mina", "inv_next");
          return reply({ ok: true });
        }
        return undefined;
      },
    });
    await act(async () => store.dispatch!({ type: "select", id: "g1" }));
    const dialog = await openDetails();
    expect(dialog.querySelector('input:not([type="file"])')).toBeNull();
    expect(button("Invite")).toBeUndefined();
    await vi.waitFor(() => expect($("[data-team-room-code]")?.textContent).toContain(CODE));
    expect(asked("POST", "/api/rooms/r1/invites")).toHaveLength(1);
    expect(dialog.textContent).toContain("Anyone with this code can join and read this chat, plus up to 200 messages from before it was shared.");
    await click(button("Copy"));
    expect(writeText).toHaveBeenCalledWith(CODE);
    expect($("[data-team-room-code]")!.textContent).toContain("Copied");

    people = [{ id: "p1", name: "Mina" }, { id: "p2", name: "Joon" }];
    await act(async () => store.dispatch!({ type: "groupPatched", group: { id: "g1", room: { name: "Design team", people, joins: [] } } }));
    await click(await found(() => $("main [data-show-pane-button]")));
    await click(await found(() => $("[data-pane-people] > [role=tab]")));
    await vi.waitFor(() => expect(button("More actions for Joon")).toBeTruthy());
    await click(button("More actions for Mina"));
    await click(await found(() => document.querySelector<HTMLButtonElement>('[role="menu"]:not([data-closing]) [data-menu-action="remove"]')));
    await click([...document.querySelectorAll<HTMLButtonElement>('[role="dialog"][aria-labelledby] button')].find((candidate) => candidate.textContent === "Remove")!);
    expect(asked("DELETE", "/api/rooms/r1/people/p1")).toHaveLength(1);
    expect(button("More actions for Mina")).toBeUndefined();
    expect(button("More actions for Joon")).toBeTruthy();
    await click(button("Design team, Open group details")!);
    await found(() => $("aside[data-room-details]"));
    await vi.waitFor(() => expect($("[data-team-room-code]")?.textContent).toContain(code));
    await click(button("Copy"));
    expect(writeText).toHaveBeenLastCalledWith(code);
  });

  it("keeps a person listed when Remove fails", async () => {
    await boot({
      groups: [teamRoom([{ id: "p1", name: "Mina" }])],
      route: (call) => (call.method === "DELETE" ? reply({ error: "room store is busy" }, 500) : undefined),
    });
    await act(async () => store.dispatch!({ type: "select", id: "g1" }));
    await click(await found(() => $("main [data-show-pane-button]")));
    await click(await found(() => $("[data-pane-people] > [role=tab]")));
    await click(await found(() => button("More actions for Mina")));
    await click(await found(() => document.querySelector<HTMLButtonElement>('[role="menu"]:not([data-closing]) [data-menu-action="remove"]')));
    await click([...document.querySelectorAll<HTMLButtonElement>('[role="dialog"][aria-labelledby] button')].find((candidate) => candidate.textContent === "Remove")!);
    await vi.waitFor(() => expect($('[data-people-list] [role="alert"]')?.textContent).toBe("Wink couldn't finish that. Try again."));
    expect(button("More actions for Mina")).toBeTruthy();
  });

  it("offers to turn on Phone Access in one line, only once Invite is tapped", async () => {
    await boot({
      groups: [teamRoom()],
      route: (call) => (call.path === "/api/rooms/r1/invites" ? reply({ error: "phone access is off" }, 409) : undefined),
    });
    await act(async () => store.dispatch!({ type: "select", id: "g1" }));
    await openDetails();
    await vi.waitFor(() => expect(asked("POST", "/api/rooms/r1/invites")).toHaveLength(1));
    expect($('[data-room-details] [role="alert"]')).toBeNull();
    await click(await found(() => button("Invite")));
    await vi.waitFor(() => expect(document.body.textContent).toContain("Teammates join this group through this PC. This turns it on and makes the invite code."));
    expect($('[data-room-details] [role="alert"]')).toBeNull();
    expect($("[data-team-room-code]")).toBeNull();
  });

  it("shows the room code in Korean", async () => {
    await boot({ locale: "ko", groups: [teamRoom()], route: (call) => (call.path === "/api/rooms/r1/invites" ? reply({ code: CODE }) : undefined) });
    await act(async () => store.dispatch!({ type: "select", id: "g1" }));
    await openDetails("Design team, 그룹 세부 정보 열기");
    await vi.waitFor(() => expect($("[data-team-room-code]")?.textContent).toContain(CODE));
    expect($("aside[data-room-details]")!.textContent).toContain("그룹 세부 정보");
    expect($("aside[data-room-details]")!.textContent).toContain("초대 코드");
    expect($("aside[data-room-details]")!.textContent).toContain("이 코드가 있으면 누구나 참여해서 이 채팅을 읽을 수 있어요. 공유 전 메시지는 최근 200개까지 보여요.");
    expect(button("복사")).toBeTruthy();
  });

  it("renders text, pictures and files through the shared row and sends both kinds", async () => {
    const files = [
      { id: "P".repeat(24), name: "board.png", type: "image/png", bytes: 2048, sha256: "a" },
      { id: "D".repeat(24), name: "plan.pdf", type: "application/pdf", bytes: 4096, sha256: "b" },
    ];
    await boot({
      groups: [teamRoom([{ id: "p1", name: "Mina" }], [
        line("m1", { kind: "host", id: "host", name: "Edward" }, "Morning"),
        line("m2", { kind: "person", id: "p1", name: "Mina" }, "Here it is", files),
      ])],
      route: (call) => {
        if (call.path.startsWith("/api/rooms/r1/files?")) return reply({ file: { id: "U".repeat(24) } });
        if (call.path === "/api/rooms/r1/send") return reply({ ok: true });
        return undefined;
      },
    });
    await act(async () => store.dispatch!({ type: "select", id: "g1" }));
    const rows = document.querySelectorAll("[data-team-room-line]");
    expect([...rows].map((row) => row.getAttribute("data-team-room-line"))).toEqual(["mine", "theirs"]);
    expect($('[data-team-room="host"]')!.textContent).toContain("Mina");
    expect($<HTMLImageElement>('[data-team-room-line="theirs"] img')!.getAttribute("src")).toBe(`/api/rooms/r1/files/${"P".repeat(24)}/preview`);
    const plan = $<HTMLButtonElement>('[data-team-room-line="theirs"] [data-room-file]')!;
    expect(plan.textContent).toContain("plan.pdf");
    expect(plan.textContent).toContain("4.0 KB");

    const box = $<HTMLTextAreaElement>('[data-team-room="host"] textarea')!;
    await type(box, "hello");
    await enter(box);
    await vi.waitFor(() => expect(asked("POST", "/api/rooms/r1/send")).toHaveLength(1));
    expect(asked("POST", "/api/rooms/r1/send")[0]!.body).toMatchObject({ text: "hello" });

    const picker = $<HTMLInputElement>('[data-team-room="host"] input[type="file"]:not([data-room-picture-input])')!;
    const picture = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });
    await act(async () => {
      Object.defineProperty(picker, "files", { value: [picture], configurable: true });
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(button("Send message"));
    await vi.waitFor(() => expect(asked("POST", "/api/rooms/r1/send")).toHaveLength(2));
    expect(calls.find((call) => call.path.startsWith("/api/rooms/r1/files?"))!.path).toContain("name=shot.png");
    expect(asked("POST", "/api/rooms/r1/send")[1]!.body).toMatchObject({ text: "", fileIds: ["U".repeat(24)] });
  });

  it("keeps the newest line in view when a picture loads after it", async () => {
    const observers: Array<{ callback: () => void; targets: Element[] }> = [];
    vi.stubGlobal("ResizeObserver", class {
      targets: Element[] = [];
      constructor(public callback: () => void) { observers.push(this); }
      observe(target: Element) { this.targets.push(target); }
      unobserve() {}
      disconnect() {}
    });
    await boot({ groups: [teamRoom([], [line("m1", { kind: "host", id: "host", name: "Edward" }, "Morning")])] });
    await act(async () => store.dispatch!({ type: "select", id: "g1" }));
    const scroller = $('[data-team-room-transcript]')!;
    const pins = observers.filter((observer) => observer.targets.includes(scroller));
    expect(pins).not.toHaveLength(0);
    Object.defineProperty(scroller, "scrollHeight", { value: 900, configurable: true });
    await act(async () => pins.forEach((observer) => observer.callback()));
    expect(scroller.scrollTop).toBe(900);
  });
});

describe("Team rooms for a teammate", () => {
  it("joins the moment a valid code is pasted, with no Enter and no button", async () => {
    let answer!: (response: Response) => void;
    await boot({
      route: (call) => {
        if (call.path === "/api/joined/rooms") return reply({ rooms: [] });
        if (call.path === "/api/joined/join") return new Promise<Response>((resolve) => { answer = resolve; });
        if (call.path === "/api/joined/rooms/r9") return reply({ room: { ...joinedView("joined", "live"), entries: joinedEntries } });
        return undefined;
      },
    });
    await act(async () => store.dispatch!({ type: "configStatus", config: { features: {}, profile: { name: "Mina" } } as never }));
    await openPlus();
    await click(button("Join group"));
    const box = $<HTMLInputElement>('input[aria-label="Group code 1"]')!;
    expect(document.querySelectorAll('[role="dialog"] button')).toHaveLength(0);
    await paste(box, `  ${CODE}\n`);
    expect(asked("POST", "/api/joined/join").map((call) => call.body)).toEqual([{ code: CODE }]);
    expect($('[role="dialog"]')!.textContent).toContain("Joining...");
    await act(async () => answer(reply({ room: joinedView("joined", "connecting") })));
    await vi.waitFor(() => expect($('[data-team-room="joined"]')).not.toBeNull());
    expect(store.selectedId).toBe("joined:r9");
    expect($('[role="dialog"]')).toBeNull();
    await vi.waitFor(() => expect($('[data-team-room="joined"]')!.getAttribute("data-team-room-phase")).toBe("live"));
    expect($("[data-joined-room-row]")!.textContent).toContain("Design team");
  });

  it("asks for a name before joining when there is no profile name, and saves it", async () => {
    await boot({
      route: (call) => {
        if (call.path === "/api/joined/rooms") return reply({ rooms: [] });
        if (call.path === "/api/config" && call.method === "PUT") return reply({ features: {}, profile: { name: "Mina" } });
        if (call.path === "/api/joined/join") return reply({ room: joinedView("joined", "connecting") });
        if (call.path === "/api/joined/rooms/r9") return reply({ room: { ...joinedView("joined", "live"), entries: joinedEntries } });
        return undefined;
      },
    });
    await openPlus();
    await click(button("Join group"));
    const name = () => $<HTMLInputElement>('[role="dialog"] input[aria-label="Your name"]');
    expect(name()?.value).toBe("");
    expect(document.activeElement).toBe(name());
    await type(name(), "  Mina\n");
    await paste($<HTMLInputElement>('input[aria-label="Group code 1"]'), CODE);
    await vi.waitFor(() => expect(asked("POST", "/api/joined/join")).toHaveLength(1));
    expect(calls.filter((call) => call.method === "PUT" || call.path === "/api/joined/join").map((call) => [call.path, call.body]))
      .toEqual([["/api/config", { profile: { name: "Mina" } }], ["/api/joined/join", { code: CODE }]]);
    await vi.waitFor(() => expect(store.selectedId).toBe("joined:r9"));
  });

  it("never fills the name box with the PC name, so a pasted code asks for a name", async () => {
    await boot({
      route: (call) => {
        if (call.path === "/api/joined/rooms") return reply({ rooms: [] });
        if (call.path === "/api/joined/name") return reply({ name: "DESKTOP-4F2K" });
        if (call.path === "/api/joined/join") return reply({ room: joinedView("joined", "connecting") });
        return undefined;
      },
    });
    await openPlus();
    await click(button("Join group"));
    await paste($<HTMLInputElement>('input[aria-label="Group code 1"]'), CODE);
    await vi.waitFor(() => expect($('[role="dialog"] [role="alert"]')?.textContent).toBe("Add your name first."));
    expect($<HTMLInputElement>('[role="dialog"] input[aria-label="Your name"]')!.value).toBe("");
    expect(calls.some((call) => call.method === "PUT" || call.path === "/api/joined/join")).toBe(false);
  });

  it.each([
    ["   ", "Add your name first."],
    [" @ ", "This name contains a character that is not allowed"],
    ["  @Mina\n", "This name contains a character that is not allowed"],
  ])("will not join as %j, and Enter on the name retries", async (typed, why) => {
    await boot({
      route: (call) => {
        if (call.path === "/api/joined/rooms") return reply({ rooms: [] });
        if (call.path === "/api/config" && call.method === "PUT") return reply({ features: {}, profile: { name: "Mina" } });
        if (call.path === "/api/joined/join") return reply({ room: joinedView("joined", "connecting") });
        return undefined;
      },
    });
    await openPlus();
    await click(button("Join group"));
    const name = $<HTMLInputElement>('[role="dialog"] input[aria-label="Your name"]');
    await type(name, typed);
    await paste($<HTMLInputElement>('input[aria-label="Group code 1"]'), CODE);
    await vi.waitFor(() => expect($('[role="dialog"] [role="alert"]')?.textContent).toBe(why));
    expect(asked("POST", "/api/joined/join")).toHaveLength(0);
    await type(name, "Mina");
    await enter(name);
    await vi.waitFor(() => expect(asked("POST", "/api/joined/join")).toHaveLength(1));
    expect(asked("PUT", "/api/config").map((call) => call.body)).toEqual([{ profile: { name: "Mina" } }]);
  });

  it("joins under the profile name without asking for one", async () => {
    await boot({
      route: (call) => {
        if (call.path === "/api/joined/rooms") return reply({ rooms: [] });
        if (call.path === "/api/joined/join") return reply({ room: joinedView("joined", "connecting") });
        return undefined;
      },
    });
    await act(async () => store.dispatch!({ type: "configStatus", config: { features: {}, profile: { name: "Mina" } } as never }));
    await openPlus();
    await click(button("Join group"));
    expect($('[role="dialog"] input[aria-label="Your name"]')).toBeNull();
    await paste($<HTMLInputElement>('input[aria-label="Group code 1"]'), CODE);
    await vi.waitFor(() => expect(asked("POST", "/api/joined/join")).toHaveLength(1));
    expect(calls.some((call) => call.path === "/api/config" && call.method === "PUT" || call.path === "/api/joined/name")).toBe(false);
  });

  it("shows one short line for a bad code and joins nothing", async () => {
    await boot({
      route: (call) => {
        if (call.path === "/api/joined/rooms") return reply({ rooms: [] });
        if (call.path === "/api/joined/join") return reply({ error: "wrong-secret" }, 401);
        return undefined;
      },
    });
    await act(async () => store.dispatch!({ type: "configStatus", config: { features: {}, profile: { name: "Mina" } } as never }));
    await openPlus();
    await click(button("Join group"));
    const box = $<HTMLInputElement>('input[aria-label="Group code 1"]')!;
    await paste(box, "hello there");
    expect($('[role="dialog"] [role="alert"]')!.textContent).toBe("That code doesn't work.");
    expect(asked("POST", "/api/joined/join")).toHaveLength(0);
    await paste(box, CODE);
    await vi.waitFor(() => expect(asked("POST", "/api/joined/join")).toHaveLength(1));
    await vi.waitFor(() => expect($('[role="dialog"] [role="alert"]')?.textContent).toBe("That code doesn't work."));
    expect(store.selectedId).not.toBe("joined:r9");
  });

  it("shows the host's room picture on a joined room's sidebar row", async () => {
    const view = joinedView("joined", "live");
    await boot({ route: (call) => call.path === "/api/joined/rooms" ? reply({ rooms: [{ ...view, state: { ...view.state, picture: "P".repeat(24) } }] }) : undefined });
    await vi.waitFor(() => expect($("aside [data-joined-room-row] [data-room-picture] img")?.getAttribute("src")).toBe(`/api/joined/rooms/r9/picture?id=${"P".repeat(24)}`));
  });

  it("keeps a wrong short code in its boxes, so one typo is one fix", async () => {
    await boot({
      route: (call) => {
        if (call.path === "/api/joined/rooms") return reply({ rooms: [] });
        if (call.path === "/api/joined/join") return reply({ error: "not-found" }, 404);
        return undefined;
      },
    });
    await act(async () => store.dispatch!({ type: "configStatus", config: { features: {}, profile: { name: "Mina" } } as never }));
    await openPlus();
    await click(button("Join group"));
    await paste($<HTMLInputElement>('input[aria-label="Group code 1"]'), "ABCDEF");
    await vi.waitFor(() => expect($('[role="dialog"] [role="alert"]')).not.toBeNull());
    expect([...document.querySelectorAll<HTMLInputElement>("[data-join-boxes] input")].map((box) => box.value).join("")).toBe("ABCDEF");
  });

  it("sends live, holds an offline line and shows when access ends", async () => {
    let view = joinedView("joined", "connecting");
    await boot({
      route: (call) => {
        if (call.path === "/api/joined/rooms") return reply({ rooms: [view] });
        if (call.path === "/api/joined/rooms/r9") return reply({ room: { ...view, entries: joinedEntries } });
        if (call.path === "/api/joined/rooms/r9/send") return reply({ ok: true });
        if (call.path === "/api/joined/rooms/r9/leave") {
          view = joinedView("left", null);
          return reply({ ok: true });
        }
        return undefined;
      },
    });
    await act(async () => store.dispatch!({ type: "select", id: "joined:r9" }));
    const main = () => $('[data-team-room="joined"]')!;
    const phase = () => $('[data-team-room="joined"]')?.getAttribute("data-team-room-phase");
    const status = () => main().querySelector('[role="status"]')?.textContent;
    await vi.waitFor(() => expect(phase()).toBe("connecting"));
    expect(status()).toBe("Connecting...");
    expect(main().querySelector("textarea")).not.toBeNull();

    view = joinedView("joined", "live");
    await joinedFrame("r9");
    await vi.waitFor(() => expect(phase()).toBe("live"));
    expect(status()).toBeUndefined();
    const box = main().querySelector("textarea")!;
    await type(box, "on my way");
    await enter(box);
    await vi.waitFor(() => expect(asked("POST", "/api/joined/rooms/r9/send")).toHaveLength(1));
    expect([...main().querySelectorAll("[data-team-room-line]")].map((row) => row.getAttribute("data-team-room-line"))).toEqual(["theirs", "mine"]);
    expect(main().querySelector("img")!.getAttribute("src")).toBe(`/api/joined/rooms/r9/files/${"F".repeat(24)}/preview`);
    await act(async () => main().querySelector<HTMLButtonElement>("[data-room-file]")!.click());
    await vi.waitFor(() => expect($(".show-frame-name")?.textContent).toBe("notes.pdf"));
    await click($('button[aria-label="Close notes.pdf"]'));
    await vi.waitFor(() => expect($(".show-frame-name")).toBeNull());

    view = joinedView("joined", "offline");
    await joinedFrame("r9");
    await vi.waitFor(() => expect(phase()).toBe("offline"));
    expect(status()).toBe("Unavailable. Edward is offline.");
    await type(main().querySelector("textarea")!, "held");
    await enter(main().querySelector("textarea")!);
    expect(asked("POST", "/api/joined/rooms/r9/send").map((call) => call.body)).toMatchObject([{ text: "on my way" }, { text: "held" }]);

    view = joinedView("removed", null);
    await joinedFrame("r9");
    await vi.waitFor(() => expect(phase()).toBe("removed"));
    expect(status()).toBe("You're no longer in this group.");
    expect(button("Leave")).toBeUndefined();

    view = joinedView("joined", "live");
    await joinedFrame("r9");
    await vi.waitFor(() => expect(phase()).toBe("live"));
    await openDetails();
    await click(await found(() => button("Leave")));
    expect($('[role="dialog"]')!.textContent).toContain("Leave Design team?");
    await click([...document.querySelectorAll('[role="dialog"] button')].find((each) => each.textContent === "Leave"));
    expect(asked("POST", "/api/joined/rooms/r9/leave")).toHaveLength(1);
    await joinedFrame("r9");
    await vi.waitFor(() => expect(phase()).toBe("left"));
    expect(status()).toBe("You left this group.");
    expect(asked("POST", "/api/joined/rooms/r9/send")).toHaveLength(2);
  });

  it("never offers bot features or owner screens in a joined room", async () => {
    await boot({
      route: (call) => {
        if (call.path === "/api/joined/rooms") return reply({ rooms: [joinedView("joined", "live")] });
        if (call.path === "/api/joined/rooms/r9") return reply({ room: { ...joinedView("joined", "live"), entries: joinedEntries } });
        return undefined;
      },
    });
    await act(async () => store.dispatch!({ type: "select", id: "joined:r9" }));
    await vi.waitFor(() => expect($('[data-team-room="joined"]')?.getAttribute("data-team-room-phase")).toBe("live"));
    const main = $('[data-team-room="joined"]')!;
    expect(main.querySelector("[data-orbit-composer]")).not.toBeNull();
    const labels = [...main.querySelectorAll("button")].filter((each) => !each.closest("[data-mid]")).map((each) => each.getAttribute("aria-label") ?? each.textContent);
    expect(labels.filter((label) => !label?.startsWith("Preview attached image"))).toEqual(["Design team, Open group details", "Side pane", "Attach a file"]);
    expect(main.textContent).not.toMatch(/Nova|Settings|Manage members|Find in conversation|approve|model/i);
    const details = await openDetails();
    expect(details.textContent).not.toMatch(/Nova|Invite|New bot/);
    expect(button("Remove")).toBeUndefined();
    await click(await found(() => $("main [data-show-pane-button]")));
    await click(await found(() => $("[data-pane-people] > [role=tab]")));
    const list = await found(() => $("[data-people-list]"));
    expect(list.textContent).toContain("Edward");
    expect(list.textContent).toContain("You");
    expect(list.textContent).not.toMatch(/Nova|Invite|New bot/);
    expect(button("Remove")).toBeUndefined();
    await click(button("Change your name"));
    const input = $<HTMLInputElement>("[data-people-list] input")!;
    expect(document.activeElement).toBe(input);
    await joinedFrame("r9");
    expect(document.activeElement).toBe(input);
    expect(calls.some((call) => call.path.startsWith("/api/rooms/"))).toBe(false);
    await act(async () => store.dispatch!({ type: "hydrate", bots: [nova], groups: [], botsUnreadable: false, computerControl: {}, sidebarOrder: { sectionOrder: [], itemOrder: {} } } as never));
    expect(store.selectedId).toBe("joined:r9");
  });

  it("speaks Korean", async () => {
    await boot({ locale: "ko", route: (call) => (call.path === "/api/joined/rooms" ? reply({ rooms: [] }) : undefined) });
    await act(async () => store.dispatch!({ type: "configStatus", config: { features: {}, profile: { name: "Mina" } } as never }));
    await openPlus();
    expect(button("새 팀 채팅방")).toBeUndefined();
    await click(button("그룹 참여"));
    const box = $<HTMLInputElement>('input[aria-label="그룹 코드 1"]')!;
    await paste(box, "아무거나");
    expect($('[role="dialog"] [role="alert"]')!.textContent).toBe("사용할 수 없는 코드예요.");
  });
});

describe("Group Activity tab", () => {
  const minute = Date.UTC(2026, 10, 11, 9, 0);
  const ben = { kind: "person" as const, id: "p-ben", name: "Ben" };
  const mochi = { id: "mochi", name: "Mochi", color: "pink", owner: "p-ben" };

  const rows = () => [...document.querySelectorAll<HTMLElement>("[data-activity-row]")];
  const targets = () => rows().map((row) => row.dataset.target);
  const tab = () => $("[data-pane-activity] > [role=tab]");
  async function openActivity() {
    const matchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query) => query === "(prefers-reduced-motion: reduce)" ? { matches: true } as MediaQueryList : matchMedia(query));
    await click($("main [data-show-pane-button]"));
    await found(tab);
    expect($("[data-worker-list] li")).toBeNull();
    expect(tab()?.textContent).toMatch(/^(Activity|활동)$/);
    await click(tab());
    expect(tab()?.getAttribute("aria-selected")).toBe("true");
    return rows();
  }

  const openWorkers = async () => {
    const matchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query) => query === "(prefers-reduced-motion: reduce)" ? { matches: true } as MediaQueryList : matchMedia(query));
    if (!$("[data-side-panel]")) await click($("main [data-show-pane-button]"));
    await act(async () => { await vi.dynamicImportSettled(); });
    const membersTab = $("[data-pane-people] > [role=tab]");
    if (membersTab && !$("[data-people-list]")) await click(membersTab);
    await found(() => $("[data-people-list]"));
    return [...document.querySelectorAll<HTMLElement>("[data-people-list] [data-group-job]")];
  };

  it("opens a group without helpers directly on Activity", async () => {
    const group = { ...teamRoom(), id: "studio", threadId: "studio-chat", memberIds: [nova.id], setupCompletedAt: 1 };
    await boot({ groups: [group] });
    await act(async () => store.dispatch!({ type: "select", id: group.id }));
    const workers = vi.spyOn(workerRows, "WorkerPage");
    await click($("main [data-show-pane-button]"));
    await found(tab);
    expect(tab()?.getAttribute("aria-selected")).toBe("true");
    expect(workers.mock.calls.every(([props]) => props.kept)).toBe(true);
  });

  it("keeps an Activity pick through close and chat switches without a Workers flash or a saved pick", async () => {
    const helper: Message = { id: "h", role: "bot", kind: "launch", at: minute, text: "Launched Review\nLabel: Review\nSession: 33333333-0000-4000-8000-000000000003" };
    const group = { ...teamRoom([], [helper]), id: "review", threadId: "review-chat", memberIds: [nova.id], setupCompletedAt: 1 };
    await boot({ groups: [group] });
    const select = (id: string) => act(async () => store.dispatch!({ type: "select", id }));
    await select(group.id);
    const toggle = () => click($("main [data-show-pane-button]"));
    await toggle();
    await found(tab);
    expect($("[data-people-list] [data-member-worker]")?.textContent).toContain("Review");
    await click(tab());
    const workers = vi.spyOn(workerRows, "WorkerPage");
    await toggle();
    await toggle();
    expect(tab()?.getAttribute("aria-selected")).toBe("true");
    await select(nova.id);
    expect(tab()).toBeNull();
    await select(group.id);
    expect(tab()?.getAttribute("aria-selected")).toBe("true");
    expect(workers.mock.calls.filter(([props]) => props.source?.jobs)).toEqual([]);
    for (const key of ["omb-pane-tabs", "omb-pane-tab"]) expect(localStorage.getItem(key) ?? "").not.toContain("activity");
    await click($("[data-pane-people] > [role=tab]"));
    await toggle();
    await toggle();
    expect(tab()?.getAttribute("aria-selected")).toBe("false");
  });

  it("points each simultaneous reply at the shared question even after an earlier interrupted turn", async () => {
    const bots = ["Nova", "Sage", "Rin"].map(name => ({ ...nova, name, id: name.toLowerCase(), threadId: name + "-thread" }));
    const messages: Message[] = [
      line("old", ben, "@Nova check a file"),
      { id: "read", role: "bot", kind: "activity", from: { botId: "nova", name: "Nova", color: "blue" }, at: minute + 1, tool: { name: "Read", ok: true }, turnLineId: "old" },
      { ...line("question", ben, "@Nova @Sage @Rin which cover is best?"), at: minute + 2 },
    ];
    const group = { ...teamRoom([ben], messages), memberIds: bots.map(bot => bot.id), busyBotId: "nova",
      replying: bots.map(bot => ({ id: bot.id, since: minute + 3, slot: "room-reply-" + bot.id })) };
    await boot({ groups: [group], route: call => call.path === "/api/bots?messages=200" ? reply({ bots, groups: [group] }) : undefined });
    await sendFrame({ kind: "hello", resumed: false, cursor: "c0" });
    await act(async () => store.dispatch!({ type: "select", id: group.id }));
    const replies = await openActivity();
    expect(targets()).toEqual(["question", "question", "question"]);
    for (const [index, row] of replies.entries()) {
      expect(row.textContent).toContain(bots[index]!.name + " is working for Ben");
      await click(row);
      expect($("[data-mid=question]")?.lastElementChild?.classList.contains("ring-2")).toBe(true);
    }
  });

  const jobStates = () => [...document.querySelectorAll<HTMLElement>("[data-activity-row]")]
    .filter(row => !["done", "failed", "cancelled"].includes(row.dataset.jobState ?? ""))
    .map(row => [row.dataset.activityRow, row.dataset.jobState, row.dataset.target]);

  async function joinedWorkers() {
    const id = "joined-offline";
    const me = { id: "seat", name: "Member" };
    const bot = { id: "review", name: "Review", color: "blue" };
    const state = { version: 1, roomName: "Group", instructions: "", host: "Host", people: [me], me, bots: [bot], teamBots: [] };
    const client = new GuestClient({ bases: () => [], joiner: () => ({ name: me.name, device: "test" }) });
    const follow = (person = me) => {
      saveJoined(id, "test.invalid", person, "test");
      const sync = { link: "live" as const, stopped: false, req: null, timer: null, tries: 0, needsSnapshot: false, snapshotting: null, reacts: false, undropped: false };
      client["syncs"].set(id, sync);
      return sync;
    };
    let sync = follow();
    const frame = (value: unknown) => client["frame"](id, sync, "test", JSON.stringify(value));
    const status = (delta: Record<string, unknown> = {}) => frame({ kind: "status", working: [], online: [me.id], ...delta });
    const link = async (next: "live" | "offline") => {
      client["setLink"](id, sync, next);
      await joinedFrame(id);
      expect(client.room(id)).toMatchObject({ link: next, working: [], waiting: [] });
    };
    const ask = { seq: 1, id: "ask", at: minute, author: { kind: "host", id: "host", name: "Host" }, text: "Check" };
    const answer = { seq: 2, id: "answer", at: minute + 1, author: { kind: "bot", ...bot }, text: "Ready?", turnRootId: ask.id };
    await frame({ kind: "state", state });
    await frame({ kind: "entry", entry: ask });
    await frame({ kind: "entry", entry: answer });
    await status({ waiting: [bot.id] });
    await boot({ route: call => {
      if (call.path === "/api/joined/rooms") return reply({ rooms: client.rooms() });
      if (call.path === `/api/joined/rooms/${id}`) return reply({ room: client.room(id) });
    } });
    await act(async () => store.dispatch!({ type: "select", id: `joined:${id}` }));
    await found(() => $("[data-mid=answer]"));
    await openActivity();
    expect($("[data-activity-list]")).toBeTruthy();
    return { id, me, bot, state, client, frame, status, link, ask, answer, rejoin: (person = me) => { sync = follow(person); } };
  }

  it("keeps disconnected group questions unreachable until a complete status arrives", async () => {
    const { id, bot, status, link, frame, answer, client } = await joinedWorkers();
    const waiting = [["answer", "waiting", "answer"]];
    const lost = [["answer", "unreachable", "answer"]];
    expect(jobStates()).toEqual(waiting);
    await link("offline");
    expect(jobStates()).toEqual(lost);
    await link("live");
    expect(jobStates()).toEqual(lost);
    await status({ working: "invalid" });
    await joinedFrame(id);
    expect(jobStates()).toEqual(lost);
    await status({ offset: 0, more: true, helpers: [{ id: "part", botId: bot.id, pc: "Home", state: "working", at: minute }] });
    await joinedFrame(id);
    expect(jobStates()).toEqual(lost);
    await status({ waiting: [bot.id] });
    await joinedFrame(id);
    expect(jobStates()).toEqual(waiting);
    await link("offline");
    await link("live");
    await frame({ kind: "entry", entry: { ...answer, seq: 3, id: "stop", askEnd: "cancelled", text: "Stopped" } });
    await joinedFrame(id);
    expect(jobStates()).toEqual([]);
    await status({ working: [{ id: bot.id, since: minute + 5 }] });
    await joinedFrame(id);
    expect(jobStates()).toEqual([["live:review", "working", undefined]]);
    await link("offline");
    await link("live");
    expect(jobStates()).toEqual([["live:review", "unreachable", undefined]]);
    await status();
    await joinedFrame(id);
    expect(jobStates()).toEqual([]);
    client.stop();
  });

  it("does not move a disconnected group question to a new answer while catching up", async () => {
    const { id, bot, status, link, frame, ask, answer, client } = await joinedWorkers();
    await link("offline");
    await link("live");
    expect(jobStates()).toEqual([["answer", "unreachable", "answer"]]);
    await frame({ kind: "entry", entry: { ...ask, seq: 3, id: "more" } });
    await frame({ kind: "entry", entry: { ...answer, seq: 4, id: "done", turnRootId: "more" } });
    await joinedFrame(id);
    expect(jobStates()).toEqual([]);
    await status({ working: [{ id: bot.id, since: minute + 4 }] });
    await joinedFrame(id);
    await link("offline");
    await link("live");
    expect(jobStates()).toEqual([["live:review", "unreachable", undefined]]);
    await frame({ kind: "entry", entry: { ...answer, seq: 5, id: "failed", turnRootId: "more", askEnd: "failed" } });
    await joinedFrame(id);
    expect(jobStates()).toEqual([]);
    client.stop();
  });

  it("forgets disconnected group work on removal, rejoin, bot transfer and seat replacement", async () => {
    const { id, bot, me, status, link, frame, client, state, rejoin } = await joinedWorkers();
    await status({ working: [{ id: bot.id, since: minute + 6 }] });
    await joinedFrame(id);
    await link("offline");
    expect(jobStates()).toHaveLength(1);
    await frame({ kind: "ended" });
    await joinedFrame(id);
    expect(client.room(id)?.status).toBe("removed");
    expect(jobStates()).toEqual([]);
    rejoin();
    await frame({ kind: "state", state });
    await joinedFrame(id);
    expect(jobStates()).toEqual([]);
    const peer = { id: "peer", name: "Guest" };
    const remote = { ...bot, owner: peer.id };
    const roster = { ...state, version: 2, people: [me, peer], bots: [], teamBots: [remote] };
    await frame({ kind: "state", state: roster });
    await status({ online: [me.id, peer.id], working: [{ id: bot.id, since: minute }] });
    await joinedFrame(id);
    expect(jobStates()).toEqual([["live:review", "working", undefined]]);
    await status();
    await joinedFrame(id);
    expect(jobStates()).toEqual([["live:review", "unreachable", undefined]]);
    await frame({ kind: "state", state: { ...roster, version: 3, teamBots: [{ ...remote, owner: me.id }] } });
    await joinedFrame(id);
    expect(jobStates()).toEqual([]);
    await frame({ kind: "state", state: { ...roster, version: 4 } });
    await joinedFrame(id);
    expect(jobStates()).toEqual([]);
    await status({ online: [me.id, peer.id], working: [{ id: bot.id, since: minute }] });
    await joinedFrame(id);
    await link("offline");
    expect(jobStates()).toHaveLength(1);
    client.stop();
    const other = { ...me, id: "new-seat" };
    rejoin(other);
    const replaced = { ...roster, me: other, people: [other, peer] };
    await frame({ kind: "state", state: replaced });
    await joinedFrame(id);
    expect(jobStates()).toEqual([]);
    await status({ online: [other.id, peer.id], working: [{ id: bot.id, since: minute }] });
    await joinedFrame(id);
    await link("offline");
    expect(jobStates()).toHaveLength(1);
    client["end"](id, "test", "left");
    await joinedFrame(id);
    expect(client.room(id)?.status).toBe("left");
    expect(jobStates()).toEqual([]);
    rejoin(other);
    await frame({ kind: "state", state: replaced });
    await joinedFrame(id);
    expect(jobStates()).toEqual([]);
    client.stop();
  });

  it.each([true, false])("keeps disconnected group peers unreachable with local bots %s", async withLocal => {
    const peer = { id: "person", name: "Member" };
    const bot = { id: "peer", owner: peer.id, name: "Review", color: "blue" };
    const roomId = "r1";
    let stream: EventEmitter | undefined;
    configureRoomDoor({
      hostName: () => "Host",
      store: { groups: [], onChange: () => () => {} } as unknown as RoomDoorDeps["store"],
    });
    onTestFinished(() => {
      stream?.emit("close");
      configureRoomDoor(null);
      onDoorStreamsChanged(null);
    });
    const presence = (ids?: string[]) => {
      if (ids) {
        if (!stream) {
          stream = new EventEmitter();
          openDoorStream(roomId, peer.id, stream as ServerResponse);
        }
        setTeamBotsWorking(roomId, peer.id, ids);
      } else {
        stream?.emit("close");
        stream = undefined;
      }
      return { name: "Group", people: [peer], joins: [], teamBots: [bot], online: onlinePeople(roomId), working: teamBotsWorking(roomId) };
    };
    const group = { ...teamRoom(), memberIds: withLocal ? [nova.id] : [], setupCompletedAt: 1, room: presence([bot.id]) };
    const patch = (room: typeof group.room) => sendFrame({ kind: "group", group: { id: group.id, room } });
    await boot({ groups: [group], route: call => call.path === "/api/bots?messages=200" ? reply({ bots: [nova], groups: [group] }) : undefined });
    await sendFrame({ kind: "hello", resumed: false, cursor: "c0" });
    await act(async () => store.dispatch!({ type: "select", id: group.id }));
    await openActivity();
    const active = [["live:peer", "working", undefined]];
    const lost = [["live:peer", "unreachable", undefined]];
    expect(jobStates()).toEqual(active);
    await patch(presence());
    expect(store.groups.find(item => item.id === group.id)?.room).toMatchObject({ working: [], online: [] });
    expect(jobStates()).toEqual(lost);
    await patch(presence());
    expect(jobStates()).toEqual(lost);
    await patch(presence([]));
    expect(jobStates()).toEqual([]);
    await patch(presence([bot.id]));
    expect(jobStates()).toEqual(active);
    await patch(presence([]));
    expect(jobStates()).toEqual([]);
    await patch(presence());
    expect(jobStates()).toEqual([]);
    await patch(presence([bot.id]));
    await patch(presence());
    expect(jobStates()).toEqual(lost);
    await patch({ ...presence(), people: [] });
    expect(jobStates()).toEqual([]);
    await patch(presence());
    expect(jobStates()).toEqual([]);
    await patch(presence([bot.id]));
    await patch(presence());
    expect(jobStates()).toEqual(lost);
    await sendFrame({ kind: "group", group: { id: group.id, hosted: { roomId: "other" }, room: presence() } });
    expect(jobStates()).toEqual([]);
    await patch(presence([bot.id]));
    await patch(presence());
    expect(jobStates()).toEqual(lost);
    await sendFrame({ kind: "group", group: { id: group.id, dm: true, room: presence() } });
    expect(jobStates()).toEqual([]);
  });

  async function jumpsTo(row: HTMLElement, id: string) {
    await click(row);
    expect(document.activeElement).toBe($(`[data-mid="${id}"]`));
    expect($(`[data-mid="${id}"]`)?.classList.contains("ring-2")).toBe(true);
    expect(row.getAttribute("aria-current")).toBe("true");
  }

  describe.each(["local", "host", "joined"] as const)("%s activity", (side) => {
    const novaBot = { kind: "bot" as const, id: "nova", name: "Nova" };
    const bot = side === "local" ? novaBot : { kind: "bot" as const, ...mochi };
    const turn = (n: number): Message[] => [
      { ...line(`a${n}`, ben, `@${bot.name} task ${n}`), at: minute + n * 60_000 },
      { id: `r${n}`, role: "bot", kind: "text", text: `@Ben **Report** ${n}`, at: minute + n * 60_000 + 30_000,
        ...(side === "local" ? { from: { botId: bot.id, name: bot.name, color: "blue" as const } } : { author: bot }),
        replyToId: `a${n}`, roomEntryId: `e-r${n}` },
    ];
    const older = Array.from({ length: 10 }, (_, i) => i).flatMap(turn);
    const recent = [...[10, 11, 12].flatMap(turn), { ...line("quote", ben, "Thanks"), at: minute + 13 * 60_000, replyToId: "r10" }];
    const view = { ...joinedView("joined", "live"), state: { roomName: "Design team", host: "Ada", people: [ben], teamBots: [mochi] } };
    const first = ["r12", "r11", "r10"];
    const all = [...first, ...Array.from({ length: 10 }, (_, i) => `r${9 - i}`)];
    const open = async () => {
      let live = recent;
      const group: Group = { ...teamRoom([ben], recent), memberIds: side === "local" ? ["nova"] : [], hasMore: true, room: { name: "Design team", people: [ben], joins: [], teamBots: [mochi] } };
      const groups = side === "joined" ? [] : [group];
      await boot({ groups, route: ({ path }) => {
        if (path === "/api/bots?messages=200") return reply({ bots: [nova], groups });
        if (path === "/api/joined/rooms") return reply({ rooms: [view] });
        if (path === "/api/joined/rooms/r9/older") return reply({ more: true });
        if (path.startsWith("/api/joined/rooms/r9")) {
          const expanded = path.includes("?limit=");
          const feed = expanded ? [...older, ...live] : live;
          return reply({ room: { ...view, entries: feed.map((row, i) => ({ ...row, seq: i + (expanded ? 1 : 21) })), hasMore: !expanded } });
        }
        if (path.includes("before=a10")) return reply({ messages: older, hasMore: false });
        if (path.includes("around=r9")) return reply({ messages: [...older, ...live], hasMore: false });
        return undefined;
      } });
      await sendFrame({ kind: "hello", resumed: false, cursor: "c0" });
      await act(async () => store.dispatch!({ type: "select", id: side === "joined" ? "joined:r9" : "g1" }));
      await found(() => $("[data-mid=quote]"));
      await openActivity();
      expect(targets()).toEqual(first);
      expect(rows()[0]!.textContent).toContain(`${bot.name} answered Ben`);
      expect(rows()[0]!.textContent).toContain("Report 12");
      expect(rows()[0]!.textContent).not.toMatch(/@|\*|PC|Done/);
      return async () => {
        live = [...live, ...turn(14)];
        if (side === "joined") await joinedFrame("r9");
        else for (const message of turn(14)) await sendFrame({ kind: "message", threadId: group.threadId, message });
      };
    };

    it.each(["row", "quote"])("keeps its three rows through a %s click, transcript paging and a margin press", async (source) => {
      const arrive = await open();
      await click(source === "row" ? rows()[2] : $('[data-mid=quote] button[title="Jump to original message"]'));
      if (side === "local") expect($("[data-mid=r10]")?.lastElementChild?.classList.contains("ring-2")).toBe(true);
      else expect(document.activeElement).toBe($("[data-mid=r10]"));
      expect(targets()).toEqual(first);
      const chat = $("[data-orbit-transcript]")!;
      if (side === "joined") await act(async () => { chat.dispatchEvent(new Event("scroll")); });
      else await act(async () => store.dispatch!({ type: "olderMessages", threadId: "g1-thread", before: "a10", messages: older, hasMore: false }));
      expect($("[data-mid=r9]")).not.toBeNull();
      await click(chat);
      await act(async () => { chat.dispatchEvent(new WheelEvent("wheel", { deltaY: -50, bubbles: true })); });
      expect(targets()).toEqual(first);
      await arrive();
      expect(targets()).toEqual(["r14", ...first]);
    });

    it("pages at its own end independently and lands on an answer outside the chat", async () => {
      await open();
      const list = $("[data-activity-list]")!;
      Object.defineProperties(list, { scrollHeight: { value: 360 }, clientHeight: { value: 240 } });
      list.scrollTop = 120;
      await act(async () => { list.dispatchEvent(new Event("scroll")); });
      expect(targets()).toEqual(all);
      expect($("[data-mid=r9]")).toBeNull();
      await click(rows()[3]);
      expect(rows()[3]!.getAttribute("aria-current")).toBe("true");
      expect(targets()).toEqual(all);
      if (side === "local") expect($("[data-mid=r9]")?.lastElementChild?.classList.contains("ring-2")).toBe(true);
      else expect(document.activeElement).toBe($("[data-mid=r9]"));
    });
  });

  it("shows shared Home rounds without exposing a private pane or a nonmember job", async () => {
    const group: Group = {
      ...teamRoom([ben], []), memberIds: ["nova"], busyBotId: "nova",
      helpers: [
        { id: "one", botId: "nova", pc: "Home", state: "done", at: minute },
        { id: "two", botId: "nova", pc: "Home", state: "queued", at: minute + 1, after: "one" },
        { id: "private", botId: "unrelated", pc: "Away", state: "working", at: minute },
      ],
    };
    await boot({ groups: [group] });
    await act(async () => store.dispatch!({ type: "select", id: "g1" }));
    const shared = (await openWorkers()).filter(row => row.dataset.groupJob?.startsWith("helper:"));
    expect(shared.map(row => [row.dataset.groupJob, row.dataset.jobState])).toEqual([["helper:two", "queued"]]);
    expect(shared[0]!.closest("li")?.previousElementSibling?.getAttribute("data-room-bot")).toBe("nova");
    expect(shared[0]!.textContent).toContain("two");
    expect(shared[0]!.textContent).toContain("Home");
    expect(shared[0]!.closest("button")).toBeNull();
    expect(shared[0]!.textContent).not.toContain("No answer posted");
  });

  it("keeps the last confirmed Home finish out of Members and marks a disconnected active job unknown on a joined PC", async () => {
    const view = {
      roomId: "r9", status: "joined", link: "offline", me: ben,
      state: { roomName: "Design team", host: "Ada", people: [ben], bots: [{ id: "pixel", name: "Pixel", color: "blue" }], teamBots: [mochi] },
      helpers: [
        { id: "one", botId: "pixel", pc: "Home", state: "done", at: minute },
        { id: "two", botId: "pixel", pc: "Home", state: "working", at: minute + 1 },
      ],
      working: [], online: [], entries: [],
    };
    await boot({ route: call => {
      if (call.path === "/api/joined/rooms") return reply({ rooms: [view] });
      if (call.path === "/api/joined/rooms/r9") return reply({ room: view });
      return undefined;
    } });
    await act(async () => store.dispatch!({ type: "select", id: "joined:r9" }));
    const helperRows = await openWorkers();
    expect(helperRows.map(row => row.dataset.jobState)).toEqual(["unreachable"]);
    expect(helperRows[0]!.closest("li")?.previousElementSibling?.getAttribute("data-room-bot")).toBe("pixel");
    expect(helperRows[0]!.textContent).toContain("Unknown");
    expect(helperRows[0]!.textContent).toContain("Home");
  });

  it("opens the terminal of my own helper from Members in a joined room, never a teammate's", async () => {
    const helper = { nick: "GARDEN", pc: "Desk", state: "working", at: Date.now() };
    const view = {
      roomId: "r9", status: "joined", link: "live", me: ben, myBots: [{ id: "mochi", botId: "nova" }],
      state: { roomName: "Design team", host: "Ada", people: [ben], bots: [{ id: "pixel", name: "Pixel", color: "blue" }], teamBots: [mochi] },
      helpers: [{ ...helper, id: "mine", botId: "mochi", sessionId: "pane-1" }, { ...helper, id: "theirs", botId: "pixel" }],
      working: [], online: [ben.id], entries: [],
    };
    await boot({ route: call => {
      if (call.path === "/api/bots?messages=200") return reply({ bots: [nova], groups: [] });
      if (call.path === "/api/joined/rooms") return reply({ rooms: [view] });
      if (call.path === "/api/joined/rooms/r9") return reply({ room: view });
      if (call.path === "/api/terminal/pane-counts") return reply({ counts: {}, panes: {}, threads: { "room-task": [{ sessionId: "pane-1", label: "GARDEN | Claude | high", botId: "nova" }] } });
      return undefined;
    } });
    await sendFrame({ kind: "hello", resumed: false, cursor: "c0" });
    await act(async () => {
      store.dispatch!({ type: "configStatus", config: { features: { terminalHost: true } } as never });
      store.dispatch!({ type: "select", id: "joined:r9" });
    });
    const helperRows = await openWorkers();
    const row = (id: string) => helperRows.find((each) => each.dataset.groupJob === `helper:${id}`)!;
    await vi.waitFor(() => expect($('[data-group-job="helper:mine"]')?.tagName).toBe("BUTTON"));
    expect(row("theirs").tagName).toBe("DIV");
    await click($('[data-group-job="helper:mine"]'));
    await act(async () => { await vi.dynamicImportSettled(); });
    await vi.waitFor(() => expect(calls.some(({ path }) => path.startsWith("/api/bots/nova/terminal?") && path.includes("sessionId=pane-1"))).toBe(true));
  });

  it("includes each posted answer once, including a post without an ask, files and pictures", async () => {
    const posted = (id: string, text: string, rest: Partial<Message> = {}): Message => ({
      id, text, role: "bot", kind: "text", at: minute, from: { botId: "nova", name: "Nova", color: "blue" }, ...rest,
    });
    const messages = [
      line("ask", { kind: "host", id: "host", name: "Ada" }, "Check this"),
      posted("progress", "Still going", { turnLineId: "ask" }),
      posted("tool", "", { kind: "activity", tool: { name: "read" } }),
      posted("answer", "```js\nalert(1)\n```\n@Ada **See** [the report](https://example.org).", { turnLineId: "ask", turnEnd: true }),
      posted("picture", "", { kind: "screen", turnEnd: true, turnLineId: "ask" }),
      posted("file", "", { roomFiles: [{ id: "doc", name: "Plan.pdf", bytes: 42, type: "application/pdf" }], roomEntryId: "doc" }),
      posted("post", "Ready to go", { roomEntryId: "post" }),
    ];
    await boot({ groups: [{ ...teamRoom([], messages), memberIds: ["nova"] }] });
    await act(async () => store.dispatch!({ type: "select", id: "g1" }));
    const entries = await openActivity();
    expect(targets()).toEqual(["post", "file", "picture", "answer"]);
    expect(entries[0]!.textContent).toContain("Nova posted");
    expect(entries[1]!.textContent).toContain("Plan.pdf");
    expect(entries[2]!.querySelector(".activity-shot svg")).toBeTruthy();
    expect(entries[2]!.textContent).not.toContain("Picture");
    expect(entries[2]!.getAttribute("aria-label")).toContain("Picture");
    expect(entries[3]!.textContent).toContain("Nova answered you");
    expect(entries[3]!.textContent).toContain("See the report.");
    expect(entries[3]!.textContent).not.toMatch(/alert|@|\*|https/);
    entries[0]!.focus();
    await act(async () => { entries[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
    expect(document.activeElement).toBe(entries[1]);
  });

  it("moves the live turn to the top of the answers and keeps its selection", async () => {
    const from = { botId: "nova", name: "Nova", color: "blue" } as const;
    const messages: Message[] = [line("ask", ben, "@Nova check this"), { id: "step", at: minute, role: "bot", kind: "activity", tool: { name: "read" }, from, turnLineId: "ask" }];
    const group = { ...teamRoom([ben], messages), memberIds: [nova.id], busyBotId: nova.id };
    await boot({ groups: [group], route: call => call.path === "/api/bots?messages=200" ? reply({ bots: [nova], groups: [group] }) : undefined });
    await sendFrame({ kind: "hello", resumed: false, cursor: "c0" });
    await act(async () => store.dispatch!({ type: "select", id: "g1" }));
    const [row] = await openActivity();
    expect(row!.textContent).toContain("Nova is working for Ben");
    expect(targets()).toEqual(["ask"]);
    await click(row);
    expect($("[data-mid=ask]")?.lastElementChild?.classList.contains("ring-2")).toBe(true);
    const answer = { id: "end", at: minute + 1_000, role: "bot", kind: "text", text: "All set", from, turnLineId: "ask", turnEnd: true };
    await sendFrame({ kind: "message", threadId: group.threadId, message: answer });
    await sendFrame({ kind: "group", group: { ...group, busyBotId: null, messages: [...messages, answer] } });
    expect(targets()).toEqual(["end"]);
    expect(rows()[0]!.getAttribute("aria-current")).toBe("true");
  });

  it("lists a local bot and a finished answer in a joined room", async () => {
    const view = {
      roomId: "r9", status: "joined", link: "live", me: { id: "p-ben", name: "Ben" },
      state: { roomName: "Design team", host: "Ada", people: [{ id: "p-ben", name: "Ben" }], answers: { kind: "mentions" }, bots: [{ id: "pixel", name: "Pixel", color: "blue" }], teamBots: [mochi] },
      myBots: [{ id: "mochi", botId: "local-mochi", working: true, since: Date.now() - 5_000 }], working: [], online: ["p-ben"],
    };
    const entries = [
      { seq: 1, id: "j1", at: minute, author: { kind: "host", id: "host", name: "Ada" }, text: "@Pixel check CI" },
      { seq: 2, id: "j2", at: minute + 60_000, author: { kind: "bot", id: "pixel", name: "Pixel" }, text: "CI is green", turnRootId: "j1" },
      { seq: 3, id: "j3", at: minute + 120_000, author: ben, text: "@Mochi summarize the thread" },
    ];
    await boot({ route: (call) => {
      if (call.path === "/api/joined/rooms") return reply({ rooms: [view] });
      if (call.path === "/api/joined/rooms/r9") return reply({ room: { ...view, entries } });
      return undefined;
    } });
    await act(async () => store.dispatch!({ type: "select", id: "joined:r9" }));
    await vi.waitFor(() => expect($("[data-mid=j3]")).not.toBeNull());
    expect($("[data-activity-list]")).toBeNull();
    const rows = await openActivity();
    expect(rows[0]!.textContent).toContain("Mochi is working");
    expect(rows[1]!.textContent).toContain("Pixel answered Ada");
    expect($("[data-side-panel]")!.textContent).not.toMatch(/token|\$/i);
    expect($("[data-pane-tool=media]")).toBeNull();
  });

  it("shows a joined PC the host bot waiting on a person, as the host sees it, and jumps to its question", async () => {
    const view = {
      roomId: "r9", status: "joined", link: "live", me: { id: "p-ben", name: "Ben" },
      state: { roomName: "Design team", host: "Ada", people: [{ id: "p-ben", name: "Ben" }], answers: { kind: "mentions" }, bots: [{ id: "pixel", name: "Pixel", color: "blue" }], teamBots: [] },
      myBots: [], working: [], online: ["p-ben"], waiting: ["pixel"],
    };
    const entries = [
      { seq: 1, id: "j1", at: minute, author: ben, text: "@Pixel pick a headline" },
      { seq: 2, id: "j2", at: minute + 1_000, author: { kind: "bot", id: "pixel", name: "Pixel" }, text: "Bold or calm?", replyToId: "j1" },
    ];
    await boot({ route: (call) => {
      if (call.path === "/api/joined/rooms") return reply({ rooms: [view] });
      if (call.path === "/api/joined/rooms/r9") return reply({ room: { ...view, entries } });
      return undefined;
    } });
    await act(async () => store.dispatch!({ type: "select", id: "joined:r9" }));
    await vi.waitFor(() => expect($("[data-mid=j1]")).not.toBeNull());
    const rows = await openActivity();
    expect(rows[0]!.textContent).toContain("Pixel needs someone");
    await jumpsTo(rows[0]!, "j2");
  });

  it("shows a teammate's live bot above its answer on the host", async () => {
    const ask = line("m1", { kind: "host", id: "host", name: "Ben" }, "@Mochi draft the notes");
    const answer = { ...line("m2", { kind: "bot", id: "mochi", name: "Mochi", owner: "p-ada" } as never, "Notes are up"), role: "bot" as const, replyToId: "m1", at: minute + 30_000 };
    const theirs = { ...line("m3", { kind: "person", id: "p-ada", name: "Ada" }, "@Mochi and the agenda"), at: minute + 60_000 };
    const room = { ...teamRoom([{ id: "p-ada", name: "Ada" }], [ask, answer, theirs]), defaultResponder: { kind: "everyone" }, room: { name: "Design team", people: [{ id: "p-ada", name: "Ada" }], joins: [], teamBots: [{ ...mochi, owner: "p-ada" }], working: [{ id: "mochi", since: Date.now() }], online: ["p-ada"] } } as unknown as Group;
    await boot({ groups: [room] });
    await act(async () => store.dispatch!({ type: "select", id: "g1" }));
    await vi.waitFor(() => expect($("[data-mid=m3]")).not.toBeNull());
    const rows = await openActivity();
    expect(rows[0]!.textContent).toContain("Mochi is working");
    expect(rows[1]!.textContent).toContain("Mochi answered you");
  });
  // what a host bot is doing and how an ask ended, from a teammate's seat
  let rooms = 0;
  const feedbackView = (working: unknown[], people = [{ id: "p-ben", name: "Ben" }, { id: "p-mina", name: "Mina" }], roomId = `fb${++rooms}`) => ({
    roomId, status: "joined", link: "live", me: { id: "p-ben", name: "Ben" },
    state: { roomName: "Design team", host: "Ada", people, answers: { kind: "mentions" }, bots: [{ id: "scout", name: "Scout", color: "blue" }], teamBots: [] },
    myBots: [], working, online: ["p-ben"],
  });
  async function joinedFeedback(view: ReturnType<typeof feedbackView>, entries: unknown[], locale: "en" | "ko" = "en") {
    await boot({ locale, route: (call) => {
      if (call.path === "/api/joined/rooms") return reply({ rooms: [view] });
      if (call.path === `/api/joined/rooms/${view.roomId}`) return reply({ room: { ...view, entries } });
      return undefined;
    } });
    await act(async () => store.dispatch!({ type: "select", id: `joined:${view.roomId}` }));
    await vi.waitFor(() => expect($("[data-mid=j1]")).not.toBeNull());
  }
  const mina = { kind: "person" as const, id: "p-mina", name: "Mina" };
  const scout = { kind: "bot" as const, id: "scout", name: "Scout" };
  const presence = () => $(".turn-presence")?.textContent ?? "";

  it.each(["empty", "request", "read", "unchanged"])("ends a joined jump when the older page fails or is missing (%s)", async failure => {
    const view = feedbackView([{ id: scout.id, since: minute + 3000, askId: "missing" }]);
    const base = "/api/joined/rooms/" + view.roomId;
    const recent = { seq: 2, id: "recent", at: minute + 1000, author: mina, text: "A later note" };
    const ask = { seq: 1, id: "missing", at: minute, author: mina, text: "@Scout the first photo?" };
    let arrived = false;
    await boot({ route: ({ path }) => {
      if (path === "/api/joined/rooms") return reply({ rooms: [view] });
      if (path === base + "/older") return failure === "request" ? reply({}, 500) : reply({ more: failure !== "empty" });
      if (path.startsWith(base)) {
        if (!arrived && path.includes("?limit=") && failure === "read") return reply({}, 500);
        return reply({ room: { ...view, entries: arrived ? [ask, recent] : [recent], hasMore: !arrived } });
      }
    } });
    await act(async () => store.dispatch!({ type: "select", id: "joined:" + view.roomId }));
    await found(() => $("[data-mid=recent]"));
    const [row] = await openActivity();
    expect(row?.dataset.target).toBe("missing");
    await click(row);
    expect(asked("POST", base + "/older")).toHaveLength(1);
    arrived = true;
    await joinedFrame(view.roomId);
    await found(() => $("[data-mid=missing]"));
    expect(document.activeElement).not.toBe($("[data-mid=missing]"));
    expect($("[data-mid=missing]")?.classList.contains("ring-2")).toBe(false);
  });

  it("says on a joined PC whose ask a host bot works on and its step, in the chat line and the Activity row", async () => {
    await joinedFeedback(feedbackView([{ id: "scout", since: Date.now() - 96_000, asker: "person:p-mina", step: "readingFile" }]), [{ seq: 1, id: "j1", at: minute, author: mina, text: "@Scout check the deploy logs" }]);
    await vi.waitFor(() => expect(presence()).toContain("Scout is working on Mina's ask · Reading a file"));
    const [row] = await openActivity();
    expect(row!.textContent).toContain("Scout is working for Mina");
    expect(row!.textContent).toContain("Reading a file");
    await jumpsTo(row!, "j1");
  });

  it("counts each bot on a joined PC from its own start through every step, its own bot's and the host's", async () => {
    const view = feedbackView([{ id: "scout", since: Date.now() - 300_000, stepAt: Date.now() - 40_000 }]);
    Object.assign(view, { myBots: [{ id: "mochi", botId: "local-mochi", working: true, since: Date.now() - 200_000 }] });
    Object.assign(view.state, { teamBots: [mochi] });
    const entries = [{ seq: 1, id: "j1", at: minute, author: mina, text: "@Scout @Mochi check the deploy logs" }];
    await boot({ route: ({ path }) => {
      if (path.startsWith("/api/bots?")) return reply({ bots: [nova], groups: [], computerControl: {} });
      if (path === "/api/joined/rooms") return reply({ rooms: [view] });
      return path === `/api/joined/rooms/${view.roomId}` ? reply({ room: { ...view, entries } }) : undefined;
    } });
    await sendFrame({ kind: "hello", resumed: false, cursor: "c0" });
    await act(async () => store.dispatch!({ type: "select", id: `joined:${view.roomId}` }));
    const seconds = () => Array.from(document.querySelectorAll(".turn-presence"), (row) => {
      const [, m = "0", s] = row.textContent!.match(/(?:(\d+)m )?(\d+)s/) ?? [];
      return Number(m) * 60 + Number(s);
    });
    await vi.waitFor(() => expect(seconds()).toHaveLength(2));
    const near = (value: number | undefined, wanted: number) => expect(Math.abs(value! - wanted)).toBeLessThanOrEqual(3);
    vi.useFakeTimers({ toFake: ["Date"] });
    // the clocks redraw at once when the page is looked at again, a second later
    const redraw = () => {
      vi.setSystemTime(Date.now() + 1000);
      return act(async () => document.dispatchEvent(new Event("visibilitychange")));
    };
    near(seconds()[0], 200);
    near(seconds()[1], 300);
    await sendFrame({ kind: "room.step", roomId: view.roomId, id: "mochi", at: Date.now() - 20_000 });
    await sendFrame({ kind: "room.step", roomId: view.roomId, id: "scout", at: Date.now() });
    const [mochiAt, scoutAt] = seconds();
    for (let i = 0; i < 4; i++) await redraw();
    expect(seconds()).toEqual([mochiAt! + 4, scoutAt! + 4]);
  });

  it("uses the host's exact ask even when a later request names the same bot", async () => {
    await joinedFeedback(feedbackView([{ id: "scout", since: Date.now(), asker: "person:p-mina", askId: "j1" }]), [
      { seq: 1, id: "j1", at: minute, author: mina, text: "@Scout review the draft" },
      { seq: 2, id: "j2", at: minute + 1_000, author: mina, text: "@Scout review the cover" },
    ]);
    const [row] = await openActivity();
    await jumpsTo(row!, "j1");
  });

  it("says your ask, and the line alone before the first step", async () => {
    await joinedFeedback(feedbackView([{ id: "scout", since: Date.now() - 2_000, asker: "person:p-ben" }]), [{ seq: 1, id: "j1", at: minute, author: ben, text: "@Scout check the deploy logs" }]);
    await vi.waitFor(() => expect(presence()).toContain("Scout is working on your ask…"));
    expect((await openActivity())[0]!.textContent).toContain("Scout is working for you");
  });

  it("keeps today's working line from an older host that sends neither whose ask nor a step", async () => {
    await joinedFeedback(feedbackView([{ id: "scout", since: Date.now() - 2_000 }]), [{ seq: 1, id: "j1", at: minute, author: ben, text: "@Scout check the deploy logs" }]);
    await vi.waitFor(() => expect(presence()).toContain("Scout is working…"));
    expect(presence()).not.toMatch(/undefined|ask/);
    const [row] = await openActivity();
    expect(row!.textContent).toContain("Scout is working");
    expect(row!.textContent).not.toMatch(/undefined|PC/);
    await jumpsTo(row!, "j1");
  });

  it("names who stopped an ask and why one failed, on its line; an older host's line stands", async () => {
    const end = (id: string, seq: number, ask: string, text: string, askEnd: string, askWhy?: string) => ({ seq, id, at: minute + seq * 1_000, author: scout, text, replyToId: ask, askEnd, ...(askWhy ? { askWhy } : {}) });
    await joinedFeedback(feedbackView([]), [
      { seq: 1, id: "j1", at: minute, author: ben, text: "@Scout open a PR that restores the pool size" },
      end("j2", 2, "j1", "Scout couldn't finish this.", "failed", "stalled"),
      { seq: 3, id: "j3", at: minute + 3_000, author: mina, text: "@Scout try again with the gh CLI" },
      end("j4", 4, "j3", "Cancelled.", "cancelled", "host"),
      { seq: 5, id: "j5", at: minute + 5_000, author: ben, text: "@Scout one more time" },
      end("j6", 6, "j5", "Cancelled.", "cancelled", "person:p-ben"),
      { seq: 7, id: "j7", at: minute + 7_000, author: mina, text: "@Scout and the docs" },
      end("j8", 8, "j7", "Cancelled.", "cancelled", "person:p-mina"),
      { seq: 9, id: "j9", at: minute + 9_000, author: mina, text: "@Scout last try" },
      end("j10", 10, "j9", "Cancelled.", "cancelled"),
      { seq: 11, id: "j11", at: minute + 11_000, author: ben, text: "@Scout read it" },
      end("j12", 12, "j11", "Scout couldn't finish this.", "failed", "C:\\Users\\ada\\plan.md"),
    ]);
    const said = (id: string) => $(`[data-mid=${id}]`)!.textContent;
    expect(said("j2")).toContain("Scout couldn't finish this: it stopped answering partway. You can ask again.");
    expect(said("j4")).toContain("Ada stopped this.");
    expect(said("j6")).toContain("You stopped this.");
    expect(said("j8")).toContain("Mina stopped this.");
    expect(said("j10")).toContain("Cancelled.");
    expect(said("j12")).toContain("Scout couldn't finish this.");
    expect($("main")!.textContent).not.toMatch(/plan\.md|undefined/);
  });

  it("words the new lines in Korean", async () => {
    await joinedFeedback(feedbackView([{ id: "scout", since: Date.now() - 2_000, asker: "person:p-mina", step: "runningCommand" }]), [
      { seq: 1, id: "j1", at: minute, author: ben, text: "@Scout open a PR" },
      { seq: 2, id: "j2", at: minute + 1_000, author: scout, text: "Cancelled.", replyToId: "j1", askEnd: "cancelled", askWhy: "host" },
      { seq: 3, id: "j3", at: minute + 2_000, author: ben, text: "@Scout again" },
      { seq: 4, id: "j4", at: minute + 3_000, author: scout, text: "Scout couldn't finish this.", replyToId: "j3", askEnd: "failed", askWhy: "timeout" },
    ], "ko");
    await vi.waitFor(() => expect(presence()).toContain("Mina 님 요청으로 Scout 작업 중 · 명령 실행 중"));
    expect($("[data-mid=j2]")!.textContent).toContain("Ada 님이 멈췄어요.");
    expect($("[data-mid=j4]")!.textContent).toContain("Scout 봇이 끝내지 못했어요. 시간이 다 됐어요. 다시 물어볼 수 있어요.");
    const activity = await openActivity();
    expect(activity[0]!.textContent).toContain("Mina 님 요청으로 작업 중");
    expect(activity[1]!.textContent).toContain("끝내지 못함");
    expect(activity[2]!.textContent).toContain("중지됨");
    expect(targets().slice(1)).toEqual(["j3", "j1"]);
  });

  async function switchToEnglish() {
    await click(button("앱 설정"));
    await click(await found(() => button("일반")));
    await click(await found(() => button("English")));
    expect($("[role=radiogroup][aria-label=Language] [aria-checked=true]")?.textContent).toBe("English");
    await click(button("Close Settings"));
  }

  it("joined shows an English stop line after switching from Korean to English", async () => {
    await joinedFeedback(feedbackView([]), [
      { seq: 1, id: "j1", at: minute, author: ben, text: "@Scout check the notes" },
      { seq: 2, id: "j2", at: minute + 1_000, author: scout, text: "Cancelled.", replyToId: "j1", askEnd: "cancelled", askWhy: "host" },
      { seq: 3, id: "j3", at: minute + 2_000, author: ben, text: "@Scout try again" },
      { seq: 4, id: "j4", at: minute + 3_000, author: scout, text: "Scout couldn't finish this.", replyToId: "j3", askEnd: "failed", askWhy: "timeout" },
    ], "ko");
    expect($("[data-mid=j2]")!.textContent).toContain("Ada 님이 멈췄어요.");
    expect($("[data-mid=j4]")!.textContent).toContain("시간이 다 됐어요.");
    await switchToEnglish();
    expect($("[data-mid=j2]")!.textContent).toContain("Ada stopped this.");
    expect($("[data-mid=j4]")!.textContent).toContain("Scout couldn't finish this: it ran out of time. You can ask again.");
  });

  it("host shows an English stop line after switching from Korean to English", async () => {
    const ask = line("m1", mina, "@Scout check the notes");
    const stopped = { ...line("m2", scout as never, "Cancelled."), role: "bot" as const, replyToId: "m1", askEnd: "cancelled" as const, askWhy: "host", at: minute + 1_000 };
    const retry = { ...line("m3", mina, "@Scout try again"), at: minute + 2_000 };
    const failed = { ...line("m4", scout as never, "Scout couldn't finish this."), role: "bot" as const, replyToId: "m3", askEnd: "failed" as const, askWhy: "timeout", at: minute + 3_000 };
    await boot({ groups: [{ ...teamRoom([{ id: "p-mina", name: "Mina" }], [ask, stopped, retry, failed]), memberIds: ["nova"] }], locale: "ko" });
    await act(async () => store.dispatch!({ type: "select", id: "g1" }));
    await found(() => $("[data-mid=m4]"));
    expect($("[data-mid=m2]")!.textContent).toContain("내가 멈췄어요.");
    expect($("[data-mid=m4]")!.textContent).toContain("시간이 다 됐어요.");
    await switchToEnglish();
    expect($("[data-mid=m2]")!.textContent).toContain("You stopped this.");
    expect($("[data-mid=m4]")!.textContent).toContain("Scout couldn't finish this: it ran out of time. You can ask again.");
  });

  it("tells the host who stopped an ask in the host's own words", async () => {
    const ask = line("m1", { kind: "person", id: "p-ada", name: "Ada" }, "@Scout open a PR");
    const stopped = { ...line("m2", scout as never, "Cancelled."), role: "bot" as const, replyToId: "m1", askEnd: "cancelled" as const, askWhy: "host", at: minute + 1_000 };
    const theirs = { ...line("m3", { kind: "person", id: "p-ada", name: "Ada" }, "@Scout try again"), at: minute + 2_000 };
    const failed = { ...line("m4", scout as never, "Scout couldn't finish this."), role: "bot" as const, replyToId: "m3", askEnd: "failed" as const, askWhy: "start", at: minute + 3_000 };
    await boot({ groups: [{ ...teamRoom([{ id: "p-ada", name: "Ada" }], [ask, stopped, theirs, failed]), memberIds: ["nova"] } as Group] });
    await act(async () => store.dispatch!({ type: "select", id: "g1" }));
    await vi.waitFor(() => expect($("[data-mid=m4]")).not.toBeNull());
    expect($("[data-mid=m2]")!.textContent).toContain("You stopped this.");
    expect($("[data-mid=m4]")!.textContent).toContain("Scout couldn't finish this: it couldn't start. You can ask again.");
  });

  it("words a used-up AI plan failure in English and Korean with each reader's local reset time", async () => {
    const resetAt = new Date(2026, 11, 21, 3, 0, 0, 0).getTime();
    const enTime = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", hour: "numeric" }).format(resetAt);
    const koTime = new Intl.DateTimeFormat("ko", { month: "short", day: "numeric", hour: "numeric" }).format(resetAt);
    const end = (id: string, seq: number, ask: string, text: string, askWhy: string) => ({
      seq, id, at: minute + seq * 1_000, author: scout, text, replyToId: ask, askEnd: "failed", askWhy,
    });
    await joinedFeedback(feedbackView([]), [
      { seq: 1, id: "j1", at: minute, author: ben, text: "@Scout check the deploy" },
      end("j2", 2, "j1", "Scout couldn't finish this.", `limit:${resetAt}`),
      { seq: 3, id: "j3", at: minute + 3_000, author: mina, text: "@Scout try again" },
      end("j4", 4, "j3", "Scout couldn't finish this.", "limit"),
      { seq: 5, id: "j5", at: minute + 5_000, author: ben, text: "@Scout bad why" },
      end("j6", 6, "j5", "Scout couldn't finish this.", "limit:not-a-time"),
    ]);
    expect($("[data-mid=j2]")!.textContent).toContain(`Scout can't reply right now: its AI plan is used up until ${enTime}.`);
    expect($("[data-mid=j4]")!.textContent).toContain("Scout can't reply right now: its AI plan is used up. Try again later.");
    expect($("[data-mid=j6]")!.textContent).toContain("Scout couldn't finish this.");

    const resetMount = async () => {
      if (root) await act(async () => root!.unmount());
      host?.remove();
      root = null;
      host = null;
      localStorage.clear();
    };
    await resetMount();
    await joinedFeedback(feedbackView([]), [
      { seq: 1, id: "j1", at: minute, author: ben, text: "@Scout check the deploy" },
      end("j2", 2, "j1", "Scout couldn't finish this.", `limit:${resetAt}`),
      { seq: 3, id: "j3", at: minute + 3_000, author: mina, text: "@Scout try again" },
      end("j4", 4, "j3", "Scout couldn't finish this.", "limit"),
    ], "ko");
    expect($("[data-mid=j2]")!.textContent).toContain(`Scout 봇은 지금 답할 수 없어요. AI 플랜 사용량을 모두 썼어요. ${koTime}에 다시 쓸 수 있어요.`);
    expect($("[data-mid=j4]")!.textContent).toContain("Scout 봇은 지금 답할 수 없어요. AI 플랜 사용량을 모두 썼어요. 나중에 다시 시도해 주세요.");

    await resetMount();
    const ask1 = line("m1", mina, "@Scout check the deploy");
    const usedUp: Message = {
      id: "m2", role: "bot", kind: "text", text: "Scout couldn't finish this.",
      from: { botId: "nova", name: "Scout", color: "blue" }, replyToId: "m1",
      askEnd: "failed", askWhy: `limit:${resetAt}`, at: minute + 1_000,
    };
    await boot({ groups: [{ ...teamRoom([{ id: "p-mina", name: "Mina" }], [ask1, usedUp]), memberIds: ["nova"] }], locale: "ko" });
    await act(async () => store.dispatch!({ type: "select", id: "g1" }));
    await found(() => $("[data-mid=m2]"));
    expect($("[data-mid=m2]")!.textContent).toContain(`Scout 봇은 지금 답할 수 없어요. AI 플랜 사용량을 모두 썼어요. ${koTime}에 다시 쓸 수 있어요.`);
    await switchToEnglish();
    expect($("[data-mid=m2]")!.textContent).toContain(`Scout can't reply right now: its AI plan is used up until ${enTime}.`);
  });

  it("sorts a joined room's Lead first with its badge in People", async () => {
    const view = {
      roomId: "r9", status: "joined", link: "live", me: { id: "p-ben", name: "Ben" },
      state: {
        roomName: "Design team", host: "Ada", people: [{ id: "p-ben", name: "Ben" }],
        answers: { kind: "member", botId: "captain" },
        bots: [{ id: "first", name: "First", color: "blue" }, { id: "captain", name: "Captain", color: "pink" }],
        teamBots: [],
      },
      myBots: [], working: [], online: ["p-ben"],
    };
    await boot({ route: (call) => {
      if (call.path === "/api/joined/rooms") return reply({ rooms: [view] });
      if (call.path === "/api/joined/rooms/r9") return reply({ room: { ...view, entries: [] } });
      return undefined;
    } });
    await act(async () => store.dispatch!({ type: "select", id: "joined:r9" }));
    await vi.waitFor(() => expect($("main [data-show-pane-button]")).not.toBeNull());
    await click($("main [data-show-pane-button]"));
    await vi.waitFor(() => expect($("[data-side-panel]")).not.toBeNull());
    await click($("[data-pane-people] > [role=tab]"));
    const list = await found(() => $("[data-people-list]"));
    const bots = [...list.querySelectorAll<HTMLElement>('[data-member="bot"]')];
    expect(bots.map((row) => row.querySelector(".member-name")?.textContent)).toEqual(["Captain", "First"]);
    expect(bots.map((row) => row.textContent!.includes("Lead"))).toEqual([true, false]);
  });
});

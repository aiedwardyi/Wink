// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { showPane, showWorkers } from "@/lib/show-pane";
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

async function mountHost(messages: Message[] = [], hasMore = false) {
  const groups = [{ ...teamRoom([], messages), memberIds: [nova.id], setupCompletedAt: 1, hasMore }];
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
  const jobs = () => [...document.querySelectorAll("[data-worker-list] [data-group-job]")].map(row => row.getAttribute("data-job-state"));
  expect(jobs()).toEqual(["waiting"]);
  expect(pastFirst()).toBe(size - 1);
  await click($("[data-pane-people] > [role=tab]"));
  const list = $("[data-people-list]")!;
  const status = () => list.querySelector("[data-member=bot] [data-worker-state]")?.getAttribute("data-worker-state");
  expect(status()).toBe("waiting");
  expect(pastFirst()).toBe(size - 1);
  await patch(answered);
  expect(status()).toBe("working");
  expect(jobs()).toEqual(["working"]);
  await patch(pending);
  await patch(pending);
  checks.mockClear();
  await sendFrame({ kind: "group", group: { id: "g1", busyBotId: nova.id, working: true } });
  expect(pastFirst()).toBe(0);
  expect(status()).toBe("waiting");
  expect(jobs()).toEqual(["waiting"]);
  expect($("[data-people-list]")).toBe(list);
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
  const threadId = await mountHost([ask, answer, question], true);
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

  await act(async () => showWorkers(threadId));
  const rows = () => [...document.querySelectorAll<HTMLElement>("[data-worker-list] [data-group-job]")].map(row => [row.dataset.groupJob, row.dataset.jobState]);
  const current = [`current:${nova.id}`, "waiting"];
  expect(rows()).toEqual([current]);
  await page(line("stale", author, "Late page"));
  expect(ids()).toEqual(["old", "current", "reply", "question", "stop"]);
  const stale = { id: "task", botId: nova.id, pc: "Home", state: "working", at: 10 };
  const done = { ...stale, state: "done", at: 20 };
  const frame = { kind: "group", group: { id: "g1", helpers: [done, stale, done] } };
  await sendFrame(frame);
  await sendFrame(frame);
  expect(rows()).toEqual([current, ["helper:task", "done"]]);
  await update(true);
  expect(rows()).toEqual([["helper:task", "done"]]);
});

describe.each(["group", "joined"] as const)("%s room pane history", (side) => {
  it.each(["Workers", "People"])("reads history on the Workers schedule with %s visible", async (tab) => {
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
    await found(() => $("[data-worker-list]"));
    if (tab === "People") {
      await click($("[data-pane-people] > [role=tab]"));
      await found(() => $("[data-people-list]"));
    }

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
    expect({ packets, notes: counts() }).toEqual(side === "group"
      ? { packets: [8, 1280], notes: [8, 1316] }
      : { packets: [0, 0], notes: [8, 1316] });
    if (side === "joined") expect({ publications, ...renders }).toEqual({ publications: 0, workers: 8, tabs: 8 });
    expect(roster).not.toHaveBeenCalled();
    expect(renderPeople).not.toHaveBeenCalled();
  });
});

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
  const people = $("[data-people-list]")!;
  const workers = $("[data-worker-list]")!;

  async function frame(ids: string[], changed: boolean) {
    renderPeople.mockClear();
    working = ids.map(id => ({ id, since: 1 }));
    if (side === "host") await sendFrame({ kind: "group", group: { id: "g1", room: { ...room, working } } });
    else await joinedFrame("r9");

    expect($("[data-people-list]")).toBe(people);
    expect($("[data-worker-list]")).toBe(workers);
    const live = [...workers.querySelectorAll("[data-group-job]")].map(row => [row.getAttribute("data-group-job"), row.getAttribute("data-job-state")]);
    expect(live).toEqual([...new Set(ids)].map(id => [`live:${id}`, "working"]));
    const labels = [...people.querySelectorAll("[data-member=bot]")].map(row => [
      row.querySelector(".font-medium")?.textContent, row.querySelector("[data-worker-state]")?.textContent,
    ]);
    expect(labels).toEqual([nova, ...teamBots].map(bot => [bot.name, ids.includes(bot.id) ? "Working" : "Idle"]));
    if (!changed) expect(renderPeople).not.toHaveBeenCalled();
  }

  await frame(["one", "one"], true);
  await frame(["one", "two"], true);
  await frame(["one", "two"], false);
  await frame(["two", "one"], false);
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
  const activeJob = await found(() => $('[data-group-job="live:captain"] [data-worker-state="working"]'));
  expect(activeJob.textContent).toBe("Working");

  link = "offline";
  await joinedFrame("r9");
  await vi.waitFor(() => expect($("main [role=status]")?.textContent).toBe("Unavailable. Ada is offline."));
  await click(await found(() => $("[data-pane-people] > [role=tab]")));
  const list = await found(() => $("[data-people-list]"));
  const statuses = () => [...list.querySelectorAll("[data-member=bot]")].map(row => {
    const status = row.querySelector("[data-worker-state]");
    return [row.querySelector(".font-medium")?.textContent, status?.getAttribute("data-worker-state"), status?.textContent];
  });
  const offline = [["Captain", "failed", "Can't reach Ada's PC"], ["Scout", "failed", "Can't reach Ben's PC"], ["Local", "working", "Working"]];
  expect(statuses()).toEqual(offline);

  link = "live";
  await joinedFrame("r9");
  await vi.waitFor(() => expect(statuses()).toEqual(["Captain", "Scout", "Local"].map(name => [name, "working", "Working"])));

  waiting = ["captain"];
  await joinedFrame("r9");
  await vi.waitFor(() => expect(statuses()[0]).toEqual(["Captain", "waiting", "Needs someone"]));
  waiting = [];
  active = false;
  await joinedFrame("r9");
  await vi.waitFor(() => expect(statuses()[0]).toEqual(["Captain", "ended", "Idle"]));
  active = true;
  await joinedFrame("r9");
  await vi.waitFor(() => expect(statuses()[0]).toEqual(["Captain", "working", "Working"]));

  online = ["p-mina"];
  await joinedFrame("r9");
  await vi.waitFor(() => expect(statuses()).toEqual([["Captain", "working", "Working"], offline[1], ["Local", "working", "Working"]]));
  const worker = $('[data-group-job="live:scout"] [data-worker-state="failed"]');
  expect(worker?.textContent).toBe(offline[1]?.[2]);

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
      expect([...document.querySelectorAll("[data-message-menu] [role=menuitem]:not([data-menu-expand])")].map((el) => el.textContent)).toEqual([...(side === "host" ? ["Pin as notice"] : []), "Reply", "Take notes home", "Copy"]);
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
    const scrollIntoView = vi.fn();
    Object.assign(original, { scrollIntoView });
    await click($('[data-mid=quoted] button[title="Jump to original message"]'));
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "center" });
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
    expect([...document.querySelectorAll("[data-message-menu] [role=menuitem]:not([data-menu-expand])")].map((el) => el.textContent)).toEqual([...(side === "host" ? ["공지로 등록"] : []), "답장", "내 노트로 가져가기", "복사", "텍스트 선택"]);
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
    const details = await openDetails();
    const people = [...details.querySelectorAll('[data-room-details-section="people"] li')].filter((row) => !row.querySelector("[data-group-invite]"));
    expect(people).toHaveLength(2);
    expect(details.querySelector('[data-room-details-section="people"] [data-group-invite]') !== null).toBe(owner);
    expect(people[0]?.textContent).toContain("Edward");
    expect(people[0]?.firstElementChild?.textContent).toBe("E");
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

  it("keeps the room picture, bell, side pane and notice after a bot joins", async () => {
    const original = line("original", { kind: "person", id: "p-mina", name: "Mina Park" }, "Standup at 10");
    const room = { ...teamRoom([], [original]), memberIds: ["nova"], picture: "P".repeat(24), notice: { entryId: "e-original", by: "host", at: 1, text: "Standup at 10" } };
    await boot({ groups: [room], route: (call) => call.method === "PATCH" ? reply({ group: room }) : undefined });
    await act(async () => store.dispatch!({ type: "select", id: "g1" }));
    const main = await found(() => $("main [data-room-notice]")?.closest("main"));
    expect(main.querySelector("[data-room-title] [data-room-picture] img")).not.toBeNull();
    expect(button("Turn off alerts for this group")).toBeTruthy();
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
    expect(labels).toEqual(["Design team, Open group details", "Turn off alerts for this group", "Side pane", "Attach a file"]);
    expect(main.textContent).not.toMatch(/Nova|Find in conversation|approve|hold|level/i);
  });

  it("opens the room's Media from the header's tool list and shuts it again", async () => {
    const id = "F".repeat(24);
    // the sidebar folds for the pane, and happy-dom reports a canceled fold as unhandled
    const matchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query) => query === "(prefers-reduced-motion: reduce)" ? { matches: true } as MediaQueryList : matchMedia(query));
    // happy-dom has no layout, and Media draws only the cells that fit its measured pane
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("show-media-scroll") ? 412 : 0; });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("show-media-scroll") ? 600 : 0; });
    await boot({ groups: [teamRoom()], route: (call) => call.path === "/api/rooms/r1/files" ? Response.json({ files: [{ id, name: "map.png", type: "image/png", bytes: 2048, at: 1, sender: "Edward" }], used: 0, capacity: 1, error: null }) : undefined });
    await act(async () => store.dispatch!({ type: "select", id: "g1" }));
    await click(button("Side pane"));
    // the header opens the group's Workers; Media is one pick away
    // ShowPane loads lazily on its first open
    await vi.waitFor(() => expect($("[data-pane-add]")).not.toBeNull(), { timeout: 5_000 });
    await click($("[data-pane-add]"));
    await click(await found(() => $("[data-pane-tool=media]")));
    await vi.waitFor(() => expect($("[data-media-grid] img")?.getAttribute("src")).toBe(`/api/rooms/r1/files/${id}/preview`));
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
    const dialog = (await openDetails()).querySelector<HTMLElement>('[data-room-details-section="people"]')!;
    expect(dialog.querySelector("input, textarea")).toBeNull();
    expect(button("Invite")).toBeUndefined();
    await vi.waitFor(() => expect($("[data-team-room-code]")?.textContent).toContain(CODE));
    expect(asked("POST", "/api/rooms/r1/invites")).toHaveLength(1);
    expect(dialog.textContent).toContain("Anyone with this code can join and read this chat, plus up to 200 messages from before it was shared.");
    expect(dialog.textContent).toContain("No one yet.");
    await click(button("Copy"));
    expect(writeText).toHaveBeenCalledWith(CODE);
    expect($("[data-team-room-code]")!.textContent).toContain("Copied");

    people = [{ id: "p1", name: "Mina" }, { id: "p2", name: "Joon" }];
    await act(async () => store.dispatch!({ type: "groupPatched", group: { id: "g1", room: { name: "Design team", people, joins: [] } } }));
    await vi.waitFor(() => expect(button("Remove Joon")).toBeTruthy());
    expect(document.querySelectorAll("[data-team-room-code]")).toHaveLength(1);
    expect($("[data-team-room-code]")!.textContent).toContain(CODE);
    await click(button("Remove Mina"));
    await click([...document.querySelectorAll<HTMLButtonElement>('[role="dialog"][aria-labelledby] button')].find((candidate) => candidate.textContent === "Remove")!);
    expect(asked("DELETE", "/api/rooms/r1/people/p1")).toHaveLength(1);
    await vi.waitFor(() => expect(asked("POST", "/api/rooms/r1/invites")).toHaveLength(2));
    expect(button("Remove Mina")).toBeUndefined();
    expect(button("Remove Joon")).toBeTruthy();
    expect(asked("POST", "/api/rooms/r1/invites")).toHaveLength(2);
    expect($("[data-team-room-code]")!.textContent).toContain(code);
    await click(button("Copy"));
    expect(writeText).toHaveBeenLastCalledWith(code);
  });

  it("keeps a person listed when Remove fails", async () => {
    await boot({
      groups: [teamRoom([{ id: "p1", name: "Mina" }])],
      route: (call) => (call.method === "DELETE" ? reply({ error: "room store is busy" }, 500) : undefined),
    });
    await act(async () => store.dispatch!({ type: "select", id: "g1" }));
    await openDetails();
    await click(await found(() => button("Remove Mina")));
    await click([...document.querySelectorAll<HTMLButtonElement>('[role="dialog"][aria-labelledby] button')].find((candidate) => candidate.textContent === "Remove")!);
    await vi.waitFor(() => expect($('[data-room-details] [role="alert"]')?.textContent).toBe("Wink couldn't finish that. Try again."));
    expect(button("Remove Mina")).toBeTruthy();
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
    await vi.waitFor(() => expect(document.body.textContent).toContain("Teammates reach this group through this PC's Phone Access. This turns it on and makes the invite code."));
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
    await type(name(), "  @Mina\n");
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

  it("will not join with a blank name, and Enter on the name retries", async () => {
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
    await type(name, " @ ");
    await paste($<HTMLInputElement>('input[aria-label="Group code 1"]'), CODE);
    await vi.waitFor(() => expect($('[role="dialog"] [role="alert"]')?.textContent).toBe("Add your name first."));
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

  it("walks connecting, live, offline, removed and left, sending only while live", async () => {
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
    const saved = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    await act(async () => main().querySelector<HTMLButtonElement>("[data-room-file]")!.click());
    expect((saved.mock.contexts as HTMLAnchorElement[]).map((link) => link.getAttribute("href"))).toEqual([`/api/joined/rooms/r9/files/${"G".repeat(24)}`]);
    saved.mockRestore();

    view = joinedView("joined", "offline");
    await joinedFrame("r9");
    await vi.waitFor(() => expect(phase()).toBe("offline"));
    expect(status()).toBe("Unavailable. Edward is offline.");
    await type(main().querySelector("textarea")!, "held");
    await enter(main().querySelector("textarea")!);
    expect(asked("POST", "/api/joined/rooms/r9/send")).toHaveLength(1);

    view = joinedView("removed", null);
    await joinedFrame("r9");
    await vi.waitFor(() => expect(phase()).toBe("removed"));
    expect(status()).toBe("You were removed from this group.");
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
    expect(asked("POST", "/api/joined/rooms/r9/send")).toHaveLength(1);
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
    expect(labels.filter((label) => !label?.startsWith("Preview attached image"))).toEqual(["Design team, Open group details", "Turn off alerts for this group", "Side pane", "Attach a file"]);
    expect(main.textContent).not.toMatch(/Nova|Settings|Manage members|Find in conversation|approve|model/i);
    const details = await openDetails();
    expect(details.textContent).toContain("Edward");
    expect(details.textContent).toContain("You");
    expect(details.textContent).not.toMatch(/Nova|Invite|New bot/);
    expect(button("Remove")).toBeUndefined();
    await click(button("Change your name"));
    const input = $<HTMLInputElement>("aside[data-room-details] input")!;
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

describe("Group Workers tab", () => {
  const minute = Date.UTC(2026, 10, 11, 9, 0);
  const ben = { kind: "person" as const, id: "p-ben", name: "Ben" };
  const mochi = { id: "mochi", name: "Mochi", color: "pink", owner: "p-ben" };

  async function openWorkers() {
    // the sidebar folds for the pane, and happy-dom reports a canceled fold as unhandled
    const matchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query) => query === "(prefers-reduced-motion: reduce)" ? { matches: true } as MediaQueryList : matchMedia(query));
    await click(await found(() => $("main [data-show-pane-button]")));
    // ShowPane loads lazily on its first open
    await vi.waitFor(() => expect($("[data-group-jobs] [data-group-job]")).not.toBeNull(), { timeout: 5_000 });
    return [...$("[data-group-jobs]")!.querySelectorAll<HTMLElement>("[data-group-job]")];
  }

  const jobStates = () => [...document.querySelectorAll<HTMLElement>("[data-worker-list] [data-group-job]")].map(row =>
    [row.dataset.groupJob, row.dataset.jobState, row.dataset.jobTarget]);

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
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyW", altKey: true, bubbles: true, cancelable: true })); });
    await act(async () => { await vi.dynamicImportSettled(); });
    expect($("[data-worker-list]")).toBeTruthy();
    return { id, me, bot, state, client, frame, status, link, ask, answer, rejoin: (person = me) => { sync = follow(person); } };
  }

  it("keeps disconnected group questions unreachable until a complete status arrives", async () => {
    const { id, bot, status, link, frame, answer, client } = await joinedWorkers();
    const waiting = [["ask:review", "waiting", "ask"]];
    const lost = [["ask:review", "unreachable", "ask"]];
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
    expect(jobStates()).toEqual([["ask:review", "unreachable", "ask"]]);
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
    await openWorkers();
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

  const shown = (rows: HTMLElement[]) => rows.map((row) => [row.querySelector("span span")!.textContent, row.querySelector("[data-job-meta]")!.textContent!.replace(/ · \d+(m \d+)?s$/, ""), row.querySelector("[data-worker-state]")!.textContent]);

  async function jumpsTo(row: HTMLElement, id: string) {
    const seen = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    await click(row);
    expect((seen.mock.contexts as HTMLElement[]).map((el) => el.dataset.mid)).toContain(id);
    seen.mockRestore();
  }

  describe("lists the workers on now, like a 1:1 chat", () => {
    const jj = { kind: "person" as const, id: "p-jj", name: "JJ" };
    const asks = (from: number, to: number): Message[] => Array.from({ length: to - from + 1 }, (_, i) => from + i).flatMap((n) => [
      { ...line(`a${n}`, jj, `@Nova task ${n}`), at: minute + n * 60_000 },
      { id: `r${n}`, role: "bot", kind: "text", text: `Done ${n}`, at: minute + n * 60_000 + 30_000, from: { botId: "nova", name: "Nova", color: "blue" }, replyToId: `a${n}`, roomEntryId: `e-r${n}` },
    ]);
    const crew = (messages: Message[]): Group => ({ ...teamRoom([{ id: "p-jj", name: "JJ" }], messages), memberIds: ["nova"], busyBotId: "nova", hasMore: true });
    const rows = () => [...$("[data-group-jobs]")!.querySelectorAll<HTMLElement>("[data-group-job]")];

    it("shows shared Home rounds without exposing a private pane or a nonmember job", async () => {
      const group = crew(asks(10, 12));
      group.helpers = [
        { id: "one", botId: "nova", pc: "Home", state: "done", at: minute },
        { id: "two", botId: "nova", pc: "Home", state: "queued", at: minute + 1, after: "one" },
        { id: "private", botId: "unrelated", pc: "Away", state: "working", at: minute },
      ];
      await boot({ groups: [group] });
      await act(async () => store.dispatch!({ type: "select", id: "g1" }));
      await vi.waitFor(() => expect($("[data-mid=r12]")).not.toBeNull());
      const shared = (await openWorkers()).filter(row => row.dataset.groupJob?.startsWith("helper:"));
      expect(shared.map(row => [row.dataset.groupJob, row.dataset.jobState])).toEqual([["helper:two", "queued"], ["helper:one", "done"]]);
      for (const row of shared) {
        expect(row.textContent).toContain("Nova");
        expect(row.textContent).toContain("Home");
        expect(row.querySelector("time")).not.toBeNull();
        expect(row.closest("button")).toBeNull();
        expect(row.textContent).not.toContain("No answer posted");
      }
    });

    it("never lists a finished ask as a worker", async () => {
      await boot({ groups: [crew(asks(10, 12))] });
      await act(async () => store.dispatch!({ type: "select", id: "g1" }));
      await vi.waitFor(() => expect($("[data-mid=r12]")).not.toBeNull());
      expect(shown(await openWorkers())).toEqual([["Nova", "On your PC", "Working"]]);
    });

    it("adds no rows when older asks page in, as a jump to the top of a short tail does", async () => {
      await boot({ groups: [crew(asks(10, 12))] });
      await act(async () => store.dispatch!({ type: "select", id: "g1" }));
      await vi.waitFor(() => expect($("[data-mid=r12]")).not.toBeNull());
      const before = shown(await openWorkers());
      await act(async () => store.dispatch!({ type: "olderMessages", threadId: "g1-thread", before: "a10", messages: asks(0, 9), hasMore: false }));
      await vi.waitFor(() => expect($("[data-mid=r9]")).not.toBeNull());
      expect(shown(rows())).toEqual(before);
    });

    it("tells an idle group no bot is working now, not that none ever worked", async () => {
      await boot({ groups: [{ ...crew(asks(10, 12)), busyBotId: undefined }] });
      await act(async () => store.dispatch!({ type: "select", id: "g1" }));
      await vi.waitFor(() => expect($("[data-mid=r12]")).not.toBeNull());
      const matchMedia = window.matchMedia.bind(window);
      vi.spyOn(window, "matchMedia").mockImplementation((query) => query === "(prefers-reduced-motion: reduce)" ? { matches: true } as MediaQueryList : matchMedia(query));
      await click(await found(() => $("main [data-show-pane-button]")));
      await vi.waitFor(() => expect($("[data-side-panel]")?.textContent).toContain("No bots working in Design team right now."), { timeout: 5_000 });
      expect($("[data-group-jobs] [data-group-job]")).toBeNull();
    });
  });

  it("keeps the last confirmed Home finish and marks a disconnected job unknown on a joined PC", async () => {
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
    const rows = await openWorkers();
    expect(rows.map(row => row.dataset.jobState)).toEqual(["unreachable", "done"]);
    expect(rows[0]!.textContent).toContain("Unknown");
    expect(rows[1]!.textContent).toContain("Pixel");
    expect(rows[1]!.textContent).toContain("Home");
  });

  it("opens on a joined PC from the header: a live row names bot, PC and status; a finished ask is not a row", async () => {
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
    expect($("[data-group-jobs]")).toBeNull();
    const rows = await openWorkers();
    expect(shown(rows)).toEqual([["Mochi", "On your PC", "Working"]]);
    expect(rows[0]!.tagName).toBe("DIV");
    expect($("[data-side-panel]")!.textContent).not.toMatch(/token|\$/i);
    expect($("[data-pane-tool=media]")).toBeNull();
  });

  it("shows a joined PC the host bot waiting on a person, as the host sees it, and jumps to the ask", async () => {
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
    const rows = await openWorkers();
    expect(shown(rows)).toEqual([["Pixel", "for you · On Ada's PC", "Needs someone"]]);
    await jumpsTo(rows[0]!, "j1");
  });

  it("opens on the host with a teammate's bot, for whom and on whose PC", async () => {
    const ask = line("m1", { kind: "host", id: "host", name: "Ben" }, "@Mochi draft the notes");
    const answer = { ...line("m2", { kind: "bot", id: "mochi", name: "Mochi", owner: "p-ada" } as never, "Notes are up"), role: "bot" as const, replyToId: "m1", at: minute + 30_000 };
    const theirs = { ...line("m3", { kind: "person", id: "p-ada", name: "Ada" }, "@Mochi and the agenda"), at: minute + 60_000 };
    const room = { ...teamRoom([{ id: "p-ada", name: "Ada" }], [ask, answer, theirs]), defaultResponder: { kind: "everyone" }, room: { name: "Design team", people: [{ id: "p-ada", name: "Ada" }], joins: [], teamBots: [{ ...mochi, owner: "p-ada" }], working: [{ id: "mochi", since: Date.now() }], online: ["p-ada"] } } as unknown as Group;
    await boot({ groups: [room] });
    await act(async () => store.dispatch!({ type: "select", id: "g1" }));
    await vi.waitFor(() => expect($("[data-mid=m3]")).not.toBeNull());
    const rows = await openWorkers();
    expect(shown(rows)).toEqual([["Mochi", "On Ada's PC", "Working"]]);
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

  it("says on a joined PC whose ask a host bot works on and its step, in the chat line and the Workers row", async () => {
    await joinedFeedback(feedbackView([{ id: "scout", since: Date.now() - 96_000, asker: "person:p-mina", step: "readingFile" }]), [{ seq: 1, id: "j1", at: minute, author: mina, text: "@Scout check the deploy logs" }]);
    await vi.waitFor(() => expect(presence()).toContain("Scout is working on Mina's ask · Reading a file"));
    expect(shown(await openWorkers())).toEqual([["Scout", "for Mina · On Ada's PC · Reading a file", "Working"]]);
  });

  it("says your ask, and the line alone before the first step", async () => {
    await joinedFeedback(feedbackView([{ id: "scout", since: Date.now() - 2_000, asker: "person:p-ben" }]), [{ seq: 1, id: "j1", at: minute, author: ben, text: "@Scout check the deploy logs" }]);
    await vi.waitFor(() => expect(presence()).toContain("Scout is working on your ask…"));
    expect(shown(await openWorkers())).toEqual([["Scout", "for you · On Ada's PC", "Working"]]);
  });

  it("keeps today's working line from an older host that sends neither whose ask nor a step", async () => {
    await joinedFeedback(feedbackView([{ id: "scout", since: Date.now() - 2_000 }]), [{ seq: 1, id: "j1", at: minute, author: ben, text: "@Scout check the deploy logs" }]);
    await vi.waitFor(() => expect(presence()).toContain("Scout is working…"));
    expect(presence()).not.toMatch(/undefined|ask/);
    expect(shown(await openWorkers())).toEqual([["Scout", "On Ada's PC", "Working"]]);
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
    expect(said("j2")).toContain("Scout couldn't finish: it stopped responding. Ask again to retry.");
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
    expect($("[data-mid=j4]")!.textContent).toContain("Scout 끝내지 못함: 시간이 다 됐어요. 다시 요청하면 다시 시도해요.");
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
    expect($("[data-mid=j4]")!.textContent).toContain("Scout couldn't finish: it ran out of time. Ask again to retry.");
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
    expect($("[data-mid=m4]")!.textContent).toContain("Scout couldn't finish: it ran out of time. Ask again to retry.");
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
    expect($("[data-mid=m4]")!.textContent).toContain("Scout couldn't finish: it couldn't start. Ask again to retry.");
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
    expect(bots.map((row) => row.querySelector(".truncate.font-medium")?.textContent)).toEqual(["Captain", "First"]);
    expect(bots.map((row) => row.textContent!.includes("Lead"))).toEqual([true, false]);
  });
});

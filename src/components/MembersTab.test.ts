// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { closeShow, showWorkers } from "@/lib/show-pane";
import { PHONE_QUERY } from "@/lib/phone-swipe";
import { translate } from "@/lib/i18n";
import { en, ko } from "@/lib/i18n-catalog";
import { workerRuns } from "@/lib/worker-runs";
import type { useStore } from "@/state/store";
import type { Bot, Group, Message } from "@/state/store-types";

const store = vi.hoisted(() => ({
  dispatch: null as ReturnType<typeof useStore>["dispatch"] | null,
  groups: [] as Group[],
}));

vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return {
    ...actual,
    useStore: () => {
      const value = actual.useStore();
      store.dispatch = value.dispatch;
      store.groups = value.state.groups;
      return value;
    },
  };
});

import App from "../App";
import { HOLD_MS } from "./MessageMenu";
import { ProviderBrandMark } from "./ProviderIcons";
import { ShowPane } from "./ShowPane";
import { ShowPaneButton } from "./ShowPaneButton";
import { buildPeopleRoster, JOB_LABEL, PeoplePage, useShareWorkers, type PeopleRoster, type PeopleRosterBot, type WorkerSource } from "./WorkerRows";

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

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const makeBot = (id: string, name: string, extra: Partial<Bot> = {}): Bot => ({
  id,
  threadId: `${id}-thread`,
  name,
  title: "",
  description: "",
  notifications: true,
  color: "blue",
  unread: false,
  modelSelection: { instanceId: "claude", model: "opus" },
  messages: [],
  ...extra,
});

const scout = makeBot("scout", "Scout", { color: "blue", modelSelection: { instanceId: "claude", model: "opus" } });
const juno = makeBot("juno", "Juno", { color: "purple", modelSelection: { instanceId: "codex", model: "gpt-6" } });
const muse = makeBot("muse", "MuseBot", { color: "green", modelSelection: { instanceId: "muse", model: "muse-spark-1.3-contributor" } });

const INSTANCES = [
  {
    instanceId: "claude",
    driverKind: "claudeAgent",
    displayName: "Claude",
    snapshot: { state: "available", authenticated: true },
    models: { default: "opus", options: [{ id: "opus", label: "Claude Opus" }] },
  },
  {
    instanceId: "codex",
    driverKind: "codex",
    displayName: "Codex",
    snapshot: { state: "available", authenticated: true },
    models: { default: "gpt-6", options: [{ id: "gpt-6", label: "GPT-6.2" }] },
  },
  {
    instanceId: "muse",
    driverKind: "museAgent",
    displayName: "Muse",
    snapshot: { state: "available", authenticated: true },
    models: { default: "muse-ember-1.1", options: [{ id: "muse-ember-1.1", label: "Meta Muse Ember 1.1" }] },
  },
];

const ownGroup = (overrides: Partial<Group> = {}): Group => ({
  id: "g-own",
  threadId: "g-own-thread",
  name: "Own Squad",
  memberIds: ["scout", "juno"],
  defaultResponder: { kind: "member", botId: "scout" },
  bulletin: "",
  unread: false,
  createdAt: 1,
  messages: [],
  ...overrides,
});

const hostedGroup = (overrides: Partial<Group> = {}): Group => ({
  id: "g-shared",
  threadId: "g-shared-thread",
  name: "Launch Crew",
  memberIds: ["scout", "juno"],
  defaultResponder: { kind: "member", botId: "scout" },
  bulletin: "",
  unread: false,
  createdAt: 1,
  messages: [],
  hosted: { roomId: "r-shared" },
  room: {
    name: "Launch Crew",
    people: [{ id: "p-mina", name: "Mina", works: true }],
    joins: [],
    online: ["p-mina"],
    teamBots: [{ id: "tb-atlas", name: "Atlas", color: "teal", owner: "p-mina" }],
  },
  ...overrides,
});

const hostedTeamRoom = (overrides: Partial<Group> = {}): Group => ({
  id: "g-team",
  threadId: "g-team-thread",
  name: "Design Room",
  memberIds: [],
  defaultResponder: { kind: "everyone" },
  bulletin: "",
  unread: false,
  createdAt: 1,
  messages: [],
  hosted: { roomId: "r-team" },
  room: {
    name: "Design Room",
    people: [{ id: "p-mina", name: "Mina" }],
    joins: [],
    online: ["p-mina"],
    teamBots: [{ id: "tb-mochi", name: "Mochi", color: "pink", owner: "p-mina" }],
  },
  ...overrides,
});

const joinedRoomView = (opts: { owner?: boolean; helpers?: Array<{ id: string; botId: string; pc: string; state: string; at: number }> } = {}) => ({
  roomId: "r-joined",
  status: "joined" as const,
  link: "live" as const,
  me: opts.owner ? { id: "p-owner", name: "Edward", host: true } : { id: "p-ben", name: "Ben" },
  state: {
    roomName: "Studio",
    host: "Edward",
    ...(opts.owner ? { hostSeats: ["p-owner"] } : {}),
    people: opts.owner
      ? [{ id: "p-mina", name: "Mina" }]
      : [{ id: "p-ben", name: "Ben" }, { id: "p-mina", name: "Mina" }],
    bots: [{ id: "h-pixel", name: "Pixel", color: "blue" }],
    answers: { kind: "member" as const, botId: "h-pixel" },
    teamBots: [
      ...(opts.owner ? [] : [{ id: "tb-own", name: "Scout", color: "blue", owner: "p-ben" }]),
      { id: "tb-mochi", name: "Mochi", color: "pink", owner: "p-mina" },
    ],
  },
  online: opts.owner ? ["p-owner", "p-mina"] : ["p-ben", "p-mina"],
  myBots: opts.owner ? [] : [{ id: "tb-own", botId: "scout" }],
  ...(opts.helpers ? { helpers: opts.helpers } : {}),
});

let root: Root | null = null;
let hostEl: HTMLDivElement | null = null;
let calls: Call[] = [];

const $ = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const found = <T,>(get: () => T | null | undefined) => vi.waitFor(() => {
  const value = get();
  if (!value) throw new Error("not on screen yet");
  return value;
});
const click = async (target: Element | null | undefined) => {
  expect(target, "control on screen").toBeTruthy();
  await act(async () => { (target as HTMLElement).click(); });
};
const rightClick = async (target: Element) => {
  await act(async () => {
    target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 180, clientY: 160 }));
  });
};
const longPress = async (target: Element) => {
  vi.useFakeTimers();
  try {
    await act(async () => {
      const start = new Event("touchstart", { bubbles: true, cancelable: true });
      Object.defineProperty(start, "touches", { value: [{ clientX: 120, clientY: 220 }] });
      target.dispatchEvent(start);
    });
    await act(async () => { vi.advanceTimersByTime(HOLD_MS + 10); });
  } finally {
    vi.useRealTimers();
  }
};

async function boot({
  bots = [scout, juno, muse],
  groups = [],
  joinedRooms = [],
  route = () => undefined,
  locale = "en",
  phone = false,
  reducedMotion = true,
  touch = phone,
}: {
  bots?: Bot[];
  groups?: Group[];
  joinedRooms?: ReturnType<typeof joinedRoomView>[];
  route?: (call: Call, init?: RequestInit) => Answer;
  locale?: "en" | "ko";
  phone?: boolean;
  reducedMotion?: boolean;
  touch?: boolean;
}) {
  localStorage.setItem("omb-onboarding-done", "true");
  localStorage.setItem("omb-locale", locale);
  calls = [];
  FakeEventSource.all = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches:
      (phone && query === PHONE_QUERY) ||
      (reducedMotion && query === "(prefers-reduced-motion: reduce)") ||
      (touch && query === "(pointer: coarse)"),
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  }));
  vi.stubGlobal("fetch", vi.fn((path: string, init?: RequestInit) => {
    const rawBody = init?.body;
    const body = typeof rawBody === "string"
      ? (() => { try { return JSON.parse(rawBody); } catch { return rawBody; } })()
      : rawBody;
    const call = { path, method: init?.method ?? "GET", body };
    calls.push(call);
    const answered = route(call, init);
    if (answered) return answered;
    if (path === "/api/joined/rooms") return Promise.resolve(reply({ rooms: joinedRooms }));
    const match = /^\/api\/joined\/rooms\/([^/]+)(?:\?.*)?$/.exec(path);
    if (match && (!init?.method || init.method === "GET")) {
      const foundRoom = joinedRooms.find((room) => room.roomId === match[1]);
      if (foundRoom) return Promise.resolve(reply({ room: { ...foundRoom, entries: [] } }));
    }
    if (init?.method === "DELETE" || init?.method === "PATCH") {
      return Promise.resolve(reply({ ok: true, codeChanged: false, barred: true }));
    }
    return new Promise<Response>(() => {});
  }));
  hostEl = document.body.appendChild(document.createElement("div"));
  root = createRoot(hostEl);
  await act(async () => root!.render(createElement(App)));
  await act(async () => {
    store.dispatch!({ type: "instances", instances: INSTANCES } as never);
    store.dispatch!({ type: "connected", value: true });
    store.dispatch!({ type: "configStatus", config: { features: {}, profile: { name: "Edward" } } as never });
    store.dispatch!({
      type: "hydrate",
      bots,
      groups,
      botsUnreadable: false,
      computerControl: {},
      sidebarOrder: { sectionOrder: [], itemOrder: {} },
    } as never);
  });
}

async function openMembersTab() {
  if (!$("[data-side-panel]")) {
    await click(await found(() => $("main [data-show-pane-button]")));
    await found(() => $("[data-side-panel]"));
  }
  const tab = await found(() => $<HTMLButtonElement>("[data-pane-people] > [role=tab]"));
  if (tab.getAttribute("aria-selected") !== "true") await click(tab);
  return found(() => $("[data-people-list]"));
}

const mutations = () => calls.filter((c) => c.method === "DELETE" || c.method === "PATCH");

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => { closeShow(); });
  await act(async () => { root?.unmount(); });
  root = null;
  hostEl?.remove();
  hostEl = null;
  localStorage.clear();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Acceptance 1: One Members tab in place of People and Workers across all group kinds", () => {
  it("defines one catalog key show.members in en ('Members') and ko ('멤버')", () => {
    expect((en as Record<string, string>)["show.members"]).toBe("Members");
    expect((ko as Record<string, string>)["show.members"]).toBe("멤버");
  });

  it.each([
    ["own-bot group", false, "en", "Members"],
    ["own-bot group", true, "en", "Members"],
    ["hosted group", false, "en", "Members"],
    ["hosted group", true, "ko", "멤버"],
    ["hosted team room", false, "en", "Members"],
    ["hosted team room", true, "en", "Members"],
    ["joined group", false, "en", "Members"],
    ["joined group", true, "ko", "멤버"],
  ] as const)("shows one Members tab (no Workers tab) with Users icon and Activity untouched in %s (phone=%s, %s)", async (kind, phone, locale, label) => {
    await boot({
      groups: kind === "own-bot group" ? [ownGroup()] : kind === "hosted group" ? [hostedGroup()] : kind === "hosted team room" ? [hostedTeamRoom()] : [],
      joinedRooms: kind === "joined group" ? [joinedRoomView()] : [],
      phone,
      locale,
    });
    const id = kind === "own-bot group" ? "g-own" : kind === "hosted group" ? "g-shared" : kind === "hosted team room" ? "g-team" : "joined:r-joined";
    await act(async () => store.dispatch!({ type: "select", id }));
    if (kind === "joined group") await found(() => $('[data-team-room="joined"][data-team-room-phase="live"]'));

    const list = await openMembersTab();
    expect($('[data-pane-tab="workers"]')).toBeNull();
    expect($("[data-worker-list]")).toBeNull();
    expect($("[data-pane-activity] > [role=tab]")).not.toBeNull();

    const membersBtn = $<HTMLButtonElement>("[data-pane-people] > [role=tab]")!;
    expect(membersBtn.getAttribute("aria-selected")).toBe("true");
    expect(membersBtn.title).toBe(label);
    expect(membersBtn.textContent).toBe(label);
    expect(membersBtn.querySelector(".lucide-users")).not.toBeNull();

    if (!phone) {
      const railTitle = $(".pane-rail-title")!;
      expect(railTitle.textContent).toBe(label);
      expect(railTitle.querySelector(".lucide-users")).not.toBeNull();
    }
    expect(list.querySelector("ul")?.getAttribute("aria-label")).toBe(label);

    const addBtn = $<HTMLButtonElement>("[data-pane-add]");
    if (addBtn) {
      await click(addBtn);
      expect(document.querySelector('[data-pane-tools-menu] [data-pane-tool="workers"]')).toBeNull();
    }
  });

  it("keeps 1:1 bot chats on their Workers tab with no Members tab", async () => {
    const launch: Message = {
      id: "l1", at: 1, role: "bot", kind: "launch",
      text: "Launched TASK | Opus 5.5 | high\nLabel: TASK | Opus 5.5 | high\nSession: aaaaaaaa-1",
    };
    await boot({ bots: [{ ...scout, messages: [launch] }] });
    await act(async () => store.dispatch!({ type: "select", id: scout.id }));
    await click(await found(() => $("main [data-show-pane-button]")));
    await found(() => $("[data-worker-list]"));
    expect($('[data-pane-tab="workers"] > [role=tab]')?.getAttribute("aria-selected")).toBe("true");
    expect($("[data-pane-people]")).toBeNull();
    expect($("[data-people-list]")).toBeNull();
  });
});

const workerSummary = (...states: ("failed" | "blocked" | "done")[]) => translate("en", "workers.stateSummary", {
  summary: states.map((state) => translate("en", "workers.stateCount", { count: 1, state: translate("en", `workers.${state}`) })).join(", "),
});

describe("Acceptance 2: Group workers as compact sub-rows under their bot, strays, open ended runs kept, openers land on Members", () => {
  it("shows running/queued helpers under their bot with state and PC, hides finished ones, and opens Members from the pane button and Alt+W", async () => {
    const now = Date.now();
    const group = hostedGroup({
      helpers: [
        { id: "build", botId: "scout", pc: "Home", state: "working", at: now },
        { id: "deploy", botId: "scout", pc: "Studio PC", state: "queued", at: now + 1 },
        { id: "finished-job", botId: "scout", pc: "Home", state: "done", at: now + 2 },
        { id: "failed-job", botId: "scout", pc: "Home", state: "failed", at: now + 3 },
        { id: "cancelled-job", botId: "scout", pc: "Home", state: "cancelled", at: now + 4 },
      ],
    });
    await boot({ groups: [group] });
    await act(async () => store.dispatch!({ type: "select", id: group.id }));

    // Pane button with active workers opens Members directly (no Workers tab)
    await click(await found(() => $("main [data-show-pane-button]")));
    const list = await found(() => $("[data-people-list]"));
    expect($("[data-worker-list]")).toBeNull();
    expect($('[data-pane-tab="workers"]')).toBeNull();
    expect($("[data-pane-people] > [role=tab]")?.getAttribute("aria-selected")).toBe("true");

    // Helper sub-rows sit directly under Scout (before Juno)
    const items = [...list.querySelectorAll<HTMLElement>("ul > li")];
    const scoutIdx = items.findIndex((li) => li.dataset.roomBot === "scout");
    const junoIdx = items.findIndex((li) => li.dataset.roomBot === "juno");
    expect(scoutIdx).toBeGreaterThan(-1);
    expect(junoIdx).toBeGreaterThan(scoutIdx);
    const underScout = items.slice(scoutIdx + 1, junoIdx);
    expect(underScout.map((li) => li.dataset.memberWorker)).toEqual(["helper:deploy", "helper:build"]);
    expect(underScout[0]!.textContent).toContain("deploy");
    expect(underScout[0]!.textContent).toContain("Studio PC");
    expect(underScout[0]!.textContent).toContain("Queued");
    expect(underScout[1]!.textContent).toContain("build");
    expect(underScout[1]!.textContent).toContain("Home");
    expect(underScout[1]!.textContent).toContain("Working");

    // Finished helpers do not appear in Members
    expect(list.textContent).not.toContain("finished-job");
    expect(list.textContent).not.toContain("failed-job");
    expect(list.textContent).not.toContain("cancelled-job");

    // Alt+W from Activity opens Members
    await click($("[data-pane-activity] > [role=tab]"));
    expect($("[data-people-list]")).toBeNull();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyW", altKey: true, bubbles: true, cancelable: true }));
    });
    await found(() => $("[data-people-list]"));
  });

  it("shows open terminal worker runs (including done) under their bot until their terminal closes, opens the live view on click, and places unknown-bot workers in strays", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    const onOpenTerminalPane = vi.fn();
    const launchRun = (id: string, botId: string, label: string, session: string): Message => ({
      id, at: 1, role: "bot", kind: "launch", from: { botId, name: botId, color: "blue" },
      text: `Launched ${label}\nLabel: ${label}\nSession: ${session}`,
    });
    const doneNote: Message = {
      id: "n-done", at: 2, role: "bot", kind: "note", from: { botId: "scout", name: "Scout", color: "blue" },
      text: "[pane dddddddd] [OLD | Opus 5.5 | high] from Wink (scout): DONE OLD branch=x sha=y dirty=no",
    };
    const runs = workerRuns([
      launchRun("l1", "scout", "BUILD | Opus 5.5 | high", "aaaaaaaa-1"),
      launchRun("l2", "scout", "OLD | Opus 5.5 | high", "dddddddd-1"),
      doneNote,
      launchRun("l3", "missing-bot", "ORPHAN | GPT-6 | high", "bbbbbbbb-1"),
    ]).map((run) => ({ run, state: run.state }));
    const roster: PeopleRoster = buildPeopleRoster({
      name: "Launch Crew",
      room: { bots: [{ id: "scout", name: "Scout" }, { id: "second", name: "Second" }], people: [], host: "Edward", me: { id: "host", host: true }, working: [] },
      directory: [scout],
      instances: INSTANCES,
      t: (key, vars) => translate("en", key, vars),
    });
    const makeTeam = (livePanes: Set<string>): WorkerSource => ({
      name: "Launch Crew",
      runs,
      livePanes,
      onOpenTerminalPane,
      readRoster: () => roster,
      jobs: { read: () => ({ lines: [], bots: [], people: [], host: "Edward", me: { id: "host", host: true }, working: [] }), onJump() {} },
    });
    function Harness({ livePanes }: { livePanes: Set<string> }) {
      useShareWorkers("t-group", makeTeam(livePanes));
      return createElement(ShowPane, { workers: true, source: { threadId: "t-group", messages: [] }, hidden: false });
    }
    hostEl = document.body.appendChild(document.createElement("div"));
    root = createRoot(hostEl);
    await act(async () => { showWorkers("t-group"); });
    await act(async () => root!.render(createElement(Harness, { livePanes: new Set(["aaaaaaaa-1", "dddddddd-1", "bbbbbbbb-1"]) })));

    const list = await found(() => $("[data-people-list]"));
    expect($("[data-worker-list]")).toBeNull();

    const buildRow = list.querySelector<HTMLElement>('[data-member-worker="aaaaaaaa-1"]')!;
    expect(buildRow).not.toBeNull();
    expect(buildRow.previousElementSibling?.getAttribute("data-room-bot")).toBe("scout");
    expect(buildRow.textContent).toContain("BUILD");
    await click(buildRow.querySelector("button"));
    expect(onOpenTerminalPane).toHaveBeenCalledWith("aaaaaaaa-1", true);

    const doneRow = list.querySelector<HTMLElement>('[data-member-worker="dddddddd-1"]')!;
    expect(doneRow).not.toBeNull();
    expect(doneRow.previousElementSibling).toBe(buildRow);
    expect(doneRow.textContent).toContain("OLD");
    expect(doneRow.querySelector('[data-worker-state="done"]')?.textContent).toBe("Done");
    await click(doneRow.querySelector("button"));
    expect(onOpenTerminalPane).toHaveBeenCalledWith("dddddddd-1", true);

    const orphanRow = list.querySelector<HTMLElement>('[data-member-worker="bbbbbbbb-1"]')!;
    expect(orphanRow).not.toBeNull();
    expect(list.textContent).toContain("Not in the group");
    expect(orphanRow.closest("ul")?.previousElementSibling?.textContent).toBe("Not in the group");
    await click(orphanRow.querySelector("button"));
    expect(onOpenTerminalPane).toHaveBeenCalledWith("bbbbbbbb-1", true);

    // Spoken label on the pane toggle matches the 3 visible terminal worker rows.
    expect($("[data-show-pane-button]")?.getAttribute("aria-label")).toBe("2 working, 0 waiting, 0 failed, 1 done. Show workers");

    // Closing OLD's terminal removes it from Members and from the button's spoken label.
    await act(async () => root!.render(createElement(Harness, { livePanes: new Set(["aaaaaaaa-1", "bbbbbbbb-1"]) })));
    expect(list.querySelector('[data-member-worker="dddddddd-1"]')).toBeNull();
    expect(list.textContent).not.toContain("OLD");
    expect($("[data-show-pane-button]")?.getAttribute("aria-label")).toBe("2 working, 0 waiting, 0 failed, 0 done. Show workers");
  });

  it("keeps failed and blocked terminal workers under their bot while their terminal is open, drops them on close, and matches the header button's spoken label", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    const launchRun = (id: string, at: number, label: string, session: string): Message => ({
      id, at, role: "bot", kind: "launch", from: { botId: "scout", name: "Scout", color: "blue" },
      text: `Launched ${label}\nLabel: ${label}\nSession: ${session}`,
    });
    const noteRun = (id: string, at: number, pane8: string, label: string, body: string): Message => ({
      id, at, role: "bot", kind: "note", from: { botId: "scout", name: "Scout", color: "blue" },
      text: `[pane ${pane8}] [${label}] from Wink (scout): ${body}`,
    });
    const runs = workerRuns([
      launchRun("l1", 1, "BUILD | Opus 5.5 | high", "11111111-1"),
      noteRun("n1", 2, "11111111", "BUILD | Opus 5.5 | high", "FAIL BUILD branch=x sha=y dirty=no\ncrashed"),
      launchRun("l2", 3, "DEPLOY | Opus 5.5 | high", "22222222-1"),
      noteRun("n2", 4, "22222222", "DEPLOY | Opus 5.5 | high", "BLOCKED DEPLOY branch=x sha=y dirty=no\nstuck"),
    ]).map((run) => ({ run, state: run.state }));
    const roster: PeopleRoster = buildPeopleRoster({
      name: "Launch Crew",
      room: { bots: [{ id: "scout", name: "Scout" }], people: [], host: "Edward", me: { id: "host", host: true }, working: [] },
      directory: [scout],
      instances: INSTANCES,
      t: (key, vars) => translate("en", key, vars),
    });
    const makeTeam = (livePanes: Set<string>): WorkerSource => ({
      name: "Launch Crew",
      runs,
      livePanes,
      readRoster: () => roster,
      jobs: { read: () => ({ lines: [], bots: [], people: [], host: "Edward", me: { id: "host", host: true }, working: [] }), onJump() {} },
    });
    function Harness({ livePanes }: { livePanes: Set<string> }) {
      const team = makeTeam(livePanes);
      return createElement("div", null,
        createElement(ShowPaneButton, { threadId: "t-group", workers: team }),
        createElement(ShowPane, { workers: true, source: { threadId: "t-group", messages: [] }, hidden: false }),
      );
    }
    hostEl = document.body.appendChild(document.createElement("div"));
    root = createRoot(hostEl);
    await act(async () => { showWorkers("t-group"); });
    await act(async () => root!.render(createElement(Harness, { livePanes: new Set(["11111111-1", "22222222-1"]) })));

    const list = await found(() => $("[data-people-list]"));
    const headerBtn = hostEl.querySelector<HTMLButtonElement>(":scope > div > [data-show-pane-button]")!;
    expect(headerBtn.getAttribute("aria-label")).toBe(workerSummary("failed", "blocked"));
    expect(headerBtn.querySelector("[data-worker-badge]")).toBeNull();

    const buildRow = list.querySelector<HTMLElement>('[data-member-worker="11111111-1"]')!;
    const deployRow = list.querySelector<HTMLElement>('[data-member-worker="22222222-1"]')!;
    expect(buildRow).not.toBeNull();
    expect(deployRow).not.toBeNull();
    expect(buildRow.previousElementSibling?.getAttribute("data-room-bot")).toBe("scout");
    expect(deployRow.previousElementSibling).toBe(buildRow);
    expect(buildRow.textContent).toContain("BUILD");
    expect(buildRow.querySelector('[data-worker-state="failed"]')?.textContent).toBe(translate("en", "workers.failed"));
    expect(deployRow.textContent).toContain("DEPLOY");
    expect(deployRow.querySelector('[data-worker-state="blocked"]')?.textContent).toBe(translate("en", "workers.blocked"));

    // Closing DEPLOY's terminal removes DEPLOY and leaves BUILD counted and shown.
    await act(async () => root!.render(createElement(Harness, { livePanes: new Set(["11111111-1"]) })));
    expect(list.querySelector('[data-member-worker="22222222-1"]')).toBeNull();
    expect(list.querySelector('[data-member-worker="11111111-1"] [data-worker-state="failed"]')?.textContent).toBe(translate("en", "workers.failed"));
    expect(headerBtn.getAttribute("aria-label")).toBe("0 working, 0 waiting, 1 failed, 0 done. Show workers");

    // Closing BUILD's terminal removes the last row and returns the header button to its plain label.
    await act(async () => root!.render(createElement(Harness, { livePanes: new Set<string>() })));
    expect(list.querySelectorAll("[data-member-worker]")).toHaveLength(0);
    expect(headerBtn.getAttribute("aria-label")).toBe("Side pane");
  });

  it("opens Members from the group header button for an ended terminal worker with an open terminal and drops it when the terminal closes", async () => {
    const group = ownGroup({
      messages: [
        { id: "l1", at: 1, role: "bot", kind: "launch", from: { botId: "scout", name: "Scout", color: "blue" }, text: "Launched BUILD | Opus 5.5 | high\nLabel: BUILD | Opus 5.5 | high\nSession: 11111111-1" },
        { id: "n1", at: 2, role: "bot", kind: "note", from: { botId: "scout", name: "Scout", color: "blue" }, text: "[pane 11111111] [BUILD | Opus 5.5 | high] from Wink (scout): FAIL BUILD branch=x sha=y dirty=no\ncrashed" },
        { id: "l2", at: 3, role: "bot", kind: "launch", from: { botId: "scout", name: "Scout", color: "blue" }, text: "Launched CHECK | Opus 5.5 | high\nLabel: CHECK | Opus 5.5 | high\nSession: 22222222-1" },
        { id: "n2", at: 4, role: "bot", kind: "note", from: { botId: "scout", name: "Scout", color: "blue" }, text: "[pane 22222222] [CHECK | Opus 5.5 | high] from Wink (scout): BLOCKED CHECK branch=x sha=y dirty=no\nstuck" },
        { id: "l3", at: 5, role: "bot", kind: "launch", from: { botId: "scout", name: "Scout", color: "blue" }, text: "Launched SHIP | Opus 5.5 | high\nLabel: SHIP | Opus 5.5 | high\nSession: 33333333-1" },
        { id: "n3", at: 6, role: "bot", kind: "note", from: { botId: "scout", name: "Scout", color: "blue" }, text: "[pane 33333333] [SHIP | Opus 5.5 | high] from Wink (scout): DONE SHIP branch=x sha=y dirty=no" },
      ],
    });
    await boot({ groups: [group] });
    await act(async () => {
      store.dispatch!({
        type: "setTerminalPanes",
        panes: {},
        threads: {
          [group.threadId]: [
            { sessionId: "11111111-1", label: "BUILD | Opus 5.5 | high" },
            { sessionId: "22222222-1", label: "CHECK | Opus 5.5 | high" },
            { sessionId: "33333333-1", label: "SHIP | Opus 5.5 | high" },
          ],
        },
      });
      store.dispatch!({ type: "select", id: group.id });
    });

    const headerBtn = await found(() => $<HTMLButtonElement>("main [data-show-pane-button]"));
    expect(headerBtn.getAttribute("aria-label")).toBe(workerSummary("failed", "blocked", "done"));

    await click(headerBtn);
    const list = await found(() => $("[data-people-list]"));
    expect($("[data-pane-people] > [role=tab]")?.getAttribute("aria-selected")).toBe("true");
    expect(list.querySelector('[data-member-worker="11111111-1"] [data-worker-state="failed"]')?.textContent).toBe(translate("en", "workers.failed"));
    expect(list.querySelector('[data-member-worker="22222222-1"] [data-worker-state="blocked"]')?.textContent).toBe(translate("en", "workers.blocked"));
    expect(list.querySelector('[data-member-worker="33333333-1"] [data-worker-state="done"]')?.textContent).toBe("Done");

    await act(async () => {
      store.dispatch!({ type: "setTerminalPanes", panes: {}, threads: { [group.threadId]: [] } });
    });
    expect(list.querySelectorAll("[data-member-worker]")).toHaveLength(0);
    expect($("main [data-show-pane-button]")?.getAttribute("aria-label")).toBe("Side pane");
  });
});

describe("Acceptance 3: Real model icons (ProviderBrandMark) and modelDriverKind on PeopleRosterBot", () => {
  it("populates modelDriverKind and modelText (no modelAccent) in buildPeopleRoster and renders ProviderBrandMark instead of a colored dot", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const roster = buildPeopleRoster({
      name: "Launch Crew",
      room: {
        bots: [
          { id: "scout", name: "Scout" },
          { id: "juno", name: "Juno" },
          { id: "muse", name: "MuseBot" },
          { id: "tb-atlas", name: "Atlas", owner: "p-mina" },
        ],
        people: [{ id: "p-mina", name: "Mina" }],
        host: "Edward",
        me: { id: "host", host: true },
        working: [],
      },
      directory: [scout, juno, muse],
      instances: INSTANCES,
      t: (key, vars) => translate("en", key, vars),
    });

    const scoutRow = roster.bots.find((b) => b.id === "scout")!;
    const junoRow = roster.bots.find((b) => b.id === "juno")!;
    const museRow = roster.bots.find((b) => b.id === "muse")!;
    const atlasRow = roster.bots.find((b) => b.id === "tb-atlas")!;

    expect((scoutRow as PeopleRosterBot & { modelDriverKind?: string }).modelDriverKind).toBe("claudeAgent");
    expect(scoutRow.modelText).toBe("Claude Opus");
    expect("modelAccent" in scoutRow).toBe(false);

    expect((junoRow as PeopleRosterBot & { modelDriverKind?: string }).modelDriverKind).toBe("codex");
    expect(junoRow.modelText).toBe("GPT-6.2");

    expect((museRow as PeopleRosterBot & { modelDriverKind?: string }).modelDriverKind).toBe("museAgent");
    expect(museRow.modelText).toBe("Meta Muse Ember 1.1");

    // Teammate's bot without shared model metadata stays empty
    expect((atlasRow as PeopleRosterBot & { modelDriverKind?: string }).modelDriverKind).toBeUndefined();
    expect(atlasRow.modelText).toBeNull();

    // Render PeoplePage with a remote bot that DOES have modelDriverKind + modelText set directly
    const withRemoteModel: PeopleRoster = {
      ...roster,
      people: roster.people.map((person) => ({
        ...person,
        bots: person.bots.map((bot) =>
          bot.id === "tb-atlas"
            ? { ...bot, modelText: "Gemini 4 Neon", modelDriverKind: "geminiAgent" } as PeopleRosterBot
            : bot,
        ),
      })),
    };

    hostEl = document.body.appendChild(document.createElement("div"));
    root = createRoot(hostEl);
    await act(async () => root!.render(createElement(PeoplePage, { roster: withRemoteModel, maximized: false })));

    const plain = (markup: string) => markup.replace(/(mark)[Rr]\w+/g, "$1");
    for (const [botId, driverKind, expectedText] of [
      ["scout", "claudeAgent", "Claude Opus"],
      ["juno", "codex", "GPT-6.2"],
      ["muse", "museAgent", "Meta Muse Ember 1.1"],
      ["tb-atlas", "geminiAgent", "Gemini 4 Neon"],
    ] as const) {
      const line = hostEl.querySelector(`[data-room-bot="${botId}"] [data-bot-model-line]`)!;
      expect(line, botId).not.toBeNull();
      expect(line.textContent).toBe(expectedText);
      // No colored dot
      expect(line.querySelector("span.rounded-full")).toBeNull();
      // Matches ProviderBrandMark from ProviderIcons.tsx
      const expectedHost = document.createElement("div");
      const expectedRoot = createRoot(expectedHost);
      await act(async () => expectedRoot.render(createElement(ProviderBrandMark, { driverKind, size: 14 })));
      expect(plain(line.querySelector("svg")!.outerHTML)).toBe(plain(expectedHost.querySelector("svg")!.outerHTML));
      const expectedBrand = expectedHost.querySelector<HTMLElement>("[data-brand-mark]");
      if (expectedBrand) {
        const actualBrand = line.querySelector<HTMLElement>("[data-brand-mark]");
        expect(actualBrand).not.toBeNull();
        expect(actualBrand!.style.getPropertyValue("--color-ink").trim()).toBe(expectedBrand.style.getPropertyValue("--color-ink").trim());
      }
      await act(async () => expectedRoot.unmount());
    }
  });

  it("says working with a spinner, queued and waiting in the words for jobs, each at the row's end", async () => {
    const jobs = ["working", "queued", "waiting"] as const;
    const bots = jobs.map((status): PeopleRosterBot => ({ id: status, owner: "host", name: status, avatar: { name: status, color: "blue" }, modelText: null, status, isLead: false }));
    const roster: PeopleRoster = { name: "Launch Crew", people: [{ id: "host", name: "Mira", kind: "you", here: true, bots }], bots, removed: [] };
    const list = document.body.appendChild(document.createElement("div"));
    const drawn = createRoot(list);
    await act(async () => drawn.render(createElement(PeoplePage, { roster, maximized: false })));
    const ends = jobs.map((job) => list.querySelector(`[data-room-bot="${job}"] .member-end > [data-worker-state="${job}"]`)!);
    expect(ends.map((status) => status.getAttribute("aria-label") ?? status.textContent)).toEqual(jobs.map((job) => translate("en", JOB_LABEL[job])));
    expect(ends.map((status) => Boolean(status.querySelector(".animate-spin")))).toEqual([true, false, false]);
    await act(async () => drawn.unmount());
    list.remove();
  });
});

// Layout, :hover and pointer vs keyboard focus need a real browser.
describe.skipIf(!process.env.PLAYWRIGHT)("Members row in Chromium", () => {
  /** Every bot shared, which only a real group's store says. */
  const SHARED = `<div className="show-people-scroll"><ul>{roster.people.map((person) => <MemberCard key={person.id} person={person} folded={false} toggle={() => {}} {...menu} menuKey={person.id} label={person.name}
    bots={person.bots.map((bot) => ({ bot, shared: true, ...menu, menuKey: bot.id, label: bot.name }))} />)}</ul></div>`;

  async function openRoster(awayName?: string, tree = "<PeoplePage roster={roster} maximized={false} onMention={() => {}} />") {
    const require = createRequire(import.meta.url);
    const { chromium } = require(process.env.PLAYWRIGHT!);
    const browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
    onTestFinished(() => browser.close());
    const page = await browser.newPage();
    const roster = buildPeopleRoster({
      name: "Launch Crew",
      room: {
        bots: [scout, juno, { id: "third", name: "세 번째", model: { kind: "codex", label: "GPT-6.3 Astra" } }, ...(awayName ? [{ id: "fourth", name: "Fourth", owner: "mina" }] : [])],
        people: [{ id: "mina", name: awayName ?? "Mina" }], online: awayName ? [] : ["mina"], host: "Edward", me: { id: "host", host: true },
        working: [{ id: "third", since: new Date(2026, 11, 27, 20, 41).getTime() }], needs: new Set(["scout"]), queued: ["juno"],
      },
      directory: [scout, juno], instances: INSTANCES, t: (key, vars) => translate("en", key, vars),
    });
    const { build } = require("esbuild") as typeof import("esbuild");
    const bundle = await build({
      stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
        import { createRoot } from "react-dom/client";
        import { MemberCard } from "./src/components/MemberCard";
        import { ProviderBrandMark } from "./src/components/ProviderIcons";
        import { PeoplePage } from "./src/components/WorkerRows";
        const roster = ${JSON.stringify(roster)}, menu = { open: false, phone: false, setMenu() {} };
        createRoot(document.querySelector("main")).render(${tree});
      ` },
      bundle: true, write: false, jsx: "automatic", loader: { ".svg": "text" },
      define: { "import.meta.env": "{}", "import.meta.glob": "Object" },
    });
    await page.route("http://wink.test/**", (route: { request(): { url(): string }; fulfill(opts: { body: string; contentType: string }): Promise<void>; abort(): Promise<void> }) =>
      route.request().url() === "http://wink.test/"
        ? route.fulfill({ contentType: "text/html", body: '<!doctype html><main style="width:440px"></main>' })
        : route.abort());
    await page.goto("http://wink.test/");
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const row = page.locator('[data-room-bot="scout"]');
    await row.waitFor({ timeout: 3000 });
    const { compile } = await import("tailwindcss");
    const compiler = await compile('@import "./src/styles.css"; @import "./src/components/PaneTray.css"; @import "./src/components/MemberCard.css";', {
      base: process.cwd(),
      loadStylesheet: async (id, base) => {
        const path = id === "tailwindcss" ? resolve(dirname(require.resolve("tailwindcss")), "../index.css") : resolve(base, id);
        return { path, base: dirname(path), content: readFileSync(path, "utf8") };
      },
    });
    const classes = await page.evaluate(() => [...document.querySelectorAll("[class]")].flatMap(el => [...el.classList]));
    await page.mouse.move(600, 300);
    await page.addStyleTag({ content: compiler.build(classes) });
    const more = row.locator("[data-member-more]");
    const opacity = () => more.evaluate((el: Element) => getComputedStyle(el).opacity);
    return { page, row, more, opacity };
  }

  it("keeps every status fixed on hover, all ending on one edge", async () => {
    const { page, row, opacity } = await openRoster();
    const edges = () => page.locator("[data-worker-state]").evaluateAll((els: Element[]) => els.map(el => el.getBoundingClientRect().right));
    await expect.poll(opacity).toBe("0");
    const rest = await edges();
    await row.hover();
    await expect.poll(opacity).toBe("1");
    expect(await edges()).toEqual(rest);
    expect([rest.length, new Set(rest).size]).toEqual([3, 1]);
  });

  it("never puts a status on a second line, also beside Shared, a long name and a PC that is off", async () => {
    const { page } = await openRoster("디자인시스템개발팀김민서매니저프로젝트협업서비스운영팀", SHARED);
    for (const width of [300, 340, 390, 420, 590, 900]) {
      const { rows, overflow } = await page.evaluate((px: number) => {
        const main = document.querySelector<HTMLElement>("main")!;
        main.style.width = `${px}px`;
        const middle = (box: DOMRect) => box.top + box.height / 2;
        return { overflow: main.scrollWidth > px, rows: [...main.querySelectorAll('[data-member="bot"]')].map((row) => {
          const box = row.getBoundingClientRect();
          const tag = row.querySelector("[data-bot-shared]")!;
          const parts = [".member-avatar", ".member-bot", "[data-worker-state]", ...(tag.checkVisibility() ? ["[data-bot-shared]"] : [])].map((part) => row.querySelector(part)!.getBoundingClientRect());
          return {
            high: box.height, oneLine: parts.every((part) => part.height <= 20 && Math.abs(middle(part) - middle(box)) <= 1),
            clear: parts.every((part, i) => part.right <= (parts[i + 1]?.left ?? box.right)),
            // in a narrow pane words take the room of the tag
            tag: tag.checkVisibility() === (px > 400 || row.querySelector('[data-worker-state="working"]') !== null),
          };
        }) };
      }, width);
      expect(overflow, String(width)).toBe(false);
      expect(rows, String(width)).toEqual(Array(4).fill({ high: 32, oneLine: true, clear: true, tag: true }));
    }
  });

  it("stands the bots of every person on one left edge, and all rows end on one right edge", async () => {
    const { page } = await openRoster("Mina", SHARED);
    for (const width of [300, 340, 390, 420, 590, 900]) {
      const edges = await page.evaluate((px: number) => {
        document.querySelector<HTMLElement>("main")!.style.width = `${px}px`;
        const all = (selector: string, side: "left" | "right") => [...new Set([...document.querySelectorAll(`[data-member="bot"] ${selector}`)].map((el) => el.getBoundingClientRect()[side]))];
        return { faces: all(".member-avatar", "left"), names: all(".member-name", "left"), ends: all(".member-end", "right") };
      }, width);
      expect(edges, String(width)).toEqual({ faces: [64], names: [93], ends: [width - 13] });
    }
  });

  it("paints each model's icon in its brand's own color, at rest and under the pointer", async () => {
    const { page, row } = await openRoster(undefined, "<><p>{roster.bots.map((bot) => <ProviderBrandMark key={bot.id} driverKind={bot.modelDriverKind} size={14} />)}</p><PeoplePage roster={roster} maximized={false} onMention={() => {}} /></>");
    const paint = (selector: string): Promise<string[]> => page.locator(`${selector} svg`).evaluateAll((marks: Element[]) => marks.map((mark) => {
      const said = [mark, ...mark.querySelectorAll("*")].map((el) => { const { fill, stroke } = getComputedStyle(el); return [fill, stroke].join(); });
      for (let el: Element | null = mark; el; el = el.parentElement) { const { opacity, filter } = getComputedStyle(el); said.push(opacity, filter); }
      return [...new Set(said)].join(" ");
    }));
    const brands = await paint("p");
    expect(brands[0]).toContain("rgb(217, 119, 87)");
    expect(await paint("[data-bot-model-line]")).toEqual(brands);
    await row.hover();
    expect(await paint("[data-bot-model-line]")).toEqual(brands);
  });

  it("keeps the working spinner, standing still, when less motion is asked for", async () => {
    const { page } = await openRoster();
    const spinner = page.locator(".member-end .animate-spin");
    const moves = () => spinner.evaluate((el: Element) => getComputedStyle(el).animationName);
    expect(await moves()).toBe("spin");
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect([await moves(), await spinner.isVisible()]).toEqual(["none", true]);
  });

  it("keeps the sizes of the picked picture at every width of the pane", async () => {
    const { page } = await openRoster("Mina");
    for (const width of [340, 420, 690, 1100]) {
      const sizes = await page.evaluate((px: number) => {
        document.querySelector<HTMLElement>("main")!.style.width = `${px}px`;
        const size = (selector: string) => [...new Set([...document.querySelectorAll(selector)].map((el) => getComputedStyle(el).fontSize))].join();
        const face = (selector: string) => [...new Set([...document.querySelectorAll(selector)].map((el) => Math.round(el.getBoundingClientRect().width)))].join();
        return {
          group: size("h2"), count: size(".show-workers-title p"), person: size('[data-member="person"] .member-name'), bot: size('[data-member="bot"] .member-name'),
          model: size("[data-bot-model-line]"), status: size("[data-worker-state]"), personFace: face(".member-face"), botFace: face(".member-avatar"),
        };
      }, width);
      expect(sizes, String(width)).toEqual({ group: "13px", count: "12px", person: "13px", bot: "13px", model: "13px", status: "13px", personFace: "22", botFace: "20" });
    }
  });

  it("hides ⋯ after pointer leave when a second click, Escape or an outside click closes the menu", async () => {
    const { page, row, more, opacity } = await openRoster();
    for (const close of [() => more.click(), () => page.keyboard.press("Escape"), () => page.mouse.click(600, 300)]) {
      await row.hover();
      await more.click();
      await page.getByRole("menu").waitFor();
      await close();
      await page.mouse.move(600, 300);
      expect(await more.getAttribute("aria-expanded")).toBe("false");
      await expect.poll(opacity).toBe("0");
    }
  });

  it("leaves the ⋯ of every row free to press, also on a phone", async () => {
    const { page } = await openRoster("Mina");
    const free = () => page.locator("[data-member-more]").evaluateAll((all: Element[]) => all.map((more) => {
      const { left, top, width, height } = more.getBoundingClientRect();
      return [more.getAttribute("aria-label"), more.contains(document.elementFromPoint(left + width / 2, top + height / 2))];
    }));
    const rows = ["Scout", "Juno", "세 번째", "Mina", "Fourth"].map((name) => [`More actions for ${name}`, true]);
    expect(await free()).toEqual(rows);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator("main").evaluate((main: HTMLElement) => { main.style.width = "auto"; });
    expect(await free()).toEqual(rows);
  });

  it("shows ⋯ on Tab and returns visible keyboard focus after Escape", async () => {
    const { page, more, opacity } = await openRoster();
    await page.keyboard.press("Tab");
    expect(await page.locator("[data-member-toggle]").first().evaluate((el: Element) => el.matches(":focus-visible"))).toBe(true);
    await page.keyboard.press("Tab");
    await expect.poll(opacity).toBe("1");
    await page.keyboard.press("Enter");
    await page.getByRole("menu").waitFor();
    await page.keyboard.press("Escape");
    expect(await more.evaluate((el: Element) => el.matches(":focus-visible"))).toBe(true);
    await expect.poll(opacity).toBe("1");
  });

  it("folds and unfolds your own bots on a press beside the chevron", async () => {
    const { page } = await openRoster();
    const toggle = page.locator("[data-member-toggle]").first();
    // Your own name is no label for the chevron, so only the chevron's cover takes the press.
    await page.evaluate(() => {
      const label = document.querySelector("label.member-caption")!;
      const name = document.createElement("span");
      name.className = label.className;
      name.append(...label.childNodes);
      label.replaceWith(name);
    });
    const { x, y, width, height } = await page.locator('[data-member="person"]').first().boundingBox();
    for (const open of ["false", "true"]) {
      await page.mouse.click(x + width * 0.6, y + height / 2, { delay: 150 });
      expect(await toggle.getAttribute("aria-expanded")).toBe(open);
    }
  });

  it("keeps the tails of the letters in the group's name", async () => {
    const { page } = await openRoster();
    for (const width of [300, 384, 440, 600, 900]) {
      const cut = await page.evaluate((px: number) => {
        document.querySelector<HTMLElement>("main")!.style.width = `${px}px`;
        const name = document.querySelector(".show-workers-title h2")!;
        return name.scrollHeight - name.clientHeight;
      }, width);
      expect(cut, String(width)).toBeLessThanOrEqual(0);
    }
  });

  it("clicks the focused chevron without opening an invisible menu button", async () => {
    const { page } = await openRoster("Mina");
    const online = page.locator(".member-face[title]").first();
    expect(await online.evaluate((face: Element) => {
      const rect = face.getBoundingClientRect();
      return face.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    })).toBe(true);
    await online.click();
    expect(await page.locator("[data-member-toggle]").first().getAttribute("aria-expanded")).toBe("false");
    await page.keyboard.press("Tab");
    const toggle = page.locator('[data-member-card="mina"] [data-member-toggle]');
    await toggle.focus();
    const { x, y, width, height } = await toggle.boundingBox();
    await page.mouse.click(x + width / 2, y + height / 2);
    expect(await toggle.getAttribute("aria-expanded")).toBe("false");
    expect(await page.getByRole("menu").count()).toBe(0);
  });
});

describe("Item 4b: Keyboard access to bot ⋯ menu (Message + Remove confirm, replacing hover Remove)", () => {
  it("lets Tab reach a bot's ⋯ button on desktop, Enter opens Message + Remove, and Message inserts '@Name ' into the composer", async () => {
    await boot({ groups: [hostedGroup()] });
    await act(async () => store.dispatch!({ type: "select", id: "g-shared" }));
    const list = await openMembersTab();

    const scoutRow = list.querySelector<HTMLElement>('[data-room-bot="scout"]')!;
    // Desktop hover 'Remove' text button is replaced by ⋯
    expect([...scoutRow.querySelectorAll("button")].filter((b) => b.textContent?.trim() === "Remove")).toHaveLength(0);

    // Tabbing through focusable controls inside the list reaches Scout's ⋯ button
    const focusables = [...list.querySelectorAll<HTMLElement>("button:not([disabled]), [tabindex]:not([tabindex='-1'])")];
    const moreBtn = scoutRow.querySelector<HTMLButtonElement>("[data-member-more]")!;
    expect(moreBtn).not.toBeNull();
    expect(focusables).toContain(moreBtn);
    expect(moreBtn.className).not.toContain("group-focus-within/row:opacity-100");
    expect(moreBtn.className).toContain("focus-visible:opacity-100");

    // Focus via keyboard and activate with Enter (simulating native button Enter -> click)
    await act(async () => {
      moreBtn.focus();
      expect(document.activeElement).toBe(moreBtn);
      const enter = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true });
      moreBtn.dispatchEvent(enter);
      if (!enter.defaultPrevented) moreBtn.click();
    });

    const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
    const items = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    expect(items.map((el) => el.textContent?.trim())).toEqual(["Message", "Remove"]);

    // Selecting Message puts "@Scout " in the composer and focuses it
    await click(menu.querySelector('[data-menu-action="message"]'));
    const box = $("textarea[data-orbit-composer]") as HTMLTextAreaElement;
    expect(box.value).toBe("@Scout ");
    expect(document.activeElement).toBe(box);
  });

  it("shows ⋯ with Message (and no Remove) on a non-removable bot in a joined group", async () => {
    await boot({ joinedRooms: [joinedRoomView()] });
    await act(async () => store.dispatch!({ type: "select", id: "joined:r-joined" }));
    await found(() => $('[data-team-room="joined"][data-team-room-phase="live"]'));
    const list = await openMembersTab();

    const pixelRow = list.querySelector<HTMLElement>('[data-room-bot="h-pixel"]')!;
    const moreBtn = pixelRow.querySelector<HTMLButtonElement>("[data-member-more]")!;
    expect(moreBtn).not.toBeNull();
    await click(moreBtn);
    const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
    expect([...menu.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent?.trim())).toEqual(["Message"]);
  });
});

describe("Acceptance 4: Every Remove path asks first (Cancel, Escape, backdrop remove nothing; Confirm removes)", () => {
  async function assertConfirmFlow(
    trigger: () => Promise<void>,
    expectedTitle: string,
    expectedRequest: { method: string; path: string },
  ) {
    // 1. Trigger -> dialog opens, nothing removed yet -> Cancel removes nothing
    await trigger();
    let dialog = await found(() => document.querySelector<HTMLElement>('[role="dialog"]'));
    expect(dialog.textContent).toContain(expectedTitle);
    expect(mutations()).toHaveLength(0);
    await click([...dialog.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Cancel"));
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
    expect(mutations()).toHaveLength(0);

    // 2. Trigger -> Escape removes nothing
    await trigger();
    dialog = await found(() => document.querySelector<HTMLElement>('[role="dialog"]'));
    expect(mutations()).toHaveLength(0);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
    expect(mutations()).toHaveLength(0);

    // 3. Trigger -> Tap / click backdrop outside removes nothing
    await trigger();
    dialog = await found(() => document.querySelector<HTMLElement>('[role="dialog"]'));
    expect(mutations()).toHaveLength(0);
    await act(async () => {
      dialog.parentElement!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
    expect(mutations()).toHaveLength(0);

    // 4. Trigger -> Pressing Confirm's Remove actually removes
    await trigger();
    dialog = await found(() => document.querySelector<HTMLElement>('[role="dialog"]'));
    const confirmRemove = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Remove");
    await click(confirmRemove);
    await vi.waitFor(() => {
      expect(calls).toContainEqual(expect.objectContaining(expectedRequest));
    });
  }

  it("keeps a bot added on another PC while Remove is open", async () => {
    await boot({ groups: [ownGroup()] });
    await act(async () => store.dispatch!({ type: "select", id: "g-own" }));
    const list = await openMembersTab();
    await click(list.querySelector('[data-room-bot="scout"] [data-member-more]'));
    const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
    await click(menu.querySelector('[data-menu-action="remove"]'));
    const dialog = await found(() => document.querySelector<HTMLElement>('[role="dialog"]'));
    expect(dialog.textContent).toContain("Remove Scout?");
    await act(async () => store.dispatch!({ type: "groupPatched", group: { id: "g-own", memberIds: ["scout", "juno", "muse"] } }));
    await click([...dialog.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Remove"));
    expect(mutations()).toEqual([{ method: "PATCH", path: "/api/groups/g-own", body: { removeMemberId: "scout" } }]);
    expect(store.groups[0].memberIds).toEqual(["juno", "muse"]);
  });

  it("own-bot group (desktop): bot ⋯ menu Remove confirms before removing", async () => {
    await boot({ groups: [ownGroup()] });
    await act(async () => store.dispatch!({ type: "select", id: "g-own" }));
    const list = await openMembersTab();
    await assertConfirmFlow(async () => {
      await click(list.querySelector('[data-room-bot="scout"] [data-member-more]'));
      const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
      await click(menu.querySelector('[data-menu-action="remove"]'));
    }, "Remove Scout?", { method: "PATCH", path: "/api/groups/g-own" });
  });

  it("own-bot group (desktop): bot right-click Remove confirms before removing", async () => {
    await boot({ groups: [ownGroup()] });
    await act(async () => store.dispatch!({ type: "select", id: "g-own" }));
    const list = await openMembersTab();
    await assertConfirmFlow(async () => {
      await rightClick(list.querySelector('[data-room-bot="scout"]')!);
      const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
      await click(menu.querySelector('[data-menu-action="remove"]'));
    }, "Remove Scout?", { method: "PATCH", path: "/api/groups/g-own" });
  });

  it("own-bot group (phone): bot ⋯ menu Remove confirms before removing", async () => {
    await boot({ groups: [ownGroup()], phone: true });
    await act(async () => store.dispatch!({ type: "select", id: "g-own" }));
    const list = await openMembersTab();
    await assertConfirmFlow(async () => {
      await click(list.querySelector('[data-room-bot="scout"] [data-member-more]'));
      const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
      await click(menu.querySelector('[data-menu-action="remove"]'));
    }, "Remove Scout?", { method: "PATCH", path: "/api/groups/g-own" });
  });

  it("own-bot group (phone): bot long-press Remove confirms before removing", async () => {
    await boot({ groups: [ownGroup()], phone: true, touch: true });
    await act(async () => store.dispatch!({ type: "select", id: "g-own" }));
    const list = await openMembersTab();
    await assertConfirmFlow(async () => {
      await longPress(list.querySelector('[data-room-bot="scout"]')!);
      const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
      await click(menu.querySelector('[data-menu-action="remove"]'));
    }, "Remove Scout?", { method: "PATCH", path: "/api/groups/g-own" });
  });

  it("hosted group (desktop): teammate bot ⋯ menu Remove confirms before removing", async () => {
    await boot({ groups: [hostedGroup()] });
    await act(async () => store.dispatch!({ type: "select", id: "g-shared" }));
    const list = await openMembersTab();
    await assertConfirmFlow(async () => {
      await click(list.querySelector('[data-room-bot="tb-atlas"] [data-member-more]'));
      const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
      await click(menu.querySelector('[data-menu-action="remove"]'));
    }, "Remove Atlas?", { method: "DELETE", path: "/api/rooms/r-shared/bots/tb-atlas" });
  });

  it("hosted group (desktop): teammate bot right-click Remove confirms before removing", async () => {
    await boot({ groups: [hostedGroup()] });
    await act(async () => store.dispatch!({ type: "select", id: "g-shared" }));
    const list = await openMembersTab();
    await assertConfirmFlow(async () => {
      await rightClick(list.querySelector('[data-room-bot="tb-atlas"]')!);
      const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
      await click(menu.querySelector('[data-menu-action="remove"]'));
    }, "Remove Atlas?", { method: "DELETE", path: "/api/rooms/r-shared/bots/tb-atlas" });
  });

  it("hosted group (phone): teammate bot ⋯ menu Remove confirms before removing", async () => {
    await boot({ groups: [hostedGroup()], phone: true });
    await act(async () => store.dispatch!({ type: "select", id: "g-shared" }));
    const list = await openMembersTab();
    await assertConfirmFlow(async () => {
      await click(list.querySelector('[data-room-bot="tb-atlas"] [data-member-more]'));
      const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
      await click(menu.querySelector('[data-menu-action="remove"]'));
    }, "Remove Atlas?", { method: "DELETE", path: "/api/rooms/r-shared/bots/tb-atlas" });
  });

  it("hosted group (desktop): person ⋯ menu Remove confirms before removing", async () => {
    await boot({ groups: [hostedGroup()] });
    await act(async () => store.dispatch!({ type: "select", id: "g-shared" }));
    const list = await openMembersTab();
    const minaRow = () => [...list.querySelectorAll<HTMLElement>('[data-member="person"]')].find((r) => r.textContent?.includes("Mina"))!;
    await assertConfirmFlow(async () => {
      await click(minaRow().querySelector("[data-member-more]"));
      const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
      await click(menu.querySelector('[data-menu-action="remove"]'));
    }, "Remove Mina?", { method: "DELETE", path: "/api/rooms/r-shared/people/p-mina" });
  });

  it("hosted group (desktop): person right-click Remove confirms before removing", async () => {
    await boot({ groups: [hostedGroup()] });
    await act(async () => store.dispatch!({ type: "select", id: "g-shared" }));
    const list = await openMembersTab();
    const minaRow = () => [...list.querySelectorAll<HTMLElement>('[data-member="person"]')].find((r) => r.textContent?.includes("Mina"))!;
    await assertConfirmFlow(async () => {
      await rightClick(minaRow());
      const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
      await click(menu.querySelector('[data-menu-action="remove"]'));
    }, "Remove Mina?", { method: "DELETE", path: "/api/rooms/r-shared/people/p-mina" });
  });

  it("hosted group (phone): person ⋯ menu Remove confirms before removing", async () => {
    await boot({ groups: [hostedGroup()], phone: true });
    await act(async () => store.dispatch!({ type: "select", id: "g-shared" }));
    const list = await openMembersTab();
    const minaRow = () => [...list.querySelectorAll<HTMLElement>('[data-member="person"]')].find((r) => r.textContent?.includes("Mina"))!;
    await assertConfirmFlow(async () => {
      await click(minaRow().querySelector("[data-member-more]"));
      const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
      await click(menu.querySelector('[data-menu-action="remove"]'));
    }, "Remove Mina?", { method: "DELETE", path: "/api/rooms/r-shared/people/p-mina" });
  });

  it("hosted group (phone): person long-press Remove confirms before removing", async () => {
    await boot({ groups: [hostedGroup()], phone: true, touch: true });
    await act(async () => store.dispatch!({ type: "select", id: "g-shared" }));
    const list = await openMembersTab();
    const minaRow = () => [...list.querySelectorAll<HTMLElement>('[data-member="person"]')].find((r) => r.textContent?.includes("Mina"))!;
    await assertConfirmFlow(async () => {
      await longPress(minaRow());
      const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
      await click(menu.querySelector('[data-menu-action="remove"]'));
    }, "Remove Mina?", { method: "DELETE", path: "/api/rooms/r-shared/people/p-mina" });
  });

  it.each(["menu", "right-click"])("confirms Remove on the host's bot from the owner's other PC by %s", async (via) => {
    await boot({ joinedRooms: [joinedRoomView({ owner: true })] });
    await act(async () => store.dispatch!({ type: "select", id: "joined:r-joined" }));
    await found(() => $('[data-team-room="joined"][data-team-room-phase="live"]'));
    const list = await openMembersTab();
    await assertConfirmFlow(async () => {
      const row = list.querySelector<HTMLElement>('[data-room-bot="h-pixel"]')!;
      if (via === "menu") await click(row.querySelector("[data-member-more]"));
      else await rightClick(row);
      const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
      expect([...menu.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent?.trim())).toEqual(["Message", "Remove"]);
      await click(menu.querySelector('[data-menu-action="remove"]'));
    }, "Remove Pixel?", { method: "DELETE", path: "/api/joined/rooms/r-joined/bots/h-pixel" });
  });

  it("joined group (desktop): own bot ⋯ menu Remove confirms before removing", async () => {
    await boot({ joinedRooms: [joinedRoomView()] });
    await act(async () => store.dispatch!({ type: "select", id: "joined:r-joined" }));
    await found(() => $('[data-team-room="joined"][data-team-room-phase="live"]'));
    const list = await openMembersTab();
    await assertConfirmFlow(async () => {
      await click(list.querySelector('[data-room-bot="tb-own"] [data-member-more]'));
      const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
      await click(menu.querySelector('[data-menu-action="remove"]'));
    }, "Remove Scout?", { method: "DELETE", path: "/api/joined/rooms/r-joined/bots/tb-own" });
  });

  it("joined group (desktop): own bot right-click Remove confirms before removing", async () => {
    await boot({ joinedRooms: [joinedRoomView()] });
    await act(async () => store.dispatch!({ type: "select", id: "joined:r-joined" }));
    await found(() => $('[data-team-room="joined"][data-team-room-phase="live"]'));
    const list = await openMembersTab();
    await assertConfirmFlow(async () => {
      await rightClick(list.querySelector('[data-room-bot="tb-own"]')!);
      const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
      await click(menu.querySelector('[data-menu-action="remove"]'));
    }, "Remove Scout?", { method: "DELETE", path: "/api/joined/rooms/r-joined/bots/tb-own" });
  });

  it("joined group (phone): own bot ⋯ menu Remove confirms before removing", async () => {
    await boot({ joinedRooms: [joinedRoomView()], phone: true });
    await act(async () => store.dispatch!({ type: "select", id: "joined:r-joined" }));
    await found(() => $('[data-team-room="joined"][data-team-room-phase="live"]'));
    const list = await openMembersTab();
    await assertConfirmFlow(async () => {
      await click(list.querySelector('[data-room-bot="tb-own"] [data-member-more]'));
      const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
      await click(menu.querySelector('[data-menu-action="remove"]'));
    }, "Remove Scout?", { method: "DELETE", path: "/api/joined/rooms/r-joined/bots/tb-own" });
  });

  it("joined group (desktop, owner seat): person ⋯ menu and right-click Remove confirm before removing", async () => {
    await boot({ joinedRooms: [joinedRoomView({ owner: true })] });
    await act(async () => store.dispatch!({ type: "select", id: "joined:r-joined" }));
    await found(() => $('[data-team-room="joined"][data-team-room-phase="live"]'));
    const list = await openMembersTab();
    const minaRow = () => [...list.querySelectorAll<HTMLElement>('[data-member="person"]')].find((r) => r.textContent?.includes("Mina"))!;
    await assertConfirmFlow(async () => {
      await click(minaRow().querySelector("[data-member-more]"));
      const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
      await click(menu.querySelector('[data-menu-action="remove"]'));
    }, "Remove Mina?", { method: "DELETE", path: "/api/joined/rooms/r-joined/people/p-mina" });
  });

  it("joined group (desktop, owner seat): person right-click Remove confirms before removing", async () => {
    await boot({ joinedRooms: [joinedRoomView({ owner: true })] });
    await act(async () => store.dispatch!({ type: "select", id: "joined:r-joined" }));
    await found(() => $('[data-team-room="joined"][data-team-room-phase="live"]'));
    const list = await openMembersTab();
    const minaRow = () => [...list.querySelectorAll<HTMLElement>('[data-member="person"]')].find((r) => r.textContent?.includes("Mina"))!;
    await assertConfirmFlow(async () => {
      await rightClick(minaRow());
      const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
      await click(menu.querySelector('[data-menu-action="remove"]'));
    }, "Remove Mina?", { method: "DELETE", path: "/api/joined/rooms/r-joined/people/p-mina" });
  });

  it("joined group (phone, owner seat): person ⋯ menu Remove confirms before removing", async () => {
    await boot({ joinedRooms: [joinedRoomView({ owner: true })], phone: true });
    await act(async () => store.dispatch!({ type: "select", id: "joined:r-joined" }));
    await found(() => $('[data-team-room="joined"][data-team-room-phase="live"]'));
    const list = await openMembersTab();
    const minaRow = () => [...list.querySelectorAll<HTMLElement>('[data-member="person"]')].find((r) => r.textContent?.includes("Mina"))!;
    await assertConfirmFlow(async () => {
      await click(minaRow().querySelector("[data-member-more]"));
      const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
      await click(menu.querySelector('[data-menu-action="remove"]'));
    }, "Remove Mina?", { method: "DELETE", path: "/api/joined/rooms/r-joined/people/p-mina" });
  });

  it("joined group (phone, owner seat): person long-press Remove confirms before removing", async () => {
    await boot({ joinedRooms: [joinedRoomView({ owner: true })], phone: true, touch: true });
    await act(async () => store.dispatch!({ type: "select", id: "joined:r-joined" }));
    await found(() => $('[data-team-room="joined"][data-team-room-phase="live"]'));
    const list = await openMembersTab();
    const minaRow = () => [...list.querySelectorAll<HTMLElement>('[data-member="person"]')].find((r) => r.textContent?.includes("Mina"))!;
    await assertConfirmFlow(async () => {
      await longPress(minaRow());
      const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
      await click(menu.querySelector('[data-menu-action="remove"]'));
    }, "Remove Mina?", { method: "DELETE", path: "/api/joined/rooms/r-joined/people/p-mina" });
  });
});

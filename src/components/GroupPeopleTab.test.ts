// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { retryPortrait } from "@/lib/room-portraits";
import { roomAlertsOn } from "@/lib/room-alerts";
import { closeShow } from "@/lib/show-pane";
import { PHONE_QUERY } from "@/lib/phone-swipe";
import type { useStore } from "@/state/store";
import type { Bot, Group } from "@/state/store-types";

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
import { buildPeopleRoster } from "./WorkerRows";

const NAME = ".member-name, .truncate.font-medium";
const CODE = `wkr1:host.example.test:inv_group.wki_${"A".repeat(43)}`;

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
  title: `${name} private instruction line`,
  description: `${name} private secret note`,
  notifications: true,
  color: "blue",
  unread: false,
  modelSelection: { instanceId: "claude", model: "opus" },
  messages: [],
  ...extra,
});

const scout = makeBot("scout", "Scout", { color: "blue" });
const juno = makeBot("juno", "Juno", { color: "purple" });
const comet = makeBot("comet", "Comet", { color: "green" });

const sharedGroup = (overrides: Partial<Group> = {}): Group => ({
  id: "g-shared",
  threadId: "g-shared-thread",
  name: "Launch Crew",
  memberIds: ["scout", "juno"],
  defaultResponder: { kind: "member", botId: "scout" },
  bulletin: "Ship clean code.",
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

const joinedRoomView = (olderHost = false) => ({
  roomId: "r-joined",
  status: "joined" as const,
  link: "live" as const,
  me: { id: "p-ben", name: "Ben" },
  state: {
    roomName: "Studio",
    host: "Edward",
    people: [
      { id: "p-ben", name: "Ben" },
      { id: "p-mina", name: "Mina" },
    ],
    bots: [{ id: "h-pixel", name: "Pixel", color: "blue" }],
    ...(olderHost ? {} : {
      answers: { kind: "member" as const, botId: "h-pixel" },
      teamBots: [{ id: "tb-mochi", name: "Mochi", color: "pink", owner: "p-mina" }],
    }),
  },
  ...(olderHost ? {} : { online: ["p-ben", "p-mina"], myBots: [] as Array<{ id: string; botId: string }> }),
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
const typeText = async (box: HTMLTextAreaElement, value: string, caret = value.length) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, value);
    box.setSelectionRange(caret, caret);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const pressEnter = async (box: HTMLTextAreaElement) => {
  await act(async () => {
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true }));
  });
};
const rightClick = async (target: Element) => {
  await act(async () => {
    target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 180, clientY: 160 }));
  });
};

async function boot({
  bots = [scout, juno, comet],
  groups = [],
  joinedRooms = [],
  route = () => undefined,
  locale = "en",
  phone = false,
  reducedMotion = false,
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
      : rawBody instanceof FormData
        ? Object.fromEntries(rawBody.entries())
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
    if (path.endsWith("/invites") || path.endsWith("/share")) {
      const target = groups.find((group) => path.includes(group.id)) ?? sharedGroup();
      return Promise.resolve(reply({ code: CODE, short: "ABCD1234", group: target }));
    }
    if ((path.endsWith("/messages") || path.endsWith("/send")) && init?.method === "POST") {
      const text = typeof body === "object" && body && "text" in body ? String((body as { text?: unknown }).text ?? "") : "";
      return Promise.resolve(reply({ ok: true, entry: { id: "e-new", seq: 1, at: Date.now(), author: { kind: "host", id: "host", name: "Edward" }, text } }, path.endsWith("/send") ? 200 : 202));
    }
    if (path.endsWith("/bots") && init?.method === "POST") {
      return Promise.resolve(reply({ bot: { id: "tb-added" } }));
    }
    if ((path.endsWith("/works") || path.endsWith("/guest-link")) && init?.method === "POST") {
      return Promise.resolve(reply({ ok: true }));
    }
    return new Promise<Response>(() => {});
  }));
  hostEl = document.body.appendChild(document.createElement("div"));
  root = createRoot(hostEl);
  await act(async () => root!.render(createElement(App)));
  await act(async () => {
    store.dispatch!({
      type: "instances",
      instances: [{
        instanceId: "claude",
        driverKind: "claudeAgent",
        displayName: "Claude",
        snapshot: { state: "available", authenticated: true },
        models: { default: "opus", options: [{ id: "opus", label: "Claude Opus" }] },
      }],
    } as never);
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

async function openGroupPane() {
  await click(await found(() => $("main [data-show-pane-button]")));
  await act(async () => { await vi.dynamicImportSettled(); });
  await found(() => $("[data-side-panel]"));
}

async function openPeopleTab() {
  await openGroupPane();
  await click(await found(() => $("[data-pane-people] > [role=tab]")));
  return found(() => $("[data-people-list]"));
}

async function openGroupDetails() {
  await click(await found(() => $("main [data-room-title] > button")));
  await act(async () => { await vi.dynamicImportSettled(); });
  return found(() => $("aside[data-room-details]"));
}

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

describe("Members in all three group kinds and on a phone", () => {
  it("puts Add bot and Invite by the group and each bot in its owner's card in GroupView", async () => {
    await boot({ groups: [sharedGroup()] });
    await act(async () => store.dispatch!({ type: "select", id: "g-shared" }));
    const list = await openPeopleTab();
    const members = [...list.querySelectorAll<HTMLElement>("[data-member]")];
    expect(members.map((row) => row.dataset.member)).toEqual(["person", "bot", "bot", "person", "bot"]);
    expect(members.map((row) => row.querySelector(NAME)?.textContent)).toEqual(["Edward", "Scout", "Juno", "Mina", "Atlas"]);
    const header = list.querySelector(".verify-watch-bar")!;
    expect(header.textContent).toContain("Launch Crew5 here");
    expect(header.querySelector("[data-room-add-bot]")).not.toBeNull();
    expect(header.querySelector("[data-group-invite]")).not.toBeNull();
    const cards = [...list.querySelectorAll("[data-member-card]")];
    expect(cards.map((card) => [...card.querySelectorAll("[data-room-bot]")].map((bot) => bot.getAttribute("data-room-bot")))).toEqual([["scout", "juno"], ["tb-atlas"]]);
    expect(list.textContent).not.toMatch(/Bots \(\d+\)/);
    expect(list.textContent).not.toContain("private instruction");
    expect(list.textContent).not.toContain("private secret");
    for (const row of members) {
      expect(row.querySelector("img, svg, [aria-hidden]")).not.toBeNull();
    }
    const desktopRemoves = [...list.querySelectorAll<HTMLButtonElement>('[data-member] button')].filter((b) => b.textContent?.trim() === "Remove");
    expect(desktopRemoves).toHaveLength(0);
    const botMores = [...list.querySelectorAll<HTMLButtonElement>('[data-member="bot"] [data-member-more]')];
    expect(botMores.length).toBeGreaterThan(0);
    for (const btn of botMores) {
      expect(btn.className).toContain("opacity-0");
      expect(btn.className).toContain("group-hover/row:opacity-100");
      expect(btn.className).toContain("focus-visible:opacity-100");
    }
    expect(list.querySelector("[data-group-invite]")).not.toBeNull();
    const addBtn = list.querySelector<HTMLButtonElement>("[data-room-add-bot]");
    expect(addBtn).not.toBeNull();
    await click(addBtn);
    const cometPick = [...list.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')].find((b) => b.textContent?.includes("Comet"));
    await click(cometPick);
    await click(list.querySelector<HTMLButtonElement>("[data-confirm-add-bots]"));
    expect(calls.some((c) => c.method === "PATCH" && c.path === "/api/groups/g-shared")).toBe(true);
  });

  it("keeps a person without bots and the header actions in TeamRoomView", async () => {
    await boot({ groups: [hostedTeamRoom()] });
    await act(async () => store.dispatch!({ type: "select", id: "g-team" }));
    await found(() => $('[data-team-room="host"]'));
    const list = await openPeopleTab();
    const members = [...list.querySelectorAll<HTMLElement>("[data-member]")];
    expect(members.map((row) => row.dataset.member)).toEqual(["person", "person", "bot"]);
    expect(members.map((row) => row.querySelector(NAME)?.textContent)).toEqual(["Edward", "Mina", "Mochi"]);
    expect(members[0]!.closest("[data-member-card]")!.querySelector("[data-member-toggle]")).toBeNull();
    expect(list.querySelector(".verify-watch-bar [data-room-add-bot]")).not.toBeNull();
    expect(list.querySelector(".verify-watch-bar [data-group-invite]")).not.toBeNull();
  });

  it("keeps the Host label and Add bot in JoinedRoomView, and also works with an older host", async () => {
    await boot({ joinedRooms: [joinedRoomView(false)] });
    await act(async () => store.dispatch!({ type: "select", id: "joined:r-joined" }));
    await found(() => $('[data-team-room="joined"][data-team-room-phase="live"]'));
    const list = await openPeopleTab();
    const members = [...list.querySelectorAll<HTMLElement>("[data-member]")];
    expect(members.map((row) => row.dataset.member)).toEqual(["person", "person", "bot", "person", "bot"]);
    expect(members.map((row) => row.querySelector(NAME)?.textContent)).toEqual(["Ben", "Edward", "Pixel", "Mina", "Mochi"]);
    expect(members[1]!.textContent).toContain("Host");
    const addBtn = list.querySelector<HTMLButtonElement>(".verify-watch-bar [data-add-my-bot]");
    expect(list.querySelector("[data-group-invite]")).toBeNull();
    expect(addBtn).not.toBeNull();
    await click(addBtn);
    const scoutPick = [...list.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')].find((b) => b.textContent?.includes("Scout"));
    await click(scoutPick);
    await click(list.querySelector<HTMLButtonElement>("[data-confirm-add-bots]"));
    await vi.waitFor(() => expect(calls.some((c) => c.method === "POST" && c.path === "/api/joined/rooms/r-joined/bots")).toBe(true));

    await act(async () => { closeShow(); root?.unmount(); });
    root = null;
    hostEl?.remove();
    hostEl = null;

    await boot({ joinedRooms: [joinedRoomView(true)] });
    await act(async () => store.dispatch!({ type: "select", id: "joined:r-joined" }));
    await found(() => $('[data-team-room="joined"][data-team-room-phase="live"]'));
    const oldList = await openPeopleTab();
    const oldMembers = [...oldList.querySelectorAll<HTMLElement>("[data-member]")];
    expect(oldMembers.map((row) => row.dataset.member)).toEqual(["person", "person", "bot", "person"]);
    expect(oldMembers.map((row) => row.querySelector(NAME)?.textContent)).toEqual(["Ben", "Edward", "Pixel", "Mina"]);
    expect(oldList.querySelector("[data-add-my-bot]")).toBeNull();
  });

  it("opens Members at the guest link from the title's Guests can read, and not Group details", async () => {
    await boot({ groups: [sharedGroup({ visitors: { since: 1, here: 2 } })], route: (call) => (call.path.endsWith("/guest-link") ? reply({ on: true, open: true, guests: [] }) : undefined) });
    await act(async () => store.dispatch!({ type: "select", id: "g-shared" }));
    const chip = await found(() => $("main [data-room-title] [data-guests-read]"));
    const details = () => $("aside[data-room-details]:not([data-closing])");
    await click(chip);
    const row = await found(() => $("[data-people-list] [data-guest-link-row]"));
    expect([row.getAttribute("aria-expanded"), details()]).toEqual(["true", null]);
    await click(row);
    expect(row.getAttribute("aria-expanded")).toBe("false");
    await click(chip);
    expect(row.getAttribute("aria-expanded")).toBe("true");
    await openGroupDetails();
    await click(chip);
    expect(details()).toBeNull();
    expect((await found(() => $("[data-people-list] [data-guest-link-row]"))).getAttribute("aria-expanded")).toBe("true");
  });

  it("shows People tab on phone (390 px) with a small ... menu for Remove instead of inline Remove buttons", async () => {
    await boot({ groups: [sharedGroup()], phone: true });
    await act(async () => store.dispatch!({ type: "select", id: "g-shared" }));
    const list = await openPeopleTab();
    expect($("[data-pane-people]")?.closest(".show-pane-tabs")).not.toBeNull();
    expect(list.querySelectorAll("[data-member]")).toHaveLength(5);
    expect(list.querySelector("[data-room-add-bot]")).not.toBeNull();
    const moreButtons = [...list.querySelectorAll<HTMLButtonElement>("[data-member-more]")];
    expect(moreButtons.length).toBeGreaterThan(0);
    await click(moreButtons[0]);
    const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
    expect(menu.textContent).toContain("Remove");
    await click(menu.querySelector('[data-menu-action="remove"]'));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Remove");
  });
});

describe("the guest link", () => {
  const managing = joinedRoomView(true);
  const mine = { ...managing, state: { ...managing.state, people: managing.state.people.map((person) => ({ ...person, guestLinks: person.id === "p-ben" })) } };
  const owned = { ...managing, state: { ...managing.state, me: { id: "p-ben", host: true, guestLinks: true } } };
  const kinds = [
    ["a group nobody was invited to", "g-shared", { groups: [sharedGroup({ hosted: undefined, room: undefined })] }],
    ["a shared group", "g-shared", { groups: [sharedGroup()] }],
    ["a group without bots", "g-team", { groups: [hostedTeamRoom()] }],
    ["a joined group, for a member who may manage it", "joined:r-joined", { joinedRooms: [mine] }],
    ["a joined group, for its owner on another PC", "joined:r-joined", { joinedRooms: [owned] }],
  ] satisfies [string, string, Parameters<typeof boot>[0]][];

  it.each(kinds.flatMap(([kind, id, held]) => (["desktop", "phone"] as const).map((screen) => [kind, screen, id, held] as const)))("is in Members and not in Group details: %s, %s", async (_, screen, id, held) => {
    await boot({ ...held, phone: screen === "phone", reducedMotion: true });
    await act(async () => store.dispatch!({ type: "select", id }));
    const details = await openGroupDetails();
    expect(details.querySelector("[data-guest-link], [data-guest-link-row]")).toBeNull();
    expect(details.textContent).not.toContain("Guest link");
    await click(details.querySelector('[aria-label="Close group details"]'));
    const list = await openPeopleTab();
    await click(list.querySelector("[data-guest-link-row]"));
    expect(list.querySelector("[data-guest-create]")!.textContent).toBe("Create link");
  });
});

describe("Group details and Activity in older groups", () => {
  it.each(["mixed", "people", "older host", "joined"])("opens the same reply rules and Plan and History for %s", async (kind) => {
    const joined = kind === "joined" || kind === "older host";
    const group = kind === "people" ? hostedTeamRoom() : sharedGroup();
    if (kind === "mixed") Reflect.deleteProperty(group, "defaultResponder");
    await boot({ reducedMotion: true, groups: joined ? [] : [group], joinedRooms: joined ? [joinedRoomView(kind === "older host")] : [] });
    await act(async () => store.dispatch!({ type: "select", id: joined ? "joined:r-joined" : group.id }));
    await openGroupPane();
    await click(await found(() => $("[data-pane-activity] [role=tab]")));
    const tabs = [...document.querySelectorAll('[data-tab="activity"] [role=radio]')];
    expect(tabs.map(tab => tab.textContent)).toEqual(["Plan", "History"]);
    await click(tabs[0]);
    expect($('[data-tab="activity"]')?.textContent).toContain("No shared plan yet.");
    await click(tabs[1]);
    expect(tabs[1].getAttribute("aria-checked")).toBe("true");
    await act(async () => { closeShow(); });
    const details = await openGroupDetails();
    const picker = details.querySelector("[data-who-answers] button");
    expect(picker?.textContent).toBe(kind === "older host" ? "Only @mentioned members" : joined ? "Pixel" : "Everyone responds");
    await click(picker);
    const options = [...document.querySelectorAll('[role=menuitemradio]')];
    expect(options.map(item => item.textContent)).toEqual(["Everyone responds", ...joined ? ["Pixel"] : kind === "mixed" ? ["Scout", "Juno"] : [], "Only @mentioned members"]);
    if (joined) {
      expect(options.every(item => item.getAttribute("aria-disabled") === "true")).toBe(true);
      expect(details.querySelector("[data-room-picture-button]")).toBeNull();
    } else {
      await click(options.at(-1));
      expect(calls).toContainEqual({ method: "PATCH", path: "/api/groups/" + group.id, body: { defaultResponder: { kind: "mentions" } } });
    }
  });
});

describe("Group alerts", () => {
  it.each(["g-shared", "g-team", "joined:r-joined"])("has one alert switch in details for %s", async (id) => {
    await boot({ groups: [sharedGroup(), hostedTeamRoom()], joinedRooms: [joinedRoomView(true)], reducedMotion: true });
    await act(async () => store.dispatch!({ type: "select", id }));
    const details = await openGroupDetails();
    expect(document.querySelectorAll('[aria-label="Turn on alerts for this group"]')).toHaveLength(1);
    const alerts = details.querySelector('[role=switch]');
    await click(alerts);
    expect(alerts?.getAttribute("aria-checked")).toBe("true");
    expect(roomAlertsOn()).toEqual([id]);
    await click(alerts);
    expect(alerts?.getAttribute("aria-checked")).toBe("false");
    expect(roomAlertsOn()).toEqual([]);
  });
});

describe("Acceptance 2: Group details keeps only group info and drops people/bots lists", () => {
  it("offers Change photo from a private group's details and updates the header", async () => {
    const local = sharedGroup({ hosted: undefined, room: undefined, setupSkippedAt: 1 });
    const picture = "P".repeat(24);
    await boot({ groups: [local], reducedMotion: true, route: call => {
      if (call.path.startsWith("/api/rooms/local-g-shared/files?")) return reply({ file: { id: picture } });
      if (call.method === "PATCH") return reply({ group: { ...local, picture } });
    } });
    await act(async () => store.dispatch!({ type: "select", id: local.id }));
    const details = await openGroupDetails();
    await click(details.querySelector("[data-room-picture-button]"));
    expect(details.querySelector("[role=menuitem]")?.textContent).toBe("Change photo");
    const input = details.querySelector<HTMLInputElement>("[data-room-picture-input]")!;
    Object.defineProperty(input, "files", { value: [new File(["photo"], "group.png", { type: "image/png" })] });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    expect($("main [data-room-title] img")?.getAttribute("src")).toBe(`/api/rooms/local-g-shared/files/${picture}/preview`);
    expect(calls.some(call => call.path.endsWith("/share"))).toBe(false);
  });

  it("keeps name, picture and join code in GroupView details without people or bots lists", async () => {
    await boot({ groups: [sharedGroup()] });
    await act(async () => store.dispatch!({ type: "select", id: "g-shared" }));
    const details = await openGroupDetails();
    await found(() => details.querySelector("[data-team-room-code]"));
    expect(details.textContent).toContain("Launch Crew");
    expect(details.querySelector("[data-room-picture-button]")).not.toBeNull();
    expect(details.querySelector("[data-team-room-code]")!.textContent).toContain("ABCD1234");
    expect(details.querySelector('[data-room-details-section="people"]')).toBeNull();
    expect(details.querySelector('[data-room-details-section="bots"]')).toBeNull();
    expect(details.querySelector("[data-room-bot], [data-room-add-bot]")).toBeNull();
    expect(details.textContent).not.toContain("Mina");
    expect(details.textContent).not.toContain("Atlas");
  });

  it("keeps name, picture and join code in TeamRoomView details without people or bots lists", async () => {
    await boot({ groups: [hostedTeamRoom()] });
    await act(async () => store.dispatch!({ type: "select", id: "g-team" }));
    const details = await openGroupDetails();
    await found(() => details.querySelector("[data-team-room-code]"));
    expect(details.textContent).toContain("Design Room");
    expect(details.querySelector("[data-team-room-code]")!.textContent).toContain("ABCD1234");
    expect(details.querySelector('[data-room-details-section="people"], [data-room-details-section="bots"]')).toBeNull();
    expect(details.textContent).not.toContain("Mina");
    expect(details.textContent).not.toContain("Mochi");
  });

  it("keeps name, picture and Leave in JoinedRoomView details without people or bots lists", async () => {
    await boot({ joinedRooms: [joinedRoomView(false)] });
    await act(async () => store.dispatch!({ type: "select", id: "joined:r-joined" }));
    await found(() => $('[data-team-room="joined"][data-team-room-phase="live"]'));
    const details = await openGroupDetails();
    expect(details.textContent).toContain("Studio");
    expect(details.querySelector("[data-room-picture]")).not.toBeNull();
    expect(details.querySelector('[data-room-details-section="people"], [data-room-details-section="bots"]')).toBeNull();
    expect(details.querySelector("[data-add-my-bot]")).toBeNull();
    expect(details.querySelector("[data-who-answers] button")?.textContent).toBe("Pixel");
    expect(details.querySelector("[data-room-bot]")).toBeNull();
    expect(details.textContent).not.toContain("Mochi");
  });
});

describe("Acceptance 3 & 5: Right-click and phone long-press Message menu, insert at caret, focus and glow", () => {
  it.each([
    ["en", "Message"],
    ["ko", "메시지 보내기"],
  ] as const)("right-clicking a bot or person opens a one-item menu in %s and inserts @Name at caret with focus and glow", async (locale, label) => {
    await boot({ groups: [sharedGroup()], locale });
    await act(async () => store.dispatch!({ type: "select", id: "g-shared" }));
    const list = await openPeopleTab();
    const box = $("textarea[data-orbit-composer]") as HTMLTextAreaElement;

    await typeText(box, "check this", 5);
    const scoutRow = [...list.querySelectorAll<HTMLElement>('[data-member="bot"]')].find((r) => r.textContent?.includes("Scout"))!;
    await rightClick(scoutRow);

    const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
    const msgItem = menu.querySelector<HTMLButtonElement>('[data-menu-action="message"]');
    expect(msgItem?.textContent?.trim()).toBe(label);

    await click(msgItem);
    expect(box.value).toBe("check @Scout this");
    expect(box.selectionStart).toBe(13);
    expect(document.activeElement).toBe(box);

    const glow = $("[data-orbit-composer-frame] [data-composer-glow].arrival-glow");
    expect(glow).not.toBeNull();
    await act(async () => {
      const end = new Event("animationend", { bubbles: true });
      Object.defineProperty(end, "animationName", { value: "arrival-glow-once" });
      glow!.dispatchEvent(end);
    });
    expect($("[data-orbit-composer-frame] [data-composer-glow]")).toBeNull();

    const minaRow = [...list.querySelectorAll<HTMLElement>('[data-member="person"]')].find((r) => r.textContent?.includes("Mina"))!;
    await rightClick(minaRow);
    const personMenu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
    expect(personMenu.querySelector('[data-menu-action="message"]')?.textContent?.trim()).toBe(label);
    await click(personMenu.querySelector('[data-menu-action="message"]'));
    expect(box.value).toBe("check @Scout @Mina this");
  });

  it("supports phone long-press to open the Message menu and closes the phone sheet to focus the glowing composer", async () => {
    await boot({ groups: [sharedGroup()], phone: true, touch: true });
    await act(async () => store.dispatch!({ type: "select", id: "g-shared" }));
    const list = await openPeopleTab();
    const scoutRow = [...list.querySelectorAll<HTMLElement>('[data-member="bot"]')].find((r) => r.textContent?.includes("Scout"))!;

    vi.useFakeTimers();
    await act(async () => {
      const start = new Event("touchstart", { bubbles: true, cancelable: true });
      Object.defineProperty(start, "touches", { value: [{ clientX: 120, clientY: 220 }] });
      scoutRow.dispatchEvent(start);
    });
    await act(async () => { vi.advanceTimersByTime(HOLD_MS + 10); });
    vi.useRealTimers();

    const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
    expect(menu.querySelector('[data-menu-action="message"]')?.textContent?.trim()).toBe("Message");
    await click(menu.querySelector('[data-menu-action="message"]'));

    const box = $("textarea[data-orbit-composer]") as HTMLTextAreaElement;
    expect(box.value).toBe("@Scout ");
    expect(document.activeElement).toBe(box);
    expect($("[data-orbit-composer-frame] [data-composer-glow].arrival-glow")).not.toBeNull();
  });

  it("respects reduced-motion: focuses composer with @Name and plays no glow", async () => {
    await boot({ groups: [sharedGroup()], reducedMotion: true });
    await act(async () => store.dispatch!({ type: "select", id: "g-shared" }));
    const list = await openPeopleTab();
    const scoutRow = [...list.querySelectorAll<HTMLElement>('[data-member="bot"]')].find((r) => r.textContent?.includes("Scout"))!;
    await rightClick(scoutRow);
    const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
    await click(menu.querySelector('[role="menuitem"]'));

    const box = $("textarea[data-orbit-composer]") as HTMLTextAreaElement;
    expect(box.value).toBe("@Scout ");
    expect(document.activeElement).toBe(box);
    expect($("[data-orbit-composer-frame] [data-composer-glow]")).toBeNull();
  });
});

describe("Acceptance 4: Message mention routes to that bot in all three group kinds", () => {
  it("routes a right-clicked bot mention with its exact bot id in GroupView", async () => {
    const scoutTwo = makeBot("scout-2", "Scout", { color: "green" });
    await boot({
      bots: [scout, scoutTwo],
      groups: [sharedGroup({ memberIds: ["scout", "scout-2"], defaultResponder: { kind: "mentions" }, room: { name: "Launch Crew", people: [{ id: "p-mina", name: "Mina", works: true }], joins: [], online: ["p-mina"], teamBots: [] } })],
    });
    await act(async () => store.dispatch!({ type: "select", id: "g-shared" }));
    const list = await openPeopleTab();
    const botRows = [...list.querySelectorAll<HTMLElement>('[data-member="bot"]')];
    expect(botRows).toHaveLength(2);
    await rightClick(botRows[1]!);
    await click((await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing]) [role="menuitem"]'))));

    const box = $("textarea[data-orbit-composer]") as HTMLTextAreaElement;
    expect(box.value).toBe("@Scout ");
    await typeText(box, `${box.value}check tests`);
    await pressEnter(box);
    await vi.waitFor(() => {
      expect(calls).toContainEqual(expect.objectContaining({
        method: "POST",
        path: "/api/groups/g-shared/messages",
        body: expect.objectContaining({ text: "@Scout check tests", mentionIds: ["scout-2"] }),
      }));
    });
  });

  it("routes a right-clicked bot mention with its id in TeamRoomView", async () => {
    await boot({ groups: [hostedTeamRoom()] });
    await act(async () => store.dispatch!({ type: "select", id: "g-team" }));
    await found(() => $('[data-team-room="host"]'));
    const list = await openPeopleTab();
    const botRow = list.querySelector<HTMLElement>('[data-member="bot"]')!;
    await rightClick(botRow);
    await click((await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing]) [role="menuitem"]'))));

    const box = $("textarea[data-orbit-composer]") as HTMLTextAreaElement;
    expect(box.value).toBe("@Mochi ");
    await typeText(box, `${box.value}status?`);
    await pressEnter(box);
    await vi.waitFor(() => {
      const sent = calls.find((c) => c.method === "POST" && c.path === "/api/rooms/r-team/send");
      expect(sent).toBeTruthy();
      expect(sent!.body).toMatchObject({ text: "@Mochi status?", mentionIds: ["tb-mochi"] });
    });
  });

  it("routes a right-clicked bot mention with its id in JoinedRoomView", async () => {
    await boot({ joinedRooms: [joinedRoomView(false)] });
    await act(async () => store.dispatch!({ type: "select", id: "joined:r-joined" }));
    await found(() => $('[data-team-room="joined"][data-team-room-phase="live"]'));
    const list = await openPeopleTab();
    const pixelRow = [...list.querySelectorAll<HTMLElement>('[data-member="bot"]')].find((r) => r.textContent?.includes("Pixel"))!;
    await rightClick(pixelRow);
    await click((await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing]) [role="menuitem"]'))));

    const box = $("textarea[data-orbit-composer]") as HTMLTextAreaElement;
    expect(box.value).toBe("@Pixel ");
    await typeText(box, `${box.value}hello`);
    await pressEnter(box);
    await vi.waitFor(() => {
      const sent = calls.find((c) => c.method === "POST" && c.path === "/api/joined/rooms/r-joined/send");
      expect(sent).toBeTruthy();
      expect(sent!.body).toMatchObject({ text: "@Pixel hello", mentionIds: ["h-pixel"] });
    });
  });
});

describe("People tab ⋯ menus: Share with everyone and actions", () => {
  const menuEntries = (menu: HTMLElement) =>
    [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"], [role="menuitemcheckbox"]')];

  it("shows Message and Remove on a person, and Share with everyone between them on my own bot, from ⋯ and right-click", async () => {
    await boot({ groups: [sharedGroup()] });
    await act(async () => store.dispatch!({ type: "select", id: "g-shared" }));
    const list = await openPeopleTab();

    const row = (kind: string, name: string) => [...list.querySelectorAll<HTMLElement>(`[data-member="${kind}"]`)].find((r) => r.textContent?.includes(name))!;
    const selfRow = row("person", "Edward");
    const minaRow = row("person", "Mina");
    expect(selfRow.querySelector("[data-member-more]")).toBeNull();
    await rightClick(selfRow);
    expect(document.querySelector('[role="menu"]:not([data-closing])')).toBeNull();

    const more = minaRow.querySelector<HTMLButtonElement>("[data-member-more]")!;
    expect(more.className).toContain("opacity-0");
    expect(more.className).toContain("group-hover/row:opacity-100");
    expect(more.className).not.toContain("group-focus-within/row:opacity-100");
    expect(more.className).toContain("focus-visible:opacity-100");
    const openMenu = () => found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
    const labels = (menu: HTMLElement) => menuEntries(menu).map((el) => el.textContent?.trim());
    await click(more);
    const person = await openMenu();
    expect(labels(person)).toEqual(["Message", "Can make bots work", "Manage guest link", "Remove"]);
    const links = person.querySelector('[data-menu-action="guest-link"]');
    expect(links?.getAttribute("aria-checked")).toBe("false");
    await click(links);
    expect(calls.filter((c) => c.path.endsWith("/guest-link"))).toEqual([{ method: "POST", path: "/api/rooms/r-shared/people/p-mina/guest-link", body: { on: true } }]);

    await rightClick(row("bot", "Atlas"));
    expect(labels(await openMenu())).toEqual(["Message", "Remove"]);
    await rightClick(row("bot", "Juno"));
    const menu = await openMenu();
    expect(labels(menu)).toEqual(["Message", "Share with everyone", "Remove"]);
    const share = menuEntries(menu)[1]!;
    expect([share.getAttribute("role"), share.getAttribute("aria-checked")]).toEqual(["menuitemcheckbox", "false"]);
    expect(share.querySelector("[data-menu-check] svg")).toBeNull();
    await click(share);
    const question = await found(() => document.querySelector<HTMLElement>('[role="dialog"]'));
    expect(question.textContent).toContain("Share Juno with everyone in Launch Crew?");
    await click([...question.querySelectorAll("button")].find((b) => b.textContent === "Share"));
    await vi.waitFor(() => {
      expect(calls).toContainEqual(expect.objectContaining({ method: "POST", path: "/api/rooms/r-shared/bots/juno/share", body: { on: true } }));
    });

    await act(async () => store.dispatch!({ type: "groupPatched", group: { id: "g-shared", room: { ...sharedGroup().room!, shared: ["juno"] } as Group["room"] } }));
    await click(row("bot", "Juno").querySelector("[data-member-more]"));
    const on = menuEntries(await openMenu())[1]!;
    expect(on.getAttribute("aria-checked")).toBe("true");
    expect(on.querySelector("[data-menu-check] svg")).not.toBeNull();
  });

  it("shows the person ⋯ button always on phone and opens the same full menu on tap and long-press", async () => {
    await boot({ groups: [sharedGroup()], phone: true, touch: true });
    await act(async () => store.dispatch!({ type: "select", id: "g-shared" }));
    const list = await openPeopleTab();

    expect(list.querySelector("[data-can-work-row], [role=\"switch\"]")).toBeNull();
    const peopleRows = [...list.querySelectorAll<HTMLElement>('[data-member="person"]')];
    const selfRow = peopleRows.find((r) => r.textContent?.includes("Edward"))!;
    const minaRow = peopleRows.find((r) => r.textContent?.includes("Mina"))!;
    expect(selfRow.querySelector("[data-member-more]")).toBeNull();

    const more = minaRow.querySelector<HTMLButtonElement>("[data-member-more]")!;
    expect(more).not.toBeNull();
    expect(more.className).not.toContain("opacity-0");

    await click(more);
    const tapMenu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
    expect(menuEntries(tapMenu).map((el) => el.textContent?.trim())).toEqual(["Message", "Can make bots work", "Manage guest link", "Remove"]);
    await click(tapMenu.querySelector('[data-menu-action="remove"]'));
    const removeDialog = await found(() => document.querySelector<HTMLElement>('[role="dialog"]'));
    expect(removeDialog.textContent).toContain("Remove Mina?");
    await click([...removeDialog.querySelectorAll("button")].find((b) => b.textContent === "Cancel"));

    vi.useFakeTimers();
    await act(async () => {
      const start = new Event("touchstart", { bubbles: true, cancelable: true });
      Object.defineProperty(start, "touches", { value: [{ clientX: 120, clientY: 220 }] });
      minaRow.dispatchEvent(start);
    });
    await act(async () => { vi.advanceTimersByTime(HOLD_MS + 10); });
    vi.useRealTimers();

    const holdMenu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
    expect(menuEntries(holdMenu).map((el) => el.textContent?.trim())).toEqual(["Message", "Can make bots work", "Manage guest link", "Remove"]);
    await click(menuEntries(holdMenu)[0]);
    const box = $("textarea[data-orbit-composer]") as HTMLTextAreaElement;
    expect(box.value).toBe("@Mina ");
  });

  it("holds a bot on the phone for the same menu, and leaves a joined person's menu at Message", async () => {
    const room = joinedRoomView(false);
    const own = { id: "tb-own", name: "Scout", color: "blue", owner: "p-ben" };
    await boot({ joinedRooms: [{ ...room, state: { ...room.state, workers: [], teamBots: [own] } as typeof room.state, myBots: [{ id: "tb-own", botId: "scout" }] }], phone: true, touch: true });
    await act(async () => store.dispatch!({ type: "select", id: "joined:r-joined" }));
    await found(() => $('[data-team-room="joined"][data-team-room-phase="live"]'));
    const list = await openPeopleTab();
    const row = (kind: string, name: string) => [...list.querySelectorAll<HTMLElement>(`[data-member="${kind}"]`)].find((r) => r.textContent?.includes(name))!;
    const openMenu = () => found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
    await click(row("person", "Mina").querySelector("[data-member-more]"));
    expect(menuEntries(await openMenu()).map((el) => el.textContent?.trim())).toEqual(["Message"]);
    await click(row("person", "Mina").querySelector("[data-member-more]"));

    vi.useFakeTimers();
    await act(async () => {
      const start = new Event("touchstart", { bubbles: true, cancelable: true });
      Object.defineProperty(start, "touches", { value: [{ clientX: 120, clientY: 220 }] });
      row("bot", "Scout").dispatchEvent(start);
    });
    await act(async () => { vi.advanceTimersByTime(HOLD_MS + 10); });
    vi.useRealTimers();
    expect(menuEntries(await openMenu()).map((el) => el.textContent?.trim())).toEqual(["Message", "Share with everyone", "Remove"]);
  });

  it("localizes the person ⋯ menu in Korean", async () => {
    await boot({ groups: [sharedGroup()], locale: "ko" });
    await act(async () => store.dispatch!({ type: "select", id: "g-shared" }));
    const list = await openPeopleTab();
    const minaRow = [...list.querySelectorAll<HTMLElement>('[data-member="person"]')].find((r) => r.textContent?.includes("Mina"))!;
    await click(minaRow.querySelector<HTMLButtonElement>("[data-member-more]")!);
    const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
    const items = menuEntries(menu);
    expect(items.map((el) => el.textContent?.trim())).toEqual(["메시지 보내기", "봇에게 일 시키기", "손님 링크 관리", "내보내기"]);
  });

  /** Opens the ⋯ menu of a person and gives its rows. */
  const personMenu = async (list: Element, name: string) => {
    const row = [...list.querySelectorAll<HTMLElement>('[data-member="person"]')].find((r) => r.textContent?.includes(name))!;
    await click(row.querySelector("[data-member-more]"));
    return menuEntries(await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])')));
  };
  const words = (items: HTMLElement[]) => items.map((el) => el.textContent?.trim());

  it("takes Can make bots work away from a person who still has it, on the host's PC, and offers it to nobody else", async () => {
    const people = [{ id: "p-mina", name: "Mina", works: true }, { id: "p-ivy", name: "Ivy", works: false }];
    const room = { ...sharedGroup().room!, people } as Group["room"];
    await boot({ groups: [sharedGroup({ room })] });
    await act(async () => store.dispatch!({ type: "select", id: "g-shared" }));
    const list = await openPeopleTab();
    expect(words(await personMenu(list, "Ivy"))).toEqual(["Message", "Manage guest link", "Remove"]);
    const items = await personMenu(list, "Mina");
    expect(words(items)).toEqual(["Message", "Can make bots work", "Manage guest link", "Remove"]);
    expect([items[1]!.getAttribute("role"), items[1]!.getAttribute("aria-checked")]).toEqual(["menuitemcheckbox", "true"]);
    await click(items[1]);
    expect(calls.filter((c) => c.path.endsWith("/works"))).toEqual([{ method: "POST", path: "/api/rooms/r-shared/people/p-mina/works", body: { on: false } }]);
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    await act(async () => store.dispatch!({ type: "groupPatched", group: { id: "g-shared", room: { ...room, people: people.map((person) => ({ ...person, works: false })) } as Group["room"] } }));
    expect(words(await personMenu(list, "Mina"))).toEqual(["Message", "Manage guest link", "Remove"]);
  });

  it("takes it away for a member's own bots too, the host included, and never by what the host allows", async () => {
    const room = joinedRoomView(false);
    const own = { id: "tb-own", name: "Scout", color: "blue", owner: "p-ben" };
    const people = [...room.state.people.map((person) => ({ ...person, works: true })), { id: "p-ivy", name: "Ivy", works: true }];
    await boot({ joinedRooms: [{ ...room, state: { ...room.state, people, workers: [], teamBots: [own] } as typeof room.state, myBots: [{ id: "tb-own", botId: "scout" }], works: ["host", "p-mina"] } as typeof room] });
    await act(async () => store.dispatch!({ type: "select", id: "joined:r-joined" }));
    await found(() => $('[data-team-room="joined"][data-team-room-phase="live"]'));
    const list = await openPeopleTab();
    expect(words(await personMenu(list, "Ivy"))).toEqual(["Message"]);
    for (const [name, id] of [["Edward", "host"], ["Mina", "p-mina"]] as const) {
      const items = await personMenu(list, name);
      expect(words(items)).toEqual(["Message", "Can make bots work"]);
      expect(items[1]!.getAttribute("aria-checked")).toBe("true");
      await click(items[1]);
      expect(calls.filter((c) => c.path.endsWith("/works")).at(-1)).toEqual({ method: "POST", path: `/api/joined/rooms/r-joined/people/${id}/works`, body: { on: false } });
    }
  });
});

describe("People tab: shared, working and online at a glance", () => {
  const botRow = (list: Element, name: string) => [...list.querySelectorAll<HTMLElement>('[data-member="bot"]')].find((row) => row.textContent?.includes(name))!;
  const tag = (list: Element, name: string) => {
    const el = botRow(list, name).querySelector<HTMLElement>("[data-bot-shared]");
    return el && { word: el.textContent, hint: el.title, button: Boolean(el.closest("button")) };
  };
  const shared = { word: "Shared", hint: "Shared with everyone", button: false };
  /** What a row says with its face or its spinner, and with words at its end. */
  const signs = (row: Element) => {
    const face = row.querySelector<HTMLElement>('[role="img"][title]');
    return {
      face: face && [face.title, face.getAttribute("aria-label")],
      spins: Boolean(row.querySelector(".animate-spin")), dot: Boolean(row.querySelector("[data-online]")),
      words: [...row.querySelectorAll("[data-worker-state], [data-bot-shared]")].map((el) => el.textContent),
    };
  };
  const quiet = { face: null, spins: false, dot: false, words: [] as string[] };
  const working = { ...quiet, face: ["Working since 20:41", "Working since 20:41"], spins: true };
  const online = { ...quiet, face: ["Online", "Online"], dot: true };
  const people = (list: Element) => Object.fromEntries([...list.querySelectorAll('[data-member="person"]')].map((row) => [row.querySelector(NAME)?.textContent, signs(row)]));
  const open = async (id: string) => {
    await act(async () => store.dispatch!({ type: "select", id }));
    if (id.startsWith("joined:")) await found(() => $('[data-team-room="joined"][data-team-room-phase="live"]'));
    return openPeopleTab();
  };
  const share = (ids: string[], more = {}) => ({ ...sharedGroup().room!, shared: ids, ...more }) as Group["room"];

  it.each([["en", "2 bots", "Can't reach Mina's PC", "Shared"], ["ko", "봇 2개", "Mina 님 PC 연결 안 됨", "공유됨"]] as const)("says both notes on each bot's own row in %s, and what a folded person hides once", async (locale, count, away, word) => {
    const teamBots = ["Atlas", "Milo"].map((name) => ({ id: name, name, owner: "p-mina", color: "teal" }));
    await boot({ groups: [sharedGroup({ room: share(["Atlas", "Milo"], { teamBots, online: [] }) })], locale });
    const list = await open("g-shared");
    const card = botRow(list, "Milo").closest("[data-member-card]")!;
    const header = card.querySelector('[data-member="person"]')!;
    expect([header, botRow(list, "Atlas"), botRow(list, "Milo")].map((row) => signs(row).words)).toEqual([[], [away, word], [away, word]]);
    await click(header.querySelector("[data-member-toggle]"));
    expect(signs(header).words).toEqual([away]);
    await act(async () => store.dispatch!({ type: "groupPatched", group: { id: "g-shared", room: share(["Atlas"], { teamBots }) } }));
    expect(header.querySelector(".member-end")?.textContent).toBe(count);
    expect(list.textContent).not.toContain(away);
    expect(tag(list, "Atlas")).toBeTruthy();
    expect(tag(list, "Milo")).toBeNull();
  });

  it("marks only an unreachable host seat when the host's other bots are here", async () => {
    const teamBots = [{ id: "other", name: "Other", owner: "seat", color: "teal" }];
    await boot({ groups: [sharedGroup({ room: share(["juno"], { teamBots, hostSeats: ["seat"], online: [] }) })] });
    const list = await open("g-shared");
    const away = "Can't reach Edward's PC";
    expect(botRow(list, "Other").textContent).toContain(away);
    expect(botRow(list, "Scout").textContent).not.toContain(away);
    expect(list.querySelector('[data-member="person"]')!.textContent).not.toContain(away);
    expect(tag(list, "Juno")).toEqual(shared);
  });

  it("keeps each person's bots together when the other card folds and reopens", async () => {
    await boot({ groups: [sharedGroup({ room: share(["scout", "juno"], { working: [{ id: "scout", since: 1 }] }) })] });
    const list = await open("g-shared");
    const toggle = list.querySelector("[data-member-toggle]")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(botRow(list, "Scout").closest("[hidden]")?.id).toBe(toggle.getAttribute("aria-controls"));
    const header = toggle.closest("[data-member]")!;
    expect(signs(header)).toMatchObject({ face: ["Online", "Online"], spins: true, words: [""] });
    expect(header.querySelector("[data-worker-state]")?.getAttribute("aria-label")).toBe("Working");
    expect(botRow(list, "Atlas")).toBeTruthy();
    await click(toggle);
    expect(botRow(list, "Scout").closest("[hidden]")).toBeNull();
    expect(signs(header).words).toEqual([]);
    expect(["Scout", "Juno"].map((name) => tag(list, name))).toEqual([shared, shared]);
  });

  it.each([["desktop", {}], ["phone", { phone: true }], ["touch screen", { touch: true }]] as const)("tags every shared bot the same on a %s, mine or a teammate's, and shows nothing on a private one", async (_, device) => {
    await boot({ groups: [sharedGroup()], ...device });
    const list = await open("g-shared");
    const tags = () => ["Scout", "Juno", "Atlas"].map((name) => tag(list, name));
    expect(tags()).toEqual([null, null, null]);
    await act(async () => store.dispatch!({ type: "groupPatched", group: { id: "g-shared", room: share(["juno", "tb-atlas"]) } }));
    expect(tags()).toEqual([null, shared, shared]);
    for (const name of ["Scout", "Juno", "Atlas"]) {
      expect(botRow(list, name).querySelectorAll(".lucide-users")).toHaveLength(0);
      expect([...botRow(list, name).querySelectorAll("button")].map((button) => button.hasAttribute("data-member-more"))).toEqual([true]);
    }
  });

  it("shows a member the shared bots of the host and of teammates", async () => {
    const room = joinedRoomView();
    const bots = [{ id: "h-pixel", name: "Pixel", color: "blue", shared: true }, { id: "h-wren", name: "Wren", color: "teal" }];
    const teamBots = [
      { id: "tb-mochi", name: "Mochi", color: "pink", owner: "p-mina", shared: true }, { id: "tb-plum", name: "Plum", color: "pink", owner: "p-mina", shared: false },
      { id: "tb-own", name: "Scout", color: "blue", owner: "p-ben", shared: true },
    ];
    await boot({ joinedRooms: [{ ...room, state: { ...room.state, bots, teamBots } as typeof room.state, myBots: [{ id: "tb-own", botId: "scout" }] }] });
    const list = await open("joined:r-joined");
    expect(["Pixel", "Wren", "Mochi", "Plum", "Scout"].map((name) => tag(list, name))).toEqual([shared, null, shared, null, shared]);
  });

  it("leaves the row its right-click menu, also on the tag", async () => {
    await boot({ groups: [sharedGroup({ room: share(["juno"]) })] });
    const list = await open("g-shared");
    await rightClick(botRow(list, "Juno").querySelector("[data-bot-shared]") ?? document.body);
    const menu = await found(() => document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])'));
    expect([...menu.querySelectorAll("button")].map((item) => item.textContent?.trim())).toEqual(["Message", "Share with everyone", "Remove"]);
  });

  it.each([false, true])("shows the spinner and start time, less motion = %s, and says nothing on an idle bot", async (reducedMotion) => {
    const since = new Date(2026, 11, 27, 20, 41).getTime();
    await boot({ groups: [sharedGroup({ room: share(["tb-atlas"], { working: [{ id: "tb-atlas", since }] }) })], reducedMotion });
    const list = await open("g-shared");
    expect(["Scout", "Atlas"].map((name) => signs(botRow(list, name)))).toEqual([quiet, { ...working, words: ["20:41", "Shared"] }]);
    expect(botRow(list, "Atlas").querySelector("time")?.dateTime).toBe(new Date(since).toISOString());
    const name = botRow(list, "Atlas").querySelector(NAME);
    await act(async () => store.dispatch!({ type: "groupPatched", group: { id: "g-shared", room: share(["tb-atlas"], { working: [] }) } }));
    expect(signs(botRow(list, "Atlas"))).toEqual({ ...quiet, words: ["Shared"] });
    expect(botRow(list, "Atlas").querySelector(NAME) === name).toBe(true);
  });

  it("keeps requests, queue states, shared and away notes on the bot they belong to", async () => {
    const room = share(["scout", "juno", "tb-atlas"], { online: [], working: [{ id: "tb-atlas", since: 1 }] });
    const asks = { id: "ask", role: "bot", kind: "options", at: 1, from: { botId: "scout", name: "Scout", color: "blue" }, card: { requestId: "req", tool: "Read", title: "Approval", subtitle: "Review", options: ["Allow", "Deny"] } };
    await boot({ groups: [sharedGroup({ room, messages: [asks], waitingBotIds: ["juno"] } as Partial<Group>)] });
    const list = await open("g-shared");
    expect(["Scout", "Juno", "Atlas"].map((name) => signs(botRow(list, name)))).toEqual([
      { ...quiet, words: ["Needs someone", "Shared"] }, { ...quiet, words: ["Queued", "Shared"] }, { ...quiet, words: ["Can't reach Mina's PC", "Shared"] },
    ]);
    expect([people(list).Edward?.words, people(list).Mina?.words]).toEqual([[], []]);
  });

  it("marks who is online with a dot on the face, and nobody who is away", async () => {
    const mina = { id: "p-mina", name: "Mina" };
    await boot({ groups: [sharedGroup({ room: share([], { people: [mina, { id: "p-ben", name: "Ben" }] }) })] });
    const list = await open("g-shared");
    expect(people(list)).toEqual({ Edward: online, Mina: online, Ben: quiet });
    expect(list.textContent).not.toMatch(/Online|Idle/);
  });

  it("shows what an older host sends and nothing wrong", async () => {
    await boot({ joinedRooms: [joinedRoomView(true)] });
    const list = await open("joined:r-joined");
    expect(signs(botRow(list, "Pixel"))).toEqual(quiet);
    expect(people(list)).toEqual({ Ben: online, Edward: online, Mina: quiet });
  });

  it("says it in Korean", async () => {
    await boot({ groups: [sharedGroup({ room: share(["juno", "tb-atlas"], { working: [{ id: "tb-atlas", since: new Date(2026, 11, 27, 20, 41).getTime() }] }) })], locale: "ko" });
    const list = await open("g-shared");
    expect(tag(list, "Juno")).toEqual({ ...shared, word: "공유됨", hint: "모두와 함께 쓰는 봇" });
    expect(signs(botRow(list, "Atlas")).face).toEqual(["작업 중 20:41부터", "작업 중 20:41부터"]);
    expect(people(list).Mina?.face).toEqual(["온라인", "온라인"]);
  });
});

describe("People tab: each person's Settings photo", () => {
  const V = "AbCdEfGhIjKlMnOp";
  const W = "QrStUvWxYz012345";
  const photoOf = (list: Element, name: string) =>
    [...list.querySelectorAll<HTMLElement>('[data-member="person"]')].find((row) => row.querySelector(NAME)?.textContent === name)?.querySelector("img")?.getAttribute("src") ?? null;
  const setAvatar = (avatarUrl?: string) => act(async () => {
    store.dispatch!({ type: "configStatus", config: { features: {}, profile: { name: "Edward", ...(avatarUrl ? { avatarUrl } : {}) } } as never });
  });

  it("shows the host's and each person's photo in a joined group, your own from Settings, and initials for anyone without one", async () => {
    const view = joinedRoomView(false);
    const withPhotos = { ...view, state: { ...view.state, hostPhoto: V, people: [{ id: "p-ben", name: "Ben", photo: W }, { id: "p-mina", name: "Mina", photo: V }, { id: "p-ivy", name: "Ivy" }] } };
    await boot({ joinedRooms: [withPhotos] });
    await setAvatar("/api/attachments/ben.png");
    await act(async () => store.dispatch!({ type: "select", id: "joined:r-joined" }));
    await found(() => $('[data-team-room="joined"][data-team-room-phase="live"]'));
    const list = await openPeopleTab();
    // your own row shows this PC's Settings photo right away, not the copy the host keeps
    expect(photoOf(list, "Ben")).toBe("/api/attachments/ben.png");
    expect(photoOf(list, "Edward")).toBe(`/api/room-photos/r-joined/host?v=${V}`);
    expect(photoOf(list, "Mina")).toBe(`/api/room-photos/r-joined/p-mina?v=${V}`);
    expect(photoOf(list, "Ivy")).toBeNull();
    const mina = list.querySelector<HTMLImageElement>(`img[src="/api/room-photos/r-joined/p-mina?v=${V}"]`)!;
    expect([mina.width, mina.height, mina.className.includes("rounded-full")]).toEqual([22, 22, true]);
    // a picture that cannot load (an older host) falls back to initials
    await act(async () => { mina.dispatchEvent(new Event("error")); });
    expect(photoOf(list, "Mina")).toBeNull();
    expect([...list.querySelectorAll("li")].find((row) => row.textContent?.includes("Mina"))?.textContent).toContain("M");
  });

  it("shows teammates' photos and the host's own Settings photo in a hosted group, and follows a change", async () => {
    await boot({ groups: [sharedGroup({ room: { ...(sharedGroup().room as object), people: [{ id: "p-mina", name: "Mina", works: true, photo: V }] } as Group["room"] })] });
    await setAvatar("/api/attachments/edward.png");
    await act(async () => store.dispatch!({ type: "select", id: "g-shared" }));
    const list = await openPeopleTab();
    expect(photoOf(list, "Edward")).toBe("/api/attachments/edward.png");
    expect(photoOf(list, "Mina")).toBe(`/api/room-photos/r-shared/p-mina?v=${V}`);
    // Mina changes her photo, then clears it; the host clears theirs
    await act(async () => store.dispatch!({ type: "groupPatched", group: { ...store.groups.find((g) => g.id === "g-shared")!, room: { ...(sharedGroup().room as object), people: [{ id: "p-mina", name: "Mina", works: true, photo: W }] } } } as never));
    await vi.waitFor(() => expect(photoOf(list, "Mina")).toBe(`/api/room-photos/r-shared/p-mina?v=${W}`));
    await act(async () => store.dispatch!({ type: "groupPatched", group: { ...store.groups.find((g) => g.id === "g-shared")!, room: sharedGroup().room } } as never));
    await vi.waitFor(() => expect(photoOf(list, "Mina")).toBeNull());
    await setAvatar(undefined);
    await vi.waitFor(() => expect(photoOf(list, "Edward")).toBeNull());
  });

  it("sends a small copy of your Settings photo to joined and hosted groups, and a clear when it is removed", async () => {
    const PORTRAIT = "data:image/webp;base64,UklGRk4AAABXRUJQVlA4IEIAAADQAwCdASpAAEAAPm02mEkkIyKhIggAgA2JaQB2AAAgbqagCvELcgAA/vkd2//+QH/+QH/+QH/8gP/+IXeyAwAAAAA=";
    vi.spyOn(HTMLImageElement.prototype, "decode").mockResolvedValue(undefined);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(((kind: string) => kind === "2d" ? { drawImage() {} } : null) as never);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(PORTRAIT);
    const view = joinedRoomView(false);
    await boot({ joinedRooms: [view], groups: [sharedGroup()], route: (call) => (call.method === "POST" && /photo$|\/host$/.test(call.path) ? Promise.resolve(reply({ ok: true })) : undefined) });
    await setAvatar("/api/attachments/ben.png");
    await vi.waitFor(() => {
      expect(calls.filter((c) => c.method === "POST" && c.path === "/api/joined/rooms/r-joined/photo").map((c) => c.body)).toEqual([{ portrait: PORTRAIT }]);
      expect(calls.filter((c) => c.method === "POST" && c.path === "/api/room-photos/host").map((c) => c.body)).toEqual([{ source: "/api/attachments/ben.png", portrait: PORTRAIT }]);
    });
    // never the original file or its path to the group
    expect(JSON.stringify(calls.filter((c) => c.path.endsWith("/photo")))).not.toContain("ben.png");
  });

  it("clears your photo from a group once it is removed in Settings", async () => {
    const view = joinedRoomView(false);
    const listed = { ...view, state: { ...view.state, people: [{ id: "p-ben", name: "Ben", photo: W }, { id: "p-mina", name: "Mina" }] } };
    await boot({ joinedRooms: [listed], route: (call) => (call.method === "POST" && call.path.endsWith("/photo") ? Promise.resolve(reply({ ok: true })) : undefined) });
    await vi.waitFor(() => expect(calls.filter((c) => c.method === "POST" && c.path === "/api/joined/rooms/r-joined/photo").map((c) => c.body)).toEqual([{}]));
    expect(calls.some((c) => c.path === "/api/room-photos/host")).toBe(false);
  });

  it("retries sending a photo only when the host was busy or unreachable, never for an older host's 404", () => {
    expect(retryPortrait({ status: 404 })).toBe(false);
    expect(retryPortrait({ status: 400 })).toBe(false);
    expect(retryPortrait({ status: 503 })).toBe(true);
    expect(retryPortrait({ status: 429 })).toBe(true);
  });
});

describe("People tab: each bot's model", () => {
  const OPUS = { kind: "claudeAgent", label: "Claude Opus 5.5" };
  const SOL = { kind: "codex", label: "GPT-6.2 Sol" };
  const modelOf = (list: Element, id: string) => list.querySelector(`[data-room-bot="${id}"] [data-bot-model-line]`)?.textContent ?? null;
  const modelPosts = () => calls.filter((c) => c.method === "POST" && (/\/bots\/[^/]+\/model$/.test(c.path) || c.path === "/api/room-models/host"));
  const ACCOUNT = "edward.private@example.com";
  const engines = (label = "Claude Opus") => act(async () => {
    store.dispatch!({
      type: "instances",
      instances: [{
        instanceId: "claude",
        driverKind: "claudeAgent",
        displayName: ACCOUNT,
        snapshot: { state: "available", authenticated: true },
        models: { default: "opus", options: [{ id: "opus", label }, { id: "sonnet", label: "Claude Sonnet" }] },
      }],
    } as never);
  });

  it("shows another person's bot's model and the host's bots' model in a joined group", async () => {
    const view = joinedRoomView(false);
    const withModels = { ...view, state: { ...view.state, bots: [{ ...view.state.bots[0]!, model: OPUS }], teamBots: [{ id: "tb-mochi", name: "Mochi", color: "pink", owner: "p-mina", model: SOL }] } };
    await boot({ joinedRooms: [withModels] });
    await act(async () => store.dispatch!({ type: "select", id: "joined:r-joined" }));
    await found(() => $('[data-team-room="joined"][data-team-room-phase="live"]'));
    const list = await openPeopleTab();
    await vi.waitFor(() => expect(modelOf(list, "tb-mochi")).toBe("GPT-6.2 Sol"));
    expect(modelOf(list, "h-pixel")).toBe("Claude Opus 5.5");
  });

  it("an older host's bots show no model, with no error", async () => {
    await boot({ joinedRooms: [joinedRoomView(true)] });
    await act(async () => store.dispatch!({ type: "select", id: "joined:r-joined" }));
    await found(() => $('[data-team-room="joined"]'));
    const list = await openPeopleTab();
    await found(() => list.querySelector('[data-room-bot="h-pixel"]'));
    expect(modelOf(list, "h-pixel")).toBeNull();
  });

  it("shows a teammate's bot's model in a hosted group next to the host's own bots", async () => {
    const hosted = sharedGroup({ room: { ...(sharedGroup().room as object), teamBots: [{ id: "tb-atlas", name: "Atlas", color: "teal", owner: "p-mina", model: SOL }] } as Group["room"] });
    await boot({ groups: [hosted] });
    await act(async () => store.dispatch!({ type: "select", id: "g-shared" }));
    const list = await openPeopleTab();
    await vi.waitFor(() => expect(modelOf(list, "tb-atlas")).toBe("GPT-6.2 Sol"));
    expect(modelOf(list, "scout")).toBe("Claude Opus");
  });

  it("fills each bot's engine kind and model name in the People list for every PC", () => {
    const t = ((key: string) => key) as never;
    const roster = buildPeopleRoster({
      name: "Studio", directory: [], instances: [], t,
      room: {
        bots: [{ id: "h-pixel", name: "Pixel", color: "blue", model: OPUS }, { id: "tb-mochi", name: "Mochi", color: "pink", owner: "p-mina", model: SOL }, { id: "tb-old", name: "Old", color: "blue", owner: "p-mina" }, { id: "tb-astra", name: "Astra", color: "blue", owner: "p-mina", model: { kind: "codex", label: "GPT-6.3-Astra" } }],
        people: [{ id: "p-ben", name: "Ben" }, { id: "p-mina", name: "Mina" }], host: "Edward", me: { id: "p-ben", name: "Ben" },
        working: [], online: ["p-mina"], live: true,
      } as never,
    });
    const bots = Object.fromEntries(roster.bots.map((bot) => [bot.id, [bot.modelDriverKind, bot.modelText]]));
    expect(bots).toEqual({ "h-pixel": ["claudeAgent", "Claude Opus 5.5"], "tb-mochi": ["codex", "GPT-6.2 Sol"], "tb-old": [undefined, null], "tb-astra": ["codex", "GPT-6.3 Astra"] });
  });

  it("sends each of your bots' engine and model name to the groups it is in, again when it changes, and never the account, effort or instructions", async () => {
    const view = joinedRoomView(false);
    const mine = { ...view, myBots: [{ id: "tb-mine", botId: "scout" }], state: { ...view.state, teamBots: [...view.state.teamBots!, { id: "tb-mine", name: "Scout", color: "blue", owner: "p-ben" }] } };
    const effortful = makeBot("scout", "Scout", { modelSelection: { instanceId: "claude", model: "opus", effort: "high" } });
    await boot({ bots: [effortful, juno, comet], joinedRooms: [mine], groups: [sharedGroup()], route: (call) => (call.method === "POST" && /\/model$|room-models/.test(call.path) ? Promise.resolve(reply({ ok: true })) : undefined) });
    await engines();
    await vi.waitFor(() => {
      expect(modelPosts().filter((c) => c.path === "/api/joined/rooms/r-joined/bots/tb-mine/model").map((c) => c.body)).toEqual([{ model: { kind: "claudeAgent", label: "Claude Opus" } }]);
      expect(modelPosts().filter((c) => c.path === "/api/room-models/host").at(-1)?.body).toEqual({ models: { scout: { kind: "claudeAgent", label: "Claude Opus" }, juno: { kind: "claudeAgent", label: "Claude Opus" } } });
    });
    // Wink moves the bot to another model
    await act(async () => store.dispatch!({ type: "botPatched", bot: { ...effortful, modelSelection: { instanceId: "claude", model: "sonnet" } } } as never));
    await vi.waitFor(() => {
      expect(modelPosts().filter((c) => c.path.endsWith("/tb-mine/model")).at(-1)?.body).toEqual({ model: { kind: "claudeAgent", label: "Claude Sonnet" } });
      expect(modelPosts().filter((c) => c.path === "/api/room-models/host").at(-1)?.body).toEqual({ models: { scout: { kind: "claudeAgent", label: "Claude Sonnet" }, juno: { kind: "claudeAgent", label: "Claude Opus" } } });
    });
    const sent = JSON.stringify(modelPosts());
    for (const secret of [ACCOUNT, "example.com", "high", "private", "effort"]) expect(sent).not.toContain(secret);
  });

  it("drops a model name that is not short plain words before it leaves the PC", async () => {
    const view = joinedRoomView(false);
    const mine = { ...view, myBots: [{ id: "tb-mine", botId: "scout" }], state: { ...view.state, teamBots: [{ id: "tb-mine", name: "Scout", color: "blue", owner: "p-ben", model: SOL }] } };
    await boot({ joinedRooms: [mine], route: (call) => (call.method === "POST" && /\/model$|room-models/.test(call.path) ? Promise.resolve(reply({ ok: true })) : undefined) });
    await engines("Opus for edward@example.com");
    // the bad name is not sent; the bot's old model is cleared instead
    await vi.waitFor(() => expect(modelPosts().filter((c) => c.path.endsWith("/tb-mine/model")).at(-1)?.body).toEqual({}));
    expect(JSON.stringify(modelPosts())).not.toContain("example.com");
  });

  it("asks an older host once and never again in a loop", async () => {
    const view = joinedRoomView(false);
    const mine = { ...view, myBots: [{ id: "tb-mine", botId: "scout" }], state: { ...view.state, teamBots: [{ id: "tb-mine", name: "Scout", color: "blue", owner: "p-ben" }] } };
    await boot({ joinedRooms: [mine], route: (call) => (call.method === "POST" && call.path.endsWith("/model") ? Promise.resolve(reply({ error: "not found" }, 404)) : undefined) });
    await engines();
    await vi.waitFor(() => expect(modelPosts()).toHaveLength(1));
    for (const name of ["Juno 2", "Juno 3"]) await act(async () => store.dispatch!({ type: "botPatched", bot: { ...juno, name } } as never));
    await engines();
    await act(async () => {});
    expect(modelPosts()).toHaveLength(1);
  });
});

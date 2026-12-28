// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useSearchFindSeed } from "@/lib/chat-find";
import { PHONE_QUERY } from "@/lib/phone-swipe";
import type { JoinedView } from "@/lib/team-rooms";
import { phoneAlerts, roomAlertsOn, setPhoneAlerts, setRoomAlerts } from "@/lib/room-alerts";
import { bulletinSaved } from "@/lib/room-bulletin";
import * as usageStats from "@/lib/usage-stats";
import { setSaveStatus } from "@/state/description-save-status";
import type { Action, Bot, Group, InstanceInfo } from "@/state/store";

const mock = vi.hoisted(() => ({
  // SAFETY: the panel and People tab read only bots, groups, instances and the profile name from state.
  state: { bots: [] as Bot[], groups: [] as Group[], instances: [] as InstanceInfo[], config: { profile: { name: "Edward" } } },
  dispatched: [] as Action[],
  joined: [] as JoinedView[],
}));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStoreDispatch: () => (action: Action) => mock.dispatched.push(action),
  useStore: () => ({ state: mock.state, dispatch: (action: Action) => mock.dispatched.push(action), refreshInstances: () => Promise.resolve() }),
}));
vi.mock("@/lib/joined-rooms", async (original) => ({
  ...await original<typeof import("@/lib/joined-rooms")>(),
  useLoadedJoinedRooms: () => mock.joined,
  useActiveJoinedRoom: (roomId: string) => mock.joined.find((room) => room.roomId === roomId),
}));

import { I18nProvider, translate } from "@/lib/i18n";
import { RoomDetailsPanel } from "./RoomDetailsPanel";
import { buildPeopleRoster, PeoplePage } from "./WorkerRows";

const CODE = `wkr1:studio.example.test:inv_r1.wki_${"Q".repeat(43)}`;
const bot = (id: string, name: string): Bot => ({
  id, threadId: `${id}-thread`, name, title: "", description: "", notifications: true, color: "green", unread: false,
  modelSelection: { instanceId: "codex-1", model: "codex-default" }, messages: [],
});
const group: Group = { id: "group-1", threadId: "thread-1", name: "Channel", memberIds: [], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 0, messages: [] };
const shared = (people: Array<{ id: string; name: string; works?: boolean }>, memberIds = ["b1"]): Group => ({ ...group, memberIds, hosted: { roomId: "r1" }, room: { name: "Channel", people, joins: [] } });

let host: HTMLDivElement;
let root: Root;
let calls: Array<{ method: string; path: string }>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
const section = (id: string) => host.querySelector<HTMLElement>(`[data-room-details-section="${id}"]`)!;
const peopleRoot = () => host.querySelector<HTMLElement>("[data-people-list]")!;
const button = (label: string) => [...document.querySelectorAll("button")].find((each) => each.textContent === label || each.getAttribute("aria-label") === label)!;
const order = () => [...host.querySelectorAll("[data-room-details-section]")].map((each) => each.getAttribute("data-room-details-section"));
const removeButtons = () => [...host.querySelectorAll<HTMLButtonElement>("[data-room-bot] [data-member-more]")];
const clickBotRemove = async (name: string) => {
  await act(async () => button(`More actions for ${name}`).click());
  await act(async () => document.querySelector<HTMLButtonElement>('[role="menu"]:not([data-closing]) [data-menu-action="remove"]')!.click());
};
const personNames = () => [...peopleRoot().querySelectorAll('[data-member="person"], [data-room-removed]')].flatMap((each) => each.querySelector(".truncate")?.textContent ?? []);
const memberSequence = () => [...peopleRoot().querySelectorAll("[data-member], [data-room-removed]")].map((each) => each.getAttribute("data-room-bot") ?? each.querySelector(".truncate")?.textContent ?? "");
const point = (target: Element, type: "pointerover" | "pointerout") => act(async () => target.dispatchEvent(new PointerEvent(type, { bubbles: true, relatedTarget: type === "pointerout" ? document.body : null })));
const reducedMotion = () => vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(prefers-reduced-motion: reduce)", media: query, addEventListener() {}, removeEventListener() {} }));
const bulletins = () => mock.dispatched.flatMap((action) => action.type === "patchGroup" && "bulletin" in action.patch ? [action.patch.bulletin] : []);
const type = (box: HTMLTextAreaElement, text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(box, text);
  box.dispatchEvent(new Event("input", { bubbles: true }));
});
const confirm = (label: string) => act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button, [role="alertdialog"] button')].filter((each) => each.textContent === label).at(-1)!.click());

const openPersonMenu = async (name: string, locale: "en" | "ko" = "en") => {
  const label = locale === "en" ? `More actions for ${name}` : `${name} 더 보기`;
  await act(async () => button(label).click());
  return document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])')!;
};

async function open(props: { group?: Group; joinedId?: string }, answer: (path: string, method: string) => Response = () => json({}), locale: "en" | "ko" = "en") {
  localStorage.setItem("omb-locale", locale);
  mock.state.groups = props.group ? [props.group] : [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", path });
    return answer(path, init?.method ?? "GET");
  }));
  await act(async () => root.render(createElement(I18nProvider, null, createElement(RoomDetailsPanel, props))));
  await settle();
}

async function openPeople(props: { group?: Group; joinedId?: string }, answer: (path: string, method: string) => Response = () => json({}), locale: "en" | "ko" = "en") {
  localStorage.setItem("omb-locale", locale);
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", path });
    return answer(path, init?.method ?? "GET");
  }));
  const t = (key: string, vars?: Record<string, string | number>) => translate(locale, key as never, vars);
  if (props.group) {
    const g = props.group;
    mock.state.groups = [g];
    const room = g.room && "people" in g.room ? g.room : undefined;
    const members = mock.state.bots.filter((b) => g.memberIds.includes(b.id));
    const roster = buildPeopleRoster({
      name: g.name,
      leadId: g.defaultResponder.kind === "member" ? g.defaultResponder.botId : undefined,
      directory: mock.state.bots,
      instances: mock.state.instances,
      t,
      room: {
        bots: [...members, ...(room?.teamBots ?? [])],
        people: room?.people ?? [],
        host: mock.state.config?.profile?.name ?? "",
        hostSeats: room?.hostSeats,
        removed: room?.removed,
        me: { id: "host", host: true },
        working: [],
        online: room?.online,
      },
    });
    await act(async () => root.render(createElement(I18nProvider, null, createElement(PeoplePage, { roster, target: { kind: "host", groupId: g.id }, maximized: false }))));
  } else if (props.joinedId) {
    const joined = mock.joined.find((r) => r.roomId === props.joinedId)!;
    const bots = [...(joined.state?.bots ?? []), ...(joined.state?.teamBots ?? [])];
    const roster = buildPeopleRoster({
      name: joined.state?.roomName ?? "",
      leadId: joined.state?.answers?.kind === "member" ? joined.state.answers.botId : undefined,
      directory: mock.state.bots,
      instances: mock.state.instances,
      t,
      room: {
        bots,
        people: joined.state?.people ?? [],
        host: joined.state?.host ?? "",
        hostSeats: joined.state?.hostSeats,
        removed: joined.state?.removed,
        me: joined.me,
        here: new Set((joined.myBots ?? []).map((b) => b.id)),
        working: [],
        online: joined.online,
        live: joined.link === "live",
      },
    });
    await act(async () => root.render(createElement(I18nProvider, null, createElement(PeoplePage, { roster, target: { kind: "joined", roomId: joined.roomId }, maximized: false }))));
  }
  await settle();
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  calls = [];
  mock.dispatched.length = 0;
  mock.state.bots = [];
  mock.state.groups = [];
  mock.state.instances = [];
  mock.joined = [];
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Room details", () => {
  it.each([
    ["en", "Group details", "Add instructions for every bot…"],
    ["ko", "그룹 세부 정보", "모든 봇에게 줄 지침 추가…"],
  ] as const)("keeps only group info and join code in %s, without people or bots lists", async (locale, title, placeholder) => {
    mock.state.bots = [bot("b1", "Wink"), bot("b2", "Ada")];
    await open({ group: shared([{ id: "p1", name: "Mina" }]) }, () => json({ code: "old-code", group: shared([{ id: "p1", name: "Mina" }]) }), locale);
    expect(host.querySelector("aside[data-room-details]")!.textContent).toContain(title);
    expect(order()).toEqual(["room"]);
    const instructions = section("room").querySelector("textarea")!;
    expect(instructions.placeholder).toBe(placeholder);
    expect(instructions.getAttribute("rows")).toBe("1");
    expect(section("room").querySelector('[role="switch"]')).not.toBeNull();
    expect(host.querySelector("[data-room-add-bot], [data-room-bot]")).toBeNull();
    expect(section("room").querySelector("[data-team-room-code]")!.textContent).toContain("old-code");
  });

  it("opens on a bot-to-bot channel with only its instructions", async () => {
    await open({ group: { ...group, dm: true, memberIds: ["b1", "b2"] } });
    expect(order()).toEqual(["room"]);
    expect(section("room").querySelector("textarea")).not.toBeNull();
    expect(section("room").querySelector("[data-group-invite], [data-team-room-code]")).toBeNull();
  });

  it("saves instructions as you type, with Bot details' Saved cue", async () => {
    await open({ group });
    const box = section("room").querySelector("textarea")!;
    await act(async () => box.focus());
    await type(box, "Cite sources.");
    expect(bulletins()).toEqual([]);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 450)));
    expect(bulletins()).toEqual(["Cite sources."]);
    expect(section("room").textContent).not.toContain("Saved");
    await act(async () => setSaveStatus("group-1", "saved"));
    expect(section("room").textContent).toContain("Saved");
    await act(async () => box.blur());
    expect(bulletins()).toEqual(["Cite sources."]);
  });

  it("counts focusing the instructions as room-instructions", async () => {
    const track = vi.spyOn(usageStats, "trackScreen").mockImplementation(() => {});
    await open({ group });
    expect(track).not.toHaveBeenCalledWith("room-instructions");
    await act(async () => section("room").querySelector("textarea")!.focus());
    expect(track).toHaveBeenCalledWith("room-instructions");
  });

  it("keeps instructions typed just before the panel closes", async () => {
    await open({ group });
    await type(section("room").querySelector("textarea")!, "Cite sources.");
    await act(async () => root.unmount());
    root = createRoot(host);
    expect(bulletins()).toEqual(["Cite sources."]);
  });

  it("holds back instructions over the limit, says so plainly, and keeps them after a close", async () => {
    const long = "a".repeat(12_001);
    const over = { ...group, id: "group-long" };
    await open({ group: over });
    const box = section("room").querySelector("textarea")!;
    await act(async () => box.focus());
    await type(box, long);
    await act(async () => box.blur());
    expect(bulletins()).toEqual([]);
    expect(section("room").textContent).toContain("Use 12,000 characters or fewer");
    expect(section("room").textContent).not.toMatch(/bulletin/i);
    await act(async () => root.unmount());
    root = createRoot(host);
    await open({ group: over });
    expect(section("room").querySelector("textarea")!.value).toBe(long);
  });

  it("keeps refused instructions after a close until a save lands", async () => {
    const refused = { ...group, id: "group-refused", bulletin: "Old" };
    await open({ group: refused });
    await type(section("room").querySelector("textarea")!, "New plan");
    await act(async () => root.unmount());
    root = createRoot(host);
    expect(bulletins()).toEqual(["New plan"]);
    await open({ group: refused });
    expect(section("room").querySelector("textarea")!.value).toBe("New plan");
    await act(async () => bulletinSaved(refused.id, "New plan"));
    await act(async () => root.unmount());
    root = createRoot(host);
    await open({ group: { ...refused, bulletin: "Newer from elsewhere" } });
    expect(section("room").querySelector("textarea")!.value).toBe("Newer from elsewhere");
  });

  it("sends nothing when the instructions are only focused and left", async () => {
    await open({ group: { ...group, bulletin: "Old" } });
    const box = section("room").querySelector("textarea")!;
    await act(async () => box.focus());
    await act(async () => box.blur());
    expect(bulletins()).toEqual([]);
  });

  it("renames the room in place from the pencil, and saves on Enter", async () => {
    await open({ group: { ...group, name: "Channel" } });
    expect(section("room").querySelector("input:not([data-room-picture-input])")).toBeNull();
    await act(async () => button("Rename").click());
    const name = section("room").querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(name, "Studio");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => name.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(mock.dispatched).toContainEqual({ type: "patchGroup", groupId: "group-1", patch: { name: "Studio" } });
    expect(section("room").querySelector("input:not([data-room-picture-input])")).toBeNull();
  });

  it.each([
    ["Save name", ["Studio"]],
    ["Cancel", []],
  ])("%s beside the name input decides the rename, not the blur its press causes", async (label, saved) => {
    await open({ group: { ...group, name: "Channel" } });
    await act(async () => button("Rename").click());
    const name = section("room").querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(name, "Studio");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const press = button(label);
    await act(async () => {
      if (press.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))) name.blur();
      press.click();
    });
    expect(mock.dispatched.flatMap((action) => action.type === "patchGroup" && "name" in action.patch ? [action.patch.name] : [])).toEqual(saved);
    expect(section("room").querySelector("input:not([data-room-picture-input])")).toBeNull();
  });

  it("closes from one X at the far right of its header, sized like Show's", async () => {
    await open({ group });
    const head = host.querySelector("aside[data-room-details] > div")!;
    const buttons = [...head.querySelectorAll("button")];
    expect(buttons.map((each) => each.getAttribute("aria-label"))).toEqual(["Close group details"]);
    expect(head.lastElementChild).toBe(buttons[0]);
    expect(buttons[0]!.className.split(" ")).toEqual(expect.arrayContaining(["size-7", "max-md:size-11"]));
    expect(buttons[0]!.querySelector("svg")!.getAttribute("width")).toBe("15");
    await act(async () => buttons[0]!.click());
    expect(mock.dispatched).toContainEqual({ type: "toggleSettings", open: false });
  });

  it("sits in Bot details' slot: 400px on desktop, full width on a phone", async () => {
    await open({ group });
    const panel = host.querySelector<HTMLElement>("aside[data-room-details]")!;
    expect(panel.hasAttribute("data-side-panel")).toBe(true);
    expect(panel.className.split(" ")).toEqual(expect.arrayContaining(["w-[400px]", "max-md:w-full", "max-md:absolute"]));
  });

  it("turns Phone Access on from Invite in one tap and shows the code, asking only after a tap", async () => {
    let on = false;
    await open({ group: shared([{ id: "p1", name: "Mina" }], []) }, (path, method) => {
      if (path === "/api/phone-relay" && method === "PUT") return (on = true), json({ enabled: true });
      return on ? json({ code: CODE }) : json({ error: "phone access is off" }, 409);
    });
    expect(calls).toEqual([{ method: "POST", path: "/api/rooms/r1/invites" }, { method: "GET", path: "/api/rooms/r1/guest-link" }]);
    expect(document.querySelector('[role="dialog"], [role="alertdialog"]')).toBeNull();
    await act(async () => section("room").querySelector<HTMLButtonElement>("[data-group-invite]")!.click());
    await settle();
    expect(document.body.textContent).toContain("Teammates join this group through this PC. This turns it on and makes the invite code.");
    await confirm("Turn On and Invite");
    await settle();
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(["POST /api/rooms/r1/invites", "GET /api/rooms/r1/guest-link", "POST /api/rooms/r1/invites", "PUT /api/phone-relay", "POST /api/rooms/r1/invites"]);
    expect(section("room").textContent).toContain(CODE.slice(0, 12));
    expect(section("room").querySelector('[role="alert"]')).toBeNull();
    expect(mock.dispatched).not.toContainEqual(expect.objectContaining({ type: "toggleAppSettings" }));
  });

  it("sets up Phone Access from Invite on a new PC and shows the code", async () => {
    vi.stubGlobal("ogb", { googleAccount: { signIn: vi.fn() } });
    let on = false;
    await open({ group: shared([], []) }, (path, method) => {
      if (path === "/api/phone-relay" && method === "PUT") return json({ error: "phone access is not set up on this PC" }, 409);
      if (path === "/api/phone-relay/status" && method === "GET") return json({ configured: false, joinable: true });
      if (path === "/api/google-account" && method === "GET") return json({ state: "signed-in" });
      if (path === "/api/phone-relay/google-enroll" && method === "POST") return (on = true), json({ enabled: true });
      return on ? json({ code: CODE }) : json({ error: "phone access is off" }, 409);
    });
    await act(async () => section("room").querySelector<HTMLButtonElement>("[data-group-invite]")!.click());
    await settle();
    await confirm("Turn On and Invite");
    await settle();
    expect(section("room").querySelector('[role="alert"]')).toBeNull();
    expect(section("room").textContent).toContain(CODE.slice(0, 12));
  });

  it.each([
    ["a fresh account lookup", false],
    ["a failed account lookup with saved Settings state", true],
  ] as const)("sends a PC that needs Google sign-in to Settings with %s", async (_label, lookupFails) => {
    const signIn = vi.fn();
    vi.stubGlobal("ogb", { googleAccount: { signIn } });
    const google = { state: "needs-sign-in" };
    const status = { configured: false, joinable: true, enabled: false };
    if (lookupFails) localStorage.setItem("omb-phone-relay", JSON.stringify({ status, google }));
    let on = false;
    await open({ group: shared([], []) }, (path, method) => {
      if (path === "/api/phone-relay" && method === "PUT") return json({ error: "phone access is not set up on this PC" }, 409);
      if (path === "/api/phone-relay/status" && method === "GET") return json(status);
      if (path === "/api/google-account" && method === "GET") return lookupFails ? json({ error: "lookup failed" }, 500) : json(google);
      if (path === "/api/phone-relay/google-enroll" && method === "POST") return (on = true), json({ enabled: true });
      return on ? json({ code: CODE }) : json({ error: "phone access is off" }, 409);
    });
    await act(async () => section("room").querySelector<HTMLButtonElement>("[data-group-invite]")!.click());
    await settle();
    await confirm("Turn On and Invite");
    await settle();
    expect(calls).toContainEqual({ method: "GET", path: "/api/google-account" });
    expect(calls).not.toContainEqual({ method: "POST", path: "/api/phone-relay/google-enroll" });
    expect(signIn).not.toHaveBeenCalled();
    expect(section("room").querySelector('[role="alert"]')?.textContent).toBe("Turn on \"Let my devices use this PC\" in Settings first.");
  });

  it.each([false, true])("sends a signed-out PC to Phone Access in Settings (joinable: %s)", async (joinable) => {
    await open({ group: shared([], []) }, (path, method) => {
      if (path === "/api/phone-relay" && method === "PUT") return json({ error: "phone access is not set up on this PC" }, 409);
      if (path === "/api/phone-relay/status" && method === "GET") return json({ configured: false, joinable });
      if (path === "/api/phone-relay/google-enroll" && method === "POST") return json({ error: "signed-out" }, 409);
      return json({ error: "phone access is off" }, 409);
    });
    await act(async () => section("room").querySelector<HTMLButtonElement>("[data-group-invite]")!.click());
    await settle();
    await confirm("Turn On and Invite");
    await settle();
    expect(section("room").querySelector('[role="alert"]')!.textContent).toBe("Turn on \"Let my devices use this PC\" in Settings first.");
    await act(async () => button("Open Devices").click());
    expect(mock.dispatched).toContainEqual({ type: "toggleAppSettings", open: true, section: "companion" });
  });

  it("shares a group once on its first Invite and keeps the code up", async () => {
    const now = shared([]);
    await open({ group }, () => json({ code: CODE, group: now }));
    await act(async () => section("room").querySelector<HTMLButtonElement>("[data-group-invite]")!.click());
    await settle();
    await act(async () => root.render(createElement(I18nProvider, null, createElement(RoomDetailsPanel, { group: now }))));
    await settle();
    expect(calls.filter((call) => call.path.endsWith("/share"))).toHaveLength(1);
    expect(section("room").textContent).toContain(CODE.slice(0, 12));
  });

  it("says why Invite has no code when the group is busy", async () => {
    await open({ group }, () => json({ error: "this group is working - finish that turn first" }, 409));
    expect(calls).toEqual([{ method: "GET", path: "/api/rooms/group-1/guest-link" }]);
    await act(async () => section("room").querySelector<HTMLButtonElement>("[data-group-invite]")!.click());
    await settle();
    expect(section("room").querySelector('[role="alert"]')!.textContent).toBe("This group is working. Try again when it's done.");
  });

  it("gives a bot-to-bot chat no photo note, since it has no People to invite", async () => {
    await open({ group: { ...group, dm: true, memberIds: ["b1", "b2"] } });
    expect(document.querySelector("[data-room-photo-hint]")).toBeNull();
  });

  it("keeps the photo editor before and after inviting people", async () => {
    await open({ group: { ...group, memberIds: ["b1"] } });
    expect(document.querySelector("[data-room-photo-hint]")).toBeNull();
    expect(document.querySelector("[data-room-picture-button]")).not.toBeNull();
    await act(async () => root.render(createElement(I18nProvider, null, createElement(RoomDetailsPanel, { group: shared([]) }))));
    await settle();
    expect(document.querySelector("[data-room-photo-hint]")).toBeNull();
    expect(document.querySelector("[data-room-picture-button]")).not.toBeNull();
  });

  it("waits for Invite while a shared room is missing, and shows the code once it comes back", async () => {
    const answer = () => json({ roomId: "r1", code: CODE, carried: 0, group: shared([]) });
    await open({ group: { ...group, hosted: { roomId: "r1" }, room: { missing: true } } }, answer);
    expect(calls).toEqual([{ method: "GET", path: "/api/rooms/r1/guest-link" }]);
    expect(section("room").querySelector("[data-group-invite]")).not.toBeNull();
    await act(async () => root.render(createElement(I18nProvider, null, createElement(RoomDetailsPanel, { group: shared([]) }))));
    await settle();
    expect(section("room").querySelector("[data-team-room-code]")!.textContent).toContain(CODE);
  });
});

describe("People tab: Bots management", () => {
  it("lists only the bots in the room, and Add bot opens the picker with every bot", async () => {
    mock.state.bots = [bot("b1", "Wink"), bot("b2", "research Desk v2 / Seoul HQ"), bot("b3", "Ada")];
    await openPeople({ group: { ...group, memberIds: ["b1", "b3"] } });
    expect([...peopleRoot().querySelectorAll("[data-room-bot]")].map((row) => row.getAttribute("data-room-bot"))).toEqual(["b1", "b3"]);
    expect(peopleRoot().querySelector('[role="switch"], [role="checkbox"]')).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-room-add-bot]")!.click());
    const picks = [...peopleRoot().querySelectorAll<HTMLButtonElement>('[role="checkbox"]')];
    expect(picks.map((each) => [each.textContent, each.getAttribute("aria-checked")])).toEqual([["Wink", "true"], ["research Desk v2 / Seoul HQ", "false"], ["Ada", "true"]]);
    expect(picks[0]!.disabled).toBe(true);
    await act(async () => picks[1]!.click());
    expect(picks[1]!.getAttribute("aria-checked")).toBe("true");
    expect(mock.dispatched.filter((action) => action.type === "patchGroup")).toEqual([]);
    await act(async () => host.querySelector<HTMLButtonElement>("[data-confirm-add-bots]")!.click());
    expect(mock.dispatched.filter((action) => action.type === "patchGroup")).toEqual([{ type: "patchGroup", groupId: "group-1", patch: { memberIds: ["b1", "b3", "b2"] } }]);
    expect(peopleRoot().querySelector('[role="checkbox"]')).toBeNull();
    await act(async () => removeButtons()[1]!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[role="menu"]:not([data-closing]) [data-menu-action="remove"]')!.click());
    await confirm("Remove");
    expect(mock.dispatched).toContainEqual({ type: "removeGroupBot", groupId: "group-1", botId: "b3" });
  });

  it("adds nothing on Cancel and nothing twice on a double tap of Add", async () => {
    mock.state.bots = [bot("b1", "Wink"), bot("b2", "Ada"), bot("b3", "Mira")];
    await openPeople({ group: { ...group, memberIds: ["b1"] } });
    const addBot = () => act(async () => host.querySelector<HTMLButtonElement>("[data-room-add-bot]")!.click());
    const pick = (name: string) => act(async () => [...peopleRoot().querySelectorAll<HTMLButtonElement>('[role="checkbox"]')].find((each) => each.textContent === name)!.click());
    const confirmAdd = () => host.querySelector<HTMLButtonElement>("[data-confirm-add-bots]")!;
    await addBot();
    expect(confirmAdd().disabled).toBe(true);
    await pick("Ada");
    await act(async () => button("Cancel").click());
    expect(peopleRoot().querySelector('[role="checkbox"]')).toBeNull();
    await addBot();
    expect([...peopleRoot().querySelectorAll('[role="checkbox"]')].map((each) => each.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
    await pick("Ada");
    await pick("Mira");
    await act(async () => {
      const add = confirmAdd();
      add.click();
      add.click();
    });
    expect(mock.dispatched.filter((action) => action.type === "patchGroup")).toEqual([{ type: "patchGroup", groupId: "group-1", patch: { memberIds: ["b1", "b2", "b3"] } }]);
  });

  it("asks before taking a bot out, and Cancel keeps it", async () => {
    mock.state.bots = [bot("b1", "Wink"), bot("b2", "Ada")];
    await openPeople({ group: { ...group, memberIds: ["b1", "b2"] } });
    const removals = () => mock.dispatched.filter((action) => action.type === "removeGroupBot");
    await clickBotRemove("Ada");
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain("Remove Ada?");
    expect(removals()).toEqual([]);
    await act(async () => button("Cancel").click());
    expect(removals()).toEqual([]);
    await clickBotRemove("Ada");
    await confirm("Remove");
    expect(removals()).toEqual([{ type: "removeGroupBot", groupId: "group-1", botId: "b2" }]);
  });

  it("tells two bots with the same name apart by their model", async () => {
    mock.state.bots = [
      { ...bot("b1", "Mira"), modelSelection: { instanceId: "codex-1", model: "codex-pro" } },
      { ...bot("b2", "Mira"), modelSelection: { instanceId: "codex-1", model: "codex-default" } },
    ];
    mock.state.instances = [{
      instanceId: "codex-1", driverKind: "codex", displayName: "Codex", snapshot: { state: "available", authenticated: true },
      models: { default: "codex-default", options: [{ id: "codex-default", label: "Codex Default" }, { id: "codex-pro", label: "Codex Pro" }] },
    }];
    await openPeople({ group: { ...group, memberIds: ["b1", "b2"] } });
    const labels = removeButtons().map((each) => each.getAttribute("aria-label"));
    expect(new Set(labels).size).toBe(2);
    expect(labels[0]).toContain("Codex Pro");
  });

  it("closes the open Add bot list on Escape", async () => {
    mock.state.bots = [bot("b1", "Wink"), bot("b2", "Ada")];
    await openPeople({ group: { ...group, memberIds: ["b1"] } });
    const addBot = host.querySelector<HTMLButtonElement>("[data-room-add-bot]")!;
    await act(async () => addBot.click());
    expect(peopleRoot().querySelector('[role="checkbox"]')).not.toBeNull();
    await act(async () => void addBot.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(peopleRoot().querySelector('[role="checkbox"]')).toBeNull();
  });

  it("shows each bot's current model beside its name, in the room list and the Add bot picker", async () => {
    const withModel = { ...bot("b1", "Wink"), modelSelection: { instanceId: "codex-1", model: "codex-pro" } };
    const noEngine = { ...bot("b2", "Ada"), modelSelection: { instanceId: "gone", model: "x" } };
    mock.state.bots = [withModel, noEngine];
    mock.state.instances = [{
      instanceId: "codex-1", driverKind: "codex", displayName: "Codex", snapshot: { state: "available", authenticated: true },
      models: { default: "codex-default", options: [{ id: "codex-default", label: "Codex Default" }, { id: "codex-pro", label: "Codex Pro" }] },
    }];
    await openPeople({ group: { ...group, memberIds: ["b1", "b2"] } });
    const line = (row: Element | null) => row?.querySelector("[data-bot-model-line]")?.textContent ?? null;
    expect(line(peopleRoot().querySelector('[data-room-bot="b1"]'))).toBe("Codex Pro");
    expect(line(peopleRoot().querySelector('[data-room-bot="b2"]'))).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-room-add-bot]")!.click());
    const picks = [...peopleRoot().querySelectorAll('[role="checkbox"]')];
    expect(picks.map(line)).toEqual(["Codex Pro", null]);
  });

  it.each([[false, "smooth"], [true, "instant"]] as const)("Add bot scrolls the opened picker into view, reduced motion %s", async (reduced, behavior) => {
    mock.state.bots = [bot("b1", "Wink"), bot("b2", "Ada")];
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: reduced && query.includes("reduced-motion"), addEventListener() {}, removeEventListener() {} }));
    await openPeople({ group: { ...group, memberIds: ["b1"] } });
    const scrolled: Array<[Element, unknown]> = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element, options) { scrolled.push([this, options]); });
    await act(async () => host.querySelector<HTMLButtonElement>("[data-room-add-bot]")!.click());
    expect(scrolled).toHaveLength(1);
    const [picker, options] = scrolled[0]!;
    expect(picker.querySelector('[role="checkbox"]')).not.toBeNull();
    expect(picker.querySelector("[data-manage-create-bot]")).not.toBeNull();
    expect(picker.contains(host.querySelector("[data-room-add-bot]"))).toBe(false);
    expect(options).toEqual({ block: "nearest", behavior });
  });

  it.each(["shared", "plain"] as const)("takes the last bot out of a %s group", async (kind) => {
    mock.state.bots = [bot("b1", "Wink")];
    await openPeople({ group: kind === "shared" ? shared([]) : { ...group, memberIds: ["b1"] } }, () => json({ roomId: "r1", code: CODE, carried: 0, group: shared([]) }));
    const toggle = removeButtons()[0]!;
    expect(toggle.getAttribute("aria-label")).toBe("More actions for Wink");
    expect(toggle.disabled).toBe(false);
    await act(async () => toggle.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[role="menu"]:not([data-closing]) [data-menu-action="remove"]')!.click());
    await confirm("Remove");
    expect(mock.dispatched.filter((action) => action.type === "removeGroupBot")).toEqual([{ type: "removeGroupBot", groupId: "group-1", botId: "b1" }]);
  });

  it.each([
    ["en", "Name your bot", "For example, Researcher"],
    ["ko", "봇 이름 짓기", "예: 리서처"],
  ] as const)("adds a new bot to the room at once in %s", async (locale, label, placeholder) => {
    const existing = bot("existing", "Ada");
    const created = bot("created", "research Desk v2 / Seoul HQ");
    mock.state.bots = [existing];
    mock.state.instances = [{
      instanceId: "codex-1", driverKind: "codex", displayName: "Codex", snapshot: { state: "available", authenticated: true },
      models: { default: "codex-default", options: [{ id: "codex-default", label: "Codex Default" }, { id: "codex-pro", label: "Codex Pro" }] },
    }];
    const bodies: unknown[] = [];
    await openPeople({ group: { ...group, memberIds: [existing.id], section: "Work" } }, () => json({ bot: created }, 201), locale);
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockImplementation(async (_path: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return json({ bot: created }, 201);
    });
    await act(async () => host.querySelector<HTMLButtonElement>("[data-room-add-bot]")!.click());
    await act(async () => host.querySelector<HTMLButtonElement>("[data-manage-create-bot]")!.click());
    const name = host.querySelector<HTMLInputElement>('input[id^="group-wizard-name-"]')!;
    expect(host.querySelector(`label[for="${name.id}"]`)?.textContent).toBe(label);
    expect(name.placeholder).toBe(placeholder);
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(name, "  research Desk v2 / Seoul HQ  ");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${locale === "en" ? "Change model" : "모델 변경"}"]`)!.click());
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="menu"]:not([data-closing]) button')].find((choice) => choice.textContent === "Codex Pro")!.click());
    const add = [...host.querySelectorAll("button")].find((each) => !each.hasAttribute("data-manage-create-bot") && !each.hasAttribute("data-room-add-bot") && (each.textContent?.includes("Add bot") || each.textContent?.includes("봇 추가")))!;
    await act(async () => add.click());
    await settle();
    expect(bodies[0]).toEqual({ name: "research Desk v2 / Seoul HQ", modelSelection: { instanceId: "codex-1", model: "codex-pro" }, section: "Work" });
    expect(mock.dispatched).toContainEqual(expect.objectContaining({ type: "botAdded", bot: created }));
    expect(mock.dispatched).toContainEqual({ type: "patchGroup", groupId: "group-1", patch: { memberIds: [existing.id, created.id] } });
  });
});

describe("People tab: People management", () => {
  it("lists people and lets the host invite and remove someone after confirming", async () => {
    await openPeople({ group: shared([{ id: "p1", name: "Seo-yeon Park" }]) }, (_path, method) => {
      if (method === "DELETE") return json({ ok: true, codeChanged: true });
      return json({ roomId: "r1", code: CODE, carried: 0, group: shared([{ id: "p1", name: "Seo-yeon Park" }]) });
    });
    expect(peopleRoot().textContent).toContain("Seo-yeon Park");
    expect(peopleRoot().textContent).toContain("Edward");
    const list = peopleRoot().querySelector<HTMLElement>(".show-people-scroll")!;
    list.scrollTop = 600;
    await act(async () => host.querySelector<HTMLButtonElement>("[data-group-invite]")!.click());
    await settle();
    expect(peopleRoot().querySelector("[data-team-room-code]")!.textContent).toContain(CODE);
    expect(list.scrollTop).toBe(0);
    await act(async () => (await openPersonMenu("Seo-yeon Park")).querySelector<HTMLButtonElement>('[data-menu-action="remove"]')!.click());
    await act(async () => button("Cancel").click());
    expect(calls).toHaveLength(1);
    await act(async () => (await openPersonMenu("Seo-yeon Park")).querySelector<HTMLButtonElement>('[data-menu-action="remove"]')!.click());
    await confirm("Remove");
    await settle();
    expect(calls).toEqual([
      { method: "POST", path: "/api/groups/group-1/share" },
      { method: "DELETE", path: "/api/rooms/r1/people/p1" },
    ]);
    expect(peopleRoot().querySelector('[role="status"]')?.textContent).toBe("The group code changed. Send the new one to your team.");
  });

  it.each([[[]], [["b1"]]] as const)("lists a removed teammate under the people and lets them back in, once on a double click (bots %j)", async (memberIds) => {
    const room = { ...shared([{ id: "p1", name: "Mina" }], [...memberIds]), room: { name: "Channel", people: [{ id: "p1", name: "Mina" }], joins: [], removed: [{ id: "p2", name: "Joon" }] } } as Group;
    await openPeople({ group: room }, (path) => json(path.endsWith("/back") ? { ok: true } : { code: "old-code", roomId: "r1", carried: 0, group: room }));
    expect(peopleRoot().querySelector("[data-room-removed]")!.textContent).toContain("Joon");
    await act(async () => {
      button("Let Joon back in").click();
      button("Let Joon back in").click();
    });
    await settle();
    expect(calls.map((call) => `${call.method} ${call.path}`).filter((call) => call.endsWith("/back"))).toEqual(["POST /api/rooms/r1/people/p2/back"]);
    expect(mock.dispatched).toContainEqual({ type: "groupPatched", group: { id: "group-1", room: { ...room.room, removed: [] } } });
  });

  it.each([false, true])("says the code changed on Remove, and lists only a barred PC under Let back in (barred %s)", async (barred) => {
    const room = shared([{ id: "mina", name: "Mina" }], []);
    await openPeople({ group: room }, (_path, method) => json(method === "DELETE" ? { ok: true, codeChanged: true, ...(barred && { barred }) } : { code: "old-code" }));
    expect(peopleRoot().querySelector('[role="status"]')).toBeNull();
    await act(async () => (await openPersonMenu("Mina")).querySelector<HTMLButtonElement>('[data-menu-action="remove"]')!.click());
    await confirm("Remove");
    await settle();
    expect(mock.dispatched).toContainEqual({ type: "groupPatched", group: { id: "group-1", room: { ...room.room, people: [], removed: barred ? [{ id: "mina", name: "Mina" }] : [] } } });
    expect(peopleRoot().querySelector('[role="status"]')?.textContent).toBe("The group code changed. Send the new one to your team.");
  });

  it.each(["en", "ko"] as const)("shares one of the host's own bots from its menu, never a teammate's bot or a person (%s)", async (locale) => {
    mock.state.bots = [bot("b1", "Wink"), bot("b2", "Pip")];
    const room = { ...shared([{ id: "p1", name: "Peter" }]), memberIds: ["b1", "b2"], room: { name: "Channel", people: [{ id: "p1", name: "Peter" }], shared: ["b2"], joins: [], teamBots: [{ id: "tb-A", name: "Pete-Coder", color: "teal", owner: "p1" }] } };
    await openPeople({ group: room }, (path) => json(path.endsWith("/share") ? { ok: true } : { code: "old-code" }), locale);
    const items = (menu: HTMLElement) => [...menu.querySelectorAll('[role^="menuitem"]')].map((each) => each.textContent?.trim());
    const share = locale === "en" ? "Share with everyone" : "모두와 함께 쓰기";
    const wink = await openPersonMenu("Wink", locale);
    expect(items(wink)).toEqual([share, locale === "en" ? "Remove" : "내보내기"]);
    expect(wink.querySelector('[data-menu-action="share"]')!.getAttribute("aria-checked")).toBe("false");
    expect((await openPersonMenu("Pip", locale)).querySelector('[data-menu-action="share"]')!.getAttribute("aria-checked")).toBe("true");
    for (const other of ["Pete-Coder", "Peter"]) expect(items(await openPersonMenu(other, locale))).not.toContain(share);
    const again = await openPersonMenu("Wink", locale);
    await act(async () => again.querySelector<HTMLButtonElement>('[data-menu-action="share"]')!.click());
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain(locale === "en" ? "Share Wink with everyone in Channel?" : "Channel의 모두와 Wink 봇을 함께 쓸까요?");
    expect(calls).not.toContainEqual({ method: "POST", path: "/api/rooms/r1/bots/b1/share" });
    await confirm(locale === "en" ? "Share" : "함께 쓰기");
    await settle();
    expect(calls).toContainEqual({ method: "POST", path: "/api/rooms/r1/bots/b1/share" });
  });

  it.each([[[], ""], [["b1"], " They can also use the shared bot: Wink."], [["b1", "b2"], " They can also use the shared bots: Wink, Pip."]])("says beside the group code what a shared bot opens: %j", async (on, line) => {
    mock.state.bots = [bot("b1", "Wink"), bot("b2", "Pip")];
    const room = { ...shared([]), memberIds: ["b1", "b2"], room: { name: "Channel", people: [], shared: on, joins: [], teamBots: [] } };
    await open({ group: room }, () => json({ code: "old-code", group: room }));
    expect(document.body.textContent).toContain(`messages from before it was shared.${line}`);
    expect(document.body.textContent!.includes("They can also use")).toBe(on.length > 0);
  });

  it("lists a teammate's bot indented directly under them, and Remove takes one out", async () => {
    mock.state.bots = [bot("b1", "Wink")];
    const room = { ...shared([{ id: "p1", name: "Peter" }]), room: { name: "Channel", people: [{ id: "p1", name: "Peter" }], joins: [], teamBots: [{ id: "tb-A", name: "Pete-Coder", color: "teal", owner: "p1" }] } };
    await openPeople({ group: room });
    expect(memberSequence()).toEqual(["Edward", "b1", "Peter", "tb-A"]);
    await clickBotRemove("Pete-Coder");
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain("Remove Pete-Coder?");
    expect(calls).not.toContainEqual({ method: "DELETE", path: "/api/rooms/r1/bots/tb-A" });
    await confirm("Remove");
    expect(calls).toContainEqual({ method: "DELETE", path: "/api/rooms/r1/bots/tb-A" });
  });

  it("leaves a teammate's bot without a model line: the room never learns it", async () => {
    mock.state.bots = [{ ...bot("b1", "Wink"), modelSelection: { instanceId: "codex-1", model: "codex-pro" } }];
    mock.state.instances = [{
      instanceId: "codex-1", driverKind: "codex", displayName: "Codex", snapshot: { state: "available", authenticated: true },
      models: { default: "codex-default", options: [{ id: "codex-pro", label: "Codex Pro" }] },
    }];
    const room = { ...shared([{ id: "p1", name: "JJ" }]), room: { name: "Channel", people: [{ id: "p1", name: "JJ" }], joins: [], teamBots: [{ id: "tb-A", name: "Pokey", color: "teal", owner: "p1" }] } };
    await openPeople({ group: room });
    expect(peopleRoot().querySelector('[data-room-bot="b1"] [data-bot-model-line]')!.textContent).toBe("Codex Pro");
    expect(peopleRoot().querySelector('[data-room-bot="tb-A"]')!.textContent).not.toContain("Codex");
    expect(peopleRoot().querySelector('[data-room-bot="tb-A"] [data-bot-model-line]')).toBeNull();
  });

  it("scrolls 40 people and 15 bots in one pane", async () => {
    mock.state.bots = Array.from({ length: 15 }, (_, i) => bot(`b${i}`, `Bot ${i}`));
    const crowd = shared(Array.from({ length: 40 }, (_, i) => ({ id: `p${i}`, name: `Teammate ${i}` })), mock.state.bots.map((each) => each.id));
    await openPeople({ group: crowd });
    const body = peopleRoot().querySelector(".show-people-scroll")!;
    expect(body.className.split(" ")).toEqual(expect.arrayContaining(["min-h-0", "flex-1", "overflow-y-auto"]));
    expect(peopleRoot().querySelectorAll('[data-member="person"]')).toHaveLength(41);
    expect(removeButtons()).toHaveLength(15);
  });

  it("groups each bot directly under the person whose id brought it: you, A-Z, removed, then Not in the group", async () => {
    mock.state.bots = [bot("b1", "Wink")];
    const teamBots = [{ id: "tb-A", name: "Ada", color: "teal", owner: "p3" }, { id: "tb-B", name: "Bo", color: "", owner: "p2" }, { id: "tb-C", name: "Cy", color: "", owner: "Mina" }, { id: "tb-D", name: "Di", color: "", owner: "seat" }, { id: "tb-E", name: "Ed", color: "", owner: "p9" }];
    const room: Group = { ...shared([]), room: { name: "Channel", joins: [], people: [{ id: "p3", name: "Mina" }, { id: "p1", name: "Joon" }, { id: "p2", name: "mina" }], removed: [{ id: "p9", name: "Abe" }], hostSeats: ["seat"], teamBots } };
    await openPeople({ group: room }, (_path, method) => json(method === "DELETE" ? { ok: true } : { code: "old-code" }));
    expect(personNames()).toEqual(["Edward", "Joon", "mina", "Mina", "Abe"]);
    expect(memberSequence()).toEqual(["Edward", "b1", "tb-D", "Joon", "mina", "tb-B", "Mina", "tb-A", "Abe", "tb-C", "tb-E"]);
    expect(peopleRoot().textContent).toContain("Not in the group");
    await clickBotRemove("Cy");
    await confirm("Remove");
    expect(calls).toContainEqual({ method: "DELETE", path: "/api/rooms/r1/bots/tb-C" });
  });

  it("holds rows still under the pointer or focus while a name changes, and sorts them once both leave", async () => {
    const mina = { id: "p1", name: "Mina" };
    await openPeople({ group: shared([mina, { id: "p2", name: "Zoe" }]) });
    const list = peopleRoot().querySelector('ul[aria-label="Members"]')!;
    await point(button("More actions for Mina"), "pointerover");
    await openPeople({ group: shared([mina, { id: "p2", name: "Ada" }]) });
    expect(personNames()).toEqual(["Edward", "Mina", "Ada"]);
    await act(async () => button("More actions for Mina").focus());
    await point(list, "pointerout");
    expect(personNames()).toEqual(["Edward", "Mina", "Ada"]);
    await act(async () => button("More actions for Mina").blur());
    expect(personNames()).toEqual(["Edward", "Ada", "Mina"]);
    await act(async () => (await openPersonMenu("Mina")).querySelector<HTMLButtonElement>('[data-menu-action="remove"]')!.click());
    expect(document.querySelector('[role="dialog"], [role="alertdialog"]')!.textContent).toContain("Remove Mina?");
  });

  it("keeps an open Add bot and the new bot's typed name when the first teammate joins", async () => {
    mock.state.bots = [bot("b1", "Wink")];
    await openPeople({ group: shared([]) });
    await act(async () => host.querySelector<HTMLButtonElement>("[data-room-add-bot]")!.click());
    await act(async () => host.querySelector<HTMLButtonElement>("[data-manage-create-bot]")!.click());
    const name = () => host.querySelector<HTMLInputElement>('input[id^="group-wizard-name-"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(name(), "Research Finch");
      name().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await openPeople({ group: shared([{ id: "p1", name: "Mina" }]) });
    expect(peopleRoot().querySelector("[data-room-add-bot]")!.getAttribute("aria-expanded")).toBe("true");
    expect(peopleRoot().querySelectorAll('input[id^="group-wizard-name-"]')).toHaveLength(1);
    expect(name().value).toBe("Research Finch");
    expect(document.activeElement).toBe(name());
  });
});

describe("room settings", () => {
  const kaiRay = { ...group, memberIds: ["b1", "b2"] };
  const bodies = () => (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.filter(([, init]) => init?.method === "PATCH").map(([path, init]) => [path, JSON.parse(String(init.body))]);

  it.each([
    ["en", "Folder", "Clear"],
    ["ko", "폴더", "지우기"],
  ] as const)("changes and clears the room's shared folder from the Room section in %s", async (locale, label, clear) => {
    mock.state.bots = [bot("b1", "Kai"), bot("b2", "Ray")];
    vi.stubGlobal("ogb", { pickFolder: async () => "/Users/mina/work/wink-release-crew" });
    await open({ group: { ...kaiRay, cwd: "/Users/mina/work/wink" } }, () => json({ group: kaiRay }), locale);
    const row = section("room").querySelector<HTMLElement>("[data-room-folder]")!;
    expect(row.textContent).toContain(label);
    expect(row.textContent).toContain("wink");
    await act(async () => row.querySelector<HTMLButtonElement>("button")!.click());
    await settle();
    await act(async () => [...row.querySelectorAll("button")].find((each) => each.textContent === clear)!.click());
    await settle();
    expect(bodies()).toEqual([["/api/groups/group-1", { cwd: "/Users/mina/work/wink-release-crew" }], ["/api/groups/group-1", { cwd: null }]]);
  });

  it("has no folder row without a shared folder in a browser", async () => {
    mock.state.bots = [bot("b1", "Kai"), bot("b2", "Ray")];
    await open({ group: kaiRay });
    expect(section("room").querySelector('[role="switch"]')).not.toBeNull();
    expect(host.querySelector("[data-room-folder]")).toBeNull();
  });

  it.each(([
    ["a bot is still at work in the old one", { working: true }, true],
    ["nobody works", { working: false }, false],
    ["the bot began after the change", { working: true, messages: [{ id: "u2", role: "user", kind: "text", text: "Go on", at: 300 }] }, false],
    ["the folder never changed", { working: true, tasks: [{ threadId: "thread-1", title: "", createdAt: 0 }] }, false],
  ] as const).flatMap((row) => (["en", "ko"] as const).map((locale) => [...row, locale] as const)))("says that a bot switches with its next message only when %s", async (_name, now, says, locale) => {
    const line = { en: "Every bot in this group uses this folder.", ko: "이 그룹의 모든 봇이 이 폴더를 씁니다." };
    const soon = { en: " A bot at work now switches with its next message.", ko: " 지금 일하는 봇은 다음 메시지부터 바뀝니다." };
    mock.state.bots = [bot("b1", "Kai")];
    // SAFETY: the row reads only the folder, who works and the times of the lines.
    const moved = { ...group, memberIds: ["b1"], pinnedCwd: "/blue", messages: [{ id: "u1", role: "user", kind: "text", text: "Go", at: 100 }], tasks: [{ threadId: "thread-1", title: "", createdAt: 0, pinnedCwd: "/blue", leftFolders: [{ cwd: "/red", until: 200 }] }], ...now } as unknown as Group;
    await open({ group: moved }, () => json({ group: moved }), locale);
    const text = section("room").querySelector("[data-room-folder]")!.textContent!;
    expect(text).toContain(line[locale]);
    expect(text.includes(soon[locale])).toBe(says);
  });

  it("changes the folder a room already works in", async () => {
    mock.state.bots = [bot("b1", "Kai")];
    const pickFolder = vi.fn(async () => "/Users/mina/work/orbit");
    vi.stubGlobal("ogb", { pickFolder });
    await open({ group: { ...group, memberIds: ["b1"], cwd: "/Users/mina/work/later", pinnedCwd: "/Users/mina/work/wink" } }, () => json({ group }));
    const row = section("room").querySelector<HTMLElement>("[data-room-folder]")!;
    expect(row.textContent).toContain("work/wink");
    expect(row.textContent).toContain("Every bot in this group uses this folder.");
    expect([...row.querySelectorAll("button")].map((each) => each.textContent!.trim())).toEqual(["Choose…", "Clear"]);
    await act(async () => row.querySelector("button")!.click());
    await settle();
    expect(pickFolder).toHaveBeenCalledWith("/Users/mina/work/wink");
    expect(bodies()).toEqual([["/api/groups/group-1", { cwd: "/Users/mina/work/orbit" }]]);
  });

  it("changes the folder a room already works in from a phone", async () => {
    mock.state.bots = [bot("b1", "Kai")];
    await open({ group: { ...group, memberIds: ["b1"], cwd: "/Users/mina/work/wink", pinnedCwd: "/Users/mina/work/wink" } });
    expect(section("room").querySelector<HTMLInputElement>("[data-room-folder] input")!.value).toBe("/Users/mina/work/wink");
  });

  it("offers reply rules before a bot is in and keeps the folder hidden", async () => {
    await open({ group });
    expect(host.querySelector("[data-room-folder]")).toBeNull();
    expect(host.querySelector("[data-who-answers]")?.textContent).toBe("Everyone responds");
  });

  it.each([
    ["en", ["Everyone responds", "Kai", "research Desk v2 / Seoul HQ", "Only @mentioned members"]],
    ["ko", ["모두 응답", "Kai", "research Desk v2 / Seoul HQ", "@로 언급된 구성원만"]],
  ] as const)("picks who answers from the Room section in %s", async (locale, options) => {
    mock.state.bots = [bot("b1", "Kai"), bot("b2", "research Desk v2 / Seoul HQ")];
    await open({ group: kaiRay }, undefined, locale);
    const pick = section("room").querySelector<HTMLButtonElement>("[data-who-answers] button")!;
    expect(pick.textContent).toBe(options[0]);
    for (const [index, responder] of [[2, { kind: "member", botId: "b2" }], [3, { kind: "mentions" }]] as const) {
      await act(async () => pick.click());
      const choices = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"]:not([data-closing]) [role="menuitemradio"]')];
      expect(choices.map((option) => option.textContent)).toEqual(options);
      await act(async () => choices[index]!.click());
      expect(mock.dispatched).toContainEqual({ type: "patchGroup", groupId: "group-1", patch: { defaultResponder: responder } });
    }
  });

  it.each([[true, 1], [false, 0]] as const)("Search this chat on a phone (%s) closes details and opens the chat's find bar", async (phone, rows) => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: phone && query === PHONE_QUERY, media: query, addEventListener() {}, removeEventListener() {} }));
    const Probe = () => createElement("i", { "data-find-open": String(useSearchFindSeed("thread-1").findOpen) });
    const probe = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => probe.render(createElement(Probe)));
    mock.state.bots = [bot("b1", "Kai")];
    await open({ group: { ...group, memberIds: ["b1"] } });
    const search = [...section("room").querySelectorAll("button")].filter((each) => each.textContent === "Search this chat");
    expect(search).toHaveLength(rows);
    if (phone) {
      await act(async () => search[0]!.click());
      expect(mock.dispatched).toContainEqual({ type: "toggleSettings", open: false });
      expect(document.querySelector("[data-find-open]")!.getAttribute("data-find-open")).toBe("true");
    }
    await act(async () => probe.unmount());
  });
});

describe("a joined room", () => {
  const joined: JoinedView = {
    roomId: "j1", status: "joined", link: null, me: { id: "me", name: "Mina" },
    state: { roomName: "Studio", host: "Edward", people: [{ id: "me", name: "Mina" }, { id: "p2", name: "Seo-yeon Park" }] },
  };

  const owner: JoinedView = {
    ...joined, me: { id: "me", name: "Edward", host: true }, link: "live",
    state: {
      roomName: "Channel", host: "Edward", me: { id: "me", host: true, guestLinks: true },
      instructions: "Plan", answers: { kind: "everyone" }, bots: [], people: [{ id: "p2", name: "Mina" }], removed: [{ id: "p3", name: "Joon" }],
    },
  };
  const changes = () => vi.mocked(fetch).mock.calls.flatMap(([path, init]) => path === "/api/joined/rooms/j1/owner" ? [JSON.parse(String(init?.body))] : []);
  const rename = async (text: string) => {
    await act(async () => button("Rename").click());
    const name = section("room").querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(name, text);
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => name.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  };

  it("gives every control in the host's group details a matching control on the owner's other PC", async () => {
    const controls = () => [...host.querySelectorAll("button, input, textarea, select")].filter((el) =>
      !el.closest('[data-room-details-section="leave"]')).map((el) =>
      [el.tagName, el.getAttribute("aria-label") ?? el.textContent, el.getAttribute("role"), el.matches(':disabled, [aria-disabled="true"]')]);
    const answer = () => json({ on: false, guests: [] });
    await open({ group: { ...shared([{ id: "p2", name: "Mina" }], []), bulletin: "Plan" } }, answer);
    const here = controls();
    mock.joined = [owner];
    await open({ joinedId: "j1" }, answer);
    expect(controls()).toEqual(here);
  });

  it("shows Saved in group details only once the owner's new instructions reach the group", async () => {
    mock.joined = [owner];
    await open({ joinedId: "j1" });
    const box = section("room").querySelector("textarea")!;
    const saved = () => [...section("room").querySelectorAll('[role="status"]')].some((cue) => cue.textContent === "Saved");
    let accept!: (response: Response) => void;
    vi.mocked(fetch).mockReturnValueOnce(new Promise((resolve) => { accept = resolve; }));
    await act(async () => box.focus());
    await type(box, "Cite sources.");
    await act(async () => box.blur());
    expect(changes()).toEqual([{ bulletin: "Cite sources." }]);
    expect(saved()).toBe(false);
    await act(async () => accept(json({ ok: true })));
    expect(saved()).toBe(true);
  });

  it("keeps the owner's saved instructions when an older refusal arrives last", async () => {
    mock.joined = [owner];
    await open({ joinedId: "j1" });
    const box = section("room").querySelector("textarea")!;
    let refuse!: (response: Response) => void;
    vi.mocked(fetch).mockReturnValueOnce(new Promise((resolve) => { refuse = resolve; }));
    for (const text of ["First", "Second"]) {
      await act(async () => box.focus());
      await type(box, text);
      await act(async () => box.blur());
    }
    expect(changes()).toEqual([{ bulletin: "First" }, { bulletin: "Second" }]);
    await act(async () => refuse(json({ error: "unavailable" }, 503)));
    expect(box.value).toBe("Second");
    expect(host.textContent).not.toContain("Can't reach that group right now.");
    expect(section("room").textContent).toContain("Saved");
  });

  it("sends the pencil, instructions, picture and who answers through the same owner request", async () => {
    mock.joined = [{ ...owner, state: { ...owner.state!, bots: [{ id: "b1", name: "Kai", color: "green" }] } }];
    await open({ joinedId: "j1" }, (path) => json(path.includes("files?") ? { file: { id: "picture" } } : { ok: true }));
    await rename("Studio");
    const box = section("room").querySelector("textarea")!;
    expect(box.value).toBe("Plan");
    await act(async () => box.focus());
    await type(box, "New plan");
    await act(async () => box.blur());
    const file = section("room").querySelector<HTMLInputElement>("[data-room-picture-input]")!;
    Object.defineProperty(file, "files", { value: [new File(["png"], "room.png", { type: "image/png" })] });
    await act(async () => file.dispatchEvent(new Event("change", { bubbles: true })));
    expect(calls.some(({ path }) => path.startsWith("/api/joined/rooms/j1/files?"))).toBe(true);
    await act(async () => section("room").querySelector<HTMLButtonElement>("[data-who-answers] button")!.click());
    await act(async () => button("Kai").click());
    expect(changes()).toEqual([{ name: "Studio" }, { bulletin: "New plan" }, { picture: "picture" }, { defaultResponder: { kind: "member", botId: "b1" } }]);
    expect(mock.dispatched.some((action) => action.type === "patchGroup")).toBe(false);
  });

  it("uses the same member rows for letting someone back in and granting guest links", async () => {
    mock.joined = [owner];
    await openPeople({ joinedId: "j1" }, () => json({ ok: true }));
    await act(async () => button("Let Joon back in").click());
    const menu = await openPersonMenu("Mina");
    await act(async () => menu.querySelector<HTMLButtonElement>('[data-menu-action="guest-link"]')!.click());
    expect(changes()).toEqual([{ letBack: "p3" }, { guestLinks: { personId: "p2", on: true } }]);
  });

  it("keeps the old controls for an older host, a different seat and a removed PC", async () => {
    for (const room of [{ ...owner, state: { ...owner.state!, removed: undefined } }, { ...owner, me: joined.me }, { ...owner, status: "removed" as const }]) {
      mock.joined = [room];
      await open({ joinedId: "j1" });
      expect(section("room").querySelector("textarea, [data-room-picture-button]")).toBeNull();
      expect(button("Rename")).toBeUndefined();
      const pick = section("room").querySelector<HTMLButtonElement>("[data-who-answers] button");
      if (pick) {
        await act(async () => pick.click());
        expect(document.querySelector('[role="menuitemradio"]:not([aria-disabled="true"])')).toBeNull();
      }
    }
  });

  it("keeps the next group name on the owner's other PC when an earlier save finishes", async () => {
    mock.joined = [owner];
    await open({ joinedId: "j1" });
    let accept!: (response: Response) => void;
    vi.mocked(fetch).mockReturnValueOnce(new Promise((resolve) => { accept = resolve; }));
    await rename("Studio");
    await act(async () => button("Rename").click());
    const name = () => section("room").querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(name(), "Garden");
      name().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => accept(json({ ok: true })));
    expect(changes()).toEqual([{ name: "Studio" }]);
    expect(name().value).toBe("Garden");
    await act(async () => root.render(null));
    await open({ joinedId: "j1" });
    await act(async () => button("Rename").click());
    expect(name().value).toBe("Garden");
    await act(async () => button("Cancel").click());
  });

  it("never resends a refused name just because the owner leaves the field", async () => {
    mock.joined = [owner];
    await open({ joinedId: "j1" }, () => json({ error: "unavailable" }, 503));
    await rename("Studio");
    expect(host.textContent).toContain("Can't reach that group right now.");
    await act(async () => section("room").querySelector("textarea")!.focus());
    expect(changes()).toEqual([{ name: "Studio" }]);
    await act(async () => button("Rename").click());
    expect(section("room").querySelector<HTMLInputElement>('input[aria-label="Name"]')!.value).toBe("Studio");
  });

  it("keeps text typed offline if the group comes back before the field closes", async () => {
    mock.joined = [{ ...owner, link: "offline" }];
    await open({ joinedId: "j1" });
    const box = section("room").querySelector("textarea")!;
    await act(async () => box.focus());
    await type(box, "Offline plan");
    mock.joined = [owner];
    await open({ joinedId: "j1" });
    await act(async () => box.blur());
    expect(calls.filter(({ path }) => path.endsWith("/owner"))).toEqual([]);
    expect(box.value).toBe("Offline plan");
    expect(host.textContent).toContain("Can't reach that group right now.");
  });

  it("keeps refused instructions on reopening without sending them on reconnect", async () => {
    mock.joined = [owner];
    await open({ joinedId: "j1" }, () => json({ error: "unavailable" }, 503));
    const box = section("room").querySelector("textarea")!;
    await act(async () => box.focus());
    await type(box, "Keep this plan");
    await act(async () => box.blur());
    expect(host.textContent).toContain("Can't reach that group right now.");
    expect(changes()).toEqual([{ bulletin: "Keep this plan" }]);
    await act(async () => root.render(null));
    mock.joined = [{ ...owner, link: "offline" }];
    await open({ joinedId: "j1" });
    expect(host.textContent).toContain("Unavailable. Edward is offline.");
    mock.joined = [owner];
    await open({ joinedId: "j1" });
    expect(section("room").querySelector("textarea")!.value).toBe("Keep this plan");
    await act(async () => root.render(null));
    expect(calls.filter(({ path }) => path.endsWith("/owner"))).toHaveLength(1);
  });

  it("keeps only room info and Leave in details, and Leave asks first", async () => {
    mock.joined = [joined];
    await open({ joinedId: "j1" });
    expect(order()).toEqual(["room", "leave"]);
    expect(section("room").textContent).toContain("Studio");
    expect(section("room").querySelector("input, textarea, [data-room-picture-button], [data-group-invite], [data-team-room-code]")).toBeNull();
    await act(async () => button("Leave").click());
    expect(calls).toEqual([]);
    await confirm("Leave");
    expect(calls).toEqual([{ method: "POST", path: "/api/joined/rooms/j1/leave" }]);
  });

  it.each([["takes back the group's open wish for alerts", true], ["keeps alerts chosen before for a rejoin", false]] as const)("Leave %s", async (_name, wished) => {
    mock.joined = [joined];
    setRoomAlerts("joined:j1", true);
    setPhoneAlerts({ wishes: wished ? ["joined:j1"] : [] });
    await open({ joinedId: "j1" }, () => json({ room: { ...joined, status: "left" } }));
    await act(async () => button("Leave").click());
    await confirm("Leave");
    await settle();
    expect([phoneAlerts().wishes, roomAlertsOn()]).toEqual([[], wished ? [] : ["joined:j1"]]);
  });

  it("lists the host and people in People tab, grouped with each person's bots, and Add bot and Remove act on this PC's own", async () => {
    mock.state.bots = [bot("b1", "Scout"), bot("b2", "Ada")];
    mock.joined = [{
      ...joined,
      state: { ...joined.state!, bots: [{ id: "h1", name: "EdBot", color: "blue" }], teamBots: [{ id: "tb-A", name: "Scout", color: "teal", owner: "me" }, { id: "tb-B", name: "Mini", color: "", owner: "p2" }] },
      myBots: [{ id: "tb-A", botId: "b1" }],
    }];
    await openPeople({ joinedId: "j1" });
    expect(memberSequence()).toEqual(["Mina", "tb-A", "Edward", "h1", "Seo-yeon Park", "tb-B"]);
    expect(peopleRoot().textContent).toContain("EdwardHost");
    expect([button("More actions for Mini"), button("More actions for EdBot")]).toEqual([undefined, undefined]);
    expect(button("More actions for Seo-yeon Park")).toBeUndefined();
    await clickBotRemove("Scout");
    expect(calls).not.toContainEqual({ method: "DELETE", path: "/api/joined/rooms/j1/bots/tb-A" });
    await confirm("Remove");
    expect(calls).toContainEqual({ method: "DELETE", path: "/api/joined/rooms/j1/bots/tb-A" });
    const scrolled: Element[] = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) { scrolled.push(this); });
    await act(async () => host.querySelector<HTMLButtonElement>("[data-add-my-bot]")!.click());
    const picks = [...peopleRoot().querySelectorAll<HTMLButtonElement>('[role="checkbox"]')];
    expect(scrolled).toHaveLength(1);
    expect(scrolled[0]!.contains(picks[0]!)).toBe(true);
    expect(scrolled[0]!.contains(host.querySelector("[data-add-my-bot]"))).toBe(false);
    expect(picks.map((each) => each.textContent)).toEqual(["Ada"]);
    await act(async () => picks[0]!.click());
    expect(calls).not.toContainEqual({ method: "POST", path: "/api/joined/rooms/j1/bots" });
    await act(async () => host.querySelector<HTMLButtonElement>("[data-confirm-add-bots]")!.click());
    await settle();
    expect(calls.filter((call) => call.method === "POST" && call.path === "/api/joined/rooms/j1/bots")).toHaveLength(1);
    expect(peopleRoot().querySelector('[role="checkbox"]')).toBeNull();
  });

  it("leaves a synced member out of Add bot on the owner's other PC", async () => {
    mock.state.bots = [bot("b1", "Scout"), bot("b2", "Ada")];
    mock.joined = [{ ...joined, me: { id: "me", name: "Edward", host: true }, syncedBotIds: ["b1"],
      state: { ...joined.state!, hostSeats: ["me"], bots: [{ id: "home", name: "Scout", color: "blue" }], teamBots: [] } }];
    await openPeople({ joinedId: "j1" });
    await act(async () => host.querySelector<HTMLButtonElement>("[data-add-my-bot]")!.click());
    const picks = [...peopleRoot().querySelectorAll('[role="checkbox"]')];
    expect(picks.map((each) => each.textContent)).toEqual(["Ada"]);
  });

  it("sends each picked bot once and keeps only a failed one picked to try again", async () => {
    mock.state.bots = [bot("b1", "Mina"), bot("b2", "Ada")];
    mock.joined = [{ ...joined, state: { ...joined.state!, teamBots: [] } }];
    await openPeople({ joinedId: "j1" });
    const sent: string[] = [];
    let finish!: (value: Response) => void;
    const first = new Promise<Response>((resolve) => { finish = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (path !== "/api/joined/rooms/j1/bots" || init?.method !== "POST") return json({});
      sent.push(JSON.parse(String(init.body)).botId);
      if (sent.length === 1) return first;
      if (sent.length === 2) return json({ error: "relay down" }, 502);
      return json({ bot: { id: "tb-B" } });
    }));
    await act(async () => host.querySelector<HTMLButtonElement>("[data-add-my-bot]")!.click());
    for (const name of ["Mina", "Ada"]) await act(async () => [...peopleRoot().querySelectorAll<HTMLButtonElement>('[role="checkbox"]')].find((each) => each.textContent === name)!.click());
    const confirmAdd = () => host.querySelector<HTMLButtonElement>("[data-confirm-add-bots]");
    await act(async () => {
      confirmAdd()!.click();
      confirmAdd()!.click();
    });
    expect(confirmAdd()!.disabled).toBe(true);
    expect(sent).toEqual(["b1"]);
    await act(async () => finish(json({ bot: { id: "tb-A" } })));
    await settle();
    expect(sent).toEqual(["b1", "b2"]);
    expect(peopleRoot().querySelector('[role="alert"]')).not.toBeNull();
    expect([...peopleRoot().querySelectorAll('[role="checkbox"][aria-checked="true"]')].map((each) => each.textContent)).toEqual(["Ada"]);
    await act(async () => confirmAdd()!.click());
    await settle();
    expect(sent).toEqual(["b1", "b2", "b2"]);
    expect(confirmAdd()).toBeNull();
    expect(peopleRoot().querySelector('[role="alert"]')).toBeNull();
  });

  const joinedBots = {
    ...joined.state!, workers: [], hostSeats: ["me"], bots: [{ id: "h1", name: "Rover", color: "blue", shared: true }],
    teamBots: [{ id: "tb-A", name: "Scout", color: "teal", owner: "me" }, { id: "tb-B", name: "Nova", color: "pink", owner: "p2" }],
  };
  const shareRow = async (name: string) => (await openPersonMenu(name)).querySelector<HTMLButtonElement>('[data-menu-action="share"]');

  it("shares the bot this PC brought to a joined group, and no one else's", async () => {
    mock.joined = [{ ...joined, state: { ...joinedBots, hostSeats: [] }, myBots: [{ id: "tb-A", botId: "b1" }] }];
    await openPeople({ joinedId: "j1" }, () => json({ shared: true }));
    for (const other of ["Nova", "Rover"]) expect(button(`More actions for ${other}`)).toBeUndefined();
    const row = await shareRow("Scout");
    expect(row!.getAttribute("aria-checked")).toBe("false");
    await act(async () => row!.click());
    await confirm("Share");
    await settle();
    expect(calls).toContainEqual({ method: "POST", path: "/api/joined/rooms/j1/bots/tb-A/share" });
  });

  it("shares the host's bots from the owner's other PC, and turns one off in one tap", async () => {
    mock.joined = [{ ...joined, me: { ...joined.me, host: true }, state: joinedBots, myBots: [] }];
    await openPeople({ joinedId: "j1" }, () => json({ shared: true }));
    expect(await shareRow("Nova")).toBeNull();
    const row = await shareRow("Rover");
    expect(row!.getAttribute("aria-checked")).toBe("true");
    await act(async () => row!.click());
    await settle();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(calls).toContainEqual({ method: "POST", path: "/api/joined/rooms/j1/bots/h1/share" });
  });

  it("switches a teammate's own bot on and off in a group on an older host", async () => {
    const olderHost = (shared?: boolean) => [{ ...joined, works: ["host"], state: { ...joinedBots, workers: undefined, teamBots: joinedBots.teamBots.map((bot) => bot.id === "tb-A" ? { ...bot, shared } : bot) }, myBots: [{ id: "tb-A", botId: "b1" }] }];
    mock.joined = olderHost();
    await openPeople({ joinedId: "j1" }, () => json({ shared: true }));
    expect(button("More actions for Rover")).toBeUndefined();
    await act(async () => (await shareRow("Scout"))!.click());
    await confirm("Share");
    await settle();
    expect(calls).toContainEqual({ method: "POST", path: "/api/joined/rooms/j1/bots/tb-A/share" });
    mock.joined = olderHost(true);
    await openPeople({ joinedId: "j1" }, () => json({ shared: false }));
    const row = await shareRow("Scout");
    expect(row!.getAttribute("aria-checked")).toBe("true");
    await act(async () => row!.click());
    await settle();
    expect(calls.filter(({ path }) => path.endsWith("/share"))).toHaveLength(2);
  });

  it("shows no share row on the owner's other PC while the host is older", async () => {
    mock.joined = [{ ...joined, me: { ...joined.me, host: true }, state: { ...joinedBots, workers: undefined }, myBots: [{ id: "tb-A", botId: "b1" }] }];
    await openPeople({ joinedId: "j1" }, () => json({}));
    expect(await shareRow("Scout")).toBeNull();
  });

  it("keeps Leave open with an error when this PC can't leave", async () => {
    mock.joined = [joined];
    await open({ joinedId: "j1" }, (path) => path.endsWith("/leave") ? json({ error: "relay down" }, 500) : json({}));
    await act(async () => button("Leave").click());
    await confirm("Leave");
    await settle();
    const dialog = document.querySelector('[role="dialog"], [role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.querySelector('[role="alert"]')!.textContent).toBe("Wink couldn't finish that. Try again.");
  });

  it.each([
    ["en", "Someone in this group already has that name."],
    ["ko", "이 그룹에 같은 이름이 이미 있어요."],
  ] as const)("says why a bot add was refused and clears it on the next add (%s)", async (locale, taken) => {
    mock.state.bots = [bot("b1", "Mina"), bot("b2", "Ada")];
    mock.joined = [{ ...joined, state: { ...joined.state!, teamBots: [] } }];
    let refuse = true;
    await openPeople({ joinedId: "j1" }, (path, method) => method === "POST" && path.endsWith("/bots")
      ? (refuse ? json({ error: "someone in this room already has that name" }, 409) : json({ bot: { id: "tb-A" } }))
      : json({}), locale);
    const add = () => act(async () => host.querySelector<HTMLButtonElement>("[data-add-my-bot]")!.click());
    const pickBot = (name: string) => act(async () => [...peopleRoot().querySelectorAll<HTMLButtonElement>('[role="checkbox"]')].find((each) => each.textContent === name)!.click());
    const confirmAdd = () => act(async () => host.querySelector<HTMLButtonElement>("[data-confirm-add-bots]")!.click());
    await add();
    await pickBot("Mina");
    await confirmAdd();
    await settle();
    expect(peopleRoot().querySelector('[role="alert"]')!.textContent).toBe(taken);
    refuse = false;
    await pickBot("Ada");
    await confirmAdd();
    await settle();
    expect(peopleRoot().querySelector('[role="alert"]')).toBeNull();
  });

  it("lets the owner on another of their PCs invite, remove a teammate and take out a teammate's bot", async () => {
    mock.state.bots = [bot("b1", "Scout")];
    mock.joined = [{ ...joined, me: { id: "me", name: "Edward", host: true }, state: { ...joined.state!, people: [{ id: "p2", name: "Seo-yeon Park" }], hostSeats: ["me"], bots: [{ id: "h1", name: "EdBot", color: "blue" }], teamBots: [{ id: "tb-A", name: "Scout", color: "teal", owner: "me" }, { id: "tb-B", name: "Mini", color: "", owner: "p2" }] }, myBots: [{ id: "tb-A", botId: "b1" }] }];
    await openPeople({ joinedId: "j1" }, (path) => (path.endsWith("/invites") ? json({ code: CODE }) : json({ removed: true })));
    await clickBotRemove("EdBot");
    expect(calls).not.toContainEqual({ method: "DELETE", path: "/api/joined/rooms/j1/bots/h1" });
    await confirm("Remove");
    expect(calls).toContainEqual({ method: "DELETE", path: "/api/joined/rooms/j1/bots/h1" });
    await act(async () => host.querySelector<HTMLButtonElement>("[data-group-invite]")!.click());
    await settle();
    expect(calls).toContainEqual({ method: "POST", path: "/api/joined/rooms/j1/invites" });
    expect(peopleRoot().querySelector("[data-team-room-code]")!.textContent).toContain(CODE);
    await clickBotRemove("Mini");
    expect(calls).not.toContainEqual({ method: "DELETE", path: "/api/joined/rooms/j1/bots/tb-B" });
    await confirm("Remove");
    expect(calls).toContainEqual({ method: "DELETE", path: "/api/joined/rooms/j1/bots/tb-B" });
    await act(async () => button("More actions for Seo-yeon Park").click());
    await act(async () => document.querySelector<HTMLButtonElement>('[role="menu"]:not([data-closing]) [data-menu-action="remove"]')!.click());
    expect(calls).not.toContainEqual({ method: "DELETE", path: "/api/joined/rooms/j1/people/p2" });
    await confirm("Remove");
    await settle();
    expect(calls).toContainEqual({ method: "DELETE", path: "/api/joined/rooms/j1/people/p2" });
    expect(peopleRoot().querySelector("[data-team-room-code]")).toBeNull();
    expect(peopleRoot().querySelector('[role="status"]')!.textContent).toBe("The group code changed. Send the new one to your team.");
  });

  it("gives the owner Invite on another of their PCs in Group details before anyone has joined", async () => {
    mock.joined = [{ ...joined, me: { id: "me", name: "Edward", host: true }, state: { ...joined.state!, people: [], hostSeats: ["me"], teamBots: [] } }];
    await open({ joinedId: "j1" }, () => json({ code: CODE }));
    await act(async () => host.querySelector<HTMLButtonElement>("[data-group-invite]")!.click());
    await settle();
    expect(section("room").querySelector("[data-team-room-code]")!.textContent).toContain(CODE);
  });

  it("puts the host's bots directly under the host row when this PC is one of the host's", async () => {
    mock.state.bots = [bot("b1", "Scout")];
    mock.joined = [{ ...joined, me: { id: "me", name: "Edward", host: true }, state: { ...joined.state!, people: [{ id: "p2", name: "Seo-yeon Park" }], hostSeats: ["me"], bots: [{ id: "h1", name: "EdBot", color: "blue" }], teamBots: [{ id: "tb-A", name: "Scout", color: "teal", owner: "me" }, { id: "tb-B", name: "Mini", color: "", owner: "p2" }] }, myBots: [{ id: "tb-A", botId: "b1" }] }];
    await openPeople({ joinedId: "j1" });
    expect(memberSequence()).toEqual(["Edward", "h1", "tb-A", "Seo-yeon Park", "tb-B"]);
    expect(peopleRoot().querySelector("[data-add-my-bot]")).not.toBeNull();
    expect(peopleRoot().querySelector("[data-roster-fold], [data-roster-tray]")).toBeNull();
  });

  it("holds joined rows still under the pointer while a name changes", async () => {
    const view = (name: string): JoinedView => ({ ...joined, state: { ...joined.state!, people: [...joined.state!.people, { id: "p3", name }], teamBots: [] } });
    mock.joined = [view("Zoe")];
    await openPeople({ joinedId: "j1" });
    await point(peopleRoot().querySelector('ul[aria-label="Members"] > li:last-child')!, "pointerover");
    mock.joined = [view("Ada")];
    await openPeople({ joinedId: "j1" });
    expect(personNames()).toEqual(["Mina", "Edward", "Seo-yeon Park", "Ada"]);
    await point(peopleRoot().querySelector('ul[aria-label="Members"]')!, "pointerout");
    expect(personNames()).toEqual(["Mina", "Edward", "Ada", "Seo-yeon Park"]);
  });
});

describe("a new bot group's folder", () => {
  afterEach(() => void Reflect.deleteProperty(window, "ogb"));

  it("offers Choose before the first turn when no folder is set", async () => {
    Object.defineProperty(window, "ogb", { configurable: true, writable: true, value: { pickFolder: vi.fn(async () => "D:\\work") } });
    mock.state.bots = [bot("b1", "Wink")];
    await open({ group: { ...group, memberIds: ["b1"] } });
    const row = section("room").querySelector("[data-room-folder]");
    expect(row?.textContent).toBe("Folder Choose…");
    await act(async () => row!.querySelector("button")!.click());
    await settle();
    expect(calls).toContainEqual({ method: "PATCH", path: "/api/groups/group-1" });
  });
});

describe("every bot Remove in People tab", () => {
  const hostRoom = (): Group => ({
    ...shared([{ id: "p1", name: "JJ" }]),
    room: { name: "Channel", joins: [], people: [{ id: "p1", name: "JJ" }], hostSeats: ["seat"], teamBots: [{ id: "tb-A", name: "Pokey", color: "teal", owner: "p1" }, { id: "tb-C", name: "Cy", color: "", owner: "gone" }, { id: "tb-D", name: "Di", color: "", owner: "seat" }] },
  });
  const joinedView = (people: Array<{ id: string; name: string }>): JoinedView => ({
    roomId: "j1", status: "joined", link: null, me: { id: "me", name: "Mina" },
    state: { roomName: "Studio", host: "Edward", people, bots: [{ id: "h1", name: "EdBot", color: "blue" }], teamBots: [{ id: "tb-A", name: "Scout", color: "teal", owner: "me" }, { id: "tb-B", name: "Mini", color: "", owner: "p2" }] },
    myBots: [{ id: "tb-A", botId: "b1" }],
  });
  const fixtures: Array<[string, () => Promise<void>]> = [
    ["the host", () => openPeople({ group: hostRoom() }, (_path, method) => json(method === "DELETE" ? { ok: true } : { code: "old-code" }))],
    ["a joined PC with teammates", async () => {
      mock.joined = [joinedView([{ id: "me", name: "Mina" }, { id: "p2", name: "Seo-yeon Park" }])];
      await openPeople({ joinedId: "j1" });
    }],
    ["a joined host seat alone", async () => {
      mock.joined = [{ ...joinedView([]), me: { id: "me", name: "Edward", host: true }, state: { ...joinedView([]).state!, hostSeats: ["me"] } }];
      await openPeople({ joinedId: "j1" });
    }],
  ];
  const removes = () => [...host.querySelectorAll<HTMLButtonElement>("[data-room-bot] [data-member-more]")];
  const changes = () => [...calls.filter((call) => call.method !== "GET"), ...mock.dispatched.filter((action) => action.type === "patchGroup" || action.type === "removeGroupBot")];
  const ways: Array<[string, () => Promise<void>]> = [
    ["Cancel", () => act(async () => button("Cancel").click())],
    ["Escape", () => act(async () => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })))],
    ["the backdrop", () => act(async () => {
      const backdrop = document.querySelector('[role="dialog"]')!.parentElement!;
      backdrop.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    })],
  ];

  it.each(fixtures)("asks in the same dialog on every row for %s, and Cancel, Escape and the backdrop keep the bot", async (_who, show) => {
    reducedMotion();
    mock.state.bots = [bot("b1", "Scout"), bot("b2", "Wink")];
    await show();
    const labels = removes().map((each) => each.getAttribute("aria-label"));
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) {
      for (const [, dismiss] of ways) {
        const before = changes().length;
        await act(async () => button(label!).click());
        await act(async () => document.querySelector<HTMLButtonElement>('[role="menu"]:not([data-closing]) [data-menu-action="remove"]')!.click());
        const dialog = document.querySelector('[role="dialog"]');
        expect(dialog, label!).not.toBeNull();
        const name = label!.replace(/^More actions for /, "");
        expect(dialog!.querySelector("h2")!.textContent).toBe(`Remove ${name}?`);
        expect(dialog!.querySelector("p")!.textContent).toBe("The bot stays in your list. Add it back anytime with Add bot.");
        await dismiss();
        await settle();
        expect(document.querySelector('[role="dialog"]')).toBeNull();
        expect(changes()).toHaveLength(before);
      }
    }
  });

  it.each(["en", "ko"] as const)("shows a teammate's bot the very dialog your own bot gets (%s)", async (locale) => {
    reducedMotion();
    mock.state.bots = [bot("b2", "Wink")];
    await openPeople({ group: { ...hostRoom(), memberIds: ["b2"] } }, () => json({ code: "old-code" }), locale);
    const look = async (row: string, name: string) => {
      await act(async () => host.querySelector<HTMLButtonElement>(`${row} [data-member-more]`)!.click());
      await act(async () => document.querySelector<HTMLButtonElement>('[role="menu"]:not([data-closing]) [data-menu-action="remove"]')!.click());
      const dialog = document.querySelector('[role="dialog"]')!.parentElement!;
      const html = dialog.outerHTML.replaceAll(name, "NAME").replace(/id="[^"]*"/g, "").replace(/aria-(labelledby|describedby)="[^"]*"/g, "");
      await act(async () => button(locale === "en" ? "Cancel" : dialog.querySelector("button")!.textContent!).click());
      await settle();
      return html;
    };
    const own = await look('[data-room-bot="b2"]', "Wink");
    const teammate = await look('[data-room-bot="tb-A"]', "Pokey");
    expect(own).toContain(locale === "en" ? "Remove NAME?" : "NAME 님을 내보낼까요?");
    expect(teammate).toBe(own);
  });

  it.each([
    ["the host", "[data-room-add-bot]", () => openPeople({ group: hostRoom() })],
    ["a joined PC", "[data-add-my-bot]", async () => {
      mock.joined = [joinedView([{ id: "me", name: "Mina" }, { id: "p2", name: "Seo-yeon Park" }])];
      await openPeople({ joinedId: "j1" });
    }],
  ] as const)("keeps Add bot at full text contrast in the Members header for %s", async (_who, add, show) => {
    mock.state.bots = [bot("b1", "Wink")];
    await show();
    expect(peopleRoot().querySelector(`.verify-watch-bar ${add}`)!.classList.contains("text-ink")).toBe(true);
  });
});

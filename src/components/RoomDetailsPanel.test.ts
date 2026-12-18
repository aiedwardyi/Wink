// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useSearchFindSeed } from "@/lib/chat-find";
import { PHONE_QUERY } from "@/lib/phone-swipe";
import type { JoinedView } from "@/lib/team-rooms";
import { bulletinSaved } from "@/lib/room-bulletin";
import * as usageStats from "@/lib/usage-stats";
import { setSaveStatus } from "@/state/description-save-status";
import type { Action, Bot, Group, InstanceInfo } from "@/state/store";

const mock = vi.hoisted(() => ({
  // SAFETY: the panel reads only bots, instances and the profile name from state.
  state: { bots: [] as Bot[], instances: [] as InstanceInfo[], config: { profile: { name: "Edward" } } },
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
}));

import { I18nProvider } from "@/lib/i18n";
import { RoomDetailsPanel } from "./RoomDetailsPanel";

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
const button = (label: string) => [...document.querySelectorAll("button")].find((each) => each.textContent === label || each.getAttribute("aria-label") === label)!;
const order = () => [...host.querySelectorAll("[data-room-details-section]")].map((each) => each.getAttribute("data-room-details-section"));
const headings = () => [...host.querySelectorAll("h3")].map((each) => each.textContent);
const removeButtons = () => [...host.querySelectorAll<HTMLButtonElement>("[data-room-bot] button")];
const lists = () => [...section("people").querySelectorAll("ul[aria-label]")].map((each) => each.getAttribute("aria-label"));
const listed = (label: string) => [...section("people").querySelectorAll(`ul[aria-label="${label}"] > li`)].map((each) => each.getAttribute("data-room-team-bot") ?? each.getAttribute("data-room-bot") ?? each.textContent);
const rowNames = () => [...section("people").querySelectorAll('ul[aria-label="People"] > li:not([data-roster-strays])')].flatMap((each) => each.querySelector(".truncate")?.textContent ?? []);
const point = (target: Element, type: "pointerover" | "pointerout") => act(async () => target.dispatchEvent(new PointerEvent(type, { bubbles: true, relatedTarget: type === "pointerout" ? document.body : null })));
const reducedMotion = () => vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(prefers-reduced-motion: reduce)", media: query, addEventListener() {}, removeEventListener() {} }));
const bulletins = () => mock.dispatched.flatMap((action) => action.type === "patchGroup" && "bulletin" in action.patch ? [action.patch.bulletin] : []);
const type = (box: HTMLTextAreaElement, text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(box, text);
  box.dispatchEvent(new Event("input", { bubbles: true }));
});
const confirm = (label: string) => act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button, [role="alertdialog"] button')].filter((each) => each.textContent === label).at(-1)!.click());

async function open(props: { group?: Group; joinedId?: string }, answer: (path: string, method: string) => Response = () => json({}), locale: "en" | "ko" = "en") {
  localStorage.setItem("omb-locale", locale);
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", path });
    return answer(path, init?.method ?? "GET");
  }));
  await act(async () => root.render(createElement(I18nProvider, null, createElement(RoomDetailsPanel, props))));
  await settle();
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  calls = [];
  mock.dispatched.length = 0;
  mock.state.bots = [];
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
    ["en", "Group details", "People (2) · Bots (1)", "Add instructions for every bot…", "+ Add bot"],
    ["ko", "그룹 세부 정보", "참여자 (2) · 봇 (1)", "모든 봇에게 줄 지침 추가…", "+ 봇 추가"],
  ] as const)("reads top down like group info in %s: room, then people with their bots", async (locale, title, people, placeholder, addBot) => {
    mock.state.bots = [bot("b1", "Wink"), bot("b2", "Ada")];
    await open({ group: shared([{ id: "p1", name: "Mina" }]) }, () => json({ code: "old-code" }), locale);
    expect(host.querySelector("aside[data-room-details]")!.textContent).toContain(title);
    expect(order()).toEqual(["room", "people"]);
    expect(headings()).toEqual([people]);
    const instructions = section("room").querySelector("textarea")!;
    expect(instructions.placeholder).toBe(placeholder);
    expect(instructions.getAttribute("rows")).toBe("1");
    expect(section("room").querySelector('[role="switch"]')).not.toBeNull();
    expect(host.querySelector("[data-room-add-bot]")!.textContent).toBe(addBot);
  });

  it("opens on a bot-to-bot channel with only its instructions", async () => {
    await open({ group: { ...group, dm: true, memberIds: ["b1", "b2"] } });
    expect(order()).toEqual(["room"]);
    expect(section("room").querySelector("textarea")).not.toBeNull();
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
    expect(section("room").querySelector("input")).toBeNull();
    await act(async () => button("Rename").click());
    const name = section("room").querySelector<HTMLInputElement>("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(name, "Studio");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => name.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(mock.dispatched).toContainEqual({ type: "patchGroup", groupId: "group-1", patch: { name: "Studio" } });
    expect(section("room").querySelector("input")).toBeNull();
  });

  it.each([
    ["Save name", ["Studio"]],
    ["Cancel", []],
  ])("%s beside the name input decides the rename, not the blur its press causes", async (label, saved) => {
    await open({ group: { ...group, name: "Channel" } });
    await act(async () => button("Rename").click());
    const name = section("room").querySelector<HTMLInputElement>("input")!;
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
    expect(section("room").querySelector("input")).toBeNull();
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
});

describe("Bots", () => {
  it("lists only the bots in the room, and Add bot opens the picker with every bot", async () => {
    mock.state.bots = [bot("b1", "Wink"), bot("b2", "research Desk v2 / Seoul HQ"), bot("b3", "Ada")];
    await open({ group: { ...group, memberIds: ["b1", "b3"] } });
    expect([...section("bots").querySelectorAll("[data-room-bot]")].map((row) => row.getAttribute("data-room-bot"))).toEqual(["b1", "b3"]);
    expect(section("bots").querySelector('[role="switch"], [role="checkbox"]')).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-room-add-bot]")!.click());
    const picks = [...section("bots").querySelectorAll<HTMLButtonElement>('[role="checkbox"]')];
    expect(picks.map((each) => [each.textContent, each.getAttribute("aria-checked")])).toEqual([["Wink", "true"], ["research Desk v2 / Seoul HQ", "false"], ["Ada", "true"]]);
    expect(picks[0]!.disabled).toBe(true);
    await act(async () => picks[1]!.click());
    expect(picks[1]!.getAttribute("aria-checked")).toBe("true");
    expect(mock.dispatched.filter((action) => action.type === "patchGroup")).toEqual([]);
    await act(async () => host.querySelector<HTMLButtonElement>("[data-confirm-add-bots]")!.click());
    expect(mock.dispatched.filter((action) => action.type === "patchGroup")).toEqual([{ type: "patchGroup", groupId: "group-1", patch: { memberIds: ["b1", "b3", "b2"] } }]);
    expect(section("bots").querySelector('[role="checkbox"]')).toBeNull();
    await act(async () => removeButtons()[1]!.click());
    await confirm("Remove");
    expect(mock.dispatched).toContainEqual({ type: "patchGroup", groupId: "group-1", patch: { memberIds: ["b1"] } });
  });

  it("adds nothing on Cancel and nothing twice on a double tap of Add", async () => {
    mock.state.bots = [bot("b1", "Wink"), bot("b2", "Ada"), bot("b3", "Mira")];
    await open({ group: { ...group, memberIds: ["b1"] } });
    const addBot = () => act(async () => host.querySelector<HTMLButtonElement>("[data-room-add-bot]")!.click());
    const pick = (name: string) => act(async () => [...section("bots").querySelectorAll<HTMLButtonElement>('[role="checkbox"]')].find((each) => each.textContent === name)!.click());
    const confirmAdd = () => host.querySelector<HTMLButtonElement>("[data-confirm-add-bots]")!;
    await addBot();
    expect(confirmAdd().disabled).toBe(true);
    await pick("Ada");
    await act(async () => button("Cancel").click());
    expect(section("bots").querySelector('[role="checkbox"]')).toBeNull();
    await addBot();
    expect([...section("bots").querySelectorAll('[role="checkbox"]')].map((each) => each.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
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
    await open({ group: { ...group, memberIds: ["b1", "b2"] } });
    const removals = () => mock.dispatched.filter((action) => action.type === "patchGroup");
    await act(async () => button("Remove Ada").click());
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain("Remove Ada?");
    expect(removals()).toEqual([]);
    await act(async () => button("Cancel").click());
    expect(removals()).toEqual([]);
    await act(async () => button("Remove Ada").click());
    await confirm("Remove");
    expect(removals()).toEqual([{ type: "patchGroup", groupId: "group-1", patch: { memberIds: ["b1"] } }]);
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
    await open({ group: { ...group, memberIds: ["b1", "b2"] } });
    const labels = removeButtons().map((each) => each.getAttribute("aria-label"));
    expect(new Set(labels).size).toBe(2);
    expect(labels[0]).toContain("Codex Pro");
  });

  it("closes the open Add bot list on the first Escape and the panel on the next", async () => {
    mock.state.bots = [bot("b1", "Wink"), bot("b2", "Ada")];
    await open({ group: { ...group, memberIds: ["b1"] } });
    const addBot = host.querySelector<HTMLButtonElement>("[data-room-add-bot]")!;
    await act(async () => addBot.click());
    const escape = () => act(async () => void addBot.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    await escape();
    expect(section("bots").querySelector('[role="checkbox"]')).toBeNull();
    expect(mock.dispatched.filter((action) => action.type === "toggleSettings")).toEqual([]);
    await escape();
    expect(mock.dispatched.filter((action) => action.type === "toggleSettings")).toEqual([{ type: "toggleSettings", open: false }]);
  });

  it("shows each bot's current model under its name, in the room list and the Add bot picker", async () => {
    const withModel = { ...bot("b1", "Wink"), modelSelection: { instanceId: "codex-1", model: "codex-pro" } };
    const noEngine = { ...bot("b2", "Ada"), modelSelection: { instanceId: "gone", model: "x" } };
    mock.state.bots = [withModel, noEngine];
    mock.state.instances = [{
      instanceId: "codex-1", driverKind: "codex", displayName: "Codex", snapshot: { state: "available", authenticated: true },
      models: { default: "codex-default", options: [{ id: "codex-default", label: "Codex Default" }, { id: "codex-pro", label: "Codex Pro" }] },
    }];
    await open({ group: { ...group, memberIds: ["b1", "b2"] } });
    const line = (row: Element | null) => row?.querySelector("[data-bot-model-line]")?.textContent ?? null;
    expect(line(section("bots").querySelector('[data-room-bot="b1"]'))).toBe("Codex Pro");
    expect(line(section("bots").querySelector('[data-room-bot="b2"]'))).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-room-add-bot]")!.click());
    const picks = [...section("bots").querySelectorAll('[role="checkbox"]')];
    expect(picks.map(line)).toEqual(["Codex Pro", null]);
  });

  it.each([[false, "smooth"], [true, "instant"]] as const)("Add bot scrolls the opened picker into view, reduced motion %s", async (reduced, behavior) => {
    mock.state.bots = [bot("b1", "Wink"), bot("b2", "Ada")];
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: reduced && query.includes("reduced-motion"), addEventListener() {}, removeEventListener() {} }));
    await open({ group: { ...group, memberIds: ["b1"] } });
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

  it.each([[[], false], [["b1"], true]] as const)("says who answers only once a bot is in: %j", async (memberIds, told) => {
    mock.state.bots = [bot("b1", "Wink")];
    await open({ group: { ...group, memberIds: [...memberIds] } });
    expect(section("bots").textContent!.includes("Everyone responds")).toBe(told);
  });

  it.each(["shared", "plain"] as const)("takes the last bot out of a %s group", async (kind) => {
    mock.state.bots = [bot("b1", "Wink")];
    await open({ group: kind === "shared" ? shared([]) : { ...group, memberIds: ["b1"] } }, () => json({ roomId: "r1", code: CODE, carried: 0, group: shared([]) }));
    const toggle = removeButtons()[0]!;
    expect(toggle.getAttribute("aria-label")).toBe("Remove Wink");
    expect(toggle.disabled).toBe(false);
    expect(section("bots").textContent!.includes("A group needs at least one bot.")).toBe(false);
    await act(async () => toggle.click());
    await confirm("Remove");
    expect(mock.dispatched.filter((action) => action.type === "patchGroup")).toEqual([{ type: "patchGroup", groupId: "group-1", patch: { memberIds: [] } }]);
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
    await open({ group: { ...group, memberIds: [existing.id], section: "Work" } }, () => json({ bot: created }, 201), locale);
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

describe("People", () => {
  it("shows a shared group's code and people at once, and Remove asks first and takes a fresh code", async () => {
    let code = CODE;
    await open({ group: shared([{ id: "p1", name: "Seo-yeon Park" }]) }, (_path, method) => {
      if (method === "DELETE") {
        code = CODE.replace("inv_r1", "inv_r2");
        return json({ ok: true });
      }
      return json({ roomId: "r1", code, carried: 0, group: shared([]) });
    });
    expect(section("people").querySelector("[data-team-room-code]")!.textContent).toContain(CODE);
    expect(section("people").textContent).toContain("Seo-yeon Park");
    expect(section("people").textContent).toContain("Edward");
    await act(async () => button("Remove Seo-yeon Park").click());
    await act(async () => button("Cancel").click());
    expect(calls).toHaveLength(1);
    await act(async () => button("Remove Seo-yeon Park").click());
    await confirm("Remove");
    await settle();
    expect(calls).toEqual([
      { method: "POST", path: "/api/groups/group-1/share" },
      { method: "DELETE", path: "/api/rooms/r1/people/p1" },
      { method: "POST", path: "/api/groups/group-1/share" },
    ]);
    expect(section("people").querySelector("[data-team-room-code]")!.textContent).toContain("inv_r2");
  });

  it("takes a people-only room's code from its own invite route and refreshes it after Remove", async () => {
    let removed = false;
    const room = shared([{ id: "mina", name: "Mina" }], []);
    await open({ group: room }, (_path, method) => {
      if (method === "DELETE") {
        removed = true;
        return json({ ok: true });
      }
      return json({ code: removed ? "fresh-code" : "old-code" });
    });
    expect(section("people").querySelector("[data-team-room-code]")!.textContent).toContain("old-code");
    await act(async () => button("Remove Mina").click());
    await confirm("Remove");
    await settle();
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(["POST /api/rooms/r1/invites", "DELETE /api/rooms/r1/people/mina", "POST /api/rooms/r1/invites"]);
    expect(section("people").querySelector("[data-team-room-code]")!.textContent).toContain("fresh-code");
  });

  it.each([[[]], [["b1"]]] as const)("lists a removed teammate under the people and lets them back in (bots %j)", async (memberIds) => {
    const room = { ...shared([{ id: "p1", name: "Mina" }], [...memberIds]), room: { name: "Channel", people: [{ id: "p1", name: "Mina" }], joins: [], removed: [{ id: "p2", name: "Joon" }] } } as Group;
    await open({ group: room }, (path) => json(path.endsWith("/back") ? { ok: true } : { code: "old-code", roomId: "r1", carried: 0, group: room }));
    expect(section("people").querySelector("[data-room-removed]")!.textContent).toContain("Joon");
    await act(async () => button("Let Joon back in").click());
    await settle();
    expect(calls.map((call) => `${call.method} ${call.path}`)).toContain("POST /api/rooms/r1/people/p2/back");
    expect(mock.dispatched).toContainEqual({ type: "groupPatched", group: { id: "group-1", room: { ...room.room, removed: [] } } });
  });

  it.each([false, true])("says the code changed on Remove, and lists only a barred PC under Let back in (barred %s)", async (barred) => {
    const room = shared([{ id: "mina", name: "Mina" }], []);
    await open({ group: room }, (_path, method) => json(method === "DELETE" ? { ok: true, codeChanged: true, ...(barred && { barred }) } : { code: "old-code" }));
    expect(section("people").querySelector('[role="status"]')).toBeNull();
    await act(async () => button("Remove Mina").click());
    await confirm("Remove");
    await settle();
    expect(mock.dispatched).toContainEqual({ type: "groupPatched", group: { id: "group-1", room: { ...room.room, people: [], removed: barred ? [{ id: "mina", name: "Mina" }] : [] } } });
    expect(section("people").querySelector('[role="status"]')?.textContent).toBe("The group code changed. Send the new one to your team.");
  });

  it.each(["en", "ko"] as const)("gives the host one Can make bots work switch per person, off for a new joiner (%s)", async (locale) => {
    const joon = { id: "joon", name: "Joon", works: true };
    const room = shared([{ id: "mina", name: "Mina" }, joon], []);
    await open({ group: room }, (path) => json(path.endsWith("/works") ? { ok: true } : { code: "old-code" }), locale);
    const switches = [...section("people").querySelectorAll<HTMLButtonElement>('[role="switch"]')];
    const named = locale === "en" ? ["Joon can make bots work", "Mina can make bots work"] : ["Joon 님이 봇에게 일 시키기", "Mina 님이 봇에게 일 시키기"];
    expect(switches.map((each) => [each.getAttribute("aria-label"), each.getAttribute("aria-checked")])).toEqual([[named[0], "true"], [named[1], "false"]]);
    expect(section("people").textContent).toContain(locale === "en" ? "Can make bots work" : "봇에게 일 시키기");
    await act(async () => switches[1]!.click());
    await settle();
    expect(calls).toContainEqual({ method: "POST", path: "/api/rooms/r1/people/mina/works" });
    expect(mock.dispatched).toContainEqual({ type: "groupPatched", group: { id: "group-1", room: { ...room.room, people: [{ id: "mina", name: "Mina", works: true }, joon] } } });
  });

  it("turns a switch back off when the server refuses it", async () => {
    const room = shared([{ id: "mina", name: "Mina" }], []);
    await open({ group: room }, (path) => (path.endsWith("/works") ? json({ error: "nope" }, 500) : json({ code: "old-code" })));
    await act(async () => section("people").querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    await settle();
    expect(mock.dispatched.at(-1)).toEqual({ type: "groupPatched", group: { id: "group-1", room: { ...room.room, people: [{ id: "mina", name: "Mina", works: false }] } } });
    expect(section("people").querySelector('[role="alert"]')).not.toBeNull();
  });

  it("turns Phone Access on from Invite in one tap and shows the code, asking only after a tap", async () => {
    let on = false;
    await open({ group: shared([{ id: "p1", name: "Mina" }], []) }, (path, method) => {
      if (path === "/api/phone-relay" && method === "PUT") return (on = true), json({ enabled: true });
      return on ? json({ code: CODE }) : json({ error: "phone access is off" }, 409);
    });
    expect(calls).toHaveLength(1);
    expect(document.querySelector('[role="dialog"], [role="alertdialog"]')).toBeNull();
    await act(async () => section("people").querySelector<HTMLButtonElement>("[data-group-invite]")!.click());
    await settle();
    expect(document.body.textContent).toContain("Teammates join this group through this PC. This turns it on and makes the invite code.");
    await confirm("Turn On and Invite");
    await settle();
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(["POST /api/rooms/r1/invites", "POST /api/rooms/r1/invites", "PUT /api/phone-relay", "POST /api/rooms/r1/invites"]);
    expect(section("people").textContent).toContain(CODE.slice(0, 12));
    expect(section("people").querySelector('[role="alert"]')).toBeNull();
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
    await act(async () => section("people").querySelector<HTMLButtonElement>("[data-group-invite]")!.click());
    await settle();
    await confirm("Turn On and Invite");
    await settle();
    expect(section("people").querySelector('[role="alert"]')).toBeNull();
    expect(section("people").textContent).toContain(CODE.slice(0, 12));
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
    await act(async () => section("people").querySelector<HTMLButtonElement>("[data-group-invite]")!.click());
    await settle();
    await confirm("Turn On and Invite");
    await settle();
    expect(calls).toContainEqual({ method: "GET", path: "/api/google-account" });
    expect(calls).not.toContainEqual({ method: "POST", path: "/api/phone-relay/google-enroll" });
    expect(signIn).not.toHaveBeenCalled();
    expect(section("people").querySelector('[role="alert"]')?.textContent).toBe("Turn on \"Let my devices use this PC\" in Settings first.");
  });

  it.each([false, true])("sends a signed-out PC to Phone Access in Settings (joinable: %s)", async (joinable) => {
    await open({ group: shared([], []) }, (path, method) => {
      if (path === "/api/phone-relay" && method === "PUT") return json({ error: "phone access is not set up on this PC" }, 409);
      if (path === "/api/phone-relay/status" && method === "GET") return json({ configured: false, joinable });
      if (path === "/api/phone-relay/google-enroll" && method === "POST") return json({ error: "signed-out" }, 409);
      return json({ error: "phone access is off" }, 409);
    });
    await act(async () => section("people").querySelector<HTMLButtonElement>("[data-group-invite]")!.click());
    await settle();
    await confirm("Turn On and Invite");
    await settle();
    expect(section("people").querySelector('[role="alert"]')!.textContent).toBe("Turn on \"Let my devices use this PC\" in Settings first.");
    await act(async () => button("Open Devices").click());
    expect(mock.dispatched).toContainEqual({ type: "toggleAppSettings", open: true, section: "companion" });
  });

  it("shares a group once on its first Invite and keeps the code up", async () => {
    const now = shared([]);
    await open({ group }, () => json({ code: CODE, group: now }));
    await act(async () => section("people").querySelector<HTMLButtonElement>("[data-group-invite]")!.click());
    await settle();
    await act(async () => root.render(createElement(I18nProvider, null, createElement(RoomDetailsPanel, { group: now }))));
    await settle();
    expect(calls.filter((call) => call.path.endsWith("/share"))).toHaveLength(1);
    expect(section("people").textContent).toContain(CODE.slice(0, 12));
  });

  it("says why Invite has no code when the group is busy", async () => {
    await open({ group }, () => json({ error: "this group is working - finish that turn first" }, 409));
    expect(calls).toEqual([]);
    await act(async () => section("people").querySelector<HTMLButtonElement>("[data-group-invite]")!.click());
    await settle();
    expect(section("people").querySelector('[role="alert"]')!.textContent).toBe("This group is working. Try again when it's done.");
  });

  it("gives a bot-to-bot chat no photo note, since it has no People to invite", async () => {
    await open({ group: { ...group, dm: true, memberIds: ["b1", "b2"] } });
    expect(document.querySelector("[data-room-photo-hint]")).toBeNull();
  });

  it("says a group photo comes once people are invited, and drops the note after", async () => {
    await open({ group: { ...group, memberIds: ["b1"] } });
    expect(document.querySelector("[data-room-photo-hint]")!.textContent).toBe("Invite people to add a group photo.");
    await act(async () => root.render(createElement(I18nProvider, null, createElement(RoomDetailsPanel, { group: shared([]) }))));
    await settle();
    expect(document.querySelector("[data-room-photo-hint]")).toBeNull();
    expect(document.querySelector("[data-room-picture-button]")).not.toBeNull();
  });

  it("waits for Invite while a shared room is missing, and shows the code once it comes back", async () => {
    const answer = () => json({ roomId: "r1", code: CODE, carried: 0, group: shared([]) });
    await open({ group: { ...group, hosted: { roomId: "r1" }, room: { missing: true } } }, answer);
    expect(calls).toEqual([]);
    expect(section("people").querySelector("[data-group-invite]")).not.toBeNull();
    await act(async () => root.render(createElement(I18nProvider, null, createElement(RoomDetailsPanel, { group: shared([]) }))));
    await settle();
    expect(section("people").querySelector("[data-team-room-code]")!.textContent).toContain(CODE);
  });

  it("lists a teammate's bot under them, and Remove takes one out", async () => {
    mock.state.bots = [bot("b1", "Wink")];
    const room = { ...shared([{ id: "p1", name: "Peter" }]), room: { name: "Channel", people: [{ id: "p1", name: "Peter" }], joins: [], teamBots: [{ id: "tb-A", name: "Pete-Coder", color: "teal", owner: "p1" }] } };
    await open({ group: room }, () => json({ code: "old-code" }));
    expect(headings()).toEqual(["People (2) · Bots (2)"]);
    expect(listed("Peter's bots")).toEqual(["tb-A"]);
    expect(section("people").querySelector('[data-room-team-bot="tb-A"]')!.textContent).toBe("Pete-CoderRemove");
    await act(async () => button("Remove Pete-Coder").click());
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
    await open({ group: room });
    expect(section("people").querySelector('[data-room-bot="b1"] [data-bot-model-line]')!.textContent).toBe("Codex Pro");
    expect(section("people").querySelector('[data-room-team-bot="tb-A"]')!.textContent).not.toContain("Codex");
    expect(section("people").querySelector('[data-room-team-bot="tb-A"] [data-bot-model-line]')).toBeNull();
  });

  it("scrolls 40 people and 15 bots in one panel", async () => {
    mock.state.bots = Array.from({ length: 15 }, (_, i) => bot(`b${i}`, `Bot ${i}`));
    const crowd = shared(Array.from({ length: 40 }, (_, i) => ({ id: `p${i}`, name: `Teammate ${i}` })), mock.state.bots.map((each) => each.id));
    await open({ group: crowd }, () => json({ roomId: "r1", code: CODE, carried: 0, group: crowd }));
    const body = section("people").parentElement!;
    expect(body.className.split(" ")).toEqual(expect.arrayContaining(["min-h-0", "flex-1", "overflow-y-auto"]));
    expect(section("people").querySelector('ul[aria-label="People"]')!.children).toHaveLength(41);
    expect(removeButtons()).toHaveLength(15);
  });

  it("nests each bot under the person whose id brought it: you, A-Z, removed, then Not in the group", async () => {
    mock.state.bots = [bot("b1", "Wink")];
    const teamBots = [{ id: "tb-A", name: "Ada", color: "teal", owner: "p3" }, { id: "tb-B", name: "Bo", color: "", owner: "p2" }, { id: "tb-C", name: "Cy", color: "", owner: "Mina" }, { id: "tb-D", name: "Di", color: "", owner: "seat" }, { id: "tb-E", name: "Ed", color: "", owner: "p9" }];
    const room: Group = { ...shared([]), room: { name: "Channel", joins: [], people: [{ id: "p3", name: "Mina" }, { id: "p1", name: "Joon" }, { id: "p2", name: "mina" }], removed: [{ id: "p9", name: "Abe" }], hostSeats: ["seat"], teamBots } };
    await open({ group: room }, (_path, method) => json(method === "DELETE" ? { ok: true } : { code: "old-code" }));
    expect(order()).toEqual(["room", "people"]);
    expect(rowNames()).toEqual(["Edward", "Joon", "mina", "Mina", "Abe"]);
    expect(lists()).toEqual(["People", "Bots", "mina's bots", "Mina's bots", "Not in the group"]);
    expect(listed("Bots")).toEqual(["b1", "tb-D"]);
    expect(listed("mina's bots")).toEqual(["tb-B"]);
    expect(listed("Mina's bots")).toEqual(["tb-A"]);
    expect(listed("Not in the group")).toEqual(["tb-C", "tb-E"]);
    expect(section("people").lastElementChild!.textContent).toContain("Who answers");
    await act(async () => button("Remove Cy").click());
    await confirm("Remove");
    expect(calls).toContainEqual({ method: "DELETE", path: "/api/rooms/r1/bots/tb-C" });
  });

  it("folds a person's bots behind a real disclosure that shows their faces", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(prefers-reduced-motion: reduce)", media: query, addEventListener() {}, removeEventListener() {} }));
    mock.state.bots = [bot("b1", "Wink")];
    const room: Group = { ...shared([{ id: "p1", name: "Mina" }]), room: { name: "Channel", people: [{ id: "p1", name: "Mina" }], joins: [], teamBots: [{ id: "tb-A", name: "Ada", color: "teal", owner: "p1" }, { id: "tb-B", name: "Bo", color: "", owner: "p1" }] } };
    await open({ group: room }, () => json({ code: "old-code" }));
    const toggle = button("Mina's bots");
    expect([toggle.tagName, toggle.getAttribute("type"), toggle.getAttribute("aria-expanded")]).toEqual(["BUTTON", "button", "true"]);
    expect(document.getElementById(toggle.getAttribute("aria-controls")!)!.querySelectorAll("[data-room-team-bot]")).toHaveLength(2);
    expect(toggle.querySelectorAll("[data-roster-faces] > *")).toHaveLength(0);
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.getElementById(toggle.getAttribute("aria-controls")!)!.hidden).toBe(true);
    expect(section("people").querySelector("[data-room-team-bot]")).toBeNull();
    expect(toggle.querySelectorAll("[data-roster-faces] > *")).toHaveLength(2);
    expect(toggle.textContent).not.toContain("2");
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(section("people").querySelectorAll("[data-room-team-bot]")).toHaveLength(2);
  });

  it("holds rows still under the pointer or focus while a name changes, and sorts them once both leave", async () => {
    const mina = { id: "p1", name: "Mina" };
    await open({ group: shared([mina, { id: "p2", name: "Zoe" }]) }, () => json({ code: "old-code" }));
    const list = section("people").querySelector('ul[aria-label="People"]')!;
    await point(button("Remove Mina"), "pointerover");
    await open({ group: shared([mina, { id: "p2", name: "Ada" }]) }, () => json({ code: "old-code" }));
    expect(rowNames()).toEqual(["Edward", "Mina", "Ada"]);
    await act(async () => button("Remove Mina").focus());
    await point(list, "pointerout");
    expect(rowNames()).toEqual(["Edward", "Mina", "Ada"]);
    await act(async () => button("Remove Mina").blur());
    expect(rowNames()).toEqual(["Edward", "Ada", "Mina"]);
    await act(async () => button("Remove Mina").click());
    expect(document.querySelector('[role="dialog"], [role="alertdialog"]')!.textContent).toContain("Remove Mina?");
  });

  it("keeps an open Add bot and the new bot's typed name when the first teammate joins", async () => {
    mock.state.bots = [bot("b1", "Wink")];
    await open({ group: shared([]) }, () => json({ code: "old-code" }));
    await act(async () => host.querySelector<HTMLButtonElement>("[data-room-add-bot]")!.click());
    await act(async () => host.querySelector<HTMLButtonElement>("[data-manage-create-bot]")!.click());
    const name = () => host.querySelector<HTMLInputElement>('input[id^="group-wizard-name-"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(name(), "Research Finch");
      name().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await open({ group: shared([{ id: "p1", name: "Mina" }]) }, () => json({ code: "old-code" }));
    expect(order()).toEqual(["room", "people"]);
    expect(section("people").querySelector("[data-room-add-bot]")!.getAttribute("aria-expanded")).toBe("true");
    expect(section("people").querySelectorAll('input[id^="group-wizard-name-"]')).toHaveLength(1);
    expect(name().value).toBe("Research Finch");
    expect(document.activeElement).toBe(name());
  });

  describe("when the list moves between Bots and People", () => {
    const mina = [{ id: "p1", name: "Mina" }];
    const name = () => host.querySelector<HTMLInputElement>('input[id^="group-wizard-name-"]')!;
    const draftOpen = async (people: typeof mina | []) => {
      mock.state.bots = [bot("b1", "Wink")];
      mock.state.instances = [{
        instanceId: "codex-1", driverKind: "codex", displayName: "Codex", snapshot: { state: "available", authenticated: true },
        models: { default: "codex-default", options: [{ id: "codex-default", label: "Codex Default" }] },
      }];
      await open({ group: shared(people) }, () => json({ code: "old-code" }));
      await act(async () => host.querySelector<HTMLButtonElement>("[data-room-add-bot]")!.click());
      await act(async () => host.querySelector<HTMLButtonElement>("[data-manage-create-bot]")!.click());
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(name(), "Research Finch");
        name().dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    it.each([
      ["the first teammate joins, in the chat box", [], mina, true],
      ["the last teammate leaves, in the chat box", mina, [], true],
      ["the first teammate joins, on nothing", [], mina, false],
    ] as const)("leaves the keyboard where it was when %s, and Enter there makes no bot", async (_, before, after, inChat) => {
      await draftOpen([...before]);
      const chat = document.body.appendChild(document.createElement("textarea"));
      await act(async () => (inChat ? chat.focus() : name().blur()));
      const focused = document.activeElement;
      await open({ group: shared([...after]) }, () => json({ code: "old-code" }));
      await act(async () => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
      await settle();
      expect(calls.filter((call) => call.path === "/api/bots")).toEqual([]);
      expect(document.activeElement).toBe(focused);
      expect(name().value).toBe("Research Finch");
    });

    it.each([
      ["the first teammate joins", [], mina],
      ["the last teammate leaves", mina, []],
    ] as const)("keeps the new bot's name box focused with its caret where it was when %s", async (_, before, after) => {
      await draftOpen([...before]);
      await act(async () => {
        name().focus();
        name().setSelectionRange(8, 8);
      });
      await open({ group: shared([...after]) }, () => json({ code: "old-code" }));
      expect(document.activeElement).toBe(name());
      expect([name().selectionStart, name().selectionEnd]).toEqual([8, 8]);
    });
  });

  it("folds your own bots, your synced PCs' too, like anyone's and keeps + Add bot", async () => {
    reducedMotion();
    mock.state.bots = [bot("b1", "Wink")];
    const room: Group = { ...shared([{ id: "p1", name: "Mina" }]), room: { name: "Channel", people: [{ id: "p1", name: "Mina" }], joins: [], hostSeats: ["seat"], teamBots: [{ id: "tb-D", name: "Di", color: "", owner: "seat" }] } };
    await open({ group: room }, () => json({ code: "old-code" }));
    const toggle = button("Edward's bots");
    const box = () => document.getElementById(toggle.getAttribute("aria-controls")!)!;
    expect([toggle.tagName, toggle.getAttribute("type"), toggle.getAttribute("aria-expanded")]).toEqual(["BUTTON", "button", "true"]);
    expect([...box().querySelectorAll("li")].map((each) => each.getAttribute("data-room-bot") ?? each.getAttribute("data-room-team-bot"))).toEqual(["b1", "tb-D"]);
    await act(async () => toggle.click());
    expect([toggle.getAttribute("aria-expanded"), box().hidden]).toEqual(["false", true]);
    expect(section("people").querySelector("[data-room-bot], [data-room-team-bot]")).toBeNull();
    expect(toggle.querySelectorAll("[data-roster-faces] > *")).toHaveLength(2);
    await act(async () => host.querySelector<HTMLButtonElement>("[data-room-add-bot]")!.click());
    expect(section("people").querySelectorAll('[role="checkbox"]')).toHaveLength(1);
    await act(async () => toggle.click());
    expect(box().querySelectorAll("li")).toHaveLength(2);
  });

  it("keeps today's flat Bots list in a group with only you", async () => {
    mock.state.bots = [bot("b1", "Wink")];
    await open({ group: shared([]) }, () => json({ code: "old-code" }));
    expect(order()).toEqual(["room", "people", "bots"]);
    expect(headings()).toEqual(["People (1)", "Bots (1)"]);
    expect(section("bots").querySelector('[data-room-bot="b1"]')).not.toBeNull();
    expect(host.querySelector("[data-roster-fold], [data-roster-strays]")).toBeNull();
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

  it.each([
    ["in a browser", false, {}],
    ["once its folder is fixed", true, { pinnedCwd: null }],
  ] as const)("has no folder row without a shared folder %s", async (_, picker, patch) => {
    mock.state.bots = [bot("b1", "Kai"), bot("b2", "Ray")];
    if (picker) vi.stubGlobal("ogb", { pickFolder: async () => null });
    await open({ group: { ...kaiRay, ...patch } });
    expect(section("room").querySelector('[role="switch"]')).not.toBeNull();
    expect(host.querySelector("[data-room-folder]")).toBeNull();
  });

  it("shows the folder a room already works in, fixed", async () => {
    mock.state.bots = [bot("b1", "Kai")];
    await open({ group: { ...group, memberIds: ["b1"], cwd: "/Users/mina/work/wink", pinnedCwd: "/Users/mina/work/wink" } });
    const row = section("room").querySelector<HTMLElement>("[data-room-folder]")!;
    expect(row.textContent).toContain("wink");
    expect(row.textContent).toContain("Every bot in this group uses this folder.");
    expect(row.querySelector("button, input")).toBeNull();
  });

  it("has no folder or who answers before a bot is in", async () => {
    await open({ group });
    expect(host.querySelector("[data-room-folder], [data-who-answers]")).toBeNull();
  });

  it.each([
    ["en", ["Everyone responds", "Kai", "research Desk v2 / Seoul HQ", "Only @mentioned members"]],
    ["ko", ["모두 응답", "Kai", "research Desk v2 / Seoul HQ", "@로 언급된 구성원만"]],
  ] as const)("picks who answers from the Bots section in %s", async (locale, options) => {
    mock.state.bots = [bot("b1", "Kai"), bot("b2", "research Desk v2 / Seoul HQ")];
    await open({ group: kaiRay }, undefined, locale);
    const pick = section("bots").querySelector<HTMLButtonElement>("[data-who-answers] button")!;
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

  it("lists the host and people, has no Bots or code, and Leave asks first", async () => {
    mock.joined = [joined];
    await open({ joinedId: "j1" });
    expect(order()).toEqual(["room", "people", "leave"]);
    expect(headings()).toEqual(["People (3)"]);
    expect(section("room").textContent).toContain("Studio");
    expect(section("room").querySelector("input, textarea, [data-room-picture-button]")).toBeNull();
    expect(section("people").textContent).toContain("EdwardHost");
    expect(section("people").textContent).toContain("Seo-yeon Park");
    expect(section("people").querySelector("[data-group-invite], [data-team-room-code], [role=\"switch\"]")).toBeNull();
    await act(async () => button("Leave").click());
    expect(calls).toEqual([]);
    await confirm("Leave");
    expect(calls).toEqual([{ method: "POST", path: "/api/joined/rooms/j1/leave" }]);
  });
  it("nests the room's bots under who brought them once the host takes teammates' bots, and Add bot and Remove act on this PC's own", async () => {
    mock.state.bots = [bot("b1", "Scout"), bot("b2", "Ada")];
    mock.joined = [{
      ...joined,
      state: { ...joined.state!, bots: [{ id: "h1", name: "EdBot", color: "blue" }], teamBots: [{ id: "tb-A", name: "Scout", color: "teal", owner: "me" }, { id: "tb-B", name: "Mini", color: "", owner: "p2" }] },
      myBots: [{ id: "tb-A", botId: "b1" }],
    }];
    await open({ joinedId: "j1" });
    expect(order()).toEqual(["room", "people", "leave"]);
    expect(headings()).toEqual(["People (3) · Bots (3)"]);
    expect(lists()).toEqual(["People", "Bots", "Edward's bots", "Seo-yeon Park's bots"]);
    expect(listed("Bots")).toEqual(["tb-A"]);
    expect(listed("Edward's bots")).toEqual(["h1"]);
    expect(listed("Seo-yeon Park's bots")).toEqual(["tb-B"]);
    expect(section("people").querySelector('[data-room-team-bot="tb-B"]')!.textContent).toBe("Mini");
    expect([button("Remove Mini"), button("Remove EdBot"), button("Remove Seo-yeon Park")]).toEqual([undefined, undefined, undefined]);
    await act(async () => button("Remove Scout").click());
    expect(calls).not.toContainEqual({ method: "DELETE", path: "/api/joined/rooms/j1/bots/tb-A" });
    await confirm("Remove");
    expect(calls).toContainEqual({ method: "DELETE", path: "/api/joined/rooms/j1/bots/tb-A" });
    const scrolled: Element[] = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) { scrolled.push(this); });
    await act(async () => host.querySelector<HTMLButtonElement>("[data-add-my-bot]")!.click());
    const picks = [...section("people").querySelectorAll<HTMLButtonElement>('[role="checkbox"]')];
    expect(scrolled).toHaveLength(1);
    expect(scrolled[0]!.contains(picks[0]!)).toBe(true);
    expect(scrolled[0]!.contains(host.querySelector("[data-add-my-bot]"))).toBe(false);
    expect(picks.map((each) => each.textContent)).toEqual(["Ada"]);
    await act(async () => picks[0]!.click());
    expect(calls).not.toContainEqual({ method: "POST", path: "/api/joined/rooms/j1/bots" });
    await act(async () => host.querySelector<HTMLButtonElement>("[data-confirm-add-bots]")!.click());
    await settle();
    expect(calls.filter((call) => call.method === "POST" && call.path === "/api/joined/rooms/j1/bots")).toHaveLength(1);
    expect(section("people").querySelector('[role="checkbox"]')).toBeNull();
  });

  it("sends each picked bot once and keeps only a failed one picked to try again", async () => {
    mock.state.bots = [bot("b1", "Mina"), bot("b2", "Ada")];
    mock.joined = [{ ...joined, state: { ...joined.state!, teamBots: [] } }];
    await open({ joinedId: "j1" });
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
    for (const name of ["Mina", "Ada"]) await act(async () => [...section("people").querySelectorAll<HTMLButtonElement>('[role="checkbox"]')].find((each) => each.textContent === name)!.click());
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
    expect(section("people").querySelector('[role="alert"]')).not.toBeNull();
    expect([...section("people").querySelectorAll('[role="checkbox"][aria-checked="true"]')].map((each) => each.textContent)).toEqual(["Ada"]);
    await act(async () => confirmAdd()!.click());
    await settle();
    expect(sent).toEqual(["b1", "b2", "b2"]);
    expect(confirmAdd()).toBeNull();
    expect(section("people").querySelector('[role="alert"]')).toBeNull();
  });

  it.each(["en", "ko"] as const)("gives the host and each teammate a Can make bots work switch for this PC's bots (%s)", async (locale) => {
    mock.joined = [{ ...joined, state: { ...joined.state!, teamBots: [{ id: "tb-A", name: "Scout", color: "teal", owner: "me" }] }, myBots: [{ id: "tb-A", botId: "b1" }], works: ["host"] }];
    await open({ joinedId: "j1" }, () => json({ works: true }), locale);
    const switches = [...section("people").querySelectorAll<HTMLButtonElement>('[role="switch"]')];
    const named = locale === "en" ? ["Edward can make bots work", "Seo-yeon Park can make bots work"] : ["Edward 님이 봇에게 일 시키기", "Seo-yeon Park 님이 봇에게 일 시키기"];
    expect(switches.map((each) => [each.getAttribute("aria-label"), each.getAttribute("aria-checked")])).toEqual([[named[0], "true"], [named[1], "false"]]);
    await act(async () => switches[1]!.click());
    await settle();
    expect(calls).toContainEqual({ method: "POST", path: "/api/joined/rooms/j1/people/p2/works" });
    expect(switches[1]!.getAttribute("aria-checked")).toBe("true");
  });

  it("turns a joined switch back off when this PC refuses it", async () => {
    mock.joined = [{ ...joined, myBots: [{ id: "tb-A", botId: "b1" }], works: [] }];
    await open({ joinedId: "j1" }, () => json({ error: "nope" }, 500));
    const flip = section("people").querySelectorAll<HTMLButtonElement>('[role="switch"]')[1]!;
    await act(async () => flip.click());
    await settle();
    expect(flip.getAttribute("aria-checked")).toBe("false");
    expect(section("people").querySelector('[role="alert"]')).not.toBeNull();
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
    await open({ joinedId: "j1" }, (path, method) => method === "POST" && path.endsWith("/bots")
      ? (refuse ? json({ error: "someone in this room already has that name" }, 409) : json({ bot: { id: "tb-A" } }))
      : json({}), locale);
    const add = () => act(async () => host.querySelector<HTMLButtonElement>("[data-add-my-bot]")!.click());
    const pickBot = (name: string) => act(async () => [...section("people").querySelectorAll<HTMLButtonElement>('[role="checkbox"]')].find((each) => each.textContent === name)!.click());
    const confirmAdd = () => act(async () => host.querySelector<HTMLButtonElement>("[data-confirm-add-bots]")!.click());
    await add();
    await pickBot("Mina");
    await confirmAdd();
    await settle();
    expect(section("people").querySelector('[role="alert"]')!.textContent).toBe(taken);
    refuse = false;
    await pickBot("Ada");
    await confirmAdd();
    await settle();
    expect(section("people").querySelector('[role="alert"]')).toBeNull();
  });

  it("lets the owner on another of their PCs invite, remove a teammate and take out a teammate's bot", async () => {
    mock.state.bots = [bot("b1", "Scout")];
    mock.joined = [{ ...joined, me: { id: "me", name: "Edward", host: true }, state: { ...joined.state!, people: [{ id: "p2", name: "Seo-yeon Park" }], hostSeats: ["me"], bots: [{ id: "h1", name: "EdBot", color: "blue" }], teamBots: [{ id: "tb-A", name: "Scout", color: "teal", owner: "me" }, { id: "tb-B", name: "Mini", color: "", owner: "p2" }] }, myBots: [{ id: "tb-A", botId: "b1" }] }];
    await open({ joinedId: "j1" }, (path) => (path.endsWith("/invites") ? json({ code: CODE }) : json({ removed: true })));
    expect(button("Remove EdBot")).toBeUndefined();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-group-invite]")!.click());
    await settle();
    expect(calls).toContainEqual({ method: "POST", path: "/api/joined/rooms/j1/invites" });
    expect(section("people").querySelector("[data-team-room-code]")!.textContent).toContain(CODE);
    await act(async () => button("Remove Mini").click());
    expect(calls).not.toContainEqual({ method: "DELETE", path: "/api/joined/rooms/j1/bots/tb-B" });
    await confirm("Remove");
    expect(calls).toContainEqual({ method: "DELETE", path: "/api/joined/rooms/j1/bots/tb-B" });
    await act(async () => button("Remove Seo-yeon Park").click());
    expect(calls).not.toContainEqual({ method: "DELETE", path: "/api/joined/rooms/j1/people/p2" });
    await confirm("Remove");
    await settle();
    expect(calls).toContainEqual({ method: "DELETE", path: "/api/joined/rooms/j1/people/p2" });
    expect(section("people").querySelector("[data-team-room-code]")).toBeNull();
    expect(section("people").querySelector('[role="status"]')!.textContent).toBe("The group code changed. Send the new one to your team.");
  });

  it("gives the owner Invite on another of their PCs before anyone has joined", async () => {
    mock.joined = [{ ...joined, me: { id: "me", name: "Edward", host: true }, state: { ...joined.state!, people: [], hostSeats: ["me"], teamBots: [] } }];
    await open({ joinedId: "j1" }, () => json({ code: CODE }));
    await act(async () => host.querySelector<HTMLButtonElement>("[data-group-invite]")!.click());
    await settle();
    expect(section("people").querySelector("[data-team-room-code]")!.textContent).toContain(CODE);
  });

  it("puts the host's bots and Add bot under the host row when this PC is one of the host's", async () => {
    mock.state.bots = [bot("b1", "Scout")];
    mock.joined = [{ ...joined, me: { id: "me", name: "Edward", host: true }, state: { ...joined.state!, people: [{ id: "p2", name: "Seo-yeon Park" }], hostSeats: ["me"], bots: [{ id: "h1", name: "EdBot", color: "blue" }], teamBots: [{ id: "tb-A", name: "Scout", color: "teal", owner: "me" }, { id: "tb-B", name: "Mini", color: "", owner: "p2" }] }, myBots: [{ id: "tb-A", botId: "b1" }] }];
    await open({ joinedId: "j1" });
    expect(headings()).toEqual(["People (2) · Bots (3)"]);
    expect(lists()).toEqual(["People", "Bots", "Seo-yeon Park's bots"]);
    expect(listed("Bots")).toEqual(["h1", "tb-A"]);
    expect(section("people").querySelector('ul[aria-label="People"] > li:first-child [data-add-my-bot]')).not.toBeNull();
    expect(host.querySelectorAll("[data-roster-fold]")).toHaveLength(2);
  });

  it.each([
    ["a teammate", { id: "me", name: "Mina" }, [], "Mina's bots", ["tb-A"]],
    ["one of the host's PCs", { id: "me", name: "Edward", host: true as const }, ["me"], "Edward's bots", ["h1", "tb-A"]],
  ])("folds your own bots as %s like anyone's and keeps + Add bot", async (_who, me, hostSeats, label, ids) => {
    // the server never lists a host seat among the people
    const people = "host" in me ? joined.state!.people.filter((person) => person.id !== me.id) : joined.state!.people;
    reducedMotion();
    mock.state.bots = [bot("b1", "Scout"), bot("b2", "Ada")];
    mock.joined = [{ ...joined, me, state: { ...joined.state!, people, hostSeats, bots: [{ id: "h1", name: "EdBot", color: "blue" }], teamBots: [{ id: "tb-A", name: "Scout", color: "teal", owner: "me" }] }, myBots: [{ id: "tb-A", botId: "b1" }] }];
    await open({ joinedId: "j1" });
    const toggle = button(label);
    const box = () => document.getElementById(toggle.getAttribute("aria-controls")!)!;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect([...box().querySelectorAll("li")].map((each) => each.getAttribute("data-room-team-bot"))).toEqual(ids);
    await act(async () => toggle.click());
    expect([toggle.getAttribute("aria-expanded"), box().hidden]).toEqual(["false", true]);
    expect(toggle.querySelectorAll("[data-roster-faces] > *")).toHaveLength(ids.length);
    await act(async () => host.querySelector<HTMLButtonElement>("[data-add-my-bot]")!.click());
    expect(section("people").querySelectorAll('[role="checkbox"]')).toHaveLength(1);
  });

  it("keeps a host seat's open Add bot list when the first teammate joins", async () => {
    mock.state.bots = [bot("b1", "Scout"), bot("b2", "Ada")];
    const seat = (people: Array<{ id: string; name: string }>): JoinedView => ({ ...joined, me: { id: "me", name: "Edward", host: true }, state: { ...joined.state!, people, hostSeats: ["me"], teamBots: [{ id: "tb-A", name: "Scout", color: "teal", owner: "me" }] }, myBots: [{ id: "tb-A", botId: "b1" }] });
    mock.joined = [seat([])];
    await open({ joinedId: "j1" });
    expect(order()).toEqual(["room", "people", "bots", "leave"]);
    await act(async () => host.querySelector<HTMLButtonElement>("[data-add-my-bot]")!.click());
    mock.joined = [seat([{ id: "p2", name: "Seo-yeon Park" }])];
    await open({ joinedId: "j1" });
    expect(order()).toEqual(["room", "people", "leave"]);
    expect(host.querySelector("[data-add-my-bot]")!.getAttribute("aria-expanded")).toBe("true");
    expect([...section("people").querySelectorAll('[role="checkbox"]')].map((each) => each.textContent)).toEqual(["Ada"]);
  });

  it("holds joined rows still under the pointer while a name changes", async () => {
    const view = (name: string): JoinedView => ({ ...joined, state: { ...joined.state!, people: [...joined.state!.people, { id: "p3", name }], teamBots: [] } });
    mock.joined = [view("Zoe")];
    await open({ joinedId: "j1" });
    await point(section("people").querySelector('ul[aria-label="People"] > li:last-child')!, "pointerover");
    mock.joined = [view("Ada")];
    await open({ joinedId: "j1" });
    expect(rowNames()).toEqual(["Mina", "Edward", "Seo-yeon Park", "Ada"]);
    await point(section("people").querySelector('ul[aria-label="People"]')!, "pointerout");
    expect(rowNames()).toEqual(["Mina", "Edward", "Ada", "Seo-yeon Park"]);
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

describe("every bot Remove in Group details", () => {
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
    ["the host", () => open({ group: hostRoom() }, (_path, method) => json(method === "DELETE" ? { ok: true } : { code: "old-code" }))],
    ["a joined PC with teammates", async () => {
      mock.joined = [joinedView([{ id: "me", name: "Mina" }, { id: "p2", name: "Seo-yeon Park" }])];
      await open({ joinedId: "j1" });
    }],
    ["a joined host seat alone", async () => {
      mock.joined = [{ ...joinedView([]), me: { id: "me", name: "Edward", host: true }, state: { ...joinedView([]).state!, hostSeats: ["me"] } }];
      await open({ joinedId: "j1" });
    }],
  ];
  const removes = () => [...document.querySelectorAll<HTMLButtonElement>("button")].filter((each) => each.textContent === "Remove" && !each.closest('[role="dialog"]'));
  const changes = () => [...calls.filter((call) => call.method !== "GET"), ...mock.dispatched.filter((action) => action.type === "patchGroup")];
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
        const dialog = document.querySelector('[role="dialog"]');
        expect(dialog, label!).not.toBeNull();
        const name = label!.replace(/^Remove /, "");
        expect(dialog!.querySelector("h2")!.textContent).toBe(label!.startsWith("Remove JJ") ? "Remove JJ?" : `Remove ${name}?`);
        if (!label!.startsWith("Remove JJ")) expect(dialog!.querySelector("p")!.textContent).toBe("The bot stays in your list. Add it back anytime with Add bot.");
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
    await open({ group: { ...hostRoom(), memberIds: ["b2"] } }, () => json({ code: "old-code" }), locale);
    const look = async (row: string, name: string) => {
      await act(async () => host.querySelector<HTMLButtonElement>(`${row} button`)!.click());
      const dialog = document.querySelector('[role="dialog"]')!.parentElement!;
      const html = dialog.outerHTML.replaceAll(name, "NAME").replace(/id="[^"]*"/g, "").replace(/aria-(labelledby|describedby)="[^"]*"/g, "");
      await act(async () => button(locale === "en" ? "Cancel" : dialog.querySelector("button")!.textContent!).click());
      await settle();
      return html;
    };
    const own = await look('[data-room-bot="b2"]', "Wink");
    const teammate = await look('[data-room-team-bot="tb-A"]', "Pokey");
    expect(own).toContain(locale === "en" ? "Remove NAME?" : "NAME 님을 내보낼까요?");
    expect(teammate).toBe(own);
  });
});

describe("each person's bots tray", () => {
  const clipped = (toggle: Element) => {
    const clips: string[] = [];
    for (let el = toggle.parentElement; el && el.getAttribute("aria-label") !== "People"; el = el.parentElement) if (/\boverflow-(clip|hidden)\b/.test(el.className)) clips.push(el.className);
    return clips;
  };
  const hostRoom = (): Group => ({ ...shared([{ id: "p1", name: "JJ" }]), room: { name: "Channel", joins: [], people: [{ id: "p1", name: "JJ" }], teamBots: [{ id: "tb-A", name: "Pokey", color: "teal", owner: "p1" }] } });
  const joinedRoom = (): JoinedView => ({ roomId: "j1", status: "joined", link: null, me: { id: "me", name: "Mina" }, state: { roomName: "Studio", host: "Edward", people: [{ id: "me", name: "Mina" }, { id: "p2", name: "Seo-yeon Park" }], teamBots: [{ id: "tb-A", name: "Scout", color: "teal", owner: "me" }] }, myBots: [{ id: "tb-A", botId: "b1" }] });

  it("never clips a tray header's focus ring, open or folded", async () => {
    reducedMotion();
    mock.state.bots = [bot("b1", "Wink")];
    await open({ group: hostRoom() }, () => json({ code: "old-code" }));
    const toggles = [...section("people").querySelectorAll<HTMLButtonElement>("[data-roster-fold]")];
    expect(toggles).toHaveLength(2);
    for (const toggle of toggles) {
      expect(clipped(toggle)).toEqual([]);
      await act(async () => toggle.click());
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(clipped(toggle)).toEqual([]);
    }
  });

  it.each([
    ["the host", "[data-room-add-bot]", () => open({ group: hostRoom() }, () => json({ code: "old-code" }))],
    ["a joined PC", "[data-add-my-bot]", async () => {
      mock.joined = [joinedRoom()];
      await open({ joinedId: "j1" });
    }],
  ] as const)("keeps + Add bot at link contrast on the inset for %s", async (_who, add, show) => {
    mock.state.bots = [bot("b1", "Wink")];
    await show();
    expect(host.querySelector(add)!.closest("[data-roster-tray]")).not.toBeNull();
    expect(host.querySelector(add)!.className.split(" ").filter((each) => each.startsWith("text-accent"))).toEqual(["text-accent-text"]);
  });
});

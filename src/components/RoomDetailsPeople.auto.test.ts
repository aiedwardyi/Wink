// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ConnectionError } from "@/lib/error-text";
import { I18nProvider, translate } from "@/lib/i18n";
import { setCanWork, setJoinedCanWork, type JoinedView } from "@/lib/team-rooms";
import { createBotPatchQueue } from "@/state/bot-patch-queue";
import type { Bot, BotAnnouncement, Group } from "@/state/store";

const mock = vi.hoisted(() => ({ bots: [] as unknown[], groups: [] as Group[], joined: undefined as JoinedView | undefined, dispatch: vi.fn(), phone: false }));
vi.mock("@/lib/use-phone-swipe", async (original) => ({ ...await original<typeof import("@/lib/use-phone-swipe")>(), useIsPhone: () => mock.phone }));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: { config: { profile: { name: "Me" } }, bots: mock.bots, groups: mock.groups, instances: [] }, dispatch: mock.dispatch, refreshInstances: () => Promise.resolve() }),
  useStoreDispatch: () => mock.dispatch,
}));
vi.mock("@/lib/joined-rooms", async (original) => ({
  ...await original<typeof import("@/lib/joined-rooms")>(),
  useActiveJoinedRoom: () => mock.joined,
}));
vi.mock("@/lib/team-rooms", async (original) => ({
  ...await original<typeof import("@/lib/team-rooms")>(),
  setCanWork: vi.fn(async () => ({ ok: true })),
  setJoinedCanWork: vi.fn(async () => ({})),
  shareGroup: vi.fn(() => new Promise(() => {})),
  inviteToRoom: vi.fn(() => new Promise(() => {})),
}));

import { buildPeopleRoster, PeoplePage } from "./WorkerRows";

const bot = (id: string, extra: Partial<Bot>) => ({ id, name: id, ...extra }) as Bot;
const ask = bot("ask", { autoApprove: false, computer: "cloud" });
const askLocal = bot("ask-local", { computer: "local" });
const auto = bot("auto", { autoApprove: true, computer: "local" });
const elsewhere = bot("elsewhere", { autoApprove: false });

const hosted = (memberIds: string[], works = false): Group => ({
  id: "g1", threadId: "gt1", name: "Studio", memberIds, defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 0, messages: [],
  hosted: { roomId: "r1" },
  room: { name: "Studio", people: [{ id: "p2", name: "Mina", works }], joins: [], teamBots: [{ id: "t1", name: "Pete", color: "teal", owner: "p2" }] },
});
const joined = (botIds: string[], works: string[] = []): JoinedView => ({
  roomId: "r2", status: "joined", link: "live", me: { id: "me", name: "Me" }, works,
  state: { roomName: "Team", host: "Edward", people: [{ id: "me", name: "Me" }, { id: "p2", name: "Mina" }] },
  myBots: botIds.map((botId, index) => ({ id: `h${index}`, botId })),
});

let root: Root;
let host: HTMLDivElement;
const render = async (element: ReturnType<typeof createElement>) => {
  await act(async () => root.render(createElement(I18nProvider, null, element)));
};
const openMinaMenu = async () => {
  const more = host.querySelector<HTMLButtonElement>('button[aria-label="More actions for Mina"]')!;
  await act(async () => more.click());
  return document.querySelector<HTMLElement>('[role="menu"]:not([data-closing])')!;
};
const minaCanWork = async () => {
  const menu = await openMinaMenu();
  const checked = menu.querySelector<HTMLButtonElement>('[role="menuitemcheckbox"][data-menu-action="can-work"]')!.getAttribute("aria-checked");
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="More actions for Mina"]')!.click());
  return checked;
};
const flipMina = async () => {
  const menu = await openMinaMenu();
  const toggle = menu.querySelector<HTMLButtonElement>('[role="menuitemcheckbox"][data-menu-action="can-work"]')!;
  await act(async () => toggle.click());
  return toggle;
};
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const tap = async (label: string) => {
  const button = [...dialog()!.querySelectorAll("button")].find((each) => each.textContent === label)!;
  await act(async () => button.click());
};
const updates = () => mock.dispatch.mock.calls.map(([action]) => action).filter((action) => action.type === "updateBot");
const modes = () => updates().map(({ onError: _, ...action }) => action);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mock.bots = [ask, askLocal, auto, elsewhere];
  mock.dispatch.mockClear();
  mock.phone = false;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const panels = {
  hosted: (ids: string[], on = false) => {
    const group = hosted(ids, on);
    mock.groups = [group];
    const room = group.room && "people" in group.room ? group.room : undefined;
    const roster = buildPeopleRoster({
      name: group.name,
      directory: mock.bots as Bot[],
      instances: [],
      t: (key, vars) => translate("en", key, vars),
      room: { bots: room?.teamBots ?? [], people: room?.people ?? [], host: "Me", me: { id: "host", host: true }, working: [] },
    });
    return createElement(PeoplePage, { roster, target: { kind: "host", groupId: group.id }, maximized: false });
  },
  joined: (ids: string[], on = false) => {
    const room = joined(ids, on ? ["p2"] : []);
    mock.joined = room;
    const roster = buildPeopleRoster({
      name: room.state?.roomName ?? "",
      directory: mock.bots as Bot[],
      instances: [],
      t: (key, vars) => translate("en", key, vars),
      room: { bots: room.state?.teamBots ?? [], people: room.state?.people ?? [], host: room.state?.host ?? "", me: room.me, working: [], live: true },
    });
    return createElement(PeoplePage, { roster, target: { kind: "joined", roomId: room.roomId }, maximized: false });
  },
};

for (const [where, panel] of Object.entries(panels)) {
  it(`${where}: turning Can make bots work on asks to switch my Ask bots there, and the tap makes exactly them Auto`, async () => {
    await render(panel(["ask", "ask-local", "auto"]));
    await flipMina();
    expect(dialog()?.textContent).toContain("Let your bots work while you're away?");
    expect(dialog()?.textContent).toContain("Not now");
    expect(modes()).toEqual([]);
    await tap("Set to Auto");
    expect(modes()).toEqual([
      { type: "updateBot", botId: "ask", patch: { autoApprove: true } },
      { type: "updateBot", botId: "ask-local", patch: { autoApprove: true, acknowledgeLocalAuto: true } },
    ]);
    expect(dialog()).toBeNull();
  });

  it(`${where}: Not now and Escape close it and change no mode`, async () => {
    await render(panel(["ask"]));
    await flipMina();
    await tap("Not now");
    expect(dialog()).toBeNull();
    await render(panel(["ask"], true));
    await render(panel(["ask"]));
    await flipMina();
    expect(dialog()).not.toBeNull();
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(dialog()).toBeNull();
    expect(modes()).toEqual([]);
  });

  it(`${where}: no popup when my bots there are all Auto, or only other bots are on Ask`, async () => {
    await render(panel(["auto"]));
    await flipMina();
    expect(dialog()).toBeNull();
    expect(modes()).toEqual([]);
  });

  it(`${where}: turning it off asks nothing and changes no mode`, async () => {
    await render(panel(["ask"], true));
    await flipMina();
    expect(vi.mocked(where === "hosted" ? setCanWork : setJoinedCanWork).mock.lastCall).toEqual([where === "hosted" ? "r1" : "r2", "p2", false]);
    expect(dialog()).toBeNull();
    expect(modes()).toEqual([]);
  });
}

it("joined: no popup when the switch goes back off before On is saved", async () => {
  let saved!: () => void;
  vi.mocked(setJoinedCanWork).mockImplementationOnce(() => new Promise((resolve) => (saved = () => resolve({}))));
  await render(panels.joined(["ask"]));
  await flipMina();
  await flipMina();
  await act(async () => saved());
  expect(dialog()).toBeNull();
  expect(modes()).toEqual([]);
});

it("joined: Not now leaves the switch on", async () => {
  await render(panels.joined(["ask"]));
  await flipMina();
  await tap("Not now");
  expect(await minaCanWork()).toBe("true");
});

it("phone: the info icon toggles one short line; desktop shows it as the hover tip", async () => {
  const line = "Bots with Approval set to Ask skip steps that need your OK while you're away. Auto lets them finish. It changes the bot everywhere.";
  const info = () => dialog()!.querySelector<HTMLButtonElement>('button[aria-label="What Auto changes"]')!;
  await render(panels.joined(["ask", "auto"]));
  await flipMina();
  expect(info().getAttribute("title")).toBe(line);
  expect(dialog()?.textContent).not.toContain(line);
  await tap("Not now");
  mock.phone = true;
  await render(panels.joined(["ask", "auto"], true));
  await render(panels.joined(["ask", "auto"]));
  await flipMina();
  expect(info().hasAttribute("title")).toBe(false);
  expect(info().getAttribute("aria-expanded")).toBe("false");
  expect(dialog()?.textContent).not.toContain(line);
  await act(async () => info().click());
  expect(info().getAttribute("aria-expanded")).toBe("true");
  expect(dialog()?.querySelector("[data-ask-bots-info]")?.textContent).toBe(line);
  await act(async () => info().click());
  expect(dialog()?.textContent).not.toContain(line);
});

it.each(["desktop", "phone"])("%s: shows what local Auto can do before its one confirmation", async (device) => {
  mock.phone = device === "phone";
  await render(panels.joined(["ask-local"]));
  await flipMina();
  const info = dialog()!.querySelector<HTMLButtonElement>('button[aria-label="What Auto changes"]')!;
  if (mock.phone) await act(async () => info.click());
  const tip = mock.phone ? dialog()!.querySelector("[data-ask-bots-info]")?.textContent : info.title;
  expect(tip).toContain("Bots on this computer can then click, type and run tools without asking.");
  expect(modes()).toEqual([]);
  await tap("Set to Auto");
  expect(modes()).toEqual([
    { type: "updateBot", botId: "ask-local", patch: { autoApprove: true, acknowledgeLocalAuto: true } },
  ]);
  expect(dialog()).toBeNull();
});

for (const [where, panel] of Object.entries(panels)) {
  it(`${where}: a bot that left the group while the popup was open is not switched`, async () => {
    await render(panel(["ask", "ask-local"]));
    await flipMina();
    await render(panel(["ask-local"], true));
    await tap("Set to Auto");
    expect(modes().map((action) => action.botId)).toEqual(["ask-local"]);
  });

  it(`${where}: no popup when my bots went Auto while On was saving`, async () => {
    let saved!: () => void;
    vi.mocked(where === "hosted" ? setCanWork : setJoinedCanWork).mockImplementationOnce(() => new Promise((resolve) => (saved = () => resolve({ ok: true }))));
    await render(panel(["ask"]));
    await flipMina();
    mock.bots = [{ ...ask, autoApprove: true }];
    await render(panel(["ask"], true));
    await act(async () => saved());
    expect(dialog()).toBeNull();
    expect(modes()).toEqual([]);
  });

  it(`${where}: Set to Auto with no Ask bots left closes and changes nothing`, async () => {
    await render(panel(["ask"]));
    await flipMina();
    mock.bots = [{ ...ask, autoApprove: true }];
    await render(panel(["ask"], true));
    await tap("Set to Auto");
    expect(dialog()).toBeNull();
    expect(modes()).toEqual([]);
  });
}

it("joined: a stale On response never opens the popup once the switch is back off", async () => {
  let saved!: () => void;
  vi.mocked(setJoinedCanWork).mockImplementationOnce(() => new Promise((resolve) => (saved = () => resolve({}))));
  await render(panels.joined(["ask"]));
  await flipMina();
  await flipMina();
  vi.mocked(setJoinedCanWork).mockRejectedValueOnce(new Error("save failed"));
  await flipMina();
  expect(await minaCanWork()).toBe("false");
  await act(async () => saved());
  expect(await minaCanWork()).toBe("false");
  expect(dialog()).toBeNull();
});

it("the info line says Auto changes the bot everywhere", async () => {
  await render(panels.joined(["ask"]));
  await flipMina();
  expect(dialog()!.querySelector('button[aria-label="What Auto changes"]')!.getAttribute("title")).toContain("It changes the bot everywhere.");
});

it("a failed Auto save names the bot still on Ask in the error banner", async () => {
  const queue = createBotPatchQueue({
    delayMs: 0,
    send: async (id, patch) => {
      if (id === "ask-local") throw new ConnectionError();
      return { ...ask, ...patch } as BotAnnouncement;
    },
    reconcile: async (id) => (id === "ask" ? ask : askLocal) as BotAnnouncement,
    onAuthoritative: () => {},
    onError: () => {},
  });
  await render(panels.joined(["ask", "ask-local"]));
  await flipMina();
  await tap("Set to Auto");
  const sent = updates();
  for (const action of sent) queue.enqueue(action.botId, action.patch, (mock.bots as Bot[]).find((each) => each.id === action.botId)! as BotAnnouncement, action.onError);
  await act(async () => void (await Promise.all(sent.map((action) => queue.flush(action.botId)))));
  expect(mock.dispatch.mock.calls.map(([action]) => action).filter((action) => action.type === "error")).toEqual([{ type: "error", message: "Couldn't set ask-local to Auto." }]);
  queue.dispose();
});

for (const [where, panel] of Object.entries(panels)) {
  it(`${where} phone: a failed Auto save names the bot still on Ask in Group details too, where the banner is covered`, async () => {
    mock.phone = true;
    const queue = createBotPatchQueue({
      delayMs: 0,
      send: async (id, patch) => {
        if (id === "ask-local") throw new ConnectionError();
        return { ...ask, ...patch } as BotAnnouncement;
      },
      reconcile: async (id) => (id === "ask" ? ask : askLocal) as BotAnnouncement,
      onAuthoritative: () => {},
      onError: () => {},
    });
    await render(panel(["ask", "ask-local"]));
    await flipMina();
    await tap("Set to Auto");
    const sent = updates();
    for (const action of sent) queue.enqueue(action.botId, action.patch, (mock.bots as Bot[]).find((each) => each.id === action.botId)! as BotAnnouncement, action.onError);
    await act(async () => void (await Promise.all(sent.map((action) => queue.flush(action.botId)))));
    await render(panel(["ask", "ask-local"], true));
    expect(dialog()).toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Couldn't set ask-local to Auto.");
    queue.dispose();
  });
}

for (const [where, panel] of Object.entries(panels)) {
  const failAuto = async () => {
    const queue = createBotPatchQueue({
      delayMs: 0,
      send: async (id, patch) => {
        if (id === "ask-local") throw new ConnectionError();
        return { ...ask, ...patch } as BotAnnouncement;
      },
      reconcile: async (id) => (id === "ask" ? ask : askLocal) as BotAnnouncement,
      onAuthoritative: () => {},
      onError: () => {},
    });
    await render(panel(["ask", "ask-local"]));
    await flipMina();
    await tap("Set to Auto");
    const sent = updates();
    for (const action of sent) queue.enqueue(action.botId, action.patch, (mock.bots as Bot[]).find((each) => each.id === action.botId)! as BotAnnouncement, action.onError);
    await act(async () => void (await Promise.all(sent.map((action) => queue.flush(action.botId)))));
    queue.dispose();
    await render(panel(["ask", "ask-local"], true));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Couldn't set ask-local to Auto.");
  };

  it(`${where}: switching Can make bots work off clears the line naming the bot left on Ask`, async () => {
    await failAuto();
    await flipMina();
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it(`${where}: a Set to Auto that works on the next try leaves no line saying a bot is on Ask`, async () => {
    await failAuto();
    await flipMina();
    await render(panel(["ask", "ask-local"]));
    mock.dispatch.mockClear();
    await flipMina();
    await tap("Set to Auto");
    expect(modes().map((action) => action.botId)).toEqual(["ask", "ask-local"]);
    mock.bots = [{ ...ask, autoApprove: true }, { ...askLocal, autoApprove: true }, auto, elsewhere];
    await render(panel(["ask", "ask-local"], true));
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
}

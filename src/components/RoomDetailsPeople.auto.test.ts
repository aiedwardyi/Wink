// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ConnectionError } from "@/lib/error-text";
import { I18nProvider, translate } from "@/lib/i18n";
import { setGuestLinks, shareHostBot, shareMyBot, type JoinedView } from "@/lib/team-rooms";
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
  shareHostBot: vi.fn(async () => ({ ok: true })),
  setGuestLinks: vi.fn(async () => ({})),
  shareMyBot: vi.fn(async () => ({})),
  shareGroup: vi.fn(() => new Promise(() => {})),
  inviteToRoom: vi.fn(() => new Promise(() => {})),
}));

import { buildPeopleRoster, PeoplePage } from "./WorkerRows";

const bot = (id: string, extra: Partial<Bot>) => ({ id, name: id, ...extra }) as Bot;
const ask = bot("ask", { autoApprove: false, computer: "cloud" });
const askLocal = bot("ask-local", { computer: "local" });
const auto = bot("auto", { autoApprove: true, computer: "local" });
const elsewhere = bot("elsewhere", { autoApprove: false });

const hosted = (memberIds: string[], shared: string[] = []): Group => ({
  id: "g1", threadId: "gt1", name: "Studio", memberIds, defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 0, messages: [],
  hosted: { roomId: "r1" },
  room: { name: "Studio", people: [{ id: "p2", name: "Mina" }], shared, joins: [], teamBots: [{ id: "t1", name: "Pete", color: "teal", owner: "p2" }] },
});
const joined = (botIds: string[], shared: string[] = []): JoinedView => ({
  roomId: "r2", status: "joined", link: "live", me: { id: "me", name: "Me" },
  state: { roomName: "Team", host: "Edward", people: [{ id: "me", name: "Me" }, { id: "p2", name: "Mina" }], workers: [],
    teamBots: botIds.map((botId, index) => ({ id: `h${index}`, name: botId, color: "teal", owner: "me", shared: shared.includes(botId) })) },
  myBots: botIds.map((botId, index) => ({ id: `h${index}`, botId })),
});

let root: Root;
let host: HTMLDivElement;
const render = async (element: ReturnType<typeof createElement>) => {
  await act(async () => root.render(createElement(I18nProvider, null, element)));
};
const more = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="More actions for ${name}"]`)!;
/** The Share with everyone item of a bot's menu, and whether it is ticked. */
const shareItem = async (name: string) => {
  await act(async () => more(name).click());
  const item = document.querySelector<HTMLButtonElement>('[role="menu"]:not([data-closing]) [role="menuitemcheckbox"][data-menu-action="share"]')!;
  return { item, on: item.getAttribute("aria-checked") === "true" };
};
const unshare = async (name: string) => {
  const { item, on } = await shareItem(name);
  expect(on).toBe(true);
  await act(async () => item.click());
};
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const tap = async (label: string) => {
  const button = [...dialog()!.querySelectorAll("button")].find((each) => each.textContent === label)!;
  await act(async () => button.click());
};
/** Taps the item, then Share on its question. */
const shareBot = async (name: string) => {
  const { item, on } = await shareItem(name);
  expect(on).toBe(false);
  await act(async () => item.click());
  expect(dialog()?.textContent).toContain(`Share ${name} with everyone in `);
  await tap("Share");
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
  hosted: (ids: string[], shared: string[] = []) => {
    const group = hosted(ids, shared);
    mock.groups = [group];
    const room = group.room && "people" in group.room ? group.room : undefined;
    const roster = buildPeopleRoster({
      name: group.name,
      directory: mock.bots as Bot[],
      instances: [],
      t: (key, vars) => translate("en", key, vars),
      room: { bots: [...ids.map((id) => ({ id, name: id, color: "blue" })), ...(room?.teamBots ?? [])], people: room?.people ?? [], host: "Me", me: { id: "host", host: true }, working: [] },
    });
    return createElement(PeoplePage, { roster, target: { kind: "host", groupId: group.id }, maximized: false });
  },
  joined: (ids: string[], shared: string[] = []) => {
    const room = joined(ids, shared);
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

it("gives the host a separate guest link switch beside a member's other rights", async () => {
  for (const on of [false, true]) {
    const panel = panels.hosted([]);
    const room = mock.groups[0]!.room!;
    if (!("people" in room)) throw new Error("missing room");
    room.people[0]!.guestLinks = on ? true : undefined;
    await render(panel);
    await act(async () => more("Mina").click());
    const item = document.querySelector<HTMLButtonElement>('[role="menu"]:not([data-closing]) [data-menu-action="guest-link"]');
    expect(item?.textContent).toContain("Manage guest link");
    expect(item?.getAttribute("aria-checked")).toBe(String(on));
    await act(async () => item!.click());
    expect(setGuestLinks).toHaveBeenLastCalledWith("r1", "p2", !on);
  }
});

it("shows the guest link in a member's pane only with the host's permission", async () => {
  for (const on of [false, true, false]) {
    const panel = panels.joined([]);
    mock.joined!.state!.people[0]!.guestLinks = on ? true : undefined;
    await render(panel);
    expect(Boolean(host.querySelector("[data-guest-link-row]"))).toBe(on);
    expect(host.querySelector('[data-menu-action="guest-link"]')).toBeNull();
  }
});

for (const [where, panel] of Object.entries(panels)) {
  const save = () => vi.mocked(where === "hosted" ? shareHostBot : shareMyBot);
  const target = (id: string) => (where === "hosted" ? ["r1", id] : ["r2", "h0"]);

  it(`${where}: sharing a bot on Ask then asks to switch that bot, and the tap makes only it Auto`, async () => {
    await render(panel(["ask-local", "ask", "auto"]));
    await shareBot("ask-local");
    expect(save().mock.lastCall).toEqual([...target("ask-local"), true]);
    expect(dialog()?.textContent).toContain("Let your bots work while you're away?");
    expect(dialog()?.textContent).toContain("Not now");
    expect(modes()).toEqual([]);
    await tap("Set to Auto");
    expect(modes()).toEqual([{ type: "updateBot", botId: "ask-local", patch: { autoApprove: true, acknowledgeLocalAuto: true } }]);
    expect(dialog()).toBeNull();
  });

  it(`${where}: Not now and Escape on the share question share nothing`, async () => {
    save().mockClear();
    await render(panel(["ask"]));
    for (const leave of [() => tap("Not now"), () => act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })))]) {
      const { item } = await shareItem("ask");
      await act(async () => item.click());
      expect(dialog()?.textContent).toContain("They can use ask like you do. It can look in your chat with it to answer them.");
      await leave();
      expect(dialog()).toBeNull();
    }
    expect(save()).not.toHaveBeenCalled();
    expect(modes()).toEqual([]);
  });

  it(`${where}: Not now and Escape on the Auto question change no mode`, async () => {
    await render(panel(["ask"]));
    await shareBot("ask");
    await tap("Not now");
    expect(dialog()).toBeNull();
    await shareBot("ask");
    expect(dialog()).not.toBeNull();
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(dialog()).toBeNull();
    expect(modes()).toEqual([]);
  });

  it(`${where}: no Auto question when the shared bot is on Auto, though another is on Ask`, async () => {
    await render(panel(["auto", "ask"]));
    await shareBot("auto");
    expect(dialog()).toBeNull();
    expect(modes()).toEqual([]);
  });

  it(`${where}: turning it off is one tap, no question`, async () => {
    await render(panel(["ask"], ["ask"]));
    await unshare("ask");
    expect(save().mock.lastCall).toEqual([...target("ask"), false]);
    expect(dialog()).toBeNull();
    expect(modes()).toEqual([]);
  });

  it(`${where}: my shared bot carries the tag, and only its menu switches it`, async () => {
    save().mockClear();
    const tag = () => host.querySelector<HTMLElement>("[data-bot-shared]");
    await render(panel(["auto"]));
    expect(tag() === null).toBe(true);
    await render(panel(["auto"], ["auto"]));
    expect([tag()?.textContent, tag()?.title]).toEqual(["Shared", "Shared with everyone"]);
    await act(async () => tag()?.click());
    expect(save()).not.toHaveBeenCalled();
    await unshare("auto");
    expect(save().mock.calls).toEqual([[...target("auto"), false]]);
  });

  it(`${where}: a save the host refuses says so and asks nothing more`, async () => {
    save().mockRejectedValueOnce(new Error("save failed"));
    await render(panel(["ask"]));
    await shareBot("ask");
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(dialog()).toBeNull();
    expect((await shareItem("ask")).on).toBe(false);
  });
}

it("phone: the info icon toggles one short line; desktop shows it as the hover tip", async () => {
  const line = "Bots with Approval set to Ask skip steps that need your OK while you're away. Auto lets them finish. It changes the bot everywhere.";
  const info = () => dialog()!.querySelector<HTMLButtonElement>('button[aria-label="What Auto changes"]')!;
  await render(panels.joined(["ask", "auto"]));
  await shareBot("ask");
  expect(info().getAttribute("title")).toBe(line);
  expect(dialog()?.textContent).not.toContain(line);
  await tap("Not now");
  mock.phone = true;
  await render(panels.joined(["ask", "auto"]));
  await shareBot("ask");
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
  await shareBot("ask-local");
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
    await render(panel(["ask-local", "ask"]));
    await shareBot("ask");
    mock.bots = [askLocal];
    await render(panel(["ask-local"]));
    await tap("Set to Auto");
    expect(modes()).toEqual([]);
  });

  it(`${where}: no popup when my bot went Auto while On was saving`, async () => {
    let saved!: () => void;
    vi.mocked(where === "hosted" ? shareHostBot : shareMyBot).mockImplementationOnce(() => new Promise((resolve) => (saved = () => resolve({ ok: true }))));
    await render(panel(["ask"]));
    await shareBot("ask");
    mock.bots = [{ ...ask, autoApprove: true }];
    await render(panel(["ask"], ["ask"]));
    await act(async () => saved());
    expect(dialog()).toBeNull();
    expect(modes()).toEqual([]);
  });

  it(`${where}: Set to Auto with no Ask bots left closes and changes nothing`, async () => {
    await render(panel(["ask"]));
    await shareBot("ask");
    mock.bots = [{ ...ask, autoApprove: true }];
    await render(panel(["ask"], ["ask"]));
    await tap("Set to Auto");
    expect(dialog()).toBeNull();
    expect(modes()).toEqual([]);
  });
}

it("joined: a stale On response never opens the popup once the switch is back off", async () => {
  let saved!: () => void;
  vi.mocked(shareMyBot).mockImplementationOnce(() => new Promise((resolve) => (saved = () => resolve({}))));
  await render(panels.joined(["ask"]));
  await shareBot("ask");
  await render(panels.joined(["ask"], ["ask"]));
  await unshare("ask");
  await act(async () => saved());
  expect(dialog()).toBeNull();
  expect(modes()).toEqual([]);
});

it("the info line says Auto changes the bot everywhere", async () => {
  await render(panels.joined(["ask"]));
  await shareBot("ask");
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
  await render(panels.joined(["ask-local", "ask"]));
  await shareBot("ask-local");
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
    await render(panel(["ask-local", "ask"]));
    await shareBot("ask-local");
    await tap("Set to Auto");
    const sent = updates();
    for (const action of sent) queue.enqueue(action.botId, action.patch, (mock.bots as Bot[]).find((each) => each.id === action.botId)! as BotAnnouncement, action.onError);
    await act(async () => void (await Promise.all(sent.map((action) => queue.flush(action.botId)))));
    await render(panel(["ask-local", "ask"], ["ask-local"]));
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
    await render(panel(["ask-local", "ask"]));
    await shareBot("ask-local");
    await tap("Set to Auto");
    const sent = updates();
    for (const action of sent) queue.enqueue(action.botId, action.patch, (mock.bots as Bot[]).find((each) => each.id === action.botId)! as BotAnnouncement, action.onError);
    await act(async () => void (await Promise.all(sent.map((action) => queue.flush(action.botId)))));
    queue.dispose();
    await render(panel(["ask-local", "ask"], ["ask-local"]));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Couldn't set ask-local to Auto.");
  };

  it(`${where}: sharing off clears the line naming the bot left on Ask`, async () => {
    await failAuto();
    await unshare("ask-local");
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it(`${where}: a Set to Auto that works on the next try leaves no line saying a bot is on Ask`, async () => {
    await failAuto();
    await unshare("ask-local");
    await render(panel(["ask-local", "ask"]));
    mock.dispatch.mockClear();
    await shareBot("ask-local");
    await tap("Set to Auto");
    expect(modes().map((action) => action.botId)).toEqual(["ask-local"]);
    mock.bots = [ask, { ...askLocal, autoApprove: true }, auto, elsewhere];
    await render(panel(["ask-local", "ask"], ["ask-local"]));
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
}

it("the Auto question stays with the bots just shared while another one leaves sharing", async () => {
  const saved: (() => void)[] = [];
  const later = () => new Promise<{ ok: true }>((resolve) => saved.push(() => resolve({ ok: true })));
  vi.mocked(shareHostBot).mockImplementationOnce(later).mockImplementationOnce(later);
  mock.bots = [ask, askLocal, auto, elsewhere, bot("third", { autoApprove: false })];
  await render(panels.hosted(["ask", "ask-local", "third"], ["ask-local"]));
  await shareBot("ask");
  await shareBot("third");
  await unshare("ask-local");
  await act(async () => saved.forEach((done) => done()));
  await tap("Set to Auto");
  expect(modes().map((action) => action.botId)).toEqual(["ask", "third"]);
});

for (const [where, panel] of Object.entries(panels)) {
  /** Shares both, the second one's save answered first. */
  const shareTwo = async () => {
    const saved: (() => void)[] = [];
    const later = () => new Promise<{ ok: true }>((resolve) => saved.push(() => resolve({ ok: true })));
    vi.mocked(where === "hosted" ? shareHostBot : shareMyBot).mockImplementationOnce(later).mockImplementationOnce(later);
    await render(panel(["ask-local", "ask"]));
    await shareBot("ask-local");
    await shareBot("ask");
    await render(panel(["ask-local", "ask"], ["ask-local", "ask"]));
    await act(async () => saved[1]!());
    return () => act(async () => saved[0]!());
  };

  it.each(["open", "saving", "removed"])(`${where}: a bot taken back on another screen is not switched (%s)`, async (when) => {
    let saved!: () => void;
    vi.mocked(where === "hosted" ? shareHostBot : shareMyBot).mockImplementationOnce(() => new Promise((resolve) => (saved = () => resolve({ ok: true }))));
    await render(panel(["auto", "ask"]));
    await shareBot("ask");
    await render(panel(["auto", "ask"], ["ask"]));
    if (when !== "saving") await act(async () => saved());
    await render(panel(when === "removed" ? ["auto"] : ["auto", "ask"]));
    if (when === "saving") await act(async () => saved());
    if (dialog()) await tap("Set to Auto");
    expect(modes()).toEqual([]);
  });

  it(`${where}: the Auto question keeps one bot when another screen stops sharing the other`, async () => {
    await (await shareTwo())();
    await render(panel(["ask-local", "ask"], ["ask"]));
    await tap("Set to Auto");
    expect(modes()).toEqual([{ type: "updateBot", botId: "ask", patch: { autoApprove: true } }]);
  });

  it(`${where}: a bot shared again after it was taken back is switched`, async () => {
    await render(panel(["ask"], ["ask"]));
    await unshare("ask");
    await render(panel(["ask"]));
    await shareBot("ask");
    await tap("Set to Auto");
    expect(modes().map((action) => action.botId)).toEqual(["ask"]);
  });
}

for (const [where, panel] of Object.entries(panels)) {
  /** The save of ask-local gets no reply; `now` is what the PC then says of it. */
  const loseReply = async (now: Bot) => {
    const queue = createBotPatchQueue({
      delayMs: 0,
      send: async () => { throw new ConnectionError(); },
      reconcile: async () => now as BotAnnouncement,
      onAuthoritative: () => {},
      onError: () => {},
    });
    await render(panel(["ask-local"]));
    await shareBot("ask-local");
    await tap("Set to Auto");
    const [sent] = updates();
    mock.bots = [now];
    await render(panel(["ask-local"], ["ask-local"]));
    queue.enqueue("ask-local", sent.patch, askLocal as BotAnnouncement, sent.onError);
    await act(async () => queue.flush("ask-local"));
    queue.dispose();
    return host.querySelector('[role="alert"]')?.textContent;
  };

  it(`${where}: no line says Auto failed when only the reply was lost`, async () => {
    expect(await loseReply({ ...askLocal, autoApprove: true })).toBeUndefined();
    expect(mock.dispatch.mock.calls.filter(([action]) => action.type === "error")).toEqual([]);
  });

  it(`${where}: the line names a bot renamed while Auto was saving as it is called now`, async () => {
    expect(await loseReply({ ...askLocal, name: "Jade" })).toBe("Couldn't set Jade to Auto.");
  });
}

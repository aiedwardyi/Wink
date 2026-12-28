// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { I18nProvider, translate } from "@/lib/i18n";
import type { Group } from "@/state/store";

const group: Group = { id: "g1", threadId: "gt1", name: "Studio", memberIds: [], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 0, messages: [] };
const mock = vi.hoisted(() => ({ profile: undefined as { name?: string } | undefined }));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: { config: { profile: mock.profile }, groups: [group], bots: [], instances: [] }, dispatch: vi.fn(), refreshInstances: () => Promise.resolve() }),
  useStoreDispatch: () => vi.fn(),
}));

import * as avatars from "./Avatar";
import type { MemberWorkersData } from "./MemberWorkers";
import { buildPeopleRoster, PeoplePage } from "./WorkerRows";

let root: Root;
let host: HTMLDivElement;
const ownRow = async (profile?: { name?: string }) => {
  mock.profile = profile;
  const roster = buildPeopleRoster({
    name: group.name,
    directory: [],
    instances: [],
    t: (key, vars) => translate("en", key, vars),
    room: { bots: [], people: [], host: profile?.name ?? "", me: { id: "host", host: true }, working: [] },
  });
  await act(async () => root.render(createElement(I18nProvider, null, createElement(PeoplePage, { roster, target: { kind: "host", groupId: group.id }, maximized: false }))));
  return host.querySelector("li")!;
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

it("redraws only the bot that starts working when the roster is rebuilt", async () => {
  const people = Array.from({ length: 10 }, (_, i) => ({ id: String(i), name: `Person ${i}` }));
  const bots = Array.from({ length: 40 }, (_, i) => ({ id: `b${i}`, name: `Bot ${i}`, owner: String(i % 10) }));
  const render = async (working: { id: string }[]) => {
    const roster = buildPeopleRoster({
      name: group.name, directory: [], instances: [], t: (key, vars) => translate("en", key, vars),
      room: { bots, people, host: "Host", me: { id: "host", host: true }, working, online: people.map((person) => person.id) },
    });
    await act(async () => root.render(createElement(I18nProvider, null, createElement(PeoplePage, { roster, target: { kind: "host", groupId: group.id }, workers: helpers("b0"), maximized: false }))));
  };
  await render([]);
  const faces = vi.spyOn(avatars, "RoomBotAvatar");
  const heads = vi.spyOn(avatars, "PersonFace");
  await render([{ id: "b23" }]);
  expect(faces.mock.calls.map(([props]) => props.bot.name)).toEqual(["Bot 23"]);
  expect(heads.mock.calls.every(([props]) => props.name === "Person 3")).toBe(true);
  expect(host.querySelector('[data-room-bot="b23"] [data-orbit-ring]')).not.toBeNull();
});

const pair = () => buildPeopleRoster({
  name: group.name, directory: [], instances: [], t: (key, vars) => translate("en", key, vars),
  room: {
    bots: [
      { id: "a", name: "Scout", model: { kind: "codex", label: "Astra" } },
      { id: "b", name: "Scout", model: { kind: "claudeAgent", label: "Opus" } },
    ],
    people: [], host: "Host", me: { id: "host", host: true }, working: [],
  },
});
const helpers = (...ids: string[]): MemberWorkersData => ({
  runs: [], livePanes: null,
  helpers: ids.map((botId) => ({ id: `helper:${botId}`, botId, bot: "Scout", nick: "deploy", state: "working", since: 1 })),
});

it("uses the latest start even when two copies of a working bot change order", () => {
  const earlier = { id: "a", since: new Date(2026, 11, 27, 19, 41).getTime() };
  const later = { id: "a", since: new Date(2026, 11, 27, 20, 50).getTime() };
  for (const working of [[earlier, later], [later, earlier]]) {
    const roster = buildPeopleRoster({
      name: group.name, directory: [], instances: [], t: (key, vars) => translate("en", key, vars),
      room: { bots: [{ id: "a", name: "Scout" }], people: [], host: "Host", me: { id: "host", host: true }, working },
    });
    expect(roster.bots[0]?.since).toBe(later.since);
  }
});

it("refreshes a helper when its state changes under an unchanged bot", async () => {
  const roster = pair();
  const workers = helpers("a");
  await act(async () => root.render(createElement(PeoplePage, { roster, workers, maximized: false })));
  const status = () => host.querySelector("[data-member-worker] [data-worker-state]")?.textContent;
  expect(status()).toBe("Working");
  const waiting = helpers("a");
  await act(async () => root.render(createElement(PeoplePage, { roster, workers: { ...waiting, helpers: [{ ...waiting.helpers[0]!, state: "waiting" }] }, maximized: false })));
  expect(status()).toBe("Needs someone");
});

it("identifies which of two identically named bots a helper belongs to", async () => {
  await act(async () => root.render(createElement(PeoplePage, { roster: pair(), workers: helpers("a", "b"), maximized: false })));
  const names = [...host.querySelectorAll("[data-member-worker]")].map((row) => row.textContent);
  expect(names).toEqual([expect.stringContaining("Scout (Astra) · deploy"), expect.stringContaining("Scout (Opus) · deploy")]);
});

it("opens a folded card once when the requested worker arrives after the jump", async () => {
  const roster = pair();
  const focus = { workerId: "helper:b", seq: 7 };
  const render = (workers: MemberWorkersData, focusWorker?: typeof focus) =>
    act(async () => root.render(createElement(PeoplePage, { roster, workers, focusWorker, maximized: false })));
  await render(helpers("a"));
  const toggle = host.querySelector<HTMLButtonElement>("[data-member-toggle]")!;
  await act(async () => toggle.click());
  await render(helpers("a"), focus);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  await render(helpers("a", "b"), focus);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  await act(async () => toggle.click());
  await render(helpers("b"), focus);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
});

it("draws the person icon for an own row with no name, and still says Host", async () => {
  for (const profile of [undefined, { name: "" }]) {
    const row = await ownRow(profile);
    expect(row.querySelector("svg.lucide-user")).not.toBeNull();
    expect(row.textContent).toContain("Host");
  }
});

it("keeps initials for a named own row", async () => {
  const row = await ownRow({ name: "Mina Park" });
  expect(row.querySelector("svg.lucide-user")).toBeNull();
  expect(row.textContent).toContain("MP");
  expect(row.textContent).toContain("Mina Park");
});

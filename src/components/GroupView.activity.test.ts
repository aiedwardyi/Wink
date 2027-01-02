// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { isTeamRoom, type TeamRoom } from "@/lib/team-rooms";
import { SNAPSHOT_CACHE_KEY } from "@/state/snapshot-cache";
import { StoreProvider, type Group } from "@/state/store";
import * as scenes from "./ChatScene";
import { GroupView } from "./GroupView";
import { TeamRoomView } from "./TeamRoomView";

const remote = { id: "peer", name: "Orchid", color: "blue", owner: "person" };
const room = { name: "River", people: [{ id: "person", name: "Alex" }], joins: [], teamBots: [remote], working: [{ id: remote.id, since: 3 }] };
const group: TeamRoom = {
  id: "g", threadId: "gt", name: room.name, hosted: { roomId: "r" }, room, memberIds: [],
  defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1,
  messages: [{ id: "ask", at: 2, role: "user", kind: "text", text: "@Orchid hello", roomEntryId: "e" }],
};
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", class { close() {} });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 404 }));
  vi.stubGlobal("requestAnimationFrame", () => 0);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  delete document.documentElement.dataset.skin;
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const show = (group: Group) => act(async () => {
  const view = isTeamRoom(group) ? createElement(TeamRoomView, { group }) : createElement(GroupView, { group });
  root.render(createElement(StoreProvider, null, view));
});

it.each([0, 1])("shows the room name and animates a teammate's turn with %i local bots", async count => {
  const scene = vi.spyOn(scenes, "ChatScene").mockImplementation(() => createElement("div"));
  const bot = { id: "fern", threadId: "t-fern", name: "Fern", color: "green", modelSelection: { instanceId: "inst", model: "m" }, busy: false, messages: [] };
  const hosted = { ...group, memberIds: count ? [bot.id] : [] };
  localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({ bots: count ? [bot] : [], groups: [hosted], selectedId: hosted.id }));
  document.documentElement.dataset.skin = "multiplexer";
  await show(hosted);
  expect(host.querySelector("[data-room-title]")?.textContent).toBe(group.name);
  expect.soft(host.querySelector<HTMLElement>(".term-status[data-term-window]")?.dataset.termWindow).toBe(group.name);
  document.documentElement.dataset.skin = "glass-waves";
  await show({ ...hosted });
  expect.soft(scene.mock.calls.at(-1)?.[0].working).toBe(true);
  await show({ ...hosted, room: { ...room, working: [] } });
  expect(scene.mock.calls.at(-1)?.[0].working).toBe(false);
});

it("lights Arcade for a teammate's reply even without a local bot or handoff", async () => {
  document.documentElement.dataset.skin = "precision-arcade";
  await show({ ...group, botChain: 1 });
  expect(host.querySelector("[data-prompt-light]")).not.toBeNull();
  await show({ ...group, room: { ...room, working: [] } });
  expect(host.querySelector("[data-prompt-banner]")).not.toBeNull();
  expect(host.querySelector("[data-prompt-light]")).toBeNull();
  await show(group);
  expect(host.querySelector("[data-prompt-light]")).not.toBeNull();
});

it("keeps Arcade lit while three bots answer in one card", async () => {
  document.documentElement.dataset.skin = "precision-arcade";
  const memberIds = ["a", "b", "c"];
  const seats = memberIds.map(botId => ({ botId, name: botId, engine: "codex" }));
  for (const card of [false, true]) {
    await show({
      ...group, memberIds, hosted: undefined, room: undefined, busyBotId: null, working: true,
      messages: [{ id: "q", at: 1, role: "user", kind: "text", text: "@everyone train or bus?", council: card ? { seats } : undefined }],
      councils: card ? [{ id: "q", seats: { a: "asked", b: "asked", c: "asked" } }] : [],
      replying: memberIds.map(id => ({ id, since: 2, slot: id, lineId: "q", short: card || undefined })),
    });
    if (card) expect(host.querySelector("[data-council]")?.textContent).toContain("Asking 3 AIs");
    expect(host.querySelector("[data-prompt-light]")).not.toBeNull();
  }
});

it("keeps the half message when a person or the first bot joins, and when that bot leaves", async () => {
  const bot = { id: "fern", threadId: "t-fern", name: "Fern", color: "green", modelSelection: { instanceId: "inst", model: "m" }, busy: false, messages: [] };
  localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({ bots: [bot], groups: [group], selectedId: group.id }));
  const box = () => host.querySelector<HTMLTextAreaElement>("[data-orbit-composer]")!;
  const type = (text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), text);
    box().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await show(group);
  await type("the boat leaves");
  await show({ ...group, room: { ...room, people: [...room.people, { id: "second", name: "Mina" }] } });
  expect(box().value).toBe("the boat leaves");
  await show({ ...group, memberIds: [bot.id] });
  expect(box().value).toBe("the boat leaves");
  await type("the boat leaves at");
  await show(group);
  expect(box().value).toBe("the boat leaves at");
});

it.each([0, 1])("still shows a half message saved under the group alone, with %i local bots", async (count) => {
  localStorage.setItem("omb-drafts", JSON.stringify({ [group.id]: "the boat leaves" }));
  await show({ ...group, memberIds: count ? ["fern"] : [] });
  expect(host.querySelector<HTMLTextAreaElement>("[data-orbit-composer]")!.value).toBe("the boat leaves");
});

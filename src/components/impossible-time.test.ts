import "./ProfileFields.test-dom.ts";
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { I18nProvider } from "@/lib/i18n";
import type { MediaFile } from "@/lib/show-media";
import type { createTurnRail, TurnRail as Rail, TurnRailHooks } from "@/lib/turn-rail-view";
import { formatDateTime, formatTime, StoreProvider, type Group, type Message } from "@/state/store";
import { DaySeparator } from "./DaySeparator";
import { MediaFiles } from "./ShowMedia";
import { GroupListItem } from "./SidebarConversations";
import { TeamRoomTranscript } from "./TeamRoomRow";
import { TurnRail } from "./TurnRail";

const rail = vi.hoisted(() => {
  const made: TurnRailHooks[] = [];
  return { made };
});
// oxlint-disable-next-line anti-slop/no-module-mocking -- the rail needs a canvas; its day and time words are the app's own.
vi.mock("@/lib/turn-rail-view", () => ({
  createTurnRail: (...[, , hooks]: Parameters<typeof createTurnRail>): Rail => {
    rail.made.push(hooks);
    const nothing = () => {};
    return { setThread: nothing, setFollowing: nothing, setEnabled: nothing, setLatestShown: nothing, liveChanged: nothing, restyle: nothing, destroy: nothing };
  },
}));

// what a PC that already holds such a line reads back: NaN is kept as null, which a Date takes as 0
const TIMES = z.array(z.any()).parse(JSON.parse(JSON.stringify([1e300, -1e300, NaN])));

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  // no layout here; the media list reads as a 412 x 600 pane
  for (const [name, size] of [["clientWidth", 412], ["clientHeight", 600]] as const) vi.spyOn(HTMLElement.prototype, name, "get").mockReturnValue(size);
});
afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const words = (node: ReactNode) => renderToString(createElement(StoreProvider, null, createElement(I18nProvider, null, node)));

async function drawn(node: ReactNode) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, node)));
  const text = host.textContent ?? "";
  await act(async () => root.unmount());
  return text;
}

it.each(TIMES)("a stored line with the time %s is drawn in the list, the chat, the day row and the side pane", async (at) => {
  const message: Message = { id: "m1", role: "user", kind: "text", text: "tick", at };
  const group: Group = { id: "g1", threadId: "t1", name: "Lighthouse", memberIds: [], messages: [message], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1 };
  const file = (name: string, image: boolean): MediaFile => ({ key: name, name, at, src: image ? name : undefined, image });
  const list = words(createElement(GroupListItem, { group, density: "comfortable", joined: true, at, onMenu() {} }));
  const chat = words(createElement(TeamRoomTranscript, { onReply() {}, lines: [{ id: "m1", at, author: { kind: "host", id: "host", name: "Ari" }, text: "tick", files: [] }], mine: () => false, base: "/api/rooms/r1", label: "Lighthouse" }));
  const day = words(createElement(DaySeparator, { at }));
  const photos = await drawn(createElement(MediaFiles, { files: [file("a.png", true)], pickFor: "t1" }));
  const files = await drawn(createElement(MediaFiles, { files: [file("a.zip", false)], pickFor: "t1" }));
  await drawn(createElement(TurnRail, { threadId: "t1", messages: [message], scrollRef: { current: document.createElement("div") }, following: true, enabled: true, latestShown: false, onJump() {}, onLatest() {}, onWheel() {} }));
  const hooks = rail.made.at(-1)!;
  const times = [hooks.day(at), hooks.time(at), formatTime(at), formatDateTime(at)];

  expect(list).toContain("Lighthouse");
  expect(chat).toContain("tick");
  expect(files).toContain("a.zip");
  if (at !== null) expect(times).toEqual(["", "", "", ""]);
  expect([list, chat, day, photos, files, ...times].join(" ")).not.toMatch(/Invalid|NaN/);
});

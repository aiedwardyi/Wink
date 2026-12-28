// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import type { RoomLine } from "@/lib/team-rooms";
import type { Group, Message } from "@/state/store";

import { Transcript } from "./GroupView";
import { RoomTitle } from "./RoomTitle";
import { TeamRoomTranscript } from "./TeamRoomRow";

vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: { instances: [], config: null, bots: [], groups: [] }, dispatch: () => {} }),
  useStoreDispatch: () => () => {},
}));

const guest = { kind: "person" as const, id: `visitor-${"k".repeat(22)}`, name: "Kim (guest)" };
const mate = { kind: "person" as const, id: "p1", name: "Seo-yeon (guest)" };
const words = "**Look** ![x](https://spy.example/p.png) C:\\Windows\\win.ini file:///C:/x javascript:alert(1) https://haru.example/menu";
let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async () => Response.json({}));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
const render = (element: ReturnType<typeof createElement>) => act(async () => root.render(createElement(I18nProvider, null, element)));

const surfaces: [string, () => Promise<void>][] = [
  ["a group with bots", () => {
    const line = (id: string, author: typeof guest, text: string): Message => ({ id, role: "user", kind: "text", at: 1, text, author, roomEntryId: `e-${id}` }) as Message;
    const messages = [line("m1", guest, words), line("m2", mate, "Nice")];
    const group = { id: "g1", threadId: "t1", name: "Haru", memberIds: ["b1"], messages, hosted: { roomId: "r1" }, defaultResponder: { kind: "everyone" } } as unknown as Group;
    return render(createElement(Transcript, { group, members: [], messages, transcript: messages, streamingMessage: null, dock: null, onReply: () => {}, onMessageMenu: () => {}, workers: [] }));
  }],
  ["a group of people", () => {
    const line = (id: string, author: typeof guest, text: string): RoomLine => ({ id, at: 1, author, text, files: [] });
    return render(createElement(TeamRoomTranscript, { onReply: () => {}, lines: [line("m1", guest, words), line("m2", mate, "Nice")], mine: () => false, base: "/api/rooms/r1", label: "Haru" }));
  }],
];

it.each(surfaces)("shows a guest by name with a tag beside it, and a teammate as they are: %s", async (_where, open) => {
  await open();
  const names = [...host.querySelectorAll("[data-room-speaker]")];
  expect(names.map((name) => name.textContent)).toEqual(["Kim", "Seo-yeon (guest)"]);
  expect(names.map((name) => name.parentElement!.querySelector("[data-guest-tag]")?.textContent)).toEqual(["Guest", undefined]);
});

it.each(surfaces)("keeps a guest's words as text with web links only: %s", async (_where, open) => {
  await open();
  const line = host.querySelector('[data-mid="m1"] [data-orbit-message-content]') ?? host.querySelector('[data-mid="m1"]')!;
  expect(line.textContent).toContain(words);
  expect(line.querySelector("img, strong, [data-file-link]")).toBeNull();
  expect([...line.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual(["https://spy.example/p.png", "https://haru.example/menu"]);
});

it("marks the group's name while guests can read, with how many are here, and says it to a screen reader", async () => {
  await render(createElement(RoomTitle, { threadId: "t1", name: "Haru", guests: { since: 4, here: 2 } }));
  expect(host.querySelector("[data-guests-read]")!.textContent).toBe("Guests can read · 2");
  expect([...host.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"))).toEqual(["Haru, Open group details", "Guests can read, 2 here now"]);
  await render(createElement(RoomTitle, { threadId: "t1", name: "Haru", guests: { since: 4, here: 0 } }));
  expect(host.querySelector("[data-guests-read]")!.textContent).toBe("Guests can read");
});

it("leaves the title as it was with no guest link", async () => {
  await render(createElement(RoomTitle, { threadId: "t1", name: "Haru" }));
  expect(host.querySelector("[data-guests-read]")).toBeNull();
  expect(host.querySelector("button")!.getAttribute("aria-label")).toBe("Haru, Open group details");
  expect([...host.querySelector("[data-room-title]")!.children].map((child) => child.tagName)).toEqual(["BUTTON", "SPAN", "svg"]);
});

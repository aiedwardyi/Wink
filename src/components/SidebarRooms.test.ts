import "./ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { saveJoinedRoomPin } from "@/lib/sidebar-order";
import { useSidebarRooms } from "./SidebarRooms";

const state = vi.hoisted(() => ({ bots: [], groups: [] }));
vi.mock("@/state/store", () => ({ sameRows: () => Object.is, useStore: () => ({ state, dispatch: vi.fn() }), useStoreSelect: (select: (store: typeof state) => unknown) => select(state) }));
vi.mock("@/lib/i18n", async (original) => ({ ...await original<object>(), useI18n: () => ({ t: (key: string, values?: object) => [key, ...Object.values(values ?? {})].join(" ") }) }));
vi.mock("./SidebarConversations", () => ({ GroupListItem: () => null }));
vi.mock("@/lib/joined-rooms", () => ({ useJoinedRooms: () => rooms }));

const room = (roomId: string, id = "seat", host = true, pinned?: boolean) => ({
  roomId, status: "joined", link: "live", me: { id, host },
  state: { roomName: "Team", host: "Host", people: [], me: { id, host, pinned } },
});
let rooms = [room("one"), room("two")];
const roots: Root[] = [];
const key = "openmausbot.sidebarRooms.v1";
beforeEach(() => {
  vi.stubGlobal("localStorage", {
    getItem: (name: string) => window.localStorage.getItem(name),
    setItem: (name: string, value: string) => window.localStorage.setItem(name, value),
  });
  vi.stubGlobal("sessionStorage", window.sessionStorage);
});

function openView() {
  let view: ReturnType<typeof useSidebarRooms>;
  function View() {
    view = useSidebarRooms();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  roots.push(root);
  const render = () => act(() => { root.render(createElement(View)); });
  render();
  return {
    render,
    row: (id = "one") => view.rooms.find((item) => item.id === "joined:" + id)!,
    edit: () => {
      const { dispatch } = view;
      return (id: string, patch: { pinned?: boolean; section?: string }) =>
        act(() => { dispatch({ type: "patchGroup", groupId: "joined:" + id, patch }); });
    },
  };
}

function closeViews() {
  act(() => { for (const root of roots.splice(0)) root.unmount(); });
}

afterEach(() => {
  closeViews();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.sessionStorage.clear();
  rooms = [room("one"), room("two")];
});

it("shows a teammate's bot's link as its words, not the folder on their PC", () => {
  const text = "Here is [the plan](C:/Users/ada/work/plan.pdf)";
  rooms = [{ ...room("one"), lastEntry: { author: { kind: "bot", id: "b", name: "Atlas" }, text } } as (typeof rooms)[number]];
  expect(openView().row().bulletin).toBe("chrome.speakerPrefix Atlas Here is the plan");
});

it("names a guest without the mark the log keeps", () => {
  rooms = [{ ...room("one"), lastEntry: { author: { kind: "person", id: `visitor-${"k".repeat(22)}`, name: "Kim (guest)" }, text: "The second one" } } as (typeof rooms)[number]];
  expect(openView().row().bulletin).toBe("chrome.speakerPrefix Kim The second one");
});

it("uses a delayed host pin on a fresh phone only for its owner, without caching it as a choice", () => {
  const view = openView();
  expect(view.row().pinned).toBeFalsy();
  rooms = [room("one", "seat", true, true), room("two", "other", false, true)];
  view.render();
  expect(view.row().pinned).toBe(true);
  expect(view.row("two").pinned).toBeFalsy();
  rooms = [room("one", "seat", true, false)];
  view.render();
  expect(view.row().pinned).toBe(false);
  rooms = [room("one", "seat", true, true)];
  view.render();
  expect(view.row().pinned).toBe(true);
  rooms = [room("one", "other", false)];
  view.render();
  expect(view.row().pinned).toBeFalsy();
});

it("keeps explicit choices over host updates, including old layouts and offline rooms", () => {
  localStorage.setItem(key, JSON.stringify({ one: { pinned: false, section: "Work" }, two: { pinned: true } }));
  rooms = [room("one", "seat", true, true), room("two", "seat", true, false)];
  const view = openView();
  expect(view.row()).toMatchObject({ pinned: false, section: "Work" });
  expect(view.row("two").pinned).toBe(true);
  view.edit()("one", { pinned: true });
  rooms = [{ ...room("one"), link: "offline" }];
  view.render();
  expect(view.row().pinned).toBe(true);
  view.edit()("one", { pinned: false });
  closeViews();
  rooms = [room("one", "seat", true, true)];
  expect(openView().row()).toMatchObject({ pinned: false, section: "Work" });
});

it.each(["one", "two"])("preserves a pin and an unpin when another view moves %s from an older snapshot", (id) => {
  const first = openView();
  const second = openView();
  const move = second.edit();
  first.edit()("one", { pinned: true });
  move(id, { section: "Work" });
  closeViews();
  const a = openView();
  const b = openView();
  for (const view of [a, b]) {
    expect(view.row().pinned).toBe(true);
    expect(view.row(id).section).toBe("Work");
  }
  const stale = b.edit();
  a.edit()("one", { pinned: false });
  stale(id, { section: "Next" });
  closeViews();
  for (const view of [openView(), openView()]) {
    expect(view.row().pinned).toBe(false);
    expect(view.row(id).section).toBe("Next");
  }
});

it("keeps a failed pin and unpin through tab reload and reconnect", () => {
  vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("full"); });
  for (const pinned of [true, false]) {
    const view = openView();
    view.edit()("one", { pinned });
    expect(view.row().pinned).toBe(pinned);
    closeViews();
    const reload = openView();
    expect(reload.row().pinned).toBe(pinned);
    rooms = [room("one", "seat", true, !pinned)];
    reload.render();
    expect(reload.row().pinned).toBe(pinned);
    closeViews();
  }
});

it.each([key, "openmausbot.sidebarRoomPin.v1:one:seat"])("keeps the pin and section if a combined move cannot save %s", (blocked) => {
  const view = openView();
  view.edit()("one", { section: "Work" });
  view.edit()("one", { pinned: true });
  vi.spyOn(localStorage, "setItem").mockImplementation((name, value) => {
    if (name === blocked) throw new Error("full");
    window.localStorage.setItem(name, value);
  });
  view.edit()("one", { section: "Field", pinned: false });
  expect(view.row()).toMatchObject({ section: "Work", pinned: true });
  closeViews();
  expect(openView().row()).toMatchObject({ section: "Work", pinned: true });
});

it("saves a move out of inherited pins only for the moving seat", () => {
  rooms = [room("one", "seat", true, true), room("two")];
  saveJoinedRoomPin("one", "other", true);
  const view = openView();
  view.edit()("two", { section: "Work" });
  expect(view.row().pinned).toBe(true);
  view.edit()("one", { section: "Field", pinned: false });
  closeViews();
  const reload = openView();
  expect(reload.row()).toMatchObject({ pinned: false, section: "Field" });
  expect(reload.row("two").section).toBe("Work");
  rooms = [room("one", "other", false)];
  reload.render();
  expect(reload.row().pinned).toBe(true);
});

it.each(["full", "blocked"])("keeps earlier section moves in the window while storage is %s and saves them once it works", (storage) => {
  vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("full"); });
  if (storage === "blocked") vi.spyOn(localStorage, "getItem").mockImplementation(() => { throw new Error("blocked"); });
  const view = openView();
  view.edit()("one", { section: "Work" });
  view.edit()("two", { section: "Next" });
  expect(view.row().section).toBe("Work");
  expect(view.row("two").section).toBe("Next");
  vi.restoreAllMocks();
  view.edit()("two", { section: "Later" });
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ one: { section: "Work" }, two: { section: "Later" } });
});

it.each(["legacy", "new", "legacy at quota"])("never transfers a %s local pin to a different seat in the same room", (source) => {
  if (source !== "new") localStorage.setItem(key, JSON.stringify({ one: { pinned: true } }));
  if (source === "legacy at quota") vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("full"); });
  const view = openView();
  if (source === "new") view.edit()("one", { pinned: true });
  expect(view.row().pinned).toBe(true);
  rooms = [room("one", "other", false)];
  view.render();
  expect(view.row().pinned).toBeFalsy();
  rooms = [room("one")];
  view.render();
  expect(view.row().pinned).toBe(true);
});

it("retires a failed tab pin after a newer explicit unpin in another tab", () => {
  saveJoinedRoomPin("one", "seat", false);
  const view = openView();
  vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => { throw new Error("full"); });
  view.edit()("one", { pinned: true });
  expect(view.row().pinned).toBe(true);
  const pending = Object.entries(sessionStorage);
  expect(pending).toHaveLength(1);
  closeViews();
  saveJoinedRoomPin("one", "seat", false);
  for (const [name, value] of pending) sessionStorage.setItem(name, value);
  expect(openView().row().pinned).toBe(false);
});

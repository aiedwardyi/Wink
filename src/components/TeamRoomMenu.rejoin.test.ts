// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";

const store = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStoreDispatch: () => store.dispatch,
  useStoreRead: () => () => ({ groups: [], bots: [] }),
  useStore: () => ({ state: { config: { profile: { name: "Mina" } }, groups: [], bots: [] }, dispatch: store.dispatch }),
}));
vi.mock("@/lib/joined-rooms", async (original) => ({
  ...await original<typeof import("@/lib/joined-rooms")>(),
  useJoinedRooms: () => [{ roomId: "r1", status: "left" }],
  noteJoinedRoom: vi.fn(),
}));

import type { Group } from "@/state/store";
import { TeamRoomDialogs, TeamRoomSidebarActions } from "./TeamRoomMenu";

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

async function openRejoin() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const posts: Array<{ path: string; body: unknown }> = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    posts.push({ path, body });
    return Response.json({ error: "bad-code" }, { status: 400 });
  }));
  // SAFETY: the rail actions read only id and name of a joined room.
  const group = { id: "joined:r1", name: "Launch" } as Group;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(I18nProvider, null, createElement(TeamRoomSidebarActions, { group, onClose: () => {} }), createElement(TeamRoomDialogs))));
  await act(async () => [...document.querySelectorAll("button")].find((button) => button.textContent === "Rejoin")!.click());
  const box = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
  const type = async (text: string) => {
    for (let i = 1; i <= text.length; i++) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, text.slice(0, i));
        box.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
  };
  const rejoins = () => posts.filter((post) => post.path === "/api/joined/rooms/r1/rejoin" && post.body).map((post) => post.body);
  return { box, type, rejoins, unmount: () => act(async () => root.unmount()) };
}

describe("Rejoin", () => {
  it("does not open the room after its menu was closed", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let answer!: (response: Response) => void;
    vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => { answer = resolve; }));
    const group = { id: "joined:r1", name: "Launch" } as Group;
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(createElement(I18nProvider, null, createElement(TeamRoomSidebarActions, { group, onClose: () => {} }))));
    await act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent === "Rejoin")!.click());
    await act(async () => root.unmount());
    store.dispatch.mockClear();
    await act(async () => answer(Response.json({ room: { roomId: "r1", status: "joined" } })));
    expect(store.dispatch).not.toHaveBeenCalledWith({ type: "select", id: group.id });
  });

  it("waits for all eight typed characters before it sends", async () => {
    const ui = await openRejoin();
    await ui.type("ABCD2345");
    expect(ui.rejoins()).toEqual([{ code: "ABCD2345" }]);
    await ui.unmount();
  });

  it("sends a typed 6-character code on Enter", async () => {
    const ui = await openRejoin();
    await ui.type("ABCD23");
    expect(ui.rejoins()).toEqual([]);
    await act(async () => ui.box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(ui.rejoins()).toEqual([{ code: "ABCD23" }]);
    await ui.unmount();
  });

  it("takes the host's fresh short code", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const posts: Array<{ path: string; body: unknown }> = [];
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      posts.push({ path, body });
      if (body?.code) return Response.json({ room: { roomId: "r1", status: "joined" } });
      return Response.json({ error: "bad-code" }, { status: 400 });
    }));
    // SAFETY: the rail actions read only id and name of a joined room.
    const group = { id: "joined:r1", name: "Launch" } as Group;
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(createElement(I18nProvider, null, createElement(TeamRoomSidebarActions, { group, onClose: () => {} }), createElement(TeamRoomDialogs))));
    await act(async () => [...document.querySelectorAll("button")].find((button) => button.textContent === "Rejoin")!.click());
    const box = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
    await act(async () => {
      const event = new Event("paste", { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
      event.clipboardData = { getData: () => " abcd2345 " };
      box.dispatchEvent(event);
    });
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(posts.at(-1)).toEqual({ path: "/api/joined/rooms/r1/rejoin", body: { code: "ABCD2345" } });
    await act(async () => root.unmount());
  });
});

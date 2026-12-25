// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { applyLocale, I18nProvider } from "@/lib/i18n";
import { en, ko } from "@/lib/i18n-catalog";

const store = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStoreRead: () => () => ({ groups: [], bots: [] }),
  useStoreDispatch: () => store.dispatch,
  useStore: () => ({ state: { config: { profile: { name: "Eddie" } }, groups: [], bots: [] }, dispatch: store.dispatch }),
}));

import type { Group } from "@/state/store";
import { confirmRoomDelete, TeamRoomDialogs, TeamRoomMenuItems } from "./TeamRoomMenu";

afterEach(() => {
  applyLocale("en");
  localStorage.clear();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("+ menu room items", () => {
  it("gives Join group the shared hover and focus surface", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(TeamRoomMenuItems, { onPick: () => {} })));
      const row = host.querySelector("button")!;
      expect(row.className).toContain("hover:bg-control");
      expect(row.className).toContain("focus-visible:bg-control");
    } finally { act(() => root.unmount()); }
  });

  it.each([["en", "Join group"], ["ko", "그룹 참여"]] as const)("offers only Join group in %s", async (locale, label) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    localStorage.setItem("omb-locale", locale);
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(createElement(I18nProvider, null, createElement(TeamRoomMenuItems, { onPick: () => undefined }))));
    expect([...document.querySelectorAll("button")].map((button) => button.textContent)).toEqual([label]);
    await act(async () => root.unmount());
  });

  it.each(["en", "ko"] as const)("opens this PC's own room and closes the sheet instead of joining it, in %s", async (locale) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "own-room", groupId: "g-tk" }), { status: 409 })));
    localStorage.setItem("omb-locale", locale);
    store.dispatch.mockClear();
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(createElement(I18nProvider, null, createElement(TeamRoomMenuItems, { onPick: () => undefined }), createElement(TeamRoomDialogs))));
    await act(async () => document.querySelector("button")!.click());
    await act(async () => {
      const event = new Event("paste", { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
      event.clipboardData = { getData: () => "ABCDEF" };
      document.querySelector("[data-join-boxes] input")!.dispatchEvent(event);
    });
    expect(store.dispatch).toHaveBeenCalledWith({ type: "select", id: "g-tk" });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.querySelector('[role="alert"]')).toBeNull();
    await act(async () => root.unmount());
  });

  it("drops the separate team room create strings", () => {
    for (const catalog of [en, ko]) {
      expect(catalog).not.toHaveProperty("teamRoom.new");
      expect(catalog).not.toHaveProperty("teamRoom.create");
      expect(catalog).not.toHaveProperty("teamRoom.namePlaceholder");
    }
  });
});

describe("Delete group", () => {
  it("asks before deleting a group on this PC only, and Cancel keeps it", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ configured: false })));
    store.dispatch.mockClear();
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(createElement(I18nProvider, null, createElement(TeamRoomDialogs))));
    // SAFETY: confirmRoomDelete reads only id, name and hosted.
    const group = { id: "g1", name: "Launch" } as Group;
    const choose = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((button) => button.textContent === label)!;
    await act(async () => confirmRoomDelete(group));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("This deletes Launch with all its tasks and chats. This cannot be undone.");
    await act(async () => choose("Cancel").click());
    expect(store.dispatch).not.toHaveBeenCalled();
    await act(async () => confirmRoomDelete(group));
    await act(async () => choose("Delete").click());
    expect(store.dispatch).toHaveBeenCalledWith({ type: "deleteGroup", groupId: "g1" });
    await act(async () => root.unmount());
  });

  it("waits for the sync check before asking, and the text stays put", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let answer!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; })));
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(createElement(I18nProvider, null, createElement(TeamRoomDialogs))));
    // SAFETY: confirmRoomDelete reads only id, name and hosted.
    await act(async () => confirmRoomDelete({ id: "g2", name: "Launch" } as Group));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => answer(Response.json({ configured: true, syncChats: true })));
    const text = document.querySelector('[role="dialog"]')?.textContent;
    expect(text).toContain("This deletes Launch on all your PCs. This cannot be undone.");
    await act(async () => { await Promise.resolve(); });
    expect(document.querySelector('[role="dialog"]')?.textContent).toBe(text);
    await act(async () => root.unmount());
  });
});

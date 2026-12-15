// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { StoreProvider, type Group } from "@/state/store";
import { GroupView } from "./GroupView";
import { JoinedRoomView } from "./JoinedRoomView";

const room = vi.hoisted(() => ({
  roomId: "room", status: "joined", link: "live", me: { id: "me", name: "Guest" },
  state: { roomName: "Crew", host: "Host", people: [], bots: [{ id: "b", name: "Helper", color: "blue", owner: "other" }] },
  entries: [], working: [] as { id: string; since: number }[],
}));

vi.mock("@/lib/joined-rooms", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/joined-rooms")>(),
  useJoinedRoom: () => room,
}));

vi.mock("./ChatScene", () => ({
  sceneOf: () => "glass-waves",
  ChatScene: ({ working }: { working: boolean }) => createElement("div", { "data-busy": working }),
}));

it.each(["host", "joined"])("moves the %s scene while a teammate's bot works", async kind => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", class { close() {} });
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 404 }));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    for (const busy of [false, true, false]) {
      room.working = busy ? [{ id: "b", since: Date.now() }] : [];
      const group: Group = {
        id: "crew", name: "Crew", threadId: "thread", memberIds: [], defaultResponder: { kind: "everyone" },
        createdAt: 1, setupCompletedAt: 1, unread: false, bulletin: "", messages: [], hosted: { roomId: room.roomId },
        room: { name: "Crew", people: [], joins: [], teamBots: room.state.bots, working: room.working },
      };
      await act(async () => root.render(createElement(StoreProvider, null, kind === "host"
        ? createElement(GroupView, { group }) : createElement(JoinedRoomView, { roomId: room.roomId }))));
      expect(Boolean(host.querySelector("[data-turn-mascot]"))).toBe(busy);
      expect(host.querySelector("[data-busy]")?.getAttribute("data-busy")).toBe(String(busy));
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

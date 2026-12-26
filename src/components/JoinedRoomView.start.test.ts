// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { noteChatShown } from "@/lib/cold-open-timing";
import { forgetJoinedRoom } from "@/lib/joined-rooms";
import { StoreProvider } from "@/state/store";
import { JoinedRoomView } from "./JoinedRoomView";

vi.mock("@/lib/cold-open-timing", async (original) => ({ ...await original<typeof import("@/lib/cold-open-timing")>(), noteChatShown: vi.fn() }));

class Stream {
  static last: Stream;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  close() {}
  constructor() { Stream.last = this; }
}

let host: HTMLDivElement;
let root: Root;
let answers: Response[];

beforeEach(() => {
  vi.mocked(noteChatShown).mockClear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  window.location.href = "http://127.0.0.1/";
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/api/joined/rooms/r1") return answers.shift()!;
    if (path.startsWith("/api/bots?")) return Response.json({ bots: [], groups: [], cursor: "s:1" });
    return Response.json({}, { status: 404 });
  }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  forgetJoinedRoom("r1");
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("shows the last lines and the name of the group before the first read of the next start answers", async () => {
  const view = () => createElement(StoreProvider, null, createElement(JoinedRoomView, { roomId: "r1" }));
  const lines = { room: {
    roomId: "r1", status: "joined", link: "live", me: { id: "me", name: "Guest" }, working: [{ id: "bot", since: 1 }],
    state: { roomName: "Team", host: "Host", people: [], bots: [{ id: "bot", name: "Scout", color: "blue" }] },
    entries: Array.from({ length: 60 }, (_, i) => ({ seq: i + 1, id: `e${i + 1}`, at: i + 1, author: { kind: "host", id: "host", name: "Host" }, text: `Line ${i + 1}.` })),
  } };
  answers = [Response.json(lines), Response.json(lines), Response.json(lines)];
  await act(async () => root.render(view()));
  await act(async () => Stream.last.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "s:1" }) }));
  await vi.waitFor(() => expect(host.textContent).toContain("Line 60."));
  expect(host.textContent).toContain("Scout is working");
  await act(async () => window.dispatchEvent(new Event("pagehide")));
  await act(async () => root.unmount());
  forgetJoinedRoom("r1");

  answers = [new Promise<Response>(() => {}) as never];
  root = createRoot(host);
  await act(async () => root.render(view()));
  expect(host.textContent).toContain("Line 60.");
  expect(host.textContent).toContain("Team");
  expect(host.textContent).toContain("Connecting");
  expect(host.textContent).not.toContain("Scout is working");
  expect(JSON.parse(localStorage.getItem("omb-snapshot-v2")!).joinedRoom.entries).toHaveLength(50);
});

it("offers no reaction and no pin on saved lines until this PC's own read answers", async () => {
  const view = () => createElement(StoreProvider, null, createElement(JoinedRoomView, { roomId: "r1" }));
  const lines = { room: {
    roomId: "r1", status: "joined", link: "live", me: { id: "me", name: "Guest" }, canReact: true, state: { roomName: "Team", host: "Host", people: [] },
    entries: [{ seq: 1, id: "e1", at: 1, author: { kind: "host", id: "host", name: "Host" }, text: "Hello all", reactions: [{ emoji: "👍", by: "host" }] }],
  } };
  const offered = async () => {
    const row = host.querySelector<HTMLElement>('[data-mid="e1"]')!;
    await act(async () => row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })));
    return { chip: !row.querySelector("[data-message-reactions]")!.classList.contains("pointer-events-none"), menu: Boolean(document.querySelector("[data-menu-expand]")), pin: Boolean(document.querySelector("[data-menu-pin]")) };
  };
  answers = [Response.json(lines), Response.json(lines), Response.json(lines)];
  await act(async () => root.render(view()));
  await act(async () => Stream.last.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "s:1" }) }));
  await vi.waitFor(() => expect(host.textContent).toContain("Hello all"));
  await act(async () => window.dispatchEvent(new Event("pagehide")));
  await act(async () => root.unmount());
  forgetJoinedRoom("r1");
  const saved = JSON.parse(localStorage.getItem("omb-snapshot-v2")!);
  expect(saved.joinedRoom).not.toHaveProperty("canReact");

  localStorage.setItem("omb-snapshot-v2", JSON.stringify({ ...saved, joinedRoom: { ...saved.joinedRoom, canReact: true } }));
  let answer!: (response: Response) => void;
  answers = [new Promise<Response>((resolve) => { answer = resolve; }) as never];
  root = createRoot(host);
  await act(async () => root.render(view()));
  expect(await offered()).toEqual({ chip: false, menu: false, pin: false });
  await act(async () => answer(Response.json(lines)));
  await vi.waitFor(async () => expect(await offered()).toEqual({ chip: true, menu: true, pin: true }));
});

it("shows a group's saved lines after a failed first read and tells the start they are drawn", async () => {
  const lines = { room: {
    roomId: "r1", status: "joined", link: "live", me: { id: "me", name: "Guest" }, state: { roomName: "Team", host: "Host", people: [] },
    entries: [{ seq: 1, id: "e1", at: 1, author: { kind: "host", id: "host", name: "Host" }, text: "Hello all" }],
  } };
  answers = [Response.json({}, { status: 503 }), Response.json(lines), Response.json(lines)];
  await act(async () => root.render(createElement(StoreProvider, null, createElement(JoinedRoomView, { roomId: "r1" }))));
  await vi.waitFor(() => expect(answers).toHaveLength(2));
  expect(host.textContent).not.toContain("Hello all");
  await act(async () => Stream.last.onopen!());
  await vi.waitFor(() => expect(host.textContent).toContain("Hello all"));
  expect(vi.mocked(noteChatShown).mock.calls.flat().filter(Boolean)).toEqual([]);
  await act(async () => Stream.last.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "s:1" }) }));
  await vi.waitFor(() => expect(noteChatShown).toHaveBeenCalledWith("r1"));
});

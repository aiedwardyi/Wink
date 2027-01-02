// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { Guest } from "@/guest/Guest";
import { forgetJoinedRoom } from "@/lib/joined-rooms";
import { StoreProvider } from "@/state/store";
import { JoinedRoomView } from "./JoinedRoomView";

const line = "Meet at the west gate.";
const group = "Saturday walk";
const me = { id: "visitor-1", name: "Kim" };
const host = "Jun";
const bots = [{ id: "mira", name: "Mira", color: "blue" }];
const message = { seq: 1, id: "line1", at: 1, author: { kind: "host", id: "host", name: host }, text: line };
const noOffer = () => expect(document.body.textContent).not.toMatch(/Desktop|Downloads|file names|Make me something|바탕\s*화면|다운로드/i);

class Stream {
  static latest: Stream;
  onmessage?: (event: { data: string }) => void;
  constructor() { Stream.latest = this; }
  close() {}
}

let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(window, "matchMedia").mockImplementation(query => ({
    matches: query.includes("max-width") || query.includes("reduce"), media: query, onchange: null,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
  }));
  window.location.href = "https://abcdefghijklmnop.wink.test/";
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  forgetJoinedRoom("walk");
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("shows a teammate who opens the group the team's messages, no file invitation", async () => {
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === "/api/joined/rooms/walk") return Response.json({ room: {
      roomId: "walk", status: "joined", link: "live", me, entries: [message],
      state: { roomName: group, host, people: [], bots },
    } });
    if (url.startsWith("/api/bots?")) return Response.json({ bots: [], groups: [], cursor: "s:1" });
    return Response.json({}, { status: 404 });
  });
  await act(async () => root.render(createElement(StoreProvider, null, createElement(JoinedRoomView, { roomId: "walk" }))));
  await act(async () => Stream.latest.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "s:1" }) }));
  await vi.waitFor(() => expect(document.body.textContent).toContain(line));
  expect(document.body.textContent).toContain(group);
  noOffer();
});

it("gives a guest who enters a name only the group conversation", async () => {
  location.hash = "#guest-lnk-00." + "s".repeat(43);
  let feed: ReadableStreamDefaultController<Uint8Array> | undefined;
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.includes("/stream")) return new Response(new ReadableStream({ start(controller) { feed = controller; } }), { headers: { "content-type": "text/event-stream" } });
    if (url.includes("/join")) return Response.json({ me, group, host, key: "wgk_" + "k".repeat(43) });
    return Response.json({ group, host });
  });
  await act(async () => root.render(createElement(Guest)));
  await vi.waitFor(() => expect(document.body.textContent).toContain(group));
  noOffer();
  const input = document.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, me.name);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await vi.waitFor(() => expect(Boolean(feed)).toBe(true));
  const frame = { kind: "open", state: { me, group, host, people: [], bots, working: [] }, lines: [message], more: false, reset: false };
  await act(async () => feed!.enqueue(new TextEncoder().encode("data: " + JSON.stringify(frame) + "\n\n")));
  await vi.waitFor(() => expect(document.body.textContent).toContain(line));
  noOffer();
});

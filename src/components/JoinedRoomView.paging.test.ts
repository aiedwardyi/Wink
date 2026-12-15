// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { forgetJoinedRoom, noteJoinedFrame } from "@/lib/joined-rooms";
import type { JoinedEntry } from "@/lib/team-rooms";
import { StoreProvider } from "@/state/store";
import { JoinedRoomView } from "./JoinedRoomView";

const ROW = 50;
const VIEW = 500;
const line = (seq: number): JoinedEntry => ({ seq, id: `e${seq}`, at: seq, author: { kind: "host", id: "host", name: "Host" }, text: `line ${seq}` });
const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => line(from + index));

let host: HTMLDivElement;
let root: Root;
let held: JoinedEntry[];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", undefined);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  // The route's own answer: the newest `limit` rows, and every row since `from`.
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const url = new URL(path, "http://wink");
    if (url.pathname === "/api/joined/rooms/r1/older") return Response.json({ more: held[0]!.seq < JSON.parse(String(init!.body)).before });
    if (url.pathname !== "/api/joined/rooms/r1") return Response.json({}, { status: 404 });
    const from = Number(url.searchParams.get("from")) || Infinity;
    const newest = held.slice(-(Number(url.searchParams.get("limit")) || 200));
    const entries = newest[0]!.seq > from ? held.filter((entry) => entry.seq >= from) : newest;
    return Response.json({ room: {
      roomId: "r1", status: "joined", link: "live", me: { id: "me", name: "Guest" },
      state: { roomName: "Team", host: "Host", people: [] }, entries, hasMore: entries[0]!.seq > 1,
    } });
  }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  forgetJoinedRoom("r1");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const rows = () => [...host.querySelectorAll<HTMLElement>("[data-mid]")];
const shown = () => [rows()[0]?.dataset.mid, rows().at(-1)?.dataset.mid, rows().length];
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve)); });

/** Opens the room with fixed row heights, since the test page has no layout. */
async function open() {
  await act(async () => root.render(createElement(StoreProvider, null, createElement(JoinedRoomView, { roomId: "r1" }))));
  await settle();
  const pane = host.querySelector<HTMLElement>("[data-team-room-transcript]")!;
  let top = Infinity;
  Object.defineProperties(pane, {
    clientHeight: { get: () => VIEW }, scrollHeight: { get: () => rows().length * ROW },
    scrollTop: { get: () => Math.max(0, Math.min(rows().length * ROW - VIEW, top)), set: (value: number) => { top = value; } },
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === pane) return new DOMRect(0, 0, 0, VIEW);
    const at = rows().indexOf(this);
    return at < 0 ? new DOMRect() : new DOMRect(0, at * ROW - pane.scrollTop, 0, ROW);
  });
  const scrollTo = async (value: number) => {
    await act(async () => {
      const wheel = new Event("wheel", { bubbles: true });
      Object.defineProperty(wheel, "deltaY", { value: value - pane.scrollTop });
      pane.dispatchEvent(wheel);
      pane.scrollTop = value;
      pane.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await settle();
  };
  /** Scrolls up until the row with this number opens. */
  const readBackTo = async (seq: number) => {
    for (let tries = 0; tries < 20 && rows()[0]!.dataset.mid !== `e${seq}`; tries++) await scrollTo(0);
    expect(rows()[0]!.dataset.mid).toBe(`e${seq}`);
  };
  return { pane, scrollTo, readBackTo };
}

const arrive = async (entries: JoinedEntry[]) => {
  held = [...held, ...entries];
  await act(async () => noteJoinedFrame("r1"));
  await settle();
};

it("keeps the older messages a reader has open while new ones arrive", async () => {
  held = lines(1, 1000);
  const { pane, scrollTo, readBackTo } = await open();
  await readBackTo(601);
  await scrollTo(120);
  await arrive(lines(1001, 1003));
  expect(shown()).toEqual(["e601", "e1003", 403]);

  // A long read gathers more than a page of new messages. Older ones still open above.
  await arrive(lines(1004, 1250));
  expect(shown()).toEqual(["e601", "e1250", 650]);
  await scrollTo(0);
  expect(shown()).toEqual(["e401", "e1250", 850]);

  // Back at the newest message the list is short again.
  await scrollTo(pane.scrollHeight);
  await arrive([line(1251)]);
  expect(shown()).toEqual(["e402", "e1251", 850]);
});

it("replaces the open messages when the room starts over", async () => {
  held = lines(1, 1000);
  const { scrollTo, readBackTo } = await open();
  await readBackTo(601);
  await scrollTo(120);
  held = [];
  await arrive(lines(1, 12));
  expect(shown()).toEqual(["e1", "e12", 12]);
});

it("opens the older page when many new messages land while it loads", async () => {
  held = lines(1, 1000);
  const { scrollTo, readBackTo } = await open();
  await readBackTo(601);
  held = [...held, ...lines(1001, 1250)];
  await scrollTo(0);
  expect(shown()).toEqual(["e401", "e1250", 850]);
  await arrive([line(1251)]);
  expect(shown()).toEqual(["e401", "e1251", 851]);
});

it("holds the reader's place when an older page and a new message arrive together", async () => {
  held = lines(1, 1000);
  const { scrollTo, readBackTo } = await open();
  await readBackTo(801);
  // Already here when the reader reaches the top, so the answer with the older page carries it too.
  held = [...held, line(1001)];
  await scrollTo(30);
  expect(shown()).toEqual(["e601", "e1001", 401]);
  expect(rows().find((row) => row.dataset.mid === "e802")!.getBoundingClientRect().top).toBe(ROW - 30);
});

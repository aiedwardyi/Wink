// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { forgetJoinedRoom, noteJoinedFrame } from "@/lib/joined-rooms";
import type { JoinedEntry, RoomQuestion } from "@/lib/team-rooms";
import { StoreProvider } from "@/state/store";
import { JoinedRoomView } from "./JoinedRoomView";

const ROW = 50;
const VIEW = 500;
const line = (seq: number): JoinedEntry => ({ seq, id: `e${seq}`, at: seq, author: { kind: "host", id: "host", name: "Host" }, text: `line ${seq}` });
const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => line(from + index));

let host: HTMLDivElement;
let root: Root;
let held: JoinedEntry[];
let olderAsks: number[];
let gate: Promise<void> | undefined;
let questions: RoomQuestion[];

beforeEach(() => {
  questions = [];
  olderAsks = [];
  gate = undefined;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", undefined);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  // The route's own answer: the newest `limit` rows, and every row since `from`.
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const url = new URL(path, "http://wink");
    if (url.pathname === "/api/joined/rooms/r1/older") {
      const { before } = JSON.parse(String(init!.body));
      olderAsks.push(before);
      return Response.json({ more: held[0]!.seq < before });
    }
    if (url.pathname !== "/api/joined/rooms/r1") return Response.json({}, { status: 404 });
    const from = Number(url.searchParams.get("from")) || Infinity;
    const newest = held.slice(-(Number(url.searchParams.get("limit")) || 200));
    const entries = newest[0]!.seq > from ? held.filter((entry) => entry.seq >= from) : newest;
    const answer = Response.json({ room: {
      roomId: "r1", status: "joined", link: "live", me: { id: "me", name: "Guest" },
      state: { roomName: "Team", host: "Host", people: [] }, entries, hasMore: entries[0]!.seq > 1, questions,
    } });
    await gate;
    return answer;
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
const shown = () => rows().map((row) => Number(row.dataset.mid!.slice(1)));
/** The row in the middle of the view and where it sits. */
const spot = () => {
  const row = rows().find((each) => each.getBoundingClientRect().bottom > VIEW / 2)!;
  return [row.dataset.mid, row.getBoundingClientRect().top];
};
/** What React last drew each row with: a new object each time the row draws. */
const drawings = () => new Map(rows().map((row) => [Number(row.dataset.mid!.slice(1)), Object.entries(row).find(([key]) => key.startsWith("__reactProps$"))?.[1]]));
const drawnBy = async (change: () => Promise<void>) => {
  const before = drawings();
  await change();
  return [...drawings()].filter(([seq, drawing]) => !before.has(seq) || before.get(seq) !== drawing).map(([seq]) => seq);
};
const inOrder = (seqs: number[]) => seqs.every((seq, index) => !index || seq === seqs[index - 1]! + 1);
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
  /** Scrolls up until the row with this number opens, and tells every row passed on the way. */
  const readBackTo = async (seq: number, between?: () => Promise<void>) => {
    const seen = new Set(shown());
    for (let tries = 0; tries < 40 && !shown().includes(seq); tries++) {
      await scrollTo(0);
      await between?.();
      expect(inOrder(shown())).toBe(true);
      for (const each of shown()) seen.add(each);
    }
    expect(shown()).toContain(seq);
    return [...seen].sort((a, b) => a - b);
  };
  return { pane, scrollTo, readBackTo };
}

const arrive = async (entries: JoinedEntry[]) => {
  held = [...held, ...entries];
  await act(async () => noteJoinedFrame("r1"));
  await settle();
};

it.each([
  ["the line it wrote with it", 990, "e991"],
  ["the line that asked it, when it wrote none", 985, "e985"],
  ["the line that asked it, paged in", 500, "e500"],
])("lands a tap on my own bot's question on %s", async (_name, asked, target) => {
  const wrote = asked === 985 ? 0 : asked + 1;
  held = lines(1, 1000).map((entry) => (entry.seq === wrote ? { ...entry, author: { kind: "bot", id: "b1", name: "Scout" }, replyToId: `e${asked}` } : entry));
  questions = [{ id: "q1", botId: "b1", at: 2000, text: "Which hall?", options: ["North"], askId: `e${asked}`, own: true }];
  await open();
  const body = host.querySelector<HTMLElement>("[data-question-body]")!;
  expect(body.className).toContain("cursor-pointer");
  await act(async () => body.click());
  await vi.waitFor(async () => {
    await settle();
    expect(host.querySelector(".ring-2")?.closest<HTMLElement>("[data-mid]")?.dataset.mid).toBe(target);
  });
});

it("holds the row being read while new messages arrive, more than a page of them too", async () => {
  held = lines(1, 1000);
  const { pane, scrollTo } = await open();
  await scrollTo(pane.scrollTop - 700);
  const reading = spot();
  for (let seq = 1001; seq <= 1040; seq++) {
    await arrive([line(seq)]);
    expect(spot()).toEqual(reading);
  }
  await arrive(lines(1041, 1300));
  expect(spot()).toEqual(reading);
  expect(host.querySelector("[data-jump-latest]")).toBeTruthy();

  await act(async () => host.querySelector<HTMLElement>("[data-jump-latest]")!.click());
  await settle();
  expect(shown().at(-1)).toBe(1300);
  await arrive([line(1301)]);
  expect(shown().at(-1)).toBe(1301);
  expect(host.querySelector("[data-jump-latest]")).toBeNull();
});

it("holds the row being read when the answer was asked for before the reader left the newest message", async () => {
  held = lines(1, 1000);
  const { pane, scrollTo } = await open();
  let answer = () => {};
  gate = new Promise((resolve) => { answer = resolve; });
  await arrive(lines(1001, 1190));
  await scrollTo(pane.scrollTop - 700);
  const reading = spot();
  await act(async () => answer());
  await settle();
  expect(spot()).toEqual(reading);
});

it("opens every older page once and in order while new messages keep arriving", async () => {
  held = lines(1, 1000);
  const { readBackTo } = await open();
  let next = 1001;
  const seen = await readBackTo(1, () => arrive([line(next++)]));
  expect(seen.slice(0, 1000)).toEqual(lines(1, 1000).map((each) => each.seq));
  expect(olderAsks).toEqual([801, 601, 401, 201]);
});

it("opens the older page when many new messages land while it loads", async () => {
  held = lines(1, 1000);
  const { scrollTo, readBackTo } = await open();
  await readBackTo(801);
  held = [...held, ...lines(1001, 1250)];
  await scrollTo(0);
  expect(shown()).toContain(800);
  await scrollTo(120);
  const reading = spot();
  await arrive([line(1251)]);
  expect(spot()).toEqual(reading);
});

it("replaces the open messages when the room starts over", async () => {
  held = lines(1, 1000);
  const { scrollTo, readBackTo } = await open();
  await readBackTo(601);
  await scrollTo(120);
  held = [];
  await arrive(lines(1, 12));
  expect(shown()).toEqual(lines(1, 12).map((each) => each.seq));
});

it("holds the reader's place when an older page and a new message arrive together", async () => {
  held = lines(1, 1000);
  const { scrollTo, readBackTo } = await open();
  await readBackTo(801);
  // Already here when the reader reaches the top, so the answer with the older page carries it too.
  held = [...held, line(1001)];
  await scrollTo(30);
  expect(shown()).toContain(800);
  expect(rows().find((row) => row.dataset.mid === "e802")!.getBoundingClientRect().top).toBe(ROW - 30);
});

it("asks for an older page once when the reader keeps scrolling while it lands", async () => {
  held = lines(1, 1000);
  const { pane, scrollTo, readBackTo } = await open();
  await readBackTo(801);
  let answer = () => {};
  gate = new Promise((resolve) => { answer = resolve; });
  await scrollTo(0);
  expect(olderAsks).toEqual([801]);
  await act(async () => {
    answer();
    // The page is here well before its rows are drawn, and the wheel does not wait for them.
    for (let turn = 0; turn < 50; turn++) {
      await Promise.resolve();
      const wheel = new Event("wheel", { bubbles: true });
      Object.defineProperty(wheel, "deltaY", { value: -100 });
      pane.dispatchEvent(wheel);
    }
  });
  await settle();
  expect(shown()).toContain(800);
  expect(olderAsks).toEqual([801]);
});

it("draws only the new row when a message arrives, at the end and while reading", async () => {
  held = lines(1, 1000);
  const { pane, scrollTo } = await open();
  await arrive([line(1001)]);
  // The row before it stops being the newest, so it draws too.
  expect(await drawnBy(() => arrive([line(1002)]))).toEqual([1001, 1002]);
  await scrollTo(pane.scrollTop - 700);
  await arrive([line(1003)]);
  expect(await drawnBy(() => arrive([line(1004)]))).toEqual([1003, 1004]);
  // A change that is not about this page, such as what was read, answers the same rows again.
  expect(await drawnBy(() => arrive([]))).toEqual([]);
});

it("keeps the order and the row being read while two bots answer at once", async () => {
  held = lines(1, 1000);
  const { pane, scrollTo } = await open();
  await scrollTo(pane.scrollTop - 700);
  const reading = spot();
  for (let seq = 1001; seq <= 1040; seq++) {
    const id = seq % 2 ? "a" : "b";
    await arrive([{ ...line(seq), author: { kind: "bot", id, name: id }, turnRootId: id === "a" ? "e999" : "e1000" }]);
    expect(spot()).toEqual(reading);
    expect(inOrder(shown())).toBe(true);
  }
  await act(async () => host.querySelector<HTMLElement>("[data-jump-latest]")!.click());
  await settle();
  expect(shown().slice(-40)).toEqual(lines(1001, 1040).map((each) => each.seq));
});

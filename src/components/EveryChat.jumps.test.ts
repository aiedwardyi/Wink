// @vitest-environment happy-dom
import { act, createElement, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Guest } from "@/guest/Guest";
import { STOP_FOLLOW_EVENT } from "@/lib/bottom-follow";
import { forgetJoinedRoom, noteJoinedFrame } from "@/lib/joined-rooms";
import { StoreProvider, useStore } from "@/state/store";
import type { VisitorFrame } from "../../shared/visitors";
import { ChatView } from "./ChatView";
import { GroupView } from "./GroupView";
import { JoinedRoomView } from "./JoinedRoomView";

const VIEW = 600;
const ROW = 100;
const LINES = 30;
const roads = ["chat", "group", "joined", "guest"] as const;
type Road = (typeof roads)[number];
type Line = { n: number; mine?: boolean };

const observers = new Map<object, () => void>();
let unmount: (() => Promise<void>) | undefined;
let guests = 0;

/** One chat of any kind with real heights: every line is ROW px until `write` makes the newest one longer. */
async function open(road: Road, count = LINES) {
  const lines: Line[] = Array.from({ length: count }, (_, n) => ({ n }));
  const heights = new Map<string, number>();
  const message = ({ n, mine }: Line) => ({ id: `m${n}`, parentId: n ? `m${n - 1}` : undefined, at: n + 1, role: mine ? "user" : "bot", kind: "text", text: `line ${n}`, ...(mine ? { sendId: `s${n}` } : {}) });
  const entry = ({ n, mine }: Line) => ({ seq: n + 1, id: `m${n}`, at: n + 1, text: `line ${n}`,
    author: mine ? { kind: "person", id: "me", name: "Kim" } : { kind: "bot", id: "b1", name: "Scout" } });
  let source: { onmessage?: (event: { data: string; lastEventId: string }) => void } = {};
  let speak: (frame: VisitorFrame) => void = () => {};
  const tell = (frame: object) => source.onmessage!({ data: JSON.stringify(frame), lastEventId: "" });
  const threadId = road === "group" ? "task-a" : "thread-a";

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"] });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", class { onmessage?: never; close() {} constructor() { source = this; } });
  vi.stubGlobal("ResizeObserver", class {
    constructor(private told: () => void) {}
    observe() { observers.set(this, this.told); }
    unobserve() {}
    disconnect() { observers.delete(this); }
  });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const link = `guest-lnk-${String(road === "guest" ? guests++ : 0).padStart(2, "0")}`;
  const me = { id: "visitor-1", name: "Kim" };
  if (road === "guest") {
    location.hash = `#${link}.${"s".repeat(43)}`;
    localStorage.setItem(`wink-guest:${link}`, JSON.stringify({ key: `wgk_${"k".repeat(43)}`, me, group: "Room", host: "Ari" }));
  }
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const path = String(url);
    if (path.includes("/guest/stream")) {
      return new Response(new ReadableStream<Uint8Array>({ start: (stream) => { speak = (frame) => stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`)); } }), { headers: { "content-type": "text/event-stream" } });
    }
    if (path.includes("/guest/")) return Response.json({ group: "Room", host: "Ari" });
    if (path.startsWith("/api/joined/rooms/r1")) {
      return Response.json({ room: { roomId: "r1", status: "joined", link: "live", me: { id: "me", name: "Kim" }, state: { roomName: "Room", host: "Ari", people: [], bots: [] }, entries: lines.map(entry), hasMore: false } });
    }
    if (path === "/api/bots?messages=200") {
      const messages = lines.map(message);
      return Response.json({
        bots: [{ id: "a", threadId: "thread-a", name: "a", title: "", description: "", notifications: false, color: "blue", unread: false, modelSelection: { instanceId: "inst", model: "m" }, messages: road === "chat" ? messages : [], hasMore: false }],
        groups: [{ id: "group", threadId: "task-a", name: "Room", memberIds: ["a"], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1, messages: road === "group" ? messages : [] }],
        computerControl: {},
      });
    }
    return new Promise<Response>(() => {});
  }));

  const PANE = road === "guest" ? ".log" : "[data-orbit-transcript]";
  const MARK = road === "guest" ? "data-row" : "data-mid";
  // the guest page's start and day rows stand between the lines and take no room
  const marked = () => [...document.querySelectorAll<HTMLElement>(`${PANE} [${MARK}]`)];
  const isLine = (row: Element) => /^m\d+$/.test(row.getAttribute(MARK)!);
  const rows = () => marked().filter(isLine);
  const height = (row: Element) => isLine(row) ? heights.get(row.getAttribute(MARK)!) ?? ROW : 0;
  const topOf = (row: Element) => { let y = 0; for (const each of marked()) { if (each === row) return y; y += height(each); } return y; };
  const total = () => rows().reduce((sum, row) => sum + height(row), 0);
  const isPane = (el: Element) => el.matches(PANE);
  let top = 0;
  const clamp = (value: number) => Math.max(0, Math.min(value, total() - VIEW));
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return isPane(this) ? VIEW : 0; });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) { return isPane(this) ? total() : 0; });
  vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(function (this: Element) { return isPane(this) ? (top = clamp(top)) : 0; });
  vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (this: Element, value: number) { if (isPane(this)) top = clamp(value); });
  vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (this: HTMLElement, to?: ScrollToOptions | number) { this.scrollTop = Number(Object(to).top ?? 0); });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const pane = this.closest(PANE);
    if (!pane) return new DOMRect();
    if (pane === this) return new DOMRect(0, 0, 400, VIEW);
    const row = this.closest(`[${MARK}]`);
    // a 1:1 or group row has no box of its own, its child carries it
    const box = road === "chat" || road === "group" ? row && row !== this : row === this;
    return row && box ? new DOMRect(0, topOf(row) - top, 400, height(row)) : new DOMRect();
  });

  let away = false;
  let go: (away: boolean) => void = () => {};
  function Live() {
    const { state } = useStore();
    [away, go] = useState(false);
    if (away) return null;
    if (road === "group") return state.groups[0] ? createElement(GroupView, { group: state.groups[0] }) : null;
    if (road === "joined") return createElement(JoinedRoomView, { roomId: "r1" });
    return state.bots[0] ? createElement(ChatView, { bot: state.bots[0] }) : null;
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  unmount = async () => { await act(async () => root.unmount()); host.remove(); };
  const page: ReactNode = road === "guest" ? createElement(Guest) : createElement(StoreProvider, null, createElement(Live));
  await act(async () => root.render(page));
  const look = () => act(async () => {
    await vi.advanceTimersByTimeAsync(40);
    for (const told of [...observers.values()]) told();
  });
  const snapshot = async () => {
    if (road === "guest") {
      const state = { me, group: "Room", host: "Ari", people: [], bots: [], working: [] };
      await act(async () => speak({ kind: "open", state, lines: lines.map(entry), more: false, reset: true } as unknown as VisitorFrame));
    } else if (road === "joined") await act(async () => noteJoinedFrame(null));
    else await act(async () => tell({ kind: "hello", resumed: false, cursor: `c${Math.random()}` }));
    await vi.waitFor(() => expect(rows().length).toBeGreaterThan(5));
    await look();
  };
  await look();
  await snapshot();
  const pane = () => document.querySelector<HTMLElement>(PANE)!;
  const below = () => total() - pane().scrollTop - VIEW;
  expect(below()).toBe(0);
  const scrolled = () => pane().dispatchEvent(new Event("scroll", { bubbles: true }));
  const grow = (by: number) => { const last = rows().at(-1)!; heights.set(last.getAttribute(MARK)!, height(last) + by); };
  return {
    below, snapshot, grow,
    /** The line in the middle of the screen and where it stands. */
    spot: () => {
      const row = rows().find((each) => topOf(each) + height(each) > pane().scrollTop + VIEW / 2)!;
      return `${row.getAttribute(MARK)} at ${topOf(row) - pane().scrollTop}`;
    },
    /** The newest answer gets longer by `by` px. */
    write: async (by: number) => {
      grow(by);
      await look();
      await act(async () => { scrolled(); });
    },
    arrive: async (line: Omit<Line, "n"> = {}) => {
      const next = { n: lines.length, ...line };
      lines.push(next);
      const before = rows().length;
      await act(async () => {
        if (road === "guest") speak({ kind: "line", line: entry(next) } as unknown as VisitorFrame);
        else if (road === "joined") noteJoinedFrame("r1");
        else tell({ kind: "message", threadId, message: message(next) });
      });
      if (away) return;
      await vi.waitFor(() => expect(rows().length).toBeGreaterThan(before));
      await look();
      await act(async () => { scrolled(); });
    },
    /** To another chat and back; a chat is built anew each time it opens. */
    leave: () => act(async () => go(true)),
    comeBack: async () => {
      top = 0;
      await act(async () => go(false));
      await vi.waitFor(() => expect(rows().at(-1)?.getAttribute(MARK)).toBe(`m${lines.length - 1}`));
      await look();
    },
    /** The wheel, a key or the finger tells the page first; the scrollbar, a middle click and marking text only scroll. */
    wheel: (by: number) => act(async () => {
      pane().dispatchEvent(new WheelEvent("wheel", { deltaY: by, bubbles: true }));
      pane().scrollTop += by;
      scrolled();
    }),
    bar: (by: number) => act(async () => {
      pane().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
      for (let step = 0; step < 10; step++) {
        pane().scrollTop += by / 10;
        scrolled();
      }
      document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "mouse" }));
    }),
    /** A click beside the thumb: one step, a page at a time. */
    track: (by: number) => act(async () => { pane().scrollTop += by; scrolled(); }),
    /** Two fingers across the pad drift a little; a browser that keeps the swipe level moves nothing, a zoomed one glides further than the turn says. */
    swipe: (drift: number, moves = [drift], ago = 0) => act(async () => {
      const turn = new WheelEvent("wheel", { deltaX: 100, deltaY: drift, bubbles: true });
      Object.defineProperty(turn, "timeStamp", { value: performance.now() - ago });
      pane().dispatchEvent(turn);
      for (const step of moves) {
        pane().scrollTop += step;
        scrolled();
      }
    }),
    touch: (type: string, y: number) => act(async () => {
      const event = new Event(type, { bubbles: true });
      Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [{ clientX: 100, clientY: y }] });
      (rows().at(-1)!.firstElementChild ?? rows().at(-1)!).dispatchEvent(event);
    }),
    openBox: () => act(async () => { rows().at(-1)!.dispatchEvent(new Event(STOP_FOLLOW_EVENT, { bubbles: true })); }),
  };
}

function onPhone() {
  const match = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((query) => Object.defineProperty(match(query), "matches", { value: query.includes("max-width") }));
}

afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  observers.clear();
  forgetJoinedRoom("r1");
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe.each(roads)("the screen moves only when the person moves it: %s", (road) => {
  it("follows the newest line while nobody scrolls", async () => {
    const chat = await open(road);
    await chat.write(250);
    expect(chat.below()).toBe(0);
    await chat.arrive();
    expect(chat.below()).toBe(0);
  });

  it("stays where the wheel left it", async () => {
    const chat = await open(road);
    await chat.wheel(-700);
    const spot = chat.spot();
    await chat.write(250);
    await chat.arrive();
    expect(chat.spot()).toBe(spot);
  });

  it("stays where the scrollbar left it", async () => {
    const chat = await open(road);
    await chat.bar(-700);
    const spot = chat.spot();
    await chat.write(250);
    await chat.arrive();
    expect(chat.spot()).toBe(spot);
  });

  it("stays where the scrollbar left it although an answer grew meanwhile", async () => {
    const chat = await open(road);
    chat.grow(40);
    await chat.track(-400);
    const spot = chat.spot();
    await chat.write(120);
    expect(chat.spot()).toBe(spot);
  });

  it("stays where the scrollbar left it after a swipe across", async () => {
    const chat = await open(road);
    await chat.swipe(-1, []);
    await chat.track(-400);
    const spot = chat.spot();
    await chat.write(200);
    await chat.arrive();
    expect(chat.spot()).toBe(spot);
  });

  it("follows on after swipes across that drift up", async () => {
    const chat = await open(road);
    for (let turn = 0; turn < 3; turn++) await chat.swipe(-6);
    await chat.write(120);
    expect(chat.below()).toBe(0);
  });

  // a guest's page counts so short a pull as still at the end
  it.skipIf(road === "guest").each([-10, -7, -12.5])("stays where the scrollbar left it right after a long swipe across whose turns of 10 move %d", async (moved) => {
    const chat = await open(road);
    for (let turn = 0; turn < 10; turn++) await chat.swipe(-10, [moved]);
    await chat.track(-70);
    const spot = chat.spot();
    await chat.write(200);
    expect(chat.spot()).toBe(spot);
  });

  // a guest's page counts so short a pull as still at the end
  it.skipIf(road === "guest")("stays where a short pull of the scrollbar left it long after a level swipe", async () => {
    const chat = await open(road);
    await chat.swipe(-20, [], 10_000);
    await chat.arrive();
    await chat.track(-35);
    const spot = chat.spot();
    await chat.write(200);
    expect(chat.spot()).toBe(spot);
  });

  // a guest's page counts 60 px off its end as left
  it.skipIf(road === "guest")("follows on when an answer gets shorter and grows again before the page hears of it", async () => {
    const chat = await open(road);
    chat.grow(-200);
    expect(chat.below()).toBe(0);
    chat.grow(60);
    await chat.track(0);
    await chat.write(200);
    expect(chat.below()).toBe(0);
  });

  it("holds still under a finger while an answer grows", async () => {
    const chat = await open(road);
    await chat.touch("touchstart", 300);
    const spot = chat.spot();
    await chat.write(250);
    expect(chat.spot()).toBe(spot);
    await chat.touch("touchend", 300);
  });

  it("stays where the finger left it after a pull up and then down in one go", async () => {
    const chat = await open(road);
    await chat.touch("touchstart", 300);
    await chat.touch("touchmove", 200);
    await chat.touch("touchmove", 290);
    await chat.track(-100);
    const spot = chat.spot();
    await chat.touch("touchend", 290);
    await chat.write(120);
    expect(chat.spot()).toBe(spot);
  });

  it("stays where a slow finger left it after a pull up", async () => {
    const chat = await open(road);
    await chat.touch("touchstart", 300);
    await chat.touch("touchmove", 200);
    for (let y = 202; y <= 300; y += 2) {
      await chat.touch("touchmove", y);
      await chat.track(-2);
    }
    const spot = chat.spot();
    await chat.touch("touchend", 300);
    await chat.write(120);
    expect(chat.spot()).toBe(spot);
  });

  // a guest's page counts so short a pull as still at the end
  it.skipIf(road === "guest").each([11, 19, 400])("stays where the finger left it %i px up when the thumb trembles before it lifts", async (up) => {
    const chat = await open(road, 6);
    await chat.write(up);
    await chat.touch("touchstart", 300);
    await chat.touch("touchmove", 510);
    await chat.track(-up);
    const spot = chat.spot();
    await chat.touch("touchmove", 509);
    await chat.touch("touchend", 509);
    expect(chat.spot()).toBe(spot);
    await chat.write(120);
    expect(chat.spot()).toBe(spot);
  });

  it.skipIf(road === "guest")("stays put when the chat moves along with a trembling thumb", async () => {
    const chat = await open(road, 6);
    await chat.write(11);
    await chat.touch("touchstart", 300);
    await chat.touch("touchmove", 510);
    await chat.track(-11);
    await chat.touch("touchmove", 509);
    await chat.track(1);
    const spot = chat.spot();
    await chat.touch("touchend", 509);
    expect(chat.spot()).toBe(spot);
  });

  it("follows on once a slow finger is back at the end", async () => {
    const chat = await open(road);
    await chat.touch("touchstart", 300);
    await chat.touch("touchmove", 420);
    await chat.track(-120);
    for (let y = 418; y >= 300; y -= 2) {
      await chat.touch("touchmove", y);
      await chat.track(2);
    }
    await chat.touch("touchend", 300);
    await chat.write(120);
    expect(chat.below()).toBe(0);
  });

  // the guest page counts the last 60 px as its end
  it.skipIf(road === "guest").each([4, 8, 15])("stays where a small pull on a phone left it %i px up, through the lift and the next text", async (up) => {
    onPhone();
    const chat = await open(road);
    await chat.touch("touchstart", 300);
    await chat.touch("touchmove", 315 + up);
    await chat.track(-up);
    const spot = chat.spot();
    await chat.write(49);
    await chat.touch("touchend", 315 + up);
    expect(chat.spot()).toBe(spot);
    await chat.write(120);
    await chat.arrive();
    expect(chat.spot()).toBe(spot);
  });

  it.skipIf(road === "guest")("stays where a phone finger that turned back left it short of the end", async () => {
    onPhone();
    const chat = await open(road);
    await chat.touch("touchstart", 300);
    await chat.touch("touchmove", 329);
    await chat.track(-14);
    await chat.touch("touchmove", 323);
    await chat.track(6);
    const spot = chat.spot();
    await chat.touch("touchend", 323);
    await chat.write(120);
    expect(chat.spot()).toBe(spot);
  });

  it.skipIf(road === "guest").each([0, 30])("follows on after a phone finger went %i px up and left it at its end", async (up) => {
    onPhone();
    const chat = await open(road);
    await chat.touch("touchstart", 300);
    await chat.touch("touchmove", 310 + up);
    await chat.track(-up);
    await chat.write(49);
    await chat.touch("touchmove", 300);
    if (up) await chat.track(up + 49);
    await chat.touch("touchend", 300);
    await chat.write(120);
    await chat.arrive();
    expect(chat.below()).toBe(0);
  });

  it("stays through a new connection while reading back", async () => {
    const chat = await open(road);
    await chat.wheel(-700);
    const spot = chat.spot();
    await chat.snapshot();
    expect(chat.spot()).toBe(spot);
  });

  // a guest page is one chat
  it.skipIf(road === "guest")("opens at its newest line after a look at another chat, and stays there", async () => {
    const chat = await open(road);
    await chat.wheel(-700);
    await chat.leave();
    await chat.arrive();
    await chat.comeBack();
    expect(chat.below()).toBe(0);
    await chat.write(250);
    await chat.arrive();
    expect(chat.below()).toBe(0);
  });

  // the guest page has no box that opens in place
  it.skipIf(road === "guest")("keeps a box opened in place in view", async () => {
    const chat = await open(road);
    await chat.openBox();
    const spot = chat.spot();
    await chat.write(250);
    expect(chat.spot()).toBe(spot);
  });

  it("stays when my own line comes in from my other screen", async () => {
    const chat = await open(road);
    await chat.wheel(-700);
    const spot = chat.spot();
    await chat.arrive({ mine: true });
    expect(chat.spot()).toBe(spot);
  });

  it("follows on after a brush of the wheel", async () => {
    const chat = await open(road);
    await chat.wheel(-2);
    await chat.write(250);
    expect(chat.below()).toBe(0);
  });

  // the guest page counts the last 60 px as its end
  it.skipIf(road === "guest")("stays after a small turn up", async () => {
    const chat = await open(road);
    await chat.wheel(-40);
    const spot = chat.spot();
    await chat.write(250);
    expect(chat.spot()).toBe(spot);
  });
});

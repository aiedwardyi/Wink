// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { startIdleMotion } from "@/lib/idle-motion";
import type { VisitorFrame, VisitorState } from "../../shared/visitors";

const HASH = `#guest-lnk-00.${"s".repeat(43)}`;
const seated = { key: "wgk_" + "k".repeat(43), me: { id: "visitor-1", name: "Kim" }, group: "Haru winter menu", host: "Eddie" };
const state: VisitorState = { me: seated.me, group: seated.group, host: seated.host, people: [{ id: "p1", name: "Eddie" }], bots: [{ id: "b1", name: "Juno", color: "teal" }], working: [] };

let asked: string[];
let ended: boolean;
let speak: (frame: VisitorFrame) => Promise<void>;
let shut: (() => Promise<void>) | null = null;
let now: number;
let frames: Map<number, FrameRequestCallback>;
let calm: boolean;
let turned: Set<() => void>;
/** The still picture has come in. */
let arrive: (() => void) | undefined;
/** The browser has put the page on the screen. */
let show: (() => void) | undefined;
const draws = vi.fn();

/** Every WebGL call does nothing; a draw is counted. */
const graphics = (broken?: string) => new Proxy({}, { get: (_, key) => {
  if (key === broken) throw new Error("the driver went away");
  if (key === "drawArrays") return draws;
  if (key === "canvas") return { width: 390, height: 844 };
  return () => key === "getProgramParameter" ? true : null;
} });
const drawWith = (gl: object | null) => vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(gl as never);

beforeEach(() => {
  asked = [];
  ended = false;
  now = 1_000;
  frames = new Map();
  calm = false;
  turned = new Set();
  draws.mockClear();
  let frame = 0;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => (frames.set(++frame, run), frame));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  vi.stubGlobal("Image", class {
    onload = () => {};
    constructor() { arrive = () => this.onload(); }
  });
  vi.stubGlobal("PerformanceObserver", class {
    static supportedEntryTypes = ["paint"];
    run: () => void;
    constructor(run: () => void) { this.run = run; }
    observe() { show = this.run; }
    disconnect() {}
  });
  vi.stubGlobal("matchMedia", (query: string) => ({ get matches() { return calm && query.includes("reduce"); }, addEventListener: (_: string, turn: () => void) => turned.add(turn), removeEventListener: (_: string, turn: () => void) => turned.delete(turn) }));
  vi.stubGlobal("fetch", async (url: string) => {
    const path = url.replace("/room/v1/guest/", "").replace(/\?.*/, "");
    asked.push(path);
    if (path === "stream") {
      const body = new ReadableStream<Uint8Array>({ start: (stream) => {
        speak = (frame) => act(async () => {
          stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`));
          await new Promise((heard) => setTimeout(heard));
        });
      } });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }
    if (path === "look" && ended) return Response.json({ error: "link-ended" }, { status: 410 });
    return Response.json({ look: { group: seated.group, host: seated.host }, join: seated, leave: { ok: true } }[path]);
  });
  vi.spyOn(performance, "now").mockImplementation(() => now);
  drawWith(graphics());
  location.hash = HASH;
  document.title = "";
  document.documentElement.lang = "";
});
afterEach(async () => {
  await shut?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

/** The page as a new visit finds it: nothing in memory, only what the browser kept. */
async function open(slow = false) {
  await shut?.();
  vi.resetModules();
  const { Guest } = await import("./Guest");
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(Guest)));
  if (!slow) await act(async () => {
    arrive?.();
    show?.();
  });
  shut = async () => {
    shut = null;
    await act(async () => root.unmount());
    document.body.replaceChildren();
  };
}
const button = (name: string) => [...document.querySelectorAll("button")].filter((each) => each.textContent === name || each.title === name).at(-1)!;
const press = (name: string) => act(async () => button(name).click());
const type = (name: string) => act(async () => {
  const field = document.querySelector("input")!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, name);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});
async function join() {
  await type("Kim");
  await act(async () => document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await vi.waitFor(() => expect(speak).toBeDefined());
  await speak({ kind: "open", state, lines: [{ seq: 1, id: "l1", at: 1, author: { kind: "host", id: "host", name: "Eddie" }, text: "1" }], more: false, reset: false });
}

/** Everything the page says, also to a screen reader, without the names that stay as they are. */
const said = () => [...document.querySelectorAll("*")]
  .flatMap((each) => [...["aria-label", "title", "placeholder"].map((name) => each.getAttribute(name)), ...[...each.childNodes].map((node) => node.nodeValue)]).join("\n").replace(/Haru winter menu|Eddie|Juno|Kim|English|한국어|getwink\.dev|Wink|PDF|\bAIs?\b|\b[AP]M\b/g, "");
const HANGUL = /[가-힣]/;
const LATIN = /[a-z]{2}/i;

describe("the switch between Korean and English", () => {
  const leave = async () => {
    await open();
    await join();
    await press("Menu");
    await press("Leave");
    await press("Leave");
  };

  it.each([
    ["the name page", () => open()],
    ["the page after leaving", leave],
    ["a link that has ended", () => {
      ended = true;
      return open();
    }],
    ["half a link", () => {
      location.hash = "#abc";
      return open();
    }],
  ])("turns every word of %s at once, both ways", async (_, reach) => {
    await reach();
    const before = asked.length;
    expect(said()).not.toMatch(HANGUL);
    await press("한국어");
    expect(said()).toMatch(HANGUL);
    expect(said()).not.toMatch(LATIN);
    expect(document.title).toMatch(HANGUL);
    expect(document.documentElement.lang).toBe("ko");
    expect(document.querySelector("a")?.search ?? "?lang=ko&").toContain("lang=ko");
    expect([button("English"), button("한국어")].map((each) => each.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
    await press("English");
    expect(said()).not.toMatch(HANGUL);
    expect(document.title).toMatch(LATIN);
    expect(document.documentElement.lang).toBe("en");
    expect(asked).toHaveLength(before);
  });

  it("keeps a typed name", async () => {
    await open();
    await type("Kim");
    await press("한국어");
    expect(document.querySelector("input")!.value).toBe("Kim");
    expect(button("들어가기").disabled).toBe(false);
  });

  it("keeps the way back in", async () => {
    await leave();
    await press("한국어");
    await press("다시 들어가기");
    expect(document.querySelector("h1")!.textContent).toBe("Eddie님이 초대했어요Haru winter menu");
  });

  it("holds in the chat, with its times", async () => {
    await open();
    await press("한국어");
    await join();
    expect(document.querySelector("textarea")!.placeholder).toBe("모두에게 메시지 쓰기");
    expect(document.querySelector(".line time")!.textContent).toBe(new Intl.DateTimeFormat("ko-KR", { hour: "numeric", minute: "2-digit" }).format(1));
    expect(said()).not.toMatch(LATIN);
  });

  it("remembers the pick, whatever the browser speaks", async () => {
    await open();
    await press("한국어");
    await open();
    expect(said()).toMatch(HANGUL);
    await press("English");
    vi.spyOn(navigator, "languages", "get").mockReturnValue(["ko-KR", "en-US"]);
    await open();
    expect(document.querySelector("h1 span")!.textContent).toBe("Eddie invited you to");
  });

  it("follows the browser until someone picks", async () => {
    vi.spyOn(navigator, "languages", "get").mockReturnValue(["ko-KR", "en-US"]);
    await open();
    expect(said()).not.toMatch(LATIN);
    expect(button("한국어").getAttribute("aria-pressed")).toBe("true");
  });
});

describe("the wave behind the page", () => {
  const canvas = () => document.querySelector<HTMLCanvasElement>(".wave canvas");
  const still = () => document.querySelector(".wave") !== null && (!canvas() || canvas()!.style.visibility === "hidden");
  const frame = () => {
    now += 50;
    const due = [...frames.values()];
    frames.clear();
    for (const run of due) run(now);
  };
  const paint = async (count: number) => {
    for (; count > 0; count--) await act(async () => {
      frame();
      await vi.dynamicImportSettled();
    });
  };
  const moves = async () => {
    draws.mockClear();
    await paint(5);
    return draws.mock.calls.length > 0;
  };
  const settle = () => act(async () => {
    for (let count = 0; count < 150; count++) frame();
  });

  it("starts only when the page is on the screen with its still picture", async () => {
    await open(true);
    for (const comes of [() => arrive!(), () => show!()]) {
      await paint(5);
      expect([still(), canvas()]).toEqual([true, null]);
      await act(async () => comes());
    }
    await paint(1);
    expect(canvas()).toBeNull();
    expect(await moves()).toBe(true);
    expect(still()).toBe(false);
  });

  it("starts with the still picture where the browser keeps its first paint to itself", async () => {
    vi.stubGlobal("PerformanceObserver", class {
      static supportedEntryTypes = ["resource"];
      observe() {}
      disconnect() {}
    });
    await open(true);
    await paint(5);
    expect(canvas()).toBeNull();
    await act(async () => arrive!());
    expect(await moves()).toBe(true);
  });

  it.each([
    ["there is no WebGL", () => drawWith(null)],
    ["its start fails", () => drawWith(graphics("bufferData"))],
    ["the reader wants less motion", () => void (calm = true)],
  ])("leaves the still picture when %s", async (_, spoil) => {
    spoil();
    await open();
    expect(await moves()).toBe(false);
    expect(still()).toBe(true);
    expect(button("Join")).toBeDefined();
  });

  it("gives way to the still picture when the graphics are lost halfway, and comes back with them", async () => {
    await open();
    expect(await moves()).toBe(true);
    canvas()!.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
    expect(still()).toBe(true);
    expect(await moves()).toBe(false);
    canvas()!.dispatchEvent(new Event("webglcontextrestored"));
    expect(await moves()).toBe(true);
    expect(still()).toBe(false);
  });

  it("gives way to the still picture when the reader turns motion off", async () => {
    await open();
    expect(await moves()).toBe(true);
    calm = true;
    await act(async () => turned.forEach((each) => each()));
    expect([still(), await moves()]).toEqual([true, false]);
  });

  it("asks for no frame in a hidden tab", async () => {
    onTestFinished(startIdleMotion());
    await open();
    expect(await moves()).toBe(true);
    const tab = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(await moves()).toBe(false);
    expect(frames.size).toBe(0);
    tab.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(await moves()).toBe(true);
  });

  it("rests behind another window, but moves in a frame that never has the focus", async () => {
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    onTestFinished(startIdleMotion());
    await open();
    expect(await moves()).toBe(true);
    window.dispatchEvent(new Event("blur"));
    expect(await moves()).toBe(false);
    focus.mockReturnValue(false);
    await open();
    expect(await moves()).toBe(true);
  });

  it("moves in the chat while an AI works and for a moment when the guest writes", async () => {
    await open();
    await join();
    await settle();
    expect(await moves()).toBe(false);
    await speak({ kind: "state", state: { ...state, working: ["b1"] } });
    await settle();
    expect(await moves()).toBe(true);
    await speak({ kind: "state", state });
    await settle();
    expect(await moves()).toBe(false);
    await act(async () => {
      const box = document.querySelector("textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Hi");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press("Send");
    expect(await moves()).toBe(true);
    await settle();
    expect(await moves()).toBe(false);
  });
});

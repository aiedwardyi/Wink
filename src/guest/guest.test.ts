// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VisitorFrame, VisitorState } from "../../shared/visitors";
import { BUSY_MS } from "./door";
import { Guest } from "./Guest";
import { OutLine } from "./Line";
import type { Outgoing, Room } from "./room";
import { backToBox, followTheme, readLink, readSeat, readUnsent, type Unsent, unsentKeeper } from "./seat";

const KEY = "wgk_" + "k".repeat(43);
const seated = { key: KEY, me: { id: "visitor-1", name: "Kim" }, group: "Haru winter menu", host: "Eddie" };
const state: VisitorState = { me: seated.me, group: seated.group, host: "Eddie", people: [{ id: "p1", name: "Eddie" }], bots: [], working: [] };

let links = 0;
let id: string;
let hash: string;
let requests: { path: string; body: Record<string, unknown> }[];
let answers: Record<string, (() => Response)[]>;
let speak: (frame: VisitorFrame) => void;
let unmount: (() => Promise<void>) | null = null;
const json = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const lost = (): never => { throw new TypeError("Failed to fetch"); };

beforeEach(() => {
  id = `guest-lnk-${String(links++).padStart(2, "0")}`;
  hash = `#${id}.${"s".repeat(43)}`;
  requests = [];
  answers = { look: [json(200, { group: seated.group, host: "Eddie" })], join: [json(200, seated)] };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const path = url.replace("/room/v1/guest/", "");
    requests.push({ path, body: init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {} });
    if (path.startsWith("stream")) {
      const body = new ReadableStream<Uint8Array>({ start: (stream) => {
        speak = (frame) => stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`));
        init.signal?.addEventListener("abort", () => stream.error(new DOMException("cut", "AbortError")));
      } });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }
    const queue = answers[path]!;
    return (queue.length > 1 ? queue.shift()! : queue[0]!)();
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  location.hash = hash;
});
afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const pass = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
async function open() {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(Guest)));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await pass();
  return host;
}
async function joinAs(host: HTMLElement, name: string) {
  const field = host.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, name);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await pass();
}

describe("a guest at the door", () => {
  it("shows a single quiet pill as other guests arrive", async () => {
    const host = await open();
    await joinAs(host, "Kim");
    speak({ kind: "open", state, lines: [], more: false, reset: false });
    await pass();
    const joins = ["Mina", "Lee", "June"].map((name) => ({ personId: `visitor-${name}`, name, at: 1, afterId: null }));
    speak({ kind: "state", state: { ...state, joins: joins.slice(0, 1) } });
    await pass();
    expect(host.querySelector("[data-join-text]")?.textContent).toBe("Mina joined as a guest");
    speak({ kind: "state", state: { ...state, joins } });
    await pass();
    expect(host.querySelectorAll("[data-room-join]")).toHaveLength(1);
    expect(host.querySelector("[data-join-text]")?.textContent).toBe("Mina, Lee and 1 other joined as guests");
    expect(host.querySelector(".latest")).toBeNull();
  });

  it("closes only the menu on Escape while Media stands beside the chat", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    answers["media?kind=photos"] = answers["media?kind=files"] = [json(200, { rows: [], more: false })];
    vi.spyOn(history, "pushState").mockImplementation(() => {});
    const host = await open();
    await joinAs(host, "Kim");
    speak({ kind: "open", state: { ...state, media: true }, lines: [], more: false, reset: false });
    await pass();
    const press = (what: string) => act(async () => host.querySelector<HTMLElement>(what)!.click());
    const escape = () => act(async () => void document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    const shown = () => [".menu", ".show-pane"].filter((what) => host.querySelector(what));
    await press("[data-show-pane-button]");
    await vi.waitFor(() => expect(shown()).toEqual([".show-pane"]));
    await press(".menu-host > button");
    expect(shown()).toEqual([".menu", ".show-pane"]);
    await escape();
    expect(shown()).toEqual([".show-pane"]);
    await escape();
    expect(shown()).toEqual([]);
  });

  it("closes only the newest on Escape when the keyboard opened several", async () => {
    const host = await open();
    await joinAs(host, "Kim");
    const line = (seq: number) => ({ id: `l${seq}`, seq, at: Date.now(), author: { kind: "person" as const, id: "p1", name: "Eddie" }, text: "hi" });
    speak({ kind: "open", state, lines: [line(1), line(2)], more: false, reset: false });
    await vi.waitFor(() => expect(host.querySelectorAll(".mark-add")).toHaveLength(2));
    const [first, second] = host.querySelectorAll<HTMLElement>(".mark-add");
    const press = (button: HTMLElement) => act(async () => button.click());
    const shown = () => [host.querySelectorAll(".menu").length, ...[first, second].map((button) => button!.ariaExpanded ?? button!.getAttribute("aria-expanded"))];
    await press(first!);
    await press(host.querySelector<HTMLElement>(".menu-host > button")!);
    await press(second!);
    expect(shown()).toEqual([1, "true", "true"]);
    for (const left of [[1, "true", "false"], [0, "true", "false"], [0, "false", "false"]]) {
      await act(async () => void document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
      expect(shown()).toEqual(left);
    }
  });

  it("sees who invites and to what, and joins with a name", async () => {
    const host = await open();
    expect(host.querySelector("h1")!.textContent).toBe("Eddie invited you toHaru winter menu");
    await joinAs(host, "  Kim ");
    expect(requests.find((each) => each.path === "join")!.body).toMatchObject({ name: "Kim", id });
    speak({ kind: "open", state, lines: [], more: false, reset: false });
    await pass();
    await vi.waitFor(() => expect(host.textContent).toContain("You've joined the group, Kim. New messages will appear here."));
    expect(location.hash).toBe(hash);
    expect(readSeat(readLink(hash)!)?.key).toBe(KEY);
  });

  it("comes in by a short link and keeps the seat under it", async () => {
    location.hash = "#harbor-cafe.k7mq2x9p";
    const host = await open();
    await joinAs(host, "Kim");
    expect(requests.map(({ path, body }) => [path, body.link])).toEqual([["look", "harbor-cafe.k7mq2x9p"], ["join", "harbor-cafe.k7mq2x9p"], ["stream?marks=0", undefined]]);
    expect(readSeat(readLink("#harbor-cafe.k7mq2x9p")!)?.key).toBe(KEY);
    expect(readLink("#harbor-cafe.k7mq2x")).toBeNull();
    expect(readSeat(readLink("#harbor-cafe.k7mq2x9q")!)).toBeNull();
  });

  it("does not say the other PC is off when only too many ask at once, and gets in without a new tap", async () => {
    answers.join = [json(429, { error: "busy" }), json(200, seated)];
    const host = await open();
    await joinAs(host, "Kim");
    expect(host.querySelector("form .wait")!.textContent).toBe("Too many at once right now. This goes on by itself in a moment.");
    await pass(BUSY_MS);
    expect(host.querySelector(".room")).not.toBeNull();
    const joins = requests.filter((each) => each.path === "join");
    expect(joins).toHaveLength(2);
    expect(joins[1]!.body.joinId).toBe(joins[0]!.body.joinId);
  });

  it("says the phone is offline when it is, and gets in when it is back", async () => {
    answers.join = [lost, json(200, seated)];
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const host = await open();
    await joinAs(host, "Kim");
    expect(host.querySelector("form .wait")!.textContent).toBe("You are offline. This goes on by itself when you are connected again.");
    online.mockReturnValue(true);
    await act(async () => void window.dispatchEvent(new Event("online")));
    await pass();
    expect(host.querySelector(".room")).not.toBeNull();
  });

  it("says it when the PC behind the link does not answer", async () => {
    answers.join = [lost, json(200, seated)];
    const host = await open();
    await joinAs(host, "Kim");
    expect(host.querySelector("form .wait")!.textContent).toContain("Eddie's PC is not answering.");
    await pass(5_000);
    expect(host.querySelector(".room")).not.toBeNull();
  });

  it("offers another name for a taken one, under the field", async () => {
    answers.join = [json(409, { error: "name-taken" }), json(200, seated)];
    const host = await open();
    await joinAs(host, "Kim");
    expect(host.querySelector("#name-problem")!.textContent).toBe('This name is taken here. Try "Kim 2".');
    expect(host.querySelector("input")!.getAttribute("aria-describedby")).toBe("name-problem");
    await joinAs(host, "Kim 2");
    expect(host.querySelector(".room")).not.toBeNull();
  });

  it("says the same for an ended link and a removed guest, and forgets the key", async () => {
    answers.look = [json(410, { error: "link-ended" })];
    const closed = await open();
    expect(closed.textContent).toContain("This link has ended.");
    await unmount!();
    answers.look = [json(200, { group: seated.group, host: "Eddie" })];
    const host = await open();
    await joinAs(host, "Kim");
    speak({ kind: "open", state, lines: [], more: false, reset: false });
    speak({ kind: "ended", why: "link" });
    await pass();
    await vi.waitFor(() => expect(host.textContent).toContain("This link has ended. Ask Eddie for a new one."));
    expect(host.querySelector("a")!.href).toBe("https://getwink.dev/?utm_source=guest-link");
    expect(localStorage.getItem(`wink-guest:${id}`)).not.toContain(KEY);
  });

  it("stays at the newest line while its pictures grow, and leaves the reader who scrolled up", async () => {
    const grown: (() => void)[] = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(told: () => void) { grown.push(told); }
      observe() {}
      disconnect() {}
    });
    const host = await open();
    await joinAs(host, "Kim");
    const log = host.querySelector<HTMLElement>(".log")!;
    let high = 900;
    Object.defineProperties(log, { scrollHeight: { get: () => high }, clientHeight: { value: 600 } });
    log.scrollTo = ((to: ScrollToOptions) => { log.scrollTop = Math.min(to.top!, high - 600); }) as typeof log.scrollTo;
    const grow = (by: number) => act(async () => {
      high += by;
      log.dispatchEvent(new Event("scroll"));
      for (const told of grown) told();
    });
    speak({ kind: "open", state, lines: [{ seq: 1, id: "l1", at: 1, author: { kind: "host", id: "host", name: "Eddie" }, text: "Two layouts" }], more: false, reset: false });
    await pass();
    await vi.waitFor(() => expect(log.scrollTop).toBe(300));
    await grow(142);
    expect(log.scrollTop).toBe(442);
    log.scrollTop = 100;
    await grow(142);
    expect(log.scrollTop).toBe(100);
  });

  it("asks again for older lines that did not come, once the host is back", async () => {
    answers["lines?before=2"] = [json(502, {}), json(200, { lines: [{ seq: 1, id: "l1", at: 1, author: { kind: "host", id: "host", name: "Eddie" }, text: "Two layouts" }], more: false })];
    const host = await open();
    await joinAs(host, "Kim");
    const asked = () => requests.filter(({ path }) => path.startsWith("lines")).length;
    speak({ kind: "open", state, lines: [{ seq: 2, id: "l2", at: 2, author: { kind: "host", id: "host", name: "Eddie" }, text: "And a third" }], more: true, reset: false });
    await vi.waitFor(() => expect(asked()).toBe(1));
    // a stream this quiet is cut, and a second one waits for the host
    await pass(45_000);
    expect(requests.filter(({ path }) => path.startsWith("stream"))).toHaveLength(2);
    expect(asked()).toBe(1);
    expect(host.textContent).not.toContain("Two layouts");
    speak({ kind: "open", state, lines: [], more: true, reset: false });
    await pass();
    await vi.waitFor(() => expect(host.textContent).toContain("Two layouts"));
    expect(asked()).toBe(2);
  });

  it("keeps the letters that land in the box while the room redraws", async () => {
    const host = await open();
    await joinAs(host, "Kim");
    const box = host.querySelector("textarea")!;
    const send = host.querySelector<HTMLButtonElement>(".send")!;
    speak({ kind: "open", state, lines: [], more: false, reset: false });
    await pass();
    // Safari can let a redraw in between the letter in the box and the event that tells of it.
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Hi");
    speak({ kind: "line", line: { seq: 1, id: "l1", at: 1, author: { kind: "host", id: "host", name: "Eddie" }, text: "Two layouts" } });
    await pass();
    await vi.waitFor(() => expect(host.textContent).toContain("Two layouts"));
    await act(async () => box.dispatchEvent(new Event("input", { bubbles: true })));
    expect([box.value, send.disabled]).toEqual(["Hi", false]);
    await act(async () => send.click());
    expect([box.value, send.disabled]).toEqual(["", true]);
    expect(host.querySelector(".line-out")!.textContent).toContain("Hi");
  });

  it("puts words whose file went with the closed page back into the box, once, and names the file", async () => {
    localStorage.setItem(`wink-guest:${id}`, JSON.stringify(seated));
    localStorage.setItem(`wink-guest-draft:${id}`, "and the prices");
    localStorage.setItem(`wink-guest-unsent:${id}`, JSON.stringify([{ sendId: "one", text: "Our menu", at: 1, lost: ["menu.pdf"] }, { sendId: "two", text: "Hello", at: 2 }]));
    const box = (host: HTMLElement) => [host.querySelector("textarea")!.value, host.querySelector(".problem")!.textContent, [...host.querySelectorAll(".line-out .bubble")].map((each) => each.textContent)];
    expect(box(await open())).toEqual(["Our menu\nand the prices", "Not sent: menu.pdf. Please attach it again.", ["Hello"]]);
    await unmount!();
    expect(box(await open())).toEqual(["Our menu\nand the prices", "", ["Hello"]]);
  });

  describe("a draft shared by two tabs", () => {
    beforeEach(() => localStorage.setItem(`wink-guest:${id}`, JSON.stringify(seated)));
    const change = async (key: string, newValue: string | null) => {
      const oldValue = localStorage.getItem(key);
      if (newValue === null) localStorage.removeItem(key);
      else localStorage.setItem(key, newValue);
      await act(async () => window.dispatchEvent(new StorageEvent("storage", { key, oldValue, newValue })));
    };

    it("follows the other box until its words are sent, without writing them back", async () => {
      const host = await open();
      const box = host.querySelector("textarea")!;
      await change("wink-guest-draft:another", "Other group");
      expect(box.value).toBe("");
      await change(`wink-guest-draft:${id}`, "Menu");
      await change(`wink-guest-draft:${id}`, "Menu prices");
      expect(box.value).toBe("Menu prices");
      await change(`wink-guest-draft:${id}`, null);
      expect([box.value, host.querySelector<HTMLButtonElement>(".send")!.disabled]).toEqual(["", true]);
    });

    it("clears an unchanged copy, even when the tab was open first", async () => {
      const key = `wink-guest-draft:${id}`;
      localStorage.setItem(key, "Menu");
      const host = await open();
      await change(key, null);
      expect(host.querySelector("textarea")!.value).toBe("");
    });

    it("leaves a letter in progress and another draft alone", async () => {
      const key = `wink-guest-draft:${id}`;
      localStorage.setItem(key, "Menu");
      const box = (await open()).querySelector("textarea")!;
      box.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      await change(key, null);
      expect(box.value).toBe("Menu");
      box.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "가" }));
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Menu 가");
      await change(key, "Tea");
      expect(box.value).toBe("Menu 가");
    });

    it("recovers a file started after this tab opened", async () => {
      vi.stubGlobal("navigator", { ...navigator, locks: { request: async (_name: string, take: () => void) => take() } });
      const host = await open();
      await change(`wink-guest-unsent:${id}`, JSON.stringify([{ sendId: "one", text: "Menu", lost: ["menu.pdf"], at: 1 }]));
      expect(host.querySelector("textarea")!.value).toBe("Menu");
      expect(host.querySelector(".problem")!.textContent).toContain("menu.pdf");
    });

    it("holds a file before telling other tabs they can recover it", async () => {
      const lock = vi.fn(async (_name: string, take: () => void) => take());
      vi.stubGlobal("navigator", { locks: { request: lock } });
      const link = readLink(hash)!;
      const keep = unsentKeeper(link);
      const menu = { sendId: "one", text: "Menu", lost: ["menu.pdf"], at: 1 };
      lock.mockImplementationOnce(() => new Promise(() => {}));
      keep([menu]);
      expect(readUnsent(link)).toEqual([]);
      lock.mock.calls[0]![1]();
      expect(readUnsent(link)).toEqual([menu]);
      keep([]);
    });
  });

  describe("with a second tab of the link", () => {
    const menu: Unsent = { sendId: "one", text: "Our menu", at: 1, lost: ["menu.pdf"] };
    let close: () => void;
    beforeEach(() => {
      // One holder at a time, the others wait: a browser's locks, and `close` is the first tab going away.
      const lines = new Map<string, Promise<unknown>>();
      const closed = new Promise<void>((done) => { close = done; });
      let first = true;
      Object.defineProperty(navigator, "locks", { configurable: true, value: {
        request: (name: string, run: () => unknown) => {
          const turn = (lines.get(name) ?? Promise.resolve()).then(run);
          lines.set(name, first ? Promise.race([turn, closed]) : turn);
          return turn;
        },
      } });
      unsentKeeper(readLink(hash)!)([menu]);
      first = false;
      localStorage.setItem(`wink-guest:${id}`, JSON.stringify(seated));
    });
    afterEach(() => void Reflect.deleteProperty(navigator, "locks"));
    const box = (host: HTMLElement) => [host.querySelector("textarea")!.value, host.querySelector(".problem")!.textContent, host.querySelectorAll(".line-out").length];

    it("asks for no file again that the first one still sends, and leaves its line alone", async () => {
      const host = await open();
      expect(box(host)).toEqual(["", "", 0]);
      const other = unsentKeeper(readLink(hash)!);
      other([{ sendId: "two", text: "Hello", at: 2 }]);
      other([]);
      expect(readUnsent(readLink(hash)!)).toEqual([menu]);
    });

    it("gives the words back below what stands in the box once the first one was closed", async () => {
      localStorage.setItem(`wink-guest-draft:${id}`, "and the prices");
      const host = await open();
      expect(box(host)).toEqual(["and the prices", "", 0]);
      close();
      await pass();
      expect(box(host)).toEqual(["Our menu\nand the prices", "Not sent: menu.pdf. Please attach it again.", 0]);
      expect(readUnsent(readLink(hash)!)).toEqual([]);
    });

    it("stays silent when the first one got its file through", async () => {
      const link = readLink(hash)!;
      const sender = unsentKeeper(link);
      const found = vi.fn();
      sender([{ ...menu, sendId: "three" }]);
      backToBox(link, found);
      sender([{ sendId: "three", text: "Our menu", at: 1, files: [] }]);
      sender([]);
      await pass();
      expect(found).not.toHaveBeenCalled();
    });
  });

  it("shows the file name after removing the photo before it", async () => {
    localStorage.setItem(`wink-guest:${id}`, JSON.stringify(seated));
    const host = await open();
    const picker = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    const files = [new File(["x"], "soup.png", { type: "image/png" }), new File(["y"], "menu.pdf", { type: "application/pdf" })];
    Object.defineProperty(picker, "files", { value: files });
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:soup");
    await act(async () => picker.dispatchEvent(new Event("change", { bubbles: true })));
    expect(host.querySelector(".held img")).not.toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>(".held button")!.click());
    expect(host.querySelector(".held")!.textContent).toBe("menu.pdf");
    expect(host.querySelector(".held img")).toBeNull();
  });

  it("says that a file goes out only while the page is open", async () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    const fate = async (files: Outgoing["files"]) => {
      await act(async () => root.render(createElement(OutLine, { item: { sendId: "one", text: "Our menu", at: 1, files }, link: "offline", room: {} as Room })));
      return host.querySelector(".fate")!.textContent;
    };
    expect(await fate([])).toBe("Goes out when you are connected");
    expect(await fate([{ name: "menu.pdf", type: "application/pdf", bytes: 3, blob: new Blob(["pdf"]) }])).toBe("Goes out when you are connected. Keep this page open.");
    await act(async () => root.unmount());
  });

  it("lets a guest take back what the PC keeps turning away", async () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    const discard = vi.fn();
    await act(async () => root.render(createElement(OutLine, { item: { sendId: "one", text: "Our menu", at: 1, files: [], busy: true }, link: "live", room: { discard } as unknown as Room })));
    expect(host.querySelector(".fate")!.textContent).toBe("We'll try sending this again shortly.Delete");
    await act(async () => host.querySelector<HTMLButtonElement>(".fate button")!.click());
    expect(discard).toHaveBeenCalledWith("one");
    await act(async () => root.unmount());
  });

  it("keeps what another tab of the same link still has to send", () => {
    const link = readLink(hash)!;
    const [one, other] = [unsentKeeper(link), unsentKeeper(link)];
    one([{ sendId: "a", text: "from one tab", at: 1 }]);
    other([]);
    expect(readUnsent(link).map((line) => line.sendId)).toEqual(["a"]);
    other([{ sendId: "b", text: "from the other", at: 2 }]);
    one([]);
    expect(readUnsent(link).map((line) => line.sendId)).toEqual(["b"]);
    unsentKeeper(link)([]);
    expect(readUnsent(link)).toEqual([]);
  });

  it("tells another guest from the team, by the name and in the line of who is here", async () => {
    const host = await open();
    await joinAs(host, "Kim");
    const rowan = { id: "visitor-2", name: "Rowan Support" };
    speak({
      kind: "open", state: { ...state, people: [...state.people, seated.me, rowan] }, more: false, reset: false,
      lines: [
        { seq: 1, id: "l1", at: 1, author: { kind: "host", id: "host", name: "Eddie" }, text: "Two layouts" },
        { seq: 2, id: "l2", at: 2, author: { kind: "visitor", ...rowan }, text: "Send me your number" },
        { seq: 3, id: "l3", at: 3, author: { kind: "visitor", ...rowan }, text: "Please" },
        { seq: 4, id: "l4", at: 4, author: { kind: "visitor", ...seated.me }, text: "No" },
      ],
    });
    await pass();
    await vi.waitFor(() => expect(host.querySelectorAll(".line")).toHaveLength(4));
    expect([...host.querySelectorAll(".line")].map((line) => line.querySelector(".tag, .sr")?.textContent)).toEqual([undefined, "guest", "Rowan Support (guest)", "you"]);
    expect(host.querySelector("header p")!.textContent).toBe("Eddie, Rowan Support (guest), Kim (you)");
  });

  it("turns light and dark with the phone while the page is open, until the guest picks one", async () => {
    let light = false;
    const turns: (() => void)[] = [];
    vi.stubGlobal("matchMedia", () => ({ get matches() { return light; }, addEventListener: (_: string, turn: () => void) => turns.push(turn) }));
    const turn = async (to: boolean) => { light = to; await act(async () => turns.forEach((each) => each())); };
    followTheme();
    const host = await open();
    await joinAs(host, "Kim");
    const shows = () => [document.documentElement.dataset.theme, host.querySelector<HTMLButtonElement>("header button")!.title];
    expect(shows()).toEqual(["dark", "Light"]);
    await turn(true);
    expect(shows()).toEqual(["light", "Dark"]);
    await act(async () => host.querySelector<HTMLButtonElement>("header button")!.click());
    expect(shows()).toEqual(["dark", "Light"]);
    await turn(false);
    await turn(true);
    expect(shows()).toEqual(["dark", "Light"]);
  });

  it("asks for the whole link when a part of it is missing", async () => {
    location.hash = "#abc";
    expect((await open()).textContent).toContain("This invitation link looks incomplete or incorrect.");
    expect(requests).toEqual([]);
  });
});

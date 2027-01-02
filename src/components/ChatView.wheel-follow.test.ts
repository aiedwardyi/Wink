// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as follow from "@/lib/bottom-follow";
import { StoreProvider, useStore, type Bot, type Group, type Message } from "@/state/store";

import { ChatView } from "./ChatView";
import { GroupView } from "./GroupView";

const VIEW = 600;
const messages = Array.from({ length: 30 }, (_, i): Message => ({
  id: `m${i}`, parentId: i ? `m${i - 1}` : undefined, at: i + 1, role: i ? "bot" : "user", kind: "text", text: `step ${i};`,
}));
const bot: Bot = {
  id: "a", threadId: "thread-a", name: "a", title: "", description: "", notifications: false,
  color: "blue", unread: false, modelSelection: { instanceId: "inst", model: "m" }, messages, hasMore: false,
};
const group: Group = {
  id: "group", threadId: "task-a", name: "Room", memberIds: ["a"], defaultResponder: { kind: "everyone" }, bulletin: "",
  unread: false, createdAt: 1, setupCompletedAt: 1, messages,
};

let tall = 3_000;
let wide = 560;
let unmount: () => Promise<void>;
const observers = new Set<() => void>();
class Source {
  static last: Source;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close() {}
  constructor() { Source.last = this; }
}

async function mount(view: "chat" | "group", thread = bot) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"] });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", Source);
  vi.stubGlobal("ResizeObserver", class {
    constructor(private report: () => void) {}
    observe() { observers.add(this.report); }
    unobserve() {}
    disconnect() { observers.delete(this.report); }
  });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async (url: string) => (String(url) === "/api/bots?messages=200"
    ? Response.json({ bots: [thread], groups: [group], computerControl: {} })
    : new Promise<Response>(() => {}))));
  const transcript = (box: Element) => box.hasAttribute("data-orbit-transcript");
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return transcript(this) ? VIEW : 0; });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) { return transcript(this) ? wide : 0; });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) { return transcript(this) ? tall : 0; });
  vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (this: HTMLElement, to?: ScrollToOptions | number) {
    this.scrollTop = Math.max(0, Math.min(Number(Object(to).top ?? 0), this.scrollHeight - this.clientHeight));
  });
  function Live() {
    const { state } = useStore();
    if (view === "group") return state.groups[0] ? createElement(GroupView, { group: state.groups[0] }) : null;
    return state.bots[0] ? createElement(ChatView, { bot: state.bots[0] }) : null;
  }
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  unmount = async () => { await act(async () => root.unmount()); host.remove(); };
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Live))));
  await act(async () => Source.last.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" }));
  await grow(0);
  const chat = host.querySelector<HTMLElement>("[data-orbit-transcript]")!;
  expect(below(chat)).toBe(0);
  return chat;
}

const below = (chat: HTMLElement) => tall - chat.scrollTop - VIEW;
/** The bot writes on: the chat gets taller, then the observers look. */
const grow = (by: number) => act(async () => {
  tall += by;
  await vi.advanceTimersByTimeAsync(17);
  for (const report of observers) report();
});
/** The wheel turns over `over`, and the browser scrolls `moves` by as much. `at`: when, for turns with a pause between them. */
const wheel = (over: Element, moves: HTMLElement, deltaY: number, deltaX = 0, at?: number) => act(async () => {
  const event = new WheelEvent("wheel", { deltaY, deltaX, bubbles: true }), scroll = new Event("scroll");
  if (at !== undefined) for (const one of [event, scroll]) Object.defineProperty(one, "timeStamp", { value: at });
  over.dispatchEvent(event);
  moves.scrollTop += deltaY;
  moves.dispatchEvent(scroll);
});

afterEach(async () => {
  await unmount();
  observers.clear();
  tall = 3_000;
  wide = 560;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

it("keeps the chat pinned without measuring its newest row on every frame of a question fold", async () => {
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: query.includes("max-width"), media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }) as unknown as MediaQueryList);
  const question: Message = {
    id: "fold", parentId: messages.at(-1)!.id, at: 31, role: "bot", kind: "options",
    card: { title: "Question", subtitle: "Which day?", options: ["Today", "Tomorrow"], askUser: true, staysOpen: true },
  };
  const chat = await mount("chat", { ...bot, messages: [...messages, question] });
  const measure = vi.spyOn(follow, "spaceAfterNewestRow");
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Fold question"]')!.click());
  expect(Boolean(document.querySelector("[data-fold-soft] [data-question-row]"))).toBe(true);
  let height = VIEW;
  Object.defineProperty(chat, "clientHeight", { get: () => height });
  for (let frame = 0; frame < 12; frame++) {
    height += 14;
    await grow(0);
    await act(async () => { chat.dispatchEvent(new Event("scroll")); });
    expect(chat.scrollTop + height).toBe(tall);
  }
  expect(measure.mock.calls.length).toBeLessThanOrEqual(2);
});

it("an inline edit passes PageUp to the chat only at the start of its text", async () => {
  const chat = await mount("chat");
  const edit = chat.querySelector("[data-mid]")!.appendChild(document.createElement("textarea"));
  edit.value = "line one";
  const page = () => edit.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true }));
  edit.setSelectionRange(8, 8);
  await act(async () => page());
  await grow(80);
  expect(below(chat)).toBe(0);
  edit.setSelectionRange(0, 0);
  await act(async () => {
    page();
    chat.scrollTop -= 420;
    chat.dispatchEvent(new Event("scroll"));
  });
  await grow(80);
  expect(below(chat)).toBe(500);
});

it("a chat at its newest message stays there after PageUp in the message box, and holds the place after PageUp in the chat", async () => {
  const chat = await mount("chat");
  const page = (target: Element) => act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true })); });
  await page(document.querySelector("textarea[data-orbit-composer]")!);
  await grow(120);
  expect(below(chat)).toBe(0);
  await page(chat);
  await grow(120);
  expect(below(chat)).toBe(120);
});

describe.each(["chat", "group"] as const)("a %s at its newest message", (view) => {
  it.each(["PageUp", "Home", "ArrowUp"])("holds the line after %s in the chat", async (key) => {
    const chat = await mount(view);
    await act(async () => {
      chat.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      chat.scrollTop -= 80;
      chat.dispatchEvent(new Event("scroll"));
    });
    await grow(120);
    expect(below(chat)).toBe(200);
  });

  it.each(["button", "a", "input"])("holds the line after PageUp on a message %s", async (tag) => {
    const chat = await mount(view);
    const target = chat.querySelector("[data-mid]")!.appendChild(document.createElement(tag));
    await act(async () => {
      target.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true }));
      chat.scrollTop -= 420;
      chat.dispatchEvent(new Event("scroll"));
    });
    await grow(80);
    expect(below(chat)).toBe(500);
  });

  it("keeps following while ArrowUp changes the volume", async () => {
    const chat = await mount(view);
    const audio = chat.querySelector("[data-mid]")!.appendChild(document.createElement("audio"));
    audio.controls = true;
    await act(async () => audio.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })));
    await grow(80);
    expect(below(chat)).toBe(0);
  });

  it("keeps following while a control in a message takes the key", async () => {
    const chat = await mount(view);
    const row = chat.querySelector("[data-mid]")!;
    const field = row.appendChild(document.createElement("input"));
    const button = row.appendChild(document.createElement("button"));
    await act(async () => {
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
      button.dispatchEvent(new KeyboardEvent("keydown", { key: " ", shiftKey: true, bubbles: true }));
      button.addEventListener("keydown", (event) => event.preventDefault());
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
    });
    await grow(80);
    expect(below(chat)).toBe(0);
  });

  it("keeps following while Home moves along the side pane tabs", async () => {
    const chat = await mount(view);
    const tab = chat.parentElement!.appendChild(document.createElement("button"));
    await act(async () => { tab.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })); });
    await grow(120);
    expect(below(chat)).toBe(0);
  });

  it("stays there after a brush of the wheel", async () => {
    const chat = await mount(view);
    await wheel(chat, chat, -2);
    await grow(120);
    expect(below(chat)).toBe(0);
  });

  it("a brush after Home in a message field still follows the answer", async () => {
    const chat = await mount(view);
    const field = chat.querySelector("[data-mid]")!.appendChild(document.createElement("input"));
    await act(async () => field.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })));
    await wheel(chat, chat, -2);
    await grow(80);
    expect(below(chat)).toBe(0);
  });

  it("stays there when a sideways swipe runs out before the chat has moved", async () => {
    const chat = await mount(view);
    for (let i = 0; i < 2; i++) await wheel(chat, chat, -6, 25);
    await act(async () => {
      for (const deltaY of [-5, -1]) chat.dispatchEvent(new WheelEvent("wheel", { deltaY, deltaX: 25, bubbles: true }));
      chat.scrollTop -= 5;
      chat.dispatchEvent(new Event("scroll"));
    });
    await grow(120);
    expect(below(chat)).toBe(0);
  });

  it("stays there when a busy PC moves it late and once for three sideways turns", async () => {
    const chat = await mount(view);
    const at = (event: Event, value: number) => chat.dispatchEvent(Object.defineProperty(event, "timeStamp", { value }));
    await act(async () => {
      for (const deltaY of [4, -6, -6, -6]) at(new WheelEvent("wheel", { deltaY, deltaX: 25, bubbles: true }), 1_000);
      chat.scrollTop -= 18;
      at(new Event("scroll"), 3_000);
    });
    await grow(120);
    expect(below(chat)).toBe(0);
  });

  it("holds the place the scrollbar was pulled to right after a sideways swipe", async () => {
    const chat = await mount(view);
    await act(async () => {
      for (const deltaY of [-24, -1]) chat.dispatchEvent(new WheelEvent("wheel", { deltaY, deltaX: 75, bubbles: true }));
      chat.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      chat.scrollTop -= 36;
      chat.dispatchEvent(new Event("scroll"));
    });
    await grow(120);
    expect(below(chat)).toBe(156);
  });

  it("stays there after a sideways swipe", async () => {
    const chat = await mount(view);
    for (let i = 0; i < 5; i++) await wheel(chat, chat, -1, 40);
    await grow(120);
    expect(below(chat)).toBe(0);
  });

  it("stays there after slow sideways swipes that also move up, and counts from the start after one", async () => {
    const chat = await mount(view);
    for (let i = 0; i < 3; i++) await wheel(chat, chat, -6, 100, 1_000 + i * 250);
    await grow(120);
    expect(below(chat)).toBe(0);
    for (const [i, sideways] of [0, 0, 100, 0].entries()) await wheel(chat, chat, -5, sideways, 3_000 + i * 250);
    await grow(120);
    expect(below(chat)).toBe(0);
    await wheel(chat, chat, -100, 40, 5_000);
    await grow(120);
    expect(below(chat)).toBe(220);
  });

  it("stays there while a box inside a message is scrolled, until that box is at its top and the chat moves", async () => {
    const chat = await mount(view);
    const box = chat.querySelector('[data-mid="m29"]')!.appendChild(document.createElement("div"));
    box.style.overflowY = "auto";
    box.scrollTop = 100;
    await wheel(box, box, -100);
    await grow(120);
    expect(below(chat)).toBe(0);
    await wheel(box, chat, -100);
    await grow(120);
    expect(below(chat)).toBe(220);
  });

  it("holds the reader's place after a real turn up, and after a slow one", async () => {
    const chat = await mount(view);
    await wheel(chat, chat, -100);
    await grow(120);
    expect(below(chat)).toBe(220);
    await wheel(chat, chat, 220);
    await grow(120);
    expect(below(chat)).toBe(0);
    for (let i = 0; i < 4; i++) await wheel(chat, chat, -3);
    await grow(120);
    expect(below(chat)).toBe(132);
  });

  it("holds the reader's place once small turns with pauses between them moved the chat 16 px", async () => {
    const chat = await mount(view);
    for (let i = 0; i < 2; i++) await wheel(chat, chat, -7, 0, 1_000 + i * 250);
    await grow(120);
    expect(below(chat)).toBe(0);
    for (let i = 0; i < 3; i++) await wheel(chat, chat, -7, 0, 2_000 + i * 250);
    await grow(120);
    expect(below(chat)).toBe(141);
  });

  it("stays there when text arrives between brushes, drawn or not yet, and when the end moves up", async () => {
    const chat = await mount(view);
    for (let i = 0; i < 6; i++) {
      await wheel(chat, chat, -5, 0, 1_000 + i * 1_000);
      await grow(120);
    }
    expect(below(chat)).toBe(0);
    await wheel(chat, chat, -5, 0, 10_000);
    tall += 120;
    await wheel(chat, chat, -5, 0, 11_000);
    await grow(0);
    expect(below(chat)).toBe(0);
    for (let i = 0; i < 2; i++) await wheel(chat, chat, -7, 0, 12_000 + i * 1_000);
    tall -= 48;
    chat.scrollTop = tall - VIEW;
    await wheel(chat, chat, -5, 0, 14_000);
    await grow(120);
    expect(below(chat)).toBe(0);
  });

  it("stays at the end when widening the chat moves scrollTop during layout reflow", async () => {
    const chat = await mount(view);
    await act(async () => {
      // Side pane replaced by narrower Group details: chat widens, a picture grows taller,
      // and the browser shifts scrollTop up while firing scroll before ResizeObserver.
      wide = 920;
      tall = 3_115;
      chat.scrollTop = 2_340;
      chat.dispatchEvent(new Event("scroll"));
    });
    await grow(0);
    expect(below(chat)).toBe(0);
  });
});

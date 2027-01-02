// @vitest-environment happy-dom
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Bot, Group, Message, useStore } from "@/state/store";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const LINE = { en: "Add Wink to your home screen", ko: "홈 화면에 Wink 추가" };
const STEPS = { en: /Share[\s\S]*Add to Home Screen/, ko: /공유[\s\S]*홈 화면에 추가/ };
const CLOSE = /close|dismiss|hide|not now|닫기|숨기기/i;

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1";
const ANDROID = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36";
const PC = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

interface Device { userAgent: string; platform: string; width: number; height: number; touch: boolean; installed?: boolean }
const iphone: Device = { userAgent: IPHONE, platform: "iPhone", width: 390, height: 844, touch: true };
const android: Device = { userAgent: ANDROID, platform: "Linux armv81", width: 412, height: 915, touch: true };
const pc: Device = { userAgent: PC, platform: "Win32", width: 1440, height: 900, touch: false };

const said = (id: string, role: Message["role"], text: string, parentId?: string): Message => ({ id, at: Date.now(), role, kind: "text", text, parentId });
const asked = said("u1", "user", "Make me a pour timer.");
const answer = said("a1", "bot", "It's ready. Have a look.", "u1");
const question: Message = {
  id: "q1", at: Date.now(), role: "bot", kind: "options", parentId: "u1",
  card: { title: "Jun asks", subtitle: "Which one should I make for you?", options: ["Pour timer", "Menu colors"], askUser: true, staysOpen: true },
};
const failed: Message = { id: "f1", at: Date.now(), role: "bot", kind: "activity", parentId: "u1", tool: { name: "error: the engine stopped", ok: false } };

const bot = (id: string, messages: Message[], more: Partial<Bot> = {}): Bot => ({
  id, threadId: `thread-${id}`, name: id === "jun" ? "Jun" : "Mira", title: "", description: "", notifications: false,
  color: "blue", unread: false, busy: false, activity: "idle", modelSelection: { instanceId: "inst", model: "m" },
  messages, activeLeafId: messages.at(-1)?.id, hasMore: false, ...more,
});

class Source {
  static last: Source;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close() {}
  constructor() { Source.last = this; }
}

/** The media queries a page can ask, answered as this device's browser would. */
function matches(query: string, device: Device): boolean {
  return query.split(",").some((part) => {
    const not = /^\s*not\b/.test(part);
    const all = [...part.matchAll(/\(([\w-]+)\s*:\s*([^)]+)\)/g)].every(([, name, raw]) => {
      const value = raw!.trim();
      switch (name) {
        case "max-width": return device.width <= parseFloat(value);
        case "min-width": return device.width >= parseFloat(value);
        case "max-height": return device.height <= parseFloat(value);
        case "min-height": return device.height >= parseFloat(value);
        case "pointer": case "any-pointer": return value === (device.touch ? "coarse" : "fine");
        case "hover": case "any-hover": return value === (device.touch ? "none" : "hover");
        case "orientation": return value === (device.width > device.height ? "landscape" : "portrait");
        case "display-mode": return value === (device.installed ? "standalone" : "browser");
        default: return false;
      }
    });
    return not ? !all : all;
  });
}

let root: Root | null = null;
interface Chats { bots: Bot[]; groups: Group[] }
let chats: Chats;
let dispatch: ReturnType<typeof useStore>["dispatch"];
let cover: (covered: boolean) => void;

function hold(device: Device) {
  const media = (query: string) => Object.assign(new EventTarget(), { matches: matches(query, device), media: query, onchange: null, addListener() {}, removeListener() {} });
  vi.stubGlobal("matchMedia", media);
  vi.spyOn(window, "matchMedia").mockImplementation(media);
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(device.userAgent);
  vi.spyOn(navigator, "platform", "get").mockReturnValue(device.platform);
  vi.spyOn(navigator, "maxTouchPoints", "get").mockReturnValue(device.touch ? 5 : 0);
  Object.defineProperty(navigator, "standalone", { configurable: true, value: device.platform === "iPhone" ? Boolean(device.installed) : undefined });
  Object.assign(window, { innerWidth: device.width, innerHeight: device.height });
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("EventSource", Source);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url).startsWith("/api/bots?")
    ? Response.json({ ...chats, computerControl: {} })
    : new Response("{}", { status: 404 })));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(console, "warn").mockImplementation(() => {});
}

async function leave() {
  await act(async () => root?.unmount());
  root = null;
  document.body.replaceChildren();
}

/** Wink opened anew, as by a reload: only what the browser keeps is still there. */
async function open(device: Device, { locale = "en", early, chat = "jun" }: { locale?: "en" | "ko"; early?: Event; chat?: string } = {}) {
  await leave();
  hold(device);
  vi.resetModules();
  const { useState } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { applyLocale, I18nProvider } = await import("@/lib/i18n");
  const { StoreProvider, useStore } = await import("@/state/store");
  const { ChatView } = await import("./ChatView");
  const { GroupView } = await import("./GroupView");
  applyLocale(locale);
  vi.spyOn(navigator, "language", "get").mockReturnValue(locale === "ko" ? "ko-KR" : "en-US");
  if (early) window.dispatchEvent(early);
  function Screen() {
    const store = useStore();
    dispatch = store.dispatch;
    const [hidden, setHidden] = useState(false);
    cover = setHidden;
    const group = store.state.groups.find((each) => each.id === store.state.selectedId);
    const open = store.state.bots.find((each) => each.id === store.state.selectedId);
    return group ? createElement(GroupView, { group }) : open ? createElement(ChatView, { bot: open, hidden }) : null;
  }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(Screen)))));
  await act(async () => {
    Source.last.onopen?.();
    Source.last.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "s:1" }), lastEventId: "s:1" });
  });
  await go(chat);
}

const go = async (id: string) => {
  await act(async () => dispatch({ type: "select", id }));
  await vi.waitFor(() => expect(document.querySelectorAll("textarea").length).toBeGreaterThan(0));
};
type Frame = { kind: "message"; threadId: string; message: Message } | { kind: "bot"; bot: Partial<Bot> };
const tell = (frame: Frame) => act(async () => Source.last.onmessage!({ data: JSON.stringify(frame), lastEventId: "" }));
const say = (message: Message, id = "jun") => tell({ kind: "message", threadId: `thread-${id}`, message });
const turn = (busy: boolean, id = "jun") => tell({ kind: "bot", bot: { id, threadId: `thread-${id}`, busy, activity: busy ? "working" : "idle" } });

const count = (words: string) => document.body.textContent!.split(words).length - 1;
const lines = (locale: "en" | "ko" = "en") => count(LINE[locale]);
/** The smallest thing on screen that says all of this. */
function saying(words: string | RegExp): HTMLElement | undefined {
  const has = (el: Element) => el.textContent!.search(words) >= 0;
  return [...document.body.querySelectorAll<HTMLElement>("*")].filter((el) => has(el) && ![...el.children].some(has)).at(-1);
}
const tap = (el: HTMLElement | undefined) => act(async () => {
  expect(Boolean(el), "something to tap").toBe(true);
  (el!.closest<HTMLElement>("button, a, [role=button]") ?? el!).click();
});
/** The X that stands beside these words. */
function closer(words: string | RegExp): HTMLElement | undefined {
  const own = saying(words);
  const main = own?.closest("button, a, [role=button]");
  const name = (el: Element) => `${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("title") ?? ""} ${el.textContent}`;
  for (let box = own?.parentElement; box && !box.querySelector("textarea"); box = box.parentElement) {
    const found = [...box.querySelectorAll<HTMLElement>("button, [role=button]")].find((each) => each !== main && CLOSE.test(name(each)));
    if (found) return found;
  }
}
const before = (a: Element | undefined | null, b: Element | undefined | null) =>
  Boolean(a && b && a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

/** The browser's own offer to install, as Chrome on Android hands it to a page. */
function offer(outcome: "accepted" | "dismissed" = "accepted") {
  const prompt = vi.fn(async () => ({ outcome, platform: "web" }));
  const event = Object.assign(new Event("beforeinstallprompt", { cancelable: true }), { prompt, userChoice: Promise.resolve({ outcome, platform: "web" }), platforms: ["web"] });
  return { event, prompt, arrive: () => act(async () => void window.dispatchEvent(event)) };
}

const withAnswer = () => { chats = { bots: [bot("jun", [asked, answer]), bot("mira", [{ ...asked, id: "u9" }, { ...answer, id: "a9", parentId: "u9" }])], groups: [] }; };

afterEach(async () => {
  await leave();
  Reflect.deleteProperty(navigator, "standalone");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

describe("an iPhone's browser", () => {
  it.each(["en", "ko"] as const)("shows one line between the finished answer and the message box (%s)", async (locale) => {
    withAnswer();
    await open(iphone, { locale });
    await vi.waitFor(() => expect(lines(locale)).toBe(1));
    expect(before(saying(answer.text!), saying(LINE[locale])), "under the answer").toBe(true);
    expect(before(saying(LINE[locale]), [...document.querySelectorAll("textarea")].at(-1)), "above the message box").toBe(true);
  });

  it.each(["en", "ko"] as const)("turns the line into the steps on a tap, and the X closes them for good (%s)", async (locale) => {
    withAnswer();
    await open(iphone, { locale });
    await tap(saying(LINE[locale]));
    expect(Boolean(saying(STEPS[locale])), "the steps").toBe(true);
    expect(lines(locale)).toBe(0);
    await tap(closer(STEPS[locale]));
    await vi.waitFor(() => expect(STEPS[locale].test(document.body.textContent!)).toBe(false));
    expect(lines(locale)).toBe(0);
    await open(iphone, { locale });
    expect(lines(locale)).toBe(0);
    expect(STEPS[locale].test(document.body.textContent!)).toBe(false);
  });

  it("never shows it again after the X: not under the next answer, in another chat or after a reload", async () => {
    withAnswer();
    await open(iphone);
    await tap(closer(LINE.en));
    await vi.waitFor(() => expect(lines()).toBe(0));
    await say(said("u2", "user", "Make the cups smaller.", "a1"));
    await turn(true);
    await say(said("a2", "bot", "They are smaller now.", "u2"));
    await turn(false);
    expect(count("They are smaller now.")).toBe(1);
    expect(lines()).toBe(0);
    await go("mira");
    expect(lines()).toBe(0);
    await open(iphone);
    expect(lines()).toBe(0);
    await open(iphone, { chat: "mira" });
    expect(lines()).toBe(0);
  });

  it("waits until the answer is finished", async () => {
    chats = { bots: [bot("jun", [asked], { busy: true, activity: "working" })], groups: [] };
    await open(iphone);
    expect(lines()).toBe(0);
    await say(said("n1", "bot", "I'm building your pour timer now.", "u1"));
    expect(lines()).toBe(0);
    await say({ ...answer, parentId: "n1" });
    await turn(false);
    await vi.waitFor(() => expect(lines()).toBe(1));
    expect(before(saying(answer.text!), saying(LINE.en)), "under the answer").toBe(true);
  });

  it("stands there once however many answers there are", async () => {
    chats = { bots: [bot("jun", [asked, answer, said("u2", "user", "Smaller cups.", "a1"), said("a2", "bot", "Done, smaller.", "u2")])], groups: [] };
    await open(iphone);
    expect(lines()).toBe(1);
    await say(said("u3", "user", "Thanks.", "a2"));
    await turn(true);
    await say(said("a3", "bot", "Any time.", "u3"));
    await turn(false);
    expect(lines()).toBeLessThanOrEqual(1);
  });
});

describe("the steps on an iPhone", () => {
  const opened = async (locale: "en" | "ko" = "en") => {
    withAnswer();
    await open(iphone, { locale });
    await tap(saying(LINE[locale]));
  };
  const steps = (locale: "en" | "ko" = "en") => STEPS[locale].test(document.body.textContent!);

  it("are still there after the menu, Settings or bot details covered the chat", async () => {
    await opened();
    await act(async () => cover(true));
    await act(async () => cover(false));
    expect(steps()).toBe(true);
    expect(lines()).toBe(0);
  });

  it("are still there after a look at another chat, which shows no second line", async () => {
    await opened();
    await go("mira");
    expect(lines()).toBe(0);
    await go("jun");
    expect(steps()).toBe(true);
    expect(lines()).toBe(0);
  });

  it("stay while a message is sent, answered and followed by a question, until the X", async () => {
    await opened();
    await say(said("u2", "user", "Make the cups smaller.", "a1"));
    expect(steps()).toBe(true);
    await turn(true);
    expect(steps()).toBe(true);
    await say(said("a2", "bot", "They are smaller now.", "u2"));
    expect(steps()).toBe(true);
    await turn(false);
    await say({ ...question, parentId: "a2" });
    expect(steps()).toBe(true);
    expect(before(saying("They are smaller now."), saying(STEPS.en)), "under the answer").toBe(true);
    await tap(closer(STEPS.en));
    expect(steps()).toBe(false);
    await go("mira");
    await go("jun");
    expect(steps()).toBe(false);
    expect(lines()).toBe(0);
  });

  it.each(["en", "ko"] as const)("give way to the line after a reload without the X (%s)", async (locale) => {
    await opened(locale);
    await open(iphone, { locale });
    expect(steps(locale)).toBe(false);
    expect(lines(locale)).toBe(1);
  });

  it("are over once Wink runs from the home screen", async () => {
    await opened();
    await open({ ...iphone, installed: true });
    expect(steps()).toBe(false);
    expect(lines()).toBe(0);
    await open(iphone);
    expect(steps()).toBe(false);
    expect(lines()).toBe(0);
  });
});

describe("an Android phone's browser", () => {
  it.each(["before the chat is on screen", "after it"])("opens the browser's own install window, offered %s, and is then gone for good", async (when) => {
    withAnswer();
    const install = offer();
    await open(android, when === "after it" ? {} : { early: install.event });
    if (when === "after it") await install.arrive();
    await vi.waitFor(() => expect(lines()).toBe(1));
    expect(install.prompt).not.toHaveBeenCalled();
    await tap(saying(LINE.en));
    expect(install.prompt).toHaveBeenCalledTimes(1);
    await act(async () => void window.dispatchEvent(new Event("appinstalled")));
    await vi.waitFor(() => expect(lines()).toBe(0));
    const again = offer();
    await open(android, { early: again.event });
    await again.arrive();
    expect(lines()).toBe(0);
  });

  it("goes away when Wink is installed from the browser's own menu", async () => {
    withAnswer();
    const install = offer();
    await open(android, { early: install.event });
    await install.arrive();
    await vi.waitFor(() => expect(lines()).toBe(1));
    await act(async () => void window.dispatchEvent(new Event("appinstalled")));
    await vi.waitFor(() => expect(lines()).toBe(0));
  });

  it("never leaves a line whose tap does nothing after the install window was closed", async () => {
    withAnswer();
    const install = offer("dismissed");
    await open(android, { early: install.event });
    await install.arrive();
    await vi.waitFor(() => expect(lines()).toBe(1));
    await tap(saying(LINE.en));
    expect(install.prompt).toHaveBeenCalledTimes(1);
    if (lines() === 0) return;
    const was = document.body.textContent;
    await tap(saying(LINE.en));
    expect(install.prompt.mock.calls.length > 1 || document.body.textContent !== was).toBe(true);
  });

  it("has no dead line in a browser that never offers to install", async () => {
    withAnswer();
    await open(android);
    if (lines() === 0) return;
    const was = document.body.textContent;
    await tap(saying(LINE.en));
    expect(document.body.textContent !== was).toBe(true);
  });
});

describe("nobody else", () => {
  it.each([
    ["a computer", pc],
    ["a narrow window on a computer", { ...pc, width: 390, height: 844 }],
    ["Wink opened from an iPhone's home screen", { ...iphone, installed: true }],
    ["Wink opened from an Android home screen", { ...android, installed: true }],
  ])("sees it: %s", async (_who, device) => {
    withAnswer();
    const install = offer();
    await open(device, { early: install.event });
    await install.arrive();
    expect(count(answer.text!)).toBe(1);
    expect(lines()).toBe(0);
    expect(install.prompt).not.toHaveBeenCalled();
  });

  it.each([
    ["nothing was said yet", []],
    ["the bot has not answered", [asked]],
    ["the bot only asks something", [asked, question]],
    ["the answer failed", [asked, failed]],
  ])("sees it while %s", async (_when, messages) => {
    chats = { bots: [bot("jun", messages)], groups: [] };
    const install = offer();
    await open(android, { early: install.event });
    await install.arrive();
    expect(lines()).toBe(0);
    await open(iphone);
    expect(lines()).toBe(0);
  });
});

it("keeps the chat usable, and the X working, in a window that stores nothing", async () => {
  withAnswer();
  await open(iphone);
  const refuse = () => { throw new DOMException("The operation is insecure.", "SecurityError"); };
  await leave();
  vi.stubGlobal("localStorage", { getItem: refuse, setItem: refuse, removeItem: refuse, clear() {}, key: () => null, length: 0 });
  await open(iphone);
  expect(count(answer.text!)).toBe(1);
  if (lines() === 0) return;
  await tap(closer(LINE.en));
  await vi.waitFor(() => expect(lines()).toBe(0));
  expect(count(answer.text!)).toBe(1);
});

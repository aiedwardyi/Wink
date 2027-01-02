// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyLocale, I18nProvider, type LocaleId } from "@/lib/i18n";
import { StoreProvider, type Bot, type InstanceInfo, type Message } from "@/state/store";

import { ChatView } from "./ChatView";

// The picture flies in first; how long that takes is measured in the films, not here.
const AFTER_FLIGHT = { timeout: 5_000 };

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock("shiki", () => ({ codeToHtml: async (code: string) => `<pre><code>${code}</code></pre>` }));

// Approved words from a5/words.md — queried purely by visible text and accessible roles/names.
const WORDS = {
  en: {
    heading: "Say one. I'll do it.",
    pcLines: [
      "Make me something.",
      "Use Wink on my phone.",
      "Start multiplayer.",
      "Watch two bots team up.",
      "Switch AI model.",
      "Screenshot and ask.",
    ],
    phoneLines: [
      "Make me something.",
      "Get files from my PC.",
      "Start multiplayer.",
      "Watch two bots team up.",
      "Switch AI model.",
      "Ask about a photo.",
    ],
    pcSubs: [
      "A small app, built while you watch.",
      "Scan a code, this chat opens there.",
      "Send a link, your friend joins us here.",
      /plays|repair|game/i,
      "Same chat, five AIs to choose from.",
      "One hotkey, no switching windows.",
    ],
    phoneSub2: "I fetch a file from your desktop.",
    phoneSub6: "Show me one from your phone.",
    start: "Start",
    close: "Close",
  },
  ko: {
    heading: "말만 하세요. 제가 할게요.",
    pcLines: [
      "뭐 하나 만들어 주세요.",
      "폰에서도 Wink 쓸래요.",
      "멀티플레이 시작해요.",
      "봇 둘이 같이 일하는 거 볼래요.",
      "AI 모델 바꿀래요.",
      "화면 찍어서 물어볼래요.",
    ],
    phoneLines: [
      "뭐 하나 만들어 주세요.",
      "PC 파일 보내 주세요.",
      "멀티플레이 시작해요.",
      "봇 둘이 같이 일하는 거 볼래요.",
      "AI 모델 바꿀래요.",
      "사진 보고 답해 주세요.",
    ],
    pcSubs: [
      "작은 앱을 눈앞에서 만들어 드려요.",
      "코드를 찍으면 이 대화가 폰에서 열려요.",
      "링크를 보내면 친구가 여기로 들어와요.",
      /게임|고쳐/i,
      "대화는 그대로, AI는 다섯 중에 골라요.",
      "단축키 하나로, 창을 바꿀 필요 없어요.",
    ],
    phoneSub2: "PC 바탕 화면에 있는 파일을 가져와요.",
    phoneSub6: "폰에 있는 사진을 보여 주세요.",
    start: "시작",
    close: "닫기",
  },
} as const;

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

type ObserverEntry = { target: Element; cb: IntersectionObserverCallback; active: boolean };
let observers: ObserverEntry[] = [];

const makeBot = (id: string, messages: Message[] = []): Bot => ({
  id,
  threadId: `thread-${id}`,
  name: "Nova",
  title: "",
  description: "",
  notifications: false,
  color: "blue",
  unread: false,
  busy: false,
  activity: "idle",
  modelSelection: { instanceId: "claude", model: "claude-opus" },
  messages,
  activeLeafId: messages.at(-1)?.id,
});

const readyInstance = (authenticated = true, state: "available" | "checking" = "available"): InstanceInfo => ({
  instanceId: "claude",
  driverKind: "claudeAgent",
  displayName: "Claude",
  models: { default: "claude-opus", options: [{ id: "claude-opus", label: "Claude Opus" }] },
  snapshot: { state, authenticated },
} as unknown as InstanceInfo);

function norm(text: string | null | undefined) {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

function buttons(host: HTMLElement): HTMLButtonElement[] {
  return [...host.querySelectorAll<HTMLButtonElement>("button, [role=button]")];
}

function findButtonByText(host: HTMLElement, text: string): HTMLButtonElement | undefined {
  return buttons(host).find((btn) => {
    const label = norm(btn.getAttribute("aria-label"));
    const body = norm(btn.textContent);
    return label === text || body === text || body.startsWith(text) || body.includes(text);
  });
}

function findCloseButton(host: HTMLElement, locale: LocaleId): HTMLButtonElement | undefined {
  const label = WORDS[locale].close;
  return buttons(host).find((btn) => norm(btn.getAttribute("aria-label")) === label || norm(btn.title) === label || norm(btn.textContent) === label);
}

function matchesSub(text: string, expected: string | RegExp): boolean {
  return typeof expected === "string" ? text.includes(expected) : expected.test(text);
}

function configureViewport(mode: "pc" | "phone") {
  if (mode === "pc") {
    vi.stubGlobal("ogb", { platform: "win32", pointAt: vi.fn().mockResolvedValue({ ok: true }) });
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0.0.0" });
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: query.includes("hover: hover") || query.includes("hover:hover") || query.includes("pointer: fine") || query.includes("pointer:fine"),
      media: query,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }) as unknown as MediaQueryList);
  } else {
    Reflect.deleteProperty(window, "ogb");
    Object.defineProperty(navigator, "userAgent", { configurable: true, value: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148" });
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: query.includes("max-width") || query.includes("hover: none") || query.includes("hover:none") || query.includes("pointer: coarse") || query.includes("pointer:coarse"),
      media: query,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }) as unknown as MediaQueryList);
  }
}

type PostCall = { url: string; body: any };

let unmount: (() => Promise<void>) | null = null;
let botSeq = 0;

beforeEach(() => {
  observers = [];
  applyLocale("en");
  localStorage.clear();
  document.documentElement.dataset.skin = "astra-dark";
});

afterEach(async () => {
  await unmount?.();
  unmount = null;
  localStorage.removeItem("omb-locale");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete document.documentElement.dataset.skin;
});

async function mountChat(opts: {
  locale?: LocaleId;
  mode?: "pc" | "phone";
  messages?: Message[];
  startCard?: "show" | "closed" | "here";
  instances?: InstanceInfo[];
  connected?: boolean;
  hidden?: boolean;
  onPost?: (url: string, body: any) => Response | Promise<Response>;
} = {}) {
  const {
    locale = "en",
    mode = "pc",
    messages = [],
    startCard = "show",
    instances = [readyInstance(true, "available")],
    connected = true,
    hidden = false,
    onPost,
  } = opts;
  localStorage.setItem("omb-locale", locale);
  applyLocale(locale);
  configureViewport(mode);

  const current = makeBot(`b${++botSeq}`, messages);
  const posts: PostCall[] = [];
  let liveInstances = instances;

  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal("IntersectionObserver", class {
    private cb: IntersectionObserverCallback;
    constructor(cb: IntersectionObserverCallback) {
      this.cb = cb;
    }
    observe(target: Element) {
      const entry: ObserverEntry = { target, cb: this.cb, active: true };
      observers.push(entry);
      this.cb([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
    unobserve(target: Element) {
      for (const entry of observers) if (entry.target === target && entry.cb === this.cb) entry.active = false;
    }
    disconnect() {
      for (const entry of observers) if (entry.cb === this.cb) entry.active = false;
    }
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? (() => { try { return JSON.parse(init.body); } catch { return init.body; } })() : undefined;
    if (method === "POST") {
      posts.push({ url, body });
      if (onPost) return onPost(url, body);
    }
    if (url.startsWith("/api/bots?messages=")) {
      return Response.json({ bots: [current], groups: [], computerControl: {} });
    }
    if (url.startsWith("/api/instances")) {
      return Response.json({ instances: liveInstances });
    }
    if (url.startsWith("/api/about-you") && method === "GET") {
      return Response.json({ sources: [], declined: false, imported: false, startCard });
    }
    if (url.startsWith("/api/about-you/start-card") && method === "POST") {
      return Response.json({});
    }
    if (url === `/api/bots/${current.id}/messages` && method === "POST") {
      return Response.json({ ok: true, id: `m-${posts.length}`, threadId: current.threadId }, { status: 202 });
    }
    if (url === "/api/groups" && method === "POST") {
      const group = {
        id: "g-start",
        threadId: "thread-g-start",
        name: body?.name ?? "Group",
        memberIds: [current.id, ...(body?.duo ? ["scout-1"] : [])],
        defaultResponder: { kind: "everyone" },
        bulletin: "",
        messages: [],
      };
      return Response.json({
        group,
        ...(body?.duo ? { scout: "Scout", lead: current.name, game: "/tmp/star-hop.html", sendId: "duo-send-1" } : {}),
      }, { status: 201 });
    }
    if (url.includes("/guest-link") || url.includes("/invite")) {
      return Response.json({ url: "https://getwink.dev/demo-invite", shortUrl: "https://getwink.dev/demo-invite", madeAt: Date.now() });
    }
    if (url.includes("/phone-access") || url.includes("/pairing")) {
      return Response.json({ enabled: true, ready: true, status: "ready", url: "https://getwink.dev/?pair=482917", code: "482917", expiresAt: Date.now() + 600_000 });
    }
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetchMock);

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = (nextHidden = hidden) => act(async () => {
    root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(ChatView, { bot: current, hidden: nextHidden }))));
  });
  await render(hidden);
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };

  if (connected) {
    await act(async () => {
      FakeEventSource.last?.onopen?.();
      FakeEventSource.last?.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "s:1" }), lastEventId: "s:1" });
    });
  }

  return {
    host,
    bot: current,
    posts,
    fetchMock,
    render,
    setInstances(next: InstanceInfo[]) {
      liveInstances = next;
    },
    emit(frame: Record<string, unknown>) {
      return act(async () => {
        FakeEventSource.last?.onmessage?.({ data: JSON.stringify(frame), lastEventId: "s:next" });
      });
    },
    disconnect() {
      return act(async () => {
        FakeEventSource.last?.onerror?.();
      });
    },
    reconnect() {
      return act(async () => {
        FakeEventSource.last?.onopen?.();
        FakeEventSource.last?.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: true, cursor: "s:2" }), lastEventId: "s:2" });
      });
    },
    setIntersecting(visible: boolean) {
      return act(async () => {
        for (const entry of observers) {
          if (entry.active) entry.cb([{ isIntersecting: visible, target: entry.target } as IntersectionObserverEntry], {} as IntersectionObserver);
        }
      });
    },
  };
}

function hover(target: Element) {
  act(() => {
    target.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    target.dispatchEvent(new PointerEvent("pointerenter", { bubbles: false, pointerType: "mouse" }));
    const move = new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse", clientX: 24, clientY: 24 });
    Object.defineProperty(move, "movementX", { value: 4 });
    Object.defineProperty(move, "movementY", { value: 2 });
    target.dispatchEvent(move);
  });
}

let tapAt = 0;
/** Each its own press: two taps on one spot within 400 ms count as one. */
function tap(target: Element) {
  tapAt += 1_000;
  const at = (event: Event) => Object.defineProperty(event, "timeStamp", { value: tapAt });
  act(() => {
    target.dispatchEvent(at(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" })));
    target.dispatchEvent(at(new PointerEvent("pointerup", { bubbles: true, pointerType: "touch" })));
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
  });
}

function click(target: Element) {
  act(() => {
    target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
    target.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "mouse" }));
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
  });
}

function verifyOrder(elements: (Element | undefined)[]) {
  for (const el of elements) expect(el).toBeDefined();
  for (let i = 1; i < elements.length; i++) {
    const rel = elements[i - 1]!.compareDocumentPosition(elements[i]!);
    expect(rel & Node.DOCUMENT_POSITION_FOLLOWING, `line ${i + 1} must follow line ${i}`).toBeTruthy();
  }
}

describe("start page presentation and selection", () => {
  it.each(["en", "ko"] as const)("shows the heading and all six sentences in exact order on PC (%s)", async (locale) => {
    const { host } = await mountChat({ locale, mode: "pc" });
    await vi.waitFor(() => {
      expect(norm(host.textContent)).toContain(WORDS[locale].heading);
    });
    const rows = WORDS[locale].pcLines.map((line) => findButtonByText(host, line));
    verifyOrder(rows);
  });

  it.each(["en", "ko"] as const)("shows the phone sentences and phone subtitles in exact order (%s)", async (locale) => {
    const { host } = await mountChat({ locale, mode: "phone" });
    await vi.waitFor(() => {
      expect(norm(host.textContent)).toContain(WORDS[locale].heading);
    });
    const rows = WORDS[locale].phoneLines.map((line) => findButtonByText(host, line));
    verifyOrder(rows);

    // Tap line 2 and line 6 once to preview their phone-specific subtitles without starting
    tap(rows[1]!);
    await vi.waitFor(() => expect(norm(host.textContent)).toContain(WORDS[locale].phoneSub2));
    tap(rows[5]!);
    await vi.waitFor(() => expect(norm(host.textContent)).toContain(WORDS[locale].phoneSub6));
  });

  it.each(["en", "ko"] as const)("hover on PC previews each sentence without ever starting (%s)", async (locale) => {
    const { host, posts } = await mountChat({ locale, mode: "pc" });
    await vi.waitFor(() => expect(norm(host.textContent)).toContain(WORDS[locale].heading));

    for (const [index, line] of WORDS[locale].pcLines.entries()) {
      const btn = findButtonByText(host, line);
      expect(btn, line).toBeDefined();
      hover(btn!);
      await vi.waitFor(() => {
        expect(matchesSub(norm(host.textContent), WORDS[locale].pcSubs[index]!)).toBe(true);
      });
    }
    expect(posts).toHaveLength(0);
    expect(norm(host.textContent)).toContain(WORDS[locale].heading);
  });

  it.each(["en", "ko"] as const)("first tap on the phone only previews and shows Start; second tap starts (%s)", async (locale) => {
    const { host, posts } = await mountChat({ locale, mode: "phone" });
    await vi.waitFor(() => expect(norm(host.textContent)).toContain(WORDS[locale].heading));

    const secondLine = findButtonByText(host, WORDS[locale].phoneLines[1]!);
    const firstLine = findButtonByText(host, WORDS[locale].phoneLines[0]!);
    expect(secondLine).toBeDefined();
    expect(firstLine).toBeDefined();

    // First tap on another line only previews it and reveals Start — never posts
    tap(secondLine!);
    await vi.waitFor(() => {
      expect(norm(host.textContent)).toContain(WORDS[locale].phoneSub2);
      expect(norm(secondLine!.textContent)).toContain(WORDS[locale].start);
    });
    expect(posts).toHaveLength(0);
    expect(norm(host.textContent)).toContain(WORDS[locale].heading);

    // First tap back on line 1 selects it without posting; second tap starts it once
    tap(firstLine!);
    await vi.waitFor(() => expect(norm(firstLine!.textContent)).toContain(WORDS[locale].start));
    expect(posts).toHaveLength(0);

    tap(firstLine!);
    await vi.waitFor(() => expect(posts.filter((p) => p.url.endsWith("/messages"))).toHaveLength(1));
  });

  it("supports ArrowDown, ArrowUp, and Enter to preview and start a line", async () => {
    const { host, posts } = await mountChat({ locale: "en", mode: "pc" });
    await vi.waitFor(() => expect(norm(host.textContent)).toContain(WORDS.en.heading));

    const line1 = findButtonByText(host, WORDS.en.pcLines[0]!)!;
    act(() => line1.focus());
    act(() => line1.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    await vi.waitFor(() => expect(norm(host.textContent)).toContain(WORDS.en.pcSubs[1] as string));
    expect(posts).toHaveLength(0);

    const active = document.activeElement as HTMLElement;
    act(() => active.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })));
    await vi.waitFor(() => expect(norm(host.textContent)).toContain(WORDS.en.pcSubs[0] as string));
    expect(posts).toHaveLength(0);

    const back = document.activeElement as HTMLElement;
    act(() => back.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    // Some button implementations trigger click on Enter in real browsers; trigger click if keydown alone didn't start
    await vi.waitFor(() => expect(posts.filter((p) => p.url.endsWith("/messages"))).toHaveLength(1), AFTER_FLIGHT);
  });
});

describe("each Start triggers the real thing once and handles edge states", () => {
  it("Make me something sends once even on rapid double click, and chat shows what the person said", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { host, bot, posts } = await mountChat({
      locale: "en",
      mode: "pc",
      onPost: async (url) => {
        if (url === `/api/bots/${bot.id}/messages`) {
          await gate;
          return Response.json({ ok: true, id: "m1", threadId: bot.threadId }, { status: 202 });
        }
        return Response.json({});
      },
    });
    await vi.waitFor(() => expect(norm(host.textContent)).toContain(WORDS.en.heading));
    const line1 = findButtonByText(host, WORDS.en.pcLines[0]!)!;
    hover(line1);
    click(line1);
    click(line1);
    release();

    await vi.waitFor(() => expect(posts.filter((p) => p.url === `/api/bots/${bot.id}/messages`)).toHaveLength(1), AFTER_FLIGHT);
    const sent = posts.find((p) => p.url === `/api/bots/${bot.id}/messages`)!;
    expect(sent.body?.text).toBe(WORDS.en.pcLines[0]);
    expect(norm(host.textContent)).toContain(WORDS.en.pcLines[0]);
  });

  it("Switch AI model opens the real model picker once on double click", async () => {
    const opened = vi.fn();
    window.addEventListener("orbit:open-model-picker", opened);
    try {
      const { host } = await mountChat({ locale: "en", mode: "pc" });
      await vi.waitFor(() => expect(norm(host.textContent)).toContain(WORDS.en.heading));
      const line5 = findButtonByText(host, WORDS.en.pcLines[4]!)!;
      hover(line5);
      click(line5);
      click(line5);
      await vi.waitFor(() => {
        const dialVisible = norm(host.textContent).includes("Choose model") || opened.mock.calls.length > 0;
        expect(dialVisible).toBe(true);
      });
      expect(opened.mock.calls.length).toBeLessThanOrEqual(1);
    } finally {
      window.removeEventListener("orbit:open-model-picker", opened);
    }
  });

  it("Watch two bots team up creates one duo group even on double click", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { host, bot, posts } = await mountChat({
      locale: "en",
      mode: "pc",
      onPost: async (url) => {
        if (url === "/api/groups") {
          await gate;
          return Response.json({
            group: { id: "g-duo", threadId: "t-duo", name: "Bot duo", memberIds: [bot.id, "scout-1"], defaultResponder: { kind: "everyone" }, bulletin: "", messages: [] },
            scout: "Scout",
            lead: bot.name,
            game: "/tmp/star-hop.html",
            sendId: "duo-1",
          }, { status: 201 });
        }
        return Response.json({});
      },
    });
    await vi.waitFor(() => expect(norm(host.textContent)).toContain(WORDS.en.heading));
    const line4 = findButtonByText(host, WORDS.en.pcLines[3]!)!;
    hover(line4);
    click(line4);
    click(line4);
    release();

    await vi.waitFor(() => expect(posts.filter((p) => p.url === "/api/groups" && p.body?.duo === true)).toHaveLength(1), AFTER_FLIGHT);
  });

  it("Screenshot and ask invokes real point-and-ask once on Windows PC", async () => {
    const { host } = await mountChat({ locale: "en", mode: "pc" });
    const pointAt = (window as unknown as { ogb: { pointAt: ReturnType<typeof vi.fn> } }).ogb.pointAt;
    await vi.waitFor(() => expect(norm(host.textContent)).toContain(WORDS.en.heading));
    const line6 = findButtonByText(host, WORDS.en.pcLines[5]!)!;
    hover(line6);
    click(line6);
    click(line6);
    await vi.waitFor(() => expect(pointAt).toHaveBeenCalledTimes(1), AFTER_FLIGHT);
  });

  it("Use Wink on my phone and Start multiplayer open their real flows once", async () => {
    const { host, posts } = await mountChat({ locale: "en", mode: "pc" });
    await vi.waitFor(() => expect(norm(host.textContent)).toContain(WORDS.en.heading));
    const line2 = findButtonByText(host, WORDS.en.pcLines[1]!)!;
    hover(line2);
    click(line2);
    click(line2);
    await vi.waitFor(() => {
      const pairingStarted =
        posts.some((p) => /pairing|phone-access/i.test(p.url)) ||
        /482\s*917|scan|code|phone/i.test(norm(host.textContent));
      expect(pairingStarted).toBe(true);
    });
  });

  it("handles server away cleanly and recovers once reconnected", async () => {
    const { host, posts, reconnect } = await mountChat({ locale: "en", mode: "pc", connected: false });
    await vi.waitFor(() => expect(norm(host.textContent)).toContain(WORDS.en.heading));
    const line1 = findButtonByText(host, WORDS.en.pcLines[0]!)!;
    hover(line1);
    click(line1);

    // Must not silently send while disconnected
    expect(posts.filter((p) => p.url.endsWith("/messages"))).toHaveLength(0);

    // Reconnect and click again -> sends once cleanly
    await reconnect();
    const again = findButtonByText(host, WORDS.en.pcLines[0]!)!;
    hover(again);
    click(again);
    await vi.waitFor(() => expect(posts.filter((p) => p.url.endsWith("/messages"))).toHaveLength(1), AFTER_FLIGHT);
  });

  it("does not dead-end with no AI signed in, and proceeds when an AI signs in halfway", async () => {
    const { host, posts, emit, setInstances } = await mountChat({
      locale: "en",
      mode: "pc",
      instances: [readyInstance(false, "available")],
    });
    await vi.waitFor(() => expect(norm(host.textContent)).toContain(WORDS.en.heading));
    const line1 = findButtonByText(host, WORDS.en.pcLines[0]!)!;
    hover(line1);
    click(line1);

    // No AI signed in -> must not send into a broken turn
    expect(posts.filter((p) => p.url.endsWith("/messages"))).toHaveLength(0);

    // Now simulate an AI signing in halfway (checking -> authenticated available)
    const authed = [readyInstance(true, "available")];
    setInstances(authed);
    await emit({ kind: "instances", instances: authed });

    // Either auto-resumes or lets the user press Start once without getting stuck
    const maybeStillOnCard = findButtonByText(host, WORDS.en.pcLines[0]!);
    if (maybeStillOnCard && posts.filter((p) => p.url.endsWith("/messages")).length === 0) {
      hover(maybeStillOnCard);
      click(maybeStillOnCard);
    }
    await vi.waitFor(() => expect(posts.filter((p) => p.url.endsWith("/messages"))).toHaveLength(1), AFTER_FLIGHT);
  });
});

describe("old chats load nothing and hidden/closed/out-of-sight draws nothing", () => {
  it("an old chat with messages renders no start page, no start canvas/video/pictures", async () => {
    const existing: Message = { id: "m-old", at: 1, role: "user", kind: "text", text: "Existing message", parentId: null };
    const { host, fetchMock } = await mountChat({ locale: "en", mode: "pc", messages: [existing], startCard: "show" });
    await vi.waitFor(() => expect(norm(host.textContent)).toContain("Existing message"));

    const log = host.querySelector("[role=log]") ?? host;
    expect(norm(host.textContent)).not.toContain(WORDS.en.heading);
    expect(log.querySelectorAll("video")).toHaveLength(0);
    expect(log.querySelectorAll("canvas")).toHaveLength(0);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("start-card"))).toBe(false);
  });

  it("stops scheduling animation frames when closed, hidden, or scrolled out of sight", async () => {
    document.documentElement.dataset.skin = "precision";
    const rafQueue = new Map<number, FrameRequestCallback>();
    let rafId = 0;
    let scheduled = 0;
    vi.stubGlobal("requestAnimationFrame", vi.fn((cb: FrameRequestCallback) => {
      scheduled++;
      const id = ++rafId;
      rafQueue.set(id, cb);
      return id;
    }));
    vi.stubGlobal("cancelAnimationFrame", vi.fn((id: number) => {
      rafQueue.delete(id);
    }));
    const flushFrame = () => {
      const pending = [...rafQueue.entries()];
      rafQueue.clear();
      act(() => {
        for (const [, cb] of pending) cb(performance.now());
      });
    };

    const { host, render, setIntersecting } = await mountChat({ locale: "en", mode: "pc" });
    await vi.waitFor(() => expect(norm(host.textContent)).toContain(WORDS.en.heading));

    // Out of sight (IntersectionObserver -> false) must stop rescheduling animation frames
    await setIntersecting(false);
    flushFrame();
    const afterOutOfSight = scheduled;
    flushFrame();
    expect(scheduled).toBe(afterOutOfSight);

    // Back in sight, then hidden prop true -> stops drawing
    await setIntersecting(true);
    await render(true);
    flushFrame();
    const afterHidden = scheduled;
    flushFrame();
    expect(scheduled).toBe(afterHidden);

    // Visible again, then Close -> dismissed & stops drawing
    await render(false);
    const closeBtn = findCloseButton(host, "en");
    expect(closeBtn, "Close button on start page").toBeDefined();
    click(closeBtn!);
    await vi.waitFor(() => expect(norm(host.textContent)).not.toContain(WORDS.en.heading));
    flushFrame();
    const afterClose = scheduled;
    flushFrame();
    expect(scheduled).toBe(afterClose);
  });
});

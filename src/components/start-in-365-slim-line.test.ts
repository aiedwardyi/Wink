// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyLocale, type LocaleId } from "@/lib/i18n";
import type { Bot, Message } from "@/state/store-types";
import App from "../App";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock("shiki", () => ({ codeToHtml: async (code: string) => `<pre><code>${code}</code></pre>` }));

const WORDS = {
  en: {
    heading: "Say one. I'll do it.",
    line1: "Make me something.",
    allSix: "All six",
    goOn: "Go on",
    close: "Close",
  },
  ko: {
    heading: "말만 하세요. 제가 할게요.",
    line1: "뭐 하나 만들어 주세요.",
    allSix: "여섯 가지 다 보기",
    goOn: "이어서",
    close: "닫기",
  },
} as const;

class FakeEventSource {
  static all: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor(readonly url: string) {
    FakeEventSource.all.push(this);
  }
}

function norm(text: string | null | undefined) {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

function findButton(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return [...root.querySelectorAll<HTMLButtonElement>("button, [role=button]")].find((btn) => {
    const label = norm(btn.getAttribute("aria-label"));
    const body = norm(btn.textContent);
    return label === text || body === text || body.startsWith(text) || body.includes(text);
  });
}

function findSlimLine(root: ParentNode, locale: LocaleId): { button: HTMLButtonElement; bar: HTMLElement; status: string } | null {
  const allSix = findButton(root, WORDS[locale].allSix);
  if (!allSix) return null;
  const bar = (allSix.closest("[role=region], [role=toolbar], nav, div") ?? allSix.parentElement) as HTMLElement;
  const statusEl = bar.querySelector("[role=status]");
  const status = statusEl
    ? norm(statusEl.textContent)
    : norm(bar.textContent).replace(WORDS[locale].allSix, "").trim();
  return { button: allSix, bar, status };
}

function findComposerInput(root: ParentNode): HTMLTextAreaElement | HTMLInputElement | null {
  return root.querySelector<HTMLTextAreaElement | HTMLInputElement>(
    "textarea[placeholder], input[placeholder]:not([type=search])",
  );
}

function findTranscriptScroller(root: ParentNode): HTMLElement | null {
  const log = root.querySelector<HTMLElement>("[role=log]");
  for (let el: HTMLElement | null = log; el; el = el.parentElement) {
    if (el.hasAttribute("data-orbit-transcript") || el.className.includes("overflow-y-auto")) return el;
  }
  return log?.parentElement ?? null;
}

function hoverAndClick(el: HTMLElement) {
  act(() => {
    const move = new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse", clientX: 20, clientY: 20 });
    Object.defineProperty(move, "movementX", { value: 4 });
    Object.defineProperty(move, "movementY", { value: 2 });
    el.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    el.dispatchEvent(move);
    el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
    el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "mouse" }));
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
  });
}

const makeBot = (id: string, name: string, messages: Message[] = []): Bot => ({
  id,
  threadId: `thread-${id}`,
  name,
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

const claudeInstance = {
  instanceId: "claude",
  driverKind: "claudeAgent",
  displayName: "Claude",
  models: { default: "claude-opus", options: [{ id: "claude-opus", label: "Claude Opus" }] },
  snapshot: { state: "available", authenticated: true },
};

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let botSeq = 0;

beforeEach(() => {
  localStorage.clear();
  applyLocale("en");
  document.documentElement.dataset.skin = "astra-dark";
});

afterEach(async () => {
  if (root) {
    await act(async () => root!.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete document.documentElement.dataset.skin;
});

async function bootApp(opts: {
  locale?: LocaleId;
  bots?: Bot[];
  startCard?: "show" | "closed" | "here";
} = {}) {
  const locale = opts.locale ?? "en";
  localStorage.setItem("omb-onboarding-done", "true");
  localStorage.setItem("omb-locale", locale);
  applyLocale(locale);

  const botList = opts.bots ?? [makeBot(`nova-${++botSeq}`, "Nova")];
  let startCard = opts.startCard ?? "show";
  const posts: Array<{ url: string; body: any }> = [];
  FakeEventSource.all = [];

  vi.stubGlobal("ogb", { platform: "win32", pointAt: vi.fn().mockResolvedValue({ ok: true }) });
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private cb: IntersectionObserverCallback) {}
    observe(target: Element) {
      this.cb([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
    unobserve() {}
    disconnect() {}
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? (() => { try { return JSON.parse(init.body); } catch { return init.body; } })() : undefined;
    if (method === "POST") posts.push({ url, body });

    if (url.startsWith("/api/bots?messages=")) {
      return Response.json({ bots: botList, groups: [], computerControl: {}, sidebarOrder: { sectionOrder: [], itemOrder: {} } });
    }
    if (url.startsWith("/api/instances")) {
      return Response.json({ instances: [claudeInstance] });
    }
    if (url.startsWith("/api/config")) {
      return Response.json({ features: {} });
    }
    if (url.startsWith("/api/about-you") && method === "GET") {
      return Response.json({ sources: [], declined: false, imported: false, startCard });
    }
    if (url.startsWith("/api/about-you/start-card") && method === "POST") {
      startCard = "here";
      return Response.json({});
    }
    if (/\/api\/bots\/[^/]+\/messages$/.test(url) && method === "POST") {
      const botId = url.split("/")[3]!;
      const target = botList.find((b) => b.id === botId)!;
      const msg: Message = {
        id: `u-${posts.length}`,
        at: Date.now(),
        role: "user",
        kind: "text",
        text: body?.text ?? "",
        sendId: body?.sendId,
        parentId: target.activeLeafId ?? null,
      };
      target.messages = [...target.messages, msg];
      target.activeLeafId = msg.id;
      target.busy = true;
      target.activity = "working";
      return Response.json({ ok: true, id: msg.id, threadId: target.threadId }, { status: 202 });
    }
    if (/\/api\/bots\/[^/]+\/interrupt$/.test(url) && method === "POST") {
      return Response.json({ stopped: true });
    }
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetchMock);

  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(createElement(App)));
  await act(async () => {
    for (const es of FakeEventSource.all) {
      es.onopen?.();
      es.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "a:1" }), lastEventId: "a:1" });
    }
  });

  const emit = async (frame: Record<string, unknown>) => {
    await act(async () => {
      for (const es of FakeEventSource.all) {
        es.onmessage?.({ data: JSON.stringify(frame), lastEventId: `a:${Date.now()}` });
      }
    });
  };

  return { host: host!, bots: botList, posts, emit };
}

describe("slim line across bot states and round-trips", () => {
  it.each(["en", "ko"] as const)("appears from the first start on and updates words while the bot works, asks, finishes, fails, or is stopped (%s)", async (locale) => {
    const { host, bots, emit } = await bootApp({ locale });
    const nova = bots[0]!;
    await vi.waitFor(() => expect(norm(host.textContent)).toContain(WORDS[locale].heading));

    // Not shown before any line is started
    expect(findSlimLine(host, locale)).toBeNull();

    // Start line 1
    const line1 = findButton(host, WORDS[locale].line1);
    expect(line1).toBeDefined();
    hoverAndClick(line1!);

    await vi.waitFor(() => expect(findSlimLine(host, locale)).not.toBeNull());

    // 1. Working state
    const userMsg: Message = { id: "m-u1", at: 10, role: "user", kind: "text", text: WORDS[locale].line1, parentId: null };
    await emit({ kind: "message", threadId: nova.threadId, message: userMsg });
    await emit({ kind: "bot.patched", bot: { ...nova, busy: true, activity: "working", messages: [userMsg], activeLeafId: userMsg.id } });
    await emit({ kind: "runtime", event: { type: "turn.started", threadId: nova.threadId, turnId: "t1" } });

    let workingText = "";
    await vi.waitFor(() => {
      const slim = findSlimLine(host, locale);
      expect(slim).not.toBeNull();
      expect(slim!.status.length).toBeGreaterThan(0);
      workingText = slim!.status;
    });

    // 2. Asking state (ask_user options card)
    const askMsg: Message = {
      id: "m-ask",
      at: 20,
      role: "bot",
      kind: "ask_user",
      text: "",
      parentId: userMsg.id,
      askUser: {
        id: "ask-1",
        status: "pending",
        questions: [{ question: "Pick one app to build", options: [{ label: "Harbor Cafe" }, { label: "Stamp card" }, { label: "Coffee timer" }] }],
      },
    } as unknown as Message;
    await emit({ kind: "message", threadId: nova.threadId, message: askMsg });
    await emit({ kind: "bot.patched", bot: { ...nova, busy: false, activity: "idle", messages: [userMsg, askMsg], activeLeafId: askMsg.id } });

    let askingText = "";
    await vi.waitFor(() => {
      const slim = findSlimLine(host, locale);
      expect(slim).not.toBeNull();
      expect(slim!.status.length).toBeGreaterThan(0);
      expect(slim!.status).not.toBe(workingText);
      askingText = slim!.status;
    });

    // 3. Done state (normal bot reply, idle)
    const doneMsg: Message = { id: "m-done", at: 30, role: "bot", kind: "text", text: "Your page is ready.", parentId: askMsg.id };
    await emit({ kind: "message", threadId: nova.threadId, message: doneMsg });
    await emit({ kind: "runtime", event: { type: "turn.completed", threadId: nova.threadId, turnId: "t1" } });
    await emit({ kind: "bot.patched", bot: { ...nova, busy: false, activity: "idle", messages: [userMsg, askMsg, doneMsg], activeLeafId: doneMsg.id } });

    let doneText = "";
    await vi.waitFor(() => {
      const slim = findSlimLine(host, locale);
      expect(slim).not.toBeNull();
      expect(slim!.status.length).toBeGreaterThan(0);
      expect(slim!.status).not.toBe(workingText);
      expect(slim!.status).not.toBe(askingText);
      doneText = slim!.status;
    });

    // 4. Failed state
    const errMsg: Message = { id: "m-err", at: 40, role: "bot", kind: "activity", text: "Something went wrong.", tool: { name: "error", ok: false, summary: "Something went wrong." }, parentId: doneMsg.id };
    await emit({ kind: "message", threadId: nova.threadId, message: errMsg });
    await emit({ kind: "bot.patched", bot: { ...nova, busy: false, activity: "idle", messages: [userMsg, askMsg, doneMsg, errMsg], activeLeafId: errMsg.id } });

    await vi.waitFor(() => {
      const slim = findSlimLine(host, locale);
      expect(slim).not.toBeNull();
      expect(slim!.status.length).toBeGreaterThan(0);
      expect(slim!.status).not.toBe(workingText);
      expect(slim!.status).not.toBe(doneText);
    });

    // 5. Stopped state
    const stoppedMsg: Message = { id: "m-stop", at: 50, role: "bot", kind: "text", text: "Partial...", stopped: true, parentId: errMsg.id };
    await emit({ kind: "message", threadId: nova.threadId, message: stoppedMsg });
    await emit({ kind: "bot.patched", bot: { ...nova, busy: false, activity: "idle", messages: [userMsg, askMsg, doneMsg, errMsg, stoppedMsg], activeLeafId: stoppedMsg.id } });

    await vi.waitFor(() => {
      const slim = findSlimLine(host, locale);
      expect(slim).not.toBeNull();
      expect(slim!.status.length).toBeGreaterThan(0);
      expect(slim!.status).not.toBe(workingText);
    });
  });

  it.each(["en", "ko"] as const)('"All six" marks the left line "Go on" and returning preserves typed draft, scroll place, and messages (%s)', async (locale) => {
    const { host, bots, emit } = await bootApp({ locale });
    const nova = bots[0]!;
    await vi.waitFor(() => expect(norm(host.textContent)).toContain(WORDS[locale].heading));

    hoverAndClick(findButton(host, WORDS[locale].line1)!);
    await vi.waitFor(() => expect(findSlimLine(host, locale)).not.toBeNull());

    const m1: Message = { id: "m1", at: 10, role: "user", kind: "text", text: WORDS[locale].line1, parentId: null };
    const m2: Message = { id: "m2", at: 20, role: "bot", kind: "text", text: "First reply stays in chat.", parentId: "m1" };
    await emit({ kind: "message", threadId: nova.threadId, message: m1 });
    await emit({ kind: "message", threadId: nova.threadId, message: m2 });
    await emit({ kind: "bot.patched", bot: { ...nova, busy: false, activity: "idle", messages: [m1, m2], activeLeafId: "m2" } });
    await vi.waitFor(() => expect(norm(host.textContent)).toContain("First reply stays in chat."));

    // Type a half-finished line in the composer
    const composer = findComposerInput(host)!;
    expect(composer).not.toBeNull();
    const draft = "Keep this exact draft line";
    await act(async () => {
      const proto = composer instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(composer, draft);
      composer.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(composer.value).toBe(draft);

    // Move scroll away from bottom
    const scroller = findTranscriptScroller(host);
    expect(scroller).not.toBeNull();
    Object.defineProperty(scroller!, "scrollHeight", { configurable: true, value: 1200 });
    Object.defineProperty(scroller!, "clientHeight", { configurable: true, value: 400 });
    scroller!.scrollTop = 180;
    await act(async () => scroller!.dispatchEvent(new Event("scroll")));

    // Click "All six" -> start page reappears and the left line says "Go on" / "이어서"
    hoverAndClick(findSlimLine(host, locale)!.button);
    await vi.waitFor(() => expect(norm(host.textContent)).toContain(WORDS[locale].heading));

    const leftLine = findButton(host, WORDS[locale].line1);
    expect(leftLine).toBeDefined();
    expect(norm(leftLine!.textContent)).toContain(WORDS[locale].goOn);

    // Press "Go on" -> returns to the chat with draft, scrollTop, messages, and slim line intact
    hoverAndClick(leftLine!);
    await vi.waitFor(() => {
      expect(norm(host.textContent)).toContain("First reply stays in chat.");
      expect(findSlimLine(host, locale)).not.toBeNull();
    });
    expect(findComposerInput(host)?.value).toBe(draft);
    expect(findTranscriptScroller(host)?.scrollTop).toBe(180);
  });

  it("opening another chat and coming back keeps the slim line on the started chat and shows none on the other chat", async () => {
    const nova = makeBot(`nova-${++botSeq}`, "Nova");
    const sage = makeBot(`sage-${++botSeq}`, "Sage", [
      { id: "s1", at: 1, role: "user", kind: "text", text: "Old chat with Sage", parentId: null },
      { id: "s2", at: 2, role: "bot", kind: "text", text: "Sage remembers.", parentId: "s1" },
    ]);
    const { host, emit } = await bootApp({ locale: "en", bots: [nova, sage] });
    await vi.waitFor(() => expect(norm(host.textContent)).toContain(WORDS.en.heading));

    // Start line 1 in Nova
    hoverAndClick(findButton(host, WORDS.en.line1)!);
    await vi.waitFor(() => expect(findSlimLine(host, "en")).not.toBeNull());
    const m1: Message = { id: "nm1", at: 10, role: "user", kind: "text", text: WORDS.en.line1, parentId: null };
    await emit({ kind: "message", threadId: nova.threadId, message: m1 });

    // Switch to Sage
    const sageBtn = findButton(host, "Sage");
    expect(sageBtn, "Sage sidebar button").toBeDefined();
    hoverAndClick(sageBtn!);
    await vi.waitFor(() => expect(norm(host.textContent)).toContain("Sage remembers."));
    expect(norm(host.textContent)).not.toContain(WORDS.en.heading);
    expect(findSlimLine(host, "en")).toBeNull();

    // Switch back to Nova -> slim line and message are still there
    const novaBtn = findButton(host, "Nova");
    expect(novaBtn, "Nova sidebar button").toBeDefined();
    hoverAndClick(novaBtn!);
    await vi.waitFor(() => {
      expect(norm(host.textContent)).toContain(WORDS.en.line1);
      expect(findSlimLine(host, "en")).not.toBeNull();
    });
  });

  it("same chat open on a phone at the same time removes the start page when closed or started elsewhere", async () => {
    const nova = makeBot(`sync-${++botSeq}`, "Nova");
    const { host, emit } = await bootApp({ locale: "en", bots: [nova] });
    await vi.waitFor(() => expect(norm(host.textContent)).toContain(WORDS.en.heading));

    // Another client (PC) starts a message in the same chat -> live SSE message arrives
    const remoteMsg: Message = { id: "pc-1", at: 10, role: "user", kind: "text", text: WORDS.en.line1, parentId: null };
    await emit({ kind: "message", threadId: nova.threadId, message: remoteMsg });
    await vi.waitFor(() => {
      expect(norm(host.textContent)).toContain(WORDS.en.line1);
      expect(norm(host.textContent)).not.toContain(WORDS.en.heading);
    });
  });

  it("closing the start page posts dismissal and stays closed", async () => {
    const { host, posts } = await bootApp({ locale: "en" });
    await vi.waitFor(() => expect(norm(host.textContent)).toContain(WORDS.en.heading));

    const closeBtn = findButton(host, WORDS.en.close);
    expect(closeBtn).toBeDefined();
    hoverAndClick(closeBtn!);

    await vi.waitFor(() => {
      expect(norm(host.textContent)).not.toContain(WORDS.en.heading);
      expect(posts.some((p) => p.url.startsWith("/api/about-you/start-card"))).toBe(true);
    });
    expect(findSlimLine(host, "en")).toBeNull();
  });
});

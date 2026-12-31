// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import { I18nProvider, type LocaleId } from "@/lib/i18n";
import { closeShow, usePaneOpen } from "@/lib/show-pane";
import { endStartFlows, useStartFlow } from "@/lib/start-flow";
import { StoreProvider, useStoreDispatch, useStoreSelect, type Bot, type Group, type InstanceInfo } from "@/state/store";

import { ChatView } from "./ChatView";
import { ShowPane } from "./ShowPane";
import StartBar from "./StartBar";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

type LineKind = "phone" | "friend";
type SignInResult = { ok: true; email: string } | { ok: false; error: "cancelled" | "timeout" | "exchange-failed" | "access-denied" | "browser-failed" };

interface SignInAttempt {
  id: number;
  options?: { hold?: true };
  settled: boolean;
  resolve: (result: SignInResult, opts?: { updateAccount?: boolean }) => void;
}

const EMAIL = "alex@example.com";
const DOOR = "app.getwink.dev";
const HOST = `abcdefghijklmnop.${DOOR}`;

const claude: InstanceInfo = {
  instanceId: "claude",
  driverKind: "claudeAgent",
  displayName: "Claude",
  snapshot: { state: "available", authenticated: true, authChecked: true },
  models: { default: "claude-model", options: [{ id: "claude-model", label: "Claude" }] },
};

const nova: Bot = {
  id: "nova",
  threadId: "thread-nova",
  name: "Nova",
  title: "",
  description: "",
  notifications: false,
  color: "blue",
  unread: false,
  busy: false,
  activity: "idle",
  modelSelection: { mode: "automatic", instanceId: "claude", model: "claude-model" },
  messages: [],
};

const echo: Bot = {
  id: "echo",
  threadId: "thread-echo",
  name: "Echo",
  title: "",
  description: "",
  notifications: false,
  color: "green",
  unread: false,
  busy: false,
  activity: "idle",
  modelSelection: { mode: "automatic", instanceId: "claude", model: "claude-model" },
  messages: [{ id: "echo-1", at: 1, role: "user", kind: "text", text: "Hello Echo" }],
};

const roomOf = (id: string): Group => ({
  id,
  threadId: `thread-${id}`,
  name: id,
  memberIds: [nova.id],
  defaultResponder: { kind: "everyone" },
  bulletin: "",
  unread: false,
  createdAt: 0,
  messages: [],
});

const COPY = {
  en: {
    phone: "Come along on my phone.",
    friend: "Let's bring a friend.",
    other: "Change your brain.",
    otherTitle: "Same chat, another AI. Pick one?",
    allSix: "Menu",
  },
  ko: {
    phone: "폰에서도 같이 해요.",
    friend: "친구도 불러요.",
    other: "다른 AI로 바꿔 볼래요.",
    otherTitle: "대화는 그대로, AI만 바꿔요. 골라 볼까요?",
    allSix: "메뉴",
  },
} as const;

const STOP_LABEL = /\b(cancel|stop|close|never\s*mind|not\s*now|dismiss|back)\b|취소|그만|멈추|멈춤|중단|닫기|나중에|뒤로/i;
const REOPEN_LABEL = /\b(open|again|retry|sign\s*in|log\s*in|google|browser|reopen|continue|code|invite|link|try)\b|열기|열어|다시|로그인|구글|google|브라우저|시도|코드|링크/i;
const ERROR_WORDS = /(timed out|didn't finish|was cancelled|couldn't open|시간이 초과|마치지 못했|취소됐|브라우저를 열지)/i;
const TIMEOUT_WORDS = /(timed\s*out|time|again|failed|시간|초과|다시|못했)/i;
const HANGUL = /[가-힣]/;
const LATIN = /[A-Za-z]/;

function Room({ room }: { room: Group }) {
  const flow = useStartFlow(room.threadId);
  const pane = usePaneOpen(room.threadId);
  return createElement(
    "div",
    { "data-room": room.id },
    flow?.bot && createElement(StartBar, { threadId: room.threadId, flow, botId: flow.bot, rows: [] }),
    pane && createElement(ShowPane, { source: { threadId: room.threadId, messages: [] }, hidden: false }),
  );
}

function Harness() {
  const dispatch = useStoreDispatch();
  const selectedId = useStoreSelect((state) => state.selectedId);
  const bots = useStoreSelect((state) => state.bots);
  const room = useStoreSelect((state) => state.groups.find(({ id }) => id === selectedId));
  const bot = bots.find(({ id }) => id === selectedId) ?? bots[0] ?? nova;
  return createElement(
    "div",
    null,
    createElement(
      "nav",
      { "data-test-chats": "" },
      ...bots.map((each) =>
        createElement(
          "button",
          {
            key: each.id,
            type: "button",
            "data-test-chat": each.id,
            onClick: () => dispatch({ type: "select", id: each.id }),
          },
          each.name,
        ),
      ),
    ),
    room ? createElement(Room, { room }) : createElement(ChatView, { bot }),
  );
}

const isVisible = (el: HTMLElement) => !el.hidden && !el.closest("[hidden]");

function cardActions(step: Element) {
  const buttons = [...step.querySelectorAll<HTMLButtonElement>("button")].filter(isVisible);
  const stop =
    buttons.find((btn) => STOP_LABEL.test(btn.textContent ?? "")) ??
    (buttons.length >= 2 ? buttons.find((btn) => btn.classList.contains("quiet") && !REOPEN_LABEL.test(btn.textContent ?? "")) : undefined);
  const reopen =
    buttons.find((btn) => btn !== stop && REOPEN_LABEL.test(btn.textContent ?? "")) ??
    (buttons.length >= 2 && stop ? buttons.find((btn) => btn !== stop && !btn.classList.contains("quiet")) ?? buttons.find((btn) => btn !== stop) : undefined);
  return { buttons, reopen, stop };
}

function expectButtonLanguage(button: HTMLButtonElement, locale: LocaleId) {
  const text = (button.textContent ?? "").trim();
  expect(text.length).toBeGreaterThan(0);
  if (locale === "ko") {
    expect(text).toMatch(HANGUL);
  } else {
    expect(text).toMatch(LATIN);
    expect(text).not.toMatch(HANGUL);
  }
}

interface FakeGoogle {
  attempts: SignInAttempt[];
  autoAbortOnReopen: boolean;
  autoAbortOnCancel: boolean;
  signIn: Mock<(options?: { hold?: true }) => Promise<SignInResult>>;
  cancel: Mock<() => Promise<void>>;
  finish: Mock<(base: string | null) => Promise<void>>;
  signOut: Mock<() => Promise<{ ok: true }>>;
  api: {
    signIn: (options?: { hold?: true }) => Promise<SignInResult>;
    cancel: () => Promise<void>;
    finish: (base: string | null) => Promise<void>;
    signOut: () => Promise<{ ok: true }>;
  };
  latest: () => SignInAttempt;
  resolveAt: (index: number, result: SignInResult, opts?: { updateAccount?: boolean }) => Promise<void>;
}

interface Env {
  host: HTMLElement;
  locale: LocaleId;
  google: FakeGoogle;
  made: boolean[];
  enrollCalls: () => number;
  unmount: () => Promise<void>;
}

let activeEnv: Env | null = null;
let events = 1;

async function setup(options: { locale?: LocaleId; autoAbortOnReopen?: boolean; autoAbortOnCancel?: boolean } = {}): Promise<Env> {
  const locale = options.locale ?? "en";
  events = 1;
  localStorage.clear();
  endStartFlows();
  localStorage.setItem("omb-locale", locale);

  let googleAccountState: { state: "signed-out" } | { state: "signed-in"; email: string } = { state: "signed-out" };
  let relayState = {
    available: true,
    configured: false,
    joinable: true,
    base: DOOR,
    enabled: false,
    state: "off",
    host: null as string | null,
    relayRttMs: null as number | null,
    certNotAfter: null as number | null,
    lastError: null as string | null,
    nextRetryAt: null as number | null,
    problem: null as string | null,
  };
  const made: boolean[] = [];
  let enrollCount = 0;

  const google: FakeGoogle = {
    attempts: [],
    autoAbortOnReopen: options.autoAbortOnReopen ?? true,
    autoAbortOnCancel: options.autoAbortOnCancel ?? true,
    signIn: vi.fn<(options?: { hold?: true }) => Promise<SignInResult>>(),
    cancel: vi.fn<() => Promise<void>>(),
    finish: vi.fn<(base: string | null) => Promise<void>>(async () => {}),
    signOut: vi.fn<() => Promise<{ ok: true }>>(async () => {
      googleAccountState = { state: "signed-out" };
      return { ok: true as const };
    }),
    api: null as unknown as FakeGoogle["api"],
    latest() {
      const last = this.attempts.at(-1);
      if (!last) throw new Error("No signIn attempt yet");
      return last;
    },
    async resolveAt(index, result, opts) {
      const attempt = this.attempts[index];
      if (!attempt) throw new Error(`No signIn attempt at index ${index}`);
      await act(async () => {
        attempt.resolve(result, opts);
        await Promise.resolve();
      });
    },
  };

  google.signIn.mockImplementation((callOptions?: { hold?: true }) => {
    if (google.autoAbortOnReopen) {
      for (const prev of google.attempts) {
        if (!prev.settled) prev.resolve({ ok: false, error: "cancelled" }, { updateAccount: false });
      }
    }
    return new Promise<SignInResult>((resolvePromise) => {
      const attempt: SignInAttempt = {
        id: google.attempts.length + 1,
        options: callOptions,
        settled: false,
        resolve(result, opts) {
          if (attempt.settled) return;
          attempt.settled = true;
          if (result.ok && (opts?.updateAccount ?? true)) {
            googleAccountState = { state: "signed-in", email: result.email };
          }
          resolvePromise(result);
        },
      };
      google.attempts.push(attempt);
    });
  });

  google.cancel.mockImplementation(async () => {
    if (google.autoAbortOnCancel) {
      for (const prev of google.attempts) {
        if (!prev.settled) prev.resolve({ ok: false, error: "cancelled" }, { updateAccount: false });
      }
    }
  });

  google.api = {
    signIn: (callOptions) => google.signIn(callOptions),
    cancel: () => google.cancel(),
    finish: (base) => google.finish(base),
    signOut: () => google.signOut(),
  };

  vi.stubGlobal("ogb", { platform: "win32", googleAccount: google.api });
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  });
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let clock = performance.now();
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => setTimeout(() => run((clock += 50))));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (url.startsWith("/api/bots?")) return Response.json({ bots: [nova, echo], groups: [], computerControl: {} });
      if (url.startsWith("/api/instances")) return Response.json({ instances: [claude] });
      if (url.startsWith("/api/about-you")) return Response.json({ sources: [], declined: true, startCard: "show" });
      if (url === "/api/google-account") return Response.json(googleAccountState);
      if (url === "/api/phone-relay/status") return Response.json(relayState);
      if (url === "/api/phone-relay/code") return Response.json({ code: null });
      if ((url === "/api/phone-relay/google-enroll" && method === "POST") || (url === "/api/phone-relay" && method === "PUT")) {
        const enable = url === "/api/phone-relay/google-enroll" || JSON.parse(String(init?.body ?? "{}")).enabled === true;
        if (enable) {
          enrollCount += 1;
          relayState = {
            ...relayState,
            configured: true,
            joinable: false,
            enabled: true,
            state: "connected",
            host: HOST,
            relayRttMs: 12,
          };
        } else {
          relayState = { ...relayState, enabled: false, state: "off", host: null };
        }
        return Response.json(relayState);
      }
      if (url === "/api/phone/devices") return Response.json({ phones: [], paired: null });
      if (url === "/api/phone/pairing" && method === "POST") {
        return Response.json({
          id: "code-1",
          url: `https://${HOST}/pair#k=1`,
          code: "123451",
          expiresAt: Date.now() + 120_000,
          remainingMs: 120_000,
        });
      }
      if (url === "/api/phone/pairing" && method === "DELETE") return Response.json({ ok: true });
      if (url === "/api/groups" && method === "POST") {
        made.push(Boolean(JSON.parse(String(init?.body ?? "{}")).duo));
        return Response.json({ group: roomOf(`room-${made.length}`) });
      }
      if (url.endsWith("/share")) return Response.json({ code: "k7", group: { ...roomOf(url.split("/")[3]!), hosted: { roomId: "host" } } });
      if (url.endsWith("/guest-link")) return Response.json({ on: true, open: true, url: `https://${DOOR}/r/1`, madeAt: 1, guests: [] });
      return Response.json({ ok: true, threadId: nova.threadId });
    }),
  );

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(Harness)))));
  const unmount = () => act(async () => root.unmount());

  await act(async () => FakeEventSource.last?.onopen?.());
  await act(async () => FakeEventSource.last?.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "s:1" }), lastEventId: `s:${++events}` }));
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  await vi.waitFor(() => expect(host.querySelector("[data-start-card]")).not.toBeNull());

  const env: Env = { host, locale, google, made, enrollCalls: () => enrollCount, unmount };
  activeEnv = env;
  return env;
}

/** Finds a start-page line by the words a person reads on it. */
function findStartLine(host: HTMLElement, text: string) {
  const page = host.querySelector("[data-start-card]");
  if (!page) return undefined;
  return [...page.querySelectorAll<HTMLButtonElement>("button")].find((btn) => isVisible(btn) && (btn.textContent ?? "").includes(text));
}

async function pressStartLine(host: HTMLElement, text: string) {
  await vi.waitFor(() => expect(findStartLine(host, text), `start line "${text}"`).toBeDefined());
  const btn = findStartLine(host, text)!;
  await act(async () => btn.click());
}

/** Accepts the optional "turn on" dialog if present, and passes cleanly when no dialog appears. */
async function waitForSignIn(google: FakeGoogle, expectedCalls: number) {
  const clicked = new WeakSet<Element>();
  await vi.waitFor(async () => {
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    if (dialog && !clicked.has(dialog)) {
      const buttons = [...dialog.querySelectorAll<HTMLButtonElement>("button")].filter(isVisible);
      const confirm = buttons.length >= 2 ? buttons.at(-1) : undefined;
      if (confirm && !confirm.disabled) {
        clicked.add(dialog);
        await act(async () => confirm.click());
      }
    }
    expect(google.signIn).toHaveBeenCalledTimes(expectedCalls);
  });
}

async function waitForWaitingCard(host: HTMLElement, locale: LocaleId) {
  let found!: { step: HTMLElement; reopen: HTMLButtonElement; stop: HTMLButtonElement };
  await vi.waitFor(() => {
    expect(host.querySelector("[data-start-card]")).toBeNull();
    const step = host.querySelector<HTMLElement>("[data-start-step]");
    expect(step, "step card should stay visible while waiting for Google login").not.toBeNull();
    const { reopen, stop } = cardActions(step!);
    expect(reopen, "card should show a button to open login again").toBeDefined();
    expect(stop, "card should show a button to stop").toBeDefined();
    expect(reopen).not.toBe(stop);
    expect(reopen!.disabled, "open-again button should be enabled").toBe(false);
    expect(stop!.disabled, "stop button should be enabled").toBe(false);
    found = { step: step!, reopen: reopen!, stop: stop! };
  });
  expectButtonLanguage(found.reopen, locale);
  expectButtonLanguage(found.stop, locale);
  if (locale === "ko") expect(found.step.textContent ?? "").toMatch(HANGUL);
  return found;
}

async function pressAllSix(host: HTMLElement, locale: LocaleId) {
  const label = COPY[locale].allSix;
  await vi.waitFor(() => {
    const btn = [...host.querySelectorAll<HTMLButtonElement>("[data-start-bar] button")].find((each) => (each.textContent ?? "").includes(label));
    expect(btn, `StartBar button "${label}"`).toBeDefined();
  });
  const btn = [...host.querySelectorAll<HTMLButtonElement>("[data-start-bar] button")].find((each) => (each.textContent ?? "").includes(label))!;
  await act(async () => btn.click());
  await vi.waitFor(() => expect(host.querySelector("[data-start-card]:not([data-leaving])")).not.toBeNull());
}

async function waitForFinished(env: Env, kind: LineKind) {
  if (kind === "phone") {
    await vi.waitFor(() => expect(env.host.querySelector("[data-pairing-code]")?.textContent).toBe("123451"));
    expect(env.host.querySelector("[data-room]")).toBeNull();
    expect(env.made).toEqual([]);
  } else {
    await vi.waitFor(() => expect(env.host.querySelector<HTMLElement>("[data-room]")?.dataset.room).toBe("room-1"));
    expect(env.made).toEqual([false]);
  }
}

function expectNoError(host: HTMLElement) {
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.textContent ?? "").not.toMatch(ERROR_WORDS);
}

/** Starts login again from whichever non-stuck screen the person landed on (either the six or the card). */
async function restartFromCurrentScreen(env: Env, kind: LineKind, expectedCalls: number) {
  const lineText = COPY[env.locale][kind];
  if (env.host.querySelector("[data-start-card]:not([data-leaving])")) {
    await pressStartLine(env.host, lineText);
  } else {
    let retry!: HTMLButtonElement;
    await vi.waitFor(() => {
      const step = env.host.querySelector<HTMLElement>("[data-start-step]");
      expect(step, "person should see either the six or an actionable card").not.toBeNull();
      const { reopen, buttons } = cardActions(step!);
      const candidate = reopen ?? buttons.find((btn) => !STOP_LABEL.test(btn.textContent ?? ""));
      expect(candidate, "card should offer an enabled button to start login again").toBeDefined();
      expect(candidate!.disabled).toBe(false);
      retry = candidate!;
    });
    await act(async () => retry.click());
  }
  await waitForSignIn(env.google, expectedCalls);
}

beforeEach(() => {
  activeEnv = null;
});

afterEach(async () => {
  if (activeEnv) {
    await activeEnv.unmount();
    activeEnv.host.remove();
    activeEnv = null;
  }
  closeShow();
  endStartFlows();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("start-page Google login for phone and friend", () => {
  const matrix: [LineKind, LocaleId][] = [
    ["phone", "en"],
    ["phone", "ko"],
    ["friend", "en"],
    ["friend", "ko"],
  ];

  it.each(matrix)("succeeds on the first try (%s, %s)", async (kind, locale) => {
    const env = await setup({ locale });
    await pressStartLine(env.host, COPY[locale][kind]);
    await waitForSignIn(env.google, 1);
    await env.google.resolveAt(0, { ok: true, email: EMAIL });
    await waitForFinished(env, kind);
  });

  it.each(matrix)("closed browser: card shows how to open login again and how to stop, and one press reopens and finishes (%s, %s)", async (kind, locale) => {
    const env = await setup({ locale });
    await pressStartLine(env.host, COPY[locale][kind]);
    await waitForSignIn(env.google, 1);

    // Closed browser window: signIn never answers, yet the card offers both reopen and stop.
    const { reopen } = await waitForWaitingCard(env.host, locale);

    // One press reopens Google login without popping a confirm dialog again.
    await act(async () => reopen.click());
    await vi.waitFor(() => expect(env.google.signIn).toHaveBeenCalledTimes(2));
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // Even though attempt #1 was aborted as cancelled, the card stays waiting with both actions.
    await waitForWaitingCard(env.host, locale);

    // Completing the reopened login finishes the flow.
    await env.google.resolveAt(1, { ok: true, email: EMAIL });
    await waitForFinished(env, kind);
  });

  it.each(matrix)("closed browser: stop from the card cancels login cleanly and leaves the person unstuck (%s, %s)", async (kind, locale) => {
    const env = await setup({ locale });
    await pressStartLine(env.host, COPY[locale][kind]);
    await waitForSignIn(env.google, 1);

    const { stop } = await waitForWaitingCard(env.host, locale);
    await act(async () => stop.click());

    await vi.waitFor(() => expect(env.google.cancel).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => {
      const onSix = env.host.querySelector("[data-start-card]:not([data-leaving])") !== null;
      const step = env.host.querySelector<HTMLElement>("[data-start-step]");
      const stillWaiting = step !== null && cardActions(step).stop !== undefined;
      expect(onSix || (step !== null && !stillWaiting), "stop should leave the waiting state without stranding the person").toBe(true);
    });
    expect(env.enrollCalls()).toBe(0);
    expect(env.host.querySelector("[data-pairing-code]")).toBeNull();
    expect(env.host.querySelector("[data-room]")).toBeNull();
    expect(env.made).toEqual([]);
    expectNoError(env.host);

    // Person can immediately start again from wherever Stop left them and finish.
    await restartFromCurrentScreen(env, kind, 2);
    await waitForWaitingCard(env.host, locale);
    await env.google.resolveAt(1, { ok: true, email: EMAIL });
    await waitForFinished(env, kind);
  });

  it.each(matrix)("closed browser: back to the six and pressing the line again reopens login and finishes (%s, %s)", async (kind, locale) => {
    const env = await setup({ locale });
    await pressStartLine(env.host, COPY[locale][kind]);
    await waitForSignIn(env.google, 1);

    await pressAllSix(env.host, locale);
    await pressStartLine(env.host, COPY[locale][kind]);
    await waitForSignIn(env.google, 2);

    await waitForWaitingCard(env.host, locale);
    await env.google.resolveAt(1, { ok: true, email: EMAIL });
    await waitForFinished(env, kind);
  });

  it.each<LineKind>(["phone", "friend"])("another line meanwhile works cleanly, ignores a late old failure, and returning reopens login (%s)", async (kind) => {
    const env = await setup({ locale: "en", autoAbortOnCancel: false });
    const dial = vi.fn();
    window.addEventListener("orbit:open-model-picker", dial);
    try {
      await pressStartLine(env.host, COPY.en[kind]);
      await waitForSignIn(env.google, 1);

      await pressAllSix(env.host, "en");
      await pressStartLine(env.host, COPY.en.other);
      await vi.waitFor(() => expect(env.host.querySelector("[data-start-step]")?.textContent).toContain(COPY.en.otherTitle));
      await vi.waitFor(() => expect(dial).toHaveBeenCalledTimes(1));

      // Old attempt times out late while on another line: must not show an error on the new line.
      await env.google.resolveAt(0, { ok: false, error: "timeout" });
      expectNoError(env.host);
      expect(env.host.querySelector("[data-start-step]")?.textContent).toContain(COPY.en.otherTitle);

      // Going back to the original line later starts a fresh login and finishes.
      await pressAllSix(env.host, "en");
      await pressStartLine(env.host, COPY.en[kind]);
      await waitForSignIn(env.google, 2);
      await waitForWaitingCard(env.host, "en");
      await env.google.resolveAt(1, { ok: true, email: EMAIL });
      await waitForFinished(env, kind);
    } finally {
      window.removeEventListener("orbit:open-model-picker", dial);
    }
  });

  it.each<LineKind>(["phone", "friend"])("another line meanwhile is not hijacked by a late success from the abandoned login (%s)", async (kind) => {
    const env = await setup({ locale: "en", autoAbortOnCancel: false });
    await pressStartLine(env.host, COPY.en[kind]);
    await waitForSignIn(env.google, 1);

    await pressAllSix(env.host, "en");
    await pressStartLine(env.host, COPY.en.other);
    await vi.waitFor(() => expect(env.host.querySelector("[data-start-step]")?.textContent).toContain(COPY.en.otherTitle));

    // Late success from the old attempt must not yank the user to a pairing code or friend room.
    await env.google.resolveAt(0, { ok: true, email: EMAIL });
    expect(env.host.querySelector("[data-start-step]")?.textContent).toContain(COPY.en.otherTitle);
    expect(env.host.querySelector("[data-pairing-code]")).toBeNull();
    expect(env.host.querySelector("[data-room]")).toBeNull();
    expect(env.made).toEqual([]);
  });

  it.each<LineKind>(["phone", "friend"])("another chat and back never leaves the person stuck (%s)", async (kind) => {
    const env = await setup({ locale: "en" });
    await pressStartLine(env.host, COPY.en[kind]);
    await waitForSignIn(env.google, 1);

    // Switch to Echo's chat.
    await act(async () => env.host.querySelector<HTMLButtonElement>('[data-test-chat="echo"]')!.click());
    await vi.waitFor(() => expect(env.host.textContent).toContain("Hello Echo"));

    // Switch back to Nova's chat.
    await act(async () => env.host.querySelector<HTMLButtonElement>('[data-test-chat="nova"]')!.click());
    await vi.waitFor(() => {
      const hasCard = env.host.querySelector("[data-start-step]") !== null;
      const hasSix = env.host.querySelector("[data-start-card]:not([data-leaving])") !== null;
      expect(hasCard || hasSix, "returning to Nova should show either the card or the six").toBe(true);
    });

    // Whether Nova resumed the waiting card or returned to the six/idle card, one action opens login again.
    await restartFromCurrentScreen(env, kind, 2);
    await waitForWaitingCard(env.host, "en");
    await env.google.resolveAt(1, { ok: true, email: EMAIL });
    await waitForFinished(env, kind);
  });

  it.each<LineKind>(["phone", "friend"])("a late success while in another chat does not hijack that chat (%s)", async (kind) => {
    const env = await setup({ locale: "en", autoAbortOnCancel: false });
    await pressStartLine(env.host, COPY.en[kind]);
    await waitForSignIn(env.google, 1);

    await act(async () => env.host.querySelector<HTMLButtonElement>('[data-test-chat="echo"]')!.click());
    await vi.waitFor(() => expect(env.host.textContent).toContain("Hello Echo"));

    await env.google.resolveAt(0, { ok: true, email: EMAIL });
    expect(env.host.textContent).toContain("Hello Echo");
    expect(env.host.querySelector("[data-pairing-code]")).toBeNull();
    expect(env.host.querySelector("[data-room]")).toBeNull();
    expect(env.made).toEqual([]);
  });

  it.each<LineKind>(["phone", "friend"])("two quick presses on the start line open login once, and two quick presses on open-again stay clean (%s)", async (kind) => {
    const env = await setup({ locale: "en" });
    await vi.waitFor(() => expect(findStartLine(env.host, COPY.en[kind])).toBeDefined());
    const lineBtn = findStartLine(env.host, COPY.en[kind])!;
    await act(async () => {
      lineBtn.click();
      lineBtn.click();
    });
    await waitForSignIn(env.google, 1);
    const { reopen } = await waitForWaitingCard(env.host, "en");
    expect(env.google.signIn).toHaveBeenCalledTimes(1);

    // Two rapid presses on open-again: at least one new login opens, never stuck, and latest wins cleanly.
    await act(async () => {
      reopen.click();
      reopen.click();
    });
    await vi.waitFor(() => expect(env.google.signIn.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(env.google.signIn.mock.calls.length).toBeLessThanOrEqual(3);
    await waitForWaitingCard(env.host, "en");

    const latestIndex = env.google.attempts.length - 1;
    await env.google.resolveAt(latestIndex, { ok: true, email: EMAIL });
    await waitForFinished(env, kind);
    expect(env.enrollCalls()).toBe(1);
  });

  it.each<LineKind>(["phone", "friend"])("a late answer of an old try cannot break or hijack the newer try (%s)", async (kind) => {
    const env = await setup({ locale: "en", autoAbortOnReopen: false });
    await pressStartLine(env.host, COPY.en[kind]);
    await waitForSignIn(env.google, 1);

    const first = await waitForWaitingCard(env.host, "en");
    await act(async () => first.reopen.click());
    await vi.waitFor(() => expect(env.google.signIn).toHaveBeenCalledTimes(2));

    // Old try #1 times out late while try #2 is waiting: no error shown, waiting card stays intact.
    await env.google.resolveAt(0, { ok: false, error: "timeout" });
    expectNoError(env.host);
    const second = await waitForWaitingCard(env.host, "en");

    // Reopen once more (try #3), then let old try #2 resolve late with success: must be ignored.
    await act(async () => second.reopen.click());
    await vi.waitFor(() => expect(env.google.signIn).toHaveBeenCalledTimes(3));
    await env.google.resolveAt(1, { ok: true, email: "old@example.com" }, { updateAccount: false });
    expect(env.enrollCalls()).toBe(0);
    expect(env.host.querySelector("[data-pairing-code]")).toBeNull();
    expect(env.host.querySelector("[data-room]")).toBeNull();
    await waitForWaitingCard(env.host, "en");

    // Current try #3 succeeds and completes once.
    await env.google.resolveAt(2, { ok: true, email: EMAIL });
    await waitForFinished(env, kind);
    expect(env.enrollCalls()).toBe(1);
  });

  it.each<LineKind>(["phone", "friend"])("a late success of an old try after stopping does nothing (%s)", async (kind) => {
    const env = await setup({ locale: "en", autoAbortOnCancel: false });
    await pressStartLine(env.host, COPY.en[kind]);
    await waitForSignIn(env.google, 1);

    const { stop } = await waitForWaitingCard(env.host, "en");
    await act(async () => stop.click());
    await vi.waitFor(() => expect(env.google.cancel).toHaveBeenCalledTimes(1));

    // Old login answers late after the person already stopped: must not turn on relay or finish.
    await env.google.resolveAt(0, { ok: true, email: EMAIL });
    expect(env.enrollCalls()).toBe(0);
    expect(env.host.querySelector("[data-pairing-code]")).toBeNull();
    expect(env.host.querySelector("[data-room]")).toBeNull();
    expect(env.made).toEqual([]);
  });

  it.each<LineKind>(["phone", "friend"])("a signIn timeout tells the person and lets them try again and succeed (%s)", async (kind) => {
    const env = await setup({ locale: "en" });
    await pressStartLine(env.host, COPY.en[kind]);
    await waitForSignIn(env.google, 1);

    await env.google.resolveAt(0, { ok: false, error: "timeout" });
    await vi.waitFor(() => expect(env.host.textContent ?? "").toMatch(TIMEOUT_WORDS));
    expect(env.enrollCalls()).toBe(0);

    // Person can try again and succeed.
    await restartFromCurrentScreen(env, kind, 2);
    await env.google.resolveAt(1, { ok: true, email: EMAIL });
    await waitForFinished(env, kind);
  });

  it.each<LineKind>(["phone", "friend"])("a cancelled signIn shows no error and lets the person try again and succeed (%s)", async (kind) => {
    const env = await setup({ locale: "en" });
    await pressStartLine(env.host, COPY.en[kind]);
    await waitForSignIn(env.google, 1);

    await env.google.resolveAt(0, { ok: false, error: "cancelled" });
    expect(env.enrollCalls()).toBe(0);
    expectNoError(env.host);

    // Person can try again and succeed.
    await restartFromCurrentScreen(env, kind, 2);
    await env.google.resolveAt(1, { ok: true, email: EMAIL });
    await waitForFinished(env, kind);
  });
});

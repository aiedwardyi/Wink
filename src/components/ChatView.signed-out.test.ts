// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { pickerRows } from "@/lib/cross-model-picker";
import { applyLocale, I18nProvider } from "@/lib/i18n";
import { applySkin } from "@/lib/skins";
import { StoreProvider, useStore, type Bot, type InstanceInfo, type Message } from "@/state/store";

import { useChatNoticeHistory } from "./ChatNotice";
import { ChatView, clearLivePaneCache } from "./ChatView";
import { EngineSetup, needsCli } from "./EngineSetup";

vi.mock("shiki", () => ({ codeToHtml: async (code: string) => `<pre><code>${code}</code></pre>` }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

const claudeOut: InstanceInfo = {
  instanceId: "claude",
  driverKind: "claudeAgent",
  displayName: "Claude",
  snapshot: { state: "available", authenticated: false, authChecked: true },
  models: {
    default: "claude-opus-5-6",
    options: [{ id: "claude-opus-5-6", label: "Claude Opus 5.6" }],
  },
  install: { login: { args: ["login"], deviceArgs: ["login", "--device-auth"] }, signInCommand: "claude login" },
};

const claudeReady: InstanceInfo = {
  ...claudeOut,
  snapshot: { state: "available", authenticated: true, authChecked: true, account: "me@example.test" },
};

const baseBot: Bot = {
  id: "a",
  threadId: "thread-a",
  name: "Scout",
  title: "",
  description: "",
  color: "blue",
  notifications: false,
  unread: false,
  busy: false,
  activity: "idle",
  cwd: "/repo",
  modelSelection: { instanceId: "claude", model: "claude-opus-5-6", effort: "high", mode: "pinned" },
  messages: [{ id: "q", at: Date.UTC(2026, 10, 17, 7) - 60_000, role: "user", kind: "text", text: "Hi" }],
};

class FakeEventSource {
  static last: FakeEventSource;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  clearLivePaneCache();
  applyLocale("en");
  applySkin("precision");
  localStorage.clear();
  document.body.replaceChildren();
  Object.assign(window, { ogb: undefined });
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stubMatchMedia() {
  vi.spyOn(window, "matchMedia").mockImplementation((media: string) => ({
    matches: false,
    media,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  }));
}

async function renderNode(element: ReactElement) {
  applyLocale("en");
  stubMatchMedia();
  vi.stubGlobal("EventSource", FakeEventSource);
  const host = document.body.appendChild(document.createElement("div"));
  const root: Root = createRoot(host);
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  const show = (next: ReactElement) => act(async () => root.render(createElement(I18nProvider, null, next)));
  await show(element);
  return { host, show };
}

async function renderChat(bot: Bot, instances: InstanceInfo[], request: typeof fetch) {
  applyLocale("en");
  applySkin("precision");
  stubMatchMedia();
  vi.stubGlobal("fetch", request);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let store: ReturnType<typeof useStore>;
  function Harness({ current }: { current: Bot | null }) {
    store = useStore();
    useChatNoticeHistory(current ? undefined : store.state);
    return current ? createElement(ChatView, { bot: store.state.bots.find((row) => row.id === current.id) ?? current }) : null;
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  const show = (current: Bot | null) => act(async () => root.render(createElement(StoreProvider, null, createElement(Harness, { current }))));
  await show(bot);
  await act(async () => {
    store.dispatch({ type: "instances", instances });
    FakeEventSource.last.onopen?.();
    store.dispatch({ type: "hydrate", bots: [bot], groups: [], sidebarOrder: { sectionOrder: [], itemOrder: {} } });
    store.dispatch({ type: "select", id: bot.id });
  });
  return { host, get store() { return store; }, dispatch: store!.dispatch, show };
}

const signInBtn = (root: ParentNode) =>
  root.querySelector<HTMLButtonElement>("[data-sign-in]")
  ?? [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => /^(Sign In|Sign In Again)$/.test(b.textContent?.trim() ?? ""))
  ?? null;
const notice = (host: HTMLElement) => host.querySelector<HTMLElement>("[data-chat-notice]");

const recover = vi.fn<typeof fetch>(async (url) => String(url).includes("/recover-account") ? json({ switched: false }) : new Promise<Response>(() => {}));
const selection = { instanceId: "claude", model: "claude-opus-5-6" };
const account = (instanceId: string, rest: Partial<InstanceInfo> = {}): InstanceInfo => ({ ...claudeOut, instanceId, accountOf: "claude", accountMain: instanceId === "acct_main", ...rest });
const stopped = { accountState: "stopped", snapshot: { state: "unavailable", authChecked: true } } as const;

describe("a signed-out account offers Sign In", () => {
  it("in the chat when Wink stopped it and restarted", async () => {
    const { host } = await renderChat(baseBot, [claudeReady, account("acct_main", stopped)], recover);
    await vi.waitFor(() => expect(notice(host)?.querySelector("[data-sign-in]")).toBeTruthy());
  });

  it("in the chat with its own AI's row stopped too", async () => {
    const { host } = await renderChat(baseBot, [{ ...claudeOut, ...stopped, accountOf: "claude" }, account("acct_main", stopped)], recover);
    await vi.waitFor(() => expect(notice(host)?.querySelector("[data-sign-in]")).toBeTruthy());
  });

  it("but not in the chat, the picker or the card while its program is missing", async () => {
    const missing: InstanceInfo["snapshot"] = { state: "unavailable", cliMissing: true, reason: "`claude` CLI not found" };
    const base = { ...claudeOut, snapshot: missing, pickerSnapshot: missing };
    const [row] = pickerRows([base, account("acct_main", stopped)], selection);
    expect(needsCli(row!.instance)).toBe(true);
    const cached = pickerRows([{ ...claudeReady, pickerSnapshot: missing }, account("acct_main", { accountState: "stopped", snapshot: missing })], selection)[0]!;
    expect(needsCli(cached.instance)).toBe(true);
    const chat = await renderChat(baseBot, [base, account("acct_main", stopped)], recover);
    expect(notice(chat.host)).toBeNull();
    await unmount!();
    const { host } = await renderNode(createElement(EngineSetup, { instance: { ...cached.instance, accountState: "stopped" } }));
    expect(host.textContent).toContain("Install");
    expect(signInBtn(host)).toBeNull();
  });

  it("on the setup card when Wink stopped it before its check", async () => {
    for (const snapshot of [claudeReady.snapshot, stopped.snapshot]) {
      const { host } = await renderNode(createElement(EngineSetup, { instance: account("acct_main", { accountState: "stopped", snapshot }) }));
      expect(signInBtn(host)).toBeTruthy();
      await unmount!();
    }
  });

  it("in the picker when its own AI's row is stopped too", () => {
    const base = account("claude", { ...stopped, pickerSnapshot: { state: "unavailable" } });
    for (const main of [account("acct_main", stopped), account("acct_main", { accountState: "stopped" })]) {
      const [row] = pickerRows([base, main], selection);
      expect(row!.instance.snapshot).toMatchObject({ state: "available", authenticated: false });
      expect(row!.signIn.instanceId).toBe("acct_main");
    }
  });

  it("in the chat when the last answer failed on a spare that is offline or being removed", async () => {
    const err: Message = { id: "err", parentId: "q", at: Date.UTC(2026, 10, 17, 7), role: "bot", kind: "activity", tool: { name: "error: Signed out", ok: false, signIn: true, accountId: "acct_spare" } };
    for (const spare of [{ snapshot: { state: "unavailable" } }, { drain: { destinationId: "acct_main", phase: "draining" } }] as const) {
      const { host } = await renderChat({ ...baseBot, activeLeafId: "err", messages: [...baseBot.messages, err] }, [claudeReady, account("acct_main", { accountState: "ready" }), account("acct_spare", spare)], recover);
      await vi.waitFor(() => expect(notice(host)?.querySelector("[data-sign-in]")).toBeTruthy());
      await unmount!();
    }
  });
});

describe("someone who is signed in never sees Sign In", () => {
  it("while the AI's own first account is stopped", async () => {
    const base = account("claude", { ...stopped, pickerSnapshot: claudeReady.snapshot });
    const main = account("acct_main", { accountState: "ready", snapshot: claudeReady.snapshot });
    const [row] = pickerRows([base, main], selection);
    expect(row!.instance.snapshot).toMatchObject({ state: "available", authenticated: true });
    const card = await renderNode(createElement(EngineSetup, { instance: row!.instance }));
    expect(signInBtn(card.host)).toBeNull();
    await unmount!();
    const { host } = await renderChat(baseBot, [base, main], recover);
    expect(notice(host)).toBeNull();
  });

  it("while they use a Gemini API key", async () => {
    const gemini = { driverKind: "antigravityAgent", displayName: "Gemini", capabilities: { rateLimits: false } };
    const base = { ...account("claude", { accountState: "stopped", snapshot: claudeReady.snapshot }), ...gemini };
    const [row] = pickerRows([base, { ...account("acct_main", stopped), ...gemini }], selection);
    expect(row!.instance.snapshot).toMatchObject({ state: "available", authenticated: true });
    const { host } = await renderNode(createElement(EngineSetup, { instance: row!.instance }));
    expect(signInBtn(host)).toBeNull();
  });
});

describe("a Sign In notice closed with X", () => {
  const err: Message = { id: "ord-err", parentId: "q", at: Date.UTC(2026, 10, 17, 7), role: "bot", kind: "activity", tool: { name: "error: Timed out", ok: false } };
  const refused = () => vi.fn<typeof fetch>(async (url, init) => init?.method === "POST" && String(url).includes("/edit") ? json({ error: "This account is signed out." }, 409) : new Promise<Response>(() => {}));
  const key = (box: HTMLElement, name: string) => act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: name, code: name, bubbles: true, cancelable: true })));

  it("is back after Retry", async () => {
    const { host } = await renderChat({ ...baseBot, activeLeafId: "ord-err", messages: [...baseBot.messages, err] }, [claudeOut], refused());
    await act(async () => notice(host)!.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')!.click());
    expect(notice(host)).toBeNull();
    await act(async () => [...host.querySelectorAll("button")].find((each) => each.textContent?.trim() === "Retry")!.click());
    await vi.waitFor(() => expect(notice(host)?.querySelector("[data-sign-in]")).toBeTruthy());
  });

  it("is back after an edit", async () => {
    const { host } = await renderChat(baseBot, [claudeOut], refused());
    await act(async () => notice(host)!.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')!.click());
    await key(host.querySelector<HTMLElement>("[data-orbit-composer]")!, "ArrowUp");
    const box = [...host.querySelectorAll("textarea")].find((each) => each.value === "Hi")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Hello");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(notice(host)).toBeNull();
    await key(box, "Enter");
    await vi.waitFor(() => expect(notice(host)?.querySelector("[data-sign-in]")).toBeTruthy());
  });
});

describe("a helper whose pane closed", () => {
  it("reads as ended in a chat on the web or a phone when an old one is opened", async () => {
    const PANE = "5d09c0d0-2844-43b0-982e-88305df70570";
    const oldLaunch: Message = { id: "old-launch", parentId: "q", at: 1, role: "bot", kind: "launch", text: `Launched OLD | Opus 5.5 | high\nSession: ${PANE}` };
    const filler: Message[] = Array.from({ length: 60 }, (_, i) => ({
      id: `f${i}`, parentId: i === 0 ? "old-launch" : `f${i - 1}`, at: 10 + i, role: "user", kind: "text", text: `msg ${i}`,
    }));
    const full = [baseBot.messages[0]!, oldLaunch, ...filler];
    const tail = full.slice(-30);
    const bot: Bot = { ...baseBot, messages: tail, activeLeafId: tail.at(-1)!.id, hasMore: true };
    const request = vi.fn<typeof fetch>(async (url) => {
      if (String(url).includes("around=old-launch")) return json({ messages: full.slice(0, 10), hasMore: false });
      if (String(url).includes("/terminal?panes=1")) return json({ panes: [] });
      return new Promise<Response>(() => {});
    });
    const { host, dispatch } = await renderChat(bot, [claudeReady], request);
    await act(async () => dispatch({ type: "focusMessage", threadId: bot.threadId, messageId: "old-launch" }));
    await vi.waitFor(() => expect(host.querySelector("[data-worker-run]")).not.toBeNull());
    await vi.waitFor(() => {
      expect(host.querySelector("[data-worker-run] [data-worker-state]")?.getAttribute("data-worker-state")).toBe("ended");
    });
  });
});

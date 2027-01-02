// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { applyLocale } from "@/lib/i18n";
import { applySkin } from "@/lib/skins";
import * as stats from "@/lib/usage-stats";
import { StoreProvider, useStore, type Bot, type InstanceInfo, type Message } from "@/state/store";

import { useChatNoticeHistory } from "./ChatNotice";
import { ChatView } from "./ChatView";

// SAFETY: React reads this flag off globalThis at act() time; the DOM lib does not declare it.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const base: InstanceInfo = {
  instanceId: "claude",
  driverKind: "claudeAgent",
  displayName: "Claude",
  snapshot: { state: "available", authenticated: false, authChecked: true },
  models: { default: "claude-opus", options: [{ id: "claude-opus", label: "Claude Opus" }] },
};

const main: InstanceInfo = {
  ...base,
  instanceId: "acct_main",
  accountOf: "claude",
  accountMain: true,
  accountState: "ready",
  snapshot: { state: "available", authenticated: true, authChecked: true, account: "me@example.com" },
};

const bot: Bot = {
  id: "a",
  threadId: "thread-a",
  name: "NBS",
  title: "",
  description: "",
  color: "blue",
  notifications: false,
  unread: false,
  busy: false,
  activity: "idle",
  cwd: "/repo",
  modelSelection: { instanceId: "claude", model: "claude-opus", effort: "high" },
  messages: [{ id: "q", at: Date.UTC(2026, 10, 17, 7) - 60_000, role: "user", kind: "text", text: "Hi" }],
};

const SIGN_IN = "NBS can answer once you're signed in.";

const agy: InstanceInfo = {
  instanceId: "antigravity",
  driverKind: "antigravityAgent",
  displayName: "Gemini",
  snapshot: { state: "available", authenticated: false, authChecked: true },
  models: { default: "gemini-4-hydrogen-medium", options: [{ id: "gemini-4-hydrogen-medium", label: "Hydrogen" }] },
};

const keyBot = (dismissed: boolean): Bot => ({
  ...bot,
  modelSelection: { instanceId: "antigravity", model: "gemini-4-hydrogen-medium", effort: "high" },
  messages: [...bot.messages, { id: "key", at: Date.UTC(2026, 10, 17, 7), role: "bot", kind: "secret", secret: {
    target: "geminiApiKey", label: "Gemini API Key", description: "", placeholder: "", helpUrl: "https://aistudio.google.com/api-keys", requestKey: "call-key-1", ...(dismissed && { dismissed }),
  } }],
});

async function renderKeyMode(dismissed: boolean) {
  const view = await render(keyBot(dismissed), [agy]);
  await act(async () => view.dispatch({ type: "configStatus", config: { gemini: { configured: false, chatAuth: "key" } } as never }));
  return view.host;
}

let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  applySkin("precision");
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function render(bot: Bot, instances: InstanceInfo[], request: typeof fetch = vi.fn(() => new Promise<Response>(() => {}))) {
  applyLocale("en");
  applySkin("precision");
  vi.stubGlobal("fetch", request);
  let stream: { onopen?: () => void; onmessage?: (event: MessageEvent) => void };
  vi.stubGlobal("EventSource", class {
    onopen?: () => void;
    onmessage?: (event: MessageEvent) => void;
    constructor() { stream = this; }
    close() {}
  });
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let store: ReturnType<typeof useStore>;
  function Harness({ current }: { current: Bot | null }) {
    store = useStore();
    useChatNoticeHistory(current ? undefined : store.state);
    return current && createElement(ChatView, { bot: current });
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  const show = (current: Bot | null) => act(async () => root.render(createElement(StoreProvider, null, createElement(Harness, { current }))));
  await show(bot);
  await act(async () => {
    store.dispatch({ type: "instances", instances });
    stream!.onopen!();
    store.dispatch({ type: "hydrate", bots: [bot], groups: [], sidebarOrder: { sectionOrder: [], itemOrder: {} } });
  });
  const ping = () => stream.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ kind: "ping", now: Date.now() }) }));
  const open = () => act(async () => stream.onopen!());
  const hear = (frame: object) => act(async () => stream.onmessage?.(new MessageEvent("message", { data: JSON.stringify(frame) })));
  return { host, dispatch: store!.dispatch, show, ping, open, hear };
}

const ready = { ...base, snapshot: main.snapshot };
const codex: InstanceInfo = {
  ...ready, instanceId: "codex", driverKind: "codex", displayName: "Codex",
  models: { default: "gpt-6.3-astra", options: [{ id: "gpt-6.3-astra", label: "Astra" }] },
};
const muse: InstanceInfo = {
  ...ready, instanceId: "muse", driverKind: "museAgent", displayName: "Muse",
  models: { default: "muse-ember-1.1", options: [{ id: "muse-ember-1.1", label: "Ember" }] },
  install: { login: { args: ["login"], deviceArgs: ["login"] } },
};
const error = (id: string, fields: Partial<NonNullable<Message["tool"]>>): Message => ({
  id, parentId: "q", at: Date.now(), role: "bot", kind: "activity",
  tool: { name: "error: Provider detail", ok: false, ...fields },
});
const failed = (row: Message): Bot => ({ ...bot, activeLeafId: row.id, messages: [...bot.messages, row] });
const museFailure = (id: string): Bot => {
  const modelSelection = { instanceId: muse.instanceId, model: muse.models.default };
  const current = failed(error(id, { signIn: true }));
  return { ...current, modelSelection, messages: [{ ...bot.messages[0], turnModel: modelSelection }, current.messages[1]] };
};
const notice = (host: HTMLElement) => host.querySelector<HTMLElement>("[data-chat-notice]");
const dismiss = async (host: HTMLElement) => act(async () => notice(host)!.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')!.click());
const writes = () => vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method && init.method !== "GET");

describe("actionable chat notices", () => {
  it.each(["refused", "failed"])("keeps Sign In after one more line whose start was %s, also after another chat was open", async (start) => {
    const request = vi.fn<typeof fetch>(async (url, init) => {
      if (url === "/api/bots?messages=200") return Response.json({ bots: [bot], groups: [], computerControl: {} });
      if (url === "/api/instances") return Response.json({ instances: [base] });
      if (init?.method === "POST" && url === "/api/bots/a/messages") return Response.json({ error: "This account is signed out. Sign in again, then send your message." }, { status: 409 });
      if (url === "/api/threads/thread-a/messages?limit=200") return Response.json({ messages: bot.messages, hasMore: false });
      return new Promise<Response>(() => {});
    });
    const { host, dispatch, show, hear } = await render(bot, [base], request);
    await hear({ kind: "hello", resumed: false, cursor: "c1" });
    expect(notice(host)?.querySelector("[data-sign-in]")).toBeTruthy();
    if (start === "refused") await act(async () => dispatch({ type: "send", botId: bot.id, threadId: bot.threadId, sendId: "more", text: "And this" }));
    await hear({ kind: "turn.dispatch", threadId: bot.threadId, createdAt: new Date().toISOString() });
    if (start === "failed") {
      await show({ ...bot, busy: true, activity: "working" });
      expect(notice(host)).toBeNull();
      await show(bot);
    }
    expect(notice(host)?.querySelector("[data-sign-in]")).toBeTruthy();
    await show(null);
    await show(bot);
    expect(notice(host)?.querySelector("[data-sign-in]")).toBeTruthy();
  });

  const FOLDER = { folder: "C:\\gone" };
  const REFUSAL = { safetyRefusal: "Claude", engineId: "claude" } as const;
  it.each([["a missing folder", FOLDER, "C:\\gone"], ["a safety refusal", REFUSAL, "Claude"]] as const)("offers Sign In below %s and keeps that line", async (_name, tool, words) => {
    const current = failed(error("own", tool));
    const { host, dispatch } = await render(current, [ready]);
    const line = () => host.querySelector('[data-mid="own"]')?.textContent;
    const before = line();
    expect(before).toContain(words);
    expect(notice(host)).toBeNull();
    await act(async () => dispatch({ type: "instances", instances: [base] }));
    expect(notice(host)?.querySelector("[data-sign-in]")).toBeTruthy();
    expect(line()).toBe(before);
    await dismiss(host);
    expect(line()).toBe(before);
  });

  it("offers Sign In below a sign-in error of an account that was removed", async () => {
    const { host } = await render(failed(error("gone", { signIn: true, accountId: "acct_gone" })), [base]);
    expect(notice(host)?.querySelector("[data-sign-in]")).toBeTruthy();
  });

  it.each([["a missing folder", FOLDER], ["a safety refusal", REFUSAL]] as const)("moves to the account that is signed in below %s instead of asking for a sign-in", async (_name, tool) => {
    const stopped: InstanceInfo = { ...base, accountOf: "claude", accountMain: true, accountState: "stopped" };
    const other: InstanceInfo = { ...main, instanceId: "acct_b", accountMain: false };
    const request = vi.fn<typeof fetch>(async (url) => String(url).endsWith("/recover-account") ? Response.json({ switched: true }) : new Promise<Response>(() => {}));
    const { host } = await render(failed(error("own", tool)), [stopped, other], request);
    expect(notice(host)).toBeNull();
    expect(writes().map(([url]) => url)).toEqual(["/api/bots/a/tasks/thread-a/claude/recover-account"]);
  });

  it.each([
    ["Sign In", bot, base],
    ["a used up plan", failed(error("limit", { engineId: "claude", usageLimit: { resetsAt: null } })), ready],
  ] as const)("brings %s back after X when a line is sent and it is still true", async (_name, current, account) => {
    const request = vi.fn<typeof fetch>(async (url, init) => {
      if (init?.method === "POST" && url === "/api/bots/a/messages") return Response.json({ error: "This account is signed out. Sign in again, then send your message." }, { status: 409 });
      if (url === "/api/threads/thread-a/messages?limit=200") return Response.json({ messages: current.messages, hasMore: false });
      return new Promise<Response>(() => {});
    });
    const { host, show } = await render(current, [account], request);
    await dismiss(host);
    await show(null);
    await show(current);
    expect(notice(host)).toBeNull();
    const box = host.querySelector<HTMLTextAreaElement>("[data-orbit-composer]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "And this");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true })));
    await vi.waitFor(() => expect(writes().map(([url]) => url)).toContain("/api/bots/a/messages"));
    await vi.waitFor(() => expect(notice(host)).toBeTruthy());
  });

  it.each([undefined, "acct_gemini"])("offers Sign In after an inconclusive Gemini error with a saved login (%s)", async accountId => {
    const current = failed(error("timeout", { signIn: true, accountId, engineId: agy.instanceId }));
    const login = { ...agy, instanceId: accountId ?? agy.instanceId, accountOf: agy.instanceId, snapshot: main.snapshot, accountMain: true };
    const instances = accountId ? [agy, ready] : [ready];
    const { host, dispatch } = await render({ ...current, modelSelection: keyBot(false).modelSelection }, [login, ...instances]);
    expect(host.querySelector("[data-sign-in]")).toBeTruthy();
    expect(writes()).toEqual([]);
    await act(async () => dispatch({ type: "instances", instances: [{ ...login, loginState: "complete" }, ...instances] }));
    expect(host.querySelector("[data-sign-in]")).toBeNull();
  });

  it("rechecks a stopped Main when the only other account finishes signing in", async () => {
    const stopped: InstanceInfo = { ...base, accountOf: "claude", accountMain: true, accountState: "stopped" };
    const other = { ...stopped, instanceId: "acct_b", accountMain: false };
    const path = "/api/bots/a/tasks/thread-a/claude/recover-account";
    let attempts = 0;
    const request = vi.fn<typeof fetch>(async url => url === path
      ? Response.json({ switched: ++attempts > 1 }) : new Promise<Response>(() => {}));
    const pending: InstanceInfo = { ...other, loginState: "pending", accountState: "pending" };
    const { host, dispatch } = await render(bot, [stopped, pending], request);
    await act(async () => dispatch({ type: "instances", instances: [stopped, { ...pending }] }));
    expect(writes().map(([url]) => url)).toEqual([path]);
    expect(host.textContent).toContain(SIGN_IN);
    await act(async () => dispatch({ type: "instances", instances: [stopped, { ...other, loginState: "complete", accountState: "ready",
      snapshot: { state: "available", authenticated: true, authChecked: true, account: "b@example.com" },
      rateLimits: { observedAt: new Date().toISOString(), windows: [
        { id: "five_hour", usedPercent: 0, resetsAt: Date.now() + 3_600_000 },
        { id: "seven_day", usedPercent: 0, resetsAt: Date.now() + 86_400_000 },
      ] } }] }));
    expect.soft(writes().map(([url]) => url)).toEqual([path, path]);
    expect(host.textContent).not.toContain(SIGN_IN);
  });

  it("keeps a rejected Muse login actionable until a later sign-in completes", async () => {
    const current = museFailure("rejected");
    const { host, dispatch, show } = await render(current, [muse]);
    const signIn = () => notice(host)?.querySelector<HTMLButtonElement>("[data-sign-in]");
    expect(host.textContent).not.toContain("Muse is ready");
    expect(notice(host)?.querySelector('[data-notice-provider="museAgent"] svg')).toBeTruthy();
    expect(host.querySelectorAll("[data-sign-in]")).toHaveLength(1);
    await act(async () => dispatch({ type: "connected", value: false }));
    expect(notice(host)).toBeNull();
    expect(host.textContent).not.toMatch(/Muse is ready|Retry/);
    await act(async () => dispatch({ type: "connected", value: true }));
    await act(async () => dispatch({ type: "instances", instances: [{ ...muse }, { ...ready, loginState: "complete" }] }));
    expect(writes()).toEqual([]);
    await act(async () => signIn()!.click());
    expect(writes().map(([url]) => url)).toEqual(["/api/instances/muse/sign-in"]);
    const login = (loginState: InstanceInfo["loginState"]) =>
      act(async () => dispatch({ type: "instances", instances: [{ ...muse, loginState }] }));
    await login("pending");
    expect(notice(host)?.querySelector("[data-sign-in-open]")).toBeTruthy();
    await login("failed");
    expect(signIn()).toBeTruthy();
    expect(notice(host)?.textContent).toContain("Didn't finish");
    await login("pending");
    await login("cancelled");
    expect(signIn()).toBeTruthy();
    await login("pending");
    await login("complete");
    expect(notice(host)).toBeNull();
    expect(host.textContent).toContain("Muse is ready");
    expect(host.textContent).toContain("Retry");
    await show(null);
    await show(current);
    expect(notice(host)).toBeNull();
    await show(museFailure("another"));
    expect(signIn()).toBeTruthy();
    await login("complete");
    expect(signIn()).toBeTruthy();
    expect(writes().map(([url]) => url)).toEqual(["/api/instances/muse/sign-in"]);
  });

  it("knows a new sign-in by its number when it never saw it run", async () => {
    const complete = (loginGeneration: number): InstanceInfo => ({ ...muse, loginState: "complete", loginGeneration });
    const { host, dispatch } = await render(museFailure("refused"), [complete(1)]);
    await act(async () => dispatch({ type: "instances", instances: [complete(1)] }));
    expect(notice(host)?.querySelector("[data-sign-in]")).toBeTruthy();
    await act(async () => dispatch({ type: "instances", instances: [complete(2)] }));
    expect(notice(host)).toBeNull();
    expect(host.textContent).toContain("Muse is ready");
  });

  it("keeps a dismissed Muse refusal quiet through stale checks and resolves a signed-out to signed-in change", async () => {
    const current = museFailure("refused");
    const { host, dispatch, show } = await render(current, [muse]);
    await dismiss(host);
    await show(null);
    await act(async () => dispatch({ type: "instances", instances: [{ ...muse }] }));
    await show(current);
    expect(notice(host)).toBeNull();
    expect(host.textContent).not.toContain("Muse is ready");
    await act(async () => dispatch({ type: "instances", instances: [{ ...muse, snapshot: base.snapshot }] }));
    await act(async () => dispatch({ type: "instances", instances: [muse] }));
    expect(notice(host)).toBeNull();
    expect(host.textContent).toContain("Muse is ready");
    await act(async () => dispatch({ type: "instances", instances: [{ ...muse, snapshot: base.snapshot }] }));
    expect(notice(host)?.querySelector("[data-sign-in]")).toBeTruthy();
    expect(writes()).toEqual([]);
  });

  it("keeps local sign-in independent of another PC's read-only limit", async () => {
    const current = failed(error("away", { engineId: "claude", usageLimit: { resetsAt: null, ownerDeviceId: "away" }, otherPc: { name: "Desk PC" } }));
    const { host, show } = await render(current, [base, codex]);
    const history = () => host.querySelector("[data-orbit-transcript] [data-usage-wait]");
    expect(history()?.textContent).toContain("On Desk PC");
    expect(notice(host)?.querySelector('[data-notice-provider="claudeAgent"] svg')).toBeTruthy();
    expect(host.querySelectorAll("[data-sign-in]")).toHaveLength(1);
    expect(host.textContent).not.toMatch(/Retry|Choose model/);
    await dismiss(host);
    await show(null);
    await show(current);
    expect(notice(host)).toBeNull();
    expect(history()?.textContent).toContain("On Desk PC");
    expect(host.textContent).not.toMatch(/Retry|Choose model/);
    expect(writes()).toEqual([]);
  });

  it("offers a new sign-out even when the account recovered while a group was open", async () => {
    const { host, show, dispatch } = await render(bot, [base]);
    await dismiss(host);
    await show(null);
    await act(async () => dispatch({ type: "instances", instances: [ready] }));
    await act(async () => dispatch({ type: "instances", instances: [base] }));
    await show(bot);
    expect(notice(host)?.querySelector("[data-sign-in]")).toBeTruthy();
    expect(writes()).toEqual([]);
  });

  it("keeps dismissal across chat unmounts only for the same bot and usage incident", async () => {
    const limit = { engineId: "claude", usageLimit: { resetsAt: null, ownerDeviceId: "here" } };
    const current = failed(error("limit", limit));
    const { host, show } = await render(current, [ready]);
    await dismiss(host);
    await show(null);
    await show({ ...current, messages: [...current.messages] });
    expect(notice(host)).toBeNull();
    expect(host.textContent).toContain("Retry");
    await show({ ...current, id: "other" });
    expect(notice(host)).toBeTruthy();
    await show(current);
    expect(notice(host)).toBeNull();
    await show(failed(error("next", limit)));
    expect(notice(host)).toBeTruthy();
    expect(writes()).toEqual([]);
  });

  it("moves only the active branch's limit above the composer and opens the chooser without resending", async () => {
    const resetsAt = Date.now() + 90 * 60_000;
    const current = failed(error("limit", { engineId: "claude", usageLimit: { resetsAt } }));
    current.messages.push(error("other-branch", { signIn: true, accountId: "codex" }));
    const { host } = await render(current, [ready, codex]);
    expect(host.querySelector("[data-orbit-transcript] [data-usage-wait]")).toBeNull();
    expect(host.querySelectorAll("[data-dock-card] [data-chat-notice]")).toHaveLength(1);
    const bar = notice(host)!;
    expect(bar.compareDocumentPosition(host.querySelector("[data-orbit-composer]")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(bar.querySelector('[data-notice-provider="claudeAgent"] svg')).not.toBeNull();
    expect(bar.textContent).toContain("Claude's plan is used up. It's back at");
    expect(bar.textContent).toContain("Retry");
    expect(bar.querySelector("details:not([open]) [data-engine-details-body]")?.textContent).toBe("Provider detail");
    expect(bar.querySelector("[data-all-usage]")).not.toBeNull();
    const choose = [...bar.querySelectorAll("button")].find((b) => b.textContent === "Choose model");
    expect(choose).toBeDefined();
    await act(async () => choose!.click());
    expect(document.querySelector("[data-model-picker-content]")).not.toBeNull();
    expect(writes().filter(([url]) => String(url).includes("/api/bots/"))).toEqual([]);
    await act(async () => document.querySelector<HTMLButtonElement>('[data-quick-lab="codex"]')!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[data-quick-model="gpt-6.3-astra"]')!.click());
    const changes = writes().filter(([url]) => String(url).includes("/api/bots/"));
    expect(changes).toHaveLength(1);
    expect(changes[0]).toEqual(["/api/bots/a", expect.objectContaining({ method: "PATCH" })]);
    expect(JSON.parse(String(changes[0][1]!.body))).toEqual({ modelSelection: expect.objectContaining({ instanceId: "codex", model: codex.models.default }) });
  });

  it("closes a notice's chooser when the wait arrives and leaves a separately opened chooser alone", async () => {
    const row = error("limit", { engineId: "claude", usageLimit: { resetsAt: null } });
    const current = failed(row);
    const waiting = failed(error("limit", { ...row.tool, usageWait: {
      id: "wait", state: "waiting", ownerDeviceId: "here", weekly: false, resumesAt: Date.now() + 60_000, cancelable: true,
    } }));
    const { host, show } = await render(current, [ready, codex]);
    const picker = () => document.querySelector("[data-model-picker-content]");
    const choose = () => [...notice(host)!.querySelectorAll("button")].find(b => b.textContent === "Choose model")!.click();
    await act(async () => choose());
    expect(picker()).not.toBeNull();
    await show(waiting);
    expect(picker()).toBeNull();
    await show(current);
    await act(async () => choose());
    await act(async () => { window.dispatchEvent(new Event("orbit:close-model-picker")); });
    await act(async () => { window.dispatchEvent(new Event("orbit:open-model-picker")); });
    await show(waiting);
    expect(picker()).not.toBeNull();
    expect(writes()).toEqual([]);
  });

  it("does not let a previous engine's failure hide sign-in for a newly selected engine", async () => {
    const current = failed(error("login", { signIn: true }));
    current.messages[0] = { ...current.messages[0], turnModel: bot.modelSelection };
    const { host, show, dispatch } = await render(current, [base, { ...codex, snapshot: base.snapshot }]);
    await dismiss(host);
    await show({ ...current, modelSelection: { instanceId: "codex", model: codex.models.default } });
    expect(notice(host)?.textContent).toContain("Sign in to Codex");
    expect(notice(host)?.textContent).toContain(SIGN_IN);
    expect(host.querySelectorAll("[data-sign-in]")).toHaveLength(1);
    await act(async () => dispatch({ type: "instances", instances: [base, codex] }));
    expect(notice(host)).toBeNull();
    expect(host.querySelector("[data-orbit-transcript]")?.textContent).not.toContain("Codex is ready");
    expect(writes()).toEqual([]);
  });

  it("dismisses just this failure, keeps the draft, and never revives an old sign-in action in history", async () => {
    const row = error("login", { signIn: true, accountId: main.instanceId });
    const current = failed(row);
    const { host, show, dispatch } = await render(current, [ready, { ...main, snapshot: base.snapshot }]);
    expect(host.querySelectorAll("[data-chat-notice] [data-sign-in]")).toHaveLength(1);
    expect(host.querySelector("[data-orbit-transcript] [data-sign-in]")).toBeNull();
    const box = host.querySelector<HTMLTextAreaElement>("[data-orbit-composer]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "unfinished");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await dismiss(host);
    expect(notice(host)).toBeNull();
    expect(host.querySelector("[data-sign-in]")).toBeNull();
    expect(host.querySelector("[data-orbit-composer]")).toBe(box);
    expect(box.value).toBe("unfinished");
    expect(writes().filter(([url]) => /messages|sign-in|usage-wait/.test(String(url)))).toEqual([]);
    await show({ ...current, threadId: "another" });
    expect(notice(host)).not.toBeNull();
    await show(current);
    expect(notice(host)).toBeNull();
    await show({ ...current, activeLeafId: "again", messages: [...current.messages, { ...row, id: "again", parentId: row.id }] });
    expect(host.querySelectorAll("[data-sign-in]")).toHaveLength(1);
    expect(notice(host)?.querySelector("[data-sign-in]")).toBeTruthy();
    await act(async () => dispatch({ type: "instances", instances: [ready, main] }));
    expect(host.querySelector("[data-sign-in]")).toBeNull();
    expect(notice(host)).toBeNull();
    expect(host.textContent).toContain("Retry");
  });

  it("uses the routed account before a turn, and shows a fresh sign-out after recovery", async () => {
    const out = { ...main, snapshot: base.snapshot };
    const { host, dispatch } = await render({ ...bot, messages: [] }, [ready, out]);
    expect(notice(host)?.querySelector("[data-sign-in]")).toBeTruthy();
    await dismiss(host);
    await act(async () => dispatch({ type: "instances", instances: [ready, { ...out }] }));
    expect(notice(host)).toBeNull();
    await act(async () => dispatch({ type: "instances", instances: [ready, main] }));
    expect(notice(host)).toBeNull();
    await act(async () => dispatch({ type: "instances", instances: [ready, out] }));
    expect(notice(host)?.querySelector("[data-sign-in]")).toBeTruthy();
    await act(async () => notice(host)!.querySelector<HTMLButtonElement>("[data-sign-in]")!.click());
    expect(writes().filter(([url]) => String(url).includes("sign-in")).map(([url]) => url)).toEqual(["/api/instances/acct_main/sign-in"]);
  });

  it("keeps another PC's limit in history with no local Retry", async () => {
    const row = error("away", { engineId: "claude", usageLimit: { resetsAt: null, ownerDeviceId: "away" }, otherPc: { name: "Desk PC" } });
    const { host } = await render(failed(row), [ready, codex]);
    expect(notice(host)).toBeNull();
    const history = host.querySelector("[data-orbit-transcript] [data-usage-wait]");
    expect(history?.textContent).toContain("On Desk PC");
    expect(history?.textContent).not.toContain("Retry");
  });

  it("leaves an unavailable account alone and never switches the sign-in to Main", async () => {
    const spare = { ...main, instanceId: "acct_second", accountMain: false, displayName: "Studio", snapshot: base.snapshot };
    const current = failed(error("login", { accountId: spare.instanceId, signIn: true }));
    const { host, dispatch } = await render(current, [ready, main, spare]);
    expect(notice(host)?.textContent).toContain("Studio is signed out");
    for (const state of ["checking", "unavailable"] as const) {
      await act(async () => dispatch({ type: "instances", instances: [ready, main, { ...spare, snapshot: { state } }] }));
      expect(notice(host)).toBeNull();
      expect(host.querySelector("[data-sign-in]")).toBeNull();
    }
    await act(async () => dispatch({ type: "instances", instances: [ready, main] }));
    expect(host.querySelector("[data-sign-in]")).toBeNull();
    expect(writes()).toEqual([]);
  });

  it("keeps Details and explicit Retry after dismissal, without hiding a new limit", async () => {
    const limit = { engineId: "claude", usageLimit: { resetsAt: null, ownerDeviceId: "here" } };
    const current = failed(error("first", limit));
    const answered = vi.fn<typeof fetch>(async (_url, init) => init?.method === "POST" ? Response.json({}) : new Promise<Response>(() => {}));
    const { host, show } = await render(current, [ready, codex], answered);
    await dismiss(host);
    expect(notice(host)).toBeNull();
    expect(host.querySelector("[data-orbit-transcript] details [data-engine-details-body]")?.textContent).toBe("Provider detail");
    expect(host.textContent).not.toContain("Choose model");
    expect(host.textContent).toContain("Retry");
    await show(failed(error("second", limit)));
    expect(notice(host)).toBeTruthy();
    await show(current);
    expect(notice(host)).toBeNull();
    await show(failed(error("first", { ...limit, usageLimit: { resetsAt: null, ownerDeviceId: "new" } })));
    expect(notice(host)).toBeTruthy();
    expect(writes()).toEqual([]);
    const retry = [...notice(host)!.querySelectorAll("button")].find(b => b.textContent === "Retry");
    await act(async () => retry!.click());
    expect(writes().filter(([url]) => String(url).includes("/messages/"))).toEqual([
      ["/api/bots/a/messages/q/edit", expect.objectContaining({ method: "POST", body: JSON.stringify({ text: "Hi" }) })],
    ]);
  });

  it("sends a Retry once while it is on its way, and again when the link it went out on is lost", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    let edits = 0;
    const request = vi.fn<typeof fetch>(async url => String(url).endsWith("/messages/q/edit") && edits++ ? Response.json({}) : new Promise<Response>(() => {}));
    const current = failed(error("limit", { engineId: "claude", usageLimit: { resetsAt: null } }));
    const { host, open } = await render(current, [ready, codex], request);
    const retry = () => act(async () => [...notice(host)!.querySelectorAll("button")].find(b => b.textContent === "Retry")!.click());
    await retry();
    await retry();
    expect(edits).toBe(1);
    await act(async () => vi.advanceTimersByTime(60_000));
    await open();
    await retry();
    expect(edits).toBe(2);
  });

  it("uses the failed turn's AI through a switch, never a guess from the error words", async () => {
    const row = error("limit", { name: "error: Codex plan used up", usageLimit: { resetsAt: null } });
    const current = failed(row);
    current.messages[0] = { ...current.messages[0], turnModel: bot.modelSelection };
    const { host, show } = await render(current, [ready, codex]);
    expect(notice(host)?.querySelector('[data-notice-provider="claudeAgent"] svg')).toBeTruthy();
    expect(notice(host)?.textContent).not.toContain("It's back at");
    await show({ ...current, modelSelection: { instanceId: "codex", model: codex.models.default } });
    expect(notice(host)).toBeNull();
    expect(host.querySelector("[data-usage-wait]")?.textContent).toContain("Claude's plan");
    await show(failed(error("unknown", { engineId: "acct_missing", usageLimit: { resetsAt: null } })));
    expect(notice(host)).toBeNull();
    await show(failed(error("ordinary", { name: "error: Claude is not signed in." })));
    expect(notice(host)).toBeNull();
    expect(host.textContent).toContain("Retry");
  });

  it("keeps the limit quiet while busy, queued, disconnected, hidden or superseded", async () => {
    const row = error("limit", { engineId: "claude", usageLimit: { resetsAt: null } });
    const current = failed(row);
    const { host, show, dispatch } = await render(current, [ready, codex]);
    expect(notice(host)).toBeTruthy();
    await act(async () => dispatch({ type: "connected", value: false }));
    expect(notice(host)).toBeNull();
    expect(host.querySelector("[data-usage-wait]")?.textContent).not.toContain("Retry");
    await act(async () => dispatch({ type: "connected", value: true }));
    expect(notice(host)).toBeTruthy();
    await act(async () => dispatch({ type: "pendingQueued", threadId: bot.threadId, queueId: "next", sendId: "queued", reason: "sync", text: "Follow up" }));
    expect(notice(host)).toBeNull();
    expect(host.querySelector("[data-usage-wait]")?.textContent).not.toContain("Retry");
    await act(async () => dispatch({ type: "consumePendingQueued", threadId: bot.threadId, queueId: "next" }));
    await show({ ...current, busy: true, activity: "working" });
    expect(notice(host)).toBeNull();
    await show(failed({ ...row, summarized: true }));
    expect(notice(host)).toBeNull();
    await show({ ...current, activeLeafId: "reply", messages: [...current.messages,
      { id: "reply", parentId: row.id, role: "bot", kind: "text", at: row.at + 1, text: "Done" }] });
    expect(notice(host)).toBeNull();
    expect(host.textContent).toContain("Done");
    expect(writes().filter(([url]) => /messages|interrupt|usage-wait/.test(String(url)))).toEqual([]);
  });

  it("retains a manual wait's instruction and never offers to change or retry a tracked wait", async () => {
    const wait = { id: "wait", ownerDeviceId: "here", weekly: false, resumesAt: null, cancelable: true };
    const make = (usageWait: NonNullable<Message["tool"]>["usageWait"]) =>
      failed(error("limit", { engineId: "claude", usageLimit: { resetsAt: null }, usageWait }));
    const { host, show } = await render(make({ ...wait, state: "manual" }), [ready, codex]);
    expect(notice(host)?.textContent).toContain("Send Continue");
    expect(notice(host)?.textContent).not.toMatch(/Choose model|Retry|Resumes/);
    expect(notice(host)?.querySelector("[data-all-usage]")).toBeTruthy();
    await dismiss(host);
    for (const state of ["waiting", "dispatching", "finished"] as const) {
      await show(make({ ...wait, state, scanning: state === "dispatching" }));
      expect(notice(host)).toBeNull();
      const card = host.querySelector("[data-orbit-transcript] [data-usage-wait]")!;
      expect(card.textContent).not.toMatch(/Choose model|Retry|Send Continue/);
      expect(card.querySelectorAll("button:not([data-all-usage])")).toHaveLength(state === "finished" ? 0 : 1);
    }
    await show(make({ ...wait, state: "finished", account: "Claude 2" }));
    const handoff = host.querySelector('[data-usage-wait][role="status"]')!;
    expect(handoff.textContent).toContain("Claude 2");
    expect(handoff.querySelector('[data-handoff-provider="claudeAgent"] svg')).toBeTruthy();
    expect(handoff.querySelector("button")).toBeNull();
    expect(notice(host)).toBeNull();
    expect(writes().filter(([url]) => /messages|interrupt|usage-wait/.test(String(url)))).toEqual([]);
  });

  it("offers the other model on the same account when the plan ends", async () => {
    const row = error("plan", { engineId: "claude", usageLimit: { resetsAt: null, planModel: true } });
    const models = { default: "claude-sonnet-5-6", options: [{ id: "claude-sonnet-5-6", label: "Sonnet" }] };
    const { host } = await render(failed(row), [{ ...ready, models }]);
    expect(notice(host)?.textContent).toContain("Choose model");
    expect(host.textContent).not.toContain("Retry");
  });

  it("offers Usage when no other AI is available and retires the bar at the reported reset", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const row = error("limit", { engineId: "claude", usageLimit: { resetsAt: Date.now() + 60_000 } });
    const { host, dispatch, ping } = await render(failed(row), [ready, { ...codex, snapshot: { state: "unavailable" } }]);
    expect(notice(host)?.querySelector("[data-all-usage]")).toBeTruthy();
    expect(notice(host)?.textContent).not.toMatch(/Try with|Choose model/);
    await act(async () => dispatch({ type: "instances", instances: [ready, { ...codex, snapshot: base.snapshot }] }));
    expect(notice(host)?.textContent).not.toMatch(/Try with|Choose model/);
    await act(async () => dispatch({ type: "instances", instances: [ready, codex] }));
    expect(notice(host)?.textContent).toContain("Choose model");
    await act(async () => {
      vi.advanceTimersByTime(30_000);
      ping();
      vi.advanceTimersByTime(30_000);
    });
    expect(notice(host)).toBeNull();
    expect(host.textContent).toContain("Retry");
    expect(writes().filter(([url]) => /messages|interrupt|usage-wait/.test(String(url)))).toEqual([]);
  });
});

describe("ChatView sign-in card follows the account the bot runs on", () => {
  it.each([true, false])("keeps the cloud sign-in card off a configured provider (loopback %s)", async (loopback) => {
    const model = "llamacpp::qwen";
    const codex = { ...base, instanceId: "codex", driverKind: "codex",
      models: { default: model, options: [], providerLoopback: { llamacpp: loopback } } };
    const { host } = await render({ ...bot, messages: [], modelSelection: { mode: "automatic", instanceId: "codex", model } }, [codex]);
    expect(host.querySelector("[data-sign-in-card]")).toBeNull();
  });

  it.each([false, true])("uses Main's sign-in for a protected Codex provider (authenticated %s)", async (authenticated) => {
    const model = "llamacpp::qwen";
    const codex = { ...base, instanceId: "codex", driverKind: "codex", displayName: "Codex",
      snapshot: { ...base.snapshot, authenticated: !authenticated },
      models: { default: model, options: [], providerLoopback: { llamacpp: false } } };
    const routed = { ...codex, instanceId: "acct_main", accountOf: "codex", accountMain: true,
      snapshot: { ...base.snapshot, authenticated },
      models: { ...codex.models, openAIAuthProviders: ["llamacpp"] } };
    const { host } = await render({ ...bot, messages: [], modelSelection: { mode: "automatic", instanceId: "codex", model } }, [codex, routed]);
    expect(!!host.querySelector("[data-sign-in-card] [data-sign-in]")).toBe(!authenticated);
  });

  it("hides the card when the base profile is signed out but Main is signed in", async () => {
    const { host } = await render(bot, [base, main]);
    expect(host.textContent).not.toContain(SIGN_IN);
  });

  it("hides the card when only spare accounts are signed out", async () => {
    const spare = (instanceId: string, authenticated: boolean): InstanceInfo => ({ ...main, instanceId, accountMain: false, snapshot: { state: "available", authenticated, authChecked: true } });
    const { host } = await render(bot, [base, spare("acct_getwinkdev", true), spare("acct_spare_out", false), main]);
    expect(host.textContent).not.toContain(SIGN_IN);
  });

  it("hides the card while the bot is mid-turn", async () => {
    const { host } = await render({ ...bot, busy: true, activity: "working" }, [base]);
    expect(host.textContent).not.toContain(SIGN_IN);
  });

  it("shows the card when Main itself is signed out", async () => {
    const { host } = await render(bot, [{ ...base, snapshot: { ...main.snapshot } }, { ...main, snapshot: { state: "available", authenticated: false, authChecked: true } }]);
    expect(host.textContent).toContain(SIGN_IN);
  });

  it("shows the card for a signed-out engine with no accounts", async () => {
    const { host } = await render(bot, [base]);
    expect(host.textContent).toContain(SIGN_IN);
  });
});

describe("ChatView Gemini key card", () => {
  it("shows one key card when the chat already asks for the key", async () => {
    const host = await renderKeyMode(false);
    expect(host.querySelectorAll("[data-get-key]")).toHaveLength(1);
    expect(host.querySelector("[data-gemini-key]")).toBeNull();
  });

  it("answers a refused key with a plain line and the one key card, not a Google sign-in", async () => {
    const refused: Bot = { ...keyBot(true), messages: [...keyBot(true).messages, {
      id: "refused", at: Date.UTC(2026, 10, 17, 8), role: "bot", kind: "activity",
      tool: { name: "error: Google did not accept the saved Gemini API key.", ok: false, signIn: true },
    }] };
    const view = await render(refused, [agy]);
    await act(async () => view.dispatch({ type: "configStatus", config: { gemini: { configured: true, chatAuth: "key" } } as never }));
    expect(view.host.textContent).toContain("Google didn't accept the saved Gemini key. You can paste a new key in Settings > Connections.");
    expect(view.host.querySelector("[data-sign-in-card]")).toBeNull();
    expect(view.host.querySelectorAll("[data-get-key]")).toHaveLength(1);
    expect(view.host.querySelector("[data-gemini-key] [data-get-key]")).not.toBeNull();
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/api/instances?refresh=1"))).toBe(true);
  });

  it.each<[string, Message[], boolean]>([
    ["reruns the question", [], true],
    ["leaves an older question alone after an alarm", [{ id: "alarm", at: Date.UTC(2026, 10, 17, 7, 30), role: "bot", kind: "routine.run",
      routineRun: { runId: "run", routineId: "oven", routineName: "Oven", status: "failed", startedAt: Date.UTC(2026, 10, 17, 7, 30) } }], false],
  ])("docks the key form after a restart while the chat's last line is the refused key, and %s", async (_label, alarm, reruns) => {
    const refused: Bot = { ...keyBot(true), messages: [...keyBot(true).messages, ...alarm, {
      id: "refused", at: Date.UTC(2026, 10, 17, 8), role: "bot", kind: "activity", turnStart: alarm.length ? "alarm" : "typed",
      tool: { name: "error: Google did not accept the saved Gemini API key.", ok: false, signIn: true },
    }] };
    // a fresh instance after restart reads the saved key as signed in
    const fresh: InstanceInfo = { ...agy, snapshot: { state: "available", authenticated: true, authChecked: true } };
    // The check this chat starts on open ends (engine probes are time-limited); one that never ends would hold Save's own check behind it.
    const opened = vi.fn(async (url: RequestInfo | URL) => String(url).startsWith("/api/instances") ? Response.json({ instances: [fresh] }) : new Promise<Response>(() => {}));
    const view = await render(refused, [fresh], opened);
    await act(async () => view.dispatch({ type: "configStatus", config: { gemini: { configured: true, chatAuth: "key" } } as never }));
    expect(view.host.querySelectorAll("[data-gemini-key]")).toHaveLength(1);
    expect(view.host.querySelector("[data-sign-in-card]")).toBeNull();

    const status = { gemini: { configured: true, chatAuth: "key" } };
    const fetch = vi.fn(async (url: string, init?: RequestInit) => Response.json(url.includes("/api/credentials") ? { saved: true, config: status }
      : url.includes("/api/instances") ? { instances: [{ ...agy, snapshot: { state: "available", authenticated: true, authChecked: true } }] } : init?.method === "PUT" ? status : {}));
    vi.stubGlobal("fetch", fetch);
    const input = view.host.querySelector<HTMLInputElement>("[data-gemini-key] input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "fake-new-key");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const press = vi.spyOn(stats, "trackButton");
    await act(async () => [...view.host.querySelectorAll<HTMLButtonElement>("[data-gemini-key] button")].find((button) => /Save/.test(button.textContent!))!.click());
    expect(fetch.mock.calls.some(([url, init]) => String(url).endsWith("/api/bots/a/messages/q/edit") && init?.body === JSON.stringify({ text: "Hi" }))).toBe(reruns);
    // The key card's Save automatically reruns the question. Nobody clicked Retry.
    expect(press.mock.calls.map(([name]) => name)).not.toContain("retry");
  });

  it("docks the key card once the chat's own card is closed", async () => {
    const host = await renderKeyMode(true);
    expect(host.querySelectorAll("[data-get-key]")).toHaveLength(1);
    expect(host.querySelector("[data-gemini-key] [data-get-key]")).not.toBeNull();
  });

  it("docks the key card when the key was asked again and the newer box was dismissed", async () => {
    const asked = keyBot(true);
    const newer = asked.messages.at(-1)!;
    const older = { ...newer, id: "key-older", at: newer.at - 1, secret: { ...newer.secret!, dismissed: undefined, retired: true } };
    const view = await render({ ...asked, messages: [...asked.messages.slice(0, -1), older, newer] }, [agy]);
    await act(async () => view.dispatch({ type: "configStatus", config: { gemini: { configured: false, chatAuth: "key" } } as never }));
    expect(view.host.querySelectorAll("[data-get-key]")).toHaveLength(1);
    expect(view.host.querySelector("[data-gemini-key] [data-get-key]")).not.toBeNull();
  });
});

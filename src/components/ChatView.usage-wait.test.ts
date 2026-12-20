// @vitest-environment happy-dom
import { act, createElement, useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { I18nProvider, translate, type LocaleId } from "@/lib/i18n";
import { localizeServerLine } from "@/lib/activity-runs";
import { arrivalChatForFrame } from "@/lib/arrival-glow";
import { StoreProvider, useStoreDispatch, type Bot, type InstanceInfo, type Message } from "@/state/store";
import { chatUsageLimit } from "../../server/drivers/rate-limits";
import type { UsageWaitView } from "../../server/limit-wait-store";
import { ChatView, ErrorRow } from "./ChatView";
import { RoomToolChip } from "./GroupView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); });
const resumesAt = Date.parse("2026-10-30T03:40:00Z");
const base: UsageWaitView = { id: "wait", ownerDeviceId: "pc-a", state: "waiting", resumesAt, weekly: false, cancelable: true };

it("L6: the Korean weekly line says the limit is still reached", () => {
  expect(translate("ko", "chat.usageWaitWeekly", { time: "금 3:40" })).toContain("아직");
});

async function mount(
  locale: LocaleId,
  view?: UsageWaitView,
  onRetry?: () => void,
  { model, message = "Provider detail", reset = Date.now() + 60 * 60_000, usageLimit = { resetsAt: reset, model } }: {
    model?: boolean; message?: string; reset?: number | null; usageLimit?: NonNullable<Message["tool"]>["usageLimit"];
  } = {},
  limited = true,
  extra?: { driverKind?: string; setupInstance?: InstanceInfo; otherPc?: { name?: string } },
) {
  localStorage.setItem("omb-locale", locale);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const render = async (usageWait?: UsageWaitView, override = extra) => act(async () => root.render(createElement(I18nProvider, null,
    createElement(ErrorRow, { botId: "bot", message, usageLimit: limited ? usageLimit : undefined, usageWait, onRetry, ...override }))));
  await render(view);
  return { host, render, reset: usageLimit.resetsAt, close: async () => { await act(async () => root.unmount()); host.remove(); } };
}

const actions = (host: HTMLElement) => host.querySelectorAll<HTMLButtonElement>("button:not([data-all-usage])");

const linked = "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 10th, 2026 7:12 PM.";

it.each(["manual", "finished"] as const)("an English %s card drops wrapped and bare links before clipping the reset", async state => {
  const message = linked.replace("/settings/usage", "/settings/usage?next=" + "a".repeat(280)) + " See www.example.com.";
  const view = await mount("en", { ...base, state }, undefined, { message });
  try {
    expect(view.host.querySelector("[data-engine-details-body]")?.textContent)
      .toBe("You’ve hit your usage limit. Upgrade to Pro, visit to purchase more credits or try again at Dec 10th, 2026 7:12 PM. See.");
    expect(view.host.textContent).not.toMatch(/https?:\/\/|www\./);
  } finally { await view.close(); }
});

it.each([undefined, "manual", "finished", "dispatching", "waiting"] as const)("a Korean card keeps the dated reset separate from the weekly check (%s)", async state => {
  vi.setSystemTime(new Date(2026, 11, 7, 9));
  const weekly = Date.now() + 4 * 86400_000;
  const view = await mount("ko", state && { ...base, state, weekly: true, resumesAt: weekly }, undefined,
    { message: linked, reset: weekly }, true, { driverKind: "codex" });
  const time = new Intl.DateTimeFormat("ko", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(2026, 11, 10, 19, 12));
  try {
    expect(view.host.querySelector("[data-engine-details-body]")?.textContent).toContain(`${time} 초기화`);
    if (!state) expect(view.host.textContent).toContain(translate("ko", "limitNotice.planBack", { engine: "Codex", time }));
    if (state === "waiting") {
      const check = new Intl.DateTimeFormat("ko", { hour: "numeric", minute: "2-digit", weekday: "short" }).format(weekly);
      expect(view.host.textContent).toContain(translate("ko", "chat.usageWaitWeekly", { time: check }));
    }
  } finally { await view.close(); }
});

it.each([null, -1, 1, 72])("a finished Korean card keeps the dated reset after Cancel with a saved offset of %s hours", async hours => {
  vi.setSystemTime(new Date(2026, 11, 7, 9));
  const reset = hours == null ? null : Date.now() + hours * 3600_000;
  const view = await mount("ko", { ...base, state: "finished", resumesAt: Date.now() + 30_000 }, undefined, { message: linked, reset });
  try {
    const time = new Intl.DateTimeFormat("ko", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(2026, 11, 10, 19, 12));
    expect(view.host.querySelector("[data-engine-details-body]")?.textContent).toBe(`${translate("ko", "chat.usageLimit")} · ${time} 초기화`);
    expect(view.host.textContent).not.toContain("9:00");
  } finally { await view.close(); }
});

it("keeps the model and its own reset in Korean limit details", async () => {
  vi.setSystemTime(new Date(2026, 11, 7, 9));
  const message = "You've reached your Fable limit. Manage credits at https://claude.ai/settings/usage?from=cc_cli_limit_message, to continue.";
  const view = await mount("ko", base, undefined, { message, reset: new Date(2026, 11, 10, 19, 12).getTime(), model: true });
  try {
    expect(view.host.textContent).toContain("Fable");
    expect(view.host.textContent).toContain("7:12");
    expect(view.host.textContent).not.toContain("https:");
  } finally { await view.close(); }
});

it.each(["ko", "en"] as const)("shows the saved weekly reset in local time on both finished and untracked rows (%s)", async (locale) => {
  vi.setSystemTime(new Date("2026-12-13T08:00:00Z"));
  const reset = Date.parse("2026-12-14T08:00:00Z");
  const foreign = Intl.DateTimeFormat().resolvedOptions().timeZone === "America/Los_Angeles"
    ? "Dec 14, 5pm (Asia/Seoul)" : "Dec 14, 12am (America/Los_Angeles)";
  const raw = `You've hit your weekly limit · resets ${foreign}`;
  const view = await mount(locale, { ...base, state: "finished", weekly: true }, undefined, { message: raw, reset });
  const time = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(reset);
  const expected = locale === "ko" ? `주간 한도에 도달했어요 · ${time} 초기화` : `You've hit your weekly limit · resets ${time}`;
  try {
    const reason = () => view.host.querySelector("[data-engine-details-body]")?.textContent;
    expect(reason()).toBe(expected);
    await view.render(undefined);
    expect(reason()).toBe(expected);
    expect(view.host.textContent).not.toContain(foreign);
  } finally { await view.close(); }
});

it.each(["ko", "en"] as const)("keeps the session reset separate from the later weekly retry (%s)", async (locale) => {
  vi.setSystemTime(new Date("2027-01-01T05:00:00Z"));
  const session = Date.now() + 3600_000;
  const weekly = Date.now() + 75 * 3600_000;
  const foreign = Intl.DateTimeFormat().resolvedOptions().timeZone === "America/Los_Angeles"
    ? "3pm (Asia/Seoul)" : "10pm (America/Los_Angeles)";
  const suffix = "(error type rate_limit, HTTP 429)";
  const limit = chatUsageLimit("claude", `You've hit your session limit · resets ${foreign} ${suffix}`, [
    { id: "five_hour", usedPercent: 100, resetsAt: session },
    { id: "seven_day", usedPercent: 100, resetsAt: weekly },
  ])!;
  expect(limit.usageLimit.resetsAt).toBe(weekly);
  const view = await mount(locale, { ...base, weekly: true, resumesAt: weekly }, undefined, limit);
  const time = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(session);
  try {
    expect(view.host.querySelector("[data-engine-details-body]")?.textContent).toBe(locale === "ko"
      ? `5시간 한도에 도달했어요 · ${time} 초기화` : `You've hit your session limit · resets ${time} ${suffix}`);
    await view.render(undefined);
    expect(view.host.textContent).toContain(translate(locale, "limitNotice.planBack", { engine: translate(locale, "limitNotice.thisAi"), time }));
  } finally { await view.close(); }
});

it("shows a Korean weekly reset reported only as a zoned date in the message", async () => {
  vi.setSystemTime(new Date("2027-01-01T05:00:00Z"));
  const limit = chatUsageLimit("claude", "You've hit your weekly limit · resets Jan 4, 12am (America/Los_Angeles)")!;
  expect(limit.usageLimit.resetsAt).toBeNull();
  const view = await mount("ko", undefined, undefined, limit);
  const time = new Intl.DateTimeFormat("ko", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(Date.UTC(2027, 0, 4, 8));
  try {
    expect(view.host.querySelector("[data-engine-details-body]")?.textContent).toBe(`주간 한도에 도달했어요 · ${time} 초기화`);
  } finally { await view.close(); }
});

it("leaves an already local English reset and surrounding details intact", async () => {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const message = `You've hit your session limit · resets 3am (${zone}) (HTTP 429)`;
  const view = await mount("en", base, undefined, { message });
  try {
    expect(view.host.querySelector("[data-engine-details-body]")?.textContent).toBe(message);
  } finally { await view.close(); }
});

it("keeps unknown Korean limits local without inventing a reset or promising a retry", async () => {
  const view = await mount("ko", { ...base, state: "finished", resumesAt: null }, undefined, { message: "Plan spent", reset: null });
  try {
    expect(view.host.querySelector("[data-engine-details-body]")?.textContent).toBe(translate("ko", "chat.usageLimit"));
  } finally { await view.close(); }
});

it.each(["en", "ko"] as const)("renders every usage wait line in %s without duplicate rows", async (locale) => {
  const view = await mount(locale, base);
  const time = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(resumesAt);
  try {
    expect(view.host.textContent).toContain(translate(locale, "chat.usageWaitAt", { time }));
    expect(actions(view.host)).toHaveLength(1);
    expect(actions(view.host)[0].textContent).toBe(translate(locale, "chat.cancelQueuedAction"));
    await view.render({ ...base, resumesAt: null });
    expect(view.host.textContent).toContain(translate(locale, "chat.usageWaitUnknown"));
    expect(view.host.textContent).not.toContain(translate(locale, "chat.usageWaitAt", { time }));
    const weeklyTime = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", weekday: "short" }).format(resumesAt);
    await view.render({ ...base, weekly: true });
    expect(view.host.textContent).toContain(translate(locale, "chat.usageWaitWeekly", { time: weeklyTime }));
    expect(actions(view.host)).toHaveLength(1);
    await view.render({ ...base, state: "manual" });
    expect(view.host.textContent).toContain(translate(locale, "chat.usageWaitManual"));
    expect(actions(view.host)).toHaveLength(0);
    expect(view.host.querySelector("[data-engine-details]")).toBeNull();
    expect(view.host.querySelector("[data-engine-details-body]")?.textContent).toContain(locale === "en" ? "Provider detail" : "초기화");
    expect(view.host.textContent?.match(/Provider detail/g) ?? []).toHaveLength(locale === "en" ? 1 : 0);
  } finally { await view.close(); }
});

it.each(["en", "ko"] as const)("M1: only a live manual wait asks for Continue in %s", async (locale) => {
  const view = await mount(locale, { ...base, state: "manual" });
  try {
    expect(view.host.textContent).toContain(translate(locale, "chat.usageWaitManual"));
    for (const state of ["dispatching", "finished"] as const) {
      await view.render({ ...base, state });
      expect(view.host.textContent).not.toContain(translate(locale, "chat.usageWaitManual"));
      expect(view.host.textContent).not.toContain("Resumes at");
      expect(actions(view.host)).toHaveLength(0);
    }
  } finally { await view.close(); }
});

it.each(["en", "ko"] as const)("M5: untracked and ACP limits retain their reset and Retry in %s", async (locale) => {
  const retry = vi.fn(); const view = await mount(locale, undefined, retry);
  try {
    const time = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(view.reset!);
    expect(view.host.textContent).toContain(translate(locale, "limitNotice.planBack", { engine: translate(locale, "limitNotice.thisAi"), time }));
    expect(view.host.textContent).toContain(translate(locale, "limitNotice.switchUntil"));
    expect(view.host.textContent).not.toContain(translate(locale, "chat.usageWaitManual"));
    await act(async () => view.host.querySelector<HTMLButtonElement>("button")!.click());
    expect(retry).toHaveBeenCalledTimes(1);
  } finally { await view.close(); }
});

it.each([["en", false], ["en", true], ["ko", false], ["ko", true]] as const)("a per-model cap gets its own body in %s (model %s)", async (locale, model) => {
  const view = await mount(locale, undefined, undefined, { model });
  try {
    const [shown, hidden] = model ? ["chat.usageLimitModelBody", "limitNotice.switchUntil"] as const : ["limitNotice.switchUntil", "chat.usageLimitModelBody"] as const;
    expect(view.host.textContent).toContain(translate(locale, shown));
    expect(view.host.textContent).not.toContain(translate(locale, hidden));
  } finally { await view.close(); }
});

it("Cancel calls the scoped route and a foreign owner's projection stays read-only", async () => {
  const fetch = vi.fn(async () => Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetch);
  const view = await mount("en", base);
  try {
    expect(actions(view.host)).toHaveLength(1);
    await act(async () => actions(view.host)[0].click());
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith("/api/bots/bot/usage-wait/wait/cancel", expect.objectContaining({ method: "POST" }));
    await view.render({ ...base, cancelable: false });
    expect(view.host.textContent).toContain("Resumes at");
    expect(view.host.textContent).not.toContain(translate("en", "chat.cancelQueuedAction"));
    expect(actions(view.host)).toHaveLength(0);
  } finally { await view.close(); }
});

it("says where a refused chat goes on, and shows the provider's words when it stays", async () => {
  const view = await mount("en", { ...base, state: "dispatching", account: "Claude 2" }, undefined, undefined, false);
  try {
    expect(view.host.textContent).toBe("Continuing with the Claude 2 account.");
    await view.render();
    expect(view.host.textContent).toContain("Provider detail");
    expect(view.host.querySelector("[data-usage-wait]")).toBeNull();
  } finally { await view.close(); }
});

it("fades the wait card in as it arrives", async () => {
  const view = await mount("en", base);
  try {
    expect(view.host.querySelector("[data-usage-wait]")!.parentElement!.classList.contains("animate-fade-in")).toBe(true);
  } finally { await view.close(); }
});

it.each(["en", "ko"] as const)("keeps scans cancellable and shows only the account line after dispatch (%s)", async locale => {
  const view = await mount(locale, { ...base, state: "dispatching", scanning: true });
  try {
    expect(actions(view.host)).toHaveLength(1);
    for (const state of ["dispatching", "finished"] as const) {
      await view.render({ ...base, state, account: "Claude 2" });
      expect(view.host.textContent).toBe(locale === "en" ? "Continuing with the Claude 2 account." : "Claude 2 계정으로 이어갈게요.");
      expect(view.host.querySelector('button, svg:not([aria-hidden="true"])')).toBeNull();
    }
  } finally { await view.close(); }
});

it.each(["en", "ko"] as const)("renders the continuation notice as a centered hairline status pill highlighting only the account (%s)", async (locale) => {
  const view = await mount(locale, { ...base, state: "finished", account: "Claude 2" }, undefined, undefined, true, { driverKind: "claudeAgent" });
  try {
    const notice = view.host.querySelector<HTMLElement>("[data-usage-wait]");
    expect(notice).not.toBeNull();
    expect(notice!.getAttribute("role")).toBe("status");
    expect(notice!.className).toContain("flex");
    expect(notice!.className).toContain("items-center");
    expect(notice!.className).toContain("gap-2");
    expect(notice!.className).toContain("py-0.5");
    expect(notice!.className).toContain("text-[12px]");
    expect(notice!.className).toContain("leading-4");
    expect(notice!.className).toContain("text-ink-secondary");
    expect(notice!.querySelector('[data-usage-wait-rule="left"]')?.getAttribute("aria-hidden")).toBe("true");
    expect(notice!.querySelector('[data-usage-wait-rule="right"]')?.getAttribute("aria-hidden")).toBe("true");
    const pill = notice!.children[1];
    expect(pill).toBeTruthy();
    expect(pill.className).toContain("rounded-full");
    expect(pill.className).toContain("border");
    expect(pill.className).toContain("border-hairline/");
    expect(pill.className).toContain("bg-app");
    expect(pill.className).toContain("px-3");
    expect(pill.className).toContain("py-1");
    const emphasized = notice!.querySelectorAll("strong, .text-ink");
    expect(emphasized).toHaveLength(1);
    expect(emphasized[0].textContent).toBe("Claude 2");
    expect(emphasized[0].classList.contains("font-medium")).toBe(true);
    expect(emphasized[0].classList.contains("text-ink")).toBe(true);
    expect(notice!.textContent).toBe(locale === "en" ? "Continuing with the Claude 2 account." : "Claude 2 계정으로 이어갈게요.");
    expect(view.host.querySelector('button, svg:not([aria-hidden="true"])')).toBeNull();
  } finally { await view.close(); }
});

it.each(["claudeAgent", "codex", "antigravityAgent", "geminiAgent", "grok", "grokAgent", "museAgent"] as const)(
  "renders a decorative provider mark for %s",
  async (driverKind) => {
    const view = await mount("en", { ...base, state: "finished", account: "Claude 2" }, undefined, undefined, true, { driverKind });
    try {
      const icon = view.host.querySelector<HTMLElement>("[data-usage-wait] [data-handoff-provider]");
      expect(icon).not.toBeNull();
      expect(icon!.getAttribute("data-handoff-provider")).toBe(driverKind);
      expect(icon!.getAttribute("aria-hidden")).toBe("true");
      expect(icon!.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
      expect(view.host.querySelector('button, svg:not([aria-hidden="true"])')).toBeNull();
    } finally { await view.close(); }
  },
);

it("omits the provider mark when driverKind is absent and keeps literal braces safe", async () => {
  const view = await mount("en", { ...base, state: "finished", account: "Team {account}" }, undefined, undefined, false);
  try {
    expect(view.host.querySelector("[data-handoff-provider]")).toBeNull();
    expect(view.host.querySelector("button, svg")).toBeNull();
    expect(view.host.querySelector("[data-usage-wait]")?.getAttribute("role")).toBe("status");
    expect(view.host.querySelector("strong")?.textContent).toBe("Team {account}");
    expect(view.host.textContent).toBe("Continuing with the Team {account} account.");
  } finally { await view.close(); }
});

it("resolves driverKind in ChatView and GroupView with instanceId and setupInstance fallbacks", async () => {
  vi.stubGlobal("EventSource", class { close() {} });
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const claudeInstance: InstanceInfo = {
    instanceId: "acct-claude-2",
    driverKind: "claudeAgent",
    displayName: "Claude",
    snapshot: { state: "available", authenticated: true },
    models: { default: "opus", options: [{ id: "opus", label: "Opus" }] },
    capabilities: { rateLimits: false },
  };
  const missingCliCodex: InstanceInfo = {
    ...claudeInstance,
    instanceId: "codex-cli",
    driverKind: "codex",
    displayName: "Codex",
    snapshot: { state: "unavailable", authenticated: false },
  };
  const makeMsg = (id: string, account: string, instanceId?: string): Message => ({
    id,
    at: resumesAt,
    role: "bot",
    kind: "activity",
    turnModel: instanceId ? { instanceId, model: "opus" } : undefined,
    tool: { name: "error: Plan spent", ok: false, usageLimit: { resetsAt: null }, usageWait: { ...base, state: "finished", account } },
  });
  const bot: Bot = {
    id: "bot-1", threadId: "thread-1", name: "Wink", title: "", description: "", color: "blue",
    notifications: false, unread: false, busy: false, cwd: "/repo",
    modelSelection: { instanceId: "acct-claude-2", model: "opus" },
    messages: [makeMsg("m-chat", "Claude 2", "acct-claude-2")],
  };
  function Seed({ children }: { children: ReactNode }) {
    const dispatch = useStoreDispatch();
    useEffect(() => { dispatch({ type: "instances", instances: [claudeInstance] }); }, [dispatch]);
    return createElement("div", null, children);
  }
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(Seed, null,
      createElement("div", { "data-case": "chat" }, createElement(ChatView, { bot })),
      createElement("div", { "data-case": "group-resolved" }, createElement(RoomToolChip, { message: makeMsg("m-g1", "Claude 2", "acct-claude-2") })),
      createElement("div", { "data-case": "group-fallback" }, createElement(RoomToolChip, { message: makeMsg("m-g2", "Codex 1", "codex") })),
      createElement("div", { "data-case": "group-none" }, createElement(RoomToolChip, { message: makeMsg("m-g3", "Other") })),
      createElement("div", { "data-case": "group-limit" }, createElement(RoomToolChip, { message: {
        ...makeMsg("m-g4", "Other", "codex"), tool: { name: "error: Plan spent", engineId: "acct-claude-2", usageLimit: { resetsAt: null } },
      } })),
      createElement("div", { "data-case": "setup-fallback" }, createElement(ErrorRow, {
        botId: "bot-1", message: "Plan spent", setupInstance: missingCliCodex, usageWait: { ...base, state: "finished", account: "Codex 2" },
      })),
    )))));
    expect(host.querySelector('[data-case="chat"] [data-usage-wait] [data-handoff-provider]')?.getAttribute("data-handoff-provider")).toBe("claudeAgent");
    expect(host.querySelector('[data-case="group-resolved"] [data-usage-wait] [data-handoff-provider]')?.getAttribute("data-handoff-provider")).toBe("claudeAgent");
    expect(host.querySelector('[data-case="group-fallback"] [data-usage-wait] [data-handoff-provider]')?.getAttribute("data-handoff-provider")).toBe("codex");
    expect(host.querySelector('[data-case="group-none"] [data-usage-wait] [data-handoff-provider]')).toBeNull();
    expect(host.querySelector('[data-case="group-limit"] [data-usage-wait]')?.textContent).toContain("Claude's plan");
    expect(host.querySelector('[data-case="setup-fallback"] [data-usage-wait] [data-handoff-provider]')?.getAttribute("data-handoff-provider")).toBe("codex");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it.each(["en", "ko"] as const)("renders a Gemini free-tier daily quota limit with comeback time and localizes the key move in %s", async (locale) => {
  localStorage.setItem("omb-locale", locale);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const resetsAt = Date.now() + 79_593_000;
  const raw = "agent executor error: generating and executing: Error 429, Message: You exceeded your current quota, please check your plan and billing details. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 20, model: gemini-4-hydrogen";
  try {
    await act(async () => root.render(createElement(I18nProvider, null,
      createElement(ErrorRow, { botId: "bot", botName: "Nova", message: raw, usageLimit: { resetsAt }, driverKind: "antigravityAgent" }))));
    const time = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(resetsAt);
    expect(host.textContent).toContain(translate(locale, "chat.usageLimit"));
    expect(host.textContent).toContain(translate(locale, "limitNotice.planBack", { engine: "Gemini", time }));
    expect(host.textContent).toContain(translate(locale, "limitNotice.switchUntil"));
    expect(host.textContent).not.toContain(translate(locale, "errors.unfinished", { bot: "Nova" }));
    expect(localizeServerLine("This model doesn't run on a Gemini API key, so this bot moved to Gemini 4 Hydrogen (Medium)", (key, vars) => translate(locale, key, vars)))
      .toBe(translate(locale, "chat.geminiKeyModelMoved"));
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

const otherPcRows: Array<[string, UsageWaitView | undefined]> = [
  ["account move", { ...base, state: "finished", resumesAt: null, account: "Claude 2" }],
  ["nickname", { ...base, state: "finished", resumesAt: null, account: "작업실" }],
  ["sign-in email", { ...base, state: "finished", resumesAt: null, account: "person@example.com" }],
  ["plan used up", undefined],
  ["waiting", base],
  ["used up until Continue", { ...base, state: "manual" }],
];

it.each(["en", "ko"] as const)("names the other PC in front of today's words on every usage row (%s)", async (locale) => {
  vi.setSystemTime(new Date("2026-10-30T01:00:00Z"));
  const [named, unnamed] = locale === "en" ? ["On Desk PC: ", "On your other PC: "] : ["Desk PC에서: ", "다른 PC에서: "];
  for (const [, view] of otherPcRows) {
    const here = await mount(locale, view, undefined, {}, true, { driverKind: "claudeAgent" });
    const today = here.host.textContent;
    if (view?.account) expect(here.host.querySelector("strong")?.textContent).toBe(view.account);
    const buttons = actions(here.host).length;
    await here.close();
    for (const [prefix, otherPc] of [[named, { name: "Desk PC" }], [unnamed, {}]] as const) {
      const there = await mount(locale, view, undefined, {}, true, { driverKind: "claudeAgent", otherPc });
      try {
        expect(there.host.textContent).toBe(prefix + today);
        expect(actions(there.host)).toHaveLength(buttons);
      } finally { await there.close(); }
    }
  }
});

it("names the other PC in a 1:1 chat and in a group", async () => {
  vi.stubGlobal("EventSource", class { close() {} });
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const row = (id: string): Message => ({ id, at: resumesAt, role: "bot", kind: "activity",
    tool: { name: "error: Plan spent", ok: false, usageLimit: { resetsAt: null }, usageWait: { ...base, state: "finished", account: "Claude 2" }, otherPc: { name: "Desk PC" } } });
  const bot: Bot = { id: "bot-1", threadId: "thread-1", name: "Wink", title: "", description: "", color: "blue", notifications: false, unread: false, busy: false, cwd: "/repo",
    modelSelection: { instanceId: "claude", model: "opus" }, messages: [row("m-chat")] };
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null,
      createElement("div", { "data-case": "chat" }, createElement(ChatView, { bot })),
      createElement("div", { "data-case": "group" }, createElement(RoomToolChip, { message: row("m-group") }))))));
    for (const chat of ["chat", "group"]) {
      expect(host.querySelector(`[data-case="${chat}"] [data-usage-wait]`)?.textContent).toBe("On Desk PC: Continuing with the Claude 2 account.");
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
it("keeps another PC's usage row quiet in the chat list, live or synced", () => {
  const row: Message = { id: "m", at: 1, role: "bot", kind: "activity", tool: { name: "error: Plan spent", ok: false, usageLimit: { resetsAt: null, ownerDeviceId: "pc-a" }, usageWait: { ...base, state: "finished", account: "Claude 2" }, otherPc: { name: "Desk PC" } } };
  const chats = { hydrated: true, selectedId: "other", bots: [{ id: "bot", threadId: "thread" }], groups: [] };
  expect(arrivalChatForFrame({ threadId: "thread", message: row }, chats)).toBeNull();
  expect(arrivalChatForFrame({ threadId: "thread", imported: true, message: row }, chats)).toBeNull();
});

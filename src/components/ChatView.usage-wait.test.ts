// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { I18nProvider, translate, type LocaleId } from "@/lib/i18n";
import type { Message } from "@/state/store";
import { chatUsageLimit } from "../../server/drivers/rate-limits";
import type { UsageWaitView } from "../../server/limit-wait-store";
import { ErrorRow } from "./ChatView";
import { usageLimitReset } from "@/lib/usage";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); });
const resumesAt = Date.parse("2026-10-30T03:40:00Z");
const base: UsageWaitView = { id: "wait", ownerDeviceId: "pc-a", state: "waiting", resumesAt, weekly: false, cancelable: true };

it("L6: the Korean weekly line says the limit is still reached", () => {
  expect(translate("ko", "chat.usageWaitWeekly", { time: "금 3:40" })).toContain("아직");
});

async function mount(locale: LocaleId, view?: UsageWaitView, onRetry?: () => void, {
  identities, model, message = "Provider detail", reset = Date.now() + 60 * 60_000, usageLimit = { resetsAt: reset, model },
}: { identities?: string[]; model?: boolean; message?: string; reset?: number | null; usageLimit?: NonNullable<Message["tool"]>["usageLimit"] } = {}) {
  localStorage.setItem("omb-locale", locale);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const render = async (usageWait?: UsageWaitView) => act(async () => root.render(createElement(I18nProvider, null,
    createElement(ErrorRow, { botId: "bot", identities, message, usageLimit, usageWait, onRetry }))));
  await render(view);
  return { host, render, reset: usageLimit.resetsAt, close: async () => { await act(async () => root.unmount()); host.remove(); } };
}

const actions = (host: HTMLElement) => host.querySelectorAll<HTMLButtonElement>("button:not([data-all-usage])");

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
    const countdown = usageLimitReset(session)!;
    expect(view.host.textContent).toContain(translate(locale, countdown.key, countdown.vars));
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

it.each(["ko", "en"] as const)("uses the raw date before scrubbing identities (%s)", async (locale) => {
  vi.setSystemTime(new Date("2027-01-01T05:00:00Z"));
  const message = "Jan@example.com: You've hit your weekly limit · resets Jan 4, 12am (America/Los_Angeles)";
  const view = await mount(locale, undefined, undefined, { message, identities: ["jan@example.com"], reset: null });
  try {
    const reason = view.host.querySelector("[data-engine-details-body]")?.textContent;
    expect(reason).not.toContain("example.com");
    const clock = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    if (locale === "ko" || clock.resolvedOptions().timeZone !== "America/Los_Angeles") {
      expect(reason).toContain(clock.format(Date.UTC(2027, 0, 4, 8)));
    }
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
    const reset = usageLimitReset(view.reset)!;
    expect(view.host.textContent).toContain(translate(locale, "chat.usageLimitBody"));
    expect(view.host.textContent).toContain(translate(locale, reset.key, reset.vars));
    expect(view.host.textContent).not.toContain(translate(locale, "chat.usageWaitManual"));
    await act(async () => view.host.querySelector<HTMLButtonElement>("button")!.click());
    expect(retry).toHaveBeenCalledTimes(1);
  } finally { await view.close(); }
});

it.each([["en", false], ["en", true], ["ko", false], ["ko", true]] as const)("a per-model cap gets its own body in %s (model %s)", async (locale, model) => {
  const view = await mount(locale, undefined, undefined, { model });
  try {
    const [shown, hidden] = model ? ["chat.usageLimitModelBody", "chat.usageLimitBody"] as const : ["chat.usageLimitBody", "chat.usageLimitModelBody"] as const;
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

it("fades the wait card in as it arrives", async () => {
  const view = await mount("en", base);
  try {
    expect(view.host.querySelector("[data-usage-wait]")!.parentElement!.classList.contains("animate-fade-in")).toBe(true);
  } finally { await view.close(); }
});

const LINKED = "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 10th, 2026 7:12 PM.";
const WEEK = 4 * 24 * 60 * 60_000;
async function mountLimit(locale: LocaleId, props: Partial<Parameters<typeof ErrorRow>[0]>) {
  localStorage.setItem("omb-locale", locale);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null,
    createElement(ErrorRow, { botId: "bot", message: LINKED, usageLimit: { resetsAt: null }, usageProvider: "codex", ...props }))));
  return { host, close: async () => { await act(async () => root.unmount()); host.remove(); } };
}

it.each(["manual", "finished"] as const)("an English card drops only the links and keeps the try-again time (wait %s)", async (state) => {
  const view = await mountLimit("en", { usageWait: { ...base, state } });
  try {
    expect(view.host.querySelector("[data-usage-lead]")).toBeNull();
    expect(view.host.querySelector("[data-engine-details-body]")?.textContent)
      .toBe("You’ve hit your usage limit. Upgrade to Pro, visit to purchase more credits or try again at Dec 10th, 2026 7:12 PM.");
    expect(view.host.textContent).not.toMatch(/https?:\/\/|www\./);
  } finally { await view.close(); }
});

it.each([undefined, "manual", "finished", "dispatching"] as const)("Korean leads with a local line without a time and keeps the engine's sentence under it (wait %s)", async (state) => {
  const back = Date.now() + 60 * 60_000;
  const view = await mountLimit("ko", { usageLimit: { resetsAt: back }, usageWait: state && { ...base, state, resumesAt: back } });
  try {
    const time = new Intl.DateTimeFormat("ko", { month: "long", day: "numeric", weekday: "short", hour: "numeric", minute: "2-digit" }).format(back);
    expect(view.host.querySelector("[data-usage-lead]")?.firstChild?.textContent).toBe(translate("ko", "chat.usageLimitLead", { engine: "Codex" }));
    expect(view.host.textContent).not.toContain(time);
    expect(view.host.querySelector("[data-engine-details-body]")?.textContent).toContain("Dec 10th, 2026 7:12 PM");
  } finally { await view.close(); }
});

it("a Korean card waiting on a known engine keeps the weekly waiting line", async () => {
  const back = Date.now() + WEEK;
  const view = await mountLimit("ko", { usageLimit: { resetsAt: back }, usageWait: { ...base, resumesAt: back, weekly: true } });
  try {
    const time = new Intl.DateTimeFormat("ko", { hour: "numeric", minute: "2-digit", weekday: "short" }).format(back);
    expect(view.host.querySelector("[data-usage-lead]")).toBeNull();
    expect(view.host.textContent).toContain(translate("ko", "chat.usageWaitWeekly", { time }));
    expect(view.host.querySelector("[data-engine-details-body]")?.textContent).toContain("Dec 10th, 2026 7:12 PM");
  } finally { await view.close(); }
});

it("a Korean card saved before rows named their engine leads in Korean and keeps the engine's reset sentence", async () => {
  const view = await mountLimit("ko", { usageProvider: undefined, usageWait: { ...base, state: "finished", resumesAt: null } });
  try {
    expect(view.host.querySelector("[data-usage-lead]")?.textContent).toContain(translate("ko", "chat.usageLimitLeadAny"));
    expect(view.host.querySelector("[data-engine-details-body]")?.textContent).toContain("Dec 10th, 2026 7:12 PM");
    expect(view.host.textContent).not.toMatch(/https?:\/\/|www\./);
  } finally { await view.close(); }
});

it("a Korean card with no known reset keeps the engine's dated sentence", async () => {
  const view = await mountLimit("ko", { usageWait: { ...base, resumesAt: null } });
  try {
    expect(view.host.textContent).toContain("Dec 10th, 2026 7:12 PM");
    expect(view.host.textContent).not.toMatch(/https?:\/\/|www\./);
  } finally { await view.close(); }
});

it("a Korean per-model card keeps its model, waiting line and reset time", async () => {
  const at = new Date(new Date().getFullYear() + 1, 11, 10, 19, 12).getTime();
  const view = await mountLimit("ko", {
    message: "You've reached your Fable limit. Switch to another model, or manage usage credits at https://claude.ai/settings/usage?from=cc_cli_limit_message, to continue.",
    usageProvider: "claudeAgent", usageLimit: { resetsAt: at, model: true }, usageWait: { ...base, resumesAt: at, weekly: true },
  });
  try {
    expect(view.host.textContent).toContain(translate("ko", "chat.usageWaitWeekly", { time: new Intl.DateTimeFormat("ko", { hour: "numeric", minute: "2-digit", weekday: "short" }).format(at) }));
    expect(view.host.textContent).toContain("Fable");
    expect(view.host.textContent).toContain("7:12");
  } finally { await view.close(); }
});

const whenKo = (at: number) => new Intl.DateTimeFormat("ko", { month: "long", day: "numeric", weekday: "short", hour: "numeric", minute: "2-digit" }).format(at);

it("a Korean card cancelled after a failed usage read never offers the next check as the time Codex is back", async () => {
  const check = Date.now() + 30_000;
  const view = await mountLimit("ko", { usageLimit: { resetsAt: Date.now() - 60 * 60_000 }, usageWait: { ...base, state: "finished", resumesAt: check } });
  try {
    expect(view.host.querySelector("[data-usage-lead]")?.firstChild?.textContent).toBe(translate("ko", "chat.usageLimitLead", { engine: "Codex" }));
    expect(view.host.textContent).not.toContain(whenKo(check));
    expect(view.host.querySelector("[data-engine-details-body]")?.textContent).toContain("Dec 10th, 2026 7:12 PM");
  } finally { await view.close(); }
});

it.each(["five-hour", "weekly"] as const)("a Korean card cancelled on a five-hour wait leaves every time to the engine's sentence (row reset %s)", async (saved) => {
  const fiveHour = Date.now() + 60 * 60_000, weekly = Date.now() + 3 * 24 * 60 * 60_000;
  const view = await mountLimit("ko", { usageLimit: { resetsAt: saved === "weekly" ? weekly : fiveHour }, usageWait: { ...base, state: "finished", resumesAt: fiveHour + 30_000 } });
  try {
    expect(view.host.querySelector("[data-usage-lead]")?.firstChild?.textContent).toBe(translate("ko", "chat.usageLimitLead", { engine: "Codex" }));
    for (const at of [fiveHour, fiveHour + 30_000, weekly]) expect(view.host.textContent).not.toContain(whenKo(at));
    expect(view.host.querySelector("[data-engine-details-body]")?.textContent).toContain("Dec 10th, 2026 7:12 PM");
  } finally { await view.close(); }
});

it("keeps a settings link from a different engine", async () => {
  const view = await mountLimit("en", { usageProvider: "claudeAgent", message: "Manage usage at https://example.test/settings" });
  try { expect(view.host.textContent).toContain("https://example.test/settings"); }
  finally { await view.close(); }
});

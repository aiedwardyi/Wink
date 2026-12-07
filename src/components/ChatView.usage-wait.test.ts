// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { I18nProvider, translate, type LocaleId } from "@/lib/i18n";
import type { UsageWaitView } from "../../server/limit-wait-store";
import type { InstanceInfo } from "@/state/store";
import { ErrorRow } from "./ChatView";
import { usageLimitReset } from "@/lib/usage";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });
const resumesAt = Date.parse("2026-10-30T03:40:00Z");
const base: UsageWaitView = { id: "wait", ownerDeviceId: "pc-a", state: "waiting", resumesAt, weekly: false, cancelable: true };

it("L6: the Korean weekly line says the limit is still reached", () => {
  expect(translate("ko", "chat.usageWaitWeekly", { time: "금 3:40" })).toContain("아직");
});

async function mount(locale: LocaleId, view?: UsageWaitView, onRetry?: () => void, model?: boolean) {
  localStorage.setItem("omb-locale", locale);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const reset = Date.now() + 60 * 60_000;
  const render = async (usageWait?: UsageWaitView) => act(async () => root.render(createElement(I18nProvider, null,
    createElement(ErrorRow, { botId: "bot", message: "Provider detail", usageLimit: { resetsAt: reset, model }, usageWait, onRetry }))));
  await render(view);
  return { host, render, reset, close: async () => { await act(async () => root.unmount()); host.remove(); } };
}

const actions = (host: HTMLElement) => host.querySelectorAll<HTMLButtonElement>("button:not([data-all-usage])");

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
    expect(view.host.querySelector("[data-engine-details-body]")?.textContent).toBe("Provider detail");
    expect(view.host.textContent?.match(/Provider detail/g)).toHaveLength(1);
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
  const view = await mount(locale, undefined, undefined, model);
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

const WEEK = 4 * 24 * 60 * 60_000;
const CATALOG: InstanceInfo["models"] = { default: "m", options: ["gpt-6.2-astra", "gpt-6.2-sol", "claude-opus-5-5", "grok-4.7", "gemini-4-carbon-high", "muse-spark-1.3"].map((id) => ({ id, label: id })) };
const codex = (resetsAt: number | null, extra: Partial<InstanceInfo> = {}): InstanceInfo => ({
  instanceId: "codex", driverKind: "codex", displayName: "Codex", accountOf: "codex", accountMain: true,
  snapshot: { state: "available", authenticated: true }, models: CATALOG,
  rateLimits: { observedAt: new Date().toISOString(), windows: [{ id: "seven_day", usedPercent: 100, resetsAt }] }, ...extra,
});
const claude = (usedPercent: number): InstanceInfo => ({
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude 2", accountOf: "claude", accountMain: true,
  snapshot: { state: "available", authenticated: true }, models: CATALOG,
  rateLimits: { observedAt: new Date().toISOString(), windows: [{ id: "seven_day", usedPercent, resetsAt: Date.now() + 2 * WEEK }] },
});
const RAW = "You've hit your usage limit. Upgrade to Pro or try again at Dec 10th, 2026 7:12 PM.";

async function mountLimit(locale: LocaleId, props: Partial<Parameters<typeof ErrorRow>[0]>) {
  localStorage.setItem("omb-locale", locale);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null,
    createElement(ErrorRow, { botId: "bot", message: RAW, usageLimit: { resetsAt: null, instanceId: "codex" }, ...props }))));
  return { host, close: async () => { await act(async () => root.unmount()); host.remove(); } };
}
// Each name in the room line keeps its words together (no-break spaces).
const roomLine = (host: HTMLElement) => host.querySelector("[data-usage-room]")?.textContent?.replaceAll("\u00a0", " ");
const when = (locale: LocaleId, at: number) => new Intl.DateTimeFormat(locale, { month: locale === "en" ? "short" : "long", day: "numeric", weekday: "short", hour: "numeric", minute: "2-digit" }).format(at);

it.each([undefined, "waiting", "manual", "finished", "dispatching"] as const)("Korean leads with Wink's own line and drops the engine's English (wait %s)", async (state) => {
  const back = Date.now() + WEEK;
  const view = await mountLimit("ko", { instances: [codex(back)], usageWait: state && { ...base, state, resumesAt: null, weekly: true } });
  try {
    expect(view.host.querySelector("[data-usage-lead]")?.textContent).toContain(translate("ko", "chat.usageLimitLeadAt", { engine: "ChatGPT 계정", time: when("ko", back) }));
    expect(view.host.textContent).not.toContain("usage limit");
    expect(view.host.textContent).not.toContain("Codex");
    expect(view.host.querySelector("[data-engine-details-body]")).toBeNull();
  } finally { await view.close(); }
});

it("a Korean card with no engine to name keeps the engine's words", async () => {
  const view = await mountLimit("ko", { usageLimit: { resetsAt: null }, usageWait: { ...base, state: "finished" } });
  try {
    expect(view.host.querySelector("[data-usage-lead]")).toBeNull();
    expect(view.host.querySelector("[data-engine-details-body]")?.textContent).toBe(RAW);
  } finally { await view.close(); }
});

it.each([undefined, "finished"] as const)("English keeps the base card (wait %s)", async (state) => {
  const view = await mountLimit("en", { instances: [codex(Date.now() + WEEK)], usageWait: state && { ...base, state } });
  try {
    expect(view.host.querySelector("[data-usage-lead]")).toBeNull();
    expect(view.host.querySelector("[data-engine-details-body]")?.textContent).toBe(RAW);
  } finally { await view.close(); }
});

const LINKED = "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 10th, 2026 7:12 PM.";
it.each([undefined, "waiting", "manual", "finished", "dispatching"] as const)("the card prints no bare provider links (en, wait %s)", async (state) => {
  const view = await mountLimit("en", { message: LINKED, instances: [codex(Date.now() + WEEK)], usageWait: state && { ...base, state } });
  try {
    expect(view.host.textContent).not.toMatch(/https?:|chatgpt\.com/);
    expect(view.host.textContent).toContain("You’ve hit your usage limit.");
  } finally { await view.close(); }
});

it.each(["en", "ko"] as const)("a weekly limit offers Switch model when another signed-in plan has room (%s)", async (locale) => {
  const onSwitch = vi.fn();
  const view = await mountLimit(locale, { instances: [codex(Date.now() + WEEK), claude(20)], onSwitch, usageWait: { ...base, weekly: true } });
  try {
    expect(roomLine(view.host)).toBe(translate(locale, "chat.usageRoomLeft", { engines: translate(locale, "chat.usageEngineAccount", { engine: "Claude" }) }));
    const button = view.host.querySelector<HTMLButtonElement>("[data-usage-switch]");
    expect(button?.textContent).toContain(translate(locale, "activity.switchModel"));
    await act(async () => button!.click());
    expect(onSwitch).toHaveBeenCalledTimes(1);
    expect(onSwitch).toHaveBeenCalledWith();
    expect(view.host.textContent).not.toContain("Claude 2");
  } finally { await view.close(); }
});

it.each(["en", "ko"] as const)("with no plan left it says so with the first reset and offers no switch (%s)", async (locale) => {
  const back = Date.now() + WEEK;
  const view = await mountLimit(locale, { instances: [codex(back), claude(100)], onSwitch: vi.fn(), usageWait: { ...base, weekly: true, resumesAt: null } });
  try {
    expect(view.host.querySelector("[data-usage-room]")?.textContent).toBe(translate(locale, "chat.usageRoomNoneAt", { time: when(locale, back) }));
    expect(view.host.querySelector("[data-usage-switch]")).toBeNull();
  } finally { await view.close(); }
});

it("a short wait keeps the base card with no switch", async () => {
  const view = await mountLimit("en", { instances: [codex(Date.now() + 60 * 60_000), claude(20)], onSwitch: vi.fn(), usageWait: { ...base, resumesAt: Date.now() + 60 * 60_000 } });
  try {
    expect(view.host.querySelector("[data-usage-room], [data-usage-switch]")).toBeNull();
  } finally { await view.close(); }
});

const other = (instanceId: string, usedPercent: number): InstanceInfo => ({
  ...codex(null), instanceId, accountMain: false,
  rateLimits: { observedAt: new Date().toISOString(), windows: [{ id: "seven_day", usedPercent, resetsAt: Date.now() + 2 * WEEK }] },
});

it.each([["en", "Use other ChatGPT account"], ["ko", "다른 ChatGPT 계정에서 계속"]] as const)("a weekly limit keeps the model on the other ChatGPT account with the most room (%s)", async (locale, label) => {
  const onSwitch = vi.fn();
  const view = await mountLimit(locale, { instances: [codex(Date.now() + WEEK), other("codex-c", 60), other("codex-b", 30), other("codex-d", 100), claude(20)], onSwitch, usageWait: { ...base, weekly: true } });
  try {
    const button = view.host.querySelector<HTMLButtonElement>("[data-usage-switch]");
    expect(button?.textContent?.trim()).toBe(label);
    expect(roomLine(view.host)).toContain(locale === "en" ? "other ChatGPT account" : "다른 ChatGPT 계정");
    expect(view.host.textContent).not.toContain(translate(locale, "activity.switchModel"));
    await act(async () => button!.click());
    expect(onSwitch).toHaveBeenCalledTimes(1);
    expect(onSwitch.mock.calls[0]![0]).toMatchObject({ instanceId: "codex-b", accountOf: "codex" });
  } finally { await view.close(); }
});

it.each(["en", "ko"] as const)("Cancel sits on the action row beside the pill, not in the wait line (%s)", async (locale) => {
  const view = await mountLimit(locale, { instances: [codex(Date.now() + WEEK), other("codex-b", 30)], onSwitch: vi.fn(), usageWait: { ...base, weekly: true } });
  try {
    const row = view.host.querySelector("[data-usage-actions]")!;
    expect(row.querySelector("[data-usage-switch]")).not.toBeNull();
    expect([...row.querySelectorAll("button")].map((button) => button.textContent)).toContain(translate(locale, "chat.cancelQueuedAction"));
    if (locale === "ko") {
      expect(view.host.querySelector("[data-usage-lead]")?.parentElement?.className).toMatch(/break-keep/);
      expect(view.host.querySelector("[data-usage-lead]")?.className).toMatch(/text-balance/);
    }
  } finally { await view.close(); }
});

const KINDS = { claudeAgent: "chat.usageEngineAccount", codex: "engineConnect.chatgpt", antigravityAgent: "engineConnect.google", grokAgent: "engineConnect.grok", museAgent: "engineConnect.meta" } as const;
const plan = (driverKind: string, usedPercent: number): InstanceInfo => ({
  ...codex(null), instanceId: driverKind, driverKind, displayName: driverKind, accountOf: driverKind,
  rateLimits: { observedAt: new Date().toISOString(), windows: [{ id: "seven_day", usedPercent, resetsAt: Date.now() + (usedPercent >= 100 ? WEEK : 2 * WEEK) }] },
});

it.each((["en", "ko"] as const).flatMap((locale) => Object.keys(KINDS).map((kind) => [locale, kind] as const)))("the room line names each plan the way the card's lead does (%s, %s limited)", async (locale, limited) => {
  const view = await mountLimit(locale, { usageLimit: { resetsAt: null, instanceId: limited }, instances: Object.keys(KINDS).map((kind) => plan(kind, kind === limited ? 100 : 20)), onSwitch: vi.fn(), usageWait: { ...base, weekly: true } });
  try {
    const names = Object.entries(KINDS).filter(([kind]) => kind !== limited).map(([, key]) => translate(locale, key, { engine: "Claude" }));
    const room = roomLine(view.host);
    expect(room).toBe(translate(locale, "chat.usageRoomLeft", { engines: names.join(", ") }));
    if (limited !== "codex") expect(room).toContain(locale === "en" ? "ChatGPT account" : "ChatGPT 계정");
    expect(view.host.textContent).not.toContain("Codex");
  } finally { await view.close(); }
});

it("an exhausted account with no reset time is not offered as the spare", async () => {
  const unknown = { ...other("codex-b", 100), rateLimits: { observedAt: new Date().toISOString(), windows: [{ id: "seven_day", usedPercent: 100, resetsAt: null }] } };
  const view = await mountLimit("en", { instances: [codex(Date.now() + WEEK), unknown], onSwitch: vi.fn(), usageWait: { ...base, weekly: true } });
  try {
    expect(view.host.querySelector("[data-usage-switch]")).toBeNull();
    expect(roomLine(view.host)).not.toContain("other ChatGPT account");
  } finally { await view.close(); }
});

it("another engine counts only the Main its model picker would run on", async () => {
  const back = Date.now() + WEEK;
  const spent = claude(100);
  const added: InstanceInfo = { ...claude(20), instanceId: "claude-b", accountMain: false };
  const view = await mountLimit("en", { instances: [codex(back), spent, added], onSwitch: vi.fn(), usageWait: { ...base, weekly: true, resumesAt: null } });
  try {
    expect(view.host.querySelector("[data-usage-switch]")).toBeNull();
    expect(roomLine(view.host)).toBe(translate("en", "chat.usageRoomNoneAt", { time: when("en", back) }));
  } finally { await view.close(); }
});

const SOL = { instanceId: "codex", model: "gpt-6.2-sol", effort: "high" } as const;
const offering = (instanceId: string, usedPercent: number, ids: string[], effortLevels: InstanceInfo["capabilities"] = { effortLevels: ["low", "high"] }): InstanceInfo =>
  ({ ...other(instanceId, usedPercent), models: { default: ids[0]!, options: ids.map((id) => ({ id, label: id })) }, capabilities: effortLevels });

it("Use other account skips a roomier account that cannot run the held model", async () => {
  const onSwitch = vi.fn();
  const view = await mountLimit("en", { instances: [codex(Date.now() + WEEK), offering("codex-b", 10, ["gpt-6.2-astra"]), offering("codex-c", 40, ["gpt-6.2-astra", "gpt-6.2-sol"])], selection: SOL, onSwitch, usageWait: { ...base, weekly: true } });
  try {
    await act(async () => view.host.querySelector<HTMLButtonElement>("[data-usage-switch]")!.click());
    expect(onSwitch.mock.calls[0]![0]).toMatchObject({ instanceId: "codex-c" });
  } finally { await view.close(); }
});

it.each(["en", "ko"] as const)("no account offer when no other account runs the held model and effort (%s)", async (locale) => {
  const view = await mountLimit(locale, { instances: [codex(Date.now() + WEEK), offering("codex-b", 10, ["gpt-6.2-astra"]), offering("codex-c", 40, ["gpt-6.2-sol"], { effortLevels: ["low"] })], selection: SOL, onSwitch: vi.fn(), usageWait: { ...base, weekly: true } });
  try {
    expect(view.host.querySelector("[data-usage-switch]")).toBeNull();
    expect(roomLine(view.host)).not.toContain(locale === "en" ? "other ChatGPT account" : "다른 ChatGPT 계정");
  } finally { await view.close(); }
});

it.each(["en", "ko"] as const)("Switch model needs a model the picker would offer on that engine (%s)", async (locale) => {
  const google: InstanceInfo = { ...plan("antigravityAgent", 20), models: { default: "gemini-4-argon-high", options: [{ id: "gemini-4-argon-high", label: "Gemini 4 Argon (High)" }] } };
  const view = await mountLimit(locale, { instances: [codex(Date.now() + WEEK), google], selection: SOL, onSwitch: vi.fn(), usageWait: { ...base, weekly: true } });
  try {
    expect(view.host.querySelector("[data-usage-switch]")).toBeNull();
    expect(roomLine(view.host)).not.toContain(translate(locale, "engineConnect.google"));
  } finally { await view.close(); }
});

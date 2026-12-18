// @vitest-environment happy-dom
import { act, createElement, useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { I18nProvider, translate, type LocaleId } from "@/lib/i18n";
import { StoreProvider, useStoreDispatch, type Bot, type InstanceInfo, type Message } from "@/state/store";
import type { UsageWaitView } from "../../server/limit-wait-store";
import { ChatView, ErrorRow } from "./ChatView";
import { RoomToolChip } from "./GroupView";
import { usageLimitReset } from "@/lib/usage";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });
const resumesAt = Date.parse("2026-10-30T03:40:00Z");
const base: UsageWaitView = { id: "wait", ownerDeviceId: "pc-a", state: "waiting", resumesAt, weekly: false, cancelable: true };

it("L6: the Korean weekly line says the limit is still reached", () => {
  expect(translate("ko", "chat.usageWaitWeekly", { time: "금 3:40" })).toContain("아직");
});

async function mount(locale: LocaleId, view?: UsageWaitView, onRetry?: () => void, model?: boolean, limited = true, extra?: { driverKind?: string; setupInstance?: InstanceInfo }) {
  localStorage.setItem("omb-locale", locale);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const reset = Date.now() + 60 * 60_000;
  const render = async (usageWait?: UsageWaitView, override = extra) => act(async () => root.render(createElement(I18nProvider, null,
    createElement(ErrorRow, { botId: "bot", message: "Provider detail", usageLimit: limited ? { resetsAt: reset, model } : undefined, usageWait, onRetry, ...override }))));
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
      createElement("div", { "data-case": "setup-fallback" }, createElement(ErrorRow, {
        botId: "bot-1", message: "Plan spent", setupInstance: missingCliCodex, usageWait: { ...base, state: "finished", account: "Codex 2" },
      })),
    )))));
    expect(host.querySelector('[data-case="chat"] [data-usage-wait] [data-handoff-provider]')?.getAttribute("data-handoff-provider")).toBe("claudeAgent");
    expect(host.querySelector('[data-case="group-resolved"] [data-usage-wait] [data-handoff-provider]')?.getAttribute("data-handoff-provider")).toBe("claudeAgent");
    expect(host.querySelector('[data-case="group-fallback"] [data-usage-wait] [data-handoff-provider]')?.getAttribute("data-handoff-provider")).toBe("codex");
    expect(host.querySelector('[data-case="group-none"] [data-usage-wait] [data-handoff-provider]')).toBeNull();
    expect(host.querySelector('[data-case="setup-fallback"] [data-usage-wait] [data-handoff-provider]')?.getAttribute("data-handoff-provider")).toBe("codex");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

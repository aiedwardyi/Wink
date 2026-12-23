// @vitest-environment happy-dom
import { act, createElement, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as stats from "@/lib/usage-stats";

import { AI_DONE_CARD_MS, AI_PROGRESS_MS, checkAiUpdate, resetAiUpdates, showUpdates, useAiUpdateChecks, useAiUpdates } from "@/lib/ai-updates";
import { HEADS_UP_GAP_MS } from "@/lib/heads-up-gap";
import { applyLocale, I18nProvider } from "@/lib/i18n";
import type { UpdaterState } from "@/lib/updater";
import type { InstanceInfo } from "@/state/store";
import type { ProviderUpdate } from "../../shared/provider-update";

import { UsageUpdateAction } from "./AiUpdates";
import { UpdateButton } from "./Sidebar";
import { UpdateBanner } from "./UpdateBanner";

function instance(driverKind: string, displayName: string, version: string, extra: Partial<InstanceInfo> = {}): InstanceInfo {
  const base: Pick<InstanceInfo, "instanceId" | "driverKind" | "displayName" | "snapshot"> = {
    instanceId: `${driverKind}-main`, driverKind, displayName, snapshot: { state: "available", version },
  };
  // SAFETY: the update card, check and Usage button read only these fields.
  return { ...base, ...extra } as InstanceInfo;
}

const claude = instance("claudeAgent", "Claude", "2.1.200");
const codex = instance("codex", "Codex", "0.147.0");
const gemini = instance("geminiAgent", "Gemini", "0.30.0");
type Update = Pick<ProviderUpdate, "status" | "installed" | "latest"> & Partial<ProviderUpdate>;
type Offers = { claudeAgent: string | null; codex: string | null; geminiAgent: string | null };
// What GET /api/instances/:id/update offers, and what a POST answers, per AI.
let offers: Offers = { claudeAgent: null, codex: null, geminiAgent: null };
let posts: Partial<Record<keyof Offers, () => Promise<Update | null>>> = {};
// What a GET says instead of an offer while an update runs, or once it failed, per AI.
let states: Partial<Record<keyof Offers, Update | null>> = {};
// The version Claude answers with when the AIs are probed again; null: it no longer reads as installed.
let probed: string | null = null;
const updated = (version: string): Update => ({ status: "updated", installed: version, latest: version });
const reply = (update: Update | null) => new Response(JSON.stringify({ update }));

const fetch = vi.fn(async (path: string, init?: RequestInit) => {
  if (path === "/api/instances") {
    const snapshot = probed ? { state: "available", version: probed } : { state: "unavailable" };
    return new Response(JSON.stringify({ instances: [{ ...claude, snapshot }] }));
  }
  const kind: keyof Offers = path.includes("codex") ? "codex" : path.includes("gemini") ? "geminiAgent" : "claudeAgent";
  const latest = offers[kind];
  if (init?.method === "POST") return reply(await (posts[kind]?.() ?? Promise.resolve(updated(latest ?? ""))));
  const state = states[kind];
  if (init?.method === "DELETE") return reply(null);
  if (state !== undefined) return reply(state);
  const installed = { claudeAgent: claude, codex, geminiAgent: gemini }[kind].snapshot.version ?? null;
  return reply(latest ? { status: "available", installed, latest } : null);
});
const posted = () => fetch.mock.calls.filter(([, init]) => init?.method === "POST").map(([path]) => path);
const refresh = vi.fn(async () => {});

let winkState: UpdaterState = { status: "idle" };
let push: (state: UpdaterState) => void = () => {};
function desktop() {
  const updater = {
    check: vi.fn(async () => {}), download: vi.fn(async () => {}), install: vi.fn(async () => {}),
    onState: (callback: (state: UpdaterState) => void) => { push = callback; callback(winkState); return () => {}; },
  };
  // The update card and sidebar button read only the platform and the updater bridge.
  Object.defineProperty(window, "ogb", { value: { platform: "win32", updater }, configurable: true, writable: true });
  return updater;
}

let root: Root | null = null;
const host = document.createElement("div");
async function show(...children: ReactNode[]) {
  root = createRoot(host);
  await act(async () => root!.render(createElement(I18nProvider, null, ...children)));
}
const card = () => host.querySelector<HTMLElement>("[data-ai-update]");
const text = () => card()?.textContent ?? "";
const icons = () => [...host.querySelectorAll<HTMLElement>('[data-ai-update] li [role="img"]')];
const iconLabels = () => icons().map((icon) => icon.getAttribute("aria-label"));
const button = (label: string) => [...host.querySelectorAll("button")].find((each) => each.textContent?.trim() === label);
async function click(target: Element | null | undefined) {
  if (!(target instanceof HTMLElement)) throw new Error("nothing to click");
  await act(async () => target.click());
}
const settle = () => act(async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); });

beforeEach(() => {
  applyLocale("en");
  offers = { claudeAgent: "2.1.204", codex: null, geminiAgent: null };
  posts = {};
  states = {};
  probed = claude.snapshot.version ?? null;
  winkState = { status: "idle" };
  fetch.mockClear();
  vi.stubGlobal("fetch", fetch);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  resetAiUpdates();
  delete window.ogb;
  vi.unstubAllGlobals();
});

it("one AI: its icon, name and new version, Update and Later, in Wink's popup spot", async () => {
  desktop();
  await checkAiUpdate(claude);
  await show(createElement(UpdateBanner));
  expect(card()!.dataset.aiUpdate).toBe("available");
  expect(card()!.className).toContain("fixed bottom-4 left-4");
  expect(card()!.className).toContain("w-[300px]");
  expect(card()!.querySelector("[data-update-logo] svg")).not.toBeNull();
  expect(text()).toContain("Claude 2.1.204 is available");
  expect(text()).toContain("Bots keep working while it updates.");
  expect(button("Update")).toBeDefined();
  expect(button("Later")).toBeDefined();
  expect(host.querySelector('button[title="Dismiss update notice"]')).not.toBeNull();
});

it("one AI in Korean", async () => {
  localStorage.setItem("omb-locale", "ko");
  desktop();
  await checkAiUpdate(claude);
  await show(createElement(UpdateBanner));
  expect(text()).toContain("Claude 2.1.204 사용 가능");
  expect(text()).toContain("업데이트 중에도 봇은 계속 일해요.");
  expect(button("업데이트")).toBeDefined();
  expect(button("나중에")).toBeDefined();
  localStorage.removeItem("omb-locale");
});

it("several AIs share one line of round icons with names and versions on hover and focus", async () => {
  desktop();
  offers.codex = "0.148.0";
  await checkAiUpdate(claude);
  await checkAiUpdate(codex);
  await show(createElement(UpdateBanner));
  expect(card()!.dataset.aiUpdate).toBe("list");
  expect(text()).toContain("2 updates available");
  expect(text()).toContain("Bots keep working while they update.");
  expect(iconLabels()).toEqual(["Claude 2.1.204", "Codex 0.148.0"]);
  const list = card()!.querySelector("ul")!;
  expect(list.classList.contains("flex")).toBe(true);
  expect(list.classList.contains("flex-col")).toBe(false);
  expect(list.textContent).toBe("");
  for (const icon of icons()) {
    expect(icon.classList.contains("rounded-full")).toBe(true);
    expect(icon.querySelector("svg")).not.toBeNull();
    expect(icon.tabIndex).toBe(0);
  }
  const tip = () => document.querySelector('[role="tooltip"]')?.textContent;
  const [first, second] = icons();
  await act(async () => first.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
  expect(tip()).toBe("Claude 2.1.204");
  await act(async () => first.dispatchEvent(new MouseEvent("mouseout", { bubbles: true })));
  expect(tip()).toBeUndefined();
  await act(async () => second.dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
  expect(tip()).toBe("Codex 0.148.0");
  await act(async () => second.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  expect(tip()).toBeUndefined();

  await click(button("Update all"));
  await settle();
  expect(posted()).toEqual(["/api/instances/claudeAgent-main/update", "/api/instances/codex-main/update"]);
});

it("Wink and an AI: one list; Update all shows the AI updating, and Wink's restart step only once it has ended", async () => {
  const updater = desktop();
  winkState = { status: "downloaded", version: "1.0.347", background: true };
  await checkAiUpdate(claude);
  let finish: (value: Update) => void = () => {};
  posts.claudeAgent = () => new Promise<Update>((resolve) => { finish = resolve; });
  await show(createElement(UpdateBanner));
  expect(iconLabels()).toEqual(["Wink 1.0.347", "Claude 2.1.204"]);
  expect(icons()[0].querySelector("img")?.getAttribute("src")).toBe("/app-icon.svg?v=2");

  await click(button("Update all"));
  expect(card()!.dataset.aiUpdate).toBe("updating");
  expect(text()).toContain("Updating Claude to 2.1.204…");
  expect(host.textContent).not.toContain("is ready");
  expect(button("Restart to update")).toBeUndefined();

  await act(async () => finish(updated("2.1.204")));
  await settle();
  expect(card()).toBeNull();
  expect(host.textContent).toContain("Wink 1.0.347 is ready");
  expect(host.textContent).toContain("Downloaded in the background.");
  expect(updater.install).not.toHaveBeenCalled();
  await click(button("Restart to update"));
  expect(updater.install).toHaveBeenCalledTimes(1);
});

it("dismisses the combined offer with X without counting a Later press", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  desktop();
  winkState = { status: "downloaded", version: "1.0.347", background: true };
  await checkAiUpdate(claude);
  await show(createElement(UpdateBanner));
  expect(card()?.dataset.aiUpdate).toBe("list");
  expect(button("Later")).toBeDefined();
  const press = vi.spyOn(stats, "trackButton");
  try {
    await click(card()?.querySelector("button[title]"));
    expect(card()).toBeNull();
    expect(press.mock.calls.map(([name]) => name)).not.toContain("update-later");
  } finally { press.mockRestore(); }
});

it("records Later for Wink in a combined update offer", async () => {
  desktop();
  winkState = { status: "downloaded", version: "1.0.347", background: true };
  await checkAiUpdate(claude);
  await show(createElement(UpdateBanner));
  const press = vi.spyOn(stats, "trackButton");
  await click(button("Later"));
  expect(press).toHaveBeenCalledExactlyOnceWith("update-later", "1.0.347", "ok");
  press.mockRestore();
});

it("closing Wink's restart step does not uncover a finished update", async () => {
  desktop();
  winkState = { status: "downloaded", version: "1.0.347", background: true };
  await checkAiUpdate(claude);
  await show(createElement(UpdateBanner));
  await click(button("Update all"));
  await settle();
  expect(button("Restart to update")).toBeDefined();
  await click(button("Later"));
  expect(host.innerHTML).toBe("");
});

it("Update offers a restart after choosing Later on a failed AI update", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  desktop();
  winkState = { status: "downloaded", version: "1.0.347", background: true };
  await checkAiUpdate(claude);
  posts.claudeAgent = () => Promise.resolve({ status: "failed", installed: "2.1.200", latest: "2.1.204" });
  await show(createElement(UpdateButton), createElement(UpdateBanner));
  await click(button("Update all"));
  await settle();
  expect(card()!.dataset.aiUpdate).toBe("failed");
  expect(button("Try again")).toBeDefined();
  expect(button("Restart to update")).toBeUndefined();

  await click(button("Later"));
  expect(card()).toBeNull();
  expect(host.textContent).not.toContain("Wink 1.0.347 is ready");
  expect(button("Restart to update")).toBeUndefined();
  await click(button("Update"));
  expect(button("Restart to update")).toBeDefined();
  expect(posted()).toHaveLength(1);
});

it("Wink's quiet download finishing during an AI update waits until that update has ended", async () => {
  desktop();
  winkState = { status: "downloading", version: "1.0.347", background: true };
  await checkAiUpdate(claude);
  let finish: (value: Update) => void = () => {};
  posts.claudeAgent = () => new Promise<Update>((resolve) => { finish = resolve; });
  await show(createElement(UpdateBanner));
  await click(button("Update"));
  await act(async () => push({ status: "downloaded", version: "1.0.347", background: true }));
  expect(card()!.dataset.aiUpdate).toBe("updating");
  expect(button("Restart to update")).toBeUndefined();

  await act(async () => finish(updated("2.1.204")));
  await settle();
  expect(host.textContent).toContain("Wink 1.0.347 is ready");
  expect(button("Restart to update")).toBeDefined();
});

it("with the update card closed, Wink's restart step still waits until the AI update has ended", async () => {
  desktop();
  winkState = { status: "downloaded", version: "1.0.347", background: true };
  await checkAiUpdate(claude);
  let finish: (value: Update) => void = () => {};
  posts.claudeAgent = () => new Promise<Update>((resolve) => { finish = resolve; });
  await show(createElement(UpdateBanner));
  await click(button("Update all"));
  await click(card()!.querySelector('button[title="Dismiss update notice"]'));
  expect(host.innerHTML).toBe("");

  await act(async () => finish(updated("2.1.204")));
  await settle();
  expect(card()).toBeNull();
  expect(host.textContent).not.toContain("Wink 1.0.347 is ready");
});

it("Wink downloading by itself stays hidden; the ready card is one tap", async () => {
  desktop();
  winkState = { status: "downloading", version: "1.0.347", background: true };
  await show(createElement(UpdateBanner));
  expect(host.innerHTML).toBe("");
  await act(async () => push({ status: "downloaded", version: "1.0.347", background: true }));
  expect(host.textContent).toContain("Wink 1.0.347 is ready");
  expect(button("Restart to update")).toBeDefined();
  expect(button("Later")).toBeDefined();
});

it("Later hides that version until Wink restarts; a newer version waits for a tap even after the quiet hour", async () => {
  desktop();
  await checkAiUpdate(claude);
  await show(createElement(UpdateBanner), createElement(UpdateButton));
  vi.useFakeTimers();
  try {
    await click(button("Later"));
    expect(card()).toBeNull();
    await act(async () => checkAiUpdate(claude));
    expect(card()).toBeNull();
    offers.claudeAgent = "2.1.205";
    await act(async () => checkAiUpdate(claude));
    expect(card()).toBeNull();
    await act(async () => vi.advanceTimersByTime(HEADS_UP_GAP_MS));
    expect(card()).toBeNull();
    await click(pill());
    expect(text()).toContain("Claude 2.1.205 is available");
  } finally {
    vi.useRealTimers();
  }
});

it("an AI update found after a close waits for a tap", async () => {
  desktop();
  await checkAiUpdate(claude);
  await show(createElement(UpdateBanner), createElement(UpdateButton));
  vi.useFakeTimers();
  try {
    await click(button("Later"));
    offers.codex = "0.148.0";
    await act(async () => checkAiUpdate(codex));
    expect(card()).toBeNull();
    await act(async () => vi.advanceTimersByTime(HEADS_UP_GAP_MS - 1));
    expect(card()).toBeNull();
    await act(async () => vi.advanceTimersByTime(1));
    expect(card()).toBeNull();
    await click(pill());
    expect(text()).toContain("2 updates available");
    expect(iconLabels()).toContain("Codex 0.148.0");
  } finally {
    vi.useRealTimers();
  }
});

it("while an AI updates, its card has the X and says closing is safe; closing keeps the update going", async () => {
  desktop();
  await checkAiUpdate(claude);
  let finish: (value: Update) => void = () => {};
  posts.claudeAgent = () => new Promise<Update>((resolve) => { finish = resolve; });
  await show(createElement(UpdateBanner));
  await click(button("Update"));
  expect(card()!.dataset.aiUpdate).toBe("updating");
  expect(text()).toContain("You can close this. Updates keep going.");
  await click(card()!.querySelector('button[title="Dismiss update notice"]'));
  expect(card()).toBeNull();
  expect(posted()).toHaveLength(1);

  await act(async () => finish(updated("2.1.204")));
  await settle();
  expect(card()).toBeNull();
  expect(posted()).toHaveLength(1);
});

it("several AIs updating: one card with the X and the closing note, in English and Korean", async () => {
  desktop();
  offers.codex = "0.148.0";
  posts.claudeAgent = () => new Promise<Update>(() => {});
  posts.codex = () => new Promise<Update>(() => {});
  await checkAiUpdate(claude);
  await checkAiUpdate(codex);
  await show(createElement(UpdateBanner));
  await click(button("Update all"));
  expect(card()!.dataset.aiUpdate).toBe("list");
  expect(text()).toContain("You can close this. Updates keep going.");
  expect(card()!.querySelector('button[title="Dismiss update notice"]')).not.toBeNull();
  await act(async () => root!.unmount());

  localStorage.setItem("omb-locale", "ko");
  await show(createElement(UpdateBanner));
  expect(text()).toContain("닫아도 돼요. 업데이트는 계속돼요.");
  expect(card()!.querySelector('button[title="업데이트 알림 닫기"]')).not.toBeNull();
  localStorage.removeItem("omb-locale");
});

it("Update all on three AIs ending at different times: one card until the round ends, then All up to date closes itself", async () => {
  desktop();
  offers = { claudeAgent: "2.1.204", codex: "0.148.0", geminiAgent: "0.31.0" };
  const finish: Partial<Record<keyof Offers, (value: Update) => void>> = {};
  for (const kind of ["claudeAgent", "codex", "geminiAgent"] as const) posts[kind] = () => new Promise<Update>((resolve) => { finish[kind] = resolve; });
  for (const each of [claude, codex, gemini]) await checkAiUpdate(each);
  await show(createElement(UpdateBanner));
  vi.useFakeTimers();
  try {
    await click(button("Update all"));
    expect(card()!.dataset.aiUpdate).toBe("list");
    await act(async () => finish.codex!(updated("0.148.0")));
    await settle();
    expect(card()!.dataset.aiUpdate).toBe("list");
    expect.soft(icons().map((icon) => !!icon.querySelector("[data-orbit-ring]"))).toEqual([true, false, true]);
    await act(async () => finish.claudeAgent!(updated("2.1.204")));
    await settle();
    expect(card()!.dataset.aiUpdate).toBe("list");
    expect(host.querySelectorAll("[data-ai-update]")).toHaveLength(1);
    await act(async () => finish.geminiAgent!(updated("0.31.0")));
    await settle();
    expect(card()!.dataset.aiUpdate).toBe("done");
    expect(text()).toContain("All up to date");
    expect(text()).toContain("New chats use the new versions.");
    expect(iconLabels()).toEqual(["Claude 2.1.204", "Codex 0.148.0", "Gemini 0.31.0"]);
    expect(card()!.querySelector("[data-orbit-ring], .bg-danger")).toBeNull();
    await act(async () => vi.advanceTimersByTime(AI_DONE_CARD_MS));
    expect(card()).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("one failure keeps the round visible, marks only the failed AI and retries just that AI", async () => {
  desktop();
  offers.codex = "0.148.0";
  posts.claudeAgent = async () => ({ status: "failed", installed: "2.1.200", latest: "2.1.204" });
  await checkAiUpdate(claude);
  await checkAiUpdate(codex);
  await show(createElement(UpdateBanner));
  await click(button("Update all"));
  await settle();
  expect(text()).toContain("Claude didn't update");
  expect(text()).toContain("Claude 2.1.200 still works.");
  expect(iconLabels()).toEqual(["Claude 2.1.204", "Codex 0.148.0"]);
  expect(icons().map((icon) => !!icon.querySelector(".bg-danger"))).toEqual([true, false]);
  expect(card()!.querySelector("[data-orbit-ring]")).toBeNull();
  await click(button("Try again"));
  expect(posted()).toEqual(["/api/instances/claudeAgent-main/update", "/api/instances/codex-main/update", "/api/instances/claudeAgent-main/update"]);
});

it("closed during the round: a tap reopens one card naming the AIs that didn't update", async () => {
  desktop();
  offers = { claudeAgent: "2.1.204", codex: "0.148.0", geminiAgent: "0.31.0" };
  const finish: Partial<Record<keyof Offers, (value: Update) => void>> = {};
  for (const kind of ["claudeAgent", "codex", "geminiAgent"] as const) posts[kind] = () => new Promise<Update>((resolve) => { finish[kind] = resolve; });
  for (const each of [claude, codex, gemini]) await checkAiUpdate(each);
  await show(createElement(UpdateBanner), createElement(UpdateButton));
  await click(button("Update all"));
  await click(card()!.querySelector('button[title="Dismiss update notice"]'));
  expect(card()).toBeNull();

  await act(async () => finish.codex!({ status: "failed", installed: "0.147.0", latest: "0.148.0" }));
  await settle();
  expect(card()).toBeNull();
  await act(async () => finish.claudeAgent!(updated("2.1.204")));
  await act(async () => finish.geminiAgent!({ status: "failed", installed: "0.30.0", latest: "0.31.0" }));
  await settle();
  expect(card()).toBeNull();
  await click(pill());
  expect(host.querySelectorAll("[data-ai-update]")).toHaveLength(1);
  expect(card()!.dataset.aiUpdate).toBe("failed");
  expect(text()).toContain("Codex and Gemini didn't update");
  expect(text()).not.toContain("Claude");
  expect(iconLabels()).toEqual(["Codex 0.148.0", "Gemini 0.31.0"]);
  expect(card()!.querySelectorAll("li .bg-danger")).toHaveLength(2);
  expect(button("Try again")).toBeDefined();
  await click(button("Later"));
  expect(card()).toBeNull();
});

it("Update shows updating, then done; X closes it", async () => {
  desktop();
  await checkAiUpdate(claude);
  let finish: (value: Update) => void = () => {};
  posts.claudeAgent = () => new Promise<Update>((resolve) => { finish = resolve; });
  await show(createElement(UpdateBanner));
  await click(button("Update"));
  expect(card()!.dataset.aiUpdate).toBe("updating");
  expect(text()).toContain("Updating Claude to 2.1.204…");
  expect(card()!.querySelectorAll("button")).toHaveLength(1);

  await act(async () => finish(updated("2.1.204")));
  await settle();
  expect(card()!.dataset.aiUpdate).toBe("done");
  expect(text()).toContain("Claude is up to date");
  expect(text()).toContain("New chats use 2.1.204.");
  expect(button("Update")).toBeUndefined();
  await click(host.querySelector('button[title="Dismiss update notice"]')!);
  expect(card()).toBeNull();
});

it("the done card closes by itself after a few seconds; a new offer for that AI stays", async () => {
  desktop();
  await checkAiUpdate(claude);
  await show(createElement(UpdateBanner), createElement(UpdateButton));
  vi.useFakeTimers();
  try {
    await click(button("Update"));
    await settle();
    expect(card()!.dataset.aiUpdate).toBe("done");
    await act(async () => vi.advanceTimersByTime(AI_DONE_CARD_MS - 1));
    expect(card()!.dataset.aiUpdate).toBe("done");
    await act(async () => vi.advanceTimersByTime(1));
    expect(card()).toBeNull();
    await act(async () => vi.advanceTimersByTime(HEADS_UP_GAP_MS));

    // A newer offer that arrives while a done timer is pending is not cleared by it.
    offers.claudeAgent = "2.1.205";
    await act(async () => checkAiUpdate(claude));
    posts.claudeAgent = () => Promise.resolve(updated("2.1.205"));
    await click(pill());
    await click(button("Update"));
    await settle();
    expect(card()!.dataset.aiUpdate).toBe("done");
    offers.claudeAgent = "2.1.206";
    await act(async () => vi.advanceTimersByTime(AI_DONE_CARD_MS / 2));
    await act(async () => checkAiUpdate(claude));
    expect(card()).toBeNull();
    await click(pill());
    expect(text()).toContain("Claude 2.1.206 is available");
    await act(async () => vi.advanceTimersByTime(AI_DONE_CARD_MS));
    expect(text()).toContain("Claude 2.1.206 is available");
  } finally {
    vi.useRealTimers();
  }
});

it("a check cannot replace a running update or cover its failure with a new offer", async () => {
  desktop();
  await checkAiUpdate(claude);
  let finish: (value: Update) => void = () => {};
  posts.claudeAgent = () => new Promise<Update>((resolve) => { finish = resolve; });
  await show(createElement(UpdateBanner));
  await click(button("Update"));
  offers.claudeAgent = "2.1.205";
  offers.codex = "0.148.0";
  await act(async () => checkAiUpdate(claude));
  await act(async () => checkAiUpdate(codex));
  expect(text()).toContain("Updating Claude to 2.1.204…");
  await act(async () => finish({ status: "failed", installed: "2.1.200", latest: "2.1.204" }));
  await settle();
  expect(text()).toContain("Claude didn't update");
  await act(async () => checkAiUpdate(claude));
  expect(text()).toContain("Claude didn't update");
  await click(button("Later"));
  expect(card()).toBeNull();
});

it("a failed update offers Try again, which updates again", async () => {
  desktop();
  await checkAiUpdate(claude);
  posts.claudeAgent = () => Promise.resolve({ status: "failed", installed: "2.1.200", latest: "2.1.204" });
  await show(createElement(UpdateBanner));
  await click(button("Update"));
  await settle();
  expect(card()!.dataset.aiUpdate).toBe("failed");
  expect(text()).toContain("Claude didn't update");
  expect(text()).toContain("Claude 2.1.200 still works.");
  expect(button("Later")).toBeDefined();

  posts.claudeAgent = () => Promise.resolve(updated("2.1.204"));
  await click(button("Try again"));
  await settle();
  expect(card()!.dataset.aiUpdate).toBe("done");
  expect(posted()).toHaveLength(2);
});

it("an empty answer is done only when Claude, probed again, answers with the new version", async () => {
  desktop();
  await checkAiUpdate(claude);
  posts.claudeAgent = () => Promise.resolve(null);
  probed = null;
  await show(createElement(UpdateBanner));
  await click(button("Update"));
  await settle();
  expect(card()!.dataset.aiUpdate).toBe("failed");
  expect(text()).toContain("Claude didn't update");

  probed = "2.1.200";
  await click(button("Try again"));
  await settle();
  expect(card()!.dataset.aiUpdate).toBe("failed");

  probed = "2.1.204";
  await click(button("Try again"));
  await settle();
  expect(card()!.dataset.aiUpdate).toBe("done");
  expect(text()).toContain("Claude is up to date");
});

it("the Connections button reads an empty answer the same way", async () => {
  desktop();
  await checkAiUpdate(claude);
  posts.claudeAgent = () => Promise.resolve(null);
  await show(createElement(UsageUpdateAction, { kind: "claudeAgent" }));
  await settle();
  await click(button("Update"));
  await settle();
  expect(host.textContent).toContain("The update didn't finish. You can try again.");

  probed = "2.1.204";
  await click(button("Update"));
  await settle();
  expect(host.textContent).toContain("v2.1.204");
});

let shared: ReturnType<typeof useAiUpdates>;
function ObserveUpdates() {
  shared = useAiUpdates();
  return null;
}

it.each(["fails", "succeeds"])("a Settings request that %s while the card's install runs cannot release Wink's restart", async (outcome) => {
  desktop();
  await checkAiUpdate(claude);
  let finish: (value: Update) => void = () => {};
  posts.claudeAgent = () => new Promise<Update>((resolve) => { finish = resolve; });
  await show(createElement(UpdateBanner), createElement(UsageUpdateAction, { kind: "claudeAgent" }), createElement(ObserveUpdates));
  await settle();
  await click(button("Update"));
  await click(card()!.querySelector('button[title="Dismiss update notice"]'));
  const round = shared.round;
  posts.claudeAgent = async () => {
    if (outcome === "fails") throw new Error("offline");
    return updated("2.1.204");
  };
  await click(host.querySelector("[data-usage-update] button"));
  await settle();
  expect(posted()).toHaveLength(2);
  await act(async () => push({ status: "downloaded", version: "1.0.347", background: true }));
  if (card()?.dataset.aiUpdate === "failed") await click(button("Later"));
  expect(button("Restart to update")).toBeUndefined();
  expect(shared.round).toBe(round);
  expect(shared.updates[0].phase).toBe("updating");
  await act(async () => finish(updated("2.1.204")));
  await settle();
  expect(shared.round).toBeNull();
  expect(shared.updates).toEqual([]);
  expect(button("Restart to update")).toBeUndefined();
});

it("Usage stops offering the version the card installed even with the same snapshot", async () => {
  desktop();
  await checkAiUpdate(claude);
  await show(createElement(UpdateBanner), createElement(UsageUpdateAction, { kind: "claudeAgent" }));
  await settle();
  expect(host.querySelector("[data-usage-update] button")).not.toBeNull();
  await click(button("Update"));
  await settle();
  expect(text()).toContain("Claude is up to date");
  expect(host.querySelector("[data-usage-update] button")).toBeNull();
});

it("Usage shows the installed version after Settings updates until the next check clears the offer", async () => {
  desktop();
  await checkAiUpdate(claude);
  await show(createElement(UsageUpdateAction, { kind: "claudeAgent" }));
  await settle();
  await click(button("Update"));
  await settle();
  expect(host.textContent).toContain("v2.1.204");
  offers.claudeAgent = null;
  await act(async () => checkAiUpdate(claude));
  expect(host.querySelector("[data-usage-update]")).toBeNull();
});

it("a Settings update joins the shared round: Wink's restart waits, and its success clears the card's failure", async () => {
  desktop();
  await checkAiUpdate(claude);
  posts.claudeAgent = () => Promise.resolve({ status: "failed", installed: "2.1.200", latest: "2.1.204" });
  await show(createElement(UpdateBanner), createElement(UsageUpdateAction, { kind: "claudeAgent" }), createElement(ObserveUpdates));
  await settle();
  const cardUpdate = [...host.querySelectorAll<HTMLButtonElement>("[data-ai-update] button")].find((each) => each.textContent?.trim() === "Update");
  await click(cardUpdate);
  await settle();
  expect(card()!.dataset.aiUpdate).toBe("failed");
  expect(text()).toContain("Claude didn't update");
  await act(async () => push({ status: "downloaded", version: "1.0.347", background: true }));

  let finish: (value: Update) => void = () => {};
  posts.claudeAgent = () => new Promise<Update>((resolve) => { finish = resolve; });
  await click(host.querySelector<HTMLElement>("[data-usage-update] button"));
  await settle();
  expect(host.textContent).not.toContain("didn't update");
  expect(host.textContent).not.toContain("is ready");
  expect(button("Restart to update")).toBeUndefined();

  await act(async () => finish(updated("2.1.204")));
  await settle();
  expect(shared.updates.find((each) => each.kind === "claudeAgent")?.phase).toBe("done");
  expect(host.textContent).not.toContain("didn't update");
  expect(host.textContent).toContain("Wink 1.0.347 is ready");
  expect(button("Restart to update")).toBeDefined();
});

it("the sidebar button: labeled Update with the AI's icon, and it brings the card back", async () => {
  desktop();
  await checkAiUpdate(claude);
  await show(createElement(UpdateBanner), createElement(UpdateButton));
  await click(button("Later"));
  expect(card()).toBeNull();
  const pill = host.querySelector<HTMLButtonElement>("[data-update-pill]")!;
  expect(pill.textContent).toBe("Update");
  expect(pill.dataset.updatePill).toBe("claudeAgent");
  expect(pill.title).toBe("Update Claude to 2.1.204");
  expect(pill.querySelector("svg")).not.toBeNull();
  await click(pill);
  expect(text()).toContain("Claude 2.1.204 is available");
});

it("the sidebar button for Wink's ready update reopens the restart card", async () => {
  desktop();
  winkState = { status: "downloaded", version: "1.0.347", background: true };
  await show(createElement(UpdateBanner), createElement(UpdateButton));
  await click(button("Later"));
  expect(host.textContent).not.toContain("is ready");
  const pill = host.querySelector<HTMLButtonElement>("[data-update-pill]")!;
  expect(pill.dataset.updatePill).toBe("wink");
  expect(pill.title).toBe("Restart to update Wink to 1.0.347");
  expect(pill.querySelector(".lucide-refresh-cw")).not.toBeNull();
  await click(pill);
  expect(host.textContent).toContain("Wink 1.0.347 is ready");
});

it("Usage shows the Connections Update button only while that AI has an update", async () => {
  desktop();
  await show(createElement(UsageUpdateAction, { kind: "claudeAgent" }), createElement(UsageUpdateAction, { kind: "codex" }));
  expect(host.querySelector("[data-usage-update]")).toBeNull();
  await act(async () => checkAiUpdate(claude));
  await settle();
  const slots = host.querySelectorAll("[data-usage-update]");
  expect(slots).toHaveLength(1);
  expect(slots[0].querySelector("button")?.title).toBe("Update Claude to 2.1.204");
});

function Checks({ instances }: { instances: InstanceInfo[] }) {
  useAiUpdateChecks(instances, refresh);
  return null;
}

const pill = () => host.querySelector<HTMLElement>("[data-update-pill]");
const dismiss = () => click(card()?.querySelector("button[title]"));

it("the card and pill wait for the last check, so Update all leaves no lone offer after X", async () => {
  desktop();
  offers.codex = "0.148.0";
  offers.geminiAgent = "0.31.0";
  let answer!: (response: Response) => void;
  fetch.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
  posts.codex = () => new Promise(() => {});
  await show(createElement(Checks, { instances: [claude, codex, gemini] }), createElement(UpdateBanner), createElement(UpdateButton));
  await settle();
  expect.soft(card()?.dataset.aiUpdate).toBeUndefined();
  expect.soft(pill()?.title).toBeUndefined();
  await act(async () => answer(reply({ status: "available", installed: "2.1.200", latest: "2.1.204" })));
  await settle();
  expect(pill()?.title).toBe("3 updates available");
  expect(card()?.querySelectorAll("li")).toHaveLength(3);
  await click(button("Update all"));
  await dismiss();
  expect(posted()).toHaveLength(3);
  expect(pill()?.title).toBe("Update");
  expect(card()).toBeNull();
});

it.each(["Update", "Try again"])("%s from the pill after X shows only the AI brought back from Later", async (action) => {
  desktop();
  await checkAiUpdate(claude);
  await show(createElement(UpdateBanner), createElement(UpdateButton));
  vi.useFakeTimers();
  try {
    if (action === "Try again") {
      posts.claudeAgent = async () => ({ status: "failed", installed: "2.1.200", latest: "2.1.204" });
      await click(button("Update"));
      await settle();
    }
    await click(button("Later"));
    offers.codex = "0.148.0";
    offers.geminiAgent = "0.31.0";
    let finishCodex!: (value: Update) => void;
    posts.codex = () => new Promise((resolve) => { finishCodex = resolve; });
    await act(async () => {
      await checkAiUpdate(codex);
      await checkAiUpdate(gemini);
      vi.advanceTimersByTime(HEADS_UP_GAP_MS);
    });
    await act(async () => showUpdates(["codex:0.148.0", "geminiAgent:0.31.0"]));
    await click(button("Update all"));
    await dismiss();
    await act(async () => checkAiUpdate(claude));
    expect(card()).toBeNull();
    expect(pill()?.title).toBe("Update");
    await act(async () => finishCodex(updated("0.148.0")));
    await settle();
    expect(pill()?.dataset.updatePill).toBe("claudeAgent");
    await click(pill());
    let finish!: (value: Update) => void;
    posts.claudeAgent = () => new Promise((resolve) => { finish = resolve; });
    await click(button(action));
    expect(text()).toContain("Updating Claude to 2.1.204");
    expect(pill()?.title).toBe("Update");
    if (action === "Update") {
      await act(async () => finish({ status: "failed", installed: "2.1.200", latest: "2.1.204" }));
      await settle();
      expect(text()).toContain("Claude didn't update");
      expect(pill()?.dataset.updatePill).toBe("claudeAgent");
      await click(button("Try again"));
      expect(text()).toContain("Updating Claude to 2.1.204");
    }
    await act(async () => finish(updated("2.1.204")));
    await settle();
    expect(text()).toContain("Claude is up to date");
    await act(async () => vi.advanceTimersByTime(AI_DONE_CARD_MS));
    expect(card()).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("a tap during a single Update restores progress and leaves a new offer alone", async () => {
  desktop();
  await checkAiUpdate(claude);
  let finish!: (value: Update) => void;
  posts.claudeAgent = () => new Promise((resolve) => { finish = resolve; });
  await show(createElement(UpdateBanner), createElement(UpdateButton));
  await click(button("Update"));
  await dismiss();
  offers.codex = "0.148.0";
  await act(async () => checkAiUpdate(codex));
  expect(posted()).toHaveLength(1);
  expect(pill()?.title).toBe("Update");
  await click(pill());
  expect(text()).toContain("Updating Claude");
  expect(posted()).toHaveLength(1);
  await act(async () => finish(updated("2.1.204")));
  await settle();
  expect(pill()?.dataset.updatePill).toBe("codex");
  await dismiss();
  await click(pill());
  expect(text()).toContain("Codex 0.148.0 is available");
  expect(posted()).toHaveLength(1);
});

it("Update all with Wink picks up a new AI before the last check answers and waits for it to restart", async () => {
  desktop();
  winkState = { status: "downloaded", version: "1.0.347", background: true };
  await checkAiUpdate(claude);
  let finish!: (value: Update) => void;
  let finishCodex!: (value: Update) => void;
  posts.claudeAgent = () => new Promise((resolve) => { finish = resolve; });
  posts.codex = () => new Promise((resolve) => { finishCodex = resolve; });
  await show(createElement(UpdateBanner), createElement(UpdateButton));
  await click(button("Update all"));
  await dismiss();
  offers.codex = "0.148.0";
  let answer!: (response: Response) => void;
  fetch.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
  await act(async () => root!.render(createElement(I18nProvider, null,
    createElement(UpdateBanner), createElement(UpdateButton), createElement(Checks, { instances: [claude, codex] }))));
  await settle();
  expect(posted()).toHaveLength(2);
  await act(async () => finish(updated("2.1.204")));
  await act(async () => answer(reply(null)));
  await settle();
  expect(button("Restart to update")).toBeUndefined();
  expect(card()).toBeNull();
  await act(async () => finishCodex(updated("0.148.0")));
  await settle();
  expect(button("Restart to update")).toBeUndefined();
});

it.each([false, true])("Update all includes an AI found on re-probe, closed: %s", async (closed) => {
  desktop();
  offers = { claudeAgent: null, codex: "0.148.0", geminiAgent: "0.31.0" };
  let finish!: (value: Update) => void;
  posts.codex = () => new Promise((resolve) => { finish = resolve; });
  posts.geminiAgent = async () => {
    offers.claudeAgent = "2.1.204";
    offers.geminiAgent = null;
    return updated("0.31.0");
  };
  posts.claudeAgent = async () => ({ status: "failed", installed: "2.1.200", latest: "2.1.204" });
  function Reprobe() {
    const [version, setVersion] = useState("0.30.0");
    useAiUpdateChecks([claude, codex, instance("geminiAgent", "Gemini", version)], async () => setVersion("0.31.0"));
    return null;
  }
  await show(createElement(Reprobe), createElement(UpdateBanner), createElement(UpdateButton));
  await settle();
  await click(button("Update all"));
  if (closed) await dismiss();
  await settle();
  expect(pill()?.title).toBe("Update");
  expect(posted()).toContain("/api/instances/claudeAgent-main/update");
  if (closed) expect(card()).toBeNull();
  else expect(card()?.querySelectorAll("li")).toHaveLength(3);
  await act(async () => finish(updated("0.148.0")));
  await settle();
  if (closed) {
    expect(card()).toBeNull();
    await click(pill());
  }
  expect(text()).toContain("Claude didn't update");
  expect(pill()?.dataset.updatePill).toBe("claudeAgent");
});

it("checks installed AIs once each, never extra accounts, when Wink opens", async () => {
  desktop();
  const main = { ...claude, accountOf: "claudeAgent-main" };
  const account = instance("claudeAgent", "Claude 2", "2.1.200", { instanceId: "claudeAgent-2", accountOf: "claudeAgent-main" });
  const missing = instance("grokAgent", "Grok", "1.0.0", { snapshot: { state: "unavailable" } });
  await show(createElement(Checks, { instances: [main, account, codex, missing] }));
  await settle();
  expect(fetch.mock.calls.map(([path]) => path)).toEqual(["/api/instances/claudeAgent-main/update", "/api/instances/codex-main/update"]);
});

it("phones stay quiet: no checks, no card, no sidebar button, no Usage button", async () => {
  await show(createElement(Checks, { instances: [claude, codex] }), createElement(UpdateBanner), createElement(UpdateButton), createElement(UsageUpdateAction, { kind: "claudeAgent" }));
  await settle();
  expect(fetch).not.toHaveBeenCalled();
  expect(host.innerHTML).toBe("");
});

it.each([false, true])("after X the spinning Update button restores AI progress (icon only %s)", async (iconOnly) => {
  desktop();
  posts.claudeAgent = () => new Promise(() => {});
  await checkAiUpdate(claude);
  await show(createElement(UpdateBanner), createElement(UpdateButton, { iconOnly }));
  await click(button("Update"));
  await dismiss();
  expect(card()).toBeNull();
  expect(pill()?.querySelector(".motion-safe\\:animate-spin")).toBeTruthy();
  await click(pill());
  expect(card()?.dataset.aiUpdate).toBe("updating");
  expect(posted()).toHaveLength(1);
});

const bar = () => card()?.querySelector<HTMLElement>('[role="progressbar"]');
const fill = () => bar()?.querySelector<HTMLElement>("div");
const updating = (more: Partial<ProviderUpdate> = {}): Update => ({ status: "updating", installed: "2.1.200", latest: "2.1.204", ...more });
const failure = (more: Partial<ProviderUpdate> = {}): Update => ({ status: "failed", installed: "2.1.200", latest: "2.1.204", ...more });
/** Lets the page read a running update's progress once more. */
const tick = async () => {
  await act(async () => { await vi.advanceTimersByTimeAsync(AI_PROGRESS_MS); });
  await settle();
};
async function whileTimed(run: () => Promise<void>) {
  vi.useFakeTimers();
  try { await run(); } finally { vi.useRealTimers(); }
}

it("shows the real download like Wink's own card, never going back, then the install", () => whileTimed(async () => {
  desktop();
  let finish: (value: Update) => void = () => {};
  posts.claudeAgent = () => new Promise<Update>((resolve) => { finish = resolve; });
  await checkAiUpdate(claude);
  await show(createElement(UpdateBanner));
  await click(button("Update"));
  const percent = async (value: number) => {
    states.claudeAgent = updating({ stage: "download", percent: value });
    await tick();
    return [fill()?.style.width, bar()?.getAttribute("aria-valuenow")];
  };
  states.claudeAgent = updating({ stage: "download" });
  await tick();
  expect(text()).toContain("Starting download…");
  const moving = bar()!.firstElementChild!;
  expect(await percent(12)).toEqual(["12%", "12"]);
  // The same element would slide back from the moving stretch's 40%.
  expect(bar()!.contains(moving)).toBe(false);
  const known = bar()!.firstElementChild;
  expect(text()).toContain("12%");
  expect(await percent(42)).toEqual(["42%", "42"]);
  expect(bar()!.firstElementChild).toBe(known);
  expect(text()).toContain("42%");
  expect(text()).toContain("You can close this. Updates keep going.");
  expect(await percent(30)).toEqual(["42%", "42"]);
  states.claudeAgent = updating({ stage: "install" });
  await tick();
  expect(text()).toContain("Installing…");
  expect(text()).not.toContain("%");
  expect(fill()?.className).toContain("animate-bar-sweep");
  expect(await percent(50)).toEqual(["", null]);
  await act(async () => finish(updated("2.1.204")));
  await settle();
  expect(text()).toContain("Claude is up to date");
}));

it("without a published size the bar keeps moving, and with reduced motion it fills instead of standing still at a part", async () => {
  desktop();
  posts.claudeAgent = () => new Promise(() => {});
  await checkAiUpdate(claude);
  await show(createElement(UpdateBanner));
  await click(button("Update"));
  expect(text()).toContain("Updating…");
  expect(fill()?.className).toContain("animate-bar-sweep");
  expect(fill()?.className).not.toContain("w-1/4");
  expect(fill()?.className).toContain("motion-reduce:w-full");
});

it("after a window reload shows the running update, not a new offer, until it ends", () => whileTimed(async () => {
  desktop();
  states.claudeAgent = updating({ stage: "download", percent: 42 });
  await show(createElement(Checks, { instances: [claude] }), createElement(UpdateBanner));
  await settle();
  expect(card()?.dataset.aiUpdate).toBe("updating");
  expect(text()).toContain("42%");
  expect(button("Update")).toBeUndefined();
  states.claudeAgent = updating({ stage: "download", percent: 77 });
  await tick();
  expect(text()).toContain("77%");
  probed = "2.1.204";
  states.claudeAgent = null;
  await tick();
  expect(text()).toContain("Claude is up to date");
  expect(posted()).toEqual([]);
}));

it.each([
  ["en", "space", "This computer has no space left."], ["en", "offline", "There's no internet connection."],
  ["en", "stopped", "The download stopped before it finished."], ["en", "blocked", "This computer blocked the installer."],
  ["ko", "space", "이 컴퓨터에 남은 공간이 없어요."], ["ko", "stopped", "다운로드가 끝나기 전에 멈췄어요."],
] as const)("a failed update says why (%s, %s) and stays through checks and a reload", async (locale, reason, words) => {
  localStorage.setItem("omb-locale", locale);
  desktop();
  states.claudeAgent = failure({ reason });
  try {
    for (let reload = 0; reload < 2; reload++) {
      await show(createElement(Checks, { instances: [claude] }), createElement(UpdateBanner));
      await settle();
      await act(async () => checkAiUpdate(claude));
      expect(card()?.dataset.aiUpdate).toBe("failed");
      expect(text()).toContain(words);
      expect(text()).toContain("2.1.200");
      await act(async () => root?.unmount());
      resetAiUpdates();
    }
  } finally {
    localStorage.removeItem("omb-locale");
  }
});

it("says why a pressed update failed, and Later tells Wink to let it go", async () => {
  desktop();
  posts.claudeAgent = async () => failure({ reason: "stopped" });
  await checkAiUpdate(claude);
  await show(createElement(UpdateBanner));
  await click(button("Update"));
  await settle();
  states.claudeAgent = failure({ reason: "stopped" });
  await act(async () => checkAiUpdate(claude));
  expect(text()).toContain("Claude didn't update");
  expect(text()).toContain("The download stopped before it finished. Claude 2.1.200 still works.");
  await click(button("Later"));
  expect(card()).toBeNull();
  expect(fetch.mock.calls.filter(([, init]) => init?.method === "DELETE").map(([path]) => path)).toEqual(["/api/instances/claudeAgent-main/update"]);
});

it("keeps following an install whose answer was lost", () => whileTimed(async () => {
  desktop();
  await checkAiUpdate(claude);
  posts.claudeAgent = async () => { throw new TypeError("network"); };
  states.claudeAgent = updating({ stage: "download", percent: 60 });
  await show(createElement(UpdateBanner));
  await click(button("Update"));
  await settle();
  await tick();
  expect(card()?.dataset.aiUpdate).toBe("updating");
  expect(text()).toContain("60%");
  states.claudeAgent = failure({ reason: "offline" });
  await tick();
  expect(text()).toContain("There's no internet connection.");
}));

it("Update all shows each AI's own state", () => whileTimed(async () => {
  desktop();
  offers.codex = "0.148.0";
  offers.geminiAgent = "0.31.0";
  posts.claudeAgent = posts.codex = () => new Promise(() => {});
  posts.geminiAgent = async () => failure({ latest: "0.31.0", reason: "blocked" });
  for (const each of [claude, codex, gemini]) await checkAiUpdate(each);
  await show(createElement(UpdateBanner));
  await click(button("Update all"));
  states.claudeAgent = updating({ stage: "download", percent: 42 });
  states.codex = { status: "updating", installed: "0.147.0", latest: "0.148.0" };
  await tick();
  expect(iconLabels()).toEqual(expect.arrayContaining(["Claude 2.1.204: 42%", "Codex 0.148.0: Updating…", "Gemini 0.31.0: This computer blocked the installer."]));
  expect(card()?.querySelector("ul")?.textContent).toBe("42%");
}));

it("Settings shows an update already running elsewhere as busy, not as an offer", async () => {
  desktop();
  states.claudeAgent = updating({ stage: "download", percent: 42 });
  await checkAiUpdate(claude);
  await show(createElement(UsageUpdateAction, { kind: "claudeAgent" }));
  await settle();
  const action = host.querySelector<HTMLButtonElement>("[data-usage-update] button");
  expect(action?.disabled).toBe(true);
  expect(action?.textContent).toBe("Updating…");
  expect(posted()).toEqual([]);
});

/** Presses Update in Settings; the answer to that press stays away until `late`. */
async function pressInSettings() {
  desktop();
  let late: (value: Update) => void = () => {};
  posts.claudeAgent = () => new Promise<Update>((resolve) => { late = resolve; });
  await checkAiUpdate(claude);
  await show(createElement(UsageUpdateAction, { kind: "claudeAgent" }), createElement(ObserveUpdates));
  await settle();
  await click(host.querySelector("[data-usage-update] button"));
  return { busy: () => host.querySelector<HTMLButtonElement>("[data-usage-update] button")?.disabled === true, late: (value: Update) => act(async () => late(value)) };
}

it.each<[string, (Update | null)[], string, string]>([
  ["is updated by the first progress answer", [updated("2.1.204")], "2.1.204", "v2.1.204"],
  ["is updated", [updating(), updated("2.1.204")], "2.1.204", "v2.1.204"],
  ["no longer runs and the new version answers", [updating(), null], "2.1.204", "v2.1.204"],
  ["no longer runs and the old version answers", [updating(), null], "2.1.200", "The update didn't finish. You can try again."],
  ["failed by the first progress answer", [failure()], "2.1.200", "The update didn't finish. You can try again."],
  ["failed", [updating(), failure()], "2.1.200", "The update didn't finish. You can try again."],
])("ends an update once whose own answer never comes when it %s", (_name, answers, version, words) => whileTimed(async () => {
  const { busy, late } = await pressInSettings();
  probed = version;
  for (const answer of answers) {
    expect(busy()).toBe(true);
    states.claudeAgent = answer;
    await tick();
  }
  expect(busy()).toBe(false);
  expect(host.textContent).toContain(words);
  const ended = shared;
  await late(words.startsWith("v") ? failure() : updated("2.1.204"));
  await settle();
  expect(shared).toBe(ended);
  expect(host.textContent).toContain(words);
  expect(posted()).toHaveLength(1);
}));

it.each<[string, Update | null | undefined, Update | null | undefined]>([
  ["the offer it was pressed on", undefined, undefined],
  ["no release, as none can be read", undefined, null],
  ["the failure before it", failure(), failure()],
  ["an older version's update", undefined, updated("2.1.203")],
])("never ends an update the server has not started yet and that still answers with %s", (_name, before, early) => whileTimed(async () => {
  states.claudeAgent = before;
  const { busy, late } = await pressInSettings();
  for (const answer of [early, early, updating(), updating({ stage: "install" })]) {
    states.claudeAgent = answer;
    await tick();
    expect(busy()).toBe(true);
    expect(shared.updates[0]!.phase).toBe("updating");
  }
  await late(updated("2.1.204"));
  await settle();
  expect(host.textContent).toContain("v2.1.204");
}));

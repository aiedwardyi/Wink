import "./ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { applyLocale } from "@/lib/i18n";
import type { Bot, Message } from "@/state/store";
import { BotListItem } from "./SidebarConversations";

const store = vi.hoisted(() => ({ state: {} as Record<string, unknown>, dispatch: vi.fn() }));
vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), useStore: () => store }));
vi.mock("./Avatar", () => ({ BotAvatar: () => null }));

afterEach(() => { applyLocale("en"); });

it.each(["en", "ko"] as const)("counts two working and one waiting, then restores the list model when all finish in %s", async (locale) => {
  applyLocale(locale);
  const workers = [["ALPHA", "aaaaaaaa-1"], ["BETA", "bbbbbbbb-1"], ["GUIDE", "cccccccc-1"]] as const;
  const launches: Message[] = workers.map(([nick, session], index) => ({ id: `launch-${nick}`, at: index + 1, role: "bot", kind: "launch", text: `Launched ${nick} | Muse 1.3 | high\nSession: ${session}` }));
  const waiting: Message = { id: "waiting", at: 4, role: "bot", kind: "note", text: "[pane cccccccc] [GUIDE | Muse 1.3 | high] from Ada (ada): BLOCKED GUIDE branch=x sha=y dirty=no" };
  const bot = { id: "ada", name: "Ada", threadId: "thread", messages: [...launches, waiting], modelSelection: { instanceId: "muse", model: "muse-spark-1.3" } } as Bot;
  store.state = { bots: [bot], instances: [{ instanceId: "muse", driverKind: "museAgent", models: { options: [{ id: "muse-spark-1.3", label: "Muse 1.3" }] } }], config: {}, terminalAttention: {}, terminalPanes: { ada: workers.map(([nick]) => `${nick} | Muse 1.3 | high`) }, routineRuns: [], selectedId: "ada" };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const render = async () => { await act(async () => root.render(createElement(BotListItem, { bot, density: "comfortable", onMenu: () => {} }))); };
  try {
    await render();
    expect(host.querySelector("[data-sidebar-worker-status]")?.textContent).toBe(locale === "en" ? "3 workers" : "작업자 3개");
    expect(host.querySelector("[data-sidebar-model-row]")).toBeNull();
    expect(host.querySelector("[data-sidebar-worker-panes]")).toBeNull();
    expect(host.textContent).not.toContain(">_");
    bot.messages = [...bot.messages, ...workers.map(([nick, session], index): Message => ({ id: `done-${nick}`, at: index + 5, role: "bot", kind: "note", text: `[pane ${session.slice(0, 8)}] [${nick} | Muse 1.3 | high] from Ada (ada): DONE ${nick} branch=x sha=y dirty=no` }))];
    await render();
    expect(host.querySelector("[data-sidebar-worker-status]")).toBeNull();
    expect(host.querySelector("[data-sidebar-model-label]")?.textContent).toContain("Muse 1.3");
    store.state.terminalPanes = {};
    await render();
    expect(host.querySelector("[data-sidebar-model-label]")?.textContent).toContain("Muse 1.3");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it.each(["icons", "comfortable"] as const)("counts only active helpers on the %s avatar, including paged launches", async density => {
  const row = (id: string, state: NonNullable<Message["helper"]>["state"]): Message => ({
    id, at: 1, role: "bot", kind: "launch", helper: { state, title: "Review", driver: "codex", model: null, prompt: null, result: null, progress: null },
  });
  const pane: Message = { id: "build", at: 1, role: "bot", kind: "launch", text: "Launched Build | Muse 1.3 | high\nSession: 10000000-1" };
  // SAFETY: The sidebar reads only identity, model and worker records from this fixture.
  const bot = { id: "ada", name: "Ada", threadId: "thread", messages: [pane, row("h", "working"), row("x", "done")],
    workerHistory: [row("h", "starting"), row("y", "waiting")], modelSelection: { instanceId: "codex", model: "test" } } as Bot;
  store.state = { bots: [bot], instances: [], config: {}, terminalAttention: {}, terminalPanes: { ada: ["Build | Muse 1.3 | high"] }, routineRuns: [] };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const render = async () => {
    await act(async () => root.render(createElement(BotListItem, { bot, density, onMenu: () => {} })));
    return host.querySelector("[data-sidebar-worker-count]")?.textContent;
  };
  try {
    expect(await render()).toBe("3");
    const done = row("h", "done");
    done.helper!.replyActive = true;
    bot.messages = [pane, done, row("y", "failed")];
    expect(await render()).toBe("3");
    bot.messages = [pane, row("h", "done"), row("y", "failed")];
    expect(await render()).toBe("2");
    bot.messages = [...bot.messages, { id: "next", at: 2, role: "user", kind: "text", text: "Next" }];
    expect(await render()).toBe("1");
    store.state.terminalPanes = {};
    expect(await render()).toBeUndefined();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("says 7 workers with seven panes open", async () => {
  const nicks = Array.from({ length: 7 }, (_, i) => `W${i}`);
  const launches: Message[] = nicks.map((nick, index) => ({ id: `launch-${nick}`, at: index + 1, role: "bot", kind: "launch", text: `Launched ${nick} | Muse 1.3 | high\nSession: ${index}0000000-1` }));
  const bot = { id: "ada", name: "Ada", threadId: "thread", messages: launches, modelSelection: { instanceId: "muse", model: "muse-spark-1.3" } } as Bot;
  store.state = { bots: [bot], instances: [], config: {}, terminalAttention: {}, terminalPanes: { ada: nicks.map((nick) => `${nick} | Muse 1.3 | high`) }, routineRuns: [], selectedId: "ada" };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(BotListItem, { bot, density: "comfortable", onMenu: () => {} })));
    expect(host.querySelector("[data-sidebar-worker-status]")?.textContent).toBe("7 workers");
    expect(host.textContent).not.toContain(">_");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

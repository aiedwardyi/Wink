import "./ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { applyLocale } from "@/lib/i18n";
import type { Bot, Message } from "@/state/store";
import { BotListItem } from "./SidebarConversations";

const store = vi.hoisted(() => ({ state: {} as Record<string, unknown>, dispatch: vi.fn() }));
vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), useStore: () => store, useStoreDispatch: () => store.dispatch, useStoreRead: () => () => store.state, useStoreSelect: (select: (state: unknown) => unknown) => select(store.state) }));
vi.mock("./Avatar", () => ({ BotAvatar: () => null }));

afterEach(() => { applyLocale("en"); });

it.each(["en", "ko"] as const)("counts two working and one waiting, then restores the list model when all finish in %s", async (locale) => {
  applyLocale(locale);
  const workers = [["ALPHA", "aaaaaaaa-1"], ["BETA", "bbbbbbbb-1"], ["GUIDE", "cccccccc-1"]] as const;
  const launches: Message[] = workers.map(([nick, session], index) => ({ id: `launch-${nick}`, at: index + 1, role: "bot", kind: "launch", text: `Launched ${nick} | Muse 1.3 | high\nSession: ${session}` }));
  const waiting: Message = { id: "waiting", at: 4, role: "bot", kind: "note", text: "[pane cccccccc] [GUIDE | Muse 1.3 | high] from Ada (ada): BLOCKED GUIDE branch=x sha=y dirty=no" };
  const bot = { id: "ada", name: "Ada", threadId: "thread", messages: [...launches, waiting], modelSelection: { instanceId: "muse", model: "muse-spark-1.3" } } as Bot;
  store.state = { bots: [bot], instances: [{ instanceId: "muse", driverKind: "museAgent", models: { options: [{ id: "muse-spark-1.3", label: "Muse 1.3" }] } }], config: {}, terminalAttention: {}, terminalThreads: { ada: workers.map(([nick, sessionId]) => ({ sessionId, label: `${nick} | Muse 1.3 | high` })) }, routineRuns: [], selectedId: "ada" };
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
    store.state.terminalThreads = {};
    await render();
    expect(host.querySelector("[data-sidebar-model-label]")?.textContent).toContain("Muse 1.3");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it.each([false, true])("reads a worker by thread only on older PCs (bot key present = %s)", async current => {
  const label = "GUIDE | Muse 1.3 | high", sessionId = "cccccccc-1";
  const launch: Message = { id: "launch", at: 1, role: "bot", kind: "launch", text: `Launched ${label}\nSession: ${sessionId}` };
  const bot = { id: "ada", name: "Ada", threadId: "thread", messages: [launch], modelSelection: { instanceId: "muse", model: "muse-spark-1.3" } } as Bot;
  const terminalThreads = { thread: [{ sessionId, label }], ...(current && { ada: [] }) };
  store.state = { bots: [bot], instances: [], config: {}, terminalAttention: {}, terminalThreads, routineRuns: [], selectedId: "other" };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(BotListItem, { bot, density: "comfortable", onMenu: () => {} })));
    expect(host.querySelector("[data-sidebar-worker-status]")?.textContent).toBe(current ? undefined : "1 worker");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("says 7 workers with seven panes open", async () => {
  const nicks = Array.from({ length: 7 }, (_, i) => `W${i}`);
  const launches: Message[] = nicks.map((nick, index) => ({ id: `launch-${nick}`, at: index + 1, role: "bot", kind: "launch", text: `Launched ${nick} | Muse 1.3 | high\nSession: ${index}0000000-1` }));
  const bot = { id: "ada", name: "Ada", threadId: "thread", messages: launches, modelSelection: { instanceId: "muse", model: "muse-spark-1.3" } } as Bot;
  store.state = { bots: [bot], instances: [], config: {}, terminalAttention: {}, terminalThreads: { ada: nicks.map((nick, index) => ({ sessionId: `${index}0000000-1`, label: `${nick} | Muse 1.3 | high` })) }, routineRuns: [], selectedId: "ada" };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(BotListItem, { bot, density: "comfortable", onMenu: () => {} })));
    expect(host.querySelector("[data-sidebar-worker-status]")?.textContent).toBe("7 workers");
    store.state.terminalThreads = { ada: [{ sessionId: "00000000-1", label: "W0" }], group: [{ sessionId: "10000000-1", label: "W1" }] };
    await act(async () => root.render(createElement(BotListItem, { bot, density: "comfortable", onMenu: () => {} })));
    expect(host.querySelector("[data-sidebar-worker-status]")?.textContent).toBe("1 worker");
    store.state.terminalThreads = { group: [{ sessionId: "10000000-1", label: "W1" }] };
    await act(async () => root.render(createElement(BotListItem, { bot, density: "comfortable", onMenu: () => {} })));
    expect(host.querySelector("[data-sidebar-worker-status]")).toBeNull();
    expect(host.textContent).not.toContain(">_");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("shows the active helper count on the icon itself", async () => {
  applyLocale("en");
  const workers = [["LEAF", "aaaaaaaa-1"], ["ROOT", "bbbbbbbb-1"]] as const;
  const messages: Message[] = workers.map(([nick, session], index) => ({ id: nick, at: index + 1, role: "bot", kind: "launch",
    text: `Launched ${nick} | Muse 1.3 | high\nSession: ${session}` }));
  const bot = { id: "fern", name: "Fern", threadId: "sprig", messages, modelSelection: { instanceId: "muse", model: "muse-spark-1.3" } } as Bot;
  const terminalThreads = { sprig: workers.map(([nick, sessionId]) => ({ sessionId, label: `${nick} | Muse 1.3 | high` })) };
  store.state = { bots: [bot], instances: [], config: {}, terminalAttention: {}, terminalThreads, routineRuns: [], selectedId: "fern" };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    const render = (density: "comfortable" | "icons") => act(async () => root.render(createElement(BotListItem, { bot, density, onMenu: () => {} })));
    await render("comfortable");
    expect(host.querySelector("[data-sidebar-worker-status]")?.textContent).toBe("2 workers");
    await render("icons");
    const label = host.querySelector("[data-sidebar-worker-status]")!;
    expect(label.closest(".hidden")).toBeTruthy();
    const avatar = label.closest(".hidden")!.previousElementSibling!;
    expect(avatar.textContent).toContain("2");
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

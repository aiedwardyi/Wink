// @vitest-environment happy-dom
import { act, createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { Bot, Message } from "@/state/store";
import { postedCard, transcriptCard } from "../../shared/chat-cards";
import { ChatFrameCards } from "./ChatFrameCards";
import { ChatCards } from "./ChatCards";

const dispatch = vi.hoisted(() => vi.fn());
const useStore = vi.hoisted(() => vi.fn(() => ({ dispatch, state: { routineRuns: [], instances: [{ snapshot: { account: "plan-owner" } }] } })));
vi.mock("@/state/store", async importOriginal => ({
  ...await importOriginal<typeof import("@/state/store")>(), useStoreDispatch: () => dispatch, useOptionalStoreDispatch: () => dispatch, useStore,
}));
afterEach(() => { dispatch.mockReset(); useStore.mockClear(); vi.unstubAllGlobals(); });

const bot: Bot = {
  id: "one", threadId: "thread", name: "Notebook", title: "", description: "", notifications: false,
  color: "blue", unread: false, modelSelection: { instanceId: "codex", model: "first" }, messages: [],
};

function approval(tool: string, id = "decision"): Message {
  const routine = { name: "Morning", instructions: "Read updates", durationMinutes: 15, runOn: "maus" as const,
    schedule: { type: "daily" as const, time: "09:00", weekdays: [1] } };
  return {
    id, at: 1, role: "bot", kind: "options",
    card: {
      requestId: id, tool, title: "Review", subtitle: "Read updates", options: ["Allow", "Deny"], allowKey: "key",
      routineRequest: tool.endsWith("_routine") ? {
        version: 1, requestId: id, createdAt: 1, threadId: bot.threadId, botId: bot.id,
        operation: tool === "schedule_routine" ? { action: "create", routine }
          : { action: "update", routineId: "morning", expectedUpdatedAt: 1, changes: { name: "Morning" } },
      } : undefined,
    },
  };
}

function render(...rows: Message[]) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const frame = document.body.appendChild(document.createElement("iframe"));
  const doc = frame.contentDocument!;
  onTestFinished(() => { act(() => root.unmount()); frame.remove(); });
  const show = (...messages: Message[]) => act(() => {
    const current = { ...bot, messages };
    doc.winkRows = new Map(messages.filter(transcriptCard).map(card => ["saved-" + card.id, { card }]));
    doc.body.innerHTML = [...doc.winkRows.keys()].map(id => `<div data-message-role="assistant" data-message-id="${id}"></div>`).join("");
    root.render(createElement(Fragment, null, createElement(ChatCards, { bot: current, chatDocument: doc }),
      createElement(ChatFrameCards, { bot: current, doc, threadId: bot.threadId, key: messages.map(row => row.id).join() + doc.winkRows.size })));
  });
  show(...rows);
  const choices = () => [...host.querySelectorAll<HTMLButtonElement>("[data-pending-approval] button")];
  const button = (label: string) => choices().find(b => b.textContent === label)!;
  return { host, chat: doc.body, show, choices, button };
}

const question: Message = { id: "ask", at: 1, role: "bot", kind: "options",
  card: { askUser: true, title: "Choose", subtitle: "Which day?", options: ["Monday", "Friday"] } };

it("folds the pinned question on typing, lets the person reopen it and dismisses it for this bot", () => {
  const { host, chat } = render(question);
  const control = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  expect(control("Fold question")).toBeTruthy();
  const editor = chat.appendChild(document.createElement("div"));
  editor.dataset.testid = "composer-editor";
  editor.textContent = "Checking";
  act(() => { editor.dispatchEvent(new Event("input", { bubbles: true })); });
  expect(control("Expand question")).toBeTruthy();
  act(() => control("Expand question")!.click());
  act(() => control("Fold question")!.click());
  act(() => control("Dismiss question")!.click());
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "dismissCard", botId: bot.id, messageId: question.id });
});

it("folds a waiting question when the chat moves on", () => {
  const ask = { ...question, id: "another" };
  const { host, show } = render(ask);
  show(ask, { id: "next", at: 2, role: "bot", kind: "text", text: "More details" });
  expect(host.querySelector("[data-question-row]")).toBeTruthy();
});

it("leaves a shown picture out of the strip and keeps a connector", () => {
  const picture: Message = { id: "pic", role: "bot", kind: "screen", at: 2, image: "shot.png", text: "Purple hills", shown: true };
  const connector: Message = {
    id: "mail", role: "bot", kind: "connector", at: 3,
    connector: { slug: "gmail", label: "Gmail", description: "Read your mail", status: "required", resumeKey: "k1" },
  };
  expect(postedCard(picture)).toBe(false);
  expect(postedCard(connector)).toBe(true);
  const { host } = render({ id: "user", role: "user", kind: "text", text: "hi", at: 1 }, picture, connector);
  expect(host.textContent).not.toContain("Purple hills");
  expect(host.textContent).toContain("Gmail");
});

it("keeps each Agentic Mode line in the chat after the next reply", () => {
  const line = (id: string, name: string): Message => ({ id, at: 2, role: "bot", kind: "activity", tool: { name: "error: " + name, ok: false } });
  const asked: Message = { id: "asked", role: "user", kind: "text", text: "Go on", at: 1 };
  const paused = line("paused", "Agentic Mode paused: two tries made no progress");
  const waiting = line("waiting", "Agentic Mode is waiting: Which repo?");
  const failed = line("failed", "spawn failed");
  expect([paused, waiting, failed].map(postedCard)).toEqual([true, true, false]);
  const { host, chat, show } = render(asked, paused, waiting, failed);
  expect(host.querySelector("[data-chat-cards]")).toBeNull();
  expect(chat.textContent).toContain("Agentic Mode is waiting: Which repo?");
  expect(chat.textContent).toContain("Agentic Mode paused: two tries made no progress");
  show(asked, paused, waiting, { ...asked, id: "answer", role: "bot" });
  expect(chat.querySelectorAll("[data-wink-card]")).toHaveLength(2);
});

it("keeps the limit in the chat without the account name and only retries the latest failure", () => {
  const asked: Message = { id: "asked", role: "user", kind: "text", text: "Go on", at: 1 };
  const limit: Message = { id: "limit", at: 2, role: "bot", kind: "activity",
    tool: { name: "error: You've hit your session limit for plan-owner", ok: false, usageLimit: { resetsAt: null } } };
  const { host, chat, show } = render(asked);
  // A chat without a limit must not redraw with every change elsewhere in the app.
  expect(useStore).not.toHaveBeenCalled();
  show(asked, limit);
  expect(host.querySelector("[data-chat-cards]")).toBeNull();
  expect(chat.textContent).toContain("session limit");
  expect(chat.textContent).not.toContain("plan-owner");
  expect(chat.ownerDocument.querySelectorAll("style[data-card-styles]")).toHaveLength(1);
  const click = (selector: string) => act(() => chat.querySelector<HTMLButtonElement>(selector)!.click());
  click("[data-all-usage]");
  expect(dispatch).toHaveBeenLastCalledWith({ type: "toggleAppSettings", open: true, section: "usage" });
  click("button:not([data-all-usage])");
  expect(dispatch).toHaveBeenLastCalledWith({ type: "editMessage", botId: bot.id, messageId: asked.id, text: asked.text });
  show(asked, limit, { ...asked, id: "next", at: 3 });
  expect(chat.textContent).toContain("session limit");
  expect(chat.querySelectorAll("button")).toHaveLength(1);
});

it.each(["schedule_routine", "manage_routine"])("answers %s once and uses the server's settled line", tool => {
  const row = approval(tool);
  const { host, chat, show, choices, button } = render(row);
  expect(choices().map(b => b.textContent)).toEqual(["Cancel", "Confirm"]);
  expect(host.textContent?.match(/Read updates/g)).toHaveLength(1);
  const confirm = button("Confirm");
  act(() => { confirm.click(); confirm.click(); });
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    type: "decideRequest", threadId: bot.threadId, requestId: row.id, behavior: "allow",
  }));
  show({ ...row, card: { ...row.card!, answered: "allow" } });
  expect(choices()).toHaveLength(0);
  expect(host.querySelector("[data-chat-cards]")).toBeNull();
  expect(chat.textContent).toContain(tool === "schedule_routine" ? "Routine scheduled" : "Routine updated");
});

it.each(["allow", "deny"])("uses the %s decision from another PC even if this window just tapped", answered => {
  const row = approval("schedule_routine");
  const { show, chat, choices, button } = render(row);
  expect(button("Cancel")).toBeTruthy();
  const stale = button("Confirm");
  act(() => button("Cancel").click());
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ behavior: "deny", requestId: row.id }));
  show({ ...row, card: { ...row.card!, answered } });
  act(() => stale.click());
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(choices()).toHaveLength(0);
  expect(chat.textContent).toContain(answered === "deny" ? "Cancelled" : "Routine scheduled");
});

it.each(["ask_bot", "delegate_bot", "Bash", "custom"])("keeps %s actionable across a later message and retries a failed response", tool => {
  const row = approval(tool);
  const { button, choices } = render(row, { id: "later", role: "user", kind: "text", text: "Later", at: 2 });
  expect(choices().map(b => b.textContent)).toEqual(["Cancel turn", "Deny", "Always allow", "Allow once"]);
  act(() => button("Deny").click());
  act(() => dispatch.mock.calls[0][0].onError("offline"));
  act(() => button("Always allow").click());
  expect(dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
    type: "decideRequest", threadId: bot.threadId, requestId: row.id, behavior: "allow",
    alwaysAllow: { botId: bot.id, key: "key" },
  }));
});

it("moves to the next open request on a remote answer and stops the correct bot", () => {
  const one = approval("schedule_routine");
  const two = approval("Read", "second");
  const { chat, show, button } = render(one, two);
  expect(button("Confirm")).toBeTruthy();
  show({ ...one, card: { ...one.card!, answered: "deny" } }, two);
  expect(chat.textContent).toContain("Cancelled");
  expect(button("Confirm")).toBeUndefined();
  act(() => button("Cancel turn").click());
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "interrupt", botId: bot.id });
});

it("keeps an older decision in its row after another message", () => {
  const row = approval("schedule_routine");
  const later: Message = { id: "later", role: "user", kind: "text", text: "Later", at: 2 };
  const { host, chat, show } = render(row, later);
  const answered = { ...row, card: { ...row.card!, answered: "allow" } };
  show(answered, later);
  expect(host.textContent).not.toContain("Routine scheduled");
  expect(chat.textContent).toContain("Routine scheduled");
  show(answered, later, { ...later, id: "next" });
  expect(chat.textContent).toContain("Routine scheduled");
});

// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { StoreProvider, type Bot, type Message } from "@/state/store";
import { I18nProvider } from "@/lib/i18n";
import { ApprovalCard } from "./ApprovalCard";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const card = (extra: object): Message => ({
  id: "routine-card", role: "bot", kind: "options", at: 1,
  card: {
    title: "Schedule routine", subtitle: "Weekdays at 09:00", options: ["Confirm", "Cancel"], requestId: "r1", tool: "schedule_routine", answered: "allow",
    routineRequest: {
      version: 1, requestId: "r1", botId: "bot-1", threadId: "thread-1", createdAt: 1, appliedAt: 2,
      operation: { action: "create", routine: { name: "Brief", instructions: "Look.", schedule: { type: "daily", time: "09:00", weekdays: [1] }, runOn: "maus" } },
      ...extra,
    },
  },
});

let unmount: (() => Promise<void>) | null = null;
afterEach(async () => {
  await unmount?.();
  unmount = null;
  FakeEventSource.last = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mount(message: Message, routineId = "routine-1", chat?: Bot) {
  const calls: string[] = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push((init?.method ?? "GET") + " " + url);
    if (url === "/api/routines") return Response.json({ routines: [{ id: routineId }], runs: [] });
    return url === "/api/bots?messages=200" ? Response.json({ bots: [], groups: [], computerControl: {} }) : Response.json({ ok: true });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(ApprovalCard, { message, chat })))));
  await act(async () => {
    FakeEventSource.last?.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "qa:1" }), lastEventId: "qa:1" });
  });
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  return { host, calls, undo: () => [...host.querySelectorAll("button")].find((button) => button.textContent === "Undo") };
}

describe("a routine made without a Confirm", () => {
  it("can be undone from its card", async () => {
    const { calls, undo } = await mount(card({ resultId: "routine-1", atOnce: true }));
    await vi.waitFor(() => expect(undo()).toBeDefined());
    await act(async () => undo()!.click());
    expect(calls).toContain("DELETE /api/routines/routine-1");
    expect(undo()).toBeUndefined();
  });

  it("says it is gone once it was", async () => {
    const { host, undo } = await mount(card({ atOnce: true }));
    expect(host.textContent).toContain("Alarm deleted");
    expect(undo()).toBeUndefined();
  });

  it("has no Undo on a card the person confirmed, or for a routine another PC has", async () => {
    const confirmed = await mount(card({ resultId: "routine-1" }));
    expect(confirmed.undo()).toBeUndefined();
    await unmount?.();
    const elsewhere = await mount(card({ resultId: "routine-1", atOnce: true }), "routine-2");
    expect(elsewhere.undo()).toBeUndefined();
    expect(elsewhere.host.textContent).toContain("Alarm scheduled");
  });
});

it("offers the same two choices in an open alarm card left in the chat", async () => {
  const message = card({});
  delete message.card!.answered;
  const next: Message = { id: "next", at: 2, role: "user", kind: "text", text: "Go on" };
  const { host, calls } = await mount(message, undefined, { threadId: "thread-1", messages: [message, next] } as Bot);
  expect([...host.querySelectorAll("button")].map((button) => button.textContent)).toEqual(expect.arrayContaining(["Confirm", "Cancel"]));
  await act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === "Confirm")!.click());
  expect(calls).toContain("POST /api/threads/thread-1/respond");
});

it("asks nothing inline after the alarm was deleted", async () => {
  const message = card({ operation: { action: "delete", routineId: "gone", expectedUpdatedAt: 1 } });
  delete message.card!.answered;
  const next: Message = { id: "next", at: 2, role: "user", kind: "text", text: "Go on" };
  const { host } = await mount(message, undefined, { threadId: "thread-1", messages: [message, next] } as Bot);
  expect(host.querySelector("button")).toBeNull();
  expect(host.textContent).not.toContain("Waiting for your confirmation");
});

import { describe, expect, it } from "vitest";

import { pendingApprovals } from "./PendingApproval";
import type { Message } from "@/state/store";

const quiz: Message = {
  id: "q",
  role: "bot",
  kind: "options",
  at: 1,
  card: {
    title: "What do you mostly want help with?",
    subtitle: "Pick whatever's closest; we can always expand from there.",
    options: ["Work & projects", "Writing & research"],
  },
};

const approval: Message = {
  id: "ask",
  role: "bot",
  kind: "options",
  at: 2,
  card: {
    title: "Approval needed",
    subtitle: "rm",
    options: ["Allow", "Deny"],
    requestId: "r1",
    tool: "Bash",
  },
};

describe("pendingApprovals first-turn ignore", () => {
  it("does not treat the first-turn quiz as a composer approval", () => {
    expect(pendingApprovals([quiz])).toEqual([]);
  });

  it("stays empty after the first-turn quiz is ignored", () => {
    expect(pendingApprovals([{ ...quiz, card: { ...quiz.card!, dismissed: true } }])).toEqual([]);
  });

  it("drops a live approval once it is dismissed", () => {
    expect(pendingApprovals([approval])).toHaveLength(1);
    expect(pendingApprovals([{ ...approval, card: { ...approval.card!, dismissed: true } }])).toEqual([]);
  });
});

describe("requests when reading back", () => {
  const alarm = (id: string, routineId = id): Message => ({
    ...approval, id,
    card: {
      title: "Pause Brief?", subtitle: "Brief", options: ["Confirm", "Cancel"], requestId: id, tool: "manage_routine",
      routineRequest: {
        version: 1, requestId: id, botId: "a", threadId: "t", createdAt: 1,
        operation: { action: "pause", routineId, expectedUpdatedAt: 1 },
      },
    },
  });
  const typed: Message = { id: "u", role: "user", kind: "text", at: 3, text: "Next" };
  const reply: Message = { ...typed, role: "bot", from: { botId: "b", name: "Bee", color: "blue" } };
  const ids = (messages: Message[], pageHead?: string, pageLines?: string[]) =>
    pendingApprovals(messages, { messages, pageHead, pageLines }).map((p) => p.requestId);

  it("keeps both bots' requests on opening, and only the opened ones after reading back", () => {
    const rows = [alarm("a"), { ...approval, from: reply.from }, reply];
    expect(ids(rows)).toEqual(["a", "r1"]);
    expect(ids(rows, approval.id)).toEqual(["r1"]);
    expect(ids(rows, reply.id, ["a"])).toEqual(["a"]);
  });

  it("keeps a carried permission once when its row arrives and drops it on answer", () => {
    const chat = { messages: [approval, reply], earlierRequests: [approval], pageHead: reply.id };
    expect(pendingApprovals([reply], chat).map(p => p.requestId)).toEqual(["r1"]);
    expect(pendingApprovals(chat.messages, chat)).toHaveLength(1);
    expect(pendingApprovals(chat.messages, { ...chat, messages: [{ ...approval, card: { ...approval.card!, answered: "deny" } }, reply] })).toEqual([]);
  });

  it("leaves a passed alarm in the chat and keeps a waiting permission", () => {
    expect(ids([alarm("a"), approval, typed])).toEqual(["r1"]);
    expect(ids([alarm("a"), typed, alarm("b")])).toEqual(["b"]);
  });

  it("asks only about the newest proposal for each alarm", () => {
    expect(ids([alarm("a"), alarm("b"), alarm("c", "a")])).toEqual(["b", "c"]);
  });

  it("does not ask to pause a deleted or changed alarm", () => {
    const messages = [alarm("a")];
    for (const routines of [[], [{ id: "a", updatedAt: 2 }]]) {
      expect(pendingApprovals(messages, { messages, routines })).toEqual([]);
    }
  });
});

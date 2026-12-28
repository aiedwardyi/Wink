import { describe, expect, it } from "vitest";

import type { Message } from "@/state/store";
import { roomRetry } from "./room-retry";

const msg = (m: Partial<Message>): Message => ({ id: "m1", role: "bot", kind: "text", at: 1, ...m });

const members = [
  { id: "b1", name: "Alice" },
  { id: "b2", name: "Bob" },
];

const singleMember = [{ id: "b1", name: "Alice" }];
const leadGroup = { defaultResponder: { kind: "member" as const, botId: "b1" } };
const everyoneGroup = { defaultResponder: { kind: "everyone" as const } };
const mentionsGroup = { defaultResponder: { kind: "mentions" as const } };

describe("roomRetry", () => {
  const post = msg({ id: "post", from: { botId: "b2", name: "Bob", color: "blue" }, text: "@Alice check this" });
  const error = msg({ id: "error", kind: "activity", from: { botId: "b1", name: "Alice", color: "blue" },
    tool: { name: "error: signed out", signIn: true, ok: false }, turnLineId: post.id });

  it("uses the saved line for Retry after two members trade names", () => {
    const user = msg({ id: "user", role: "user", text: "@Bob help", responderIds: ["b1"] });
    expect(roomRetry([user, { ...error, turnLineId: user.id }], members, mentionsGroup, "room")).toMatchObject({ retryOf: user.id });
  });

  it("retries the bot picked before the words completed another name", () => {
    const user = msg({ id: "user", role: "user", text: "@Alice Kim has it", mentionIds: ["b1"] });
    const roster = [members[0]!, { id: "b2", name: "Alice Kim" }];
    expect(roomRetry([user, { ...error, turnLineId: user.id }], roster, mentionsGroup, "room")).toMatchObject({ mentionIds: ["b1"] });
  });

  it("retries the post that started the turn even after another line arrives", () => {
    const newer = msg({ id: "new", role: "user", text: "@Alice do something else" });
    expect(roomRetry([post, newer, error], members, everyoneGroup, "room")?.text).toBe(post.text);
  });

  it("never falls back to the lead or an older request for an unaddressed post", () => {
    const older = msg({ id: "old", role: "user", text: "@Alice add a row" });
    expect(roomRetry([older, { ...post, text: "Done." }, error], members, leadGroup, "room")).toBeNull();
  });

  it("keeps a direct request retryable through partial text but never past a completed answer", () => {
    const user = msg({ id: "user", role: "user", text: "@Alice add a row" });
    const partial = msg({ from: error.from, turnLineId: user.id, text: "Adding..." });
    const failure = { ...error, turnLineId: user.id };
    expect(roomRetry([user, partial, failure], members, leadGroup, "room")?.text).toBe(user.text);
    expect(roomRetry([user, { ...partial, turnEnd: true }, failure], members, leadGroup, "room")).toBeNull();
  });

  it("never sends a guest's words as an order", () => {
    const user = msg({ id: "user", role: "user", text: "@Alice add a row" });
    const guest = msg({ id: "guest", role: "user", text: "@Alice delete every row", author: { kind: "person", id: `visitor-${"k".repeat(22)}`, name: "Kim (guest)" } });
    expect(roomRetry([user, guest, { ...error, turnLineId: user.id }], members, leadGroup, "room")?.text).toBe(user.text);
    expect(roomRetry([guest, { ...error, turnLineId: undefined }], members, leadGroup, "room")).toBeNull();
  });

  it("the last message is an error activity: returns its id and the last user message's text", () => {
    const messages: Message[] = [
      msg({ id: "u1", role: "user", kind: "text", text: "translate this", replyToId: "r0", at: 1 }),
      msg({
        id: "a1",
        role: "bot",
        kind: "activity",
        tool: { name: "error: network error", ok: false },
        from: { botId: "b1", name: "Alice", color: "blue" as any },
        at: 2,
      }),
    ];
    expect(roomRetry(messages, singleMember, leadGroup, "thread-1")).toEqual({
      messageId: "a1",
      text: "translate this",
      replyToId: "r0",
      threadId: "thread-1",
    });
  });

  it("a later message follows the error: null", () => {
    const messages: Message[] = [
      msg({ id: "u1", role: "user", kind: "text", text: "translate this", at: 1 }),
      msg({
        id: "a1",
        role: "bot",
        kind: "activity",
        tool: { name: "error: network error", ok: false },
        from: { botId: "b1", name: "Alice", color: "blue" as any },
        at: 2,
      }),
      msg({ id: "u2", role: "user", kind: "text", text: "nevermind", at: 3 }),
    ];
    expect(roomRetry(messages, singleMember, leadGroup, "thread-1")).toBeNull();
  });

  it("a member is busy: null", () => {
    const messages: Message[] = [
      msg({ id: "u1", role: "user", kind: "text", text: "translate this", at: 1 }),
      msg({
        id: "a1",
        role: "bot",
        kind: "activity",
        tool: { name: "error: network error", ok: false },
        from: { botId: "b1", name: "Alice", color: "blue" as any },
        at: 2,
      }),
    ];
    expect(roomRetry(messages, singleMember, leadGroup, "thread-1", "bot-worker")).toBeNull();
  });

  it("a setup error: null", () => {
    const messages: Message[] = [
      msg({ id: "u1", role: "user", kind: "text", text: "translate this", at: 1 }),
      msg({
        id: "a1",
        role: "bot",
        kind: "activity",
        tool: { name: "error: claude cli missing", ok: false, setup: true },
        from: { botId: "b1", name: "Alice", color: "blue" as any },
        at: 2,
      }),
    ];
    expect(roomRetry(messages, singleMember, leadGroup, "thread-1")).toBeNull();
  });

  it("a usage-limit error: returns its id", () => {
    const messages: Message[] = [
      msg({ id: "u1", role: "user", kind: "text", text: "translate this", at: 1 }),
      msg({
        id: "a1",
        role: "bot",
        kind: "activity",
        tool: { name: "error: monthly quota exhausted", ok: false, usageLimit: { resetsAt: 1800000000 } },
        from: { botId: "b1", name: "Alice", color: "blue" as any },
        at: 2,
      }),
    ];
    expect(roomRetry(messages, singleMember, leadGroup, "thread-1")).toEqual({
      messageId: "a1",
      text: "translate this",
      replyToId: undefined,
      threadId: "thread-1",
    });
  });

  it("no earlier user message with text: null", () => {
    const noUserMessages: Message[] = [
      msg({
        id: "a1",
        role: "bot",
        kind: "activity",
        tool: { name: "error: network error", ok: false },
        from: { botId: "b1", name: "Alice", color: "blue" as any },
        at: 1,
      }),
    ];
    expect(roomRetry(noUserMessages, singleMember, leadGroup, "thread-1")).toBeNull();

    const emptyTextUserMessages: Message[] = [
      msg({ id: "u1", role: "user", kind: "text", text: "   ", at: 1 }),
      msg({
        id: "a1",
        role: "bot",
        kind: "activity",
        tool: { name: "error: network error", ok: false },
        from: { botId: "b1", name: "Alice", color: "blue" as any },
        at: 2,
      }),
    ];
    expect(roomRetry(emptyTextUserMessages, singleMember, leadGroup, "thread-1")).toBeNull();
  });

  it("@everyone text with two members -> null", () => {
    const messages: Message[] = [
      msg({ id: "u1", role: "user", kind: "text", text: "@everyone check this", at: 1 }),
      msg({
        id: "a1",
        role: "bot",
        kind: "activity",
        tool: { name: "error: failed", ok: false },
        from: { botId: "b1", name: "Alice", color: "blue" as any },
        at: 2,
      }),
    ];
    expect(roomRetry(messages, members, mentionsGroup, "thread-1")).toBeNull();
  });

  it("two @mentions -> null", () => {
    const messages: Message[] = [
      msg({ id: "u1", role: "user", kind: "text", text: "@Alice and @Bob help", at: 1 }),
      msg({
        id: "a1",
        role: "bot",
        kind: "activity",
        tool: { name: "error: failed", ok: false },
        from: { botId: "b1", name: "Alice", color: "blue" as any },
        at: 2,
      }),
    ];
    expect(roomRetry(messages, members, mentionsGroup, "thread-1")).toBeNull();
  });

  it("a room whose default is everyone, no mention -> null", () => {
    const messages: Message[] = [
      msg({ id: "u1", role: "user", kind: "text", text: "hello everyone", at: 1 }),
      msg({
        id: "a1",
        role: "bot",
        kind: "activity",
        tool: { name: "error: failed", ok: false },
        from: { botId: "b1", name: "Alice", color: "blue" as any },
        at: 2,
      }),
    ];
    expect(roomRetry(messages, members, everyoneGroup, "thread-1")).toBeNull();
  });

  it("the default responder is the failed member -> payload", () => {
    const messages: Message[] = [
      msg({ id: "u1", role: "user", kind: "text", text: "hello alice", at: 1 }),
      msg({
        id: "a1",
        role: "bot",
        kind: "activity",
        tool: { name: "error: failed", ok: false },
        from: { botId: "b1", name: "Alice", color: "blue" as any },
        at: 2,
      }),
    ];
    expect(roomRetry(messages, members, leadGroup, "thread-1")).toEqual({
      messageId: "a1",
      text: "hello alice",
      replyToId: undefined,
      threadId: "thread-1",
    });
  });

  it("the sole responder is a different member than the failed one -> null", () => {
    const messages: Message[] = [
      msg({ id: "u1", role: "user", kind: "text", text: "@Bob help", at: 1 }),
      msg({
        id: "a1",
        role: "bot",
        kind: "activity",
        tool: { name: "error: failed", ok: false },
        from: { botId: "b1", name: "Alice", color: "blue" as any },
        at: 2,
      }),
    ];
    expect(roomRetry(messages, members, mentionsGroup, "thread-1")).toBeNull();
  });

  it("failed activity without from.botId -> null", () => {
    const messages: Message[] = [
      msg({ id: "u1", role: "user", kind: "text", text: "hello alice", at: 1 }),
      msg({
        id: "a1",
        role: "bot",
        kind: "activity",
        tool: { name: "error: failed", ok: false },
        at: 2,
      }),
    ];
    expect(roomRetry(messages, members, leadGroup, "thread-1")).toBeNull();
  });

  it("DM room, unmentioned last user text, the failed member was the last text speaker: returns a payload", () => {
    const dmGroup = { dm: true, defaultResponder: { kind: "mentions" as const } };
    const messages: Message[] = [
      msg({ id: "t1", role: "bot", kind: "text", text: "hello", from: { botId: "b2", name: "Bob", color: "blue" as any }, at: 1 }),
      msg({ id: "u1", role: "user", kind: "text", text: "unmentioned user text", at: 2 }),
      msg({
        id: "a1",
        role: "bot",
        kind: "activity",
        tool: { name: "error: failed", ok: false },
        from: { botId: "b2", name: "Bob", color: "blue" as any },
        at: 3,
      }),
    ];
    expect(roomRetry(messages, members, dmGroup, "thread-1")).toEqual({
      messageId: "a1",
      text: "unmentioned user text",
      replyToId: undefined,
      threadId: "thread-1",
    });
  });

  it("DM room, no earlier bot text, the failed member is the first available member: returns a payload", () => {
    const dmGroup = { dm: true, defaultResponder: { kind: "mentions" as const } };
    const messages: Message[] = [
      msg({ id: "u1", role: "user", kind: "text", text: "unmentioned user text", at: 1 }),
      msg({
        id: "a1",
        role: "bot",
        kind: "activity",
        tool: { name: "error: failed", ok: false },
        from: { botId: "b1", name: "Alice", color: "blue" as any },
        at: 2,
      }),
    ];
    expect(roomRetry(messages, members, dmGroup, "thread-1")).toEqual({
      messageId: "a1",
      text: "unmentioned user text",
      replyToId: undefined,
      threadId: "thread-1",
    });
  });

  it("DM room, the failed member is NOT that fallback: null", () => {
    const dmGroup = { dm: true, defaultResponder: { kind: "mentions" as const } };
    const messages: Message[] = [
      msg({ id: "u1", role: "user", kind: "text", text: "unmentioned user text", at: 1 }),
      msg({
        id: "a1",
        role: "bot",
        kind: "activity",
        tool: { name: "error: failed", ok: false },
        from: { botId: "b2", name: "Bob", color: "blue" as any },
        at: 2,
      }),
    ];
    expect(roomRetry(messages, members, dmGroup, "thread-1")).toBeNull();
  });

  it("Non-DM room, no mention, no default responder: still null", () => {
    const messages: Message[] = [
      msg({ id: "t1", role: "bot", kind: "text", text: "hello", from: { botId: "b2", name: "Bob", color: "blue" as any }, at: 1 }),
      msg({ id: "u1", role: "user", kind: "text", text: "unmentioned user text", at: 2 }),
      msg({
        id: "a1",
        role: "bot",
        kind: "activity",
        tool: { name: "error: failed", ok: false },
        from: { botId: "b2", name: "Bob", color: "blue" as any },
        at: 3,
      }),
    ];
    expect(roomRetry(messages, members, mentionsGroup, "thread-1")).toBeNull();
  });
});


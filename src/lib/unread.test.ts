import { describe, expect, it, vi } from "vitest";

import type { Message } from "../state/store-types";
import { collapsedUnreadCount, formatCollapsedUnreadBadge, groupUnreadCount, markUnreadReadAt, unreadConversationCount, unreadReplyCount } from "./unread";

describe("restored room unread", () => {
  const wake = { id: "w", role: "bot", kind: "routine.run", at: 5,
    routineRun: { runId: "r", routineId: "rt", routineName: "Check in", status: "completed", wake: true, finishedAt: 8 } } as const;
  const tool = { id: "a", role: "bot", kind: "activity", at: 7, tool: { name: "Read", ok: true } } as const;
  const group = { unread: true, readAt: 2, messages: [wake, tool] };

  const groupUnreadCount = (room: Parameters<typeof unreadConversationCount>[1][number]) =>
    unreadConversationCount([], [{ ...room, hosted: { roomId: "room" } }]);

  it("ignores a wake even if it started before the read marker", () => {
    expect(groupUnreadCount(group)).toBe(0);
    expect(groupUnreadCount({ ...group, readAt: 6 })).toBe(0);
    expect(groupUnreadCount({ ...group, readAt: undefined })).toBe(0);
    expect(unreadConversationCount([], [group, { ...group, hosted: { roomId: "room" } }])).toBe(0);
  });

  it("checks completion times even behind other read rows", () => {
    const failed = { ...wake, id: "check", at: 1, routineRun: { ...wake.routineRun, runId: "check", wake: undefined, status: "failed" as const, finishedAt: 9 } };
    const read = { ...group, readAt: 7, messages: [failed, wake, tool] };
    expect(groupUnreadCount({ ...read, messages: [wake, tool] })).toBe(0);
    expect(groupUnreadCount(read)).toBe(1);
    expect(groupUnreadCount({ ...read, messages: [failed, tool, { ...wake, at: 10 }], readAt: 9 })).toBe(0);
  });

  it("keeps earlier unread replies, later replies, and error alerts", () => {
    expect(groupUnreadCount(group)).toBe(0);
    const line = { id: "line", role: "bot", kind: "text", at: 3, text: "Ready" } as const;
    const messages = [line, { ...line, id: "second", at: 4 }, wake, tool];
    expect(groupUnreadCount({ ...group, messages })).toBe(2);
    expect(groupUnreadCount({ ...group, messages: [...messages, { ...line, id: "third", at: 9 }] })).toBe(3);
    expect(groupUnreadCount({ ...group, messages: [wake, { ...tool, tool: { name: "error: stopped", ok: false } }] })).toBe(1);
  });
});

describe("an older line of another PC between unread replies", () => {
  const row = (at: number, own = false): Message => ({ id: `m${at}`, at, role: own ? "user" : "bot", kind: "text", text: "line" });

  it("counts the replies on both sides of it", () => {
    const messages = [row(5), row(20), row(21), row(6), row(25)];
    expect(groupUnreadCount({ unread: true, readAt: 10, messages })).toBe(3);
  });

  it("counts one new reply after read ones of a PC whose clock runs ahead", () => {
    const messages = [row(40), row(41), row(12, true), row(15)];
    expect(groupUnreadCount({ unread: true, readAt: 13, messages })).toBe(1);
    expect(unreadReplyCount(true, 13, messages)).toBe(1);
    expect(unreadReplyCount(true, markUnreadReadAt(messages), messages)).toBe(1);
  });

  it("still counts from the last own line without a read marker", () => {
    const messages = [row(20), row(21), row(6, true), row(25)];
    expect(groupUnreadCount({ unread: true, messages })).toBe(1);
    expect(unreadReplyCount(true, undefined, messages)).toBe(1);
  });

  it("goes through a long group once", () => {
    const messages = [row(20), ...Array.from({ length: 1_000 }, () => row(6))];
    const read = vi.fn(() => 6);
    Object.defineProperty(messages[500], "at", { get: read });
    expect(groupUnreadCount({ unread: true, readAt: 10, messages })).toBe(1);
    expect(read).toHaveBeenCalledOnce();
  });
});

describe("unreadConversationCount", () => {
  it("counts visible bot and room conversations but ignores archived bots", () => {
    expect(
      unreadConversationCount(
        [{ unread: true }, { unread: false }, { unread: true, hidden: true }],
        [{ unread: true }, { unread: false }],
      ),
    ).toBe(2);
  });

  it("ignores bot-to-bot channels but still counts normal rooms", () => {
    expect(unreadConversationCount([], [{ dm: true, unread: true }, { unread: true }])).toBe(1);
  });
});

describe("collapsedUnreadCount", () => {
  it("counts hosted and joined lines and excludes the open joined room", () => {
    const groups = [{ id: "hosted", hosted: { roomId: "r1" }, unread: true, readAt: 1, messages: [2, 3, 4].map((at) => ({ id: `m${at}`, role: "user" as const, kind: "text" as const, at, author: { kind: "person" as const, id: "mina", name: "Mina" } })) }];
    const joined = [{ roomId: "r9", unread: 3 }];
    expect(collapsedUnreadCount([], groups, "none", joined)).toBe(6);
    expect(collapsedUnreadCount([], groups, "joined:r9", joined)).toBe(3);
    expect(collapsedUnreadCount([], groups, "hosted", joined)).toBe(3);
  });

  it("excludes the currently open bot or room from the count", () => {
    const bots = [
      { id: "a", unread: true },
      { id: "b", unread: true },
      { id: "c", unread: false },
    ];
    const groups = [{ id: "g1", unread: true }];
    expect(collapsedUnreadCount(bots, groups, "a")).toBe(2);
    expect(collapsedUnreadCount(bots, groups, "g1")).toBe(2);
    expect(collapsedUnreadCount(bots, groups, "none")).toBe(3);
  });

  it("ignores bot-to-bot channels", () => {
    const groups = [{ id: "dm", dm: true, unread: true }, { id: "g1", unread: true }];
    expect(collapsedUnreadCount([], groups, "none")).toBe(1);
  });

  it("ignores hidden bots, same as unreadConversationCount", () => {
    expect(collapsedUnreadCount([{ id: "a", unread: true, hidden: true }], [], "none")).toBe(0);
  });
});

describe("formatCollapsedUnreadBadge", () => {
  it("hides at zero, caps at 9+, and passes lower counts through", () => {
    expect(formatCollapsedUnreadBadge(0)).toBeNull();
    expect(formatCollapsedUnreadBadge(1)).toBe("1");
    expect(formatCollapsedUnreadBadge(9)).toBe("9");
    expect(formatCollapsedUnreadBadge(10)).toBe("9+");
    expect(formatCollapsedUnreadBadge(42)).toBe("9+");
  });
});

describe("unreadReplyCount", () => {
  const reply = (at: number) => ({ role: "bot", kind: "text", at });
  const mine = (at: number) => ({ role: "user", kind: "text", at });

  it("counts teammate lines past own lines without a read marker", () => {
    const teammate = (at: number) => ({ ...mine(at), author: { kind: "person", id: "mina", name: "Mina" } });
    expect(unreadReplyCount(true, undefined, [mine(1), teammate(2), teammate(3), teammate(4)])).toBe(3);
    expect(unreadReplyCount(true, 1, [teammate(2), mine(3), teammate(4), teammate(5)])).toBe(3);
    expect(markUnreadReadAt([mine(1), teammate(2), teammate(3)])).toBe(2);
  });

  it("counts shown text replies since the chat was last read", () => {
    const read = [mine(5), reply(10), reply(11), reply(12)];
    expect(unreadReplyCount(true, 20, [...read, reply(30), { role: "bot", kind: "activity", at: 31 }, { ...reply(32), summarized: true }, reply(33)])).toBe(2);
  });

  it("counts a guest's line like a teammate's", () => {
    const guest = { role: "user", kind: "text", at: 30, author: { kind: "person", id: `visitor-${"k".repeat(22)}`, name: "Kim (guest)" } };
    expect(unreadReplyCount(true, 20, [reply(10), guest])).toBe(1);
    expect(unreadReplyCount(true, 20, [reply(10), guest, { ...guest, at: 31 }])).toBe(2);
  });

  it("counts 1 after Mark as Unread", () => {
    const messages = [mine(5), reply(10), reply(11), reply(12), { role: "bot", kind: "activity", at: 13 }];
    expect(markUnreadReadAt(messages)).toBe(11);
    expect(unreadReplyCount(true, markUnreadReadAt(messages), messages)).toBe(1);
    expect(markUnreadReadAt([mine(5)])).toBeUndefined();
  });

  it("keeps counting past a message without a timestamp", () => {
    expect(unreadReplyCount(true, 5, [reply(10), { role: "bot", kind: "activity" }, reply(12)])).toBe(2);
    expect(unreadReplyCount(true, 5, [reply(10), { role: "bot", kind: "text" }, reply(12)])).toBe(3);
  });

  it("counts after your last message for a record without readAt", () => {
    expect(unreadReplyCount(true, undefined, [reply(1), mine(5), reply(10), reply(11)])).toBe(2);
  });

  it("is 0 for a read chat and at least 1 for an unread one", () => {
    expect(unreadReplyCount(false, 0, [mine(5), reply(10), reply(11)])).toBe(0);
    expect(unreadReplyCount(true, 20, [reply(10), mine(15)])).toBe(1);
    expect(unreadReplyCount(true, undefined, [])).toBe(1);
  });
});

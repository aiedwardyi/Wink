import { describe, expect, it } from "vitest";

import { maySearchOwnerChats, SearchedSessions } from "./owner-search.ts";

describe("who may have a bot search its 1:1 from a group", () => {
  it("is the seat of the bot's owner, and no one else's", () => {
    expect(maySearchOwnerChats("p1", { id: "bot", owner: "p1" })).toBe(true);
    expect(maySearchOwnerChats("host", { id: "bot", owner: "host" })).toBe(true);
    expect(maySearchOwnerChats("p2", { id: "bot", owner: "p1" })).toBe(false);
    expect(maySearchOwnerChats("host", { id: "bot", owner: "p1" })).toBe(false);
  });
});

describe("a joined room's session after a search", () => {
  it("is not resumed by someone else's turn, whose own new session is", () => {
    const sessions = new SearchedSessions();
    expect(sessions.startsOver("t", false, undefined)).toBe(false);
    sessions.searched("t");
    expect(sessions.startsOver("t", false, "s1")).toBe(false);
    expect(sessions.startsOver("t", true, "s1")).toBe(true);
    // the turn failed before its new session was saved
    expect(sessions.startsOver("t", true, "s1")).toBe(true);
    expect(sessions.startsOver("t", true, "s2")).toBe(false);
    expect(sessions.startsOver("t", true, "s2")).toBe(false);
  });

  it("is resumed when nothing was searched, but not when it is older than this run", () => {
    const sessions = new SearchedSessions();
    expect(sessions.startsOver("new", true, undefined)).toBe(false);
    expect(sessions.startsOver("new", true, "s1")).toBe(false);
    expect(sessions.startsOver("old", true, "s1")).toBe(true);
    expect(sessions.startsOver("old", true, "s2")).toBe(false);
  });
});

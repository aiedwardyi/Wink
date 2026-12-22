import { describe, expect, it } from "vitest";
import { chainForum, roomChain } from "./chain.ts";
import { activePeerTurn, resolveForumTurnAccess, type PeerForumContext } from "./guards.ts";

// What the Board tools see for a turn a teammate woke in a group.
const boardTurn = (peerForum: PeerForumContext | undefined, shared = false) => {
  const { peerTurn, peer } = activePeerTurn({ live: { owner: "room", depth: 1, peerForum } });
  return resolveForumTurnAccess({ threadId: "group", shared, guest: false, readOnly: false, peerTurn, peer }).toolTurn;
};

describe("a bot woken by a teammate in a group", () => {
  it("uses the Board like a bot its person asked there", () => {
    expect(boardTurn(chainForum(new Set(), false, "group"))).toBeNull();
    expect(boardTurn(chainForum(new Set(), true, "group"), true)).toBe("room");
  });

  it("keeps the shared group's own posts when the chain came from one", () => {
    const spoken = new Set<string>();
    roomChain(spoken, () => ({ wakes: new Set(), guest: false, forum: { scope: "room", sourceThreadId: "shared" } }));
    expect(boardTurn(chainForum(spoken, false, "group"))).toEqual({ kind: "room", roomThread: "shared" });
  });

  it("stays closed when nothing says who asked", () => {
    expect(boardTurn(undefined)).toBe("skip");
  });

  it("starts a chain once and keeps its record for every later turn", () => {
    const spoken = new Set<string>();
    roomChain(spoken).wakes.add("group a>b");
    expect(roomChain(spoken, () => { throw new Error("started twice"); }).wakes).toEqual(new Set(["group a>b"]));
    expect(roomChain(new Set()).wakes.size).toBe(0);
  });
});

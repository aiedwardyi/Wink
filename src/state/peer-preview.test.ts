import { describe, expect, it } from "vitest";

import { createPeerPreviewState, reconcilePeerPreviewRow } from "@/lib/live-sync-preview";
import { liveReply, threadTurn, type TurnStreamState } from "@/lib/turn-stage";
import { applyPeerPreviewFrame, withPeerPreviews, type PeerPreviewFrame } from "./peer-preview";

const empty: TurnStreamState = { streaming: {}, reasoning: {}, signal: {}, gen: {}, turn: {} };
const delta = (offset: number, text: string): PeerPreviewFrame => ({
  kind: "peer.preview",
  threadId: "t1",
  delta: { source: "pc-a", threadId: "t1", turnId: "turn-1", itemId: "text", offset, text },
});
const tail = () => "q1";

describe("another PC's answer in this PC's live row", () => {
  it("types into the same live row this PC's own answers use, without this PC waiting", () => {
    let peers = applyPeerPreviewFrame(createPeerPreviewState(), delta(0, "Hel"), "q1");
    peers = applyPeerPreviewFrame(peers, delta(3, "lo"), "q1");
    const shown = withPeerPreviews(empty, peers, tail);
    expect(liveReply(shown, "t1", "q1")).toMatchObject({ text: "Hello" });
    // The live row draws when the turn is replying and, with nothing running here, already ended.
    expect(threadTurn(shown, "t1", "q1")).toMatchObject({ replying: true, ended: true });
    expect(empty.streaming).toEqual({});
  });

  it("leaves a chat alone while this PC's own answer types in it", () => {
    const peers = applyPeerPreviewFrame(createPeerPreviewState(), delta(0, "theirs"), "q1");
    const own: TurnStreamState = { ...empty, streaming: { t1: "mine" }, turn: { t1: "0:q1" } };
    expect(withPeerPreviews(own, peers, tail)).toBe(own);
  });

  it("keeps typing past a tool row, and turns into the saved answer with no second copy", () => {
    let peers = applyPeerPreviewFrame(createPeerPreviewState(), delta(0, "Checking"), "q1");
    peers = reconcilePeerPreviewRow(peers, "t1", { id: "tool1", parentId: "q1", role: "bot", kind: "activity" }, "q1");
    expect(liveReply(withPeerPreviews(empty, peers, tail), "t1", "tool1")).toMatchObject({ text: "Checking" });

    peers = reconcilePeerPreviewRow(peers, "t1", { id: "a1", parentId: "tool1", role: "bot", kind: "text", text: "Checking done" }, "tool1");
    const shown = withPeerPreviews(empty, peers, tail);
    expect(shown).toBe(empty);
    expect(liveReply(shown, "t1", "a1")).toBeNull();
  });

  it("drops the preview when the other PC clears it", () => {
    let peers = applyPeerPreviewFrame(createPeerPreviewState(), delta(0, "Partial"), "q1");
    peers = applyPeerPreviewFrame(peers, { kind: "peer.preview", threadId: "t1", clear: { source: "pc-a", threadId: "t1", reason: "aborted" } }, "q1");
    expect(withPeerPreviews(empty, peers, tail)).toBe(empty);
  });
});

import { describe, expect, it } from "vitest";

import { createPeerPreviewState, reconcilePeerPreviewRow } from "@/lib/live-sync-preview";
import { liveReply, threadTurn, type TurnStreamState } from "@/lib/turn-stage";
import { applyPeerPreviewFrame, withPeerPreviews, withTurnsHere, type PeerPreviewFrame } from "./peer-preview";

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

  it.each<TurnStreamState["signal"]>([{ t1: "started" }, {}])("shows beside this PC's own answer and leaves that one alone", (signal) => {
    const own: TurnStreamState = { ...empty, signal, streaming: { t1: "mine" }, turn: { t1: "0:q1" } };
    const peers = withTurnsHere(applyPeerPreviewFrame(createPeerPreviewState(), delta(0, "theirs"), "q1"), own);
    const { beside, reveal, replyTurnId, ...rest } = withPeerPreviews(own, peers, tail);
    expect(rest).toEqual(own);
    expect([reveal, replyTurnId]).toEqual([{}, {}]);
    expect(beside?.t1).toMatchObject([{ text: "theirs" }]);
    expect(liveReply(withPeerPreviews(own, peers, tail), "t1", "q1")).toMatchObject({ text: "mine" });
  });

  it("stays a row of its own after the turn here, out of the live row, with the text the glasses read", () => {
    const peers = withTurnsHere(applyPeerPreviewFrame(createPeerPreviewState(), delta(0, "theirs"), "q1"), { ...empty, signal: { t1: "started" } });
    const shown = withPeerPreviews(empty, withTurnsHere(peers, empty), tail);
    expect(shown.streaming.t1).toBe("theirs");
    expect(liveReply(shown, "t1", "q1")).toBeNull();
    expect(shown.beside?.t1).toHaveLength(1);
  });

  it("leaves the glasses' text when it stops unsaved during a turn here, and stays in the chat", () => {
    const busy: TurnStreamState = { ...empty, signal: { t1: "started" } };
    const ended = { source: "pc-a", threadId: "t1", turnId: "turn-1", passed: true };
    const live = applyPeerPreviewFrame(applyPeerPreviewFrame(createPeerPreviewState(), delta(0, "theirs"), "q1"), { kind: "peer.preview", threadId: "t1", ended }, "q1");
    const opened = applyPeerPreviewFrame(createPeerPreviewState(), { kind: "peer.preview", threadId: "t1", delta: { ...ended, itemId: "text", offset: 0, text: "theirs", replace: true, ended: true } }, "q1");
    for (const peers of [live, opened]) {
      const shown = withPeerPreviews(busy, withTurnsHere(peers, busy), tail);
      expect(shown.streaming).toEqual({});
      expect(shown.beside?.t1).toMatchObject([{ text: "theirs", ended: true }]);
    }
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

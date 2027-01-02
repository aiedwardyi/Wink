import { describe, expect, it } from "vitest";

import { createPeerPreviewState, reconcilePeerPreviewRow } from "@/lib/live-sync-preview";
import { withTypedRows } from "@/lib/peer-typed";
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
  it("uses the saved row for actions beside a running turn, then shows it only once", () => {
    const row = { id: "saved", role: "bot" as const, kind: "text" as const, text: "Finished", at: 2 };
    const live = { ...empty, signal: { t1: "started" as const } };
    const peers = withTurnsHere(applyPeerPreviewFrame(createPeerPreviewState(), delta(0, "Fin"), "q1"), live);
    const ended = applyPeerPreviewFrame(peers, { kind: "peer.preview", threadId: "t1", ended: { source: "pc-a", threadId: "t1", row: row.id } }, "q1");
    const lines = withPeerPreviews(live, ended, tail).beside?.t1;
    expect(withTypedRows([], lines, [], false, false, [row])).toEqual([row]);
    expect(withTypedRows([row], lines, [row], false, false, [row])).toEqual([row]);
  });

  it("types into the same live row this PC's own answers use, without this PC waiting", () => {
    let peers = applyPeerPreviewFrame(createPeerPreviewState(), delta(0, "Hel"), "q1");
    peers = applyPeerPreviewFrame(peers, delta(3, "lo"), "q1");
    const shown = withPeerPreviews(empty, peers, tail);
    expect(liveReply(shown, "t1", "q1")).toMatchObject({ text: "Hello" });
    // The live row draws when the turn is replying and, with nothing running here, already ended.
    expect(threadTurn(shown, "t1", "q1")).toMatchObject({ replying: true, ended: true });
    expect(empty.streaming).toEqual({});
  });

  it("shows both PCs typing in their own rows on an idle third PC until each lands", () => {
    const fromB = { ...delta(0, "First").delta!, source: "pc-b", turnId: "turn-2", at: 1 };
    let peers = applyPeerPreviewFrame(createPeerPreviewState(), { kind: "peer.preview", threadId: "t1", delta: fromB }, "q1");
    peers = withTurnsHere(applyPeerPreviewFrame(peers, delta(0, "Second"), "q1"), empty);
    const rows = () => {
      const shown = withPeerPreviews(empty, peers, tail);
      expect(liveReply(shown, "t1", "q1")).toBeNull();
      return withTypedRows([], shown.beside?.t1, [], false, false).map((row) => row.text);
    };
    expect(rows()).toEqual(["First", "Second"]);
    peers = applyPeerPreviewFrame(peers, delta(6, " answer"), "q1");
    expect(rows()).toEqual(["First", "Second answer"]);
    peers = applyPeerPreviewFrame(peers, { kind: "peer.preview", threadId: "t1", clear: { source: "pc-b", threadId: "t1", reason: "completed" } }, "q1");
    expect(rows()).toEqual(["Second answer"]);
  });

  it("keeps both replies after their question when this PC's clock trails the open page", () => {
    let peers = createPeerPreviewState();
    for (const source of ["a", "b"]) {
      const line = { ...delta(0, source).delta!, source, at: 5 };
      peers = applyPeerPreviewFrame(peers, { kind: "peer.preview", threadId: "t1", delta: line }, "q1");
    }
    const shown = withPeerPreviews(empty, withTurnsHere(peers, empty), tail);
    const page = [{ id: "q1", role: "user" as const, kind: "text" as const, text: "Question", at: 10 }];
    expect(withTypedRows(page, shown.beside?.t1, page, true, false).map((row) => row.text)).toEqual(["Question", "a", "b"]);
  });

  it.each([5, 50])("keeps the preview above a follow-up with the other clock at %i", (at) => {
    const line = { ...delta(0, "Reply").delta!, at };
    const peers = applyPeerPreviewFrame(createPeerPreviewState(), { kind: "peer.preview", threadId: "t1", delta: line }, "q2");
    const shown = withPeerPreviews(empty, withTurnsHere(peers, { ...empty, signal: { t1: "started" } }), tail);
    const page = [
      { id: "q1", role: "user" as const, kind: "text" as const, text: "Question", at: 10 },
      { id: "q2", role: "user" as const, kind: "text" as const, text: "More", at: 20, sentAfterId: "stream:turn-2,turn-1:q1" },
    ];
    expect(withTypedRows(page, shown.beside?.t1, page, false, false).map((row) => row.text)).toEqual(["Question", "Reply", "More"]);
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

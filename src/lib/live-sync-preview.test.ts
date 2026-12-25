import { describe, expect, it } from "vitest";

import {
  applyPeerPreviewDelta,
  besidePeerPreviews,
  clearPeerPreview,
  clearPeerPreviewsForSource,
  createPeerPreviewState,
  endPeerPreview,
  peerPreviewKey,
  peerPreviewsForThread,
  reconcilePeerPreviewRow,
  reconcilePeerPreviewThreadFrame,
  type PeerPreview,
  type PeerPreviewClear,
  type PeerPreviewClearReason,
  type PeerPreviewDelta,
  type PeerPreviewRow,
  type PeerPreviewState,
} from "./live-sync-preview";

function delta(overrides: Partial<PeerPreviewDelta> = {}): PeerPreviewDelta {
  return {
    source: "pc-a",
    threadId: "thread-1",
    turnId: "turn-1",
    itemId: "item-1",
    offset: 0,
    text: "Hello",
    ...overrides,
  };
}

describe("live-sync volatile preview state", () => {
  it("appends contiguous deltas, ignores repeated offsets, and trims partial overlaps", () => {
    let state: PeerPreviewState = createPeerPreviewState();
    expect(peerPreviewsForThread(state, "thread-1")).toEqual([]);
    expect(peerPreviewKey("pc-a", "thread-1", "turn-1", "item-1")).toBe("pc-a\0thread-1\0turn-1\0item-1");

    // Unanchored mid-stream chunk without replacement is ignored.
    const ignored = applyPeerPreviewDelta(state, delta({ offset: 4, text: "late" }), "m0");
    expect(ignored).toBe(state);

    // Empty delta is a no-op.
    expect(applyPeerPreviewDelta(state, delta({ text: "" }), "m0")).toBe(state);

    state = applyPeerPreviewDelta(state, delta({ offset: 0, text: "Hello" }), "m0");
    const first: PeerPreview[] = peerPreviewsForThread(state, "thread-1");
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      source: "pc-a",
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "item-1",
      text: "Hello",
      nextOffset: 5,
      anchorId: "m0",
      branchLeafId: "m0",
    });

    // Exact repeat and strictly older slices keep the exact same state reference.
    expect(applyPeerPreviewDelta(state, delta({ offset: 0, text: "Hello" }), "m0")).toBe(state);
    expect(applyPeerPreviewDelta(state, delta({ offset: 1, text: "ell" }), "m0")).toBe(state);
    expect(applyPeerPreviewDelta(state, delta({ offset: 4, text: "o" }), "m0")).toBe(state);

    // Partial overlap appends only the unseen suffix.
    state = applyPeerPreviewDelta(state, delta({ offset: 3, text: "lo world" }), "m0");
    expect(peerPreviewsForThread(state, "thread-1")[0]?.text).toBe("Hello world");
    expect(peerPreviewsForThread(state, "thread-1")[0]?.nextOffset).toBe(11);

    // A gap without replace is ignored rather than stitching across missing text.
    expect(applyPeerPreviewDelta(state, delta({ offset: 15, text: "!" }), "m0")).toBe(state);

    // A snapshot replacement resets cleanly from the supplied offset.
    state = applyPeerPreviewDelta(state, delta({ offset: 0, text: "Fresh snapshot", replace: true }), "m0");
    expect(peerPreviewsForThread(state, "thread-1")[0]?.text).toBe("Fresh snapshot");
    expect(peerPreviewsForThread(state, "thread-1")[0]?.nextOffset).toBe(14);
    expect(applyPeerPreviewDelta(state, delta({ offset: 0, text: "Fresh snapshot", replace: true }), "m0")).toBe(state);
  });

  it("keeps every line of every source, in the order they began", () => {
    let state = createPeerPreviewState();
    state = applyPeerPreviewDelta(state, delta({ source: "pc-a", itemId: "item-1", text: "From A1" }), "m0");
    state = applyPeerPreviewDelta(state, delta({ source: "pc-b", itemId: "item-1", text: "From B1" }), "m0");
    expect(peerPreviewsForThread(state, "thread-1").map((item) => [item.source, item.text])).toEqual([
      ["pc-a", "From A1"],
      ["pc-b", "From B1"],
    ]);

    state = applyPeerPreviewDelta(state, delta({ source: "pc-a", itemId: "item-2", text: "From A2" }), "m1");
    expect(peerPreviewsForThread(state, "thread-1").map((item) => [item.source, item.itemId, item.text])).toEqual([
      ["pc-a", "item-1", "From A1"],
      ["pc-a", "item-2", "From A2"],
      ["pc-b", "item-1", "From B1"],
    ]);
    state = clearPeerPreview(state, { source: "pc-a", threadId: "thread-1", turnId: "turn-1", itemId: "item-1", reason: "completed" });
    expect(peerPreviewsForThread(state, "thread-1").map((item) => item.text)).toEqual(["From A2", "From B1"]);
  });

  it("keeps a line beside a turn here through every landing row, until it is cleared", () => {
    let state = applyPeerPreviewDelta(createPeerPreviewState(), delta(), "m0");
    state = besidePeerPreviews(state, "thread-1");
    expect(besidePeerPreviews(state, "thread-1")).toBe(state);
    state = endPeerPreview(state, { source: "pc-a", threadId: "thread-1", turnId: "turn-1", itemId: "item-1", row: "a1" });
    state = applyPeerPreviewDelta(state, delta({ itemId: "item-2", text: "Next" }), "m0");
    state = reconcilePeerPreviewRow(state, "thread-1", { id: "a1", parentId: "m0", role: "bot", kind: "text", text: "Hello", replyTurnId: "turn-1" }, "m0");
    expect(peerPreviewsForThread(state, "thread-1")).toMatchObject([{ text: "Hello", ended: true, row: "a1" }, { text: "Next", beside: true }]);
  });

  it("keeps a line that types on when this PC sends before its turn is known to run", () => {
    const state = applyPeerPreviewDelta(createPeerPreviewState(), delta(), "m0");
    const sent: PeerPreviewRow = { id: "u1", parentId: "m0", role: "user", kind: "text", text: "Go" };
    expect(peerPreviewsForThread(reconcilePeerPreviewRow(state, "thread-1", sent, "m0", false), "thread-1")).toMatchObject([{ text: "Hello", beside: true }]);
    expect(peerPreviewsForThread(reconcilePeerPreviewRow(state, "thread-1", sent, "m0"), "thread-1")).toEqual([]);
  });

  it("retargets across tool rows without losing text and clears only on final matching row", () => {
    let state = createPeerPreviewState();
    state = applyPeerPreviewDelta(state, delta({ source: "pc-a", text: "Working on it" }), "m0");
    state = applyPeerPreviewDelta(state, delta({ source: "pc-b", text: "Other peer" }), "m0");

    const toolStart: PeerPreviewRow = { id: "t1", parentId: "m0", role: "bot", kind: "activity", origin: "pc-a", tool: {} };
    state = reconcilePeerPreviewRow(state, "thread-1", toolStart, "m0");
    expect(peerPreviewsForThread(state, "thread-1").find((item) => item.source === "pc-a")).toMatchObject({
      text: "Working on it",
      nextOffset: 13,
      anchorId: "t1",
      branchLeafId: "t1",
    });

    const toolDone: PeerPreviewRow = { id: "t1", parentId: "m0", role: "bot", kind: "activity", origin: "pc-a", tool: { ok: true } };
    const afterPatch = reconcilePeerPreviewRow(state, "thread-1", toolDone, "t1");
    expect(afterPatch).toBe(state);

    // Quick-answer and voice rows do not clear the active assistant text preview.
    const quickAnswer: PeerPreviewRow = { id: "q1", parentId: "t1", role: "bot", kind: "text", origin: "pc-a", quick: { state: "answer" } };
    expect(reconcilePeerPreviewRow(state, "thread-1", quickAnswer, "t1").byThread["thread-1"]).toBeDefined();
    expect(peerPreviewsForThread(reconcilePeerPreviewRow(state, "thread-1", quickAnswer, "t1"), "thread-1")).toHaveLength(2);

    const voiceRow: PeerPreviewRow = { id: "v1", parentId: "t1", role: "bot", kind: "text", origin: "pc-a", call: { id: "c-000000000001", voice: true } };
    expect(peerPreviewsForThread(reconcilePeerPreviewRow(state, "thread-1", voiceRow, "t1"), "thread-1")).toHaveLength(2);

    // Final assistant text row from pc-a clears pc-a only, leaving pc-b intact.
    const finalA: PeerPreviewRow = { id: "m1", parentId: "t1", role: "bot", kind: "text", text: "Working on it — done.", origin: "pc-a" };
    state = reconcilePeerPreviewRow(state, "thread-1", finalA, "t1");
    expect(peerPreviewsForThread(state, "thread-1").map((item) => item.source)).toEqual(["pc-b"]);

    // Unattributed final assistant row clears remaining previews on the thread.
    state = reconcilePeerPreviewRow(state, "thread-1", { id: "m2", parentId: "m1", role: "bot", kind: "text", text: "Done" }, "m1");
    expect(peerPreviewsForThread(state, "thread-1")).toEqual([]);
    expect(state.byThread["thread-1"]).toBeUndefined();
  });

  it("clears on explicit clear frames, source disconnect, and branch changes without flickering on ordinary thread frames", () => {
    const reasons: PeerPreviewClearReason[] = ["completed", "aborted", "branch", "replaced", "disconnected"];
    for (const reason of reasons) {
      const start = applyPeerPreviewDelta(createPeerPreviewState(), delta(), "m0");
      const clear: PeerPreviewClear = { source: "pc-a", threadId: "thread-1", turnId: "turn-1", itemId: "item-1", reason };
      const cleared = clearPeerPreview(start, clear);
      expect(peerPreviewsForThread(cleared, "thread-1")).toEqual([]);
      expect(clearPeerPreview(cleared, clear)).toBe(cleared);
    }

    // Mismatched turnId/itemId leaves preview untouched with the same reference.
    let state = applyPeerPreviewDelta(createPeerPreviewState(), delta(), "m0");
    expect(clearPeerPreview(state, { source: "pc-a", threadId: "thread-1", turnId: "other-turn", reason: "aborted" })).toBe(state);
    expect(clearPeerPreview(state, { source: "pc-a", threadId: "thread-1", itemId: "other-item", reason: "aborted" })).toBe(state);

    // Ordinary thread frame without activePathIds must not flicker or drop the preview.
    expect(reconcilePeerPreviewThreadFrame(state, { threadId: "thread-1", activeLeafId: "m0" })).toBe(state);
    expect(reconcilePeerPreviewThreadFrame(state, { threadId: "thread-1", activeLeafId: "t1" })).toBe(state);

    // Thread frame with activePathIds containing anchorId keeps the preview intact.
    const sameBranch = reconcilePeerPreviewThreadFrame(state, {
      threadId: "thread-1",
      activeLeafId: "t1",
      activePathIds: ["m0", "t1"],
    });
    expect(peerPreviewsForThread(sameBranch, "thread-1")[0]?.text).toBe("Hello");
    expect(peerPreviewsForThread(sameBranch, "thread-1")[0]?.branchLeafId).toBe("t1");
    expect(reconcilePeerPreviewThreadFrame(sameBranch, {
      threadId: "thread-1",
      activeLeafId: "t1",
      activePathIds: new Set(["m0", "t1"]),
    })).toBe(sameBranch);

    // Thread frame whose activePathIds drops anchorId signals a branch change and clears it.
    const switched = reconcilePeerPreviewThreadFrame(sameBranch, {
      threadId: "thread-1",
      activeLeafId: "alt-1",
      activePathIds: ["root", "alt-1"],
    });
    expect(peerPreviewsForThread(switched, "thread-1")).toEqual([]);

    // Rewinding to null clears an anchored preview.
    const rewound = reconcilePeerPreviewThreadFrame(state, { threadId: "thread-1", activeLeafId: null });
    expect(peerPreviewsForThread(rewound, "thread-1")).toEqual([]);

    // Disconnect for a source removes its previews across all threads only.
    state = applyPeerPreviewDelta(createPeerPreviewState(), delta({ source: "pc-a", threadId: "thread-1" }), "m0");
    state = applyPeerPreviewDelta(state, delta({ source: "pc-a", threadId: "thread-2" }), "m0");
    state = applyPeerPreviewDelta(state, delta({ source: "pc-b", threadId: "thread-2" }), "m0");
    const afterDrop = clearPeerPreviewsForSource(state, "pc-a");
    expect(peerPreviewsForThread(afterDrop, "thread-1")).toEqual([]);
    expect(peerPreviewsForThread(afterDrop, "thread-2").map((item) => item.source)).toEqual(["pc-b"]);
    expect(clearPeerPreviewsForSource(afterDrop, "pc-a")).toBe(afterDrop);
  });
});

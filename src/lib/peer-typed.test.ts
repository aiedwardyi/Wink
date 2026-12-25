import { expect, it } from "vitest";

import type { Message } from "@/state/store";
import { applyPeerPreviewDelta, besidePeerPreviews, createPeerPreviewState, peerPreviewsForThread, type PeerPreviewDelta } from "./live-sync-preview";
import { withTypedRows } from "./peer-typed";

const typed = (source: string, at: number, text: string, asked?: PeerPreviewDelta["asked"], offset = 0): PeerPreviewDelta =>
  ({ source, threadId: "t", turnId: source, itemId: "text-1", offset, text, at, asked });
const saved = (id: string, role: Message["role"], text: string, at: number): Message => ({ id, role, kind: "text", text, at });
const drawn = (deltas: PeerPreviewDelta[], rows: Message[]) => {
  const lines = peerPreviewsForThread(besidePeerPreviews(deltas.reduce((state, delta) => applyPeerPreviewDelta(state, delta), createPeerPreviewState()), "t"), "t");
  return withTypedRows(rows, lines, rows, false, false).map((row) => [row.role, row.text]);
};

it("draws the questions of two other PCs each right above its own answer", () => {
  const deltas = [typed("east", 10, "Sev", { row: "q1", text: "Gate?" }), typed("west", 11, "Blue", { row: "q2", text: "Color?" }), typed("east", 10, "en", undefined, 3)];
  expect(drawn(deltas, [saved("start", "user", "Start", 1)])).toEqual([["user", "Start"], ["user", "Gate?"], ["bot", "Seven"], ["user", "Color?"], ["bot", "Blue"]]);
});

it("draws a question once when its saved row is there before the answer's", () => {
  expect(drawn([typed("east", 10, "Seven", { row: "q1", text: "Gate?" })], [saved("q1", "user", "Gate?", 9)])).toEqual([["user", "Gate?"], ["bot", "Seven"]]);
});

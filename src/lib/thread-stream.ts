import { useMemo } from "react";

import { useStreamSelect, type Message } from "@/state/store";
import { sameTyped, typedText } from "./peer-typed";
import { liveReply, sameLiveReply, sameThreadTurn, threadTurn, type LiveReply, type ThreadTurn } from "./turn-stage";

export function useThreadTurn(threadId: string, lastMessageId?: string): ThreadTurn {
  return useStreamSelect((stream) => threadTurn(stream, threadId, lastMessageId), sameThreadTurn);
}

// The row carries no text: only the transcript that draws it re-renders per typed frame.
export function useLiveReply(row: Message | null, threadId: string): Message | null {
  const reply = useStreamSelect((stream) => (row ? liveReply(stream, threadId, row.parentId ?? undefined) : null), sameLiveReply);
  return useMemo(() => (row && reply ? { ...row, text: reply.text, streamWhole: reply.whole } : null), [row, reply]);
}

const blank = (reply: LiveReply | null) => reply && !reply.text.trim();

/** The live reply for a list: it changes when the reply starts and at its first word, and its bubble reads the rest. */
export function useLiveRow(row: Message | null, threadId: string): Message | null {
  const reply = useStreamSelect((stream) => (row ? liveReply(stream, threadId, row.parentId ?? undefined) : null), (a, b) => blank(a) === blank(b));
  return useMemo(() => (row && reply ? { ...row, text: reply.text } : null), [row, reply]);
}

export const useTypedLines = (threadId: string) => useStreamSelect((stream) => stream.beside?.[threadId], sameTyped);

/** Reads its own text, so a typed piece draws this row alone. */
export function useTypedRow(row: Message, threadId: string): Message {
  const text = useStreamSelect((stream) => row.peerTyped === "typing" ? typedText(stream.beside?.[threadId], row.id) : undefined);
  return useMemo(() => (text === undefined ? row : { ...row, text }), [row, text]);
}

/** Replies running side by side: one row per stream that has text, each row's id naming its stream. */
export function useLiveReplies(rows: readonly Message[]): Message[] {
  const replies = useStreamSelect(
    (stream) => rows.map((row) => liveReply(stream, row.id)),
    (a, b) => a.length === b.length && a.every((reply, i) => sameLiveReply(reply, b[i])),
  );
  return useMemo(() => rows.flatMap((row, i) => {
    const reply = replies[i];
    return reply ? [{ ...row, text: reply.text, streamWhole: reply.whole }] : [];
  }), [rows, replies]);
}

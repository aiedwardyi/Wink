import { useMemo } from "react";

import { useStreamSelect, type Message } from "@/state/store";
import { sameTyped, typedText } from "./peer-typed";
import { appMakerPick } from "../../shared/app-maker";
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

const TO_PAGE_LINK = /^[^]*?\]\(<?[^\n\]]*?\.html?>?\)/i;

/** A chat's rows and its first app's running reply up to the page link: Gemini saves its lines only when the turn ends. */
export function useRowsToPage(rows: readonly Message[], threadId = ""): readonly Message[] {
  const maker = useMemo(() => appMakerPick(rows)?.id, [rows]);
  const text = useStreamSelect((stream) => maker && TO_PAGE_LINK.exec(stream.streaming[threadId] ?? "")?.[0]);
  return useMemo(() => text ? [...rows, { id: `live-${maker}`, role: "bot", kind: "text", text, at: 0 }] : rows, [rows, maker, text]);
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

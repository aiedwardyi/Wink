import { legacyAskEnd, type AskEnd } from "./ask-end.ts";
import type { Message } from "../server/store.ts";

export interface JobLine {
  id: string;
  at: number;
  /** A bot row the host saved without its bot has id "". */
  author: { kind: "host" | "person" | "bot"; id: string; name: string; owner?: string };
  /** A bot row: the line its turn answered. */
  tie?: string;
  /** Part of a turn whose answer is another row: never an answer of its own. */
  progress?: true;
  end?: AskEnd;
  /** Beside `end`: who stopped it, or why it failed. */
  why?: string;
}

type JobMessage = Pick<Message,
  "id" | "at" | "role" | "kind" | "author" | "roomEntryId" | "turnEnd"
  | "turnLineId" | "replyToId" | "text" | "summarized" | "askEnd" | "stopped"
> & { from?: { botId: string; name: string }; tool?: { name: string }; quick?: unknown; comm?: unknown; askWhy?: string; placeholder?: boolean };

/** A turn's answer is the row it ended on, or posted to the room. Its earlier rows are progress. */
export function hostJobLine(message: JobMessage, hostName: string): JobLine | undefined {
  if (message.role === "user" && message.kind === "text" && !message.placeholder) {
    return { id: message.id, at: message.at, author: message.author ?? { kind: "host", id: "host", name: hostName } };
  }
  if (message.role !== "bot") return undefined;
  const own = !message.author;
  const author = message.author ?? (message.from ? { kind: "bot" as const, id: message.from.botId, name: message.from.name } : { kind: "bot" as const, id: "", name: "" });
  if (author.kind !== "bot") return undefined;
  const ended = Boolean(message.roomEntryId || message.turnEnd);
  const tied = message.turnLineId ?? message.replyToId;
  const tie = tied ? { tie: tied } : {};
  if (message.kind === "activity" && message.tool?.name.startsWith("error:")) {
    return { id: message.id, at: message.at, author, ...tie, end: "failed" };
  }
  if (message.kind === "screen") {
    return { id: message.id, at: message.at, author, ...tie, ...(own && !ended ? { progress: true as const } : {}) };
  }
  if (message.kind !== "text" || !message.text?.trim() || message.quick || message.comm || message.summarized) return undefined;
  const end = message.askEnd ?? (message.stopped ? "cancelled" : message.roomEntryId ? legacyAskEnd(message.text, author.name) : undefined);
  return {
    id: message.id, at: message.at, author, ...tie,
    ...(own && author.id && !ended && !end ? { progress: true as const } : {}),
    ...(end ? { end } : {}),
    ...(message.askEnd && message.askWhy ? { why: message.askWhy } : {}),
  };
}

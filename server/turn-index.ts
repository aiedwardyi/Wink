// The timeline rail's index of one chat: every turn on the active path,
// columnar so a long thread stays near 100 bytes a turn on the wire.
import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import type { PreparedJson } from "./compression.ts";
import { isTurn, turnMedia, turnWords } from "../shared/turn-index.ts";

import type { Message } from "./store.ts";

export interface TurnIndex {
  ids: string[];
  /** Seconds: the first turn's epoch time, then the gap since the turn before. */
  at: number[];
  words: string[];
  /** Per turn: 2 an image, 1 any other file, 0 neither. */
  media: number[];
  /** The first row the chat draws as a message, where the rail's top end lands. */
  first: string | null;
}

type TurnRow = Pick<Message, "id" | "at" | "role" | "kind" | "summarized"> & { text?: string | null };

export function turnIndex(path: readonly TurnRow[]): TurnIndex {
  const index: TurnIndex = { ids: [], at: [], words: [], media: [], first: null };
  let previous = 0;
  for (const message of path) {
    if (index.first === null && message.kind === "text" && !(message.role === "bot" && message.summarized)) index.first = message.id;
    if (!isTurn(message)) continue;
    const at = Math.floor(message.at / 1000);
    index.ids.push(message.id);
    index.at.push(at - previous);
    index.words.push(turnWords(message.text ?? ""));
    index.media.push(turnMedia(message.text ?? ""));
    previous = at;
  }
  return index;
}

export type StoredText = TurnRow & { position: number };
type Read = { file: string; threadId: string };
export type PromptRange = Read & { from: number; through: number };
export type TimelineReply = { body: PreparedJson; positions: Float64Array };
export type TimelineRead = Read & { head: string; roots?: ReadonlySet<string>; gzip: boolean };

export function readTurns(input: PromptRange): Promise<StoredText[]>;
export function readTurns(input: TimelineRead): Promise<TimelineReply>;
export function readTurns(input: PromptRange | TimelineRead) {
  const source = new URL("./turn-index-worker.ts", import.meta.url);
  const entry = existsSync(source) ? source : new URL("./turn-index-worker.js", import.meta.url);
  const worker = new Worker(entry, { workerData: input, execArgv: entry.pathname.endsWith(".ts") ? ["--experimental-strip-types"] : [] });
  return new Promise<StoredText[] | TimelineReply>((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => reject(new Error("The timeline reader stopped before it finished")));
  });
}

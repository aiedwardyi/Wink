import { AsyncLocalStorage } from "node:async_hooks";
import type { Message } from "./store.ts";
import { z } from "zod";

const sendIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,80}$/).optional();

/** Stop can arrive before the POST it cancels. Keep the same bounded history as the steer queue. */
export class StoppedSends {
  private readonly ids = new Set<string>();

  add(threadId: string, sendId: string) {
    this.ids.add(JSON.stringify([threadId, sendId]));
    if (this.ids.size > 256) this.ids.delete(this.ids.values().next().value!);
  }

  has(threadId: string, sendId: string | undefined) {
    return !!sendId && this.ids.has(JSON.stringify([threadId, sendId]));
  }
}

/** Parse an optional client-generated identity at the HTTP boundary. */
export function parseSendId(value: string | null | undefined): string | undefined {
  const parsed = sendIdSchema.safeParse(value);
  if (!parsed.success) {
    throw Object.assign(new Error("sendId must be a client-generated id"), { status: 400 });
  }
  return parsed.data;
}

/** A send's paste marks, [from, to) spans of its text; a bad list is dropped, never refused. */
export function parsePasted(value: unknown, text: string): Array<[number, number]> | undefined {
  if (!Array.isArray(value) || !value.length) return undefined;
  const spans = value.filter((span): span is [number, number] => Array.isArray(span) && span.length === 2 && Number.isInteger(span[0]) && Number.isInteger(span[1]) && span[0] >= 0 && span[0] < span[1] && span[1] <= text.length);
  if (spans.length === value.length) return spans;
  if (process.env.NODE_ENV === "development") console.warn("Ignored invalid paste positions");
  return undefined;
}

type PasteSource = { sendId?: string; text: string; pasted?: unknown };
const pasteContext = new AsyncLocalStorage<{ sendId: string; spans: Message["pasted"] }>();

export function sendPastes(sendId?: string): Message["pasted"] {
  const current = pasteContext.getStore();
  return current && current.sendId === sendId ? current.spans : undefined;
}

export type AcceptedSendMatch =
  | { kind: "none" }
  | { kind: "match"; message: Message }
  | { kind: "conflict" };

/** Match a retry to the canonical user message already persisted for it. */
export function acceptedSendMatch(
  messages: Message[],
  sendId: string,
  text: string,
  replyToId?: string,
): AcceptedSendMatch {
  const message = messages.find((candidate) => candidate.sendId === sendId);
  if (!message) return { kind: "none" };
  if (
    message.role !== "user" ||
    message.kind !== "text" ||
    message.text !== text ||
    message.replyToId !== replyToId
  ) {
    return { kind: "conflict" };
  }
  return { kind: "match", message };
}

/** Coalesces simultaneous retries onto the first request's exact outcome. */
export class SendSequencer {
  private readonly inFlight = new Map<string, { fingerprint: string; result: Promise<unknown> }>();

  async run<T>(
    key: string | undefined,
    fingerprint: string,
    work: () => Promise<T>,
    source?: PasteSource,
  ): Promise<T> {
    if (!key) return work();
    const existing = this.inFlight.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw Object.assign(new Error("sendId already belongs to another message"), { status: 409 });
      }
      // SAFETY: one key identifies one HTTP endpoint receipt, so every
      // coalesced caller has the same result contract as the owner.
      return existing.result as Promise<T>;
    }
    const spans = source?.sendId && parsePasted(source.pasted, source.text);
    const current = spans ? pasteContext.run({ sendId: source!.sendId!, spans }, work) : work();
    const entry = { fingerprint, result: current };
    this.inFlight.set(key, entry);
    const clear = () => {
      if (this.inFlight.get(key) === entry) this.inFlight.delete(key);
    };
    void current.then(clear, clear);
    return current;
  }
}

/** Runs work for one key at a time; a later caller starts once the earlier one settles. */
export class KeyedTurns {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string | undefined, work: () => Promise<T>): Promise<T> {
    if (!key) return work();
    const current = (this.tails.get(key) ?? Promise.resolve()).then(work, work);
    const tail = current.catch(() => {});
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return current;
  }
}

export function sendFingerprint(text: string, replyToId?: string): string {
  return JSON.stringify([text, replyToId ?? null]);
}

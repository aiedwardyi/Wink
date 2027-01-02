import type { Message } from "./store.ts";
import { z } from "zod";

const sendIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,80}$/).optional();

/** Parse an optional client-generated identity at the HTTP boundary. */
export function parseSendId(value: string | null | undefined): string | undefined {
  const parsed = sendIdSchema.safeParse(value);
  if (!parsed.success) {
    throw Object.assign(new Error("sendId must be a client-generated id"), { status: 400 });
  }
  return parsed.data;
}

/** The parts of a line its sender did not type. A tapped button's words are the bot's. */
export function parsePasted(value: unknown, text: string, tapped: boolean): Array<[number, number]> | undefined {
  if (tapped) return [[0, 0]];
  if (!Array.isArray(value) || !value.length) return undefined;
  const spans = value.filter((span): span is [number, number] => Array.isArray(span) && span.length === 2 && Number.isInteger(span[0]) && Number.isInteger(span[1]) && span[0] >= 0 && span[0] <= span[1] && span[1] <= text.length);
  return spans.length === value.length ? spans : [[0, 0]];
}

/** The paste marks of a line after an edit: those whose words are still there, or the whole line when a pasted part was changed or taken out. */
export function keptPasted({ text: was = "", pasted }: Pick<Message, "text" | "pasted">, text: string, added: Message["pasted"] = []): Message["pasted"] {
  const spans = [...added];
  for (const [from, to] of pasted ?? []) {
    const part = was.slice(from, to);
    const at = [from, from + text.length - was.length].find((place) => place >= 0 && text.startsWith(part, place)) ?? text.indexOf(part);
    if (at < 0) return [[0, text.length]];
    const end = at + part.length;
    if (!added.some((span) => span[0] === at && span[1] === end)) spans.push([at, end]);
  }
  return spans.length ? spans.sort((a, b) => a[0] - b[0]) : undefined;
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
    onJoin?: () => void,
  ): Promise<T> {
    if (!key) return work();
    const existing = this.inFlight.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw Object.assign(new Error("sendId already belongs to another message"), { status: 409 });
      }
      onJoin?.();
      // SAFETY: one key identifies one HTTP endpoint receipt, so every
      // coalesced caller has the same result contract as the owner.
      return existing.result as Promise<T>;
    }
    const current = work();
    const entry = { fingerprint, result: current };
    this.inFlight.set(key, entry);
    const clear = () => {
      if (this.inFlight.get(key) === entry) this.inFlight.delete(key);
    };
    void current.then(clear, clear);
    return current;
  }
}

export type KeyedTurn = { enter: (key: string) => Promise<void>; leave: () => void };

/** Runs work for one key at a time; a later caller starts once the earlier one settles. */
export class KeyedTurns {
  private readonly tails = new Map<string, Promise<unknown>>();

  has(key: string): boolean {
    return this.tails.has(key);
  }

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

  /** Work that learns its key late and can let the next caller in before it settles. */
  async hold<T>(work: (turn: KeyedTurn) => Promise<T>): Promise<T> {
    let leave = () => {};
    const enter = (key: string) => new Promise<void>((entered) => {
      void this.run(key, () => new Promise<void>((done) => { leave = done; entered(); }));
    });
    try {
      return await work({ enter, leave: () => leave() });
    } finally {
      leave();
    }
  }
}

export function sendFingerprint(text: string, replyToId?: string): string {
  return JSON.stringify([text, replyToId ?? null]);
}

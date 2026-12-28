import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { isAskUserCard } from "../shared/open-question.ts";
import type { Message } from "./store.ts";
import type { SyncVariant, SyncVersion } from "./thread-sync-v2.ts";

// Kept on the wire row so older readers can still read the packet's strict envelope.
export const choiceTimes = z.record(z.string(), z.number().finite().nonnegative());
type Times = z.infer<typeof choiceTimes>;
type Row = Message & { syncChoices?: Times };
type Reaction = NonNullable<Message["reactions"]>[number];
const key = ({ by, emoji }: Reaction) => JSON.stringify([by, emoji]);
const marks = (row: Message) => new Map(Array.isArray(row.reactions) ? row.reactions.filter(Boolean).map(mark => [key(mark), mark]) : []);
const answer = (row: Message) => [row.card?.answered, row.card?.dismissed];

export function visibleRow(row: Row): Message {
  if (!row.syncChoices) return row;
  const { syncChoices: _times, ...visible } = row;
  return visible;
}

export function visibleVersion(version: SyncVersion): SyncVersion {
  if (version.kind !== "row") return version;
  const value = visibleRow(version.value as Row);
  return value === version.value ? version : { ...version, value };
}

// A turn can hold back a row the sync engine has already seen. Only publish the fields the person changed.
export function applyTap(before: Message, after: Message, incoming: Message): Message {
  const prior = marks(before), next = marks(after), merged = marks(incoming);
  for (const field of prior.keys()) if (!next.has(field)) merged.delete(field);
  for (const [field, mark] of next) if (!prior.has(field)) merged.set(field, mark);
  const result = { ...incoming, reactions: merged.size ? [...merged.values()] : undefined };
  for (const field of new Set([...Object.keys(before), ...Object.keys(after)] as (keyof Message)[])) {
    if (field !== "reactions" && !isDeepStrictEqual(before[field], after[field])) Object.assign(result, { [field]: after[field] });
  }
  if (isAskUserCard(after) && isAskUserCard(incoming) && isDeepStrictEqual(answer(before), answer(after))) {
    result.card = { ...result.card!, answered: incoming.card?.answered, dismissed: incoming.card?.dismissed };
  }
  return result;
}

export function recordChoices(message: Message, prior: Message, variants: SyncVariant[]): Row {
  const times: Times = {};
  for (const { version } of variants) {
    if (version.legacy) continue;
    for (const [field, at] of Object.entries((version.value as Row).syncChoices ?? {})) {
      times[field] = Math.max(times[field] ?? 0, at);
    }
  }
  const touch = (field: string) => {
    times[field] = Math.max(performance.timeOrigin + performance.now(), (times[field] ?? 0) + 1);
  };
  if (prior.reactions || message.reactions) {
    const before = marks(prior), after = marks(message);
    for (const field of new Set([...before.keys(), ...after.keys()])) {
      if (before.has(field) !== after.has(field)) touch(field);
    }
  }
  if (isAskUserCard(message) && !isDeepStrictEqual(answer(message), answer(prior))) touch("answer");
  return Object.keys(times).length ? { ...message, syncChoices: times } : message;
}

/** Merge each person's individual taps, including a removal which has no visible mark. */
export function mergeChoices(variants: SyncVariant[], base: (stamp: string) => Message | undefined): Message {
  const rows = variants.filter(({ version }) => !version.legacy).map(({ version }) => {
    const saved = version.value as Row;
    const row = visibleRow(saved);
    const prior = version.baseStamp ? base(version.baseStamp) : undefined;
    const reactionOnly = prior && !isDeepStrictEqual(prior.reactions, row.reactions) &&
      isDeepStrictEqual({ ...prior, reactions: undefined }, { ...row, reactions: undefined });
    return { row, times: saved.syncChoices, marks: marks(row), before: prior && marks(prior), reactionOnly };
  });
  const picked = rows.find(item => !item.reactionOnly) ?? rows[0]!;
  const result = { ...picked.row };
  if (isAskUserCard(result)) {
    const decisions = rows.filter(({ row, times }) => isAskUserCard(row) && (row.card?.answered || row.card?.dismissed || times?.answer));
    const newest = decisions.sort((a, b) => (b.times?.answer ?? 0) - (a.times?.answer ?? 0))[0];
    if (newest && newest !== picked) {
      const { answered, dismissed } = newest.row.card!;
      result.card = { ...result.card!, answered, dismissed };
    }
  }
  const reactions: Reaction[] = [];
  for (const field of new Set(rows.flatMap(item => [...item.marks.keys()]))) {
    let last = -1;
    let mark: Reaction | undefined;
    for (const item of rows) {
      const on = item.marks.get(field);
      const changed = item.before && item.before.has(field) !== Boolean(on);
      const at = item.times?.[field] ?? (changed ? 1 : 0);
      if (at > last || (at === last && !on)) {
        last = at;
        mark = on;
      }
    }
    if (mark) reactions.push(mark);
  }
  if (reactions.length) result.reactions = reactions;
  else delete result.reactions;
  return result;
}

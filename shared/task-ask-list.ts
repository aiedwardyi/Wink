interface AskIdentity { matchKey?: string; /** the full words of an ask Wink filed itself */ key?: string }

/** Two copies are the same ask unless both carry full-words identities that differ: asks of one update can share a
 * creation time and a clipped display, and a row without an identity (older, or never clipped) matches on those alone. */
export const sameTaskAsk = (a: AskIdentity, b: AskIdentity) => {
  const [left, right] = [a.matchKey ?? a.key, b.matchKey ?? b.key];
  return !left || !right || left === right;
};

/** A copied ask keeps the newest record's status, including closed status. */
export function latestTaskAsks<T extends AskIdentity & { at: number }>(
  records: readonly { updatedAt?: number; asks?: readonly T[] }[],
  text: (ask: T) => string,
): T[] {
  const asks = new Map<string, T[]>();
  for (const record of [...records].sort((a, b) => (a.updatedAt ?? 0) - (b.updatedAt ?? 0))) {
    for (const ask of record.asks ?? []) {
      const key = `${ask.at}\0${text(ask)}`;
      const copies = asks.get(key) ?? [];
      const same = copies.findIndex((copy) => sameTaskAsk(copy, ask));
      if (same < 0) copies.push(ask);
      else copies[same] = ask;
      asks.set(key, copies);
    }
  }
  return [...asks.values()].flat().sort((a, b) => a.at - b.at);
}

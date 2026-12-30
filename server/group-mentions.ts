import { groupOthers, groupResponders } from "./group-responders.ts";
import type { GroupRecord, Store } from "./store.ts";
import type { LiveTurn } from "./turn-registry.ts";

const posted = new WeakMap<LiveTurn, Map<string, Set<string>>>();

/** The bot starts on the tag: what this turn posts from here on is new to it. */
export const tagTaken = (source: LiveTurn, threadId: string, botId: string) => posted.get(source)?.get(threadId)?.delete(botId);

type MentionStore = Pick<Store, "bot" | "bots" | "messagesFor" | "appendMessage">;

export function postTargets(store: MentionStore, group: GroupRecord, senderId: string, text: string, ended: boolean, told = new Set<string>()) {
  if (!text.includes("@")) return [];
  const members = group.memberIds.flatMap(id => store.bot(id) ?? []).filter(bot => !bot.hidden);
  const key = (name: string) => name.trim().normalize("NFC").toLowerCase();
  const people = groupOthers(group);
  const others = new Set(people.map(person => key(person.name)));
  // Outside names can win the longest match, but never a broadcast or a handoff.
  const outside = store.bots.filter(bot => (bot.hidden || !group.memberIds.includes(bot.id)) && !others.has(key(bot.name)) && key(bot.name) !== "everyone")
    .map(({ id, name }) => ({ id, name, owner: "unavailable" }));
  const known = new Set([...store.bots, ...people].flatMap(({ id, name }) => [id, key(name)]).concat("everyone"));
  const deleted = [...new Map(store.messagesFor(group.threadId).flatMap(({ from }) => from && !known.has(from.botId) && !known.has(key(from.name))
    ? [[key(from.name), { id: from.botId, name: from.name, owner: "deleted" }] as const] : [])).values()];
  const targets = groupResponders(group, text, [...members, ...outside, ...deleted], { kind: "mentions" }).filter(bot => bot.id !== senderId);
  const missed = targets.filter(bot => (ended || "owner" in bot) && !told.has(key(bot.name)));
  if (missed.length) {
    for (const bot of missed) told.add(key(bot.name));
    const names = missed.map(bot => bot.name).join(", ");
    const archived = missed.filter(bot => store.bot(bot.id)?.hidden).length;
    const reason = ended ? "the sender's turn ended" : !archived ? "not in this group"
      : archived === missed.length ? "archived" : "archived or not in this group";
    store.appendMessage(group.threadId, { role: "bot", kind: "activity", tool: { name: `error: ${names} wasn't asked: ${reason}.`, ok: false } });
  }
  return targets.flatMap(bot => !("owner" in bot) ? bot : bot.owner === "deleted" ? [] : null);
}

/** Only explicit tags hand off work. An unaddressed progress update starts no new round. */
export function* groupMentionTargets(store: MentionStore, group: GroupRecord, source: LiveTurn, text: string) {
  if (!text.includes("@") || source.roomMentionChain?.readOnly) return;
  let groups = posted.get(source);
  if (!groups) posted.set(source, groups = new Map());
  let seen = groups.get(group.threadId);
  if (!seen) groups.set(group.threadId, seen = new Set());
  for (const bot of postTargets(store, group, source.botId, text, false, seen)) {
    if (bot && seen.has(bot.id)) continue;
    if (bot) seen.add(bot.id);
    yield bot;
  }
}

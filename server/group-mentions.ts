import { groupResponders } from "./group-responders.ts";
import type { GroupRecord, Store } from "./store.ts";
import type { LiveTurn } from "./turn-registry.ts";

const posted = new WeakMap<LiveTurn, Map<string, Set<string>>>();

/** The bot starts on the tag: what this turn posts from here on is new to it. */
export const tagTaken = (source: LiveTurn, threadId: string, botId: string) => posted.get(source)?.get(threadId)?.delete(botId);

/** Only explicit tags hand off work. An unaddressed progress update starts no new round. */
export function* groupMentionTargets(store: Pick<Store, "bot">, group: GroupRecord, source: LiveTurn, text: string) {
  if (!text.includes("@") || source.roomMentionChain?.readOnly) return;
  const members = group.memberIds.flatMap(id => store.bot(id) ?? []);
  const targets = groupResponders(group, text, members, { kind: "mentions" });
  let groups = posted.get(source);
  if (!groups) posted.set(source, groups = new Map());
  let seen = groups.get(group.threadId);
  if (!seen) groups.set(group.threadId, seen = new Set());
  for (const bot of targets) {
    if (bot.id === source.botId || seen.has(bot.id)) continue;
    seen.add(bot.id);
    yield bot;
  }
}

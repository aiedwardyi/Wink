import { groupMentionNoticeText } from "../shared/chat-error.ts";
import { roomResponders } from "../shared/room-routing.ts";
import { formerSpeakers } from "./message-db.ts";
import { roomPeople } from "./rooms/db.ts";
import { teamBots } from "./rooms/team-bots.ts";
import type { GroupRecord, Store } from "./store.ts";
import type { LiveTurn } from "./turn-registry.ts";

type MentionStore = Pick<Store, "appendMessage" | "bot" | "bots" | "group" | "groupByThread">;
type MentionHistory = Pick<NonNullable<LiveTurn["roomMentionChain"]>, "spoken" | "notices">;
const postChains = new WeakMap<LiveTurn, { groups: Map<string, Set<string>>; notices: Set<string> }>();

export function groupPostChain(source: LiveTurn | undefined, group: GroupRecord): MentionHistory {
  if (!source) return { spoken: new Set(), notices: new Set() };
  if (source.threadId === group.threadId && source.roomMentionChain) return source.roomMentionChain;
  let history = postChains.get(source);
  if (!history) postChains.set(source, history = { groups: new Map(), notices: source.roomMentionChain?.notices ?? new Set() });
  let spoken = history.groups.get(group.id);
  if (!spoken) history.groups.set(group.id, spoken = new Set());
  return { spoken, notices: history.notices };
}

function groupMentionNotice(store: MentionStore, threadId: string, name: string, reason: string) {
  if (!store.groupByThread(threadId)) return;
  store.appendMessage(threadId, { role: "bot", kind: "activity", tool: { name: `error: ${groupMentionNoticeText(name, reason)}`, ok: false } });
}

export function* groupMentionTargets(
  store: MentionStore,
  group: GroupRecord,
  threadId: string,
  senderId: string,
  text: string,
  chain: MentionHistory & { depth: number; limit: number; readOnly: boolean; stopped: () => boolean; active?: boolean },
) {
  if (!text.includes("@")) return;
  const members = group.memberIds.flatMap((id) => store.bot(id) ?? []);
  const others = group.hosted ? [...roomPeople(group.hosted.roomId), ...teamBots(group.hosted.roomId)].map(({ name }) => name) : [];
  const outside = store.bots.filter((bot) => !group.memberIds.includes(bot.id));
  // Keep unavailable names in matching, including longer names. @everyone still selects active members only.
  const externalNames = new Set(others.map((name) => name.trim().normalize("NFC").toLowerCase()));
  const active = members.filter((bot) => !bot.hidden).map(({ id, name }) => ({ id, name }));
  const unavailable: { id: string; name: string }[] = [...members.filter((bot) => bot.hidden), ...outside];
  const match = () => roomResponders(text, [
    ...active,
    ...unavailable.filter(({ name }) => !externalNames.has(name.trim().normalize("NFC").toLowerCase())).map(({ id, name }) => ({ id, name, owner: "unavailable" })),
  ].filter(({ id }) => id !== senderId), { kind: "mentions" }, undefined, undefined, others);
  let targets = match();
  if (!targets.some((target) => active.includes(target))) {
    const former = formerSpeakers(threadId, new Set(store.bots.map(({ id }) => id)));
    if (former.length) {
      unavailable.push(...former);
      targets = match();
    }
  }
  for (const target of targets) {
    const edge = `${senderId}>${target.id}`;
    const live = store.group(group.id);
    const bot = store.bot(target.id);
    const notice = (reason: string) => {
      if (chain.notices.has(target.id)) return;
      chain.notices.add(target.id);
      try { groupMentionNotice(store, threadId, target.name, reason); }
      catch (error) { console.warn("Could not save group notice", error); }
    };
    if (chain.stopped()) notice("the group was stopped");
    else if (chain.active === false) notice("the sender's turn ended");
    else if (chain.readOnly) notice("the turn was read-only");
    else if (!live?.memberIds.includes(target.id) || !bot || bot.hidden) notice("the bot is unavailable in this group");
    else if (chain.spoken.has(edge)) notice("that handoff was already requested");
    else if (chain.depth >= chain.limit) notice("the bot chain reached its limit");
    else {
      chain.spoken.add(edge);
      yield { ...target, notice };
    }
  }
}

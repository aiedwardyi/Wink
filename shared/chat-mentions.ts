import { mentionedBots } from "./room-routing.ts";

type Peer = { id: string; name: string; section?: string; hidden?: boolean };

export function sectionPeers<T extends Peer>(bots: readonly T[], bot: Peer) {
  return bots.filter(candidate => candidate.id !== bot.id && !candidate.hidden &&
    (candidate.section?.trim() ?? "") === (bot.section?.trim() ?? ""));
}

export function tagHint(tagged: Peer[]) {
  return tagged.length
    ? ` The user tagged ${tagged.map(t => `@${t.name} (ask_bot bot_id ${t.id})`).join(" and ")} in their message — bring them in with ask_bot and fold their reply into your answer.`
    : "";
}

export function chatMentions(bots: () => readonly Peer[]) {
  return (bot: Peer, text: string) => tagHint(mentionedBots(text, sectionPeers(bots(), bot)));
}

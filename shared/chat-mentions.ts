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

// The editor saves a chip's source in drafts and sends it as Markdown. Keep
// the name as the file label so restoring the draft still gives one bot chip.
const encodePart = (text: string) => encodeURIComponent(text).replaceAll("(", "%28").replaceAll(")", "%29");

export function pickedMention(peer: Peer, explicit = true) {
  // Space completes a typed name without choosing one of its namesakes.
  const folder = explicit ? "%E2%81%A3bot/" + encodePart(peer.id) + "/" : "";
  const label = explicit ? peer.name.replace(/[\\[\]]/g, "\\$&") : peer.name.replaceAll("[", "&#91;").replaceAll("]", "&#93;");
  return "[\u2063@" + label + "](./" + folder + "%E2%81%A3@" + encodePart(peer.name) + ")";
}

type Pick = { at: number; id: string; name: string };
const chip = /\[\u2063@(?:\\.|[^\]\\\n])*\]\(\.\/%E2%81%A3bot\/([^/)\s]+)\/%E2%81%A3@([^)\s]+)\)/g;

export function readMentionPicks(source: string) {
  const picks: Pick[] = [];
  let removed = 0;
  const text = source.replace(chip, (raw, encodedId, encodedName, index) => {
    let id: string, name: string;
    try {
      id = decodeURIComponent(encodedId);
      name = decodeURIComponent(encodedName);
    } catch { return raw; }
    if (pickedMention({ id, name }) !== raw) return raw;
    picks.push({ at: index - removed, id, name });
    removed += raw.length - name.length - 1;
    return "@" + name;
  });
  return { text, picks };
}

export function chatMentions(bots: () => readonly Peer[]) {
  return (bot: Peer, text: string, picks: readonly Pick[] = []) => {
    const peers = sectionPeers(bots(), bot);
    if (!picks.length) return tagHint(mentionedBots(text, peers));
    // Resolve only the typed spans by name. The words after a short pick
    // might also complete a longer bot's name.
    const tagged = new Set<Peer>();
    let start = 0;
    for (const { at, id, name } of picks) {
      const peer = peers.find(candidate => candidate.id === id && candidate.name === name);
      if (!peer) return "";
      for (const typed of mentionedBots(text.slice(start, at), peers)) tagged.add(typed);
      tagged.add(peer);
      start = at + name.length + 1;
    }
    for (const typed of mentionedBots(text.slice(start), peers)) tagged.add(typed);
    return tagHint([...tagged]);
  };
}

// Who a group line wakes. roomResponders is the one rule for a person's line,
// the host's or a teammate's, on every PC: the host's PC runs its own bots and
// each teammate's PC its own. roomResponder is a bot line's single hop.

const fold = (text: string) => text.normalize("NFC").toLowerCase();

/** Only the typed words address anyone: not a pasted block or an attachment's name. */
export const typedText = (text: string) => text.replace(/<pasted-text\b[^>]*>[\s\S]*?(?:<\/pasted-text>|$)|<attached-(?:file|image)\b[^>]*>/gi, "");

export type RoomRule = { kind: "everyone" } | { kind: "mentions" } | { kind: "member"; botId: string };
export type RoomReplyTo = { from?: { botId: string }; author?: { kind: string; id: string; owner?: string } };

/** Bots @'d by name, longest name first, in order; a picked id settles same-named bots. `others` are names that take a tag from a bot, never wake. */
export function mentionedBots<T extends { name: string; hidden?: boolean; id?: string }>(text: string, peers: readonly T[], picked: readonly string[] = [], others: readonly string[] = []): T[] {
  return tags(text, peers, others, picked).bots;
}

/** For stats: the typed words @ a bot or everyone. */
export function mentionsAnyone<T extends { name: string; hidden?: boolean; id?: string }>(text: string, peers: readonly T[]): boolean {
  const found = tags(typedText(text), peers, [], []);
  return found.everyone || found.bots.length > 0;
}

function tags<T extends { name: string; hidden?: boolean; id?: string }>(text: string, peers: readonly T[], others: readonly string[], picked: readonly string[]) {
  const candidates = [
    ...peers.filter((p) => !p.hidden && p.name.trim()).map((bot) => ({ bot, key: fold(bot.name.trim()) })),
    ...[...others, "everyone"].map((name) => ({ bot: null, key: fold(name.trim()) })).filter(({ key }) => key),
  ].sort((a, b) => b.key.length - a.key.length);
  const lower = fold(text);
  const bots: T[] = [];
  let everyone = false;
  let other = false;
  let at = -1;
  while ((at = lower.indexOf("@", at + 1)) !== -1) {
    if (at > 0 && !/\s/.test(lower[at - 1]!)) continue;
    const rest = lower.slice(at + 1);
    const named = candidates.filter(({ key }) => rest.startsWith(key) && !/[a-z0-9]/i.test(rest[key.length] ?? ""));
    const first = named[0];
    if (!first) continue;
    if (!first.bot) {
      if (first.key === "everyone") everyone = true;
      else other = true;
      continue;
    }
    // a repeat of a picked name stays on the picks, so it never falls through to an unpicked namesake
    const chosen = named.filter((p) => p.bot && p.key.length === first.key.length && p.bot.id !== undefined && picked.includes(p.bot.id)).map((p) => p.bot!);
    const hit = chosen.find((p) => !bots.includes(p)) ?? chosen[0] ?? first.bot;
    if (!bots.includes(hit)) bots.push(hit);
  }
  return { bots, everyone, other };
}

/**
 * Every bot a person's line wakes, the same for every sender: each @'d bot;
 * else, for @everyone, every bot of the group's own; else the bot it replies to;
 * else, unless it tags a person, the group's Who answers. Teammates' bots (they
 * carry an owner) answer only to their name or a reply. Hidden bots never wake.
 */
export function roomResponders<T extends { id: string; name: string; hidden?: boolean; owner?: string }>(
  text: string,
  members: readonly T[],
  rule: RoomRule,
  replyTo?: RoomReplyTo | null,
  picked?: readonly string[],
  people: readonly string[] = [],
): T[] {
  const own = members.filter((member) => !member.hidden && !member.owner);
  const found = tags(typedText(text), members, people, picked ?? []);
  if (found.everyone) return [...own, ...found.bots.filter((bot) => !own.includes(bot))];
  if (found.bots.length) return found.bots;
  const repliedId = replyTo?.from?.botId ?? (replyTo?.author?.kind === "bot" ? replyTo.author.id : undefined);
  const replied = members.find((member) => member.id === repliedId);
  if (replied) return replied.hidden ? [] : [replied];
  if (replyTo?.author?.owner || found.other) return [];
  if (rule.kind === "everyone") return own;
  if (rule.kind === "member") return own.filter((member) => member.id === rule.botId);
  return [];
}

/** Every bot a group line wakes on the whole roster: this PC's members and teammates' bots, with people as tags that wake no one. */
export function groupLineResponders<T extends { id: string; name: string; hidden?: boolean }, B extends { id: string; name: string; owner: string }>(
  text: string,
  members: readonly T[],
  teamBots: readonly B[],
  people: readonly string[],
  rule: RoomRule,
  replyTo?: RoomReplyTo | null,
  picked?: readonly string[],
): Array<T | B> {
  return roomResponders<T | B>(text, [...members, ...teamBots], rule, replyTo, picked, people);
}

export function roomAuthorIsMine(author: { kind: string; id: string }, me?: { id: string; host?: boolean }): boolean {
  return me !== undefined && (me.host ? author.kind === "host" && author.id === "host" : author.kind === "person" && author.id === me.id);
}

export function roomMentionsHost(text: string, host: string, otherNames: readonly string[]): boolean {
  return roomResponder(text, [{ id: "host", name: host }], otherNames, undefined, false) !== null;
}

export function roomResponder<T extends { id: string; name: string }>(
  text: string,
  bots: readonly T[],
  people: readonly string[],
  replyToBotId?: string,
  soloWakes = true,
  otherBots: readonly string[] = [],
): T | null {
  const otherNames = new Set(otherBots.map((name) => fold(name.trim())));
  // People and "everyone" are candidates too, so "@Mina Kim" never half-matches a bot called Mina.
  const names = [
    ...bots.map((bot) => ({ bot, key: fold(bot.name.trim()) })),
    ...[...people, ...otherBots, "everyone"].map((name) => ({ bot: null, key: fold(name.trim()) })),
  ].filter(({ key }) => key).sort((a, b) => b.key.length - a.key.length);
  const lower = fold(text);
  let at = -1;
  let tagged = false;
  while ((at = lower.indexOf("@", at + 1)) !== -1) {
    if (at > 0 && !/\s/.test(lower[at - 1]!)) continue;
    const rest = lower.slice(at + 1);
    const hit = names.find(({ key }) => rest.startsWith(key) && !/[a-z0-9]/i.test(rest[key.length] ?? ""));
    if (hit?.bot) return hit.bot;
    if (hit) {
      tagged = true;
      if (otherNames.has(hit.key)) replyToBotId = undefined;
    }
  }
  return bots.find((bot) => bot.id === replyToBotId) ?? (soloWakes && !tagged && bots.length === 1 ? bots[0]! : null);
}

/** A bot's line wakes only the bot it @'s, never itself: a reply or a solo wake would ping-pong between answers. */
export function botLineResponder<T extends { id: string; name: string }>(text: string, bots: readonly T[], people: readonly string[], authorId: string): T | null {
  const author = bots.find((bot) => bot.id === authorId);
  return roomResponder(text, bots.filter((bot) => bot !== author), author ? [...people, author.name] : people, undefined, false);
}

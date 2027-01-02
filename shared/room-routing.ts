// Who a group line wakes. roomResponders is the one rule for a person's line,
// the host's or a teammate's, on every PC: the host's PC runs its own bots and
// each teammate's PC its own. botLineResponders is the one rule for a bot's line.
import { steadyNow } from "./steady-time.ts";
import { isVisitor } from "./visitors.ts";

const fold = (text: string) => text.normalize("NFC").toLowerCase();

// One limit for every sender. Every joiner build parses entry text up to this; one longer line fails their whole snapshot.
export const ROOM_TEXT_MAX = 20_000;

/** A teammate's PC that was off still answers a line this old once it is back; an older one wakes no bot there. */
export const ROOM_LINE_WAKES_MS = 24 * 60 * 60 * 1000;

/** Whether a request a restart finds is over, on the host's PC and a teammate's alike: its turn was cut, or it is too old to run. */
export const diesAtRestart = (running: boolean, at: number) => running || steadyNow() - at > ROOM_LINE_WAKES_MS;

/** The line as every side counts and stores it: line ends and control characters normalized, edges trimmed, in UTF-16 units. */
export const cleanRoomText = (text: string) =>
  text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();

const LINK = String.raw`!?\[[^\]\n]{0,2000}\]\([^)\n]*\)`;
// words with the links in or beside them, then a link on its own
const UNCUT = [new RegExp(`(?:${LINK}|\\S)+`, "g"), new RegExp(LINK, "g")];

/** Where a part from `start` ends: before a word or link that would be cut in half, unless no part can hold it. */
function partEnd(text: string, start: number): number {
  const end = start + ROOM_TEXT_MAX;
  if (end >= text.length) return text.length;
  const line = Math.max(start, text.lastIndexOf("\n", end - 1) + 1);
  for (const whole of UNCUT) {
    for (const { index, 0: { length } } of text.slice(line, end + ROOM_TEXT_MAX).matchAll(whole)) {
      const at = line + index;
      if (at > start && at < end && at + length > end && length <= ROOM_TEXT_MAX) return at;
    }
  }
  return /[\uD800-\uDBFF]/.test(text.charAt(end - 1)) ? end - 1 : end;
}

/** A bot's longer answer as the lines the room takes, in order. Mask secrets first: a cut would hide half of one. */
export function roomTextParts(text: string): string[] {
  const parts: string[] = [];
  for (let start = 0; start < text.length;) {
    const end = partEnd(text, start);
    const part = text.slice(start, end).trim();
    if (part) parts.push(part);
    start = end;
  }
  return parts;
}

export const roomTextTooLong = (text: string) => cleanRoomText(text).length > ROOM_TEXT_MAX;

/** A host's attachment in a composed message. The room gets the file itself, so its tag is no part of the line. */
export const LOCAL_TAG = /<attached-(image|file)\s+path="([^"]*)"((?:\s+[a-z]+="[^"]*")*)\s*\/?>/g;

/** A file the message box took for a line. A tag in the line's text proves nothing: it can be typed or pasted. */
export type BoxFile = { path: string; name: string };

export const PASTED = /<pasted-text(?:\s+index="\d+")?(\s+encoding="xml")?>\n?([\s\S]*?)\n?<\/pasted-text>/g;
const XML: Record<string, string> = { lt: "<", gt: ">", amp: "&" };

/** A composer paste as people read it: its words, not the markup around them. An encoded tag inside stays words. */
export const unwrapPastes = (text: string) =>
  text.replace(PASTED, (_block, xml: string | undefined, inner: string) =>
    xml ? inner.replace(/&lt;(attached-)/gi, "[$1").replace(/&(lt|gt|amp);/g, (_entity, name: string) => XML[name]!) : inner);

/** What a picker calls the host while the profile has no name. */
export const HOST_LABELS = ["Host", "호스트"];

/** A file, room or speaker label must stay on one prompt line, even from an older PC. */
export const oneLineName = (name: string) => name.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu, "");

/** The group picker's broadcast has its own identity, even when a member's name starts with "everyone". */
export const EVERYONE_MENTION = { id: "__everyone__", name: "everyone" } as const;

/** Only the typed words address anyone: not a pasted block or an attachment's name. */
const nonTyped = /<pasted-text\b[^>]*>[\s\S]*?(?:<\/pasted-text>|$)|<attached-(?:file|image)\b[^>]*>/gi;
export const typedText = (text: string) => text.replace(nonTyped, "");
export const typedPositions = (text: string) => text.replace(nonTyped, (block) => " ".repeat(block.length));
/** A line all in its sender's own typing: no pasted part, no attached file. */
export const ownTyping = ({ text = "", pasted }: { text?: string; pasted?: unknown[] }) => !pasted?.length && typedText(text) === text;

export type RoomRule = { kind: "everyone" } | { kind: "mentions" } | { kind: "member"; botId: string };
export type RoomReplyTo = { from?: { botId: string }; author?: { kind: string; id: string; owner?: string }; noteType?: string };

/** A person a tag can name: a bare name, or with the id a pick carries. */
export type RoomPersonTag = string | { id: string; name: string };

/** Bots @'d by name, longest name first, in order; a picked id settles same-named bots, and a picked person keeps their name from a bot. `others` are people who take a tag from a bot, never wake. */
export function mentionedBots<T extends { name: string; hidden?: boolean; id?: string }>(
  text: string,
  peers: readonly T[],
  picked: readonly string[] = [],
  others: readonly RoomPersonTag[] = [],
  scope: "active" | "archived" = "active",
  mentionAt?: readonly number[],
): T[] {
  if (scope === "archived") return tags(typedText(text), peers, others, picked, true, undefined, mentionAt).archived;
  return tags(text, peers, others, picked, false, undefined, mentionAt).bots;
}

/** For stats: the typed words @ a bot or everyone. */
export function mentionsAnyone<T extends { name: string; hidden?: boolean; id?: string }>(text: string, peers: readonly T[]): boolean {
  const found = tags(typedText(text), peers, [], []);
  return found.everyone || found.bots.length > 0;
}

export function roomWords(text: string, members: readonly { name: string; hidden?: boolean }[], keepBold = true): string {
  const line = text.normalize("NFC");
  let words = "", start = 0;
  if (line.includes("@")) tags(typedPositions(line), members, [], [], false, (at, length) => {
    // cutting a bold tag would leave its marks behind
    if (keepBold && /[*_]/.test(line[at - 1] ?? "")) return;
    words += line.slice(start, at);
    start = at + length;
  });
  return (words + line.slice(start)).trim().replace(/\s+/g, " ");
}

/** The id of the bot, the person or everyone whose name a line opens with: it speaks to them. Of two names `picked` settles which it is; where that is not sure, or two share one, the line stays with `own`. */
export function lineOpensTo(text: string, names: readonly { id: string; name: string; hidden?: boolean }[], own: string, picked: readonly { id: string; sure: boolean }[]): string | undefined {
  const chosen = picked.find((pick) => pick.sure);
  if (chosen) return chosen.id;
  const line = text.normalize("NFC").trimStart();
  const opening = (among: typeof names) => {
    let end = 0;
    tags(line, among, [], [], false, (at, length) => { if (/^[*_]*$/.test(line.slice(0, at))) end = at + length; });
    const { bots: [first], everyone } = tags(line.slice(0, end), among, [], []);
    return { id: first?.id ?? (everyone ? EVERYONE_MENTION.id : undefined), rest: line.slice(end) };
  };
  const mine = names.filter(({ id }) => id === own);
  const longest = opening([...mine, ...names]).id;
  for (const pick of picked) {
    const one = [...names, EVERYONE_MENTION].filter(({ id }) => id === pick.id);
    const { id, rest } = opening(one);
    if (id !== pick.id) continue;
    if (id === longest || !tags(rest, one, [], []).bots.length) return id;
    if (mine.length && opening(mine).id === own) return own;
  }
  return longest;
}

const handoffs = new WeakMap<Set<string>, Set<string>>();
const ACK = /^(?:thanks|thankyou|thx|alldone|done|okay|ok|gotit|감사합니다|완료|확인했습니다)+$/;

export function freshReplyTags<T extends { id: string; name: string }>(chain: Set<string>, author: string, text: string, targets: T[], worked: boolean): T[] {
  if (!targets.length) return [];
  const body = roomWords(fold(text), targets, false);
  const words = body.replace(/[^\p{L}\p{N}]/gu, "");
  if (!worked && !/[?？؟]/.test(body) && ACK.test(words)) return [];
  let seen = handoffs.get(chain);
  if (!seen) handoffs.set(chain, seen = new Set());
  return targets.filter(({ id }) => {
    const key = JSON.stringify([author, id, words]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** A tag starts the line or follows a space, with any bold marks between. */
function opensTag(line: string, at: number): boolean {
  while (line[at - 1] === "*" || line[at - 1] === "_") at--;
  return at === 0 || /\s/.test(line[at - 1]!);
}

/** The words may tag someone: an email address does not. */
export const holdsTag = (line: string) => [...line.matchAll(/@/g)].some(({ index }) => opensTag(line, index));

/** Bots copy "@" with the invisible character prompts put after it (inertMentions). */
const afterAt = (line: string, at: number) => line.slice(at + 1).replace(/^[\u200B\u200D\u2060\uFEFF]+/, "");

/** Fenced code shows words, it speaks to no one. Same length, so positions stay right. */
const FENCE = /^([ \t]*)(`{3,}(?=[^`\n]*$)|~{3,})[^\n]*(?:\n(?!(?:\1)? {0,3}\2[`~]*[ \t]*$)[^\n]*)*(?:\n[^\n]*)?/gm;
const spoken = (text: string) => fold(text).replace(FENCE, (block) => " ".repeat(block.length));
export const withoutFences = (text: string) => text.replace(FENCE, "");

function tags<T extends { name: string; hidden?: boolean; id?: string }>(text: string, peers: readonly T[], others: readonly RoomPersonTag[], mentionIds: readonly string[] | undefined, includeArchived = false, onTag?: (at: number, length: number, bot: T | null) => void, mentionAt?: readonly number[]) {
  const picked = mentionIds ?? [];
  const candidate = (bot: T) => ({ bot, key: fold(bot.name.trim()), id: bot.id });
  const hidden = includeArchived ? peers.filter((p) => p.hidden && p.name.trim()) : [];
  const candidates: Array<{ bot: T | null; key: string; id?: string }> = [
    ...peers.filter((p) => !p.hidden && p.name.trim()).map(candidate),
    ...[...others, EVERYONE_MENTION.name].map((other) => (typeof other === "string" ? { bot: null, key: fold(other.trim()) } : { bot: null, key: fold(other.name.trim()), id: other.id })).filter(({ key }) => key),
    ...hidden.map(candidate),
  ].sort((a, b) => b.key.length - a.key.length);
  const lower = spoken(text);
  // Lowercase can expand a letter, but tag positions belong to the original line.
  const offsets: number[] = [];
  if (onTag && lower.length !== text.length) {
    let source = 0;
    let target = 0;
    for (const letter of text) {
      offsets[target] = source;
      source += letter.length;
      target += letter.toLowerCase().length;
    }
    offsets[target] = source;
  }
  const bots: T[] = [];
  const archived: T[] = [];
  const broadcastPicked = picked.includes(EVERYONE_MENTION.id);
  let everyone = false;
  let other = false;
  const placed = new Map<number, string>();
  if (mentionAt) {
    const offsets = [...fold(text).matchAll(/@/g)];
    for (const [i, index] of mentionAt.entries()) {
      const at = offsets[index]?.index;
      if (at !== undefined && picked[i]) placed.set(at, picked[i]!);
    }
  }
  // Older senders supplied only IDs. Give each to its longest matching tag first.
  const spare = mentionAt ? [] : [...picked];
  const take = (named: typeof candidates) => named.find(({ id }) => id !== undefined && spare.includes(id) && spare.splice(spare.indexOf(id), 1));
  const spots = [...lower.matchAll(/@/g)].flatMap(({ index: at }) => {
    const id = placed.get(at);
    if (!id && !opensTag(lower, at)) return [];
    const rest = afterAt(lower, at);
    const named = candidates.filter(({ key }) => rest.startsWith(key) && !/[a-z0-9]/i.test(rest[key.length] ?? ""));
    if (id) {
      const exact = id === EVERYONE_MENTION.id ? undefined : candidates.find((peer) => peer.id === id);
      return [{ at, rest, named, pick: exact, id }];
    }
    return [{ at, rest, named, id, pick: take(named.filter(({ key }) => key.length === named[0]!.key.length)) }];
  });
  for (const { at, rest, named, pick, id } of spots) {
    if (id && !pick && id !== EVERYONE_MENTION.id) {
      other = true;
      continue;
    }
    if (id === EVERYONE_MENTION.id || (!mentionAt && broadcastPicked && named.some(({ key }) => key === EVERYONE_MENTION.name))) {
      everyone = true;
      continue;
    }
    // Words after an explicit pick can complete a longer archived name.
    const pickedLive = named[0]?.bot?.hidden && named.find((p) => !p.bot?.hidden && p.id && picked.includes(p.id));
    const first = pick ?? take(named) ?? (pickedLive || named[0]);
    if (!first) continue;
    // a repeat of a picked name stays on the picks, so it never falls through to an unpicked namesake;
    // a picked person sorts ahead of a bot with the same name, so the tag stays theirs
    const chosen = mentionAt ? [] : named.filter((p) => p.key.length === first.key.length && p.id !== undefined && picked.includes(p.id));
    const hit = chosen.find((p) => !p.bot || !bots.includes(p.bot)) ?? chosen[0] ?? first;
    if (onTag) {
      const start = offsets[at] ?? at;
      const end = lower.length - rest.length + first.key.length;
      onTag(start, (offsets[end] ?? end) - start, hit.bot);
    }
    if (!hit.bot) {
      if (!id && hit.key === EVERYONE_MENTION.name && !chosen.includes(hit)) everyone = true;
      else other = true;
      continue;
    }
    if (hit.bot.hidden) {
      archived.push(hit.bot);
      other = true;
      // Older clients omitted the broadcast pick. Keep the warning, but honor the
      // reserved tag if it would win among the live names.
      if (mentionIds === undefined) {
        const live = named.find(p => !p.bot?.hidden);
        if (live?.bot === null && live.key === EVERYONE_MENTION.name) everyone = true;
      }
    } else if (!bots.includes(hit.bot)) bots.push(hit.bot);
  }
  return { bots, archived, everyone, other };
}

/**
 * Every bot a person's line wakes, the same for every sender: each @'d bot;
 * else, for @everyone, every bot of the group's own; else the bot it replies to;
 * else, unless it tags a person, the group's Who answers. A picked person outranks
 * the bot it replies to. Teammates' bots (they
 * carry an owner) answer only to their name or a reply. A reply to a guest talks
 * to them: only a tag in it wakes a bot. Hidden bots never wake.
 */
export function roomResponders<T extends { id: string; name: string; hidden?: boolean; owner?: string }>(
  text: string,
  members: readonly T[],
  rule: RoomRule,
  replyTo?: RoomReplyTo | null,
  picked?: readonly string[],
  people: readonly RoomPersonTag[] = [],
  mentionAt?: readonly number[],
): T[] {
  const own = members.filter((member) => !member.hidden && !member.owner);
  const found = tags(typedText(text), members, people, picked, true, undefined, mentionAt);
  if (found.everyone) return [...own, ...found.bots.filter((bot) => !own.includes(bot))];
  if (found.bots.length) return found.bots;
  // a picked person was chosen on purpose, over the bot the line quotes
  if (mentionAt?.length || people.some((person) => typeof person !== "string" && picked?.includes(person.id))) return [];
  const repliedId = replyTo?.from?.botId ?? (replyTo?.author?.kind === "bot" ? replyTo.author.id : undefined);
  const replied = members.find((member) => member.id === repliedId);
  if (replied) return replied.hidden ? [] : [replied];
  if (replyTo?.author?.owner || found.other || fromVisitor(replyTo)) return [];
  if (rule.kind === "everyone") return own;
  if (rule.kind === "member") return own.filter((member) => member.id === rule.botId);
  return [];
}

/** Every bot a group line wakes on the whole roster: this PC's members and teammates' bots, with people as tags that wake no one. */
export function groupLineResponders<T extends { id: string; name: string; hidden?: boolean }, B extends { id: string; name: string; owner: string }>(
  text: string,
  members: readonly T[],
  teamBots: readonly B[],
  people: readonly RoomPersonTag[],
  rule: RoomRule,
  replyTo?: RoomReplyTo | null,
  picked?: readonly string[],
  mentionAt?: readonly number[],
): Array<T | B> {
  return roomResponders<T | B>(text, [...members, ...teamBots], rule, replyTo, picked, people, mentionAt);
}

/** The host or a member. A guest's line is nobody's word: it ends no Stop, and no handoff. */
export const fromMember = (author: { kind: string; id: string }): boolean => author.kind !== "bot" && !isVisitor(author);

/** A guest's line, also the chat row that holds none of its words (rooms/mirror.ts). */
export const fromVisitor = (line?: RoomReplyTo | null): boolean => isVisitor(line?.author) || line?.noteType === "visitor";

/** A group line written off this PC: a person's, or a teammate's own bot, whose id and name can equal a local bot's. */
export const fromTeammate = (author?: { kind: string; owner?: string }): boolean => author?.kind === "person" || Boolean(author?.owner);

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
  picked: readonly string[] = [],
): T | null {
  const otherNames = new Set(otherBots.map((name) => fold(name.trim())));
  const pickedNames = new Set(picked.map((name) => fold(name.trim())));
  // People and "everyone" are candidates too, so "@Mina Kim" never half-matches a bot called Mina.
  // a picked person sorts ahead of a bot with the same name, so the tag stays theirs
  const names = [
    ...picked.map((name) => ({ bot: null, key: fold(name.trim()) })),
    ...bots.map((bot) => ({ bot, key: fold(bot.name.trim()) })),
    ...[...people, ...otherBots, "everyone"].map((name) => ({ bot: null, key: fold(name.trim()) })),
  ].filter(({ key }) => key).sort((a, b) => b.key.length - a.key.length);
  const lower = spoken(text);
  let at = -1;
  let tagged = false;
  while ((at = lower.indexOf("@", at + 1)) !== -1) {
    if (!opensTag(lower, at)) continue;
    const rest = afterAt(lower, at);
    const hit = names.find(({ key }) => rest.startsWith(key) && !/[a-z0-9]/i.test(rest[key.length] ?? ""));
    if (hit?.bot) return hit.bot;
    if (hit) {
      tagged = true;
      if (otherNames.has(hit.key) || pickedNames.has(hit.key)) replyToBotId = undefined;
    }
  }
  return bots.find((bot) => bot.id === replyToBotId) ?? (soloWakes && !tagged && bots.length === 1 ? bots[0]! : null);
}

/** A bot's line wakes only the bots it @'s, in order and each once, never itself: a reply or a solo wake would ping-pong between answers. */
export function botLineResponders<T extends { id: string; name: string; hidden?: boolean }>(text: string, bots: readonly T[], people: readonly string[], authorId: string): T[] {
  const author = bots.find((bot) => bot.id === authorId);
  return mentionedBots(typedText(text), bots.filter((bot) => bot !== author), [], author ? [...people, author.name] : people);
}

/** A correction can change the introduction or another bot's task while repeating this bot's words. */
export function tagWords(text: string, id: string, bots: readonly { id: string; name: string }[], people: readonly string[]) {
  const line = text.normalize("NFC");
  const spans: { at: number; end: number; id?: string }[] = [];
  tags(typedPositions(line), bots, people, [], false, (at, length, bot) => {
    spans.push({ at, end: at + length, id: bot?.id });
  });
  return spans.flatMap((tag, index) => {
    if (tag.id !== id) return [];
    const words = line.slice(tag.end, spans[index + 1]?.at).trim();
    return [{ at: tag.at, words: /[\p{L}\p{N}]/u.test(words) ? words : line }];
  });
}

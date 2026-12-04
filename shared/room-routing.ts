// Which bot a team room message wakes: the first @bot by position, else the
// bot whose entry it replies to, else the only bot for a line that tags no one.
// @everyone and people's names wake nobody.
// The server and the composer share it so the hint matches what runs.

const fold = (text: string) => text.normalize("NFC").toLowerCase();

// One limit for every sender. Every joiner build parses entry text up to this; one longer line fails their whole snapshot.
export const ROOM_TEXT_MAX = 20_000;

/** The line as every side counts and stores it: line ends and control characters normalized, edges trimmed, in UTF-16 units. */
export const cleanRoomText = (text: string) =>
  text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();

export const roomTextTooLong = (text: string) => cleanRoomText(text).length > ROOM_TEXT_MAX;

/** A host's attachment in a composed message. The room gets the file itself, so its tag is no part of the line. */
export const LOCAL_TAG = /<attached-(image|file)\s+path="([^"]*)"((?:\s+[a-z]+="[^"]*")*)\s*\/?>/g;

const PASTED = /<pasted-text(?:\s+index="\d+")?(\s+encoding="xml")?>\n?([\s\S]*?)\n?<\/pasted-text>/g;
const XML: Record<string, string> = { lt: "<", gt: ">", amp: "&" };

/** A composer paste as people read it: its words, not the markup around them. An encoded tag inside stays words. */
export const unwrapPastes = (text: string) =>
  text.replace(PASTED, (_block, xml: string | undefined, inner: string) =>
    xml ? inner.replace(/&lt;(attached-)/gi, "[$1").replace(/&(lt|gt|amp);/g, (_entity, name: string) => XML[name]!) : inner);

/** What a picker calls the host while the profile has no name. */
export const HOST_LABELS = ["Host", "호스트"];

/** Only the typed words address anyone: not a pasted block or an attachment's name. */
export const typedText = (text: string) => text.replace(/<pasted-text\b[^>]*>[\s\S]*?(?:<\/pasted-text>|$)|<attached-(?:file|image)\b[^>]*>/gi, "");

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
      if (otherNames.has(hit.key) || pickedNames.has(hit.key)) replyToBotId = undefined;
    }
  }
  return bots.find((bot) => bot.id === replyToBotId) ?? (soloWakes && !tagged && bots.length === 1 ? bots[0]! : null);
}

/** A bot's line wakes only the bot it @'s, never itself: a reply or a solo wake would ping-pong between answers. */
export function botLineResponder<T extends { id: string; name: string }>(text: string, bots: readonly T[], people: readonly string[], authorId: string): T | null {
  const author = bots.find((bot) => bot.id === authorId);
  return roomResponder(text, bots.filter((bot) => bot !== author), author ? [...people, author.name] : people, undefined, false);
}

// What a session its engine shortened is told: the chat it lost, as history.
import { estimateContextTokens } from "./context-compaction.ts";
import { replayLine, type NativePrompt, type ReplayMessage } from "./turn-context.ts";

/** Texts a session can take at one shortening: its hooks are registered when it starts. */
export const CHAT_PARTS = 40;
// Claude Code swaps a hook text of 10,000 characters or more for a preview
const PART_CHARS = 9_900;
/** One line more than all parts could hold of the shortest one. */
export const CHAT_ROWS = Math.ceil(CHAT_PARTS * PART_CHARS / "User: \n".length);
const TIDY_NOTE = `[Wink, the app this chat runs in, saved it and gives it back after a shortening] The chat between the person and you up to the start of this turn, as it was.
What was asked in it was dealt with at the time, unless the session summary names it as open. Words newer than these stand in the session itself.`;
const TIDY_END = "[End of the earlier chat.]";
const OLD_REQUEST = /\[(Message from|Delegated by) ([^\]\n]+)\. (?:Reply to them|Your reply goes back to them)\.\]/g;

const bytes = (line: string) => Buffer.byteLength(line, "utf8") + 1;
const CHAT_CHARS_PER_TOKEN = 2.2;
export const tidyQuarter = () => process.env.OMB_TIDY_QUARTER === "1";

/** Tokens the chat may take: a quarter of what the session has between its first prompt and the shortening,
 * so half of the free room while the engine's own summary and tail stay below the other half. */
export function tidyRoom(prompt: { first: number; last: number } | undefined, native: Pick<NativePrompt, "first" | "last"> | undefined, nativeAt: number | null, confirmed = false, reportedAt?: number): number {
  const first = native?.first ?? prompt?.first;
  const last = prompt?.last ?? native?.last;
  if (first === undefined || last === undefined) return 0;
  // A tool can fill the window before the next call reports its size.
  const point = tidyQuarter() ? reportedAt ?? last : confirmed && nativeAt !== null ? nativeAt : Math.min(last, nativeAt ?? last);
  return Math.max(0, Math.floor((point - first) / 4));
}

function cutParts(lines: string[]): string[] {
  const parts: string[] = [];
  let part = "";
  for (let line of lines) {
    if (part && part.length + 1 + line.length > PART_CHARS) {
      parts.push(part);
      part = "";
    }
    while (line.length > PART_CHARS) {
      const end = /[\uD800-\uDBFF]/.test(line[PART_CHARS - 1]!) ? PART_CHARS - 1 : PART_CHARS;
      parts.push(line.slice(0, end));
      line = `  ${line.slice(end)}`;
    }
    part = part ? `${part}\n${line}` : line;
  }
  return part ? [...parts, part] : parts;
}

// Packing from the newest end leaves the most space for older lines in the first part.
function prepend({ count, held }: { count: number; held: number }, length: number) {
  const splits = Math.ceil(Math.max(0, length - PART_CHARS) / (PART_CHARS - 2));
  const end = length - splits * (PART_CHARS - 2) + 1;
  if (held + end > PART_CHARS + 1) {
    held = 0;
    count++;
  }
  return { count: count + splits, held: splits ? PART_CHARS + 1 : held + end };
}

/** The chat in parts a hook can return: all of it, else one unbroken run of whole lines up from its newest, or none when not even that one fits. */
export function tidyNote(input: {
  transcript: ReplayMessage[];
  ownTools?: boolean;
  /** the transcript opens with a saved summary */
  summarized: boolean;
  /** tokens the finished text may take */
  room: number;
  order?: string;
  driverKind: string;
  model: string;
}): string[] {
  const line = (message: ReplayMessage, body: string) => {
    const day = message.day ?? "";
    const said = body.slice(day.length);
    // without the check the pattern takes half the time of a long chat
    const text = said.includes("[") ? said.replace(OLD_REQUEST, "[$1 $2.]") : said;
    // set in, or a row's second line reads as a new line of the person's
    return day + replayLine({ role: message.role, engine: message.engine, text }, input.driverKind, input.model).replace(/\r\n|[\r\n\u2028\u2029]/g, "\n  ");
  };
  const { transcript, room } = input;
  const cut = input.ownTools ? "[Older lines are left out for space.]" : "[Older lines are left out for space. search_my_chats finds them.]";
  const quarter = tidyQuarter();
  const maxChars = Math.min(CHAT_PARTS * (PART_CHARS + 1), quarter ? room * CHAT_CHARS_PER_TOKEN : Infinity);
  const end = input.order ? `${TIDY_END}\n\n${input.order}` : TIDY_END;
  const rows: string[] = [];
  const seen = new Set<string>();
  const replies = new Map<string, { at: number; text: string; without: string }[]>();
  const fits: boolean[] = [];
  // the least they can take, so nothing that fits is refused: three bytes a token, 45 for each part, one less when a full part ends the chat
  let left = room * 3 - 44 - [TIDY_NOTE, "", "", end].reduce((sum, text) => sum + bytes(text), 0);
  let least = { count: 1, held: bytes(end) + 1 };
  let extra = 0;
  let chars = 0;
  while (rows.length < transcript.length) {
    const message = transcript[transcript.length - 1 - rows.length]!;
    const text = line(message, message.text);
    let [length, size] = [text.length, bytes(text)];
    let row = text;
    if (message.id) seen.add(message.id);
    if (message.replyToId && message.withoutQuote && !seen.has(message.replyToId)) {
      row = line(message, message.withoutQuote);
      const list = replies.get(message.replyToId) ?? [];
      list.push({ at: rows.length, text, without: row });
      replies.set(message.replyToId, list);
      length = Math.min(length, row.length);
      const without = bytes(row);
      size = Math.min(size, without);
      extra += without - size;
    }
    const previous = least.count;
    least = prepend(least, length);
    const { count, held } = least;
    left -= size + (count - previous) * 45;
    if (left < 0 || count > CHAT_PARTS) break;
    rows.push(row);
    chars += row.length + 1;
    // A short quote can cost less with its source than without it.
    const answers = message.id && replies.get(message.id);
    if (answers) for (const reply of answers) {
      rows[reply.at] = reply.text;
      extra += bytes(reply.text) - bytes(reply.without);
      chars += reply.text.length - reply.without.length;
    }
    const gap = rows.length < transcript.length ? cut.length + 1 : 0;
    const head = TIDY_NOTE.length + 2 + gap;
    fits.push(left >= extra + gap && chars + head <= maxChars && (count < CHAT_PARTS || held + head <= PART_CHARS + 1));
  }
  const packed = [{ count: 1, held: end.length + 2 }];
  const fitsParts = () => {
    while (packed.length <= rows.length) packed.push(prepend(packed.at(-1)!, rows[packed.length - 1]!.length));
    const { count, held } = packed[rows.length]!;
    const head = TIDY_NOTE.length + 2 + (rows.length < transcript.length ? cut.length + 1 : 0);
    return count < CHAT_PARTS || (count === CHAT_PARTS && held + head <= PART_CHARS + 1);
  };
  while (rows.length) {
    if (fits.pop() && fitsParts()) {
      const run = rows.toReversed();
      if (rows.length < transcript.length) run.unshift(cut);
      const parts = cutParts([TIDY_NOTE, "", ...run, "", end]).map((part, index, all) => `[Earlier chat, part ${index + 1} of ${all.length}]\n${part}`);
      if (parts.length <= CHAT_PARTS && estimateContextTokens(parts.map((text) => ({ text }))) <= room &&
        (!quarter || parts.reduce((sum, part) => sum + Math.ceil(part.length / CHAT_CHARS_PER_TOKEN) + 6, 0) <= room)) return parts;
    }
    const id = transcript[transcript.length - rows.length]!.id;
    if (id) for (const reply of replies.get(id) ?? []) {
      rows[reply.at] = reply.without;
      // Only the suffix newer than the changed quote keeps its packing.
      packed.length = Math.min(packed.length, reply.at + 1);
    }
    rows.pop();
  }
  return [];
}

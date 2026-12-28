// What a session its engine shortened is told: the chat it lost, as history.
import { estimateContextTokens } from "./context-compaction.ts";
import { replayExchanges } from "./replay-exchanges.ts";
import { replayLine, type NativePrompt, type ReplayMessage } from "./turn-context.ts";

/** Texts a session can take at one shortening: its hooks are registered when it starts. */
export const CHAT_PARTS = 40;
// Claude Code swaps a hook text of 10,000 characters or more for a preview
const PART_CHARS = 9_900;
/** One line more than all parts could hold of the shortest one. */
export const CHAT_ROWS = Math.ceil(CHAT_PARTS * PART_CHARS / "User: \n".length);

const leastChars = (row: ReplayMessage) => "User: \n".length + (row.text.includes("to them.") ? 0 : Math.min(row.text.length, row.withoutQuote?.length ?? Infinity));

/** Reads a chat from its end until the exchanges alone are twice what a shortening can take: a line near the cut can miss what came before it. */
export function wakeRows(count: number, read: (start: number) => ReplayMessage[]) {
  if (count > CHAT_ROWS) {
    const rows = read(count - CHAT_ROWS);
    let left = 2 * CHAT_PARTS * (PART_CHARS + 1);
    for (const row of rows) if (!row.helper && !row.report) left -= leastChars(row);
    if (left <= 0) return rows;
  }
  return read(0);
}

/** Beyond the biggest possible contiguous replay, only the exchanges and the position of each gap matter. */
export function shorteningRows(transcript: ReplayMessage[]) {
  if (transcript.length <= CHAT_ROWS) return transcript;
  const rows: ReplayMessage[] = [];
  let all = CHAT_PARTS * (PART_CHARS + 1);
  let conversation = all;
  let reports = 0;
  for (let at = transcript.length - 1; at >= 0 && conversation > 0; at--) {
    const row = transcript[at]!;
    reports = row.helper ? reports + 1 : 0;
    // A single short tool line can replace a gap. Never turn a run into one.
    if (all <= 0 && row.helper) {
      if (reports <= 2 || row.day) rows.push(row);
      continue;
    }
    rows.push(row);
    const length = leastChars(row);
    all -= length;
    if (!row.helper && !row.report) conversation -= length;
    if (rows.length === CHAT_ROWS && all === conversation) break;
  }
  return rows.reverse();
}

const TIDY_NOTE = `[Wink, the app this chat runs in, saved it and gives it back after a shortening] The chat between the person and you up to the start of this turn, as it was.
What was asked in it was dealt with at the time, unless the session summary names it as open. Words newer than these stand in the session itself.`;
const TIDY_END = "[End of the earlier chat.]";
const OLD_REQUEST = /\[(Message from|Delegated by) ([^\]\n]+)\. (?:Reply to them|Your reply goes back to them)\.\]/g;

const bytes = (line: string) => Buffer.byteLength(line, "utf8") + 1;
const CHAT_CHARS_PER_TOKEN = 2.2;
// Each part names its own number and the total, which may both have two digits.
const moreDigits = (count: number) => count < 10 ? 0 : count * 2 - 9;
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

/** Give the whole chat when it fits. Otherwise spend the room on the person's exchanges first. */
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
    const text = said.includes("to them.") ? said.replace(OLD_REQUEST, "[$1 $2.]") : said;
    // set in, or a row's second line reads as a new line of the person's
    const indented = /[\r\n\u2028\u2029]/.test(text) ? text.replace(/\r\n|[\r\n\u2028\u2029]/g, "\n  ") : text;
    return day + replayLine({ role: message.role, engine: message.engine, text: indented }, input.driverKind, input.model);
  };
  const { transcript, room } = input;
  const cut = input.ownTools ? "[Older lines are left out for space.]" : "[Older lines are left out for space. search_my_chats finds them.]";
  const quarter = tidyQuarter();
  const maxChars = CHAT_PARTS * (PART_CHARS + 1);
  const end = input.order ? `${TIDY_END}\n\n${input.order}` : TIDY_END;
  const pack = (run: string[]) => cutParts([TIDY_NOTE, "", ...run, "", end]).map((part, index, all) => `[Earlier chat, part ${index + 1} of ${all.length}]\n${part}`);
  const tokens = (parts: string[]) => estimateContextTokens(parts.map((text) => ({ text })));
  const atDensity = (parts: string[]) => quarter ? parts.reduce((sum, part) => sum + Math.ceil(part.length / CHAT_CHARS_PER_TOKEN) + 6, 0) : 0;
  const rows: string[] = [];
  let seen: Set<string> | undefined;
  let helpers = false;
  const replies = new Map<string, { at: number; text: string; without: string }[]>();
  const fits: boolean[] = [];
  // the least they can take, so nothing that fits is refused: three bytes a token, 45 for each part, one less when a full part ends the chat
  let left = room * 3 - 44 - [TIDY_NOTE, "", "", end].reduce((sum, text) => sum + bytes(text), 0);
  let least = { count: 1, held: bytes(end) + 1 };
  let extra = 0;
  let chars = 0;
  while (rows.length < transcript.length) {
    const message = transcript[transcript.length - 1 - rows.length]!;
    helpers ||= !!(message.helper || message.report);
    const text = line(message, message.text);
    let [length, size] = [text.length, bytes(text)];
    let row = text;
    if (!seen && message.replyToId) {
      seen = new Set();
      for (let at = transcript.length - rows.length; at < transcript.length; at++) {
        const id = transcript[at]!.id;
        if (id) seen.add(id);
      }
    }
    if (message.id) seen?.add(message.id);
    if (message.replyToId && message.withoutQuote && !seen!.has(message.replyToId)) {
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
    const answers = replies.size && message.id && replies.get(message.id);
    if (answers) for (const reply of answers) {
      rows[reply.at] = reply.text;
      extra += bytes(reply.text) - bytes(reply.without);
      chars += reply.text.length - reply.without.length;
    }
    const gap = rows.length < transcript.length ? cut.length + 1 : 0;
    const head = TIDY_NOTE.length + 2 + gap;
    const digits = moreDigits(count);
    const numbered = quarter ? end.length + 2 + count * (27 + 6 * CHAT_CHARS_PER_TOKEN) + digits : 0;
    fits.push(left >= extra + gap + digits && chars + head <= maxChars && (!quarter || chars + head + numbered <= room * CHAT_CHARS_PER_TOKEN) &&
      (count < CHAT_PARTS || held + head <= PART_CHARS + 1));
  }
  const packed = [{ count: 1, held: end.length + 2 }];
  const fitsParts = () => {
    if (!replies.size) return true;
    while (packed.length <= rows.length) packed.push(prepend(packed.at(-1)!, rows[packed.length - 1]!.length));
    const { count, held } = packed[rows.length]!;
    const head = TIDY_NOTE.length + 2 + (rows.length < transcript.length ? cut.length + 1 : 0);
    return count < CHAT_PARTS || (count === CHAT_PARTS && held + head <= PART_CHARS + 1);
  };
  const preferred = (previous: string[], limit: number, density: number): string[] => {
    const start = transcript.length - rows.length;
    const tight = limit < room || (quarter && density < room);
    const headers = Math.max(previous.length, 1);
    const digits = moreDigits(headers);
    let available = limit * 3 - bytes(TIDY_NOTE) - bytes(end) - 2 - 45 * headers - digits;
    let remaining = Math.min(maxChars, quarter ? density * CHAT_CHARS_PER_TOKEN - headers * (27 + 6 * CHAT_CHARS_PER_TOKEN) - digits : Infinity) - TIDY_NOTE.length - end.length - 4;
    const rendered = (row: ReplayMessage, body: string, at: number) =>
      at >= start && !row.replyToId ? rows[transcript.length - at - 1]! : line(row, body);
    while (available > 0 && remaining > 0) {
      const selected = replayExchanges(transcript, {
        line: rendered, cost: text => text === cut ? cut.length + 1 : bytes(text), gap: () => cut, room: available, chars: remaining, whole: true,
      });
      if (!selected || selected.first >= start || (tight && !selected.newest)) break;
      const parts = pack(selected.kept.map(row => row.text));
      const over = (tokens(parts) - limit) * 3;
      const excess = Math.max((atDensity(parts) - density) * CHAT_CHARS_PER_TOKEN, (parts.length - CHAT_PARTS) * PART_CHARS);
      if (over <= 0 && excess <= 0) return parts;
      available -= Math.max(over, 0);
      remaining -= Math.max(excess, 0);
    }
    // A blocking report can leave room unused even when the last exchange fits.
    if (tight) return preferred(previous, room, room);
    return previous;
  };
  while (rows.length) {
    if (fits.pop() && fitsParts()) {
      const run = rows.toReversed();
      if (rows.length < transcript.length) run.unshift(cut);
      const parts = pack(run);
      const used = tokens(parts), density = atDensity(parts);
      if (parts.length <= CHAT_PARTS && used <= room && density <= room) {
        if (!helpers || rows.length === transcript.length) return parts;
        return preferred(parts, used, density);
      }
    }
    const id = transcript[transcript.length - rows.length]!.id;
    if (id) for (const reply of replies.get(id) ?? []) {
      rows[reply.at] = reply.without;
      // Only the suffix newer than the changed quote keeps its packing.
      packed.length = Math.min(packed.length, reply.at + 1);
    }
    rows.pop();
  }
  return helpers ? preferred([], room, room) : [];
}

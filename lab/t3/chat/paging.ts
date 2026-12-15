import type { Bot, Message } from "../../../src/state/store-types.ts";
import { Refusal } from "./chat.ts";

const maxPage = 200;

function pageNumber(raw: string | null | undefined, fallback: number) {
  if (raw == null) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new Refusal(400, "Invalid page size");
  return value;
}

function slice(rows: Message[], end: number, count: number) {
  const start = Math.max(0, end - count);
  return { messages: rows.slice(start, end), hasMore: start > 0 };
}

export function createPager() {
  // Chat appends in place, including retries. A replacement snapshot gets a fresh index.
  let source: Message[] | undefined;
  const offsets = new Map<string, number>();
  function indexRows(rows: Message[]) {
    if (source !== rows || offsets.size > rows.length) {
      source = rows;
      offsets.clear();
    }
    for (let i = offsets.size; i < rows.length; i++) {
      const key = rows[i].id;
      if (typeof key !== "string" || !key || offsets.has(key)) throw new Refusal(409, "Ambiguous history cursor");
      offsets.set(key, i);
    }
  }

  function locate(id: string) {
    const index = offsets.get(id);
    if (index === undefined) throw new Refusal(404, "No such message");
    return index;
  }

  function botPage(bot: Bot, query?: URLSearchParams) {
    if (query && (query.size !== 1 || !query.has("messages"))) throw new Refusal(400, "Expected a message count");
    const count = Math.min(pageNumber(query?.get("messages"), maxPage), maxPage);
    indexRows(bot.messages);
    const page = slice(bot.messages, bot.messages.length, count);
    if (!page.hasMore) return { ...bot, ...page };
    let leaf = bot.activeLeafId;
    const workerHistory = bot.messages.toReversed().filter(row => {
      if (row.id !== leaf) return false;
      leaf = row.parentId;
      return (row.kind === "launch" || (row.kind === "note" && row.workerSessionId)) &&
        offsets.get(row.id)! < bot.messages.length - count;
    }).reverse();
    return { ...bot, ...page, workerHistory };
  }

  function messages(rows: Message[], query: URLSearchParams) {
    const { limit, pages, before, around } = Object.fromEntries(query);
    if (new Set(query.keys()).size !== query.size ||
        [...query.keys()].some(key => !["limit", "pages", "before", "around"].includes(key)) ||
        before === "" || around === "" || (before && around)) {
      throw new Refusal(400, "Invalid history query");
    }
    const count = Math.min(pageNumber(limit, 50), maxPage);
    const batches = pageNumber(pages, 1);
    if (batches < 1 || batches > 5 || (batches > 1 && !before)) throw new Refusal(400, "Invalid page count");
    indexRows(rows);
    if (around) {
      const index = locate(around);
      const start = Math.max(0, Math.min(index - Math.floor((count - 1) / 2), rows.length - count));
      return { messages: rows.slice(start, start + count), hasMore: start > 0 };
    }
    return slice(rows, before ? locate(before) : rows.length, count * batches);
  }

  return { botPage, messages };
}

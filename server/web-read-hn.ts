// Hacker News through its Algolia API (the search HN links from every page): a thread or search hits as compact text.
import { htmlToText } from "./web-read-text.ts";

const API = "https://hn.algolia.com/api/v1/";
const HN_ITEM = "https://news.ycombinator.com/item?id=";
const DAY_S = 86_400;
// hn.algolia.com's search page settings (its SearchSettings.ts); anything else on that page gets the plain fetch.
const RANGES: Record<string, number> = { last24h: DAY_S, pastWeek: 7 * DAY_S, pastMonth: 31 * DAY_S, pastYear: 365 * DAY_S };
const PAGE_PARAMS = new Set(["q", "query", "type", "sort", "page", "dateRange", "dateStart", "dateEnd", "prefix"]);
const TYPES = new Set(["story", "comment", "ask_hn", "show_hn", "launch_hn", "job", "poll"]);
const FIELDS: Record<string, string> = { points: "points", comments: "num_comments", date: "created_at_i" };

export type HnRoute = { kind: "item" | "search"; api: URL };

/** The Algolia API URL that answers an HN item page, an hn.algolia.com search page or a search API URL; null for anything else. */
export function hnRoute(url: URL, nowMs: number): HnRoute | null {
  const host = url.hostname.toLowerCase();
  if (host === "news.ycombinator.com") {
    const id = url.pathname === "/item" ? url.searchParams.get("id") ?? "" : "";
    return /^\d{1,12}$/.test(id) ? { kind: "item", api: new URL(`${API}items/${id}`) } : null;
  }
  if (host !== "hn.algolia.com") return null;
  if (/^\/api\/v1\/search(_by_date)?$/.test(url.pathname)) return { kind: "search", api: new URL(url) };
  const params = url.searchParams;
  const raw = (params.get("q") ?? params.get("query") ?? "").trim();
  if (url.pathname !== "/" || !raw || [...params.keys()].some((key) => !PAGE_PARAMS.has(key))) return null;
  const sort = params.get("sort") ?? "byPopularity";
  const type = params.get("type") ?? "story";
  const page = params.get("page") ?? "0";
  const range = params.get("dateRange") ?? "all";
  const [start, end] = [params.get("dateStart") ?? "", params.get("dateEnd") ?? ""];
  if ((sort !== "byPopularity" && sort !== "byDate") || (type !== "all" && !TYPES.has(type)) || !/^\d{1,3}$/.test(page) || (params.get("prefix") ?? "false") !== "false") return null;
  const numeric: string[] = [];
  if (range === "custom") {
    if (!/^\d{1,12}$/.test(start) || !/^\d{1,12}$/.test(end)) return null;
    numeric.push(`created_at_i>${start}`, `created_at_i<${end}`);
  } else if (Object.hasOwn(RANGES, range)) numeric.push(`created_at_i>${Math.floor(nowMs / 1000) - RANGES[range]!}`);
  else if (range !== "all") return null;
  // The page reads author:, by:, story:, points, comments and date filters out of the query text.
  const tags: string[] = [];
  const query = raw
    .replace(/(?:author|by):\s?(\w+)/g, (_, author: string) => (tags.push(`author_${author}`), ""))
    .replace(/story:(\d+)/g, (_, id: string) => (tags.push(`story_${id}`), ""))
    .replace(/(points|comments|date)(!=|<=|>=|=|<|>)(\d+)/g, (_, field: string, op: string, n: string) => (numeric.push(`${FIELDS[field]}${op}${n}`), ""))
    .replace(/\s+/g, " ")
    .trim();
  const api = new URL(`${API}${sort === "byDate" ? "search_by_date" : "search"}`);
  api.searchParams.set("query", query);
  api.searchParams.set("tags", [type === "all" ? "(story,comment,poll,job)" : type, tags.length ? `(${tags.join(",")})` : ""].filter(Boolean).join(","));
  if (params.has("page")) api.searchParams.set("page", page);
  if (numeric.length) api.searchParams.set("numericFilters", numeric.join(","));
  return { kind: "search", api };
}

type Item = { id?: unknown; title?: unknown; url?: unknown; points?: unknown; author?: unknown; created_at?: unknown; text?: unknown; children?: unknown };
type Hit = { objectID?: unknown; title?: unknown; url?: unknown; story_url?: unknown; points?: unknown; num_comments?: unknown; created_at?: unknown; author?: unknown; story_title?: unknown; comment_text?: unknown };

const str = (value: unknown) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");
const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
const day = (value: unknown) => str(value).slice(0, 10);
const plain = (html: unknown) => (typeof html === "string" ? htmlToText(html).text.replace(/\s+/g, " ").trim() : "");
const kids = (item: Item) => (Array.isArray(item.children) ? item.children.filter((kid): kid is Item => kid instanceof Object) : []);

/** A thread: the story's title, link and numbers, then every comment depth-first, indented by depth. */
export function hnItemText(data: unknown): string | null {
  if (!(data instanceof Object) || num((data as Item).id) === null) return null;
  const item = data as Item;
  if (!Array.isArray(item.children) || !(str(item.title) || str(item.text))) return null;
  const lines: string[] = [];
  const stack = kids(item).reverse().map((kid) => ({ kid, depth: 0 }));
  while (stack.length) {
    const { kid, depth } = stack.pop()!;
    // A deleted comment has no author or text, but its replies stay.
    const text = plain(kid.text);
    if (text) lines.push(`${"  ".repeat(depth)}- ${str(kid.author) || "?"}: ${text}`);
    stack.push(...kids(kid).reverse().map((next) => ({ kid: next, depth: depth + 1 })));
  }
  const points = num(item.points);
  const facts = [points === null ? "" : `${points} points`, str(item.author) && `by ${str(item.author)}`, day(item.created_at), `${lines.length} comments`].filter(Boolean).join(" · ");
  const head = [`# ${str(item.title) || `HN item ${item.id}`}`, str(item.url), facts, `${HN_ITEM}${item.id}`, plain(item.text)].filter(Boolean).join("\n");
  return lines.length ? `${head}\n\nComments:\n${lines.join("\n")}` : head;
}

/** One line per hit: title | points, comments, date | HN link | story link. */
export function hnSearchText(data: unknown): string | null {
  const hits = data instanceof Object ? (data as { hits?: unknown }).hits : undefined;
  if (!Array.isArray(hits)) return null;
  const lines = hits.flatMap((raw: Hit, i) => {
    const id = str(raw?.objectID);
    const comment = plain(raw?.comment_text);
    if (!/^\d+$/.test(id) || !(comment || str(raw.title))) return [];
    const title = comment ? `${str(raw.author)} on "${str(raw.story_title)}": ${comment.slice(0, 200)}` : str(raw.title).slice(0, 200);
    const points = num(raw.points);
    const comments = num(raw.num_comments);
    const facts = [points === null ? "" : `${points} pts`, comments === null ? "" : `${comments} comments`, day(raw.created_at)].filter(Boolean).join(", ");
    return [[`${i + 1}. ${title}`, facts, `${HN_ITEM}${id}`, str(raw.url) || str(raw.story_url)].filter(Boolean).join(" | ")];
  });
  if (hits.length && !lines.length) return null;
  const total = num((data as { nbHits?: unknown }).nbHits);
  return `HN search: ${total === null ? "" : `${total.toLocaleString("en-US")} hits, `}showing ${lines.length}${lines.length ? `\n${lines.join("\n")}` : ""}`;
}

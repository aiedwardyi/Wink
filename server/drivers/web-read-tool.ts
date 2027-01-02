// The web_read tool inside the agents proxy: the harness runs steps 0-2; step 4
// borrows a Codex or Grok bot through the same ask_bot call a bot makes itself.
import { WEB_READ_FIRST_MARK, WEB_READ_KINDS, WEB_READ_LOOKUP, WEB_READ_ROUTE, WEB_READ_STOP, WEB_READ_TOOL_NAME, type WebReadResult } from "../../shared/web-read.ts";

type Json = Record<string, unknown>;
type Api = (path: string, init?: RequestInit) => Promise<Json>;
type AskBot = (toBotId: string, message: string) => Promise<Json>;

/** One web_read call ends within this: Wink's read (its own steps get READ_DEADLINE_MS, 30 s), step 4 and the cache write. */
export const WEB_READ_CALL_MS = 120_000;

export const WEB_READ_TOOL = {
  name: WEB_READ_TOOL_NAME,
  description: `Read ${WEB_READ_KINDS} as text. Follow next when present.`,
  inputSchema: {
    type: "object",
    properties: { url: { type: "string" }, own_tool_failed: { type: "boolean" } },
    required: ["url"],
    additionalProperties: false,
  },
};

export function readerPrompt(url: string, searchOnly = false): string {
  const rules = "Use only your web tools: no files, shell, sign-ins or other tools, and no reader or mirror sites (r.jina.ai, fxtwitter, transcript sites).";
  return searchOnly
    ? `[Wink web_read] A teammate needs what web search shows about this page: ${url}\nSearch only; never open linkedin.com pages. ${rules}\nReply "SEARCH:" and then the useful snippets with their links, or "BLOCKED:" and one line on why.`
    : `[Wink web_read] A teammate could not open this page; read it for them: ${url}\n${rules}\nReply with only the page's main text, up to about 6,000 characters, no commentary. If you can't open it but web search shows it, reply "SEARCH:" and then the useful snippets with their links. If neither works, reply "BLOCKED:" and one line on why.`;
}

const shown = (r: Pick<WebReadResult, "status" | "route" | "tried" | "text" | "next">) =>
  JSON.stringify({ status: r.status, route: r.route, tried: r.tried, ...(r.next ? { next: r.next } : {}), ...(r.status === "ok" ? { note: WEB_READ_LOOKUP } : {}), text: r.text });

const LATE = Symbol("late");

/** No `askBot`: the turn answers another bot, so step 4 is skipped. */
export async function webRead(args: Json, api: Api, askBot: AskBot | undefined, guestTurn = false, callMs = WEB_READ_CALL_MS): Promise<{ text: string; isError?: boolean }> {
  const url = typeof args.url === "string" ? args.url.trim() : "";
  if (!url) return { text: "web_read needs url.", isError: true };
  const late = `no reply within web_read's ${Math.round(callMs / 1000)} s limit`;
  const deadline = AbortSignal.timeout(callMs);
  const limit = new Promise<typeof LATE>((resolve) => deadline.addEventListener("abort", () => resolve(LATE), { once: true }));
  const within = <T>(work: Promise<T>) => Promise.race([work, limit]);
  const r = (await within(api(WEB_READ_ROUTE, { method: "POST", signal: deadline, body: JSON.stringify({ url, own_tool_failed: args.own_tool_failed === true, ...(guestTurn ? { no_reader: true } : {}) }) }))) as unknown as WebReadResult | typeof LATE;
  if (r === LATE) return { text: shown({ status: "blocked", route: "stop", tried: [`step 2 fetch: ${late}`], text: WEB_READ_STOP }) };
  if (r.status !== "blocked" || !r.reader || guestTurn) return { text: shown(r) };
  const reader = r.reader;
  const who = `@${reader.name} (${reader.engine})`;
  const tried = [...r.tried];
  let reply: Json;
  try {
    const answered = askBot ? await within(askBot(reader.botId, readerPrompt(r.url, r.searchOnly))) : { error: "skipped, this turn answers another bot, so it can't start one" };
    reply = answered === LATE ? { error: late } : answered;
  } catch (error) {
    reply = { error: (error as Error).message };
  }
  const answer = typeof reply.text === "string" ? reply.text.trim() : "";
  // Only a real reply is page text: a peer that never started or never answered says so in its text.
  const failed = reply.limit ?? reply.error ?? (reply.busy ? "busy" : reply.taskId ? "still working after the wait limit" : reply.replied !== true ? answer.split("\n")[0] || "no reply" : "");
  if (!failed && answer && !/^BLOCKED\b/i.test(answer)) {
    const search = /^SEARCH:/i.test(answer);
    const route = `${search ? "search" : "reader"}:${reader.engine}`;
    const text = search ? `From search results, not the page:\n${answer.replace(/^SEARCH:\s*/i, "")}` : answer;
    // The partial text Wink's own read found stays too: the reader's answer may leave it out.
    const first = r.text ? `${WEB_READ_FIRST_MARK}${r.text}` : "";
    if (search) tried.push(`step 4 ${who}: could not open the page`, `step 5 search snippets via ${who}: ok`);
    else tried.push(`step 4 ${who}: ok`);
    // The server remembers the answer and hands back what the bot may see of it, counted against this reply.
    const kept = (await within(api(WEB_READ_ROUTE, { method: "POST", signal: deadline, body: JSON.stringify({ url: r.url, remember: { route, text, ...(first ? { first } : {}) } }) }).catch((error: Error) => ({ error: error.message })))) as unknown as WebReadResult | { error?: unknown } | typeof LATE;
    if (kept !== LATE && "status" in kept) return { text: shown({ ...kept, tried: kept.status === "ok" ? tried : [...tried, ...kept.tried] }) };
    tried.push(`step 4 ${who}: answer not counted against this reply, so not shown (${kept === LATE ? late : String(kept.error ?? "no reply")})`);
  } else {
    const why = failed ? String(failed) : answer.replace(/^BLOCKED:?\s*/i, "").split("\n")[0] || "no reply";
    tried.push(`step 4-5 ${who}: ${why}`);
  }
  // The partial text Wink's own read found stays in the final answer.
  return { text: shown({ status: "blocked", route: "stop", tried, text: r.text ? `${r.text}\n\n${WEB_READ_STOP}` : WEB_READ_STOP }) };
}

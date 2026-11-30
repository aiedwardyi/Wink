// orbit-web read: a worker pane reads a page through the same reader as web_read.
import type { IncomingMessage, ServerResponse } from "node:http";

import type { WebReadResult } from "../shared/web-read.ts";
import { mailboxScope, paneWebGrant } from "./mailbox.ts";
import type { WebReader } from "./web-read.ts";

export const PANE_WEB_READ_ROUTE = "/api/pane/web-read";
/** Reads one pane may start per minute. */
export const PANE_READS_PER_MINUTE = 20;
const PANES = 300;

type Scope = { pane: string; bot: string; teacher: string };

/** web_read's result as lines a shell prints, not JSON: the same text, tried list and next step. */
export function paneReadText(result: WebReadResult): string {
  const head = [`status: ${result.status}`, `route: ${result.route}`, `url: ${result.url}`, "tried:", ...result.tried.map((step) => `- ${step}`)];
  if (result.next) head.push(`next: ${result.next}`);
  return `${head.join("\n")}${result.text ? `\n\n${result.text}` : ""}\n`;
}

function text(res: ServerResponse, status: number, body: string) {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  res.end(body.endsWith("\n") ? body : `${body}\n`);
}

/**
 * The grant is HMAC'd from this profile's pane key for one pane/bot/teacher, so it is
 * worthless on the mailbox, in another profile, and once the pane closes (`open`).
 */
export function paneWebReadRoute(
  reader: WebReader,
  secret: string,
  open: (scope: Scope) => Promise<boolean>,
  now: () => number = Date.now,
) {
  const paneReads = new Map<string, number[]>();
  return async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const scope = mailboxScope(req.headers, secret, paneWebGrant);
    if (!scope.ok) return text(res, 401, `orbit-web: ${scope.error}`);
    const { pane, bot, teacher } = scope;
    if (!(await open({ pane, bot, teacher }))) return text(res, 403, "orbit-web: this pane is closed, so its grant is too");
    const target = url.searchParams.get("url")?.trim() ?? "";
    if (!target) return text(res, 400, "usage: orbit-web read <url>");
    const at = now();
    const recent = (paneReads.get(pane) ?? []).filter((t) => at - t < 60_000);
    if (recent.length >= PANE_READS_PER_MINUTE) return text(res, 429, `orbit-web: this pane started ${PANE_READS_PER_MINUTE} reads in the last minute; try again in a minute`);
    recent.push(at);
    paneReads.delete(pane);
    paneReads.set(pane, recent);
    if (paneReads.size > PANES) paneReads.delete(paneReads.keys().next().value!);
    return text(res, 200, paneReadText(await reader.read(target, { pane: true })));
  };
}

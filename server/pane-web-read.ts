// orbit-web read: a worker pane reads a page through the same reader as web_read.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";

import type { WebReadResult } from "../shared/web-read.ts";
import { isLoopbackHost } from "./http-helpers.ts";
import { mailboxScope, paneWebGrant } from "./mailbox.ts";
import type { WebReader } from "./web-read.ts";

export const PANE_WEB_READ_ROUTE = "/api/pane/web-read";
/** Reads one pane may start per minute. */
export const PANE_READS_PER_MINUTE = 20;
const PANES = 300;
export const WEB_JOB_FILE = "web-job.json";
const JOB_PANE_RE = /^job-[a-zA-Z0-9_-]{1,124}$/;

type Scope = { pane: string; bot: string; teacher: string };

/** web_read's result as lines a shell prints, not JSON: the same text, tried list and next step. */
export function paneReadText(result: WebReadResult): string {
  const head = [`status: ${result.status}`, `route: ${result.route}`, `url: ${result.url}`, "tried:", ...result.tried.map((step) => `- ${step}`)];
  if (result.next) head.push(`next: ${result.next}`);
  return `${head.join("\n")}${result.text ? `\n\n${result.text}` : ""}\n`;
}

/** Panes on this PC only: never a relay or tailnet request. */
export const paneWebReadServes = (method: string, path: string, relay: boolean, host: string | undefined) =>
  method === "GET" && path === PANE_WEB_READ_ROUTE && !relay && isLoopbackHost(host);

/** Per boot, unlike the pane key: a leaked job token dies at the next restart and never opens the mailbox. */
export function writeWebJob(dir: string, url: string, warn: (line: string) => void = console.warn): string {
  const token = randomBytes(32).toString("hex");
  try {
    const file = join(dir, WEB_JOB_FILE);
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify({ url, token }), { mode: 0o600 });
    chmodSync(file, 0o600);
  } catch (error) {
    warn(`orbit-web: could not write ${WEB_JOB_FILE}; jobs outside panes can't read pages: ${error instanceof Error ? error.message : String(error)}`);
  }
  return token;
}

function jobScope(headers: IncomingHttpHeaders, job: string) {
  const pane = String(headers["x-orbit-pane"]);
  const got = Buffer.from(String(headers.authorization));
  const expected = Buffer.from(`Bearer ${job}`);
  if (job && JOB_PANE_RE.test(pane) && got.length === expected.length && timingSafeEqual(got, expected)) return { ok: true, pane, bot: pane, teacher: pane } as const;
  return { ok: false, error: "unauthorized" } as const;
}

function text(res: ServerResponse, status: number, body: string) {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  res.end(body.endsWith("\n") ? body : `${body}\n`);
}

/**
 * The grant is HMAC'd from this profile's pane key for one pane/bot/teacher, so it is
 * worthless on the mailbox, in another profile, and once the pane closes (`open`).
 * The job token lets unattended jobs (`x-orbit-pane: job-<name>`) read with no open pane.
 */
export function paneWebReadRoute(
  reader: WebReader,
  secret: string,
  open: (scope: Scope) => Promise<boolean>,
  job = "",
  now: () => number = Date.now,
) {
  const paneReads = new Map<string, number[]>();
  return async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const asJob = String(req.headers["x-orbit-pane"]).startsWith("job-");
    const scope = asJob ? jobScope(req.headers, job) : mailboxScope(req.headers, secret, paneWebGrant);
    if (!scope.ok) return text(res, 401, `orbit-web: ${scope.error}`);
    const { pane, bot, teacher } = scope;
    if (!asJob && !(await open({ pane, bot, teacher }))) return text(res, 403, "orbit-web: this pane is closed, so its grant is too");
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

// A file a bot linked that another of the owner's PCs has. This PC asks that one over the live sync
// handshake, once per request, and that PC answers by the rule its own links follow.
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { request } from "node:https";
import { pipeline } from "node:stream";

import { LIVE_SYNC_AUTH_HEADER, LIVE_SYNC_CHALLENGE_PATH, LIVE_SYNC_LINK_PATH, linkScope, refuseLiveSync, type LiveSyncAuth, type LiveSyncPeerClient } from "./auth.ts";
import type { PeerAsk } from "../linked-files.ts";
import { readTextBody } from "./feed.ts";

const ANSWER_MS = 10_000;
const CHALLENGE_MAX_BYTES = 16 * 1024;
const LINK_TARGET = /^\/api\/threads\/[\w-]+\/linked-(?:file(?:\/[^?]*)?|folder)(?:\?|$)/;
const ASKED = ["range", "if-range", "sec-fetch-dest"] as const;
const ANSWERED = [
  "accept-ranges", "access-control-allow-origin", "cache-control", "content-disposition", "content-length", "content-range", "content-security-policy",
  "content-type", "etag", "location", "referrer-policy", "x-content-type-options", "x-file-mark", "x-page-kit", "x-page-word",
] as const;

const pick = (headers: IncomingMessage["headers"], names: readonly string[]): OutgoingHttpHeaders =>
  Object.fromEntries(names.flatMap((name) => headers[name] === undefined ? [] : [[name, headers[name]]]));

function send(base: string, method: "GET" | "POST", path: string, headers: OutgoingHttpHeaders, body?: string): Promise<IncomingMessage | null> {
  return new Promise((resolve) => {
    const { hostname, port } = new URL(base);
    const req = request({ method, hostname, servername: hostname, port: port || 443, path, headers, agent: false }, (res) => {
      req.setTimeout(0);
      resolve(res);
    });
    req.setTimeout(ANSWER_MS, () => req.destroy());
    req.on("error", () => resolve(null));
    req.end(body);
  });
}

/** Passes `req` to the PC behind `client` and its answer to `res`. With nothing sent: false when that PC refused, null when it said nothing. */
export async function askLink(client: LiveSyncPeerClient, url: string, req: IncomingMessage, res: ServerResponse, ask: PeerAsk, redirect: (to: string) => boolean): Promise<boolean | null> {
  // All of the question is in the query, since the proof covers that.
  const query = new URLSearchParams({ to: req.url ?? "", host: req.headers.host ?? "", ...ask });
  for (const name of ASKED) if (req.headers[name] !== undefined) query.set(name, String(req.headers[name]));
  const question = client.createChallengeRequest(linkScope(query));
  if (!question) return false;
  const body = JSON.stringify(question);
  const issued = await send(url, "POST", LIVE_SYNC_CHALLENGE_PATH, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }, body);
  if (!issued) return null;
  const challenge = client.parseChallengeResponse(await readTextBody(issued, CHALLENGE_MAX_BYTES) ?? "");
  const proof = challenge && client.completeChallenge(question, challenge);
  if (!proof) return false;
  const answer = await send(url, "GET", `${LIVE_SYNC_LINK_PATH}?${query}`, { [LIVE_SYNC_AUTH_HEADER]: proof.header });
  if (!answer) return null;
  const status = answer.statusCode ?? 0;
  const to = answer.headers.location;
  if (!(status === 302 ? to !== undefined && redirect(to) : [200, 206, 416].includes(status))) {
    answer.destroy();
    return false;
  }
  if (res.destroyed) {
    answer.destroy();
    return true;
  }
  res.writeHead(status, pick(answer.headers, ANSWERED));
  pipeline(answer, res, () => {});
  return true;
}

/** Answers another PC of the owner. `serve` sees the request as that PC got it. */
export async function answerLink(auth: LiveSyncAuth, req: IncomingMessage, res: ServerResponse, serve: (req: IncomingMessage, res: ServerResponse, ask: PeerAsk) => void): Promise<void> {
  const query = new URL(req.url ?? "/", "https://live-sync.invalid").searchParams;
  const header = req.headers[LIVE_SYNC_AUTH_HEADER];
  const verified = await auth.verifyHandshake(typeof header === "string" ? header : undefined, undefined, linkScope(query));
  const target = query.get("to") ?? "";
  const plain = URL.parse(target, "https://live-sync.invalid")?.pathname === target.split("?")[0];
  if (!verified.ok || req.method !== "GET" || !LINK_TARGET.test(target) || !plain) return refuseLiveSync(res);
  req.url = target;
  req.headers.host = query.get("host") ?? "";
  for (const name of ASKED) req.headers[name] = query.get(name) ?? undefined;
  serve(req, res, { grant: query.get("grant") ?? "", row: query.get("row") ?? "", link: query.get("link") ?? "" });
}

import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { turnIndex } from "../../../server/turn-index.ts";
import { botId, openChat, Refusal, threadId, type ChatOptions, type OpenT3 } from "./chat.ts";

export type Assets = Map<string, { mime: string; content: string | Uint8Array }>;
const scratch = fileURLToPath(new URL("../../../.omb-scratch/", import.meta.url));
const policy = [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'", "img-src 'self' data: blob:", "font-src 'self' data:",
  "base-uri 'none'", "frame-ancestors 'none'", "form-action 'none'",
].join("; ");

async function readBody(req: IncomingMessage) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json") throw new Refusal(415, "Expected JSON");
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 65536) throw new Refusal(413, "Request too large");
    chunks.push(chunk);
  }
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString() || "{}"); } catch { /* refused below */ }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Refusal(400, "Expected an object");
  return body as Record<string, unknown>;
}

export async function startBridge(openT3: OpenT3, assets: Assets, options: ChatOptions = {}) {
  const token = randomBytes(32).toString("hex");
  const streams = new Map<ServerResponse, string | undefined>();
  const cursor = randomBytes(8).toString("hex");
  let sequence = 1;
  let origin = "";
  let closing: Promise<void> | undefined;
  let commands = Promise.resolve();
  const position = () => cursor + ":" + sequence;
  function publish(frame: object) {
    sequence++;
    for (const res of streams.keys()) res.write("id: " + position() + "\ndata: " + JSON.stringify({ ...frame, seq: sequence }) + "\n\n");
  }

  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, "chat-"));
  const discard = () => rm(root, { recursive: true, force: true });
  const chat = await openChat(openT3, root, publish, options).catch(async (error) => { await discard(); throw error; });
  const base = "/api/bots/" + botId;
  const page = "/api/threads/" + threadId + "/messages?limit=200";

  function events(res: ServerResponse, client: string | undefined) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    streams.set(res, client);
    const write = (frame: object) => { res.write("data: " + JSON.stringify(frame) + "\n\n"); };
    write({ kind: "hello", resumed: false, cursor: position(), now: Date.now() });
    chat.replay(write);
    const timer = setInterval(() => write({ kind: "ping", now: Date.now() }), 10000);
    res.once("close", () => {
      clearInterval(timer);
      streams.delete(res);
    });
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    const { method, headers, url = "" } = req;
    if (closing || "http://" + headers.host !== origin || headers["x-trial"] !== token
      || (headers.origin !== undefined && headers.origin !== origin)
      || (headers["sec-fetch-site"] && !["same-origin", "none"].includes(headers["sec-fetch-site"]))
      || (method !== "GET" && headers.origin !== origin)) throw new Refusal(403, "Trial access denied");

    const json = (value: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (method === "GET") {
      const asset = assets.get(url);
      if (asset) {
        res.writeHead(200, { "content-type": asset.mime });
        res.end(asset.content);
        return;
      }
      if (url === "/api/events" || url.startsWith("/api/events?")) return events(res, req.headersDistinct["x-trial-page"]?.[0]);
      if (url === "/api/bots?messages=200") return json({ ...chat.snapshot(), cursor: position() });
      if (url === page) return json({ messages: chat.snapshot().bots[0].messages });
      if (url === "/api/threads/" + threadId + "/turns") {
        const bot = chat.snapshot().bots[0];
        let leaf = bot.activeLeafId;
        const path = bot.messages.toReversed().filter(row => {
          if (row.id !== leaf) return false;
          leaf = row.parentId;
          return true;
        });
        return json(turnIndex(path.reverse().map(({ id, role, kind, text, at }) => ({ id, role, kind, text, at }))));
      }
      if (url === "/api/devices") return json({ devices: [] });
      if (url === "/api/whats-new") return json({ release: null, themes: [] });
      if (url === "/api/catching-up/" + threadId) return json({ catchingUp: false });
      if (url === "/api/about-you?bot=" + botId) return json({ sources: [], declined: true });
      if (url === "/api/usage/board" || url === "/api/usage/board?cursor=trial") return json({
        version: 1, revision: 0, cursor: "trial", full: true, at: Date.now(), runs: "unknown", engines: [],
      });
      if (url === "/api/threads/" + threadId + "/media") return json({
        v: "trial", ids: [], at: [], kind: "", name: [], ref: [], size: [],
      });
      if (url === "/api/config") return json({ computerControl: {}, analytics: false });
      if (url === "/api/routines") return json({ routines: [], runs: [] });
      if (url === "/api/instances" || url === "/api/instances?refresh=1") return json({ instances: [chat.profile] });
    }
    if (url === base || url.startsWith(base + "/")) {
      const path = url.slice(base.length);
      if (method === "POST" && path === "/prewarm") throw new Refusal(501, "Provider warm-up is unavailable in this trial");
      const edit = /^\/messages\/([\w.-]+)\/edit$/.exec(path);
      const cancel = /^\/queue\/([\w.-]+)$/.exec(path);
      const body = await readBody(req);
      // Order acknowledgements only. Even a busy send goes straight to T3.
      const job = commands.then(async () => {
        if (method === "PATCH" && path === "") return chat.patch(body);
        if (method === "POST" && path === "/messages") return chat.send(body);
        if (method === "POST" && path === "/interrupt") {
          const id = headers["x-trial-message"];
          return chat.stop(typeof id === "string" ? id : undefined, body);
        }
        if (method === "POST" && edit) return chat.retry(edit[1], body);
        if (method === "DELETE" && cancel) return chat.stop(cancel[1], body, true);
        throw new Refusal(404, "Unsupported trial route");
      });
      commands = job.then(() => {}, () => {});
      return json(await job);
    }
    throw new Refusal(404, "Unsupported trial route");
  }

  const server = createServer((req, res) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("content-security-policy", policy);
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-content-type-options", "nosniff");
    void route(req, res).catch((error) => {
      const refusal = error instanceof Refusal ? error : new Refusal(502, "The runtime rejected this operation.");
      res.writeHead(refusal.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: refusal.message }));
    });
  });
  async function shutdown() {
    server.close();
    server.closeAllConnections();
    try {
      await commands;
      await chat.close();
    } finally {
      await discard();
    }
  }
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing loopback address");
    origin = "http://127.0.0.1:" + address.port;
    function disconnect(client: string) {
      for (const [res, id] of streams) if (client === id) res.destroy();
    }
    return { origin, token, disconnect, close: () => closing ??= shutdown() };
  } catch (error) {
    await shutdown();
    throw error;
  }
}

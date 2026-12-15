import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { turnIndex } from "../../../server/turn-index.ts";
import type { InstanceInfo, Message, ModelSelection } from "../../../src/state/store-types.ts";
import { createPager } from "./paging.ts";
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

type Body = Record<string, unknown>;
type Chat = Awaited<ReturnType<typeof openChat>>;
type Decision = { requestId: string; behavior: "allow" | "deny" | "answer"; message?: string };
export type BridgeOptions = ChatOptions & {
  live?: { instances: InstanceInfo[]; selection: ModelSelection; history?: Message[]; onMessages?: (rows: Message[]) => void };
  handlers?: {
    authorized?: (page: string) => boolean;
    cancelPending?: () => void;
    respond?: (requester: string, decision: Decision) => Promise<unknown>;
    recover?: (requester: string) => Promise<unknown>;
    acknowledge?: (requester: string, ids: string[]) => Promise<unknown>;
  };
};

function decision(body: Body): Decision {
  const { requestId, behavior, message } = body;
  if (Object.keys(body).some(key => !["requestId", "behavior", "message"].includes(key)) ||
      typeof requestId !== "string" || !requestId ||
      (behavior !== "allow" && behavior !== "deny" && behavior !== "answer") ||
      (message !== undefined && typeof message !== "string")) throw new Refusal(400, "Invalid decision");
  return { requestId, behavior, message };
}

type Connect = (open: OpenT3, root: string, publish: (frame: object, page?: string) => void, options: BridgeOptions) => Promise<Chat>;

export async function startBridge(openT3: OpenT3, assets: Assets, options: BridgeOptions = {}, connect: Connect = openChat) {
  const token = randomBytes(32).toString("hex");
  const streams = new Map<ServerResponse, string | undefined>();
  const cursor = randomBytes(8).toString("hex");
  let sequence = 1;
  let origin = "";
  let closing: Promise<void> | undefined;
  let commands = Promise.resolve();
  const position = () => cursor + ":" + sequence;
  function publish(frame: object, page?: string) {
    sequence++;
    for (const [res, client] of streams) {
      if (page !== undefined && page !== client) continue;
      if (handlers?.authorized && (!client || !handlers.authorized(client))) {
        res.destroy();
        continue;
      }
      res.write("id: " + position() + "\ndata: " + JSON.stringify({ ...frame, seq: sequence }) + "\n\n");
    }
  }

  const handlers = options.live && options.handlers;
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, "chat-"));
  const discard = () => rm(root, { recursive: true, force: true });
  const chat = await connect(openT3, root, publish, options).catch(async (error) => { await discard(); throw error; });
  if (options.live && !chat.profiles?.length) {
    try { await chat.close(); } finally { await discard(); }
    throw new Refusal(503, "Live chat is unavailable");
  }
  const base = "/api/bots/" + botId;
  const thread = "/api/threads/" + threadId;
  const page = thread + "/messages";
  const history = createPager();

  function events(res: ServerResponse, client: string | undefined) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    streams.set(res, client);
    const write = (frame: object) => { res.write("data: " + JSON.stringify(frame) + "\n\n"); };
    write({ kind: "hello", resumed: false, cursor: position(), now: Date.now() });
    chat.replay(write, client);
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

    const clients = req.headersDistinct["x-trial-page"];
    const requester = clients?.[0];
    if (clients && (clients.length !== 1 || !requester || !/^[\w.-]{1,128}$/.test(requester))) {
      throw new Refusal(403, "Invalid trial page");
    }
    function owner() {
      if (!requester) throw new Refusal(403, "Missing trial page");
      return requester;
    }
    if (handlers?.authorized && !handlers.authorized(owner())) throw new Refusal(403, "Unassigned trial page");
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
      if (url === "/api/events" || url.startsWith("/api/events?")) return events(res, requester);
      if (url.startsWith("/api/bots?")) {
        const query = new URLSearchParams(url.slice("/api/bots?".length));
        const state = chat.snapshot(requester);
        return json({ ...state, bots: state.bots.map(bot => history.botPage(bot, query)), cursor: position() });
      }
      if (url === page || url.startsWith(page + "?")) {
        return json(history.messages(chat.snapshot().bots[0].messages, new URLSearchParams(url.slice(page.length))));
      }
      if (url === thread + "/drafts" && handlers?.recover) return json(await handlers.recover(owner()));
      if (url === thread + "/turns") {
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
      if (url === thread + "/media") return json({
        v: "trial", ids: [], at: [], kind: "", name: [], ref: [], size: [],
      });
      if (url === "/api/config") return json({ computerControl: {}, analytics: false });
      if (url === "/api/routines") return json({ routines: [], runs: [] });
      if (url === "/api/instances" || url === "/api/instances?refresh=1") return json({ instances: chat.profiles ?? [chat.profile] });
    }
    const respond = url === thread + "/respond" || url === base + "/respond";
    const ack = url === thread + "/drafts/ack";
    if (url === base || url.startsWith(base + "/") || (method === "POST" && (respond || ack))) {
      const path = url.startsWith(base) ? url.slice(base.length) : url;
      if (method === "POST" && path === "/prewarm") throw new Refusal(501, "Provider warm-up is unavailable in this trial");
      const edit = /^\/messages\/([\w.-]+)\/edit$/.exec(path);
      const cancel = /^\/queue\/([\w.-]+)$/.exec(path);
      const body = await readBody(req);
      // Order acknowledgements only. Even a busy send goes straight to T3.
      const job = commands.then(async () => {
        if (closing) throw new Refusal(403, "Trial closed");
        if (method === "POST" && respond && handlers?.respond) return handlers.respond(owner(), decision(body));
        if (method === "POST" && ack && handlers?.acknowledge) {
          const { ids } = body;
          if (Object.keys(body).length !== 1 || !Array.isArray(ids) || !ids.length ||
              ids.some(id => typeof id !== "string" || !id)) throw new Refusal(400, "Invalid draft list");
          return handlers.acknowledge(owner(), ids);
        }
        if (method === "PATCH" && path === "") {
          const result = await chat.patch(body);
          return { ...result, bot: history.botPage(result.bot) };
        }
        if (method === "POST" && path === "/messages") return chat.send(body, requester);
        if (method === "POST" && path === "/interrupt") {
          const id = headers["x-trial-message"];
          return chat.stop(typeof id === "string" ? id : undefined, body, false, requester);
        }
        if (method === "POST" && edit) return chat.retry(edit[1], body, requester);
        if (method === "DELETE" && cancel) return chat.stop(cancel[1], body, true, requester);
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
      handlers?.cancelPending?.();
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

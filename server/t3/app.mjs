import { randomUUID } from "node:crypto";
import { json, readBody } from "../http-helpers.ts";
import { turnIndex } from "../turn-index.ts";
import { Refusal } from "../../lab/t3/chat/chat.ts";
import { createChat } from "./chat.mjs";
import { startHost } from "./host.mjs";

function channel() {
  const listeners = new Map();
  const prefix = randomUUID();
  let sequence = 0;
  const cursor = () => prefix + ":" + sequence;
  function emit(frame, target) {
    sequence++;
    for (const [res, page] of listeners) {
      if (target && target !== page) continue;
      res.write("id: " + cursor() + "\ndata: " + JSON.stringify({ ...frame, seq: sequence }) + "\n\n");
    }
  }
  function events(res, page, chat) {
    if (res.destroyed) return;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    listeners.set(res, page);
    const write = frame => res.write("data: " + JSON.stringify(frame) + "\n\n");
    write({ kind: "hello", resumed: false, cursor: cursor(), now: Date.now() });
    chat.replay(write, page);
    const timer = setInterval(() => write({ kind: "ping", now: Date.now() }), 10000);
    res.once("close", () => { clearInterval(timer); listeners.delete(res); });
  }
  return { emit, events, cursor, close() { for (const res of listeners.keys()) res.end(); } };
}

function turns(bot) {
  let leaf = bot.activeLeafId;
  const path = bot.messages.toReversed().filter(row => {
    if (row.id !== leaf) return false;
    leaf = row.parentId;
    return true;
  });
  return turnIndex(path.reverse().map(({ id, role, kind, text, at }) => ({ id, role, kind, text, at })));
}

export function createApp(options, launch = startHost, connect = createChat) {
  const chats = new Map();
  let host, closing;
  function server() {
    return host ??= launch(options.root).catch(error => { host = undefined; throw error; });
  }
  async function open(bot) {
    const stream = channel();
    const chat = await connect({ ...options, bot, host: await server(), emit: stream.emit });
    let commands = Promise.resolve();
    return {
      chat, stream,
      run(job) {
        const result = commands.then(job);
        commands = result.catch(() => {});
        return result;
      },
      async close() {
        stream.close();
        await commands;
        await chat.close();
      },
    };
  }
  async function route(req, res, url) {
    const { method, headers } = req;
    const path = url.pathname.replace(/^\/api(?:\/t3)?\//, "");
    const query = new URLSearchParams(url.search);
    if (closing) throw new Refusal(503, "Closing");
    if (path === "instances" && method === "GET") return json(res, 200, { instances: (await server()).instances });
    const match = /^(bots|threads)\/([\w.-]+)(\/.*)?$/.exec(path);
    const page = headers["x-trial-page"] ?? (path === "events" ? query.get("page") : null) ?? "local";
    if (typeof page !== "string" || !/^[\w.-]{1,128}$/.test(page)) throw new Refusal(400, "Invalid page");
    const thread = match?.[1] === "threads";
    const id = match?.[2] ?? query.get("botId");
    const bot = id && options.lookup(id, thread);
    if (!bot) throw new Refusal(404, "Chat not found");
    const { threadId } = bot;
    if (!chats.has(threadId)) chats.set(threadId, open(bot).catch(error => { chats.delete(threadId); throw error; }));
    const { chat, stream, run } = await chats.get(threadId);
    if (closing || options.lookup(bot.id)?.threadId !== threadId) throw new Refusal(409, "Chat changed");
    const action = match?.[3] ?? "";
    if (method === "GET") {
      if (path === "events") return stream.events(res, page, chat);
      const state = chat.snapshot(page);
      const current = state.bots[0];
      if (path === "bots") {
        query.delete("botId");
        return json(res, 200, { ...state, bots: [chat.pager.botPage(current, query.size ? query : undefined)], cursor: stream.cursor() });
      }
      if (thread && action === "/messages") return json(res, 200, chat.pager.messages(current.messages, query));
      if (thread && action === "/drafts") return json(res, 200, await chat.recover(page));
      if (thread && action === "/turns") return json(res, 200, turns(current));
    }
    if (!match) throw new Refusal(404, "Unknown chat route");
    const body = await readBody(req, 512000);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Refusal(400, "Expected JSON");
    const result = await run(async () => {
      if (closing || options.lookup(bot.id)?.threadId !== threadId) throw new Refusal(409, "Chat changed");
      if (method === "POST" && action === "/respond") {
        const { requestId, behavior, message } = body;
        if (!requestId || typeof requestId !== "string" || !["allow", "deny", "answer"].includes(behavior) ||
            (message !== undefined && typeof message !== "string")) throw new Refusal(400, "Invalid decision");
        return chat.respond(page, { requestId, behavior, message });
      }
      if (thread && method === "POST" && action === "/drafts/ack" && Array.isArray(body.ids)) return chat.acknowledge(page, body.ids);
      if (!thread) {
        if (method === "PATCH" && !action) return chat.patch(body);
        if (method === "POST" && action === "/messages") return chat.send(body, page);
        if (method === "POST" && action === "/interrupt") return chat.stop(headers["x-trial-message"], body, false, page);
        const edit = /^\/messages\/([\w.-]+)\/edit$/.exec(action);
        if (method === "POST" && edit) return chat.retry(edit[1], body, page);
        const cancel = /^\/queue\/([\w.-]+)$/.exec(action);
        if (method === "DELETE" && cancel) return chat.stop(cancel[1], body, true, page);
      }
      throw new Refusal(404, "Unknown chat route");
    });
    json(res, 200, result);
  }

  async function handle(req, res, url) {
    try {
      await route(req, res, url);
    } catch (error) {
      if (res.headersSent) return res.end();
      if (error instanceof Refusal) return json(res, error.status, { error: error.message });
      if ([400, 413].includes(error.status)) return json(res, error.status, { error: "Invalid body" });
      console.warn("Wink chat failed", error.name, error.message.slice(0, 140));
      json(res, 502, { error: "Chat engine unavailable" });
    }
  }
  async function close() {
    closing = true;
    await Promise.allSettled([...chats.values()].map(async job => (await job).close()));
    await (await host)?.close();
  }
  return { handle, close };
}

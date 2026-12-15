import { Refusal } from "../../lab/t3/chat/chat.ts";
import { checkSession, threadUrl } from "../../lab/t3/inner/mount.ts";
import { historyScope } from "../../lab/t3/compare/native-history.ts";
import { json, readBody } from "../http-helpers.ts";
import { connectScreen } from "./screen-client.mjs";
import { screenSocket } from "./screen-socket.mjs";
import { displayText } from "./screen-turns.mjs";
import { z } from "zod";

const screens = new WeakMap();
const connect = z.object({ id: z.string().uuid(), data: z.string().max(4096) });
const send = connect.extend({ data: z.array(z.string()).min(1).max(512) });

async function get(host, path) {
  const response = await fetch(host.origin + path, { redirect: "error", signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Refusal(404, "Chat resource unavailable");
  return response;
}

async function environment(host) {
  const descriptor = await (await get(host, "/.well-known/t3/environment")).json();
  if (descriptor.serverVersion !== "0.1.16" || !descriptor.environmentId) throw new Error("Unexpected chat client");
  return descriptor;
}

async function serve(screen, req, res, path, url, owner) {
  const { host, t3ThreadId: threadId, channels, history } = screen;
  const missing = new Refusal(404, "Unknown chat resource");
  if (screen.files && (path.startsWith("/api/assets/") || path.startsWith("/api/attachments/upload/"))) {
    return screen.files.serve(req, res, path);
  }
  if (req.method === "POST" && (path === "/ws" || path === "/send")) {
    const input = (path === "/ws" ? connect : send).safeParse(await readBody(req, 2000000));
    if (!input.success) throw missing;
    const { id, data } = input.data;
    const key = owner + ":" + id;
    if (path === "/ws") {
      if (channels.has(key)) throw missing;
      await screen.reconnect();
      checkSession(await screen.host.access.session());
      if (channels.has(key)) throw missing;
      if (!res.destroyed) channels.set(key, screenSocket(screen, res, data, () => channels.delete(key)));
      return;
    }
    if (!channels.has(key)) throw missing;
    await channels.get(key).receive(data);
    return json(res, 200, {});
  }
  if (req.method !== "GET") throw missing;
  if (path === "/") {
    const { environmentId } = await environment(host);
    const route = new URL(threadUrl(host.origin, environmentId, threadId)).pathname;
    const html = await (await get(host, route)).text();
    const script = "<script>(" + connectScreen.toString() + ")(" + JSON.stringify(route) + ")</script>";
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'self'; frame-ancestors 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; worker-src 'self' blob:; object-src 'none'; form-action 'none'" });
    return res.end(html.replaceAll(/(src|href)="\//g, '$1="' + url.pathname).replace("<head>", () => "<head>" + script));
  }
  if (path === "/.well-known/t3/environment") return json(res, 200, await environment(host));
  if (path === "/api/auth/session") {
    const session = await host.access.session();
    checkSession(session);
    const { authenticated, auth, permissions, sessionMethod, sessionId, expiresAt } = session;
    return json(res, 200, { authenticated, auth, permissions, sessionMethod, sessionId, expiresAt });
  }
  if (path === "/api/orchestration/threads/" + encodeURIComponent(threadId) + "/history") {
    const page = screen.saved?.page(url.searchParams) ??
      await history.page(new URL(path + url.search, host.origin)).then(data =>
        url.searchParams.has("view") ? data : screen.saved?.extend(data) ?? data).catch(() => { throw missing; });
    screen.files?.remember(page.items);
    for (const row of [...page.items.map(entry => entry.item), ...page.messages ?? []]) {
      if (row.text) row.text = displayText(row.text);
    }
    return json(res, 200, page);
  }
  if (!/^\/(?:assets\/[\w.-]+\.[\w]+|favicon\.ico|apple-touch-icon\.png|manifest\.webmanifest)$/.test(path)) throw missing;
  const asset = await get(host, path);
  const type = asset.headers.get("content-type");
  if (!type || type.startsWith("text/html")) throw missing;
  const bytes = Buffer.from(await asset.arrayBuffer());
  res.writeHead(200, { "content-type": type, "cache-control": "private, max-age=31536000, immutable" });
  return res.end(type.startsWith("text/css") ? bytes.toString().replaceAll("/assets/", url.pathname.slice(0, -path.length) + "/assets/") : bytes);
}

export async function screenRoute(req, res, url, owner, lookup, getChat) {
  if (!owner) throw new Refusal(403, "Chat access denied");
  const resource = /^\/api\/t3\/screen\/([\w.-]+)\/([\w.%-]+)(\/.*)$/.exec(url.pathname);
  if (!resource && (req.method !== "GET" || url.pathname !== "/api/t3/screen" || url.searchParams.size !== 1)) {
    throw new Refusal(404, "Unknown chat route");
  }
  const id = resource?.[1] ?? url.searchParams.get("botId");
  const bot = id && lookup(id);
  if (!bot) throw new Refusal(404, "Chat not found");
  const { chat, run } = await getChat(bot);
  const screen = await run(async () => {
    if (!screens.has(chat)) {
      const scope = await chat.screen();
      if (scope.unavailable) return scope;
      const history = historyScope(scope.t3ThreadId, (id, params) => scope.host.access.history(id, params));
      screens.set(chat, Object.assign(scope, { history, channels: new Map() }));
    }
    return screens.get(chat);
  });
  if (screen.unavailable) {
    if (resource || lookup(id)?.threadId !== bot.threadId) throw new Refusal(409, "Chat changed");
    res.setHeader("cache-control", "no-store");
    return json(res, 200, { unavailable: true });
  }
  const { t3ThreadId: threadId } = screen;
  if (!resource || ["/", "/api/auth/session", "/.well-known/t3/environment"].includes(resource[3])) {
    await screen.reconnect?.();
  }
  if (lookup(id)?.threadId !== bot.threadId) throw new Refusal(409, "Chat changed");
  res.setHeader("cache-control", "no-store");
  if (resource) {
    if (resource[2] !== encodeURIComponent(threadId)) throw new Refusal(403, "Chat access denied");
    return serve(screen, req, res, resource[3], url, owner);
  }
  return json(res, 200, { url: "/api/t3/screen/" + encodeURIComponent(id) + "/" + encodeURIComponent(threadId) + "/", threadId });
}

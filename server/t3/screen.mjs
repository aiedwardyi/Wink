import { chatPageCss } from "../../shared/chat-page-css.ts";
import { Refusal } from "../../lab/t3/chat/chat.ts";
import { checkSession, threadUrl } from "../../lab/t3/inner/mount.ts";
import { historyScope } from "../../lab/t3/compare/native-history.ts";
import { json, readBody } from "../http-helpers.ts";
import { connectScreen } from "./screen-client.mjs";
import { chatAsset } from "./screen-language.mjs";
import { offered } from "./screen-commands.mjs";
import { screenSocket } from "./screen-socket.mjs";
import { mentionFiles } from "./screen-composer.mjs";
import { closeChannel, openStream, streamChannel } from "./screen-stream.mjs";
import { engineAsk, fillTalk, presentHistory, talkHoles } from "./screen-talk.mjs";
import { z } from "zod";

const screens = new WeakMap();
export const currentScreen = chat => screens.get(chat);

export function screenConnected(chat) {
  const screen = currentScreen(chat);
  return !screen?.stale && screen?.channels.size > 0;
}

const assets = "/api/t3/screen/assets/words2";
// Pictures added to a message that still waits come inside the command itself.
const limits = { "/ws": 1e4, "/send": 1e8 };
const connect = z.object({ id: z.string().uuid(), data: z.string().max(4096) });
const send = connect.extend({ data: z.array(z.string()).min(1).max(512) });

async function get(host, path) {
  const response = await fetch(host.origin + path, { redirect: "error", signal: AbortSignal.timeout(60000) });
  if (!response.ok) throw new Refusal(404, "Chat resource unavailable");
  return response;
}

const environments = new WeakMap();
async function environment(host) {
  if (environments.has(host)) return environments.get(host);
  const descriptor = await (await get(host, "/.well-known/t3/environment")).json();
  if (descriptor.serverVersion !== "0.1.16" || !descriptor.environmentId) throw new Error("Unexpected chat client");
  environments.set(host, offered(descriptor));
  return descriptor;
}

async function sessionFor(host) {
  // The engine validates the screen grant. A rejected grant requires renewal,
  // but opening a document does not require checking the two other clients.
  try { return await host.access.session(); }
  catch (error) {
    if (!host.renew) throw error;
    await host.renew();
    return host.access.session();
  }
}

async function serve(screen, req, res, path, url, owner) {
  const { host, t3ThreadId: threadId, channels, history } = screen;
  const missing = new Refusal(404, "Unknown chat resource");
  if (screen.files && (path.startsWith("/api/assets/") || path.startsWith("/api/attachments/upload/"))) {
    return screen.files.serve(req, res, path);
  }
  if (req.method === "POST" && (path === "/ws" || path === "/send")) {
    const input = (path === "/ws" ? connect : send).safeParse(await readBody(req, limits[path]));
    if (!input.success) throw missing;
    const { id, data } = input.data;
    const key = owner + ":" + id;
    if (path === "/ws") {
      if (channels.has(key)) throw missing;
      await screen.reconnect();
      checkSession(await sessionFor(screen.host));
      if (channels.has(key)) throw missing;
      if (res.destroyed || res.writableEnded) return;
      const stream = owner === "desktop" && req.headers["x-chat-stream"];
      const output = stream ? streamChannel(stream, id) : res;
      try {
        channels.set(key, screenSocket(screen, output, data, () => {
          channels.delete(key);
          screen.checkPeer?.();
        }));
      } catch (error) {
        if (stream) output.end();
        throw error;
      }
      if (stream) return json(res, 200, {});
      return;
    }
    if (!channels.has(key)) throw missing;
    await channels.get(key).receive(screen.saved?.requests(data) ?? data);
    return json(res, 200, {});
  }
  if (req.method === "POST" && path === "/receipts" && screen.received) {
    const rows = z.array(z.object({
      threadId: z.string(), messageId: z.string(), files: z.array(z.string()).max(100).optional(),
    })).safeParse(await readBody(req, 1e5));
    if (!rows.success) throw missing;
    return json(res, 200, { receipts: rows.data.map(row => ({
      received: screen.received(row), files: row.files?.map(id => screen.uploads.tag(id)),
    })) });
  }
  if (req.method !== "GET") throw missing;
  if (path === "/calls") return json(res, 200, screen.saved?.calls(url.searchParams.get("before")) ?? []);
  if (path === "/mention-files") {
    const { cwd } = screen.current();
    const query = url.searchParams.get("query") ?? "";
    const files = cwd === screen.cwd && query.length <= 256 ? await mentionFiles(cwd, query) : [];
    return json(res, 200, screen.current().cwd === cwd ? files : []);
  }
  if (path === "/") {
    const { environmentId } = await environment(host);
    const route = new URL(threadUrl(host.origin, environmentId, threadId)).pathname;
    const html = await (await get(host, route)).text();
    const share = owner === "desktop" ? "if(frameElement?.chatFetch)window.fetch=frameElement.chatFetch(window.fetch.bind(window));" : "";
    // Use the same pinned command registry as the thread's model picker.
    // The address has to match the page's own, or the browser loads a second copy.
    const args = JSON.stringify([route, screen.current().threadId, assets]).replaceAll("<", "\\u003c");
    const script = "<script>" + share + "(" + connectScreen.toString() + ")(..." + args + ")</script>" +
      `<script type="module">
        import { XS as commands } from "${assets}/assets/collapsible-W_gtMjcM.js";
        import { rL as gen, qI as exit, _L as promise, JI as fail, vF as MessageId, Fo as composer } from "${assets}/assets/diffRendering-C4CKImKg.js";
        document.winkComposer = composer;
        document.winkDelivery(commands.startTurn, { gen, exit, promise, fail, MessageId });
      </script>`;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'self'; frame-ancestors 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; worker-src 'self' blob:; object-src 'none'; form-action 'none'" });
    return res.end(html.replaceAll(/(src|href)="\//g, (match, key, index) =>
      key + '="' + (html.startsWith("assets/", index + match.length) ? assets + "/" : url.pathname))
      .replace("<head>", () => "<head>" + script));
  }
  if (path === "/.well-known/t3/environment") return json(res, 200, await environment(host));
  if (path === "/api/auth/session") {
    const session = await sessionFor(host);
    checkSession(session);
    const { authenticated, auth, permissions, sessionMethod, sessionId, expiresAt } = session;
    // The page asks for a picture only when this answer names file read. The engine session
    // stays the two permissions checkSession just accepted.
    const pagePermissions = Array.isArray(permissions) ? [...permissions] : permissions;
    if (Array.isArray(pagePermissions) && !pagePermissions.includes("filesystem:read")) pagePermissions.push("filesystem:read");
    return json(res, 200, { authenticated, auth, permissions: pagePermissions, sessionMethod, sessionId, expiresAt });
  }
  if (path === "/api/orchestration/threads/" + encodeURIComponent(threadId) + "/history") {
    const page = await screen.saved?.page(url.searchParams) ??
      await history.page(new URL(path + url.search, host.origin)).then(data =>
        screen.saved?.extend(data, url.searchParams.has("view")) ?? data).catch(() => { throw missing; });
    if (talkHoles(page).length) {
      const reader = engineAsk(screen);
      try { await fillTalk(page, reader); } finally { reader?.close(); }
    }
    presentHistory(page, screen);
    screen.files?.remember(page.items);
    return json(res, 200, page);
  }
  if (!/^\/(?:assets\/[\w.-]+\.[\w]+|favicon\.ico|apple-touch-icon\.png|manifest\.webmanifest)$/.test(path)) throw missing;
  return serveAsset(host, res, path);
}

async function serveAsset(host, res, path) {
  const asset = await get(host, path);
  const type = asset.headers.get("content-type");
  if (!type || type.startsWith("text/html")) throw new Refusal(404, "Unknown chat resource");
  let bytes = Buffer.from(await asset.arrayBuffer());
  // The pinned page reads the same thread for queue display and editing.
  if (path === "/assets/diffRendering-C4CKImKg.js") {
    bytes = Buffer.from(bytes.toString()
      .replace("let o=_f(a(t(e)).data);return o===r", "let o=document.winkWaiting(_f(a(t(e)).data),a);return o===r")
      .replace("canSendNow:n===null", "canSendNow:!e.winkWaiting&&n===null"));
  }
  res.writeHead(200, { "content-type": type, "cache-control": "private, max-age=31536000, immutable" });
  return res.end(type.startsWith("text/css") ? chatPageCss(bytes.toString()).replaceAll("/assets/", "/api/t3/screen/assets/") : chatAsset(path, bytes));
}

function helperScreen(parent, segment) {
  // Delegated thread IDs can themselves contain percent escapes.
  const id = [...parent.children ?? []].find(child => encodeURIComponent(child) === segment);
  if (!id || id === "." || id === "..") throw new Refusal(403, "Chat access denied");
  const screens = parent.helperScreens ??= new Map();
  if (!screens.has(id)) {
    const history = historyScope(id, (thread, params) => parent.host.access.history(thread, params));
    screens.set(id, {
      t3ThreadId: id, readOnly: true, projectId: parent.projectId, history, channels: new Map(),
      get host() { return parent.host; },
      get roster() { return parent.roster; },
      reconnect: parent.reconnect,
      current() {
        if (!parent.children.has(id)) throw new Refusal(403, "Chat access denied");
        return parent.current();
      },
    });
  }
  return screens.get(id);
}

export async function screenRoute(req, res, url, owner, lookup, getChat, currentHost, signedOut, bots) {
  if (!owner) throw new Refusal(403, "Chat access denied");
  if (owner === "desktop" && url.pathname === "/api/t3/screen/stream") {
    if (req.method === "GET") return openStream(res);
    if (req.method === "DELETE") {
      closeChannel(req.headers["x-chat-stream"], url.searchParams.get("id"));
      return json(res, 200, {});
    }
  }
  // Only the native bundle has shared URLs. Attachments and project files
  // always pass through the thread's own scope below.
  // The page's words and styles are rewritten on the way out. A new path keeps the immutable copies of an older release out.
  const prefix = url.pathname.startsWith(assets + "/") ? assets : "/api/t3/screen";
  const bundle = url.pathname.startsWith(prefix) && /^(\/assets\/[\w.-]+\.[\w]+)$/.exec(url.pathname.slice(prefix.length));
  if (bundle && req.method === "GET") {
    const host = currentHost?.();
    if (!host) throw new Refusal(404, "Chat resource unavailable");
    return serveAsset(host, res, bundle[1]);
  }
  const resource = /^\/api\/t3\/screen\/([\w.-]+)\/([\w.%-]+)(\/.*)$/.exec(url.pathname);
  const recheck = !resource && url.searchParams.get("recheck") === "1";
  if (!resource && (req.method !== "GET" || url.pathname !== "/api/t3/screen" || url.searchParams.size !== (recheck ? 3 : 2))) {
    throw new Refusal(404, "Unknown chat route");
  }
  const id = resource?.[1] ?? url.searchParams.get("botId");
  const bot = id && lookup(id);
  if (!bot) throw new Refusal(404, "Chat not found");
  // The window can still show the task this bot had before.
  if (!resource && url.searchParams.get("chatId") !== bot.threadId) throw new Refusal(409, "Chat changed");
  const { chat, run, starts } = await getChat(bot);
  // The check can take a while. A model picked meanwhile opens its page without waiting for it.
  if (recheck) await chat.recheck?.();
  // The open page's writer orders sends with edits. Routing its connection
  // checks through the same writer would stall them during preparation.
  const visible = screens.get(chat);
  const sending = req.method === "POST" && resource?.[3] === "/send" && visible?.writer &&
    !visible.stale && visible.host && resource[2] === encodeURIComponent(visible.t3ThreadId);
  const screen = sending ? visible : await run(async () => {
    // Account discovery can finish while the saved history is being imported.
    if (!resource && signedOut?.(bot)) return { unavailable: true };
    const open = screens.get(chat);
    // A new folder starts a new engine thread, and a page stays on the one it opened with.
    if (resource && open?.stale) throw new Refusal(409, "Chat changed");
    if (!open || open.stale || !resource && open.cwd !== bot.cwd) {
      const scope = await chat.screen();
      if (scope.unavailable) return scope;
      for (const channel of open?.channels.values() ?? []) channel.close();
      for (const helper of open?.helperScreens?.values() ?? []) {
        for (const channel of helper.channels.values()) channel.close();
      }
      const history = historyScope(scope.t3ThreadId, (id, params) => scope.host.access.history(id, params));
      screens.set(chat, Object.assign(scope, { history, channels: new Map(), checkPeer: starts?.checkPeer }));
    } else if (!resource || !open.host) {
      await open.reconnect?.();
    }
    return screens.get(chat);
  });
  if (screen.unavailable) {
    if (resource || lookup(id)?.threadId !== bot.threadId) throw new Refusal(409, "Chat changed");
    res.setHeader("cache-control", "no-store");
    return json(res, 200, { unavailable: true });
  }
  if (typeof bots === "function") screen.roster = bots;
  const { t3ThreadId: threadId } = screen;
  if (lookup(id)?.threadId !== bot.threadId) throw new Refusal(409, "Chat changed");
  res.setHeader("cache-control", "no-store");
  if (resource) {
    const page = resource[2] === encodeURIComponent(threadId) ? screen : helperScreen(screen, resource[2]);
    return serve(page, req, res, resource[3], url, owner);
  }
  return json(res, 200, { url: "/api/t3/screen/" + encodeURIComponent(id) + "/" + encodeURIComponent(threadId) + "/", threadId });
}

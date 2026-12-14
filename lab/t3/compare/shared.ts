import type { BrowserContext, Page, WebSocketRoute } from "playwright";
import { pictureContext } from "../../../.claude/skills/verify-wink/picture-shots.mjs";
import { withChat, type PreviewMode } from "../chat/browser.ts";
import type { ChatOptions } from "../chat/chat.ts";
import { bindThread, chatRoutes, checkSession, threadUrl } from "../inner/mount.ts";
import { createDisplay } from "./display.ts";
import { nativeProfiles, permits } from "./native-commands.ts";
import { historyScope, type nativeHistory } from "./native-history.ts";
import { shellScope } from "./shell-scope.ts";
import { openT3 } from "../runtime.mjs";

type Inspect = (frame: string) => void;
type Access = NonNullable<Awaited<ReturnType<typeof openT3>>["inner"]> & {
  inspect?: Inspect;
  profiles?: ReturnType<typeof nativeProfiles>;
  history?: ReturnType<typeof nativeHistory>;
};
type Host = ReturnType<typeof bindThread>;
type Mount = { page: Page; host: Host; threadId: string };
type Mounted<T> = Mount & { inner: T };
type Audit = (event: string) => void;

export { permits };

function forward(route: WebSocketRoute, access: Access, audit: Audit, allowed: (url: URL) => boolean,
  history?: ReturnType<typeof historyScope>) {
  const url = new URL(route.url());
  if (!allowed(url) || url.hash || url.searchParams.getAll("orchestrationProtocol").join() !== "2") {
    audit("blocked socket");
    return route.close();
  }
  const windows = url.searchParams.getAll("ackWindow");
  if (windows.length > 1 || !["1", "4"].includes(windows[0] ?? "1")) return route.close();
  const batch = Number(windows[0] ?? "1");
  const server: WebSocket = access.rpc();
  const scope = shellScope(access.threadId, history);
  server.binaryType = "arraybuffer";
  const close = () => {
    server.close();
    void route.close().catch(() => {});
  };
  route.onClose(() => server.close());
  server.onerror = () => { audit("socket error"); close(); };
  server.onclose = close;
  server.onmessage = ({ data }) => {
    try {
      const frame = scope.response(typeof data === "string" ? data : Buffer.from(data));
      access.inspect?.(frame.toString());
      route.send(frame);
    } catch {
      audit("rejected server frame");
      close();
    }
  };
  route.onMessage(data => {
    if (!permits(data, access.threadId, audit, access.profiles)) {
      // Reject only this request. Optional shell subscriptions share the chat socket.
      try {
        const { _tag, id, tag } = JSON.parse(data.toString());
        if (_tag !== "Request" || !(typeof id === "string" || Number.isSafeInteger(id))) return close();
        audit("denied " + (/^[a-zA-Z.-]{1,70}$/.test(tag) ? tag : "request"));
        return route.send(JSON.stringify({
          _tag: "Exit", requestId: id,
          exit: { _tag: "Failure", cause: [{ _tag: "Die", defect: "Outside the trial" }] },
        }));
      } catch {
        return close();
      }
    }
    const packet = JSON.parse(data.toString());
    try {
      scope.request(packet);
    } catch {
      return close();
    }
    if (packet._tag === "Request" && packet.tag === "orchestration.subscribeThread") {
      audit(packet.payload.acceptBoundedSnapshot ? "bounded thread requested" : "full thread requested");
    }
    data = JSON.stringify(packet);
    if (server.readyState === WebSocket.CONNECTING) {
      server.addEventListener("open", () => server.send(data), { once: true });
    } else if (server.readyState === WebSocket.OPEN) {
      // The web client acknowledges four chunks at once. The host socket counts individual acks.
      const count = packet._tag === "Ack" ? batch : 1;
      for (let i = 0; i < count; i++) server.send(data);
    }
  });
}

async function guard(context: BrowserContext, access: Access, audit: Audit) {
  const { origin, threadId } = access;
  const descriptor = await fetch(origin + "/.well-known/t3/environment", {
    signal: AbortSignal.timeout(5000), redirect: "error",
  });
  if (!descriptor.ok) throw new Error("Missing trial environment");
  const { environmentId, serverVersion } = await descriptor.json();
  if (serverVersion !== "0.1.16" || !environmentId) throw new Error("Unexpected trial environment");
  const host = bindThread(context, origin, environmentId, threadId);
  const { socket } = chatRoutes(origin, environmentId);
  const history = access.history && historyScope(threadId, access.history);
  await context.routeWebSocket("**/*", route => forward(route, access, audit, socket, history));
  await context.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin || url.username || url.password || url.hash || request.method() !== "GET") return route.abort();
    if (request.isNavigationRequest() && url.href !== host.url) return route.abort();
    if (url.href === origin + "/api/auth/session") {
      try {
        const state = await access.session();
        checkSession(state);
        const { authenticated, auth, permissions, scopes, sessionMethod, sessionId, expiresAt } = state;
        return await route.fulfill({
          json: { authenticated, auth, permissions, scopes, sessionMethod, sessionId, expiresAt },
          headers: { "cache-control": "no-store" },
        });
      } catch {
        return route.abort();
      }
    }
    if (url.pathname.endsWith("/history")) {
      if (history) {
        try {
          const json = await history.page(url);
          audit("thread history");
          return await route.fulfill({ json, headers: { "cache-control": "no-store" } });
        } catch { /* Refuse the page without exposing the upstream error. */ }
      }
      audit("denied history");
      return route.abort();
    }
    if (url.href !== host.url && url.href !== origin + "/.well-known/t3/environment" &&
        !url.pathname.startsWith("/assets/") && !/^\/[\w.-]+\.(svg|png|ico|woff2)$/.test(url.pathname)) {
      return route.abort();
    }
    return route.continue();
  });
  return host;
}

export async function withShared<T>({
  mountInner, drive, audit = () => {}, afterClose, inspect, mode, openRuntime = openT3, chatOptions = {},
}: {
  mode?: PreviewMode;
  openRuntime?: typeof openT3;
  chatOptions?: ChatOptions;
  mountInner: (input: Mount) => Promise<T>;
  drive: (input: Mounted<T> & { wink: Page; openInner: (width: number) => Promise<Mounted<T>> }) => Promise<void>;
  audit?: Audit;
  inspect?: Inspect;
  afterClose?: (root: string) => void;
}, runChat = withChat) {
  const profiles = nativeProfiles(chatOptions, openRuntime !== openT3);
  const display = chatOptions.sidebar ? await createDisplay(
    chatOptions.live?.selection ?? { instanceId: "codex", model: "gpt-5.4" },
  ) : undefined;
  let access: Access;
  await runChat(async options => {
    const runtime = await openRuntime({ ...options, browser: true });
    try {
      if (!runtime.inner) throw new Error("Missing native thread access");
      access = { ...runtime.inner, inspect, profiles };
      threadUrl(access.origin, "local", access.threadId);
      checkSession(await access.session());
    } catch (error) {
      await runtime.close();
      throw error;
    }
    return {
      ...runtime,
      async close() {
        await runtime.close();
        afterClose?.(options.root);
      },
    };
  }, async openPage => {
    const wink = await openPage(mode ? { viewport: null } : pictureContext(), () => {});
    const browser = wink.context().browser()!;
    const contexts: BrowserContext[] = [];
    async function openInner(width?: number) {
      const context = await browser.newContext({ ...(mode ? { viewport: null } : pictureContext(width)), serviceWorkers: "block", permissions: [],
        acceptDownloads: false, locale: "en-US", colorScheme: "light" });
      contexts.push(context);
      const host = await guard(context, access, audit);
      const page = await context.newPage();
      page.setDefaultTimeout(12000);
      const input = { page, host, threadId: access.threadId };
      await display?.(input);
      const inner = await mountInner(input);
      if (display) await page.locator("[data-wink-inner-slot] slot").waitFor({ state: "attached" });
      return { ...input, inner };
    }
    try {
      await drive({ ...await openInner(), wink, openInner });
    } finally {
      await Promise.all(contexts.map(context => context.close()));
    }
  }, chatOptions, mode);
}

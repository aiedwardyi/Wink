import type { BrowserContext, Page, WebSocketRoute } from "playwright";
import { pictureContext } from "../../../.claude/skills/verify-wink/picture-shots.mjs";
import { withChat, type PreviewMode } from "../chat/browser.ts";
import { bindThread, chatRoutes } from "../inner/mount.ts";
import { shellScope } from "./shell-scope.ts";
import { openT3 } from "../runtime.mjs";

type Inspect = (frame: string) => void;
type Access = NonNullable<Awaited<ReturnType<typeof openT3>>["inner"]> & { inspect?: Inspect };
type Host = ReturnType<typeof bindThread>;
type Mount = { page: Page; host: Host; threadId: string };
type Mounted<T> = Mount & { inner: T };
type Audit = (event: string) => void;

const reads = new Set([
  "server.getConfig", "server.getSettings", "subscribeServerConfig", "subscribeServerLifecycle",
  "server.getProviderRuntimeModeLimits", "orchestration.subscribeShell", "orchestration.getOlderSettledThreads",
  "orchestration.getArchivedShellSnapshot",
]);
const threadReads = new Set([
  "orchestration.subscribeThread", "orchestration.getThreadProjection",
  "orchestration.getThreadFamily", "orchestration.getTurnItem", "orchestration.subscribePromptSuggestion",
]);
const commands = new Set([
  "thread.visit", "thread.model-selection.set", "message.dispatch", "run.interrupt",
  "queue.resume", "queued-message.promote-to-steer", "thread.stop", "queued-run.start",
]);

export function permits(data: string | Buffer, threadId: string, audit: Audit) {
  try {
    const packet = JSON.parse(data.toString());
    if (["Ack", "Interrupt", "Ping", "Eof"].includes(packet._tag)) return true;
    if (packet._tag !== "Request") return false;
    const { tag, payload } = packet;
    const name = tag === "orchestration.dispatchCommand" ? payload.type : tag;
    if (/^[a-zA-Z.-]{1,70}$/.test(name)) audit(name);
    if (reads.has(tag)) return true;
    if (payload.threadId !== threadId) return false;
    if (threadReads.has(tag)) return true;
    if (tag !== "orchestration.dispatchCommand" || !commands.has(payload.type)) return false;
    const runPrefix = "run:thread:" + encodeURIComponent(threadId) + ":ordinal:";
    for (const id of [payload.runId, payload.queuedRunId, payload.targetRunId, payload.dispatchMode?.targetRunId]) {
      if (id !== undefined && (typeof id !== "string" || !id.startsWith(runPrefix) ||
          !/^[1-9]\d*$/.test(id.slice(runPrefix.length)))) return false;
    }
    if (payload.type === "thread.stop" || payload.type === "queued-run.start") {
      const keys = ["type", "commandId", "threadId"];
      if (payload.type === "queued-run.start") keys.push("runId");
      return keys.every(key => typeof payload[key] === "string") && Object.keys(payload).length === keys.length;
    }
    const selection = payload.modelSelection;
    if (selection && (selection.instanceId !== "codex" || !["gpt-5.4", "gpt-5.5"].includes(selection.model))) return false;
    if (payload.type === "message.dispatch") {
      if (payload.attachments.length || payload.dispatchMode.workspaceStrategy) return false;
      const keys = ["type", "commandId", "threadId", "messageId", "text", "attachments", "modelSelection",
        "createdBy", "creationSource", "deliveryIntent", "dispatchMode", "explicitQueue", "titleSeed"];
      if (Object.keys(payload).some(key => !keys.includes(key))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function forward(route: WebSocketRoute, access: Access, audit: Audit, allowed: (url: URL) => boolean) {
  const url = new URL(route.url());
  if (!allowed(url) || url.hash || url.searchParams.getAll("orchestrationProtocol").join() !== "2") {
    audit("blocked socket");
    return route.close();
  }
  const windows = url.searchParams.getAll("ackWindow");
  if (windows.length > 1 || !["1", "4"].includes(windows[0] ?? "1")) return route.close();
  const batch = Number(windows[0] ?? "1");
  const server = access.rpc();
  const scope = shellScope(access.threadId);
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
    if (!permits(data, access.threadId, audit)) {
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
      // Get the full trial thread on this subscription. The host has no authenticated history GET.
      packet.payload.acceptBoundedSnapshot = false;
      audit("full thread requested");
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
  await context.routeWebSocket("**/*", route => forward(route, access, audit, socket));
  await context.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin || url.username || url.password || request.method() !== "GET") return route.abort();
    if (request.isNavigationRequest() && url.href !== host.url) return route.abort();
    if (url.pathname === "/api/auth/session" && !url.search) {
      try {
        const state = await access.session();
        return await route.fulfill({ json: state, headers: { "cache-control": "no-store" } });
      } catch {
        return route.abort();
      }
    }
    if (url.href !== host.url && url.href !== origin + "/.well-known/t3/environment" &&
        !url.pathname.startsWith("/assets/") && !/^\/[\w.-]+\.(svg|png|ico|woff2)$/.test(url.pathname)) {
      if (url.pathname.endsWith("/history")) audit("denied history");
      return route.abort();
    }
    return route.continue();
  });
  return host;
}

export async function withShared<T>({
  mountInner, drive, audit = () => {}, afterClose, inspect, mode,
}: {
  mode?: PreviewMode;
  mountInner: (input: Mount) => Promise<T>;
  drive: (input: Mounted<T> & { wink: Page; openInner: (width: number) => Promise<Mounted<T>> }) => Promise<void>;
  audit?: Audit;
  inspect?: Inspect;
  afterClose?: (root: string) => void;
}) {
  let access: Access;
  await withChat(async options => {
    const runtime = await openT3({ ...options, browser: true });
    access = { ...runtime.inner!, inspect };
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
      return { ...input, inner: await mountInner(input) };
    }
    try {
      await drive({ ...await openInner(), wink, openInner });
    } finally {
      await Promise.all(contexts.map(context => context.close()));
    }
  }, {}, mode);
}

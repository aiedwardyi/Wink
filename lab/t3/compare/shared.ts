import type { BrowserContext, Page, WebSocketRoute } from "playwright";
import { pictureContext } from "../../../.claude/skills/verify-wink/picture-shots.mjs";
import { withChat } from "../chat/browser.ts";
import { openT3 } from "../runtime.mjs";

type Access = NonNullable<Awaited<ReturnType<typeof openT3>>["inner"]>;
type Host = Readonly<{ origin: string; environmentId: string; url: string }>;
type Mount = { page: Page; host: Host; threadId: string };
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
  "queue.resume", "queued-message.promote-to-steer",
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
      if (id !== undefined && (typeof id !== "string" || !id.startsWith(runPrefix))) return false;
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

function forward(route: WebSocketRoute, access: Access, audit: Audit) {
  const url = new URL(route.url());
  if (url.origin !== access.origin.replace("http:", "ws:") || url.pathname !== "/ws" ||
      url.searchParams.get("orchestrationProtocol") !== "2" || url.searchParams.has("wsTicket")) {
    audit("blocked socket");
    return route.close();
  }
  const server = access.rpc();
  server.binaryType = "arraybuffer";
  const close = () => {
    server.close();
    void route.close().catch(() => {});
  };
  route.onClose(() => server.close());
  server.onerror = () => { audit("socket error"); close(); };
  server.onclose = close;
  server.onmessage = ({ data }) => route.send(typeof data === "string" ? data : Buffer.from(data));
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
    if (server.readyState === WebSocket.CONNECTING) {
      server.addEventListener("open", () => server.send(data), { once: true });
    } else if (server.readyState === WebSocket.OPEN) server.send(data);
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
  const path = "/" + encodeURIComponent(environmentId) + "/" + encodeURIComponent(threadId);
  await context.routeWebSocket("**/*", route => forward(route, access, audit));
  await context.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin || url.username || url.password || request.method() !== "GET") return route.abort();
    if (url.pathname === "/api/auth/session" && !url.search) {
      try {
        const state = await access.session();
        return await route.fulfill({ json: state, headers: { "cache-control": "no-store" } });
      } catch {
        return route.abort();
      }
    }
    if (request.isNavigationRequest() && url.pathname !== path) return route.abort();
    if (url.pathname !== path && url.pathname !== "/.well-known/t3/environment" &&
        !url.pathname.startsWith("/assets/") && !/^\/[\w.-]+\.(svg|png|ico|woff2)$/.test(url.pathname)) return route.abort();
    return route.continue();
  });
  return Object.freeze({ origin, environmentId, url: origin + path });
}

export async function withShared<T>({
  mountInner, drive, audit = () => {}, afterClose,
}: {
  mountInner: (input: Mount) => Promise<T>;
  drive: (input: Mount & { wink: Page; inner: T }) => Promise<void>;
  audit?: Audit;
  afterClose?: (root: string) => void;
}) {
  let access: Access;
  await withChat(async options => {
    const runtime = await openT3({ ...options, browser: true });
    access = runtime.inner!;
    return {
      ...runtime,
      async close() {
        await runtime.close();
        afterClose?.(options.root);
      },
    };
  }, async openPage => {
    const wink = await openPage(pictureContext(), () => {});
    const browser = wink.context().browser()!;
    const context = await browser.newContext({ ...pictureContext(), serviceWorkers: "block", permissions: [] });
    try {
      const host = await guard(context, access, audit);
      const page = await context.newPage();
      page.setDefaultTimeout(12000);
      const input = { page, host, threadId: access.threadId };
      const inner = await mountInner(input);
      await drive({ ...input, wink, inner });
    } finally {
      await context.close();
    }
  });
}

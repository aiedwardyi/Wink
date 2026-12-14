import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import test from "node:test";
import { chromium, type Page } from "playwright";
import type { withChat } from "../chat/browser.ts";
import { instance } from "../chat/chat.ts";
import { nativeHistory } from "./native-history.ts";
import { withShared } from "./shared.ts";
import { earlier, latest } from "../inner/controls.ts";
import { mountInner } from "../inner/mount.ts";
import { name, scratch } from "../runtime/release.mjs";

const threadId = "timeline";
const total = 1024;
const tail = 64;
const size = 120;
const start = total - tail;
const text = (n: number) => (n % 2 ? "Answer " : "Question ") + String(n).padStart(4, "0");
const at = (n: number) => new Date(Date.UTC(2024, 0, 1) + n * 1000).toISOString();
const createdAt = at(0);
const updatedAt = at(total);
const selection = { instanceId: "codex", model: "gpt-5.4" };
const thread = {
  id: threadId, projectId: "project", title: "Long history", providerInstanceId: selection.instanceId,
  modelSelection: selection, runtimeMode: "approval-required", interactionMode: "default",
  branch: null, worktreePath: null, activeProviderThreadId: null, forkedFrom: null,
  lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
  createdBy: "user", creationSource: "web", createdAt, updatedAt, archivedAt: null,
  settledOverride: null, settledAt: null, lastVisitedAt: null, deletedAt: null,
};
const cwd = "/fixture";
const environment = {
  environmentId: "lab", label: "Trial", platform: { os: "windows", arch: "x64" },
  serverVersion: "0.1.16", orchestrationProtocolVersion: 2, capabilities: { repositoryIdentity: false },
};
const auth = { policy: "loopback-browser", bootstrapMethods: [], sessionMethods: ["bearer-access-token"],
  sessionCookieName: "trial" };
const config = {
  environment, auth, cwd, keybindingsConfigPath: cwd + "/keys", keybindings: [], issues: [],
  providers: [], availableEditors: [], sparseSettings: {}, threadSnapshotPagination: true,
  observability: { logsDirectoryPath: cwd, localTracingEnabled: false, otlpTracesEnabled: false,
    otlpMetricsEnabled: false, otlpLogsEnabled: false },
};
const shell = {
  schemaVersion: 2, snapshotSequence: total, archivedThreads: [],
  projects: [{ id: thread.projectId, title: "Trial", workspaceRoot: cwd, defaultModelSelection: selection,
    scripts: [], createdAt, updatedAt }],
  threads: [{ ...thread, latestRunId: null, activeRunId: null, status: "idle", pendingRuntimeRequest: null,
    latestVisibleMessage: null, latestUserMessageAt: at(total - 2), hasActionableProposedPlan: false,
    itemCount: total, visibleItemCount: total }],
};

function batch(first: number, end: number) {
  const items = Array.from({ length: end - first }, (_, i) => {
    const n = first + i;
    const id = "item-" + n;
    const item = {
      id, threadId, ordinal: n, status: "completed", title: null, messageId: "message-" + n, text: text(n),
      startedAt: at(n), completedAt: at(n), updatedAt: at(n), runId: "run-" + Math.floor(n / 2),
      nodeId: null, providerThreadId: null, providerTurnId: null, nativeItemRef: null, parentItemId: null,
      attachments: [], ...(n % 2 ? { type: "assistant_message", streaming: false } :
        { type: "user_message", createdBy: "user", creationSource: "web", inputIntent: "turn_start" }),
    };
    return { position: n, visibility: "local", sourceThreadId: threadId, sourceItemId: id, item };
  });
  const messages = items.map(({ item }) => ({
    id: item.messageId, threadId, runId: item.runId, nodeId: null, text: item.text, attachments: [],
    createdAt: item.startedAt, updatedAt: item.updatedAt, streaming: false,
    ...(item.type === "assistant_message" ? { role: "assistant", createdBy: "agent", creationSource: "provider" } :
      { role: "user", createdBy: "user", creationSource: "web" }),
  }));
  return { items, messages };
}

function snapshot(historyCursor: string) {
  const { items, messages } = batch(start, total);
  return {
    kind: "snapshot", snapshotSequence: total, historyCursor, hasMoreHistory: true,
    latestLocalTurnOrdinal: total - 1, turnItemsOmitLocalVisible: true,
    projection: { thread, messages, visibleTurnItems: items, updatedAt, runs: [], attempts: [], nodes: [],
      subagents: [], providerSessions: [], providerThreads: [], providerTurns: [], runtimeRequests: [],
      plans: [], turnItems: [], checkpointScopes: [], checkpoints: [], contextHandoffs: [], contextTransfers: [] },
  };
}

const types: Record<string, string> = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".wasm": "application/wasm",
};

async function fixture() {
  const subscriptions: boolean[] = [];
  const reads: string[] = [];
  const cursor = (end: number) => "load-" + subscriptions.length + "-before-" + end;
  let end = start;
  function rpc() {
    const socket = {
      readyState: WebSocket.OPEN, close() {}, onmessage(_event: { data: string }) {},
      send(data: string) {
        const { _tag, tag, payload, id } = JSON.parse(data);
        const emit = (packet: object) => socket.onmessage({ data: JSON.stringify(packet) });
        if (_tag === "Ping") return emit({ _tag: "Pong" });
        if (_tag !== "Request") return;
        const chunk = (...values: object[]) => emit({ _tag: "Chunk", requestId: id, values });
        const result = (value: object) => emit({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value } });
        switch (tag) {
          case "subscribeServerConfig":
            return chunk({ version: 1, type: "compactSnapshot", config });
          case "subscribeServerLifecycle":
            return chunk({ version: 1, sequence: 1, type: "welcome", payload: { environment, cwd, projectName: "Trial" } },
              { version: 1, sequence: 2, type: "ready", payload: { environment, at: updatedAt } });
          case "orchestration.subscribeShell":
            return chunk({ kind: "snapshot", snapshot: shell }, { kind: "synchronized" });
          case "orchestration.getArchivedShellSnapshot":
            return result({ schemaVersion: 2, snapshotSequence: total, threads: [], archivedThreads: [] });
          case "orchestration.subscribeThread":
            subscriptions.push(payload.threadId === threadId && payload.acceptBoundedSnapshot === true);
            end = start;
            return chunk(snapshot(cursor(end)), { kind: "synchronized" });
          case "orchestration.dispatchCommand":
            if (payload.type === "thread.visit") return result({ sequence: total });
            assert.fail("Unexpected command " + payload.type);
        }
      },
    };
    return socket as unknown as WebSocket;
  }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    const json = (body: object) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.method !== "GET") return res.writeHead(405).end();
    if (url.pathname === "/.well-known/t3/environment") return json(environment);
    if (url.pathname === "/api/orchestration/threads/" + threadId + "/history") {
      const token = url.searchParams.get("cursor");
      if (!end || token !== cursor(end) || req.headers.authorization !== "synthetic" ||
          req.headers["x-t3-orchestration-protocol"] !== "2") return res.writeHead(400).end();
      reads.push(token);
      const first = Math.max(0, end - size);
      const rows = batch(first, end);
      end = first;
      return json({ ...rows, snapshotSequence: total, hasMoreHistory: end > 0, nextCursor: end ? cursor(end) : null });
    }
    const file = url.pathname === "/lab/" + threadId ? "index.html" : url.pathname.slice(1);
    const mime = types[extname(file)];
    if (mime && /^(assets\/)?[\w.-]+$/.test(file)) {
      const body = await readFile(join(scratch, name, "client", file)).catch(() => undefined);
      if (body) return res.writeHead(200, { "content-type": mime }).end(body);
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  const inner = {
    origin, threadId, rpc, history: nativeHistory(origin, () => ({ authorization: "synthetic" })),
    session: async () => ({ authenticated: true, auth, permissions: ["orchestration:read", "orchestration:operate"],
      sessionMethod: "bearer-access-token" }),
  };
  return { inner, reads, subscriptions, server };
}

async function inBrowser(root: string, drive: Parameters<typeof withChat>[1]) {
  const browser = await chromium.launch({
    executablePath: join(scratch, "chromium", "chrome-headless-shell.exe"), headless: true, chromiumSandbox: true,
    env: { SystemRoot: process.env.SystemRoot!, TEMP: root, TMP: root, USERPROFILE: root, HOME: root,
      APPDATA: root, LOCALAPPDATA: root },
    args: ["--mute-audio", "--disable-background-networking", "--disable-component-update", "--disable-sync",
      "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--disable-logging"],
  });
  try {
    await drive(async options => browser.newPage(options), async () => assert.fail());
  } finally {
    await browser.close();
  }
}

async function checkOrder(page: Page) {
  const rows = await page.locator(".messages-timeline-scroll").evaluate(async (viewport, count) => {
    const result: string[] = [];
    const frame = () => new Promise<void>(done => requestAnimationFrame(() => done()));
    // Virtual rows are recycled. Join overlapping screens in visual order.
    for (let step = 0; step < count; step++) {
      const box = viewport.getBoundingClientRect();
      const visible = [...viewport.querySelectorAll<HTMLElement>("[data-timeline-row-id][data-message-role]")]
        .map(row => ({ rect: row.getBoundingClientRect(), text: row.innerText.match(/(?:Question|Answer) \d{4}/)?.[0] ?? "missing" }))
        .filter(({ rect }) => rect.top >= box.top && rect.bottom <= box.bottom && rect.height > 0)
        .sort((a, b) => a.rect.top - b.rect.top)
        .map(row => row.text);
      if (!visible.length) throw new Error("Empty screen after " + result.at(-1));
      const overlap = result.length ? visible.indexOf(result.at(-1)!) : -1;
      if (result.length && overlap < 0) throw new Error("Gap after " + result.at(-1) + " before " + visible[0]);
      result.push(...visible.slice(overlap + 1));
      if (viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 1) return result;
      viewport.scrollBy(0, Math.floor(viewport.clientHeight / 2));
      await frame();
      await frame();
    }
    throw new Error("Timeline did not reach the end");
  }, total);
  for (const [n, row] of rows.entries()) assert.equal(row, text(n), "Visual order at " + n);
  assert.equal(rows.length, total);
}

test("native T3 reload pages back to the first turn in order", { timeout: 90000 }, async t => {
  assert.equal(await realpath(scratch), scratch);
  const root = await mkdtemp(join(scratch, "t3-history-"));
  const { TEMP, TMP } = process.env;
  process.env.TEMP = process.env.TMP = root;
  t.after(async () => {
    process.env.TEMP = TEMP;
    process.env.TMP = TMP;
    assert.equal(await realpath(root), root);
    await rm(root, { recursive: true });
  });
  const f = await fixture();
  t.after(() => f.server.close());
  const audit: string[] = [];
  const chat: typeof withChat = async (open, drive) => {
    const runtime = await open({ root, onEvent() {} });
    try { await inBrowser(root, drive); } finally { await runtime.close(); }
  };
  try {
    await withShared({
      chatOptions: { sidebar: true, live: { instances: [instance], selection }, onDelta() {} },
      prepareNative: async () => assert.fail("No sends"),
      openRuntime: async () => ({ inner: f.inner, send: async () => assert.fail(), stop: async () => assert.fail(),
        async close() {} }),
      audit: event => audit.push(event),
      mountInner,
      async drive({ page, inner, host }) {
        await latest(page, text(total - 1));
        assert.deepEqual(f.subscriptions, [true]);
        assert.deepEqual(f.reads, []);
        await page.reload({ waitUntil: "domcontentloaded" });
        await inner.showThread(threadId);
        await page.locator("[data-wink-inner-slot] slot").waitFor({ state: "attached" });
        await latest(page, text(total - 1));
        assert.deepEqual(f.subscriptions, [true, true]);
        assert.deepEqual(f.reads, []);
        assert.equal(await page.getByText(text(0), { exact: true }).count(), 0);
        const expected = Array.from({ length: start / size }, (_, i) => "load-2-before-" + (start - i * size));
        await earlier(page, text(0));
        await page.getByText(text(1), { exact: true }).waitFor();
        const first = await page.getByText(text(0), { exact: true }).boundingBox();
        assert.ok(first && first.y >= 0 && first.y + first.height <= page.viewportSize()!.height);
        await checkOrder(page);
        await latest(page, text(total - 1));
        assert.equal(page.url(), host.url);
        assert.deepEqual(f.reads, expected);
        assert.deepEqual(f.subscriptions, [true, true]);
        assert.equal(audit.filter(e => e === "thread history").length, expected.length);
        assert.ok(!audit.includes("denied history"));
        t.diagnostic("Two bounded opens of " + tail + "/" + total + " rows, no startup reads. " +
          "Ordered through " + f.reads.join(", ") + " to " + text(0) + " and " + text(1));
      },
    }, chat);
  } catch (error) {
    t.diagnostic(JSON.stringify({ reads: f.reads, subscriptions: f.subscriptions }));
    throw error;
  }
});

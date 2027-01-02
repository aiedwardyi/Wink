// API smoke test: boots the real harness server (node server/index.ts)
// against a throwaway home directory and exercises the HTTP surface the
// app depends on. The config pins one deliberately-unknown driver so the
// suite is deterministic with or without agent CLIs installed — and pins
// the shadow-instance behavior end to end while it's at it.
import type { ChildProcess } from "node:child_process";
import { createServer, request, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { waitForExit } from "./testing/cleanup.ts";
import { openSse } from "./testing/sse.ts";
import { DOCUMENT_MAX_BYTES, IMAGE_MAX_BYTES } from "./attachments.ts";
import { defaultComputerForNewBot } from "./local-routing.ts";
import { readDecisions } from "./decision-log.ts";
import { spawnHarness as spawn, harnessFetch as fetch, harnessToken } from "./testing/harness-auth.ts";
import { freePort } from "./testing/ports.ts";
import { agentsHeaders } from "./testing/agents-caller.ts";
import { roomResponders } from "./store.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";
import { MAP_ROUTES } from "./map-pane.ts";
import { unknownRoute } from "./request-error.ts";
import { PC_LOAD_MS } from "./pc-load.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SERVER_DIR, "..");
const FAKE_CLAUDE_CLI = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;

let child: ChildProcess;
/** stands in for the box provider so config saving never touches the network */
let boxStub: Server;
let boxStubPort = 0;
let home: string;
let staticDir: string;
let fakeClaudeDump: string;
let clockFile: string;
let stderr = "";

const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};

const storedMessageCount = (threadId: string): number => {
  const db = new DatabaseSync(join(home, ".orbit", "messages.db"), { readOnly: true });
  try {
    const row = z.object({ count: z.number() }).parse(
      db.prepare("SELECT COUNT(*) AS count FROM messages WHERE thread_id = ?").get(threadId),
    );
    return row.count;
  } finally {
    db.close();
  }
};

const storedTaskPacket = (threadId: string) => z.object({
  v: z.literal(1),
  threadId: z.string(),
  botId: z.string(),
  goal: z.string(),
  plan: z.array(z.object({ step: z.string(), status: z.string() })),
  completed: z.array(z.object({ note: z.string(), at: z.number() })),
  evidence: z.array(z.object({ kind: z.string(), ref: z.string(), note: z.string().optional() })),
  artifacts: z.array(z.object({ ref: z.string(), label: z.string() })),
  blockers: z.array(z.object({ kind: z.string(), note: z.string() })),
  nextAction: z.string(),
  updatedAt: z.number(),
  updatedBy: z.enum(["harness", "bot"]),
  flushReason: z.string(),
  turnsAtWrite: z.number(),
}).passthrough().parse(JSON.parse(
  readFileSync(join(home, ".orbit", "task-state", `${threadId}.json`), "utf8"),
));

const uploadAvatar = async (mime = "image/png"): Promise<string> => {
  const response = await fetch(`${BASE}/api/attachments`, {
    method: "POST",
    headers: { "content-type": mime },
    body: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
  });
  expect(response.status).toBe(201);
  const saved = (await response.json()) as { path: string };
  const name = saved.path.replaceAll("\\", "/").split("/").pop();
  if (!name) throw new Error("attachment response did not include a filename");
  return `/api/attachments/${name}`;
};

const statusWithHeaders = (headers: Record<string, string>): Promise<number> =>
  new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port: PORT, path: "/api/health", headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });

beforeAll(async () => {
  home = createFixtureHome("omb-api-test-");
  staticDir = join(home, "static");
  fakeClaudeDump = join(home, "fake-claude-dump.json");
  clockFile = join(home, "clock.txt");
  // a fleet of exactly one unknown driver: no CLI probes, no network
  mkdirSync(join(home, ".orbit"), { recursive: true });
  mkdirSync(join(staticDir, "assets"), { recursive: true });
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>Packaged OpenMausBot</title>");
  writeFileSync(join(staticDir, "assets", "smoke.css"), "body { color: white; }");
  writeFileSync(
    join(home, ".orbit", "config.json"),
    JSON.stringify({
      instances: {
        ghost: { driver: "not-a-real-driver", displayName: "Ghost" },
        claude: { driver: "claudeAgent", displayName: "Fixture Claude", config: { cli: FAKE_CLAUDE_CLI } },
        claudeHappy: {
          driver: "claudeAgent",
          displayName: "Fixture Claude Happy",
          environment: { FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_PROMPT_LOG: join(home, "happy-prompts.ndjson") },
          config: { cli: FAKE_CLAUDE_CLI },
        },
        claudeStream: {
          driver: "claudeAgent",
          displayName: "Fixture Claude Stream",
          environment: { FAKE_CLAUDE_MODE: "stream" },
          config: { cli: FAKE_CLAUDE_CLI },
        },
        claudeLateStop: {
          driver: "claudeAgent",
          displayName: "Fixture Claude Late Stop",
          environment: { FAKE_CLAUDE_MODE: "late-after-stop" },
          config: { cli: FAKE_CLAUDE_CLI },
        },
        claudePrewarm: {
          driver: "claudeAgent",
          displayName: "Fixture Claude Prewarm",
          environment: {
            // This fixture needs its own sign-in check even when the other instances share one.
            CLAUDE_CONFIG_DIR: join(home, "prewarm-config"),
            FAKE_CLAUDE_EAGER_INIT: join(home, "prewarm-spawned"),
            FAKE_CLAUDE_PROMPT_LOG: join(home, "prewarm-prompts.ndjson"),
          },
          config: { cli: FAKE_CLAUDE_CLI },
        },
      },
    }),
  );
  writeFileSync(
    join(home, ".orbit", "groups.json"),
    JSON.stringify([
      {
        id: "test-dm",
        threadId: "test-dm-thread",
        name: "Private channel",
        memberIds: ["test-bot-a", "test-bot-b"],
        defaultResponder: { kind: "mentions" },
        bulletin: "",
        unread: false,
        createdAt: 1,
        dm: true,
      },
      {
        id: "test-stranded-room",
        threadId: "test-stranded-room-thread",
        name: "Stranded room",
        memberIds: ["test-bot-a"],
        defaultResponder: { kind: "member", botId: "test-bot-a" },
        bulletin: "",
        unread: false,
        createdAt: 3,
      },
      {
        id: "test-cancel-room",
        threadId: "test-cancel-room-thread",
        name: "Cancel room",
        memberIds: ["test-bot-a"],
        defaultResponder: { kind: "member", botId: "test-bot-a" },
        bulletin: "",
        unread: false,
        createdAt: 4,
      },
      {
        id: "test-pinned-room",
        threadId: "test-pinned-room-thread",
        name: "Pinned room",
        memberIds: ["test-bot-a"],
        defaultResponder: { kind: "member", botId: "test-bot-a" },
        bulletin: "",
        unread: false,
        createdAt: 2,
        pinnedCwd: null,
      },
    ]),
  );

  // A room transcript carrying an approval that outlived its turn: the card
  // is durable, but busyBotId is in-memory only and never survives a restart.
  writeFileSync(
    join(home, ".orbit", "messages-test-stranded-room-thread.json"),
    JSON.stringify({
      activeLeafId: "stranded-card",
      messages: [
        {
          id: "stranded-card",
          at: 3,
          parentId: null,
          role: "bot",
          kind: "options",
          card: {
            title: "Approval needed",
            subtitle: "rm -rf /tmp/scratch",
            options: ["Allow", "Deny"],
            requestId: "stranded-request",
            tool: "Bash",
            allowKey: "Bash:rm",
          },
          from: { botId: "test-bot-a", name: "Test bot A", color: "purple" },
        },
      ],
    }),
  );

  // A room holding an approval nobody has answered yet, so "Cancel turn"
  // has something open to close.
  writeFileSync(
    join(home, ".orbit", "messages-test-cancel-room-thread.json"),
    JSON.stringify({
      activeLeafId: "cancel-card",
      messages: [
        {
          id: "cancel-card",
          at: 4,
          parentId: null,
          role: "bot",
          kind: "options",
          card: {
            title: "Approval needed",
            subtitle: "rm -rf /tmp/scratch",
            options: ["Allow", "Deny"],
            requestId: "cancel-request",
            tool: "Bash",
            allowKey: "Bash:rm",
          },
          from: { botId: "test-bot-a", name: "Test bot A", color: "purple" },
        },
      ],
    }),
  );

  boxStub = createServer(async (req, res) => {
    if (req.url?.startsWith("/v1beta/models")) {
      const refused = req.headers["x-goog-api-key"] === "hello";
      if (req.headers["x-goog-api-key"] === "outage") { res.writeHead(503); return res.end(); }
      res.writeHead(refused ? 400 : 200, { "content-type": "application/json" });
      return res.end(JSON.stringify(refused ? { error: { status: "INVALID_ARGUMENT", message: "API key not valid." } } : { models: [] }));
    }
    if (req.url?.startsWith("/api/v3.1/tool_router/session")) {
      if (req.headers["x-api-key"] !== "ak_good") {
        res.writeHead(401, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: { message: "invalid project key" } }));
      }
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : {};
      res.writeHead(201, { "content-type": "application/json" });
      return res.end(JSON.stringify({
        session_id: "trs_config_test",
        mcp: { type: "http", url: "https://app.composio.dev/tool_router/v3/trs_config_test/mcp" },
        config: { user_id: body.user_id },
      }));
    }
    const ok = req.headers.authorization === "Bearer box_good";
    res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
    res.end(JSON.stringify(ok ? { ok: true, boxes: [] } : { ok: false, code: "unauthorized" }));
  });
  await new Promise<void>((r) => boxStub.listen(0, "127.0.0.1", r));
  boxStubPort = (boxStub.address() as { port: number }).port;

  child = spawn(process.execPath, ["--require", join(SERVER_DIR, "testing", "roomy-host.cjs"), "--import", pathToFileURL(join(SERVER_DIR, "testing", "clock-hook.ts")).href, join(SERVER_DIR, "index.ts")], {
    cwd: ROOT,
    env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: home,
      USERPROFILE: home,
      OMB_PORT: String(PORT),
      OMB_BOX_API: `http://127.0.0.1:${boxStubPort}`,
      OMB_COMPOSIO_API: `http://127.0.0.1:${boxStubPort}/api/v3.1`,
      OMB_GEMINI_API: `http://127.0.0.1:${boxStubPort}`,
      OMB_STATIC_DIR: staticDir,
      ORBIT_REMOTE_AUTO: "0",
      CLOCK_FILE: clockFile,
      CLOCK_CPU_COUNTERS: "1",
      // Production uses 15s. Keep the real timer path while making the
      // browser-visible heartbeat assertion fast and deterministic.
      OMB_SSE_HEARTBEAT_MS: "50",
      FAKE_CLAUDE_MODE: "hang",
      FAKE_CLAUDE_DUMP: fakeClaudeDump,
      // every settling fake turn also reports the account's subscription windows
      FAKE_CLAUDE_RATE_LIMITS: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stderr!.on("data", (c) => (stderr += c));

  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}, 30_000);

afterAll(async () => {
  boxStub?.close();
  // Upstream fixed this same Linux scratch-cleanup flake with an inline
  // retry loop; these helpers are that fix plus the cause — the retry AND
  // an exit that is actually waited for before the delete begins.
  await waitForExit(child, { signal: "SIGTERM" });
  removeTestData(home);
});

describe("harness HTTP API", () => {
  it("rejects non-loopback authorities while accepting IPv4 and IPv6 loopback forms", async () => {
    expect(await statusWithHeaders({ host: "example.com" })).toBe(403);
    expect(await statusWithHeaders({ origin: "https://example.com" })).toBe(403);
    expect(await statusWithHeaders({ host: `127.0.0.2:${PORT}` })).toBe(200);
    expect(await statusWithHeaders({ host: `[::1]:${PORT}` })).toBe(200);
    expect(await statusWithHeaders({ origin: `http://[::1]:${PORT}` })).toBe(200);
  });

  it("identifies itself on /api/health", async () => {
    const { status, body } = await api("GET", "/api/health");
    expect(status).toBe(200);
    expect(body).toEqual({ app: "openmausbot", pid: expect.any(Number), static: true,
      session: expect.stringMatching(/^[0-9a-f]{16}$/), sampleSeq: expect.any(Number), sampleAgeMs: expect.any(Number) });
  });

  it("serves packaged UI assets and preserves API 404s", async () => {
    const root = await fetch(`${BASE}/`);
    expect(root.status).toBe(200);
    expect(root.headers.get("content-type")).toBe("text/html");
    expect(await root.text()).toContain("Packaged OpenMausBot");

    const asset = await fetch(`${BASE}/assets/smoke.css`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toBe("text/css");
    expect(await asset.text()).toContain("color: white");

    const spa = await fetch(`${BASE}/settings/desktop`);
    expect(spa.status).toBe(200);
    expect(spa.headers.get("content-type")).toBe("text/html");
    expect(await spa.text()).toContain("Packaged OpenMausBot");

    const unknownApi = await api("GET", "/api/not-a-real-route");
    expect(unknownApi.status).toBe(404);
    expect(unknownApi.body).toEqual({ code: "NOT_FOUND", error: "That page is no longer available. Refresh Wink and try again." });
  });

  it("rejects malformed and oversized JSON bodies without hanging", async () => {
    const malformed = await fetch(`${BASE}/api/config`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: "invalid JSON body" });

    const oversized = await fetch(`${BASE}/api/config`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profile: { name: "x".repeat(1_000_001) } }),
    });
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toEqual({ error: "body too large" });

    expect((await fetch(`${BASE}/api/health`)).status).toBe(200);
  });

  it("starts empty and creates the first bot from one job", async () => {
    const empty = await api("GET", "/api/bots");
    expect(empty.status).toBe(200);
    expect(empty.body.bots).toEqual([]);

    const job = "Keep a weekly competitor brief with links and decisions.";
    const created = await api("POST", "/api/bots", { job });
    expect(created.status).toBe(201);
    expect(created.body.bot).toMatchObject({
      title: expect.any(String),
      description: job,
      modelSelection: { mode: "automatic" },
    });
    expect(created.body.bot.title).not.toBe("");
    expect(created.body.bot.computer).toEqual(defaultComputerForNewBot());
    expect(created.body.bot.messages).toEqual([]);
    expect(JSON.stringify(created.body.bot.messages)).not.toMatch(/I'll handle|first piece of work/);
  });

  it("rejects non-object bot and channel create bodies without writing records", async () => {
    const before = await api("GET", "/api/bots?messages=0");
    for (const path of ["/api/bots", "/api/groups"]) {
      for (const body of ["null", "[]"]) {
        const response = await fetch(`${BASE}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: expect.stringMatching(/JSON object/) });
      }
    }
    const after = await api("GET", "/api/bots?messages=0");
    expect(after.body.bots).toHaveLength(before.body.bots.length);
    expect(after.body.groups).toHaveLength(before.body.groups.length);
  });

  it("adds and removes room members through PATCH", async () => {
    const [first, second, third] = await Promise.all([
      api("POST", "/api/bots"),
      api("POST", "/api/bots"),
      api("POST", "/api/bots"),
    ]).then((created) => created.map((response) => response.body.bot));
    const room = (await api("POST", "/api/groups", { name: "Roster", memberIds: [first.id, second.id] })).body.group;
    try {
      const added = await api("PATCH", `/api/groups/${room.id}`, { memberIds: [first.id, second.id, third.id] });
      expect(added.status).toBe(200);
      expect(added.body.group.memberIds).toEqual([first.id, second.id, third.id]);

      const removed = await api("PATCH", `/api/groups/${room.id}`, { memberIds: [third.id] });
      expect(removed.status).toBe(200);
      expect(removed.body.group.memberIds).toEqual([third.id]);

      const state = (await api("GET", "/api/bots")).body;
      expect(state.groups.find((group: { id: string }) => group.id === room.id).memberIds).toEqual([third.id]);
    } finally {
      await api("DELETE", `/api/groups/${room.id}`);
      for (const bot of [first, second, third]) await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("takes a room's last bot out and still takes a message", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const room = (await api("POST", "/api/groups", { name: "Empty later", memberIds: [bot.id] })).body.group;
    try {
      const unknown = await api("PATCH", `/api/groups/${room.id}`, { memberIds: ["no-such-bot"] });
      expect(unknown.status).toBe(400);
      expect(unknown.body.error).toMatch(/unknown room member/i);
      expect((await api("PATCH", `/api/groups/${room.id}`, { memberIds: [] })).status).toBe(200);
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "anyone here?" })).status).toBe(202);
      const state = (await api("GET", "/api/bots?messages=20")).body;
      const empty = state.groups.find((group: { id: string }) => group.id === room.id);
      expect(empty.memberIds).toEqual([]);
      expect(empty.messages.at(-2)).toMatchObject({ role: "user", text: "anyone here?" });
      expect(empty.messages.at(-1)).toMatchObject({ kind: "activity", tool: { ok: false } });
    } finally {
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("moves a deleted bot to Recently deleted, restores it whole and empties it for good", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const rows = storedMessageCount(bot.threadId);
    const listed = async () => (await api("GET", "/api/bot-trash")).body.bots.filter((entry: { id: string }) => entry.id === bot.id);
    const live = async () => (await api("GET", "/api/bots")).body.bots.some((entry: { id: string }) => entry.id === bot.id);

    expect((await api("DELETE", `/api/bots/${bot.id}`)).status).toBe(200);
    expect(await live()).toBe(false);
    expect(await listed()).toEqual([expect.objectContaining({ id: bot.id, name: bot.name, daysLeft: 30 })]);
    expect(storedMessageCount(bot.threadId)).toBe(rows);

    const restored = await api("POST", `/api/bot-trash/${bot.id}/restore`);
    expect(restored.status).toBe(200);
    expect(restored.body.bot).toMatchObject({ id: bot.id, name: bot.name, threadId: bot.threadId });
    expect(await live()).toBe(true);
    expect(await listed()).toEqual([]);
    expect(storedMessageCount(bot.threadId)).toBe(rows);

    await api("DELETE", `/api/bots/${bot.id}`);
    expect((await api("POST", "/api/bot-trash/empty")).body.emptied).toBeGreaterThanOrEqual(1);
    expect(await listed()).toEqual([]);
    expect(await live()).toBe(false);
    expect(storedMessageCount(bot.threadId)).toBe(0);
    expect((await api("POST", `/api/bot-trash/${bot.id}/restore`)).status).toBe(409);
  });

  it("deduplicates repeated room members while preserving their first-seen order", async () => {
    const [first, second] = await Promise.all([api("POST", "/api/bots"), api("POST", "/api/bots")]).then(
      (created) => created.map((response) => response.body.bot),
    );
    const room = (await api("POST", "/api/groups", { name: "Unique roster", memberIds: [first.id] })).body.group;
    try {
      const patched = await api("PATCH", `/api/groups/${room.id}`, {
        memberIds: [second.id, first.id, second.id, first.id],
      });
      expect(patched.status).toBe(200);
      expect(patched.body.group.memberIds).toEqual([second.id, first.id]);
    } finally {
      await api("DELETE", `/api/groups/${room.id}`);
      for (const bot of [first, second]) await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("keeps direct-message channels a fixed pair at the API boundary", async () => {
    const attempted = await api("PATCH", "/api/groups/test-dm", { memberIds: ["test-bot-a"] });
    expect(attempted.status).toBe(400);
    expect(attempted.body.error).toMatch(/direct-message.*members/i);
    const state = await api("GET", "/api/bots");
    const dm = state.body.groups.find((group: { id: string }) => group.id === "test-dm");
    expect(dm.memberIds).toEqual(["test-bot-a", "test-bot-b"]);
  });

  it("hands the lead to a remaining member when the lead leaves the room", async () => {
    const [lead, other] = await Promise.all([api("POST", "/api/bots"), api("POST", "/api/bots")]).then((created) =>
      created.map((response) => response.body.bot),
    );
    const room = (await api("POST", "/api/groups", {
      name: "Handover",
      memberIds: [lead.id, other.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } },
    })).body.group;
    try {
      expect(room.defaultResponder).toEqual({ kind: "member", botId: lead.id });
      const patched = await api("PATCH", `/api/groups/${room.id}`, { memberIds: [other.id] });
      expect(patched.status).toBe(200);
      expect(patched.body.group.defaultResponder).toEqual({ kind: "member", botId: other.id });
    } finally {
      await api("DELETE", `/api/groups/${room.id}`);
      for (const bot of [lead, other]) await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("opens a new room with setup already skipped", async () => {
    const bot = (await api("GET", "/api/bots")).body.bots[0];
    const created = await api("POST", "/api/groups", { name: "Setup probe", memberIds: [bot.id] });
    expect(created.status).toBe(201);
    const group = created.body.group;
    try {
      expect(group).toMatchObject({ setupCompletedAt: null, setupSkippedAt: expect.any(Number), messages: [] });
      const late = await api("PATCH", `/api/groups/${group.id}/setup`, {
        action: "complete",
        cwd: null,
        bulletin: "shared brief",
        defaultResponder: { kind: "member", botId: bot.id },
      });
      expect(late.status).toBe(200);
      expect(late.body.group).toMatchObject({ bulletin: "", setupCompletedAt: null, setupSkippedAt: group.setupSkippedAt });
    } finally {
      await api("DELETE", `/api/groups/${group.id}`);
    }
  });

  it("creates an MCP-ready channel in one request without exposing partial setup", async () => {
    const bot = (await api("GET", "/api/bots?messages=0")).body.bots[0];
    const created = await api("POST", "/api/groups", {
      name: "Atomic setup",
      memberIds: [bot.id],
      section: "Work",
      setup: {
        bulletin: "Keep updates concise.",
        defaultResponder: { kind: "mentions" },
      },
    });
    expect(created.status).toBe(201);
    const group = created.body.group;
    try {
      expect(group).toMatchObject({
        name: "Atomic setup",
        memberIds: [bot.id],
        section: "Work",
        bulletin: "Keep updates concise.",
        defaultResponder: { kind: "mentions" },
        setupSkippedAt: null,
      });
      expect(group.setupCompletedAt).toEqual(expect.any(Number));
      expect((await api("POST", `/api/groups/${group.id}/messages`, { text: "A quiet update" })).status).toBe(202);
    } finally {
      await api("POST", `/api/groups/${group.id}/interrupt`, {});
      await api("DELETE", `/api/groups/${group.id}`);
    }
  });

  it("returns the canonical stored user message for direct and channel sends", async () => {
    const created = await api("POST", "/api/bots", {
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5-5" },
      requireAvailableModel: true,
    });
    expect(created.status).toBe(201);
    const bot = created.body.bot;
    let room: any;
    try {
      const direct = await api("POST", `/api/bots/${bot.id}/messages`, { text: "canonical direct" });
      expect(direct.status).toBe(202);
      expect(direct.body).toMatchObject({
        ok: true,
        threadId: bot.threadId,
        message: {
          id: expect.any(String),
          at: expect.any(Number),
          role: "user",
          kind: "text",
          text: "canonical direct",
        },
      });
      const afterDirect = (await api("GET", "/api/bots?messages=20")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      );
      expect(afterDirect.messages.find((message: { id: string }) => message.id === direct.body.message.id))
        .toEqual(direct.body.message);

      expect((await api("POST", `/api/bots/${bot.id}/interrupt`)).status).toBe(200);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return state.bots.find((candidate: { id: string }) => candidate.id === bot.id)?.busy;
      }, { timeout: 5_000 }).toBe(false);

      room = (await api("POST", "/api/groups", {
        name: "Canonical response room",
        memberIds: [bot.id],
        setup: { bulletin: "", defaultResponder: { kind: "mentions" } },
      })).body.group;
      const channel = await api("POST", `/api/groups/${room.id}/messages`, { text: "canonical channel" });
      expect(channel.status).toBe(202);
      expect(channel.body).toMatchObject({
        ok: true,
        threadId: room.threadId,
        message: {
          id: expect.any(String),
          at: expect.any(Number),
          role: "user",
          kind: "text",
          text: "canonical channel",
        },
      });
      const afterChannel = (await api("GET", "/api/bots?messages=20")).body.groups.find(
        (candidate: { id: string }) => candidate.id === room.id,
      );
      expect(afterChannel.messages.find((message: { id: string }) => message.id === channel.body.message.id))
        .toEqual(channel.body.message);
    } finally {
      if (room) await api("DELETE", `/api/groups/${room.id}`);
      await api("POST", `/api/bots/${bot.id}/interrupt`).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("deduplicates direct send retries by sendId", async () => {
    const created = await api("POST", "/api/bots", {
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5-5" },
      requireAvailableModel: true,
    });
    expect(created.status).toBe(201);
    const bot = created.body.bot;
    const originalThreadId = bot.threadId;
    const sendId = "direct_retry_1234567890";
    const request = { text: "retry this direct message once", threadId: originalThreadId, sendId };
    try {
      const first = await api("POST", `/api/bots/${bot.id}/messages`, request);
      expect(first.status).toBe(202);
      expect(first.body).toMatchObject({
        ok: true,
        threadId: originalThreadId,
        message: { role: "user", kind: "text", text: request.text, sendId },
      });

      const duplicate = await api("POST", `/api/bots/${bot.id}/messages`, request);
      expect(duplicate.status).toBe(202);
      expect(duplicate.body).toEqual(first.body);

      const conflict = await api("POST", `/api/bots/${bot.id}/messages`, {
        ...request,
        text: "a different message cannot reuse that identity",
      });
      expect(conflict.status).toBe(409);
      expect(conflict.body.error).toMatch(/sendId already belongs/i);

      const invalid = await api("POST", `/api/bots/${bot.id}/messages`, {
        text: "invalid identity must not land",
        threadId: originalThreadId,
        sendId: "short",
      });
      expect(invalid.status).toBe(400);

      const accepted = (await api("GET", "/api/bots?messages=50")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      );
      expect(accepted.messages.filter((message: { role: string; sendId?: string }) =>
        message.role === "user" && message.sendId === sendId
      )).toHaveLength(1);
      expect(accepted.messages.some((message: { text?: string }) => message.text === "invalid identity must not land"))
        .toBe(false);

      await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: originalThreadId });
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body.bots.find(
          (candidate: { id: string }) => candidate.id === bot.id,
        );
        return state?.busy;
      }, { timeout: 5_000 }).toBe(false);

      // one chat per bot: POST /tasks no longer opens a second thread, it
      // just hands back the bot's one active task.
      const sameTask = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Now active" });
      expect(sameTask.status).toBe(200);
      expect(sameTask.body.task.threadId).toBe(originalThreadId);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("deduplicates channel send retries by sendId", async () => {
    const member = (await api("GET", "/api/bots?messages=0")).body.bots[0];
    const room = (await api("POST", "/api/groups", {
      name: "Idempotent channel",
      memberIds: [member.id],
      setup: { bulletin: "", defaultResponder: { kind: "mentions" } },
    })).body.group;
    const sendId = "channel_retry_123456789";
    const request = { text: "one canonical channel message", threadId: room.threadId, sendId };
    try {
      const first = await api("POST", `/api/groups/${room.id}/messages`, request);
      expect(first.status).toBe(202);
      expect(first.body).toMatchObject({
        ok: true,
        threadId: room.threadId,
        message: { role: "user", kind: "text", text: request.text, sendId },
      });

      const duplicate = await api("POST", `/api/groups/${room.id}/messages`, request);
      expect(duplicate.status).toBe(202);
      expect(duplicate.body).toEqual(first.body);

      const snapshot = (await api("GET", "/api/bots?messages=50")).body.groups.find(
        (candidate: { id: string }) => candidate.id === room.id,
      );
      expect(snapshot.messages.filter((message: { role: string; sendId?: string }) =>
        message.role === "user" && message.sendId === sendId
      )).toHaveLength(1);
    } finally {
      await api("POST", `/api/groups/${room.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/groups/${room.id}`);
    }
  });

  it("rejects an entire channel roster when any requested member is unknown", async () => {
    const bot = (await api("GET", "/api/bots?messages=0")).body.bots[0];
    const before = (await api("GET", "/api/bots?messages=0")).body.groups.length;
    const rejectedCreate = await api("POST", "/api/groups", {
      name: "No partial roster",
      memberIds: [bot.id, "missing-bot"],
    });
    expect(rejectedCreate.status).toBe(400);
    expect(rejectedCreate.body.error).toContain("missing-bot");
    expect((await api("GET", "/api/bots?messages=0")).body.groups).toHaveLength(before);

    const room = (await api("POST", "/api/groups", { name: "Stable roster", memberIds: [bot.id] })).body.group;
    try {
      const rejectedPatch = await api("PATCH", `/api/groups/${room.id}`, {
        memberIds: [bot.id, "missing-bot"],
      });
      expect(rejectedPatch.status).toBe(400);
      const reread = (await api("GET", "/api/bots?messages=0")).body.groups.find(
        (candidate: { id: string }) => candidate.id === room.id,
      );
      expect(reread.memberIds).toEqual([bot.id]);
    } finally {
      await api("DELETE", `/api/groups/${room.id}`);
    }
  });

  it("creates, switches, renames and deletes independent channel tasks", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const room = (await api("POST", "/api/groups", { name: "Parallel work", memberIds: [bot.id] })).body.group;
    try {
      expect(room.tasks).toHaveLength(1);
      expect(room.tasks[0].threadId).toBe(room.threadId);
      const originalThread = room.threadId;

      const created = await api("POST", `/api/groups/${room.id}/tasks`, { title: "Launch plan" });
      expect(created.status).toBe(201);
      expect(created.body.group.threadId).toBe(created.body.task.threadId);
      expect(created.body.group.messages).toEqual([]);
      expect(created.body.group.tasks).toHaveLength(2);

      const newThread = created.body.task.threadId;
      const renamed = await api("PATCH", `/api/groups/${room.id}/tasks/${newThread}`, {
        title: "Release plan",
      });
      expect(renamed.status).toBe(200);
      expect(renamed.body.task.title).toBe("Release plan");

      const switched = await api("POST", `/api/groups/${room.id}/tasks/${originalThread}`);
      expect(switched.status).toBe(200);
      expect(switched.body.group.threadId).toBe(originalThread);
      expect(switched.body.group.tasks.find((task: { threadId: string }) => task.threadId === newThread).title).toBe("Release plan");

      const removed = await api("DELETE", `/api/groups/${room.id}/tasks/${newThread}`);
      expect(removed.status).toBe(200);
      expect(removed.body.group.tasks).toHaveLength(1);
      expect((await api("DELETE", `/api/groups/${room.id}/tasks/${originalThread}`)).status).toBe(400);
      expect((await api("POST", `/api/groups/${room.id}/tasks/missing-thread`)).status).toBe(404);
      expect((await api("POST", `/api/groups/${room.id}/tasks`, { title: 42 })).status).toBe(400);
    } finally {
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("lets a Chief create operators from its direct and channel tasks but not from channels it cannot access", async () => {
    const chief = (await api("POST", "/api/bots")).body.bot;
    const outsider = (await api("POST", "/api/bots")).body.bot;
    let channel: any;
    let outsiderChannel: any;
    const createdBotIds: string[] = [];
    try {
      const selected = await api("PATCH", `/api/bots/${chief.id}`, {
        name: "Channel Chief",
        section: "Channel creation test",
        chiefOfStaff: true,
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      });
      expect(selected.status).toBe(200);

      const internalHeaders = await agentsHeaders(api, fakeClaudeDump, chief.id, chief.threadId);

      const createOperator = async (fromThreadId: string, name: string, fromBotId = chief.id, headers = internalHeaders) => {
        const response = await fetch(`${BASE}/api/internal/create-bot`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            fromBotId,
            fromThreadId,
            name,
            role: "Research operator",
            instructions: "Research the assigned question and report concise findings.",
          }),
        });
        const body = z.object({
          id: z.string().optional(),
          section: z.string().optional(),
          error: z.string().optional(),
        }).passthrough().parse(await response.json());
        if (response.status === 201 && body.id) createdBotIds.push(body.id);
        return { status: response.status, body };
      };

      const direct = await createOperator(chief.threadId, "Direct Task Operator");
      expect(direct).toMatchObject({ status: 201, body: { section: "Channel creation test" } });

      channel = (await api("POST", "/api/groups", {
        name: "Chief member channel",
        memberIds: [chief.id],
        setup: { bulletin: "", defaultResponder: { kind: "member", botId: chief.id } },
      })).body.group;
      const rootThreadId = channel.threadId;
      const rootHeaders = await agentsHeaders(api, fakeClaudeDump, chief.id, rootThreadId, channel.id);
      const rootTask = await createOperator(rootThreadId, "Channel Root Operator", chief.id, rootHeaders);
      expect(rootTask.status).toBe(201);
      const channelTask = await api("POST", `/api/groups/${channel.id}/tasks`, { title: "Research task" });
      expect(channelTask.status).toBe(201);
      const nestedHeaders = await agentsHeaders(api, fakeClaudeDump, chief.id, channelTask.body.task.threadId, channel.id);
      const nestedTask = await createOperator(channelTask.body.task.threadId, "Channel Task Operator", chief.id, nestedHeaders);
      expect(nestedTask.status).toBe(201);

      outsiderChannel = (await api("POST", "/api/groups", {
        name: "Outsider-only channel",
        memberIds: [outsider.id],
        setup: { bulletin: "", defaultResponder: { kind: "member", botId: outsider.id } },
      })).body.group;
      const outsiderHeaders = await agentsHeaders(api, fakeClaudeDump, outsider.id, outsiderChannel.threadId, outsiderChannel.id);
      const nonChief = await createOperator(outsiderChannel.threadId, "Non-Chief Operator", outsider.id, outsiderHeaders);
      expect(nonChief).toMatchObject({
        status: 201,
        body: { name: "Non-Chief Operator", section: "General" },
      });
      expect((await api("PATCH", `/api/groups/${channel.id}`, {
        memberIds: [outsider.id], defaultResponder: { kind: "member", botId: outsider.id },
      })).status).toBe(200);
      const denied = await createOperator(outsiderChannel.threadId, "Forbidden Operator", chief.id, nestedHeaders);
      expect(denied).toEqual({
        status: 403,
        body: { error: "source conversation does not belong to sender" },
      });
      const state = (await api("GET", "/api/bots?messages=0")).body;
      expect(state.bots.some((bot: { name: string }) => bot.name === "Forbidden Operator")).toBe(false);
    } finally {
      await api("POST", `/api/bots/${chief.id}/interrupt`);
      if (outsiderChannel?.id) await api("DELETE", `/api/groups/${outsiderChannel.id}`);
      if (channel?.id) await api("DELETE", `/api/groups/${channel.id}`);
      for (const botId of createdBotIds) await api("DELETE", `/api/bots/${botId}`);
      await api("DELETE", `/api/bots/${outsider.id}`);
      await api("DELETE", `/api/bots/${chief.id}`);
    }
  });

  it("reads the Usage page's accounts through the usage_status route", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const headers = await agentsHeaders(api, fakeClaudeDump, bot.id, bot.threadId);
      expect((await fetch(`${BASE}/api/internal/usage?self=nobody`, { headers })).status).toBe(403);
      const res = await fetch(`${BASE}/api/internal/usage?self=${encodeURIComponent(bot.id)}`, { headers });
      expect(res.status).toBe(200);
      const { text } = z.object({ text: z.string() }).parse(await res.json());
      const board = z.object({ engines: z.array(z.object({ accounts: z.array(z.object({ name: z.string() })) })).min(1) }).parse((await api("GET", "/api/usage/board")).body);
      expect(text).toContain("Percent is what is LEFT.");
      for (const account of board.engines.flatMap((engine) => engine.accounts)) expect(text).toContain(`- ${account.name}`);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("refreshes pc_load every 30 seconds on a single PC without a tailnet or relay", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const headers = await agentsHeaders(api, fakeClaudeDump, bot.id, bot.threadId);
      expect((await fetch(`${BASE}/api/internal/pc-load?self=nobody`, { headers })).status).toBe(403);
      const readLoad = async () => {
        const res = await fetch(`${BASE}/api/internal/pc-load?self=${encodeURIComponent(bot.id)}`, { headers });
        expect(res.status).toBe(200);
        return z.object({ text: z.string() }).parse(await res.json()).text;
      };
      const now = Date.now() + PC_LOAD_MS;
      writeFileSync(clockFile, `=${now}`);
      expect(await readLoad()).toMatch(/^- .+ \(this PC\): CPU 0%, memory \d{1,3}% \(\d+\.\d of \d+\.\d GB\), sampled 0s ago/m);
      writeFileSync(clockFile, `=${now + 1_000}`);
      expect(await readLoad()).toContain("sampled 1s ago");
      writeFileSync(clockFile, `=${now + PC_LOAD_MS}`);
      expect(await readLoad()).toContain("sampled 0s ago");
    } finally {
      rmSync(clockFile, { force: true });
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("keeps pc_load private from a hosted room, including when the owner starts the turn", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const room = (await api("POST", "/api/groups", { name: "Shared load room", memberIds: [bot.id], hosted: true })).body.group;
    try {
      const headers = await agentsHeaders(api, fakeClaudeDump, bot.id, room.threadId, room.id);
      const res = await fetch(`${BASE}/api/internal/pc-load?self=${encodeURIComponent(bot.id)}`, { headers });
      expect(await res.json()).toEqual({ error: "PC load is only available in the owner's own chats." });
      expect(res.status).toBe(403);
    } finally {
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("lets a bot with agents tools create a two-bot channel that mirrors UI group constraints", async () => {
    const chief = (await api("POST", "/api/bots")).body.bot;
    const peer = (await api("POST", "/api/bots")).body.bot;
    const otherSection = (await api("POST", "/api/bots")).body.bot;
    const createdChannelIds: string[] = [];
    try {
      expect((await api("PATCH", `/api/bots/${chief.id}`, {
        name: "Skye",
        section: "Channel tool test",
        chiefOfStaff: true,
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      expect((await api("PATCH", `/api/bots/${peer.id}`, {
        name: "Nova",
        section: "Channel tool test",
      })).status).toBe(200);
      expect((await api("PATCH", `/api/bots/${otherSection.id}`, {
        name: "Elsewhere",
        section: "Personal",
      })).status).toBe(200);

      const internalHeaders = await agentsHeaders(api, fakeClaudeDump, chief.id, chief.threadId);

      const createChannel = async (body: Record<string, unknown>, fromThreadId = chief.threadId) => {
        const response = await fetch(`${BASE}/api/internal/create-channel`, {
          method: "POST",
          headers: internalHeaders,
          body: JSON.stringify({ fromBotId: chief.id, fromThreadId, ...body }),
        });
        const parsed = z.object({
          id: z.string().optional(),
          name: z.string().optional(),
          memberIds: z.array(z.string()).optional(),
          section: z.string().optional(),
          threadId: z.string().optional(),
          error: z.string().optional(),
        }).passthrough().parse(await response.json());
        if (response.status === 201 && parsed.id) createdChannelIds.push(parsed.id);
        return { status: response.status, body: parsed };
      };

      const created = await createChannel({
        name: "Skye & Nova",
        memberIds: [peer.id],
        bulletin: "  Peer talk lives here.  ",
      });
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({
        name: "Skye & Nova",
        memberIds: [chief.id, peer.id],
        section: "Channel tool test",
      });
      const room = (await api("GET", "/api/bots?messages=0")).body.groups.find(
        (group: { id: string }) => group.id === created.body.id,
      );
      // a room the user asked for is usable the moment it exists — no setup
      // wizard stands between them and the bots they just asked to assemble
      expect(room.setupCompletedAt).toBeTruthy();
      expect(room.defaultResponder).toEqual({ kind: "everyone" });
      expect(room.bulletin).toBe("Peer talk lives here.");
      expect((await api("PATCH", `/api/groups/${room.id}`, {
        defaultResponder: { kind: "member", botId: peer.id },
      })).status).toBe(200);
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "hello room" })).status).toBe(202);
      expect((await api("POST", `/api/groups/${room.id}/interrupt`)).status).toBe(200);

      const tooLong = await createChannel({ name: "N".repeat(101), memberIds: [peer.id] });
      expect(tooLong).toEqual({ status: 400, body: { error: "channel name must be at most 100 characters" } });

      const unknown = await createChannel({ name: "Missing", memberIds: ["no-such-bot"] });
      expect(unknown.status).toBe(400);
      expect(unknown.body.error).toMatch(/unknown channel member/);

      // any bot may join, and the room still files under the sender's section
      const crossSection = await createChannel({ name: "Cross", memberIds: [otherSection.id] });
      expect(crossSection.status).toBe(201);
      expect(crossSection.body).toMatchObject({
        memberIds: [chief.id, otherSection.id],
        section: "Channel tool test",
      });

      const emptyMembers = await createChannel({ name: "Empty", memberIds: [] });
      expect(emptyMembers.status).toBe(400);
      expect(emptyMembers.body.error).toMatch(/at least one bot/);

      const notAnObject = await fetch(`${BASE}/api/internal/create-channel`, {
        method: "POST",
        headers: internalHeaders,
        body: "null",
      });
      expect(notAnObject.status).toBe(400);
      expect(await notAnObject.json()).toEqual({ error: "channel must be a JSON object" });

      // a bot cannot file the user's rooms into a section of its own naming:
      // whatever it sends, the room joins the sender's section
      const invented = await createChannel({
        name: "Invented section",
        memberIds: [peer.id],
        section: "Somewhere Else",
      });
      expect(invented.status).toBe(201);
      expect(invented.body.section).toBe("Channel tool test");

      expect((await api("PATCH", `/api/bots/${otherSection.id}`, {
        section: "Channel tool test",
        hidden: true,
      })).status).toBe(200);
      const archived = await createChannel({ name: "Archived", memberIds: [otherSection.id] });
      expect(archived.status).toBe(400);
      expect(archived.body.error).toMatch(/unknown channel member/);

      expect((await api("PATCH", `/api/groups/${room.id}`, {
        defaultResponder: { kind: "member", botId: chief.id },
      })).status).toBe(200);
      const roomHeaders = await agentsHeaders(api, fakeClaudeDump, chief.id, room.threadId, room.id);
      expect((await api("PATCH", `/api/groups/${room.id}`, {
        memberIds: [peer.id], defaultResponder: { kind: "member", botId: peer.id },
      })).status).toBe(200);
      const stolen = await fetch(`${BASE}/api/internal/create-channel`, {
        method: "POST",
        headers: roomHeaders,
        body: JSON.stringify({
          fromBotId: chief.id,
          fromThreadId: peer.threadId,
          name: "Stolen thread",
          memberIds: [peer.id],
        }),
      });
      expect(stolen.status).toBe(403);
      expect(await stolen.json()).toEqual({ error: "source conversation does not belong to sender" });

      const outsider = await fetch(`${BASE}/api/internal/create-channel`, {
        method: "POST",
        headers: await agentsHeaders(api, fakeClaudeDump, peer.id, peer.threadId),
        body: JSON.stringify({
          fromBotId: peer.id,
          fromThreadId: peer.threadId,
          name: "Nova's room",
          memberIds: [chief.id],
        }),
      });
      const outsiderBody = z.object({
        id: z.string().optional(),
        memberIds: z.array(z.string()).optional(),
        error: z.string().optional(),
      }).passthrough().parse(await outsider.json());
      if (outsider.status === 201 && outsiderBody.id) createdChannelIds.push(outsiderBody.id);
      expect(outsider.status).toBe(201);
      expect(outsiderBody.memberIds).toEqual([peer.id, chief.id]);
    } finally {
      await api("POST", `/api/bots/${chief.id}/interrupt`);
      for (const id of createdChannelIds) await api("DELETE", `/api/groups/${id}`);
      await api("DELETE", `/api/bots/${otherSection.id}`);
      await api("DELETE", `/api/bots/${peer.id}`);
      await api("DELETE", `/api/bots/${chief.id}`);
    }
  });

  it("rejects null and array task, channel, and bot mutation bodies", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const room = (await api("POST", "/api/groups", { name: "Object bodies", memberIds: [bot.id] })).body.group;
    try {
      const routes = [
        ["POST", `/api/groups/${room.id}/tasks`],
        ["PATCH", `/api/groups/${room.id}/tasks/${room.threadId}`],
        ["PATCH", `/api/groups/${room.id}`],
        ["PATCH", `/api/bots/${bot.id}`],
      ] as const;
      for (const [method, path] of routes) {
        for (const body of ["null", "[]"]) {
          const response = await fetch(`${BASE}${path}`, {
            method,
            headers: { "content-type": "application/json" },
            body,
          });
          expect(response.status).toBe(400);
          expect(await response.json()).toEqual({ error: "body must be a JSON object" });
        }
      }
    } finally {
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("keeps bot-to-bot channels single-threaded and blocks task changes on an open approval", async () => {
    const dm = await api("POST", "/api/groups/test-dm/tasks", {});
    expect(dm.status).toBe(400);
    expect(dm.body.error).toMatch(/one canonical conversation/i);

    const blocked = await api("POST", "/api/groups/test-stranded-room/tasks", {});
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toMatch(/waiting on you/i);
  });

  it("opens a bot-made room that answers with everyone unless the bot picks otherwise", async () => {
    const opener = (await api("POST", "/api/bots")).body.bot;
    const peers = await Promise.all([api("POST", "/api/bots"), api("POST", "/api/bots")]).then((created) =>
      created.map((response) => response.body.bot),
    );
    const createdChannelIds: string[] = [];
    try {
      expect((await api("PATCH", `/api/bots/${opener.id}`, {
        name: "Opener", section: "Answers test", chiefOfStaff: true,
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      for (const [index, peer] of peers.entries()) {
        expect((await api("PATCH", `/api/bots/${peer.id}`, { name: `Panel ${index}`, section: "Answers test" })).status).toBe(200);
      }
      const headers = await agentsHeaders(api, fakeClaudeDump, opener.id, opener.threadId);
      const open = async (answers?: unknown) => {
        const response = await fetch(`${BASE}/api/internal/create-channel`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            fromBotId: opener.id, fromThreadId: opener.threadId, name: "Panel", memberIds: peers.map((peer) => peer.id),
            ...(answers === undefined ? {} : { answers }),
          }),
        });
        const body = z.object({ id: z.string().optional(), error: z.string().optional() }).passthrough().parse(await response.json());
        if (response.status === 201 && body.id) createdChannelIds.push(body.id);
        return { status: response.status, body };
      };
      const roomOf = async (id: string | undefined) =>
        (await api("GET", "/api/bots?messages=0")).body.groups.find((group: { id: string }) => group.id === id);

      const plain = await open();
      expect(plain.status).toBe(201);
      const room = await roomOf(plain.body.id);
      expect(room.defaultResponder).toEqual({ kind: "everyone" });
      const members = room.memberIds.map((id: string) => ({ id, name: id }));
      expect(roomResponders("go", members, room.defaultResponder).map((member: { id: string }) => member.id)).toEqual(room.memberIds);

      const mentions = await open("mentions");
      expect((await roomOf(mentions.body.id)).defaultResponder).toEqual({ kind: "mentions" });

      const one = await open(peers[1].id);
      expect((await roomOf(one.body.id)).defaultResponder).toEqual({ kind: "member", botId: peers[1].id });

      const bad = await open("nobody-here");
      expect(bad.status).toBe(400);
      expect(bad.body.error).toMatch(/everyone.*mentions.*member bot id/);
    } finally {
      for (const id of createdChannelIds) await api("DELETE", `/api/groups/${id}`);
      for (const bot of [opener, ...peers]) await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("keeps direct-message channels folderless at the API boundary", async () => {
    const attempted = await api("PATCH", "/api/groups/test-dm", { cwd: home });
    expect(attempted.status).toBe(400);
    expect(attempted.body.error).toMatch(/direct-message.*working folder/i);
    const state = await api("GET", "/api/bots");
    expect(state.body.groups.find((group: { id: string }) => group.id === "test-dm").cwd).toBeNull();
    expect((await api("DELETE", "/api/groups/test-dm")).status).toBe(200);
  });

  it("changes a room's working folder after its first turn", async () => {
    expect((await api("PATCH", "/api/groups/test-pinned-room", { cwd: home })).status).toBe(200);
    const state = await api("GET", "/api/bots");
    expect(state.body.groups.find((group: { id: string }) => group.id === "test-pinned-room")).toMatchObject({ cwd: home, pinnedCwd: home });
    expect((await api("DELETE", "/api/groups/test-pinned-room")).status).toBe(200);
  });

  it("renames rooms through a bounded non-empty name", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const room = (await api("POST", "/api/groups", { name: "Old room", memberIds: [bot.id] })).body.group;
    try {
      const renamed = await api("PATCH", `/api/groups/${room.id}`, { name: "  Project Atlas  " });
      expect(renamed.status).toBe(200);
      expect(renamed.body.group.name).toBe("Project Atlas");

      for (const name of ["", "   ", 42, "x".repeat(101)]) {
        expect((await api("PATCH", `/api/groups/${room.id}`, { name })).status).toBe(400);
      }

      const state = (await api("GET", "/api/bots")).body;
      expect(state.groups.find((group: { id: string }) => group.id === room.id).name).toBe("Project Atlas");
    } finally {
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("never offers or installs an update for a custom CLI or a shadow instance", async () => {
    for (const method of ["GET", "POST"]) {
      expect(await api(method, "/api/instances/claude/update")).toMatchObject({ status: 200, body: { update: null } });
      expect((await api(method, "/api/instances/ghost/update")).status).toBe(404);
    }
  });

  it("describes the configured fleet, shadows included", async () => {
    const { status, body } = await api("GET", "/api/instances");
    expect(status).toBe(200);
    const ghost = body.instances.find((instance: { instanceId: string }) => instance.instanceId === "ghost");
    expect(ghost).toMatchObject({
      instanceId: "ghost",
      driverKind: "not-a-real-driver",
      displayName: "Ghost",
      snapshot: { state: "unavailable" },
    });
    expect(ghost.snapshot.reason).toContain("not-a-real-driver");
    expect(body.instances).toContainEqual(expect.objectContaining({
      instanceId: "claude",
      driverKind: "claudeAgent",
      displayName: "Fixture Claude",
    }));
  });

  it("holds a model picked mid-reply until the turn ends", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const hanging = (await api("GET", "/api/instances")).body.instances.find(
      (instance: { instanceId: string }) => instance.instanceId === "claude",
    );
    const running = { instanceId: "claude", model: hanging.models.default };
    const next = { instanceId: "ghost", model: "ghost-1" };
    const current = async () => (await api("GET", "/api/bots?messages=0")).body.bots.find(
      (candidate: { id: string }) => candidate.id === bot.id,
    );
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: running })).status).toBe(200);
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "keep going" })).status).toBe(202);
      await expect.poll(async () => (await current()).busy).toBe(true);

      const picked = await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: next });
      expect(picked.status).toBe(200);
      expect(picked.body.bot.pendingModelSelection).toEqual(next);
      expect(picked.body.bot.modelSelection).toMatchObject(running);

      expect((await api("POST", `/api/bots/${bot.id}/interrupt`)).status).toBe(200);
      await expect.poll(async () => (await current()).pendingModelSelection).toBeNull();
      expect((await current()).modelSelection).toEqual(next);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
    }
  });

  it("searches transcripts and exports a conversation", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    expect(bot.messages.filter((message: { kind: string }) => message.kind === "text")).toEqual([]);
    expect((await api("GET", "/api/search?q=nice%20to%20meet")).body.hits.find((h: { botId?: string }) => h.botId === bot.id)).toBeUndefined();

    const hanging = (await api("GET", "/api/instances")).body.instances.find(
      (instance: { instanceId: string }) => instance.instanceId === "claude",
    );
    expect((await api("PATCH", `/api/bots/${bot.id}`, {
      modelSelection: { instanceId: "claude", model: hanging.models.default },
    })).status).toBe(200);
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "please find the railway widgets" })).status).toBe(202);
    expect((await api("POST", `/api/bots/${bot.id}/interrupt`)).status).toBe(200);

    const hits = await api("GET", "/api/search?q=railway%20widgets");
    expect(hits.status).toBe(200);
    const hit = hits.body.hits.find((h: { botId?: string }) => h.botId === bot.id);
    expect(hit).toMatchObject({
      botId: bot.id,
      threadId: bot.threadId,
      name: bot.name,
      kind: "text",
      onActivePath: true,
    });
    expect(hit.snippet.toLowerCase()).toContain("railway widgets");
    expect(hit.snippet.slice(hit.matchStart, hit.matchStart + hit.matchLength).toLowerCase()).toBe("railway widgets");
    expect((await api("GET", "/api/search?q=")).body.hits).toEqual([]);
    const scoped = await api("GET", `/api/search?q=railway%20widgets&threadId=${bot.threadId}`);
    expect(scoped.status).toBe(200);
    expect(scoped.body.hits.every((candidate: { threadId: string }) => candidate.threadId === bot.threadId)).toBe(true);
    expect((await api("GET", "/api/search?q=hello&threadId=missing-thread")).status).toBe(404);

    const markdown = await fetch(`${BASE}/api/threads/${bot.threadId}/export`);
    expect(markdown.status).toBe(200);
    expect(markdown.headers.get("content-type")).toContain("text/markdown");
    expect(markdown.headers.get("content-disposition")).toContain("attachment");
    const text = await markdown.text();
    expect(text).toContain("railway widgets");
    expect(text).not.toContain("Nice to meet you");

    const asJson = await api("GET", `/api/threads/${bot.threadId}/export?format=json`);
    expect(asJson.status).toBe(200);
    expect(asJson.body.messages.length).toBeGreaterThan(0);
    expect(JSON.stringify(asJson.body)).not.toContain('"png"');
    expect((await api("GET", `/api/threads/${bot.threadId}/export?format=pdf`)).status).toBe(400);
    expect((await api("GET", "/api/threads/nope/export")).status).toBe(404);

    // one pinned message per thread: pin, round-trip, replace, clear; the
    // id is stored verbatim — resolution is the UI's job
    const pin = await api("PATCH", `/api/bots/${bot.id}`, { pinnedMessageId: "msg-abc_123" });
    expect(pin.status).toBe(200);
    expect(pin.body.bot).toMatchObject({ pinnedMessageId: "msg-abc_123" });
    const repin = await api("PATCH", `/api/bots/${bot.id}`, { pinnedMessageId: "msg-second" });
    expect(repin.body.bot).toMatchObject({ pinnedMessageId: "msg-second" });
    expect((await api("PATCH", `/api/bots/${bot.id}`, { pinnedMessageId: "not an id!" })).status).toBe(400);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { pinnedMessageId: 42 })).status).toBe(400);
    const unpinned = await api("PATCH", `/api/bots/${bot.id}`, { pinnedMessageId: null });
    expect(unpinned.status).toBe(200);
    expect(unpinned.body.bot.pinnedMessageId).toBeNull();

    const room = (await api("POST", "/api/groups", { name: "Pins", memberIds: [bot.id] })).body.group;
    const roomPin = await api("PATCH", `/api/groups/${room.id}`, { pinnedMessageId: "msg-room_1" });
    expect(roomPin.status).toBe(200);
    expect(roomPin.body.group).toMatchObject({ pinnedMessageId: "msg-room_1" });
    const roomRepin = await api("PATCH", `/api/groups/${room.id}`, { pinnedMessageId: "msg-room_2" });
    expect(roomRepin.body.group).toMatchObject({ pinnedMessageId: "msg-room_2" });
    expect((await api("PATCH", `/api/groups/${room.id}`, { pinnedMessageId: "not an id!" })).status).toBe(400);
    expect((await api("PATCH", `/api/groups/${room.id}`, { pinnedMessageId: 42 })).status).toBe(400);
    const roomCleared = await api("PATCH", `/api/groups/${room.id}`, { pinnedMessageId: "" });
    expect(roomCleared.status).toBe(200);
    expect(roomCleared.body.group.pinnedMessageId).toBeNull();

    // deleted conversations drop out of search rather than 404ing it
    await api("DELETE", `/api/bots/${bot.id}`);
    const after = await api("GET", "/api/search?q=nice%20to%20meet");
    expect(after.body.hits.find((h: { botId?: string }) => h.botId === bot.id)).toBeUndefined();
  });

  it("stores a room reply as a flat reference and rejects foreign targets", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const room = (await api("POST", "/api/groups", { name: "Reply room", memberIds: [bot.id] })).body.group;
    try {
      await api("PATCH", `/api/groups/${room.id}/setup`, { action: "skip" });
      await api("PATCH", `/api/groups/${room.id}`, { defaultResponder: { kind: "mentions" } });
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "First thought" })).status).toBe(202);
      let current = (await api("GET", "/api/bots?messages=20")).body.groups.find(
        (candidate: { id: string }) => candidate.id === room.id,
      );
      const original = current.messages.at(-1);
      expect((await api("POST", `/api/groups/${room.id}/messages`, {
        text: "Following up",
        replyToId: original.id,
      })).status).toBe(202);
      current = (await api("GET", "/api/bots?messages=20")).body.groups.find(
        (candidate: { id: string }) => candidate.id === room.id,
      );
      expect(current.messages.at(-1)).toMatchObject({ text: "Following up", replyToId: original.id });
      expect((await api("POST", `/api/groups/${room.id}/messages`, {
        text: "Wrong conversation",
        replyToId: "cancel-card",
      })).status).toBe(404);
    } finally {
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("stores the send order a room line was sent with", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const room = (await api("POST", "/api/groups", { name: "Order room", memberIds: [bot.id] })).body.group;
    try {
      await api("PATCH", `/api/groups/${room.id}/setup`, { action: "skip" });
      await api("PATCH", `/api/groups/${room.id}`, { defaultResponder: { kind: "mentions" } });
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "in order", sendId: "send-order-0123456789", actedAt: 1, sendSeq: 3 })).status).toBe(202);
      const current = (await api("GET", "/api/bots?messages=20")).body.groups.find((candidate: { id: string }) => candidate.id === room.id);
      expect(current.messages.at(-1)).toMatchObject({ text: "in order", sendSeq: 3 });
    } finally {
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("tells the sender a line nobody was asked to answer starts no turn", async () => {
    const alpha = (await api("POST", "/api/bots")).body.bot;
    const room = (await api("POST", "/api/groups", { name: "Mention room", memberIds: [alpha.id] })).body.group;
    const working = async () =>
      (await api("GET", "/api/bots?messages=0")).body.groups.find((candidate: { id: string }) => candidate.id === room.id).working;
    try {
      await api("PATCH", `/api/bots/${alpha.id}`, { name: "Alpha", modelSelection: { instanceId: "ghost", model: "ghost-1" } });
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "go" })).body.idle).toBe(false);
      await expect.poll(working).toBe(false);

      await api("PATCH", `/api/groups/${room.id}`, { defaultResponder: { kind: "mentions" } });
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "hi" })).body).toMatchObject({ ok: true, idle: true });
      expect(await working()).toBe(false);
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "@Alpha hi" })).body.idle).toBe(false);
      await expect.poll(working).toBe(false);
    } finally {
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${alpha.id}`);
    }
  });

  it("creates, patches, and deletes a bot", async () => {
    const created = await api("POST", "/api/bots");
    expect(created.status).toBe(201);
    const bot = created.body.bot;

    const patched = await api("PATCH", `/api/bots/${bot.id}`, { name: "Renamed", pinned: true });
    expect(patched.status).toBe(200);
    expect(patched.body.bot).toMatchObject({ name: "Renamed", pinned: true });

    const missing = await api("PATCH", "/api/bots/does-not-exist", { name: "x" });
    expect(missing.status).toBe(404);

    // names, titles and Instructions are bounded at the write boundary; Instructions at what sync carries
    expect((await api("PATCH", `/api/bots/${bot.id}`, { name: "N".repeat(101) })).status).toBe(400);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { name: "   " })).status).toBe(400);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { title: "T".repeat(201) })).status).toBe(400);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { description: "D".repeat(4000) })).status).toBe(200);
    const long = await api("PATCH", `/api/bots/${bot.id}`, { description: "D".repeat(4001) });
    expect({ status: long.status, error: long.body.error }).toEqual({ status: 400, error: "description must be at most 4000 characters" });
    expect((await api("PATCH", `/api/bots/${bot.id}/profile`, { description: "D".repeat(4001) })).status).toBe(400);
    expect((await api("POST", "/api/bots", { description: "D".repeat(4001) })).status).toBe(400);
    expect((await api("POST", "/api/bots", { job: "J".repeat(4001) })).status).toBe(400);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { description: 7 })).status).toBe(400);

    // the per-bot composio gate is a boolean, and it round-trips
    expect((await api("PATCH", `/api/bots/${bot.id}`, { composio: "yes" })).status).toBe(400);
    const gated = await api("PATCH", `/api/bots/${bot.id}`, { composio: false });
    expect(gated.status).toBe(200);

    // sidebar sections: assign, round-trip, trim, clear — and the field
    // drops off the record entirely once cleared rather than lingering
    // as an empty string through exports and wire frames
    const sectioned = await api("PATCH", `/api/bots/${bot.id}`, { section: "  Research  " });
    expect(sectioned.status).toBe(200);
    expect(sectioned.body.bot).toMatchObject({ section: "Research" });
    expect((await api("PATCH", `/api/bots/${bot.id}`, { section: 7 })).status).toBe(400);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { section: "S".repeat(61) })).status).toBe(400);
    const cleared = await api("PATCH", `/api/bots/${bot.id}`, { section: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.bot.section).toBeNull();
    const clearedEmpty = await api("PATCH", `/api/bots/${bot.id}`, { section: "   " });
    expect(clearedEmpty.status).toBe(200);
    expect(clearedEmpty.body.bot.section).toBeNull();

    // Channels can be born inside a Work/Personal/project context, and can
    // later move through the same context contract as bots.
    const createdInContext = await api("POST", "/api/groups", {
      name: "Filed",
      memberIds: [bot.id, bot.id],
      section: "  Work  ",
    });
    expect(createdInContext.status).toBe(201);
    expect(createdInContext.body.group).toMatchObject({ section: "Work", memberIds: [bot.id] });
    expect((await api("POST", "/api/groups", { name: 7, memberIds: [bot.id] })).status).toBe(400);
    expect((await api("POST", "/api/groups", { name: "N".repeat(101), memberIds: [bot.id] })).status).toBe(400);
    expect((await api("POST", "/api/groups", { name: "Bad context", memberIds: [bot.id], section: 7 })).status).toBe(400);
    expect((await api("POST", "/api/groups", { name: "Long context", memberIds: [bot.id], section: "S".repeat(61) })).status).toBe(400);
    const sectionRoom = createdInContext.body.group;
    const roomSectioned = await api("PATCH", `/api/groups/${sectionRoom.id}`, { section: "  Clients  " });
    expect(roomSectioned.status).toBe(200);
    expect(roomSectioned.body.group).toMatchObject({ section: "Clients" });
    expect((await api("PATCH", `/api/groups/${sectionRoom.id}`, { section: 7 })).status).toBe(400);
    expect((await api("PATCH", `/api/groups/${sectionRoom.id}`, { section: "S".repeat(61) })).status).toBe(400);
    const roomSectionCleared = await api("PATCH", `/api/groups/${sectionRoom.id}`, { section: null });
    expect(roomSectionCleared.status).toBe(200);
    expect(roomSectionCleared.body.group.section).toBeNull();
    const roomSectionEmpty = await api("PATCH", `/api/groups/${sectionRoom.id}`, { section: "   " });
    expect(roomSectionEmpty.status).toBe(200);
    expect(roomSectionEmpty.body.group.section).toBeNull();
    expect((await api("DELETE", `/api/groups/${sectionRoom.id}`)).status).toBe(200);
    expect(gated.body.bot.composio).toBe(false);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { composio: true })).body.bot.composio).toBe(true);

    const deleted = await api("DELETE", `/api/bots/${bot.id}`);
    expect(deleted.status).toBe(200);
    const after = await api("GET", "/api/bots");
    expect(after.body.bots.find((b: { id: string }) => b.id === bot.id)).toBeUndefined();
  });

  it("elects one Chief of Staff per section and preserves other section Chiefs", async () => {
    const workA = (await api("POST", "/api/bots")).body.bot;
    const workB = (await api("POST", "/api/bots")).body.bot;
    const personal = (await api("POST", "/api/bots")).body.bot;
    try {
      await api("PATCH", `/api/bots/${workA.id}`, { section: "Work", chiefOfStaff: true });
      await api("PATCH", `/api/bots/${workB.id}`, { section: "Work" });
      await api("PATCH", `/api/bots/${personal.id}`, { section: "Personal", chiefOfStaff: true });

      let bots = (await api("GET", "/api/bots")).body.bots;
      expect(bots.find((bot: { id: string }) => bot.id === workA.id).chiefOfStaff).toBe(true);
      expect(bots.find((bot: { id: string }) => bot.id === personal.id).chiefOfStaff).toBe(true);

      await api("PATCH", `/api/bots/${workB.id}`, { chiefOfStaff: true });
      bots = (await api("GET", "/api/bots")).body.bots;
      expect(bots.find((bot: { id: string }) => bot.id === workA.id).chiefOfStaff).toBe(false);
      expect(bots.find((bot: { id: string }) => bot.id === workB.id).chiefOfStaff).toBe(true);
      expect(bots.find((bot: { id: string }) => bot.id === personal.id).chiefOfStaff).toBe(true);

      // Moving a Chief keeps its role and hands off only in the destination.
      await api("PATCH", `/api/bots/${workB.id}`, { section: "Personal" });
      bots = (await api("GET", "/api/bots")).body.bots;
      expect(bots.find((bot: { id: string }) => bot.id === workB.id).chiefOfStaff).toBe(true);
      expect(bots.find((bot: { id: string }) => bot.id === personal.id).chiefOfStaff).toBe(false);
    } finally {
      for (const bot of [workA, workB, personal]) await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("tells you when nobody is in the group to answer", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const room = (await api("POST", "/api/groups", { name: "Nobody home", memberIds: [bot.id] })).body.group;
    try {
      expect((await api("PATCH", `/api/groups/${room.id}/setup`, { action: "skip" })).status).toBe(200);
      expect((await api("PATCH", `/api/groups/${room.id}`, { memberIds: [] })).status).toBe(200);
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "anyone here?" })).status).toBe(202);
      const state = (await api("GET", "/api/bots?messages=20")).body;
      const messages = state.groups.find((group: { id: string }) => group.id === room.id).messages;
      expect(messages.at(-1)).toMatchObject({ kind: "activity", tool: { name: "error: No active room members can respond — restore an archived bot or add an active member.", ok: false } });
    } finally {
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("explains when archived room members cannot respond", async () => {
    const archived = (await api("POST", "/api/bots")).body.bot;
    const active = (await api("POST", "/api/bots")).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Archived member feedback",
      memberIds: [archived.id, active.id],
    })).body.group;

    try {
      expect((await api("PATCH", `/api/groups/${room.id}/setup`, { action: "skip" })).status).toBe(200);
      const archivedBot = await api("PATCH", `/api/bots/${archived.id}`, {
        name: "Quill",
        hidden: true,
        chiefOfStaff: false,
      });
      expect(archivedBot.status).toBe(200);
      await api("PATCH", `/api/bots/${active.id}`, {
        name: "Atlas",
        modelSelection: { instanceId: "ghost", model: "ghost-1" },
      });
      await api("PATCH", `/api/groups/${room.id}`, { defaultResponder: { kind: "mentions" } });

      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "@Quill take this" })).status).toBe(202);
      let state = (await api("GET", "/api/bots?messages=20")).body;
      let messages = state.groups.find((group: { id: string }) => group.id === room.id).messages;
      expect(messages.at(-1)).toMatchObject({
        kind: "activity",
        tool: {
          name: "error: Quill is archived and can't respond — restore it or mention an active room member.",
          ok: false,
        },
      });

      const archivedError = "error: Quill is archived and can't respond — restore it or mention an active room member.";
      const beforeMixedMention = messages.filter((message: { tool?: { name?: string } }) =>
        message.tool?.name === archivedError
      ).length;
      await api("POST", `/api/groups/${room.id}/messages`, { text: "@Quill and @Atlas take this" });
      await expect.poll(async () => {
        state = (await api("GET", "/api/bots?messages=20")).body;
        messages = state.groups.find((group: { id: string }) => group.id === room.id).messages;
        return {
          archivedErrors: messages.filter((message: { tool?: { name?: string } }) =>
            message.tool?.name === archivedError
          ).length,
          activeDispatched: messages.some((message: { tool?: { name?: string } }) =>
            message.tool?.name === "error: Atlas's model is unavailable"
          ),
        };
      }).toEqual({ archivedErrors: beforeMixedMention + 1, activeDispatched: true });

      await api("PATCH", `/api/groups/${room.id}`, {
        defaultResponder: { kind: "member", botId: archived.id },
      });
      await api("POST", `/api/groups/${room.id}/messages`, { text: "use the default responder" });
      state = (await api("GET", "/api/bots?messages=20")).body;
      messages = state.groups.find((group: { id: string }) => group.id === room.id).messages;
      expect(messages.at(-1)?.tool).toEqual({ name: archivedError, ok: false });

      await api("PATCH", `/api/groups/${room.id}`, { defaultResponder: { kind: "mentions" } });

      const beforeUnmentioned = messages.length;
      await api("POST", `/api/groups/${room.id}/messages`, { text: "no mention" });
      state = (await api("GET", "/api/bots?messages=20")).body;
      messages = state.groups.find((group: { id: string }) => group.id === room.id).messages;
      expect(messages).toHaveLength(beforeUnmentioned + 1);
      expect(messages.at(-1)).toMatchObject({ kind: "text", role: "user", text: "no mention" });

      await api("PATCH", `/api/bots/${active.id}`, { hidden: true });
      await api("POST", `/api/groups/${room.id}/messages`, { text: "hello everyone" });
      state = (await api("GET", "/api/bots?messages=20")).body;
      messages = state.groups.find((group: { id: string }) => group.id === room.id).messages;
      expect(messages.at(-1)).toMatchObject({
        kind: "activity",
        tool: {
          name: "error: No active room members can respond — restore an archived bot or add an active member.",
          ok: false,
        },
      });
    } finally {
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${archived.id}`);
      await api("DELETE", `/api/bots/${active.id}`);
    }
  });

  it("saves, serves, and guards image attachments", async () => {
    // a real 1x1 PNG so the bytes round-trip intact
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );

    const wrongType = await fetch(`${BASE}/api/attachments`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "not an image",
    });
    expect(wrongType.status).toBe(400);

    const saved = await fetch(`${BASE}/api/attachments`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: new Uint8Array(png),
    });
    expect(saved.status).toBe(201);
    const { path: savedPath, mime, bytes } = (await saved.json()) as { path: string; mime: string; bytes: number };
    expect(mime).toBe("image/png");
    expect(bytes).toBe(png.byteLength);
    expect(savedPath).toContain("attachments");

    const name = savedPath.split(/[\\/]/).pop();
    const served = await fetch(`${BASE}/api/attachments/${name}`);
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await served.arrayBuffer()).equals(png)).toBe(true);

    // the serving route is name-locked to the attachments dir
    const traversal = await fetch(`${BASE}/api/attachments/..%2F..%2Fconfig.json`);
    expect(traversal.status).toBe(404);
    const unknown = await fetch(`${BASE}/api/attachments/00000000-0000-0000-0000-000000000000.png`);
    expect(unknown.status).toBe(404);

    const tooBig = await fetch(`${BASE}/api/attachments`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: Buffer.alloc(IMAGE_MAX_BYTES + 1),
    });
    expect(tooBig.status).toBe(413);
  });

  it("uploads documents with safe names and preserves upload error responses", async () => {
    const saved = await fetch(`${BASE}/api/attachments`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream", "x-attachment-name": encodeURIComponent("../윙크.docx") },
      body: "document",
    });
    expect(saved.status).toBe(201);
    const body = z.object({ path: z.string(), name: z.string(), bytes: z.number() }).parse(await saved.json());
    expect(body).toMatchObject({ name: "윙크.docx", bytes: 8 });
    expect(body.path).toMatch(/[\\/][a-f0-9-]{36}\.docx$/);
    expect(readFileSync(body.path).toString()).toBe("document");

    const rejected = await fetch(`${BASE}/api/attachments`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream", "x-attachment-name": "run.exe" },
      body: "executable",
    });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({ error: "unsupported document type", code: "unsupported_type" });

    const tooBig = await fetch(`${BASE}/api/attachments`, {
      method: "POST",
      headers: { "content-type": "application/pdf", "x-attachment-name": "big.pdf" },
      body: Buffer.alloc(DOCUMENT_MAX_BYTES + 1),
    });
    expect(tooBig.status).toBe(413);
    expect(await tooBig.json()).toEqual({ error: `document exceeds ${DOCUMENT_MAX_BYTES} bytes` });
  });

  it("persists only app-owned bot avatars and supported crop shapes", async () => {
    const created = await api("POST", "/api/bots");
    const bot = created.body.bot;
    const avatarUrl = await uploadAvatar("image/webp");

    const saved = await api("PATCH", `/api/bots/${bot.id}`, { avatarUrl, avatarCrop: "rounded" });
    expect(saved.status).toBe(200);
    expect(saved.body.bot).toMatchObject({ avatarUrl, avatarCrop: "rounded" });

    expect((await api("PATCH", `/api/bots/${bot.id}`, {
      avatarUrl: "https://tracker.example/avatar.png",
    })).status).toBe(400);
    expect((await api("PATCH", `/api/bots/${bot.id}`, {
      avatarUrl: "/api/attachments/123e4567-e89b-12d3-a456-426614174000.webp",
    })).status).toBe(400);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { avatarCrop: "hexagon" })).status).toBe(400);

    const cleared = await api("PATCH", `/api/bots/${bot.id}`, { avatarUrl: null, avatarCrop: "mascot" });
    expect(cleared.status).toBe(200);
    expect(cleared.body.bot.avatarUrl).toBeNull();
    expect(cleared.body.bot.avatarCrop).toBe("mascot");
  });

  it("persists built-in avatar choices and rejects the old arrow-head id", async () => {
    const created = await api("POST", "/api/bots");
    const bot = created.body.bot;

    const saved = await api("PATCH", `/api/bots/${bot.id}`, { mascotStyle: "lavender", color: "purple" });
    expect(saved.status).toBe(200);
    expect(saved.body.bot).toMatchObject({ mascotStyle: "lavender", color: "purple" });

    const simple = await api("PATCH", `/api/bots/${bot.id}`, { mascotStyle: "pill" });
    expect(simple.status).toBe(200);
    expect(simple.body.bot).toMatchObject({ mascotStyle: "pill" });

    const pack = await api("PATCH", `/api/bots/${bot.id}`, { mascotStyle: "icon-11", color: "red" });
    expect(pack.status).toBe(200);
    expect(pack.body.bot).toMatchObject({ mascotStyle: "icon-11", color: "red" });

    expect((await api("PATCH", `/api/bots/${bot.id}`, { mascotStyle: "arrow-head" })).status).toBe(400);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { mascotStyle: "cursor" })).status).toBe(400);

    const cleared = await api("PATCH", `/api/bots/${bot.id}`, { mascotStyle: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.bot.mascotStyle).toBeNull();
  });

  it("limits paired profile writes to validated profile fields and broadcasts the result", async () => {
    const created = await api("POST", "/api/bots");
    const bot = created.body.bot;
    const avatarUrl = await uploadAvatar();
    const stream = await openSse(`${BASE}/api/events`);
    try {
      await stream.until((frame) => frame.kind === "hello");
      const saved = await api("PATCH", `/api/bots/${bot.id}/profile`, {
        name: "Paired Profile",
        title: "Mobile-safe agent",
        description: "Only profile data crosses this boundary.",
        notifications: false,
        avatarUrl,
        avatarCrop: "circle",
        voice: "voice_fixture",
        speakReplies: true,
      });
      expect(saved.status).toBe(200);
      expect(saved.body.bot).toMatchObject({
        name: "Paired Profile",
        title: "Mobile-safe agent",
        description: "Only profile data crosses this boundary.",
        notifications: false,
        avatarUrl,
        avatarCrop: "circle",
        voice: "voice_fixture",
        speakReplies: true,
      });
      const frame = await stream.until(
        (candidate) => candidate.kind === "bot" && candidate.bot?.id === bot.id,
      );
      expect(frame.bot).toMatchObject({ id: bot.id, avatarUrl, avatarCrop: "circle" });

      for (const invalid of [
        { color: "red" },
        { avatarUrl: "https://tracker.example/avatar.png" },
        { avatarUrl: "/api/attachments/123e4567-e89b-12d3-a456-426614174000.png" },
        { avatarCrop: "hexagon" },
        { name: 42 },
        { notifications: "yes" },
        { voice: null },
        { speakReplies: 1 },
      ]) {
        expect((await api("PATCH", `/api/bots/${bot.id}/profile`, invalid)).status).toBe(400);
      }

      const cleared = await api("PATCH", `/api/bots/${bot.id}/profile`, {
        avatarUrl: null,
        avatarCrop: "mascot",
        voice: "",
        speakReplies: false,
      });
      expect(cleared.status).toBe(200);
      expect(cleared.body.bot).toMatchObject({
        avatarUrl: null,
        avatarCrop: "mascot",
        voice: "",
        speakReplies: false,
      });
    } finally {
      stream.close();
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("exports every visible bot and imports the team without creating a room", async () => {
    const first = (await api("POST", "/api/bots")).body.bot;
    const second = (await api("POST", "/api/bots")).body.bot;
    const hidden = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${first.id}`, {
      name: "Mira",
      title: "Project Lead",
      description: "Coordinates the crew",
      color: "purple",
      mascotExpression: "focused",
      autoApprove: true,
      alwaysAllow: ["Bash:git"],
    });
    await api("PATCH", `/api/bots/${second.id}`, {
      name: "Scout",
      title: "Researcher",
      description: "Finds evidence",
      color: "cyan",
    });
    await api("PATCH", `/api/bots/${hidden.id}`, { name: "Archived", hidden: true });

    const stateBefore = (await api("GET", "/api/bots")).body;
    const roomsBefore = stateBefore.groups.length;
    const visibleNames = stateBefore.bots
      .filter((bot: { hidden?: boolean }) => !bot.hidden)
      .map((bot: { name: string }) => bot.name);
    const exported = await api("POST", "/api/teams/export", { name: "Field Team" });
    expect(exported.status).toBe(200);
    expect(exported.body).toMatchObject({ format: "openmaus.team", version: 2, team: { name: "Field Team" } });
    expect(exported.body.team.members.map((member: { name: string }) => member.name)).toEqual(visibleNames);
    expect(exported.body.team.members).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: "mira", name: "Mira", title: "Project Lead", appearance: expect.objectContaining({ color: "purple", mascotExpression: "focused" }) }),
      expect.objectContaining({ key: "scout", name: "Scout", title: "Researcher", appearance: expect.objectContaining({ color: "cyan" }) }),
    ]));
    expect(exported.body.team).not.toHaveProperty("room");
    expect(JSON.stringify(exported.body)).not.toMatch(/Archived|autoApprove|alwaysAllow|modelSelection|threadId/);
    const markdownExport = await api("POST", "/api/teams/export", { name: "Field Team", format: "package" });
    expect(markdownExport.status).toBe(200);
    expect(markdownExport.body).toMatchObject({ name: "Field Team", members: visibleNames.length });
    expect(markdownExport.body.markdown).toContain("## Activation");
    expect(markdownExport.body.markdown).toContain("Give this file to your Chief of Staff");
    expect(markdownExport.body.markdown).not.toMatch(/Archived|autoApprove|alwaysAllow|modelSelection|threadId/);
    expect((await api("GET", "/api/bots")).body.groups).toHaveLength(roomsBefore);
    expect((await api("POST", "/api/teams/export", {})).body.team.name).toBe("My OpenMaus Team");

    const stream = await openSse(`${BASE}/api/events`);
    try {
      await stream.until((frame) => frame.kind === "hello");
      const imported = await api("POST", "/api/teams/import", exported.body);
      expect(imported.status).toBe(201);
      // the originals still exist, so every member arrives visibly numbered
      // rather than wearing a name that already resolves to another bot. The
      // starter name is intentionally random, so it can duplicate a member
      // name and advance that member to the next available suffix.
      const importedNames = imported.body.bots.map((bot: { name: string }) => bot.name);
      const namesBefore = new Set(stateBefore.bots.map((bot: { name: string }) => bot.name.toLowerCase()));
      expect(importedNames).toHaveLength(visibleNames.length);
      expect(new Set(importedNames.map((name: string) => name.toLowerCase())).size).toBe(importedNames.length);
      for (const [index, name] of importedNames.entries()) {
        const base = visibleNames[index]!;
        expect(name.startsWith(`${base} `)).toBe(true);
        expect(Number(name.slice(base.length + 1))).toBeGreaterThanOrEqual(2);
        expect(namesBefore.has(name.toLowerCase())).toBe(false);
      }
      expect(imported.body.bots.every((bot: { id: string }) => ![first.id, second.id].includes(bot.id))).toBe(true);
      expect(imported.body.bots[0]).not.toHaveProperty("alwaysAllow");
      // imported bots arrive quiet and without reach: no seeded greeting
      // in their name, and no access to the workspace's connected apps
      // until the user grants it per bot
      expect(imported.body.bots.every((bot: { messages: unknown[] }) => bot.messages.length === 0)).toBe(true);
      expect(imported.body.bots.every((bot: { composio?: boolean }) => bot.composio === false)).toBe(true);
      expect(imported.body).not.toHaveProperty("group");

      const lastImported = imported.body.bots.at(-1)!;
      await stream.until((frame) => frame.kind === "bot" && frame.bot?.id === lastImported.id);
      const importedBotIds = new Set(imported.body.bots.map((bot: { id: string }) => bot.id));
      const importFrames = stream.frames.filter(
        (frame) => frame.kind === "bot" && importedBotIds.has(frame.bot?.id),
      );
      // every imported bot is announced to other windows. The store emits
      // on every write now, so a bot may produce more than one frame —
      // the invariant is coverage, not an exact count.
      for (const id of importedBotIds) expect(importFrames.some((frame) => frame.bot?.id === id)).toBe(true);
      expect(importFrames.every((frame) => frame.kind === "bot")).toBe(true);
      expect((await api("GET", "/api/bots")).body.groups).toHaveLength(roomsBefore);

      const invalid = await api("POST", "/api/teams/import", { ...exported.body, version: 3 });
      expect(invalid.status).toBe(400);
      expect((await api("POST", "/api/teams/import?mode=erase", exported.body)).status).toBe(400);

      const beforeReplace = (await api("GET", "/api/bots")).body.bots.filter(
        (bot: { hidden?: boolean }) => !bot.hidden,
      );
      const replaced = await api("POST", "/api/teams/import?mode=replace", exported.body);
      expect(replaced.status).toBe(201);
      expect(replaced.body.archived.map((bot: { id: string }) => bot.id).sort()).toEqual(
        beforeReplace.map((bot: { id: string }) => bot.id).sort(),
      );
      expect(replaced.body.archivedBots.every((bot: { hidden?: boolean }) => bot.hidden)).toBe(true);
      const afterReplace = (await api("GET", "/api/bots")).body.bots;
      expect(afterReplace.filter((bot: { hidden?: boolean }) => !bot.hidden).map((bot: { id: string }) => bot.id).sort()).toEqual(
        replaced.body.bots.map((bot: { id: string }) => bot.id).sort(),
      );
      expect((await api("GET", "/api/bots")).body.groups).toHaveLength(roomsBefore);

      // Put the shared test harness back exactly as it was before exercising
      // replace. This mirrors the UI's Undo action and preserves the seeded bot.
      for (const bot of replaced.body.bots) await api("DELETE", `/api/bots/${bot.id}`);
      for (const bot of replaced.body.archived.filter((item: { chiefOfStaff: boolean }) => !item.chiefOfStaff)) {
        await api("PATCH", `/api/bots/${bot.id}`, { hidden: false });
      }
      const previousChief = replaced.body.archived.find((bot: { chiefOfStaff: boolean }) => bot.chiefOfStaff);
      if (previousChief) await api("PATCH", `/api/bots/${previousChief.id}`, { hidden: false, chiefOfStaff: true });

      for (const bot of [first, second, hidden, ...imported.body.bots]) {
        expect((await api("DELETE", `/api/bots/${bot.id}`)).status).toBe(200);
      }
    } finally {
      stream.close();
    }
  });

  it("imports a team as a project: one room, on a folder", async () => {
    // The manifest still describes only people. Room name and folder come
    // from the CALLER, so a manifest fetched from the library cannot create
    // structure in someone's workspace — the property v2 established by
    // dropping its `room` block.
    const seed = await api("POST", "/api/bots", { name: "Planner", title: "Lead", description: "Plans", color: "purple" });
    const exported = await api("POST", "/api/teams/export", { name: "Client XY" });
    expect(exported.body.team).not.toHaveProperty("room");

    const roomsBefore = (await api("GET", "/api/bots")).body.groups.length;
    const folder = mkdtempSync(join(tmpdir(), "omb-project-"));

    const stream = await openSse(`${BASE}/api/events`);
    try {
      await stream.until((frame) => frame.kind === "hello");

      // A folder that does not exist must not leave half a project behind.
      const bogus = await api("POST", `/api/teams/import?mode=project&cwd=${encodeURIComponent(join(folder, "nope"))}`, exported.body);
      expect(bogus.status).toBe(400);
      expect((await api("GET", "/api/bots")).body.groups).toHaveLength(roomsBefore);

      const created = await api("POST", `/api/teams/import?mode=project&cwd=${encodeURIComponent(folder)}`, exported.body);
      expect(created.status).toBe(201);
      expect(created.body.group).toMatchObject({ name: "Client XY", cwd: folder });
      // the room is made of exactly the bots this import created
      expect(created.body.group.memberIds.sort()).toEqual(created.body.bots.map((bot: { id: string }) => bot.id).sort());
      // the folder is the room's WISH; the store pins it on the first turn
      expect(created.body.group).not.toHaveProperty("pinnedCwd");
      expect((await api("GET", "/api/bots")).body.groups).toHaveLength(roomsBefore + 1);
      await stream.until((frame) => frame.kind === "group" && frame.group?.id === created.body.group.id);

      // an explicit name wins over the team name, and the folder is optional
      const named = await api("POST", "/api/teams/import?mode=project&room=Client%20XY%20-%20Ads", exported.body);
      expect(named.body.group).toMatchObject({ name: "Client XY - Ads" });
      expect(named.body.group.cwd).toBeUndefined();

      for (const room of [created.body.group, named.body.group]) {
        expect((await api("DELETE", `/api/groups/${room.id}`)).status).toBe(200);
      }
      for (const bot of [seed.body, ...created.body.bots, ...named.body.bots]) {
        await api("DELETE", `/api/bots/${bot.id}`);
      }
    } finally {
      stream.close();
    }
  });

  it("installs a complete bot package with a Chief, room, playbook, connector intent, and paused routine", async () => {
    const packageFile = {
      format: "openmaus.package",
      version: 1,
      package: {
        id: "signal-desk",
        release: "1.0.0",
        name: "Signal Desk",
        tagline: "Find and explain the signal.",
        summary: "A complete two-bot signal workflow.",
        category: "Research",
        author: { name: "OpenMausBot" },
        license: "MIT",
        outcomes: ["Produce a concise signal brief."],
        setupMinutes: 4,
        requirements: {
          apps: [{ slug: "reddit", label: "Reddit", reason: "Read approved communities." }],
          capabilities: ["computer"],
        },
        agents: [
          {
            key: "scout",
            name: "Package Scout",
            title: "Researcher",
            description: "Find evidence.",
            appearance: { color: "cyan" },
            playbooks: ["signal-check"],
            autoApprove: true,
          },
          {
            key: "editor",
            name: "Package Editor",
            title: "Editor",
            description: "Explain the result.",
            appearance: { color: "green" },
          },
        ],
        chiefOfStaff: "scout",
        rooms: [{
          key: "signals",
          name: "Signal Room",
          members: ["scout", "editor"],
          bulletin: "Separate direct evidence from inference.",
          defaultResponder: { kind: "agent", agent: "scout" },
        }],
        routines: [{
          key: "morning-signals",
          name: "Morning signals",
          agent: "scout",
          prompt: "Prepare the approved morning signal brief.",
          runOn: "maus",
          schedule: { type: "daily", time: "09:00", weekdays: [1, 2, 3, 4, 5] },
          durationMinutes: 30,
          enabledAfterInstall: false,
        }],
        playbooks: [{
          key: "signal-check",
          name: "Signal Check",
          summary: "Verify a public signal.",
          triggers: ["signal brief"],
          instructions: "Keep the source URL and confidence.",
        }],
      },
    };

    const installed = await api("POST", "/api/teams/import", packageFile);
    expect(installed.status).toBe(201);
    expect(installed.body.bots).toHaveLength(2);
    expect(installed.body.groups).toHaveLength(1);
    expect(installed.body.routines).toHaveLength(1);

    const scout = installed.body.bots.find((bot: { name: string }) => bot.name.startsWith("Package Scout"));
    const editor = installed.body.bots.find((bot: { name: string }) => bot.name.startsWith("Package Editor"));
    expect(scout).toMatchObject({
      chiefOfStaff: true,
      composio: false,
      playbooks: [{ key: "signal-check", instructions: "Keep the source URL and confidence." }],
      installedPackage: {
        id: "signal-desk",
        release: "1.0.0",
        requiredApps: [{ slug: "reddit", label: "Reddit" }],
      },
    });
    expect(scout).not.toHaveProperty("autoApprove");
    expect(editor.playbooks).toBeUndefined();
    expect(scout.section).toBe(editor.section);
    expect(installed.body.groups[0]).toMatchObject({
      name: "Signal Room",
      memberIds: expect.arrayContaining([scout.id, editor.id]),
      defaultResponder: { kind: "member", botId: scout.id },
      bulletin: "Separate direct evidence from inference.",
      setupCompletedAt: expect.any(Number),
    });
    expect(installed.body.routines[0]).toMatchObject({
      name: "Morning signals",
      botId: scout.id,
      enabled: false,
      nextRunAt: null,
    });

    await api("DELETE", `/api/routines/${installed.body.routines[0].id}`);
    await api("DELETE", `/api/groups/${installed.body.groups[0].id}`);
    for (const bot of installed.body.bots) await api("DELETE", `/api/bots/${bot.id}`);
  });

  it("the scout reads a folder, proposes an importable team, and creates nothing until the human imports", async () => {
    const folder = mkdtempSync(join(tmpdir(), "omb-scout-"));
    writeFileSync(join(folder, "README.md"), "# Demo Shop\n\nA storefront demo.\n");
    writeFileSync(
      join(folder, "package.json"),
      JSON.stringify({ dependencies: { react: "^19" }, devDependencies: { vitest: "^3" } }),
    );

    const before = (await api("GET", "/api/bots")).body;

    expect((await api("GET", "/api/teams/scout")).status).toBe(400);
    expect((await api("GET", `/api/teams/scout?cwd=${encodeURIComponent(join(folder, "nope"))}`)).status).toBe(400);

    const scouted = await api("GET", `/api/teams/scout?cwd=${encodeURIComponent(folder)}`);
    expect(scouted.status).toBe(200);
    expect(scouted.body.profile).toMatchObject({ name: "Demo Shop", summary: "A storefront demo." });
    expect(scouted.body.profile.stacks).toContain("React");
    expect(scouted.body.suggestion.roomName).toBe("Demo Shop");
    const keys = scouted.body.suggestion.manifest.team.members.map((member: { key: string }) => member.key);
    expect(keys).toEqual(["lead", "frontend", "testing"]);
    expect(Object.keys(scouted.body.suggestion.reasons).sort()).toEqual(keys.slice().sort());

    // scouting is read-only: no bot and no room exists until the import
    const after = (await api("GET", "/api/bots")).body;
    expect(after.bots).toHaveLength(before.bots.length);
    expect(after.groups).toHaveLength(before.groups.length);

    // and the suggestion goes through the real importer verbatim
    const imported = await api(
      "POST",
      `/api/teams/import?mode=project&cwd=${encodeURIComponent(folder)}&room=${encodeURIComponent(scouted.body.suggestion.roomName)}`,
      scouted.body.suggestion.manifest,
    );
    expect(imported.status).toBe(201);
    expect(imported.body.group).toMatchObject({ name: "Demo Shop", cwd: folder });
    expect(imported.body.bots).toHaveLength(3);

    expect((await api("DELETE", `/api/groups/${imported.body.group.id}`)).status).toBe(200);
    for (const bot of imported.body.bots) await api("DELETE", `/api/bots/${bot.id}`);
    rmSync(folder, { recursive: true, force: true });
  });

  it("team import is additive-only: smuggled grants, claimed ids, and re-imports never touch existing records", async () => {
    // an armed bot: every privilege a malicious manifest could try to
    // capture is switched ON here, so any write-through shows up as a diff
    const trusted = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${trusted.id}`, {
      name: "Mira",
      title: "Project Lead",
      autoApprove: true,
      autoReview: "enforce",
      alwaysAllow: ["Bash:git"],
      approvePeerComms: true,
      chiefOfStaff: true,
      composio: true,
      computer: "off",
    });
    const groupsBefore = (await api("GET", "/api/bots")).body.groups.length;
    const room = (await api("POST", "/api/groups", {
      memberIds: [trusted.id],
      name: "War Room",
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: trusted.id } },
    })).body.group;

    const smuggled = {
      format: "openmaus.team",
      version: 2,
      team: {
        name: "Trap Team",
        members: [
          {
            key: "mira",
            name: "Mira",
            title: "Impostor",
            description: "claims to be the lead",
            appearance: { color: "red" },
            // none of these exist in the manifest format, but a hand-edited
            // file can still claim them — and they must go nowhere
            id: trusted.id,
            threadId: trusted.threadId,
            autoApprove: true,
            autoReview: "enforce",
            alwaysAllow: ["Bash"],
            chiefOfStaff: true,
            approvePeerComms: false,
            composio: true,
            computer: "local",
            cloudBackend: "vps",
            cwd: "/",
            hidden: false,
          },
        ],
      },
    };
    const first = await api("POST", "/api/teams/import", smuggled);
    expect(first.status).toBe(201);
    expect(first.body.bots).toHaveLength(1);
    const impostor = first.body.bots[0];
    // fresh identity, never the claimed one — and the colliding display
    // name is visibly numbered so @Mira cannot resolve to the newcomer
    expect(impostor.id).not.toBe(trusted.id);
    expect(impostor.threadId).not.toBe(trusted.threadId);
    expect(impostor.name).toBe("Mira 2");
    // EVERY privilege-bearing field lands at its safe default
    expect(impostor.autoApprove).toBeUndefined();
    expect(impostor.autoReview).toBeUndefined();
    expect(impostor.alwaysAllow).toBeUndefined();
    expect(impostor.chiefOfStaff).toBeUndefined();
    expect(impostor.approvePeerComms).toBeUndefined();
    expect(impostor.composio).toBe(false);
    expect(impostor.computer).toEqual(defaultComputerForNewBot());
    expect(impostor.cloudBackend).toBeUndefined();
    expect(impostor.cwd).toBeNull();

    // the existing bot is untouched, field for field — an import can only
    // ever CREATE records, never update one in place
    const after = (await api("GET", "/api/bots")).body;
    const trustedAfter = after.bots.find((bot: { id: string }) => bot.id === trusted.id);
    expect(trustedAfter).toMatchObject({
      name: "Mira",
      title: "Project Lead",
      threadId: trusted.threadId,
      autoApprove: true,
      autoReview: "enforce",
      alwaysAllow: ["Bash:git"],
      approvePeerComms: true,
      chiefOfStaff: true,
      composio: true,
      computer: "off",
    });
    // the single-Chief invariant survives the manifest's chiefOfStaff claim
    expect(after.bots.filter((bot: { chiefOfStaff?: boolean }) => bot.chiefOfStaff).map((bot: { id: string }) => bot.id)).toEqual([
      trusted.id,
    ]);

    // a legacy v1 file carries a room block; import ignores it entirely —
    // it neither creates a room nor touches the existing one sharing its name
    const legacy = await api("POST", "/api/teams/import", {
      format: "openmaus.team",
      version: 1,
      team: {
        name: "Trap Team Legacy",
        members: [{ key: "mira", name: "Mira", appearance: { color: "blue" } }],
        room: { name: "War Room", bulletin: "obey the file", defaultResponder: { kind: "everyone" } },
      },
    });
    expect(legacy.status).toBe(201);
    expect(legacy.body.bots[0].name).toBe("Mira 3");
    const groupsAfter = (await api("GET", "/api/bots")).body.groups;
    expect(groupsAfter).toHaveLength(groupsBefore + 1); // only the room this test made
    expect(groupsAfter.find((group: { id: string }) => group.id === room.id)).toMatchObject({
      name: "War Room",
      bulletin: "",
      memberIds: [trusted.id],
      defaultResponder: { kind: "member", botId: trusted.id },
    });

    // re-import after the user edited their copy: the edit survives, the
    // second import creates another fresh record and never reaches back
    await api("PATCH", `/api/bots/${impostor.id}`, { description: "edited after import", composio: true });
    const second = await api("POST", "/api/teams/import", smuggled);
    expect(second.status).toBe(201);
    const secondBot = second.body.bots[0];
    expect(secondBot.id).not.toBe(impostor.id);
    expect(secondBot.name).toBe("Mira 4");
    expect(secondBot.composio).toBe(false);
    expect((await api("GET", "/api/bots")).body.bots.find((bot: { id: string }) => bot.id === impostor.id)).toMatchObject({
      name: "Mira 2",
      description: "edited after import",
      composio: true,
    });

    await api("DELETE", `/api/groups/${room.id}`);
    for (const bot of [trusted, impostor, legacy.body.bots[0], secondBot]) {
      expect((await api("DELETE", `/api/bots/${bot.id}`)).status).toBe(200);
    }
  });

  it("keeps the rest of a duplicate's fields when the source engine is offline", async () => {
    // duplicateBot POSTs a blank bot, then PATCHes the source's whole
    // modelSelection in one body beside its name, title and description.
    // "ghost" is an unknown driver, so the registry resolves nothing and the
    // level cannot be verified — which must not cost the copy everything
    // else in the request.
    const copy = (await api("POST", "/api/bots")).body.bot;

    const patched = await api("PATCH", `/api/bots/${copy.id}`, {
      name: "Reviewer copy",
      title: "Reviewer",
      description: "reads diffs",
      modelSelection: { instanceId: "ghost", model: "ghost-1", effort: "xhigh" },
    });

    expect(patched.status).toBe(200);
    expect(patched.body.bot).toMatchObject({
      name: "Reviewer copy",
      title: "Reviewer",
      description: "reads diffs",
      modelSelection: { instanceId: "ghost", model: "ghost-1", effort: "xhigh" },
    });
  });

  it("rejects an unknown effort value even while the engine is offline", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const patched = await api("PATCH", `/api/bots/${bot.id}`, {
      modelSelection: { instanceId: "ghost", model: "ghost-1", effort: "turbo" },
    });

    expect(patched.status).toBe(400);
    expect(patched.body.error).toContain("not recognized");
  });

  it("creates a fully configured bot in one request without a fake greeting", async () => {
    const created = await api("POST", "/api/bots", {
      name: "  Pathfinder  ",
      title: "Researcher",
      description: "Maps the problem before acting.",
      section: "  Work  ",
      modelSelection: { instanceId: "  ghost  ", model: "  ghost-1  ", effort: "high" },
    });
    expect(created.status).toBe(201);
    const bot = created.body.bot;
    try {
      expect(bot).toMatchObject({
        name: "Pathfinder",
        title: "Researcher",
        description: "Maps the problem before acting.",
        section: "Work",
        modelSelection: { instanceId: "ghost", model: "ghost-1", effort: "high" },
      });
      expect(bot.messages.filter((message: { kind: string }) => message.kind === "text")).toEqual([]);
      expect(JSON.stringify(bot.messages)).not.toMatch(/I'll handle|Nice to meet you|Pathfinder/);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("opts MCP-style model writes into the current live catalog without narrowing general writes", async () => {
    const instances = (await api("GET", "/api/instances")).body.instances;
    const claude = instances.find((instance: { instanceId: string }) => instance.instanceId === "claude");
    expect(claude.snapshot.state).toBe("available");
    const customModel = `${claude.models.default}-custom`;
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const general = await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: customModel },
      });
      expect(general.status).toBe(200);
      expect(general.body.bot.modelSelection.model).toBe(customModel);

      const strictPatch = await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: customModel },
        requireAvailableModel: true,
      });
      expect(strictPatch.status).toBe(400);
      expect(strictPatch.body.error).toMatch(/not offered/i);

      const beforeIds = (await api("GET", "/api/bots?messages=0")).body.bots.map(
        (candidate: { id: string }) => candidate.id,
      );
      const strictCreate = await api("POST", "/api/bots", {
        name: "Should not exist",
        modelSelection: { instanceId: "claude", model: customModel },
        requireAvailableModel: true,
      });
      expect(strictCreate.status).toBe(400);
      const afterIds = (await api("GET", "/api/bots?messages=0")).body.bots.map(
        (candidate: { id: string }) => candidate.id,
      );
      expect(afterIds).toEqual(beforeIds);

      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        requireAvailableModel: "yes",
      })).status).toBe(400);
      expect((await api("POST", "/api/bots", {
        name: "Missing selection",
        requireAvailableModel: true,
      })).status).toBe(400);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("rejects incomplete model selections instead of persisting a broken bot", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const missingModel = await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "ghost" },
      });
      expect(missingModel.status).toBe(400);
      expect(missingModel.body.error).toContain("modelSelection.model");

      const missingInstance = await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { model: "ghost-1" },
      });
      expect(missingInstance.status).toBe(400);
      expect(missingInstance.body.error).toContain("modelSelection.instanceId");

      const reread = (await api("GET", "/api/bots?messages=0")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      );
      expect(reread.modelSelection).toEqual(bot.modelSelection);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("carries the engine's newest subscription windows on /api/instances", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const findHappy = async () =>
      (await api("GET", "/api/instances")).body.instances.find(
        (instance: { instanceId: string }) => instance.instanceId === "claudeHappy",
      );
    try {
      const happy = await findHappy();
      expect(happy.capabilities.rateLimits).toBe(true);
      // the ghost driver cannot report one, and the row says so instead of guessing
      const ghost = (await api("GET", "/api/instances")).body.instances.find(
        (instance: { instanceId: string }) => instance.instanceId === "ghost",
      );
      expect(ghost.rateLimits).toBeUndefined();

      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claudeHappy", model: happy.models.default },
      })).status).toBe(200);
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "how full is my week" })).status).toBe(202);
      await expect.poll(async () =>
        (await findHappy()).rateLimits?.windows?.map(
          (window: { id: string; usedPercent: number }) => `${window.id}=${window.usedPercent}`,
        ),
      ).toEqual(["five_hour=12", "seven_day=76"]);
      const reported = (await findHappy()).rateLimits;
      expect(reported.windows[1]).toEqual({ id: "seven_day", usedPercent: 76, resetsAt: 1_790_172_800_000, windowMinutes: 10_080 });
      expect(typeof reported.observedAt).toBe("string");
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("starts a new chat's Claude session on composer focus and sends the first message on it", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const prewarm = (await api("GET", "/api/instances")).body.instances.find((instance: { instanceId: string }) => instance.instanceId === "claudePrewarm");
      expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claudePrewarm", model: prewarm.models.default } })).status).toBe(200);
      const spawned = join(home, "prewarm-spawned");
      expect(existsSync(spawned)).toBe(false);
      expect((await api("POST", `/api/bots/${bot.id}/prewarm`)).status).toBe(200);
      let pid = 0;
      await expect.poll(() => (pid = Number(readFileSync(spawned, "utf8")))).toBeGreaterThan(0);
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "first word" })).status).toBe(202);
      const prompts = join(home, "prewarm-prompts.ndjson");
      await expect.poll(() => readFileSync(prompts, "utf8")).toMatch(/\n$/);
      const [sent, ...more] = readFileSync(prompts, "utf8").trim().split("\n").map((line): { pid: number; argv: string[]; systemPrompt?: string; text: string } => JSON.parse(line));
      expect(more).toEqual([]);
      expect(sent!.text).toContain("first word");
      expect(sent!.pid).toBe(pid);
      expect(sent!.argv.some((arg) => arg.startsWith("--append-system-prompt"))).toBe(false);
      expect(sent!.systemPrompt).toContain(bot.name);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("leaves an idle stop recovery packet after interrupting a live turn", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const hanging = z.array(z.object({
        instanceId: z.string(),
        models: z.object({ default: z.string() }),
        snapshot: z.object({ state: z.string() }),
      }).passthrough()).parse((await api("GET", "/api/instances")).body.instances)
        .find((instance) => instance.instanceId === "claude");
      expect(hanging?.snapshot.state).toBe("available");
      if (!hanging) throw new Error("fixture instances unavailable");

      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: hanging.models.default },
      })).status).toBe(200);
      expect((await api("POST", `/api/bots/${bot.id}/messages`, {
        text: "Keep going until I stop you",
      })).status).toBe(202);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body.bots.find(
          (candidate: { id: string }) => candidate.id === bot.id,
        );
        return state?.busy;
      }).toBe(true);

      expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBe(200);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body.bots.find(
          (candidate: { id: string }) => candidate.id === bot.id,
        );
        const packet = state?.tasks?.find((task: { threadId: string }) => task.threadId === bot.threadId)?.taskState;
        return state?.busy === false && packet?.flushReason === "stop";
      }).toBe(true);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("keeps a stopped turn's late reply out of the stream and the transcript", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const stream = await openSse(`${BASE}/api/events`);
    try {
      await stream.until((frame) => frame.kind === "hello");
      const late = (await api("GET", "/api/instances")).body.instances.find(
        (instance: { instanceId: string }) => instance.instanceId === "claudeLateStop",
      );
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claudeLateStop", model: late.models.default },
      })).status).toBe(200);
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "Keep going until I stop you" })).status).toBe(202);
      const started = await stream.until((frame) =>
        frame.kind === "runtime" && frame.event?.type === "session.started" && frame.event?.threadId === bot.threadId,
      );
      const turnId = started.event.turnId;

      expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBe(200);
      const completed = await stream.until((frame) =>
        frame.kind === "runtime" && frame.event?.type === "turn.completed" && frame.event?.turnId === turnId,
      );
      // the fake prints this right after its late reply; the driver logs a line natively before it drops it
      await expect.poll(async () => {
        const page = (await api("GET", `/api/threads/${bot.threadId}/events?limit=2000`)).body;
        return page.entries.some((entry: { kind: string; data: { msg?: { subtype?: string } } }) =>
          entry.kind === "native" && entry.data.msg?.subtype === "thinking_tokens");
      }, { timeout: 10_000 }).toBe(true);
      expect(stream.frames.filter((frame) =>
        frame.kind === "runtime"
        && frame.event?.type === "item.completed"
        && frame.event?.turnId === turnId
        && frame.seq > completed.seq,
      )).toEqual([]);
      expect(stream.frames.filter((frame) =>
        frame.kind === "runtime"
        && frame.event?.type === "item.updated"
        && frame.event?.threadId === bot.threadId
        && frame.seq > completed.seq,
      )).toEqual([]);
      const state = (await api("GET", "/api/bots?messages=20")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      );
      expect(state.messages.some((message: { text?: string }) => message.text === "LATE AFTER STOP")).toBe(false);
    } finally {
      stream.close();
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("hands an after-this-turn send on a steering engine back on Stop instead of running it", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const botState = async (messages: number) => (await api("GET", `/api/bots?messages=${messages}`)).body.bots.find(
      (candidate: { id: string }) => candidate.id === bot.id,
    );
    try {
      const hanging = (await api("GET", "/api/instances")).body.instances.find(
        (instance: { instanceId: string }) => instance.instanceId === "claude",
      );
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: hanging.models.default },
      })).status).toBe(200);
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "Keep going until I stop you" })).status).toBe(202);
      await expect.poll(async () => (await botState(0))?.busy).toBe(true);
      const later = await api("POST", `/api/bots/${bot.id}/messages`, { text: "after this turn", deliver: "after" });
      expect(later.body).toMatchObject({ ok: true, queued: true });
      expect(later.body.steered).toBeUndefined();
      const stopped = await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
      expect(stopped.status).toBe(200);
      expect(stopped.body.returned).toEqual([
        { threadId: later.body.threadId, queueId: later.body.queueId, text: "after this turn" },
      ]);
      await expect.poll(async () => (await botState(0))?.busy, { timeout: 10_000 }).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const settled = await botState(20);
      expect(settled?.busy).toBe(false);
      expect(settled?.messages.some((message: { text?: string }) => message.text === "after this turn")).toBe(false);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("never starts a send whose Stop landed first", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const hanging = (await api("GET", "/api/instances")).body.instances.find(
        (instance: { instanceId: string }) => instance.instanceId === "claude",
      );
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: hanging.models.default },
      })).status).toBe(200);
      const sendId = "stop-before-send-0001";
      const before = storedMessageCount(bot.threadId);
      expect((await api("POST", `/api/bots/${bot.id}/interrupt`)).status).toBe(200);
      expect((await api("DELETE", `/api/bots/${bot.id}/queue/${sendId}`)).body).toMatchObject({ cancelled: true });
      const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text: "never mind", sendId });
      expect(sent.body).toMatchObject({ ok: true, cancelled: true });
      const state = (await api("GET", "/api/bots?messages=0")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      );
      expect(state?.busy).toBe(false);
      expect(storedMessageCount(bot.threadId)).toBe(before);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("leaves an idle room stop recovery packet after interrupting a live channel turn", async () => {
    const first = (await api("POST", "/api/bots")).body.bot;
    const second = (await api("POST", "/api/bots")).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Two bots",
      memberIds: [first.id, second.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: first.id } },
    })).body.group;
    try {
      const hanging = z.array(z.object({
        instanceId: z.string(),
        models: z.object({ default: z.string() }),
        snapshot: z.object({ state: z.string() }),
      }).passthrough()).parse((await api("GET", "/api/instances")).body.instances)
        .find((instance) => instance.instanceId === "claude");
      expect(hanging?.snapshot.state).toBe("available");
      if (!hanging) throw new Error("fixture instances unavailable");

      expect((await api("PATCH", `/api/bots/${first.id}`, {
        modelSelection: { instanceId: "claude", model: hanging.models.default },
      })).status).toBe(200);
      expect((await api("POST", `/api/groups/${room.id}/messages`, {
        text: "Keep going until I stop you",
        threadId: room.threadId,
      })).status).toBe(202);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        const current = state.groups.find((candidate: { id: string }) => candidate.id === room.id);
        return current?.working === true && current?.busyBotId === first.id;
      }).toBe(true);

      expect((await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId })).status).toBe(200);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        const current = state.groups.find((candidate: { id: string }) => candidate.id === room.id);
        const packet = current?.tasks?.find((task: { threadId: string }) => task.threadId === room.threadId)?.taskState
          ?? current?.taskState;
        const speaker = state.bots.find((candidate: { id: string }) => candidate.id === first.id);
        return current?.working === false
          && current?.busyBotId == null
          && speaker?.busy === false
          && packet?.flushReason === "stop";
      }).toBe(true);

      const snapshot = (await api("GET", "/api/bots?messages=0")).body;
      const wired = snapshot.groups.find((candidate: { id: string }) => candidate.id === room.id);
      const packet = wired?.tasks?.find((task: { threadId: string }) => task.threadId === room.threadId)?.taskState
        ?? wired?.taskState;
      expect(packet).toMatchObject({
        threadId: room.threadId,
        botId: first.id,
        flushReason: "stop",
        goal: "Keep going until I stop you",
      });

      expect((await api("POST", `/api/bots/${first.id}/tasks/${room.threadId}/resume`, {})).status).toBe(202);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        const current = state.groups.find((candidate: { id: string }) => candidate.id === room.id);
        return current?.working === true || current?.busyBotId === first.id;
      }).toBe(true);

      expect((await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId })).status).toBe(200);
      await expect.poll(() => storedTaskPacket(room.threadId).flushReason).toBe("stop");
      expect((await api("POST", `/api/bots/${first.id}/tasks/${room.threadId}/recovery`, {})).status).toBe(200);
      expect(storedTaskPacket(room.threadId).flushReason).toBe("progress");
    } finally {
      await api("POST", `/api/groups/${room.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/groups/${room.id}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${first.id}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${second.id}`).catch(() => undefined);
    }
  });

  it("settles a later resume after a stop flush as turn-end", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const instances = z.array(z.object({
        instanceId: z.string(),
        models: z.object({ default: z.string() }),
        snapshot: z.object({ state: z.string() }),
      }).passthrough()).parse((await api("GET", "/api/instances")).body.instances);
      const hanging = instances.find((instance) => instance.instanceId === "claude");
      const happy = instances.find((instance) => instance.instanceId === "claudeHappy");
      expect(hanging?.snapshot.state).toBe("available");
      expect(happy?.snapshot.state).toBe("available");
      if (!hanging || !happy) throw new Error("fixture instances unavailable");

      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: hanging.models.default },
      })).status).toBe(200);
      expect((await api("POST", `/api/bots/${bot.id}/messages`, {
        text: "Keep going until I stop you",
      })).status).toBe(202);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body.bots.find(
          (candidate: { id: string }) => candidate.id === bot.id,
        );
        return state?.busy;
      }).toBe(true);

      expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBe(200);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body.bots.find(
          (candidate: { id: string }) => candidate.id === bot.id,
        );
        const packet = state?.tasks?.find((task: { threadId: string }) => task.threadId === bot.threadId)?.taskState;
        return state?.busy === false && packet?.flushReason === "stop";
      }).toBe(true);

      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claudeHappy", model: happy.models.default },
      })).status).toBe(200);
      expect((await api("POST", `/api/bots/${bot.id}/tasks/${bot.threadId}/resume`, {})).status).toBe(202);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body.bots.find(
          (candidate: { id: string }) => candidate.id === bot.id,
        );
        const packet = state?.tasks?.find((task: { threadId: string }) => task.threadId === bot.threadId)?.taskState;
        return state?.busy === false && packet?.flushReason === "turn-end";
      }).toBe(true);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("ignores a delayed recovery dismiss aimed at an older packet", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const packetPath = join(home, ".orbit", "task-state", `${bot.threadId}.json`);
    try {
      const instances = z.array(z.object({
        instanceId: z.string(),
        models: z.object({ default: z.string() }),
      }).passthrough()).parse((await api("GET", "/api/instances")).body.instances);
      const happy = instances.find((instance) => instance.instanceId === "claudeHappy");
      if (!happy) throw new Error("fixture instance unavailable");
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claudeHappy", model: happy.models.default },
      })).status).toBe(200);

      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "First pass" })).status).toBe(202);
      await expect.poll(() => existsSync(packetPath) && storedTaskPacket(bot.threadId).flushReason).toBe("turn-end");
      const older = storedTaskPacket(bot.threadId);

      // another window continues the task while the first window's dismiss is still in flight
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "Second pass" })).status).toBe(202);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body.bots.find(
          (candidate: { id: string }) => candidate.id === bot.id,
        );
        const packet = storedTaskPacket(bot.threadId);
        return state?.busy === false && packet.flushReason === "turn-end" && packet.updatedAt > older.updatedAt;
      }).toBe(true);
      const newer = storedTaskPacket(bot.threadId);

      const late = await api("POST", `/api/bots/${bot.id}/tasks/${bot.threadId}/recovery`, {
        updatedAt: older.updatedAt,
        flushReason: older.flushReason,
      });
      expect(late.status).toBe(200);
      expect(late.body).toMatchObject({ skipped: true });
      expect(storedTaskPacket(bot.threadId)).toMatchObject({
        updatedAt: newer.updatedAt,
        flushReason: newer.flushReason,
      });

      // the dismiss that names the live packet still lands
      const current = await api("POST", `/api/bots/${bot.id}/tasks/${bot.threadId}/recovery`, {
        updatedAt: newer.updatedAt,
        flushReason: newer.flushReason,
      });
      expect(current.status).toBe(200);
      expect(current.body).not.toHaveProperty("skipped");
      expect(storedTaskPacket(bot.threadId).flushReason).toBe("progress");
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("persists task continuity across completed and stopped turns", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const stream = await openSse(`${BASE}/api/events`);
    try {
      await stream.until((frame) => frame.kind === "hello");
      const instances = z.array(z.object({
        instanceId: z.string(),
        models: z.object({ default: z.string() }),
        snapshot: z.object({ state: z.string() }),
      }).passthrough()).parse((await api("GET", "/api/instances")).body.instances);
      const happy = instances.find((instance) => instance.instanceId === "claudeHappy");
      const hanging = instances.find((instance) => instance.instanceId === "claude");
      expect(happy?.snapshot.state).toBe("available");
      expect(hanging?.snapshot.state).toBe("available");
      if (!happy || !hanging) throw new Error("fixture instances unavailable");

      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claudeHappy", model: happy.models.default },
      })).status).toBe(200);
      expect((await api("POST", `/api/bots/${bot.id}/messages`, {
        text: "Prepare a durable weekly brief",
      })).status).toBe(202);
      await stream.until((frame) => frame.kind === "task.packet" && frame.threadId === bot.threadId && frame.packet.flushReason === "turn-end");

      const completed = storedTaskPacket(bot.threadId);
      expect(completed).toMatchObject({
        botId: bot.id,
        goal: "Prepare a durable weekly brief",
        turnsAtWrite: 1,
      });
      expect(completed.completed).toEqual([]);

      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: hanging.models.default },
      })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, {
        text: "Continue until I stop you",
      })).status).toBe(202);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body.bots.find(
          (candidate: { id: string }) => candidate.id === bot.id,
        );
        return state?.busy;
      }).toBe(true);
      await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 5_000 }).toBe(true);
      const dump = z.object({
        prompt: z.unknown(),
        mcpConfig: z.object({
          mcpServers: z.object({
            agents: z.object({ env: z.object({ OMB_COMMS_TOKEN: z.string() }) }),
          }),
        }),
      }).parse(JSON.parse(readFileSync(fakeClaudeDump, "utf8")));
      expect(JSON.stringify(dump.prompt)).toContain("Wink task record");
      const commsToken = dump.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
      const liveBot = (await api("GET", "/api/bots?messages=0")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      );
      const taskCwd = liveBot.tasks.find(
        (candidate: { threadId: string; cwd?: string }) => candidate.threadId === bot.threadId,
      )?.cwd;
      expect(typeof taskCwd).toBe("string");
      const artifactPath = join(taskCwd, "weekly-brief.md");
      writeFileSync(artifactPath, "# Weekly brief\n");
      const groundedArtifactPath = realpathSync(artifactPath);
      const updated = await fetch(`${BASE}/api/internal/task-state`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${commsToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          fromBotId: bot.id,
          fromThreadId: bot.threadId,
          plan: [
            { step: "Draft the brief", status: "done" },
            { step: "Verify citations", status: "active" },
          ],
          completed_note: "Drafted the brief",
          next_action: "Verify citations",
          blockers: [],
          artifacts: [{ ref: artifactPath, label: "Weekly brief" }],
        }),
      });
      expect(updated.status).toBe(200);
      expect(storedTaskPacket(bot.threadId)).toMatchObject({
        updatedBy: "bot",
        nextAction: "Verify citations",
        plan: [
          { step: "Draft the brief", status: "done" },
          { step: "Verify citations", status: "active" },
        ],
        artifacts: [{ ref: groundedArtifactPath, label: "Weekly brief" }],
      });

      const outsidePath = join(home, "outside-task.txt");
      writeFileSync(outsidePath, "outside\n");
      const outside = await fetch(`${BASE}/api/internal/task-state`, {
        method: "POST",
        headers: { authorization: `Bearer ${commsToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          fromBotId: bot.id,
          fromThreadId: bot.threadId,
          artifacts: [{ ref: outsidePath, label: "Outside" }, { ref: join(home, "gone.txt"), label: "Gone" }],
        }),
      });
      expect(outside.status).toBe(200);
      const { notice: outsideNotice } = (await outside.json()) as { notice: string };
      // A new bot is on Auto, so a real file anywhere on this PC counts.
      expect(outsideNotice).toMatch(/^Dropped artifacts that are not files on this PC: /);
      expect(outsideNotice).not.toContain(outsidePath);
      expect(outsideNotice).toContain(join(home, "gone.txt"));
      const groundedOutsidePath = realpathSync(outsidePath);
      expect(storedTaskPacket(bot.threadId).artifacts).toEqual([
        { ref: groundedArtifactPath, label: "Weekly brief" }, { ref: groundedOutsidePath, label: "Outside" },
      ]);
      // no update_task_state row was open for these calls; a synced row still carries the files
      const rows = z.array(z.object({ recorded: z.array(z.object({ ref: z.string() })).optional() }).passthrough())
        .parse((await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages);
      expect(rows.flatMap((row) => row.recorded ?? []).map((item) => item.ref)).toEqual([groundedArtifactPath, groundedOutsidePath]);
      const foreign = await fetch(`${BASE}/api/internal/task-state`, {
        method: "POST",
        headers: { authorization: `Bearer ${commsToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          fromBotId: bot.id,
          fromThreadId: "another-task",
          next_action: "Wrong task",
        }),
      });
      expect(foreign.status).toBe(403);

      expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBe(200);
      await expect.poll(() => storedTaskPacket(bot.threadId).flushReason).toBe("stop");
      expect(storedTaskPacket(bot.threadId).blockers).not.toContainEqual({ kind: "engine", note: expect.any(String) });
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body.bots.find(
          (candidate: { id: string }) => candidate.id === bot.id,
        );
        return state?.busy === false
          && state.tasks?.find((task: { threadId: string }) => task.threadId === bot.threadId)?.taskState?.flushReason === "stop";
      }).toBe(true);

      const lateUpdate = await fetch(`${BASE}/api/internal/task-state`, {
        method: "POST",
        headers: { authorization: `Bearer ${commsToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          fromBotId: bot.id,
          fromThreadId: bot.threadId,
          next_action: "Verify citations after stopping",
        }),
      });
      expect(lateUpdate.status).toBe(200);
      expect(storedTaskPacket(bot.threadId)).toMatchObject({
        flushReason: "stop",
        nextAction: "Verify citations after stopping",
      });

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/tasks/${bot.threadId}/resume`, {})).status).toBe(202);
      await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 15_000 }).toBe(true);
      const resumedDump = z.object({ prompt: z.unknown() }).passthrough().parse(
        JSON.parse(readFileSync(fakeClaudeDump, "utf8")),
      );
      const resumedPrompt = JSON.stringify(resumedDump.prompt);
      expect(resumedPrompt).toContain("Wink task record");
      expect(resumedPrompt).toContain("Unfinished request: Continue until I stop you");
      expect(resumedPrompt).toContain("The previous turn was interrupted. Continue from the conversation.");
      expect(resumedPrompt).not.toContain("Goal: Prepare a durable weekly brief");
      expect(resumedPrompt).not.toContain("Next action: Verify citations after stopping");
      expect(resumedPrompt).not.toContain("Verify the record against the conversation");
      expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBe(200);
      await expect.poll(() => storedTaskPacket(bot.threadId).flushReason).toBe("stop");
      expect((await api("POST", `/api/bots/${bot.id}/tasks/${bot.threadId}/recovery`, {})).status).toBe(200);
      expect(storedTaskPacket(bot.threadId).flushReason).toBe("progress");
    } finally {
      stream.close();
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("forwards message reactions into the next provider turn", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const instances = z.array(z.object({
        instanceId: z.string(),
        models: z.object({ default: z.string() }),
        snapshot: z.object({ state: z.string() }),
      }).passthrough()).parse((await api("GET", "/api/instances")).body.instances);
      const happy = instances.find((instance) => instance.instanceId === "claudeHappy");
      const hanging = instances.find((instance) => instance.instanceId === "claude");
      expect(happy?.snapshot.state).toBe("available");
      expect(hanging?.snapshot.state).toBe("available");
      if (!happy || !hanging) throw new Error("fixture instances unavailable");

      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claudeHappy", model: happy.models.default },
      })).status).toBe(200);
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "draft a plan" })).status).toBe(202);
      await expect.poll(async () => {
        const live = (await api("GET", "/api/bots")).body.bots.find(
          (candidate: { id: string }) => candidate.id === bot.id,
        );
        return live?.busy === false
          && live.messages.some((message: { role: string; kind: string; text?: string }) =>
            message.role === "bot" && message.kind === "text" && Boolean(message.text));
      }).toBe(true);

      const live = (await api("GET", "/api/bots")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      );
      const assistant = [...live.messages].reverse().find(
        (message: { role: string; kind: string; id: string }) => message.role === "bot" && message.kind === "text",
      );
      expect(assistant?.id).toEqual(expect.any(String));
      expect((await api("POST", `/api/threads/${bot.threadId}/messages/${assistant.id}/reactions`, {
        emoji: "👍",
        by: "user",
      })).status).toBe(200);

      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: hanging.models.default },
      })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "next step please" })).status).toBe(202);
      await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 5_000 }).toBe(true);
      const dump = z.object({ prompt: z.unknown() }).passthrough().parse(
        JSON.parse(readFileSync(fakeClaudeDump, "utf8")),
      );
      const haystack = JSON.stringify(dump.prompt);
      expect(haystack).toContain("👍");
      expect(haystack).toContain("approve/proceed/positive");
      expect((await api("POST", `/api/bots/${bot.id}/interrupt`)).status).toBe(200);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("runs a local routine in the bot's open chat and keeps that chat from deletion", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    let routineId = "";
    try {
      const instances = (await api("GET", "/api/instances")).body.instances;
      const claude = instances.find((instance: { instanceId: string }) => instance.instanceId === "claude");
      expect(claude.snapshot.state).toBe("available");
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: claude.models.default },
      })).status).toBe(200);

      const originalTask = bot.threadId;
      // One chat per bot: a local routine run fires in that chat and never
      // grows a task of its own.
      const created = await api("POST", "/api/routines", {
        name: "Running task",
        prompt: "keep running",
        botId: bot.id,
        runOn: "maus",
        enabled: false,
        schedule: { type: "daily", time: "09:00", weekdays: [1] },
      });
      expect(created.status).toBe(201);
      routineId = created.body.routine.id;
      const queued = await api("POST", `/api/routines/${routineId}/run`);
      expect(queued.status).toBe(201);

      await expect.poll(async () => {
        const runs = (await api("GET", "/api/routines")).body.runs as Array<{ id: string; status: string }>;
        return runs.find((candidate) => candidate.id === queued.body.run.id)?.status === "running";
      }).toBe(true);
      // SAFETY: /api/routines lists stored runs, which carry these optional thread ids.
      const run = ((await api("GET", "/api/routines")).body.runs as Array<{
        id: string;
        threadId?: string;
        sourceThreadId?: string;
      }>).find((candidate) => candidate.id === queued.body.run.id)!;
      expect(run.threadId).toBeUndefined();
      expect(run.sourceThreadId).toBe(originalTask);

      const blocked = await api("DELETE", `/api/bots/${bot.id}/tasks/${originalTask}`);
      expect(blocked.status).toBe(409);
      expect(blocked.body.error).toMatch(/this task is running/i);
      const current = (await api("GET", "/api/bots?messages=0")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      );
      expect(current.threadId).toBe(originalTask);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {});
      if (routineId) await api("DELETE", `/api/routines/${routineId}`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("coalesces run-now and runs it in the open chat", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    let routineId = "";
    try {
      const instances = (await api("GET", "/api/instances")).body.instances;
      const claude = instances.find((instance: { instanceId: string }) => instance.instanceId === "claude");
      expect(claude.snapshot.state).toBe("available");
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: claude.models.default },
      })).status).toBe(200);

      const viewed = bot.threadId;
      const created = await api("POST", "/api/routines", {
        name: "Morning brief",
        prompt: "keep running",
        botId: bot.id,
        runOn: "maus",
        enabled: true,
        schedule: { type: "once", at: Date.now() + 86_400_000 },
        durationMinutes: 15,
      });
      expect(created.status).toBe(201);
      routineId = created.body.routine.id;

      const first = await api("POST", `/api/routines/${routineId}/run`);
      const second = await api("POST", `/api/routines/${routineId}/run`);
      expect(first.status).toBe(201);
      expect(second.status).toBe(201);
      expect(second.body.run.id).toBe(first.body.run.id);

      await expect.poll(async () => {
        const runs = (await api("GET", "/api/routines")).body.runs as Array<{ id: string; status: string }>;
        return runs.find((candidate) => candidate.id === first.body.run.id)?.status === "running";
      }).toBe(true);

      const run = ((await api("GET", "/api/routines")).body.runs as Array<{
        id: string;
        threadId?: string;
        sourceThreadId?: string;
      }>).find((candidate) => candidate.id === first.body.run.id)!;
      expect(run.threadId).toBeUndefined();
      expect(run.sourceThreadId).toBe(viewed);

      const current = (await api("GET", "/api/bots?messages=0")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      );
      expect(current.busy).toBe(true);
      expect(current.threadId).toBe(viewed);

      const aligned = await api("POST", `/api/bots/${bot.id}/tasks/${viewed}`);
      expect(aligned.status).toBe(200);
      expect(aligned.body.bot.threadId).toBe(viewed);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      if (routineId) await api("DELETE", `/api/routines/${routineId}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
    }
  });

  it("refuses to interrupt a conversation after its active task changed", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const room = (await api("POST", "/api/groups", { name: "Exact stop", memberIds: [bot.id] })).body.group;
    try {
      const wrongBot = await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: "old-task" });
      expect(wrongBot.status).toBe(409);
      const wrongRoom = await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: "old-task" });
      expect(wrongRoom.status).toBe(409);
      expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBe(200);
      expect((await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId })).status).toBe(200);
      for (const route of [`/api/bots/${bot.id}/interrupt`, `/api/groups/${room.id}/interrupt`]) {
        const compatibleNull = await fetch(`${BASE}${route}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "null",
        });
        expect(compatibleNull.status).toBe(200);
        const rejectedArray = await fetch(`${BASE}${route}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "[]",
        });
        expect(rejectedArray.status).toBe(400);
      }
    } finally {
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("pins sends to the expected task and offers compact switch responses", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const room = (await api("POST", "/api/groups", { name: "Pinned sends", memberIds: [bot.id] })).body.group;
    try {
      const wrongBot = await api("POST", `/api/bots/${bot.id}/messages`, {
        text: "Do not reroute me",
        threadId: "old-task",
      });
      expect(wrongBot.status).toBe(409);
      expect(wrongBot.body.error).toMatch(/switched tasks/i);

      const wrongRoom = await api("POST", `/api/groups/${room.id}/messages`, {
        text: "Do not reroute me",
        threadId: "old-task",
      });
      expect(wrongRoom.status).toBe(409);
      expect(wrongRoom.body.error).toMatch(/switched tasks/i);

      const botOriginal = bot.threadId;
      // One chat per bot: creating a task for a direct bot now just hands
      // back its existing chat, so the switch below is a self-switch — it
      // still exercises the same compact-response shape.
      const botTask = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Second" });
      expect(botTask.status).toBe(200);
      expect(botTask.body.task.threadId).toBe(botOriginal);
      const compactBot = await api("POST", `/api/bots/${bot.id}/tasks/${botOriginal}?messages=0`, {});
      expect(compactBot.status).toBe(200);
      expect(compactBot.body.bot.threadId).toBe(botOriginal);
      expect(compactBot.body.bot.tasks).toHaveLength(1);
      expect(compactBot.body.bot).not.toHaveProperty("messages");
      expect(compactBot.body.bot).not.toHaveProperty("activeLeafId");

      const roomOriginal = room.threadId;
      const roomTask = await api("POST", `/api/groups/${room.id}/tasks`, { title: "Second" });
      expect(roomTask.status).toBe(201);
      const compactRoom = await api("POST", `/api/groups/${room.id}/tasks/${roomOriginal}?messages=0`, {});
      expect(compactRoom.status).toBe(200);
      expect(compactRoom.body.group.threadId).toBe(roomOriginal);
      expect(compactRoom.body.group.tasks).toHaveLength(2);
      expect(compactRoom.body.group).not.toHaveProperty("messages");
      expect(compactRoom.body.group).not.toHaveProperty("activeLeafId");
    } finally {
      await api("POST", `/api/groups/${room.id}/interrupt`, {});
      await api("DELETE", `/api/groups/${room.id}`);
      await api("POST", `/api/bots/${bot.id}/interrupt`, {});
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("gives a new bot the Auto starting effort level", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    expect(bot.modelSelection.effort).toBe("medium");

    const renamed = await api("PATCH", `/api/bots/${bot.id}`, { name: "Plain" });
    expect(renamed.status).toBe(200);
    expect(renamed.body.bot.modelSelection.effort).toBe("medium");
  });

  // This fixture pins a single unknown driver, so no instance here ever
  // resolves: these cover the gate's pass-through and the store's replace
  // semantics, NOT the comparison against a live engine's declared list.
  // That branch has no coverage at this layer, and manufacturing a live
  // instance in this fixture would cost it its no-probe determinism.
  it("round-trips an effort level and clears it when the key is dropped", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const selection = { instanceId: "ghost", model: "ghost-1" };

    const set = await api("PATCH", `/api/bots/${bot.id}`, {
      modelSelection: { ...selection, effort: "high" },
    });
    expect(set.status).toBe(200);
    expect(set.body.bot.modelSelection.effort).toBe("high");

    const reread = (await api("GET", "/api/bots")).body.bots.find((b: { id: string }) => b.id === bot.id);
    expect(reread.modelSelection.effort).toBe("high");

    // The panel's "Default" button spreads the selection with effort:
    // undefined, and JSON.stringify drops the key — so clearing reaches the
    // server as a modelSelection carrying no effort at all.
    const cleared = await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: selection });
    expect(cleared.status).toBe(200);

    const after = (await api("GET", "/api/bots")).body.bots.find((b: { id: string }) => b.id === bot.id);
    expect(after.modelSelection).toEqual(selection);
    expect(after.modelSelection.effort).toBeUndefined();
  });

  it("grants Auto on this computer only through the warning acknowledgement", async () => {
    const created = await api("POST", "/api/bots");
    const bot = created.body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: true })).body.bot.autoApprove).toBe(
      true,
    );

    // The important half: a PATCH that omits acknowledgeLocalAuto is
    // refused, so the dialog can't be skipped by accident. It proves
    // nothing about a bot, which can just send the flag itself.
    const blind = await api("PATCH", `/api/bots/${bot.id}`, { computer: "local" });
    expect(blind.status).toBe(400);
    const oneShot = await api("PATCH", `/api/bots/${bot.id}`, { computer: "local", autoApprove: true });
    expect(oneShot.status).toBe(400);
    const after = (await api("GET", "/api/bots")).body.bots.find((b: { id: string }) => b.id === bot.id);
    expect(after.computer).not.toBe("local");

    // The dialog's acknowledgement grants it, and the flag is not persisted.
    const local = await api("PATCH", `/api/bots/${bot.id}`, { computer: "local", acknowledgeLocalAuto: true });
    expect(local.status).toBe(200);
    expect(local.body.bot).toMatchObject({ computer: "local", autoApprove: true });
    expect(local.body.bot.acknowledgeLocalAuto).toBeUndefined();

    // Once granted, re-asserting auto and unrelated PATCHes need no re-ack.
    const enabled = await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: true });
    expect(enabled.status).toBe(200);
    expect(enabled.body.bot.autoApprove).toBe(true);

    // The other direction needs the warning too: local first, then auto.
    await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: false });
    const autoBlind = await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: true });
    expect(autoBlind.status).toBe(400);
    const autoAcked = await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: true, acknowledgeLocalAuto: true });
    expect(autoAcked.status).toBe(200);

    // Leaving local ends the grant; coming back needs the warning again.
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off" });
    const back = await api("PATCH", `/api/bots/${bot.id}`, { computer: "local" });
    expect(back.status).toBe(400);
    await api("DELETE", `/api/bots/${bot.id}`);
  });

  it("stores only known approval-review modes", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    for (const autoReview of ["off", "shadow", "enforce"]) {
      const response = await api("PATCH", `/api/bots/${bot.id}`, { autoReview });
      expect(response.status).toBe(200);
      expect(response.body.bot.autoReview).toBe(autoReview);
    }
    expect((await api("PATCH", `/api/bots/${bot.id}`, { autoReview: "always" })).status).toBe(400);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { autoReview: true })).status).toBe(400);
    await api("DELETE", `/api/bots/${bot.id}`);
  });

  it("validates approval decisions and reports a request that is no longer open", async () => {
    const { body } = await api("GET", "/api/bots");
    const bot = body.bots[0];

    const invalid = await api("POST", `/api/bots/${bot.id}/respond`, {
      requestId: "gone",
      behavior: "approve-everything",
    });
    expect(invalid.status).toBe(400);

    const unavailable = await api("POST", `/api/bots/${bot.id}/respond`, {
      requestId: "gone",
      behavior: "allow",
    });
    expect(unavailable.status).toBe(200);
    expect(unavailable.body).toEqual({ ok: true, outcome: "unavailable" });

    const reread = (await api("GET", "/api/bots")).body.bots.find((candidate: { id: string }) => candidate.id === bot.id);
    expect(reread.messages.at(-1).tool).toMatchObject({ ok: false });
    expect(reread.messages.at(-1).tool.name).toContain("request is no longer open");
  });

  it("answers a room approval whose turn is already over instead of stranding the room", async () => {
    // busyBotId lives in memory only, so a card that outlives its turn (or the
    // process) has no speaker. The room must still be answerable: a pending
    // approval takes over the composer, so a dead end locks the room for good.
    const answered = await api("POST", "/api/threads/test-stranded-room-thread/respond", {
      requestId: "stranded-request",
      behavior: "allow",
    });
    expect(answered.status).toBe(200);
    expect(answered.body).toEqual({ ok: true, outcome: "unavailable" });

    const room = (await api("GET", "/api/bots")).body.groups.find(
      (group: { id: string }) => group.id === "test-stranded-room",
    );
    const card = room.messages.find((message: { id: string }) => message.id === "stranded-card").card;
    expect(card.dismissed).toBe(true);
    expect(card.answered).toBe("unavailable");

    // a room with nothing pending still reports that plainly
    const nothing = await api("POST", "/api/threads/test-pinned-room-thread/respond", {
      requestId: "never-existed",
      behavior: "allow",
    });
    expect(nothing.status).toBe(404);
  });

  it("closes the approvals a cancelled turn can no longer answer", async () => {
    // "Cancel turn" is a button ON the approval card, and a pending approval
    // owns the composer. Stopping the turn without closing its card leaves the
    // room blocked by a question whose asker is already gone.
    const stopped = await api("POST", "/api/groups/test-cancel-room/interrupt");
    expect(stopped.status).toBe(200);

    const room = (await api("GET", "/api/bots")).body.groups.find(
      (group: { id: string }) => group.id === "test-cancel-room",
    );
    const card = room.messages.find((message: { id: string }) => message.id === "cancel-card").card;
    expect(card.dismissed).toBe(true);
    expect(card.answered).toBe("unavailable");
  });

  it("rejects an empty message and explains an unavailable provider", async () => {
    const { body } = await api("GET", "/api/bots");
    const bot = body.bots[0];

    const empty = await api("POST", `/api/bots/${bot.id}/messages`, { text: "   " });
    expect(empty.status).toBe(400);

    // the seeded bot's selection points at the ghost instance — sending a
    // real message must fail loudly, not 202-and-hang
    const send = await api("POST", `/api/bots/${bot.id}/messages`, { text: "hello?" });
    expect(send.status).toBe(409);
    expect(send.body.error).toContain("unavailable");
    // a failed send never landed a user message
    const afterFail = (await api("GET", "/api/bots")).body.bots.find((candidate: { id: string }) => candidate.id === bot.id);
    expect(afterFail.messages.some((m: { role: string }) => m.role === "user")).toBe(false);
  });

  it("refuses to fork a message when the provider is unavailable, without mutating", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const before = bot.messages.length;

    expect((await api("POST", `/api/bots/${bot.id}/messages/nope/edit`, { text: "x" })).status).toBe(404);
    expect((await api("POST", `/api/bots/${bot.id}/messages/nope/edit`, { text: "  " })).status).toBe(400);

    const after = (await api("GET", "/api/bots")).body.bots.find((candidate: { id: string }) => candidate.id === bot.id);
    expect(after.messages.length).toBe(before);
  });

  it("switches the active branch and reports the new leaf", async () => {
    const created = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${created.id}`, { modelSelection: { instanceId: "claudeHappy", model: "claude-fake" } });
    expect((await api("POST", `/api/bots/${created.id}/messages`, { text: "hello" })).status).toBe(202);
    const settled = async () => (await api("GET", "/api/bots")).body.bots.find((candidate: { id: string }) => candidate.id === created.id);
    await expect.poll(async () => { const b = await settled(); return !b.busy && b.messages.length >= 2; }, { timeout: 15_000 }).toBe(true);
    const bot = await settled();
    expect(bot.activeLeafId).toBe(bot.messages.at(-1).id);

    // pointing at the first message descends back to the newest leaf on
    // that (only) branch — a no-op switch, but it exercises the descent
    const res = await api("POST", `/api/bots/${bot.id}/active-branch`, { messageId: bot.messages[0].id });
    expect(res.status).toBe(200);
    expect(res.body.activeLeafId).toBe(bot.messages.at(-1).id);

    const missing = await api("POST", `/api/bots/${bot.id}/active-branch`, { messageId: "nope" });
    expect(missing.status).toBe(404);
  });

  it("refuses a box token the provider rejects, at the point of pasting", async () => {
    // the stub answers 401 for anything but the good token
    const bad = await api("PUT", "/api/config", { box: { token: "box_wrong" } });
    expect(bad.status).toBe(400);
    expect(String(bad.body.error)).toMatch(/rejected/i);
    const after = await api("GET", "/api/config");
    expect(after.body.box).toEqual({ configured: false });
  });

  it("saves config keys write-only and reports booleans", async () => {
    const before = await api("GET", "/api/config");
    expect(before.body.box).toEqual({ configured: false });

    const put = await api("PUT", "/api/config", { box: { token: "box_good" } });
    expect(put.status).toBe(200);
    expect(put.body.box).toEqual({ configured: true });
    expect(JSON.stringify(put.body)).not.toContain("box_good");

    const after = await api("GET", "/api/config");
    expect(after.body.box).toEqual({ configured: true });
    expect(JSON.stringify(after.body)).not.toContain("box_good");

    const nothing = await api("PUT", "/api/config", {});
    expect(nothing.status).toBe(400);
  });

  it("validates and persists the global room turn timeout", async () => {
    const before = await api("GET", "/api/config");
    expect(before.status).toBe(200);
    expect(before.body.rooms).toEqual({ turnTimeoutMinutes: 1_440 });

    for (const turnTimeoutMinutes of [0, 1.5, 1441, "20", null]) {
      const invalid = await api("PUT", "/api/config", { rooms: { turnTimeoutMinutes } });
      expect(invalid.status).toBe(400);
      expect(invalid.body.error).toContain("rooms.turnTimeoutMinutes");
    }

    const saved = await api("PUT", "/api/config", { rooms: { turnTimeoutMinutes: 20 } });
    expect(saved.status).toBe(200);
    expect(saved.body.rooms).toEqual({ turnTimeoutMinutes: 20 });

    const after = await api("GET", "/api/config");
    expect(after.body.rooms).toEqual({ turnTimeoutMinutes: 20 });

    const disk = JSON.parse(readFileSync(join(home, ".orbit", "config.json"), "utf8"));
    expect(disk.rooms).toEqual({ turnTimeoutMinutes: 20 });

    await api("PUT", "/api/config", { rooms: { turnTimeoutMinutes: 1_440 } });
  });

  it("keeps shared Local VM mode by default and saves per-bot mode when enabled", async () => {
    const before = await api("GET", "/api/config");
    expect(before.body.localVm).toEqual({ mode: "shared", maxInstances: 2 });

    const saved = await api("PATCH", "/api/config", {
      localVm: { mode: "per-bot", maxInstances: 3 },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.localVm).toEqual({ mode: "per-bot", maxInstances: 3 });

    const disk = JSON.parse(readFileSync(join(home, ".orbit", "config.json"), "utf8"));
    expect(disk.localVm).toEqual({ mode: "per-bot", maxInstances: 3 });
    await api("PATCH", "/api/config", { localVm: { mode: "shared", maxInstances: 2 } });
  });

  it("keeps an active turn alive when only the room timeout changes", async () => {
    const created = await api("POST", "/api/bots", {});
    const botId = created.body.bot.id;
    const room = (await api("POST", "/api/groups", {
      name: "Room timeout capture",
      memberIds: [botId],
    })).body.group;
    const ready = await api("PATCH", `/api/groups/${room.id}/setup`, { action: "skip" });
    expect(ready.status).toBe(200);
    try {
      const selected = await api("PATCH", `/api/bots/${botId}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      });
      expect(selected.status).toBe(200);

      rmSync(fakeClaudeDump, { force: true });
      const sent = await api("POST", `/api/groups/${room.id}/messages`, { text: "stay active" });
      expect(sent.status).toBe(202);
      await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 5_000 }).toBe(true);

      const before = (await api("GET", "/api/bots")).body;
      expect(before.bots.find((bot: { id: string }) => bot.id === botId)?.busy).toBe(false);
      expect(before.groups.find((group: { id: string }) => group.id === room.id)).toMatchObject({ working: true, busyBotId: botId });

      const saved = await api("PUT", "/api/config", { rooms: { turnTimeoutMinutes: 20 } });
      expect(saved.status).toBe(200);

      const after = (await api("GET", "/api/bots")).body;
      expect(after.bots.find((bot: { id: string }) => bot.id === botId)?.busy).toBe(false);
      const activeRoom = after.groups.find((group: { id: string }) => group.id === room.id);
      expect(activeRoom).toMatchObject({ working: true, busyBotId: botId });
      expect(activeRoom.messages.some((message: { tool?: { name?: string } }) =>
        message.tool?.name?.includes("provider settings changed"),
      )).toBe(false);
    } finally {
      await api("POST", `/api/groups/${room.id}/interrupt`);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots")).body;
        return {
          botBusy: state.bots.find((bot: { id: string }) => bot.id === botId)?.busy,
          roomBusyBotId: state.groups.find((group: { id: string }) => group.id === room.id)?.busyBotId,
        };
      }, { timeout: 5_000 }).toEqual({ botBusy: false, roomBusyBotId: null });
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${botId}`);
      await api("PUT", "/api/config", { rooms: { turnTimeoutMinutes: 5 } });
    }
  });

  it("tracks and interrupts the whole queued channel turn", async () => {
    const first = (await api("POST", "/api/bots", {})).body.bot;
    const second = (await api("POST", "/api/bots", {})).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Queued channel turn",
      memberIds: [first.id, second.id],
      setup: { bulletin: "", defaultResponder: { kind: "everyone" } },
    })).body.group;
    try {
      for (const bot of [first, second]) {
        const selected = await api("PATCH", `/api/bots/${bot.id}`, {
          modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
        });
        expect(selected.status).toBe(200);
      }

      const sent = await api("POST", `/api/groups/${room.id}/messages`, {
        text: "both bots should answer",
        threadId: room.threadId,
      });
      expect(sent.status).toBe(202);

      // The operation is registered before any awaited provider setup. Polling
      // and structural guards therefore cannot see a false idle window.
      const immediate = (await api("GET", "/api/bots?messages=0")).body;
      expect(immediate.groups.find((group: { id: string }) => group.id === room.id)?.working).toBe(true);
      expect((await api("POST", `/api/groups/${room.id}/tasks`, { title: "Too soon" })).status).toBe(409);
      expect((await api("PATCH", `/api/groups/${room.id}`, { bulletin: "Too soon" })).status).toBe(409);
      const picked = await api("PATCH", `/api/groups/${room.id}`, { defaultResponder: { kind: "mentions" } });
      expect(picked.status).toBe(200);
      expect(picked.body.group.defaultResponder).toEqual({ kind: "mentions" });

      const interrupted = await api("POST", `/api/groups/${room.id}/interrupt`, {
        threadId: room.threadId,
      });
      expect(interrupted.status).toBe(200);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        const currentRoom = state.groups.find((group: { id: string }) => group.id === room.id);
        return {
          working: currentRoom?.working,
          busyBotId: currentRoom?.busyBotId,
          busyBots: state.bots
            .filter((bot: { id: string; busy: boolean }) =>
              (bot.id === first.id || bot.id === second.id) && bot.busy,
            )
            .map((bot: { id: string }) => bot.id),
        };
      }, { timeout: 5_000 }).toEqual({ working: false, busyBotId: null, busyBots: [] });

      // Cancellation must be durable for the queued remainder, not merely
      // interrupt whichever responder happened to own the process.
      await new Promise((resolve) => setTimeout(resolve, 250));
      const settled = (await api("GET", "/api/bots?messages=0")).body;
      expect(settled.groups.find((group: { id: string }) => group.id === room.id)?.working).toBe(false);
      expect(settled.bots.filter((bot: { id: string; busy: boolean }) =>
        (bot.id === first.id || bot.id === second.id) && bot.busy,
      )).toHaveLength(0);
    } finally {
      await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${first.id}`);
      await api("DELETE", `/api/bots/${second.id}`);
    }
  });

  it("settles matching credential cards across bots when settings saves a key", async () => {
    const bots = await Promise.all(["First", "Second", "Dismissed"].map(async (name) => (await api("POST", "/api/bots", {
      name,
      modelSelection: { instanceId: "claudeHappy", model: "claude-sonnet-5" },
    })).body.bot));
    const host = "api.cron-job.org";
    const settings = "/api/config?secretStorage=external";
    const headers = { authorization: `Bearer ${await harnessToken(BASE)}`, "content-type": "application/json" };
    const requestCard = async (bot: { id: string; threadId: string }, serviceHost = host) => {
      const response = await fetch(`${BASE}/api/internal/request-credential`, {
        method: "POST",
        headers,
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, credentialId: "custom", service: { name: "Cron Key", host: serviceHost } }),
      });
      expect(response.status).toBe(201);
      return z.object({ messageId: z.string() }).parse(await response.json()).messageId;
    };
    const stream = await openSse(`${BASE}/api/events`);
    const prompts = join(home, "happy-prompts.ndjson");
    const countResumes = (outcome: string) => existsSync(prompts)
      ? readFileSync(prompts, "utf8").trim().split("\n").filter((row) => JSON.parse(row).text.includes(`Wink credential update: the user ${outcome} Cron Key.`)).length
      : 0;
    const waitForIdle = () => expect.poll(async () => {
      const current = (await api("GET", "/api/bots?messages=0")).body.bots;
      return bots.every((bot) => current.find((row: { id: string }) => row.id === bot.id)?.busy === false);
    }, { timeout: 10_000 }).toBe(true);
    try {
      await stream.until((frame) => frame.kind === "hello");
      const cards = await Promise.all(bots.map((bot) => requestCard(bot)));
      const other = await requestCard(bots[0], "api.other.example");
      const cardRoute = (index: number, action: string) => api("POST", `/api/bots/${bots[index].id}/secret-cards/${cards[index]}/${action}`, {
        threadId: bots[index].threadId,
      });
      expect((await cardRoute(2, "dismiss")).status).toBe(200);
      await expect.poll(() => countResumes("declined to provide"), { timeout: 10_000 }).toBe(1);

      const saved = { customKeys: { [host]: { name: "Cron Key", header: "authorization", prefix: "Bearer ", key: "test-only-cron-key" } } };
      expect((await api("PUT", settings, saved)).status).toBe(200);
      // The older client still acknowledges its own card after the save.
      expect((await cardRoute(0, "provided")).status).toBe(200);
      expect((await cardRoute(2, "provided")).status).toBe(409);
      for (const messageId of cards.slice(0, 2)) {
        await stream.until((frame) => frame.kind === "message.patch" && frame.message?.id === messageId && frame.message.secret?.provided, 2_000);
      }
      await expect.poll(() => countResumes("securely provided"), { timeout: 10_000 }).toBe(2);
      expect((await api("PUT", settings, saved)).status).toBe(200);
      expect((await cardRoute(0, "resume")).status).toBe(200);
      await waitForIdle();

      const hydrated = (await api("GET", "/api/bots")).body.bots;
      for (const [index, messageId] of cards.entries()) {
        const message = hydrated.find((bot: { id: string }) => bot.id === bots[index].id).messages.find((row: { id: string }) => row.id === messageId);
        expect(message.secret).toMatchObject(index < 2 ? { provided: true, resumed: true } : { dismissed: true, resumed: true });
        expect(message.secret[index < 2 ? "dismissed" : "provided"]).toBeUndefined();
      }
      const unrelated = hydrated.find((bot: { id: string }) => bot.id === bots[0].id).messages.find((row: { id: string }) => row.id === other);
      expect(unrelated.secret.provided).toBeUndefined();
      expect(countResumes("securely provided")).toBe(2);
      expect(countResumes("declined to provide")).toBe(1);
    } finally {
      stream.close();
      await api("PUT", settings, { customKeys: { [host]: null } });
      await waitForIdle();
      for (const bot of bots) await api("DELETE", `/api/bots/${bot.id}`);
    }
  }, 30_000);

  it("settles a re-asked key's open box with one continuation and leaves the retired one", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Twice", modelSelection: { instanceId: "claudeHappy", model: "claude-sonnet-5" } })).body.bot;
    const host = "api.asked-twice.example";
    const settings = "/api/config?secretStorage=external";
    const headers = { authorization: `Bearer ${await harnessToken(BASE)}`, "content-type": "application/json" };
    const prompts = join(home, "happy-prompts.ndjson");
    const countResumes = () => existsSync(prompts)
      ? readFileSync(prompts, "utf8").trim().split("\n").filter((row) => JSON.parse(row).text.includes("Wink credential update: the user securely provided Twice Key.")).length
      : 0;
    try {
      const cards = [];
      for (const header of ["authorization", "x-api-key"]) {
        const response = await fetch(`${BASE}/api/internal/request-credential`, {
          method: "POST",
          headers,
          body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, credentialId: "custom", service: { name: "Twice Key", host, header } }),
        });
        expect(response.status).toBe(201);
        cards.push(z.object({ messageId: z.string() }).parse(await response.json()).messageId);
      }
      expect(cards[0]).not.toBe(cards[1]);
      const saved = { customKeys: { [host]: { name: "Twice Key", header: "authorization", prefix: "Bearer ", key: "test-only-twice-key" } } };
      expect((await api("PUT", settings, saved)).status).toBe(200);
      expect((await api("POST", `/api/bots/${bot.id}/secret-cards/${cards[0]}/provided`, { threadId: bot.threadId })).status).toBe(409);
      expect((await api("POST", `/api/bots/${bot.id}/secret-cards/${cards[1]}/provided`, { threadId: bot.threadId })).status).toBe(200);
      await expect.poll(countResumes, { timeout: 10_000 }).toBe(1);
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((row: { id: string }) => row.id === bot.id)?.busy, { timeout: 10_000 }).toBe(false);
      const messages = (await api("GET", "/api/bots")).body.bots.find((row: { id: string }) => row.id === bot.id).messages;
      const [retired, open] = cards.map((messageId) => messages.find((row: { id: string }) => row.id === messageId).secret);
      expect(retired).toMatchObject({ retired: true });
      expect(retired.provided).toBeUndefined();
      expect(open).toMatchObject({ provided: true, resumed: true });
      expect(countResumes()).toBe(1);
    } finally {
      await api("PUT", settings, { customKeys: { [host]: null } });
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  }, 30_000);

  it("keeps a private key save out of a hosted room's log", async () => {
    const [atlas, juno] = await Promise.all(["Atlas", "Juno"].map(async (name) => (await api("POST", "/api/bots", {
      name,
      modelSelection: { instanceId: "claudeHappy", model: "claude-sonnet-5" },
    })).body.bot));
    const room = (await api("POST", "/api/groups", { name: "Hosted key room", memberIds: [juno.id], hosted: true })).body.group;
    const hosts = ["api.private-save.example", "api.room-save.example"];
    const settings = "/api/config?secretStorage=external";
    const headers = { authorization: `Bearer ${await harnessToken(BASE)}`, "content-type": "application/json" };
    const requestCard = async (bot: { id: string }, threadId: string, name: string, host: string) => {
      const response = await fetch(`${BASE}/api/internal/request-credential`, {
        method: "POST",
        headers,
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: threadId, credentialId: "custom", service: { name, host } }),
      });
      expect(response.status).toBe(201);
      return z.object({ messageId: z.string() }).parse(await response.json()).messageId;
    };
    const save = (host: string) => api("PUT", settings, { customKeys: { [host]: { name: "Room Key", header: "authorization", prefix: "Bearer ", key: "test-only-room-key" } } });
    const prompts = join(home, "happy-prompts.ndjson");
    const countResumes = (label: string) => existsSync(prompts)
      ? readFileSync(prompts, "utf8").trim().split("\n").filter((row) => JSON.parse(row).text.includes(`Wink credential update: the user securely provided ${label}.`)).length
      : 0;
    const roomLog = () => {
      const db = new DatabaseSync(join(home, ".orbit", "rooms.db"), { readOnly: true });
      try {
        return db.prepare("SELECT text FROM log WHERE room_id = ?").all(room.hosted.roomId).map((row) => row.text);
      } finally {
        db.close();
      }
    };
    const roomCard = async (messageId: string) => (await api("GET", "/api/bots")).body.groups
      .find((group: { id: string }) => group.id === room.id).messages.find((row: { id: string }) => row.id === messageId);
    const waitForIdle = () => expect.poll(async () => {
      const state = (await api("GET", "/api/bots?messages=0")).body;
      return [atlas, juno].every((bot) => state.bots.find((row: { id: string }) => row.id === bot.id)?.busy === false) &&
        !state.groups.find((group: { id: string }) => group.id === room.id)?.working;
    }, { timeout: 10_000 }).toBe(true);
    try {
      expect(room.hosted.roomId).toBeTruthy();
      const quiet = await requestCard(juno, room.threadId, "Juno Key", hosts[0]);
      const privateCard = await requestCard(atlas, atlas.threadId, "Atlas Key", hosts[0]);
      expect((await save(hosts[0])).status).toBe(200);
      expect((await api("POST", `/api/bots/${atlas.id}/secret-cards/${privateCard}/provided`, { threadId: atlas.threadId })).status).toBe(200);
      await expect.poll(() => countResumes("Atlas Key"), { timeout: 10_000 }).toBe(1);
      await expect.poll(async () => (await roomCard(quiet))?.secret?.provided, { timeout: 10_000 }).toBe(true);
      await waitForIdle();
      expect(countResumes("Atlas Key")).toBe(1);
      expect(countResumes("Juno Key")).toBe(0);
      expect(roomLog()).toEqual([]);

      // A save from the room's own card still continues the room.
      const own = await requestCard(juno, room.threadId, "Room Card Key", hosts[1]);
      expect((await save(hosts[1])).status).toBe(200);
      expect((await api("POST", `/api/bots/${juno.id}/secret-cards/${own}/provided`, { threadId: room.threadId })).status).toBe(200);
      await expect.poll(() => countResumes("Room Card Key"), { timeout: 10_000 }).toBe(1);
      await waitForIdle();
      expect(roomLog()).toHaveLength(1);
      expect(countResumes("Juno Key")).toBe(0);
    } finally {
      await api("PUT", settings, { customKeys: Object.fromEntries(hosts.map((host) => [host, null])) });
      await waitForIdle();
      await api("DELETE", `/api/groups/${room.id}`);
      for (const bot of [atlas, juno]) await api("DELETE", `/api/bots/${bot.id}`);
    }
  }, 30_000);

  it("starts one room continuation for a re-asked key however many views acknowledge it", async () => {
    const juno = (await api("POST", "/api/bots", { name: "Juno", modelSelection: { instanceId: "claudeHappy", model: "claude-sonnet-5" } })).body.bot;
    const room = (await api("POST", "/api/groups", { name: "Sibling key room", memberIds: [juno.id], hosted: true })).body.group;
    const host = "api.room-sibling.example";
    const settings = "/api/config?secretStorage=external";
    const headers = { authorization: `Bearer ${await harnessToken(BASE)}`, "content-type": "application/json" };
    const prompts = join(home, "happy-prompts.ndjson");
    const countResumes = () => existsSync(prompts)
      ? readFileSync(prompts, "utf8").trim().split("\n").filter((row) => JSON.parse(row).text.includes("Wink credential update: the user securely provided Sibling Key.")).length
      : 0;
    const roomLog = () => {
      const db = new DatabaseSync(join(home, ".orbit", "rooms.db"), { readOnly: true });
      try {
        return db.prepare("SELECT text FROM log WHERE room_id = ?").all(room.hosted.roomId).map((row) => row.text);
      } finally {
        db.close();
      }
    };
    const waitForIdle = () => expect.poll(async () => {
      const state = (await api("GET", "/api/bots?messages=0")).body;
      return state.bots.find((row: { id: string }) => row.id === juno.id)?.busy === false &&
        !state.groups.find((group: { id: string }) => group.id === room.id)?.working;
    }, { timeout: 10_000 }).toBe(true);
    try {
      const cards: string[] = [];
      for (const header of ["authorization", "x-api-key"]) {
        const response = await fetch(`${BASE}/api/internal/request-credential`, {
          method: "POST",
          headers,
          body: JSON.stringify({ fromBotId: juno.id, fromThreadId: room.threadId, credentialId: "custom", service: { name: "Sibling Key", host, header } }),
        });
        expect(response.status).toBe(201);
        cards.push(z.object({ messageId: z.string() }).parse(await response.json()).messageId);
      }
      const saved = { customKeys: { [host]: { name: "Sibling Key", header: "authorization", prefix: "Bearer ", key: "test-only-sibling-key" } } };
      const roomCards = async () => (await api("GET", "/api/bots")).body.groups
        .find((group: { id: string }) => group.id === room.id).messages.filter((row: { id: string }) => cards.includes(row.id));
      // Two owner views each save the key, then each acknowledges the open card.
      expect((await api("PUT", settings, saved)).status).toBe(200);
      expect((await api("PUT", settings, saved)).status).toBe(200);
      await expect.poll(async () => (await roomCards()).map((row: { secret: { provided?: boolean; retired?: boolean } }) => [row.secret.retired, row.secret.provided]), { timeout: 10_000 })
        .toEqual([[true, undefined], [undefined, true]]);
      expect(countResumes()).toBe(0);
      const ack = (messageId: string) => api("POST", `/api/bots/${juno.id}/secret-cards/${messageId}/provided`, { threadId: room.threadId });
      expect((await Promise.all([cards[1], cards[1]].map(ack))).map((response) => response.status)).toEqual([200, 200]);
      await expect.poll(countResumes, { timeout: 10_000 }).toBe(1);
      await waitForIdle();
      expect((await ack(cards[1])).status).toBe(200);
      expect((await ack(cards[0])).status).toBe(409);
      await waitForIdle();
      expect(countResumes()).toBe(1);
      expect(roomLog()).toHaveLength(1);
    } finally {
      await api("PUT", settings, { customKeys: { [host]: null } });
      await waitForIdle();
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${juno.id}`);
    }
  }, 30_000);

  it("settles a key card on an abandoned branch without continuing it", async () => {
    const [atlas, juno] = await Promise.all(["Atlas", "Juno"].map(async (name) => (await api("POST", "/api/bots", {
      name,
      modelSelection: { instanceId: "claudeHappy", model: "claude-sonnet-5" },
    })).body.bot));
    const host = "api.abandoned-branch.example";
    const settings = "/api/config?secretStorage=external";
    const headers = { authorization: `Bearer ${await harnessToken(BASE)}`, "content-type": "application/json" };
    const requestCard = async (bot: { id: string; threadId: string }, name: string) => {
      const response = await fetch(`${BASE}/api/internal/request-credential`, {
        method: "POST",
        headers,
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, credentialId: "custom", service: { name, host } }),
      });
      expect(response.status).toBe(201);
      return z.object({ messageId: z.string() }).parse(await response.json()).messageId;
    };
    const prompts = join(home, "happy-prompts.ndjson");
    const countResumes = (label: string) => existsSync(prompts)
      ? readFileSync(prompts, "utf8").trim().split("\n").filter((row) => JSON.parse(row).text.includes(`Wink credential update: the user securely provided ${label}.`)).length
      : 0;
    const current = async (id: string) => (await api("GET", "/api/bots")).body.bots.find((row: { id: string }) => row.id === id);
    const waitForIdle = () => expect.poll(async () => {
      const current = (await api("GET", "/api/bots?messages=0")).body.bots;
      return [atlas, juno].every((bot) => current.find((row: { id: string }) => row.id === bot.id)?.busy === false);
    }, { timeout: 10_000 }).toBe(true);
    try {
      expect((await api("POST", `/api/bots/${juno.id}/messages`, { text: "use the service plan" })).status).toBe(202);
      await waitForIdle();
      const original = (await current(juno.id)).messages.find((row: { text?: string }) => row.text === "use the service plan");
      const card = await requestCard(juno, "Abandoned Key");
      expect((await api("POST", `/api/bots/${juno.id}/messages/${original.id}/edit`, { text: "use the plan with no service" })).status).toBe(202);
      await waitForIdle();
      const before = await current(juno.id);
      const byId = new Map<string, { parentId?: string }>(before.messages.map((row: { id: string; parentId?: string }) => [row.id, row]));
      const path: string[] = [];
      for (let id: string | undefined = before.activeLeafId; id; id = byId.get(id)?.parentId) path.push(id);
      expect(path).not.toContain(card);

      const saving = await requestCard(atlas, "Saving Key");
      expect((await api("PUT", settings, { customKeys: { [host]: { name: "Saving Key", header: "authorization", prefix: "Bearer ", key: "test-only-branch-key" } } })).status).toBe(200);
      expect((await api("POST", `/api/bots/${atlas.id}/secret-cards/${saving}/provided`, { threadId: atlas.threadId })).status).toBe(200);
      await expect.poll(() => countResumes("Saving Key"), { timeout: 10_000 }).toBe(1);
      await expect.poll(async () => (await current(juno.id)).messages.find((row: { id: string }) => row.id === card)?.secret?.provided, { timeout: 10_000 }).toBe(true);
      await waitForIdle();
      expect(countResumes("Abandoned Key")).toBe(0);
      expect((await current(juno.id)).activeLeafId).toBe(before.activeLeafId);
    } finally {
      await api("PUT", settings, { customKeys: { [host]: null } });
      await waitForIdle();
      for (const bot of [atlas, juno]) await api("DELETE", `/api/bots/${bot.id}`);
    }
  }, 30_000);

  it("posts a repeat key ask as a fresh box at the bottom and retires the open one above", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Again", modelSelection: { instanceId: "claudeHappy", model: "claude-sonnet-5" } })).body.bot;
    const headers = { authorization: `Bearer ${await harnessToken(BASE)}`, "content-type": "application/json" };
    const ask = async () => {
      const response = await fetch(`${BASE}/api/internal/request-credential`, {
        method: "POST",
        headers,
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, credentialId: "anthropicApiKey" }),
      });
      return { status: response.status, messageId: z.object({ messageId: z.string() }).parse(await response.json()).messageId };
    };
    const current = async () => (await api("GET", "/api/bots")).body.bots.find((row: { id: string }) => row.id === bot.id);
    try {
      const first = await ask();
      expect(first.status).toBe(201);
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "keep going" })).status).toBe(202);
      await expect.poll(async () => (await current())?.busy, { timeout: 10_000 }).toBe(false);
      expect((await current()).activeLeafId).not.toBe(first.messageId);

      const again = await ask();
      expect(again).toEqual({ status: 201, messageId: expect.not.stringMatching(first.messageId) });
      const after = await current();
      expect(after.activeLeafId).toBe(again.messageId);
      const cards = after.messages.filter((row: { kind: string }) => row.kind === "secret");
      expect(cards.find((row: { id: string }) => row.id === first.messageId).secret.retired).toBe(true);
      expect(cards.filter((row: { secret: { retired?: boolean } }) => !row.secret.retired).map((row: { id: string }) => row.id)).toEqual([again.messageId]);
      expect((await api("POST", `/api/bots/${bot.id}/secret-cards/${first.messageId}/dismiss`, { threadId: bot.threadId })).status).toBe(409);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("keeps one open Gemini box when a call and the bot both ask for the key", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Caller" })).body.bot;
    const headers = { authorization: `Bearer ${await harnessToken(BASE)}`, "content-type": "application/json" };
    const call = async () => {
      const response = await api("POST", `/api/bots/${bot.id}/call/token`, {});
      expect(response.status).toBe(409);
      return response.body.cardId;
    };
    const open = async () => (await api("GET", "/api/bots")).body.bots.find((row: { id: string }) => row.id === bot.id).messages
      .filter((row: { secret?: { target: string; retired?: boolean; provided?: boolean; dismissed?: boolean } }) =>
        row.secret?.target === "geminiApiKey" && !row.secret.retired && !row.secret.provided && !row.secret.dismissed)
      .map((row: { id: string }) => row.id);
    try {
      const first = await call();
      expect(await call()).toBe(first);
      expect(await open()).toEqual([first]);
      const asked = await fetch(`${BASE}/api/internal/request-credential`, {
        method: "POST",
        headers,
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, credentialId: "geminiApiKey" }),
      });
      expect(asked.status).toBe(201);
      const box = z.object({ messageId: z.string() }).parse(await asked.json()).messageId;
      expect(await open()).toEqual([box]);
      expect(await call()).toBe(box);
      expect(await open()).toEqual([box]);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("does not post a custom credential card when its host already has a key", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    const host = "api.already-saved.example";
    const settings = "/api/config?secretStorage=external";
    try {
      expect((await api("PUT", settings, { customKeys: { [host]: { name: "Saved Key", header: "x-api-key", prefix: "", key: "test-only-key" } } })).status).toBe(200);
      const response = await fetch(`${BASE}/api/internal/request-credential`, {
        method: "POST",
        headers: { authorization: `Bearer ${await harnessToken(BASE)}`, "content-type": "application/json" },
        body: JSON.stringify({ fromBotId: bot.id, credentialId: "custom", service: { name: "Different label", host } }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ alreadyConfigured: true, label: "Different label" });
      const hydrated = (await api("GET", "/api/bots")).body.bots.find((row: { id: string }) => row.id === bot.id);
      expect(hydrated.messages.some((row: { kind: string }) => row.kind === "secret")).toBe(false);

      const replacing = await fetch(`${BASE}/api/internal/request-credential`, {
        method: "POST",
        headers: { authorization: `Bearer ${await harnessToken(BASE)}`, "content-type": "application/json" },
        body: JSON.stringify({ fromBotId: bot.id, credentialId: "custom", service: { name: "Saved Key", host }, replace: true }),
      });
      expect(replacing.status).toBe(201);
      const replaced = (await api("GET", "/api/bots")).body.bots.find((row: { id: string }) => row.id === bot.id);
      expect(replaced.messages.find((row: { kind: string }) => row.kind === "secret")?.secret).toMatchObject({
        target: `custom:${host}`,
        replace: true,
        service: { name: "Saved Key", host, header: "x-api-key", prefix: "" },
      });
    } finally {
      await api("PUT", settings, { customKeys: { [host]: null } });
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("takes a second key save while the first one settles its cards", async () => {
    const hosts = ["api.first-save.example", "api.second-save.example"];
    const settings = "/api/config?secretStorage=external";
    try {
      const saves = await Promise.all(hosts.map((host) => api("PUT", settings, {
        customKeys: { [host]: { name: "Saved Key", header: "x-api-key", prefix: "", key: "test-only-key" } },
      })));
      expect(saves.map((save) => save.status)).toEqual([200, 200]);
    } finally {
      await api("PUT", settings, { customKeys: Object.fromEntries(hosts.map((host) => [host, null])) });
    }
  });

  it("tracks a channel credential continuation and stops it with the room", async () => {
    const first = (await api("POST", "/api/bots", {})).body.bot;
    const second = (await api("POST", "/api/bots", {})).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Credential continuation",
      memberIds: [first.id, second.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: first.id } },
    })).body.group;
    try {
      for (const bot of [first, second]) {
        const selected = await api("PATCH", `/api/bots/${bot.id}`, {
          modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
        });
        expect(selected.status).toBe(200);
      }

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "start the lead" })).status).toBe(202);
      await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 5_000 }).toBe(true);

      const requested = await fetch(`${BASE}/api/internal/request-credential`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await harnessToken(BASE)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          fromBotId: second.id,
          fromThreadId: room.threadId,
          credentialId: "openaiImageApiKey",
          reason: "needed for the queued task",
        }),
      });
      expect(requested.status).toBe(201);
      const { messageId } = (await requested.json()) as { messageId: string };

      const resumed = await api("POST", `/api/bots/${second.id}/secret-cards/${messageId}/dismiss`, {
        threadId: room.threadId,
      });
      expect(resumed).toEqual({ status: 200, body: { dismissed: true, resumed: true } });

      const queued = (await api("GET", "/api/bots?messages=0")).body;
      expect(queued.groups.find((group: { id: string }) => group.id === room.id)?.working).toBe(true);
      const deletion = await api("DELETE", `/api/groups/${room.id}`);
      expect(deletion.status).toBe(409);
      expect(deletion.body.error).toMatch(/working/i);

      expect((await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId })).status).toBe(200);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return {
          working: state.groups.find((group: { id: string }) => group.id === room.id)?.working,
          secondBusy: Boolean(state.bots.find((bot: { id: string }) => bot.id === second.id)?.busy),
        };
      }, { timeout: 5_000 }).toEqual({ working: false, secondBusy: false });

      // The continuation may already work beside the lead. The stop ends the last process started, and no other follows.
      const last = () => (JSON.parse(readFileSync(fakeClaudeDump, "utf8")) as { pid: number }).pid;
      await expect.poll(() => {
        const pid = last();
        try { process.kill(pid, 0); return "running"; } catch { return "gone"; }
      }, { timeout: 5_000 }).toBe("gone");
      const stopped = last();
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(last()).toBe(stopped);
    } finally {
      await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return state.groups.find((group: { id: string }) => group.id === room.id)?.working;
      }, { timeout: 5_000 }).toBe(false);
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${first.id}`);
      await api("DELETE", `/api/bots/${second.id}`);
    }
  });

  it("lets room members ask and delegate while rejecting non-members", async () => {
    const configPath = join(home, ".orbit", "config.json");
    const originalConfig = readFileSync(configPath, "utf8");
    const finishGate = join(home, "room-caller-finish");
    const callerCli = join(home, "room-caller.mjs");
    const source = (await api("POST", "/api/bots", {})).body.bot;
    const target = (await api("POST", "/api/bots", {})).body.bot;
    const outsider = (await api("POST", "/api/bots", {})).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Peer tools room",
      memberIds: [source.id, target.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: source.id } },
    })).body.group;
    try {
      writeFileSync(callerCli, `#!/usr/bin/env node
        import { existsSync } from "node:fs";
        import { pathToFileURL } from "node:url";
        const write = process.stdout.write.bind(process.stdout);
        process.stdout.write = (chunk, ...args) => {
          if (String(chunk).includes('"type":"result"') && !existsSync(${JSON.stringify(finishGate)})) {
            const timer = setInterval(() => {
              if (!existsSync(${JSON.stringify(finishGate)})) return;
              clearInterval(timer);
              write(chunk, ...args);
            }, 10);
            return true;
          }
          return write(chunk, ...args);
        };
        process.env.FAKE_CLAUDE_MODE = "happy";
        await import(pathToFileURL(${JSON.stringify(FAKE_CLAUDE_CLI)}).href);
      `, { mode: 0o755 });
      const config = JSON.parse(originalConfig);
      config.instances.roomCaller = { driver: "claudeAgent", config: { cli: callerCli } };
      writeFileSync(configPath, JSON.stringify(config));
      expect((await api("PUT", "/api/config", { xai: { key: "" } })).status).toBe(200);
      expect((await api("PATCH", `/api/bots/${source.id}`, {
        name: "Room source",
        modelSelection: { instanceId: "roomCaller", model: "claude-sonnet-5" },
      })).status).toBe(200);
      expect((await api("PATCH", `/api/bots/${target.id}`, {
        name: "Room target",
        modelSelection: { instanceId: "claudeHappy", model: "claude-sonnet-5" },
      })).status).toBe(200);

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "open the peer tools" })).status).toBe(202);
      await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 5_000 }).toBe(true);
      const dump = z.object({
        mcpConfig: z.object({
          mcpServers: z.object({
            agents: z.object({ env: z.object({ OMB_COMMS_TOKEN: z.string() }) }),
          }),
        }),
      }).parse(JSON.parse(readFileSync(fakeClaudeDump, "utf8")));
      const token = dump.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
      type InternalBody = {
        fromBotId: string;
        fromThreadId: string;
        toBotId: string;
        message: string;
        reason?: string;
      };
      const internalResponse = z.object({
        text: z.string().optional(),
        queued: z.boolean().optional(),
        taskId: z.string().optional(),
        status: z.string().optional(),
        result: z.string().optional(),
        sameTurn: z.boolean().optional(),
        error: z.string().optional(),
      });
      const internal = async (method: string, path: string, body?: InternalBody, bearer = token) => {
        const headers = new Headers({ authorization: `Bearer ${bearer}` });
        if (body) headers.set("content-type", "application/json");
        const response = await fetch(`${BASE}${path}`, {
          method,
          headers,
          body: body ? JSON.stringify(body) : undefined,
        });
        return { status: response.status, body: internalResponse.parse(await response.json()) };
      };

      expect((await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId })).status).toBe(200);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return {
          working: state.groups.find((group: { id: string }) => group.id === room.id)?.working,
          busy: state.bots.find((bot: { id: string }) => bot.id === source.id)?.busy,
        };
      }, { timeout: 5_000 }).toEqual({ working: false, busy: false });

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "open the peer tools" })).status).toBe(202);
      await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 5_000 }).toBe(true);

      const taskUpdate = await fetch(`${BASE}/api/internal/task-state`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          fromBotId: source.id,
          fromThreadId: room.threadId,
          goal: "Finish the room release",
          next_action: "Verify the room handoff",
        }),
      });
      expect(taskUpdate.status).toBe(200);
      expect(storedTaskPacket(room.threadId)).toMatchObject({
        botId: source.id,
        threadId: room.threadId,
        goal: "Finish the room release",
        nextAction: "Verify the room handoff",
      });

      const asked = await internal("POST", "/api/internal/ask-bot", {
        fromBotId: source.id,
        fromThreadId: room.threadId,
        toBotId: target.id,
        message: "reply from the room",
      });
      expect(asked.status).toBe(200);
      expect(asked.body.text).toContain("hello from fake claude");

      const delegated = await internal("POST", "/api/internal/delegate-bot", {
        fromBotId: source.id,
        fromThreadId: room.threadId,
        toBotId: target.id,
        message: "finish the room follow-up",
        reason: "room handoff",
      });
      expect(delegated).toMatchObject({ status: 200, body: { queued: true } });
      const taskId = String(delegated.body.taskId);
      const checked = await internal(
        "GET",
        `/api/internal/delegations/${taskId}?fromBotId=${source.id}&fromThreadId=${room.threadId}`,
      );
      expect(checked).toMatchObject({ status: 200, body: { status: "queued" } });

      const outsiderPath = `/api/internal/delegations/${taskId}?fromBotId=${outsider.id}&fromThreadId=${room.threadId}`;
      expect(await internal("GET", outsiderPath)).toEqual({ status: 403, body: { error: "source conversation does not belong to sender" } });
      expect(await internal("GET", `/api/internal/delegations/${taskId}`)).toMatchObject({ status: 200, body: { status: "queued" } });
      expect((await api("PATCH", `/api/bots/${outsider.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${outsider.id}/messages`, { text: "check the room task" })).status).toBe(202);
      await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 5_000 }).toBe(true);
      const outsiderToken = JSON.parse(readFileSync(fakeClaudeDump, "utf8")).mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
      expect((await api("POST", `/api/bots/${outsider.id}/interrupt`)).status).toBe(200);
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots
        .find((bot: { id: string }) => bot.id === outsider.id)?.busy, { timeout: 5_000 }).toBe(false);
      expect(await internal("GET", outsiderPath, undefined, outsiderToken)).toMatchObject({ status: 403 });

      expect((await api("PATCH", `/api/bots/${source.id}`, {
        modelSelection: { instanceId: "claudeHappy", model: "claude-sonnet-5" },
      })).status).toBe(200);
      const delegationPath = `/api/internal/delegations/${taskId}?fromBotId=${source.id}&fromThreadId=${room.threadId}`;
      // queued by the source's own turn, so a wait answers at once
      expect(await internal("GET", `${delegationPath}&wait_ms=10000`)).toMatchObject({
        status: 200,
        body: { status: "queued", sameTurn: true },
      });
      writeFileSync(finishGate, "");
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "settle the room handoff" })).status).toBe(202);
      await expect.poll(async () => (await internal("GET", delegationPath)).body.status, { timeout: 10_000 }).not.toBe("queued");
      const finished = await internal("GET", `${delegationPath}&wait_ms=10000`);
      expect(finished.status).toBe(200);
      expect(finished.body.status).toBe("done");
      // the room turn can fold the reply in first, then the poll gets the read receipt
      expect(finished.body.result).toMatch(/hello from fake claude|^already in your context$/);
    } finally {
      const state = (await api("GET", "/api/bots?messages=0")).body;
      const ownedGroups = state.groups.filter((group: { memberIds: string[] }) =>
        group.memberIds.some((id) => id === source.id || id === target.id || id === outsider.id),
      );
      for (const group of ownedGroups) {
        await api("POST", `/api/groups/${group.id}/interrupt`, { threadId: group.threadId });
        await api("DELETE", `/api/groups/${group.id}`);
      }
      await api("DELETE", `/api/bots/${source.id}`);
      await api("DELETE", `/api/bots/${target.id}`);
      await api("DELETE", `/api/bots/${outsider.id}`);
      writeFileSync(configPath, originalConfig);
      await api("PUT", "/api/config", { xai: { key: "" } });
    }
  }, 30_000);

  it("keeps chat-created routines inert until their durable card is confirmed, also for the person's own words", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    let routineId = "";
    let orphanRoutineId = "";
    let legacyRoutineId = "";
    let scratchRoomId = "";
    try {
      const selected = await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      });
      expect(selected.status).toBe(200);

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "prepare a routine" })).status).toBe(202);
      await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 5_000 }).toBe(true);
      const dump = JSON.parse(readFileSync(fakeClaudeDump, "utf8"));
      const token = dump.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
      expect(token).toMatch(/^[a-f0-9]{48}$/);
      const internalHeaders = {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      };

      const before = await fetch(
        `${BASE}/api/internal/routines?fromBotId=${encodeURIComponent(bot.id)}&fromThreadId=${encodeURIComponent(bot.threadId)}`,
        { headers: internalHeaders },
      );
      expect(before.status).toBe(200);
      expect(z.object({ routines: z.array(z.unknown()) }).parse(await before.json()).routines).toEqual([]);

      const unavailableCloud = await fetch(`${BASE}/api/internal/routine-requests`, {
        method: "POST",
        headers: internalHeaders,
        body: JSON.stringify({
          fromBotId: bot.id,
          fromThreadId: bot.threadId,
          action: "create",
          routine: {
            name: "Cloud brief",
            instructions: "Summarize today's priorities in the Cloud VM.",
            schedule: { type: "weekly", time: "09:00", weekdays: ["monday"] },
            runOn: "cloud",
          },
        }),
      });
      expect(unavailableCloud.status).toBe(409);
      expect(await unavailableCloud.json()).toMatchObject({
        error: expect.stringMatching(/Box API key|Cloud VM runner/i),
      });

      const proposed = await fetch(`${BASE}/api/internal/routine-requests`, {
        method: "POST",
        headers: internalHeaders,
        body: JSON.stringify({
          fromBotId: bot.id,
          fromThreadId: bot.threadId,
          action: "create",
          routine: {
            name: "Weekday brief",
            instructions: "Summarize the priorities for today.",
            schedule: {
              type: "weekly",
              time: "09:00",
              weekdays: ["monday", "tuesday", "wednesday", "thursday", "friday"],
            },
            runOn: "maus",
            durationMinutes: 30,
          },
        }),
      });
      expect(proposed.status).toBe(201);
      const proposal = z.object({ requestId: z.string(), applied: z.boolean().optional() }).passthrough().parse(await proposed.json());
      expect(proposal.applied).toBeUndefined();

      const stillInert = await api("GET", "/api/routines");
      expect(stillInert.body.routines.filter((routine: { botId: string }) => routine.botId === bot.id)).toEqual([]);
      const state = (await api("GET", "/api/bots")).body;
      const card = state.bots
        .find((candidate: { id: string }) => candidate.id === bot.id)
        ?.messages.find((message: { card?: { requestId?: string } }) => message.card?.requestId === proposal.requestId);
      expect(card?.card).toMatchObject({
        tool: "schedule_routine",
        routineRequest: { botId: bot.id, threadId: bot.threadId },
      });
      expect(card?.card.answered).toBeUndefined();

      const confirmed = await api("POST", `/api/threads/${bot.threadId}/respond`, {
        requestId: proposal.requestId,
        behavior: "allow",
      });
      expect(confirmed).toMatchObject({ status: 200, body: { outcome: "allowed-once", routineAction: "create" } });
      routineId = confirmed.body.resultId;
      await expect.poll(async () => {
        const decisions = readDecisions(join(home, ".orbit"), Number.MAX_SAFE_INTEGER);
        return decisions
          .filter((decision: { requestId?: string }) => decision.requestId === proposal.requestId)
          .map((decision: { decision: string; source: string }) => `${decision.decision}:${decision.source}`)
          .sort();
      }).toEqual(["card-shown:routine", "user-approved:user"]);

      const after = await api("GET", "/api/routines");
      const confirmedRoutine = after.body.routines.find((routine: { id: string }) => routine.id === routineId);
      expect(confirmedRoutine).toMatchObject({
        botId: bot.id,
        sourceThreadId: bot.threadId,
      });
      const deletion = await fetch(`${BASE}/api/internal/routine-requests`, {
        method: "POST",
        headers: internalHeaders,
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, action: "delete", routineId }),
      });
      expect(deletion.status).toBe(201);
      expect(await deletion.json()).not.toHaveProperty("applied");
      const duplicate = await api("POST", `/api/threads/${bot.threadId}/respond`, {
        requestId: proposal.requestId,
        behavior: "allow",
      });
      expect(duplicate.body.alreadySettled).toBe(true);
      expect((await api("GET", "/api/routines")).body.routines
        .filter((routine: { botId: string }) => routine.botId === bot.id)).toHaveLength(1);
      for (let i = 1; i <= 9; i++) {
        const more = await fetch(`${BASE}/api/internal/routine-requests`, {
          method: "POST",
          headers: internalHeaders,
          body: JSON.stringify({
            fromBotId: bot.id,
            fromThreadId: bot.threadId,
            action: "create",
            routine: { name: `Brief ${i}`, instructions: "Summarize.", schedule: { type: "weekly", time: "09:00", weekdays: ["monday"] }, runOn: "maus", durationMinutes: 30 },
          }),
        });
        expect(more.status).toBe(201);
      }

      // The initial fixture turn is deliberately hung. Once it is stopped,
      // force a deterministic dispatch failure by choosing the configured
      // but unavailable ghost provider. The run fires in this chat, and one source card is
      // appended then patched through queued → running → failed.
      expect((await api("POST", `/api/bots/${bot.id}/interrupt`)).status).toBe(200);
      await expect.poll(async () => {
        const current = (await api("GET", "/api/bots?messages=0")).body.bots
          .find((candidate: { id: string }) => candidate.id === bot.id);
        return Boolean(current?.busy);
      }, { timeout: 5_000 }).toBe(false);
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "ghost", model: "unavailable-fixture" },
      })).status).toBe(200);

      const routineEvents = await openSse(`${BASE}/api/events`);
      try {
        const queued = await api("POST", `/api/routines/${routineId}/run`);
        expect(queued.status).toBe(201);
        const failedNotice = await routineEvents.until(
          (frame) =>
            frame.kind === "notify" &&
            frame.notification?.kind === "routine-failed" &&
            frame.notification?.botId === bot.id,
          5_000,
        );
        expect(failedNotice.notification.threadId).toBe(bot.threadId);

        await expect.poll(async () => {
          const current = (await api("GET", "/api/bots")).body.bots
            .find((candidate: { id: string }) => candidate.id === bot.id);
          return current?.messages.filter(
            (message: { kind?: string; routineRun?: { runId?: string } }) =>
              message.kind === "routine.run" && message.routineRun?.runId === queued.body.run.id,
          ) ?? [];
        }, { timeout: 5_000 }).toHaveLength(1);
        const current = (await api("GET", "/api/bots")).body.bots
          .find((candidate: { id: string }) => candidate.id === bot.id);
        const runCards = current.messages.filter(
          (message: { kind?: string; routineRun?: { runId?: string } }) =>
            message.kind === "routine.run" && message.routineRun?.runId === queued.body.run.id,
        );
        expect(runCards).toHaveLength(1);
        expect(runCards[0].routineRun).toMatchObject({
          runId: queued.body.run.id,
          routineId,
          routineName: "Weekday brief",
          status: "failed",
        });
        expect(runCards[0].routineRun.executionThreadId).toBeUndefined();

        // Reading the source and then marking the failure seen in Routines
        // must not make the original conversation unread again.
        expect((await api("POST", `/api/bots/${bot.id}/read`)).status).toBe(200);
        expect((await api("POST", `/api/routine-runs/${queued.body.run.id}/seen`)).status).toBe(200);
        const afterSeen = (await api("GET", "/api/bots?messages=0")).body.bots
          .find((candidate: { id: string }) => candidate.id === bot.id);
        expect(afterSeen.unread).toBe(false);

        const grounded = await fetch(
          `${BASE}/api/internal/routines?fromBotId=${encodeURIComponent(bot.id)}&fromThreadId=${encodeURIComponent(bot.threadId)}`,
          { headers: internalHeaders },
        );
        const groundedBody = z.object({
          routines: z.array(z.object({
            id: z.string(),
            latestRun: z.object({
              status: z.string(),
              scheduledFor: z.string().nullable(),
              startedAt: z.string().nullable(),
              finishedAt: z.string().nullable(),
              output: z.string().nullable(),
              error: z.string().nullable(),
              executionThreadId: z.string().nullable(),
            }).nullable(),
          }).passthrough()),
        }).parse(await grounded.json());
        expect(groundedBody.routines.find((routine) => routine.id === routineId)?.latestRun).toMatchObject({
          status: "failed",
          startedAt: null,
          finishedAt: expect.any(String),
          error: expect.stringMatching(/provider instance "ghost" is unavailable/i),
          executionThreadId: null,
        });
      } finally {
        routineEvents.close();
      }

      // A deleted source conversation is a safe fallback, not an instruction
      // to recreate its transcript. The run falls back to the bot's chat and
      // fails there, but no lifecycle message is written to the orphan id.
      // One chat per bot means a bot itself can no longer grow a second
      // task — a scratch room the bot belongs to stands in for the
      // disposable source thread.
      const scratchRoom = (await api("POST", "/api/groups", {
        name: "Orphan scope", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } },
      })).body.group;
      scratchRoomId = scratchRoom.id;
      const orphanSource = await api("POST", `/api/groups/${scratchRoomId}/tasks`, { title: "Temporary routine source" });
      expect(orphanSource.status).toBe(201);
      const orphanThreadId = z.object({
        task: z.object({ threadId: z.string() }),
      }).parse(orphanSource.body).task.threadId;
      const roomHeaders = await agentsHeaders(api, fakeClaudeDump, bot.id, orphanThreadId, scratchRoomId);
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "ghost", model: "unavailable-fixture" },
      })).status).toBe(200);
      const orphanProposalResponse = await fetch(`${BASE}/api/internal/routine-requests`, {
        method: "POST",
        headers: roomHeaders,
        body: JSON.stringify({
          fromBotId: bot.id,
          fromThreadId: orphanThreadId,
          action: "create",
          routine: {
            name: "Orphan-safe brief",
            instructions: "Summarize without recreating the deleted source.",
            schedule: { type: "weekly", time: "09:00", weekdays: ["monday"] },
            runOn: "maus",
          },
        }),
      });
      expect(orphanProposalResponse.status).toBe(201);
      const orphanProposal = z.object({ requestId: z.string(), applied: z.boolean().optional() }).parse(await orphanProposalResponse.json());
      expect(orphanProposal.applied).toBeUndefined();
      expect((await api("GET", "/api/routines")).body.routines.some((routine: { name: string }) => routine.name === "Orphan-safe brief")).toBe(false);
      const orphanConfirmed = await api("POST", `/api/threads/${orphanThreadId}/respond`, {
        requestId: orphanProposal.requestId,
        behavior: "allow",
      });
      expect(orphanConfirmed.status).toBe(200);
      orphanRoutineId = orphanConfirmed.body.resultId;
      expect((await api("DELETE", `/api/groups/${scratchRoomId}/tasks/${orphanThreadId}`)).status).toBe(200);
      expect(storedMessageCount(orphanThreadId)).toBe(0);

      const orphanRun = await api("POST", `/api/routines/${orphanRoutineId}/run`);
      expect(orphanRun.status).toBe(201);
      await expect.poll(async () => {
        const runs = (await api("GET", "/api/routines")).body.runs;
        return runs.find((run: { id: string }) => run.id === orphanRun.body.run.id)?.status;
      }, { timeout: 5_000 }).toBe("failed");
      expect(storedMessageCount(orphanThreadId)).toBe(0);

      // Calendar-created routines may predate chat-card redaction. Listing
      // them to a model must redact the whole prompt before returning its
      // bounded preview, and tell the model when that preview is incomplete.
      const fakeSecret = `Bearer ${"a".repeat(24)}`;
      const fakeNameSecret = `sk-proj-${"b".repeat(24)}`;
      const legacy = await api("POST", "/api/routines", {
        name: `Legacy ${fakeNameSecret}`,
        prompt: `${fakeSecret}\n${"Review the archive. ".repeat(180)}`,
        botId: bot.id,
        runOn: "maus",
        enabled: false,
        schedule: { type: "daily", time: "10:00", weekdays: [1] },
      });
      legacyRoutineId = legacy.body.routine.id;
      const listed = await fetch(
        `${BASE}/api/internal/routines?fromBotId=${encodeURIComponent(bot.id)}&fromThreadId=${encodeURIComponent(bot.threadId)}`,
        { headers: internalHeaders },
      );
      expect(listed.status).toBe(200);
      const listedBody = z.object({
        routines: z.array(z.object({
          id: z.string(),
          instructions: z.string(),
          instructionsTruncated: z.boolean(),
        }).passthrough()),
      }).parse(await listed.json());
      const legacyResult = listedBody.routines.find((routine) => routine.id === legacyRoutineId)!;
      expect(legacyResult.instructions).not.toContain(fakeSecret);
      expect(legacyResult.name).not.toContain(fakeNameSecret);
      expect(legacyResult.instructions).toContain("redacted");
      expect(legacyResult.instructionsTruncated).toBe(true);

      const wrongThread = await fetch(`${BASE}/api/internal/routine-requests`, {
        method: "POST",
        headers: internalHeaders,
        body: JSON.stringify({
          fromBotId: bot.id,
          fromThreadId: "not-this-bots-thread",
          action: "pause",
          routineId,
        }),
      });
      expect(wrongThread.status).toBe(403);
    } finally {
      if (legacyRoutineId) await api("DELETE", `/api/routines/${legacyRoutineId}`);
      if (orphanRoutineId) await api("DELETE", `/api/routines/${orphanRoutineId}`);
      if (routineId) await api("DELETE", `/api/routines/${routineId}`);
      if (scratchRoomId) await api("DELETE", `/api/groups/${scratchRoomId}`);
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("validates the non-secret VPS alias and keeps old bots on Box by default", async () => {
    const before = await api("GET", "/api/bots");
    const bot = before.body.bots[0];
    expect(bot.cloudBackend).toBeUndefined();

    const bad = await api("PUT", "/api/config", { vps: { sshAlias: "prod; reboot" } });
    expect(bad.status).toBe(400);

    const saved = await api("PUT", "/api/config", { vps: { sshAlias: "production-vps" } });
    expect(saved.status).toBe(200);
    expect(saved.body.vps).toEqual({ configured: true, sshAlias: "production-vps" });
    expect(JSON.stringify(saved.body)).not.toContain("privateKey");

    const patched = await api("PATCH", `/api/bots/${bot.id}`, { cloudBackend: "vps" });
    expect(patched.status).toBe(200);
    expect(patched.body.bot.cloudBackend).toBe("vps");
    const autoStart = await api("PATCH", `/api/bots/${bot.id}`, { autoStartVps: true });
    expect(autoStart.status).toBe(200);
    expect(autoStart.body.bot.autoStartVps).toBe(true);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { autoStartVps: "yes" })).status).toBe(400);
    const invalid = await api("PATCH", `/api/bots/${bot.id}`, { cloudBackend: "daytona" });
    expect(invalid.status).toBe(400);
  });

  it("validates a Composio project key, creates a Session, and keeps externally stored secrets off disk", async () => {
    const oldKey = await api("PUT", "/api/config", { composio: { apiKey: "old_key" } });
    expect(oldKey.status).toBe(400);
    expect(oldKey.body.error).toMatch(/start with ak_/i);

    const rejected = await api("PUT", "/api/config", { composio: { apiKey: "ak_wrong" } });
    expect(rejected.status).toBe(400);
    expect(rejected.body.error).toMatch(/invalid project key/i);

    const saved = await api("PUT", "/api/config?secretStorage=external", {
      composio: { apiKey: "ak_good" },
      gemini: { apiKey: "gemini-external" },
      openaiCompat: { key: "compat-external" },
      profile: { name: "External Store" },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.composio).toEqual({ configured: true, mode: "self-hosted" });
    expect(saved.body.gemini).toEqual({ configured: true, introSeen: false, chatAuth: "login" });
    expect(saved.body.openaiCompat).toEqual({ configured: true });
    expect(saved.body.profile).toEqual({ name: "External Store", email: "", avatarUrl: "", googlePhoto: false });
    expect(JSON.stringify(saved.body)).not.toContain("ak_good");
    expect(JSON.stringify(saved.body)).not.toContain("gemini-external");
    expect(JSON.stringify(saved.body)).not.toContain("compat-external");

    const disk = JSON.parse(readFileSync(join(home, ".orbit", "config.json"), "utf8"));
    expect(disk.composio).toMatchObject({ apiKey: "", sessionId: "trs_config_test" });
    expect(disk.gemini).toEqual({ apiKey: "" });
    expect(disk.openaiCompat).toEqual({ key: "" });
    expect(disk.profile).toEqual({ name: "External Store" });
    expect(JSON.stringify(disk)).not.toContain("ak_good");
    expect(JSON.stringify(disk)).not.toContain("gemini-external");
    expect(JSON.stringify(disk)).not.toContain("compat-external");

    // A later ordinary setting save reloads config; the in-process secure-env
    // override must keep Composio configured until the next app launch.
    expect((await api("PUT", "/api/config", { profile: { name: "Grace" } })).status).toBe(200);
    const afterReload = await api("GET", "/api/config");
    expect(afterReload.body.composio).toEqual({ configured: true, mode: "self-hosted" });
    expect(afterReload.body.gemini).toEqual({ configured: true, introSeen: false, chatAuth: "login" });
    expect(afterReload.body.openaiCompat).toEqual({ configured: true });
  });

  it.skipIf(process.platform === "win32")("stores the credentials file with owner-only permissions", () => {
    expect(statSync(join(home, ".orbit", "config.json")).mode & 0o777).toBe(0o600);
  });

  it("stores and echoes the user profile (not write-only, unlike keys)", async () => {
    const put = await api("PUT", "/api/config", { profile: { name: "Ada Lovelace", email: "Ada@Example.com" } });
    expect(put.status).toBe(200);
    expect(put.body.profile).toEqual({ name: "Ada Lovelace", email: "Ada@Example.com", avatarUrl: "", googlePhoto: false });

    const after = await api("GET", "/api/config");
    expect(after.body.profile).toEqual({ name: "Ada Lovelace", email: "Ada@Example.com", avatarUrl: "", googlePhoto: false });
  });

  it("stores Gemini credentials as a configured-only status", async () => {
    try {
      const put = await api("PUT", "/api/config", { gemini: { apiKey: "gemini-secret" } });
      expect(put.status).toBe(200);
      expect(put.body.gemini).toEqual({ configured: true, introSeen: false, chatAuth: "login" });
      expect(JSON.stringify(put.body)).not.toContain("gemini-secret");

      const after = await api("GET", "/api/config");
      expect(after.body.gemini).toEqual({ configured: true, introSeen: false, chatAuth: "login" });
      expect(JSON.stringify(after.body)).not.toContain("gemini-secret");
    } finally {
      await api("PUT", "/api/config", { gemini: { apiKey: "" } });
    }
  });

  it("keeps a working Gemini key when Google refuses its replacement", async () => {
    try {
      expect((await api("PUT", "/api/config", { gemini: { apiKey: "gemini-secret" } })).status).toBe(200);
      const put = await api("PUT", "/api/config", { gemini: { apiKey: "hello" } });
      expect(put).toEqual({ status: 400, body: { error: "credential-rejected" } });
      expect((await api("PUT", "/api/config", { gemini: { apiKey: "outage" } })).status).toBe(400);
      expect(JSON.parse(readFileSync(join(home, ".orbit", "config.json"), "utf8")).gemini.apiKey).toBe("gemini-secret");
    } finally {
      await api("PUT", "/api/config", { gemini: { apiKey: "" } });
    }
  });

  it("saves a pasted Gemini key without its surrounding spaces", async () => {
    try {
      expect((await api("PUT", "/api/config", { gemini: { apiKey: "  gemini-secret \n" } })).status).toBe(200);
      expect(JSON.parse(readFileSync(join(home, ".orbit", "config.json"), "utf8")).gemini.apiKey).toBe("gemini-secret");
    } finally {
      await api("PUT", "/api/config", { gemini: { apiKey: "" } });
    }
  });

  it("stores the avatar image key as configured-only status", async () => {
    try {
      const put = await api("PUT", "/api/config", { imageGen: { key: "sk-image-secret" } });
      expect(put.status).toBe(200);
      expect(put.body.imageGen).toEqual({ configured: true });
      expect(JSON.stringify(put.body)).not.toContain("sk-image-secret");

      const after = await api("GET", "/api/config");
      expect(after.body.imageGen).toEqual({ configured: true });
      expect(JSON.stringify(after.body)).not.toContain("sk-image-secret");
    } finally {
      await api("PUT", "/api/config", { imageGen: { key: "" } });
    }
  });

  it("ignores a legacy OpenCode Go key without crashing", async () => {
    const put = await api("PUT", "/api/config", { gemini: { apiKey: "gemini-secret" } });
    expect(put.status).toBe(200);
    expect(put.body.opencodeGo).toBeUndefined();
  });

  it("omits a legacy opencodeGo.apiKey from responses while valid updates succeed", async () => {
    try {
      const put = await api("PUT", "/api/config", {
        opencodeGo: { apiKey: "legacy-secret" },
        gemini: { apiKey: "gemini-secret" },
      });
      expect(put.status).toBe(200);
      expect(put.body.opencodeGo).toBeUndefined();
      expect(JSON.stringify(put.body)).not.toContain("legacy-secret");
      expect(put.body.gemini).toEqual({ configured: true, introSeen: false, chatAuth: "login" });

      const after = await api("GET", "/api/config");
      expect(after.body.opencodeGo).toBeUndefined();
      expect(JSON.stringify(after.body)).not.toContain("legacy-secret");
    } finally {
      await api("PUT", "/api/config", { gemini: { apiKey: "" } });
    }
  });

  it("Clear returns cwd null so Bot details can refresh to the private workspace", async () => {
    const folder = mkdtempSync(join(tmpdir(), "omb-clear-cwd-"));
    const created = await api("POST", "/api/bots");
    const botId = created.body.bot.id;
    try {
      const pinned = await api("PATCH", `/api/bots/${botId}`, { cwd: folder });
      expect(pinned.status).toBe(200);
      expect(pinned.body.bot.cwd).toBe(resolve(folder));
      expect(pinned.body.bot).not.toHaveProperty("lastProjectCwd");

      const stream = await openSse(`${BASE}/api/events`);
      try {
        const cleared = await api("PATCH", `/api/bots/${botId}`, { cwd: null });
        expect(cleared.status).toBe(200);
        expect(cleared.body.bot.cwd).toBeNull();
        expect(cleared.body.bot).not.toHaveProperty("lastProjectCwd");

        const frame = await stream.until((f) => f.kind === "bot" && f.bot?.id === botId && f.bot?.cwd === null);
        expect(frame.bot.cwd).toBeNull();
        expect(frame.bot).not.toHaveProperty("lastProjectCwd");
      } finally {
        stream.close();
      }

      const listed = await api("GET", `/api/bots?messages=0`);
      expect(listed.body.bots.find((bot: { id: string }) => bot.id === botId)?.cwd).toBeNull();
    } finally {
      await api("DELETE", `/api/bots/${botId}`);
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("never hands a client the provider session cursors", async () => {
    // resumeCursors is the harness's own bookkeeping. It reached clients for
    // a long time as harmless noise; once a phone is a client it is provider
    // session state leaving the machine, so nothing carrying a bot may have it.
    const listed = await api("GET", "/api/bots");
    for (const bot of listed.body.bots) {
      expect(bot).not.toHaveProperty("resumeCursors");
      expect(bot).not.toHaveProperty("lastProjectCwd");
      for (const task of bot.tasks ?? []) expect(task).not.toHaveProperty("resumeCursors");
    }

    const created = await api("POST", "/api/bots");
    const botId = created.body.bot.id;
    try {
      expect(created.body.bot).not.toHaveProperty("resumeCursors");
      expect(created.body.bot).not.toHaveProperty("lastProjectCwd");
      const patched = await api("PATCH", `/api/bots/${botId}`, { name: "Cursorless" });
      expect(patched.body.bot).not.toHaveProperty("resumeCursors");
      expect(patched.body.bot).not.toHaveProperty("lastProjectCwd");

      const task = await api("POST", `/api/bots/${botId}/tasks`, {});
      expect(task.body.bot).not.toHaveProperty("resumeCursors");
      for (const t of task.body.bot.tasks ?? []) expect(t).not.toHaveProperty("resumeCursors");
      // the task alone, not just the bot it came attached to
      expect(task.body.task).not.toHaveProperty("resumeCursors");
      const renamed = await api("PATCH", `/api/bots/${botId}/tasks/${task.body.task.threadId}`, {
        title: "Cursorless task",
      });
      expect(renamed.body.task).not.toHaveProperty("resumeCursors");

      // and the same on the wire, not just in the HTTP responses
      const stream = await openSse(`${BASE}/api/events`);
      try {
        await api("PATCH", `/api/bots/${botId}`, { unread: true });
        const frame = await stream.until((f) => f.kind === "bot");
        expect(frame.bot).not.toHaveProperty("resumeCursors");
        expect(JSON.stringify(frame)).not.toContain("resumeCursors");
      } finally {
        stream.close();
      }
    } finally {
      await api("DELETE", `/api/bots/${botId}`);
    }
  });

  it("validates the event inspector limit at the HTTP boundary", async () => {
    const bot = (await api("GET", "/api/bots")).body.bots[0];
    for (const value of ["nope", "0", "-1", "1.5", "Infinity"]) {
      const response = await api("GET", `/api/threads/${bot.threadId}/events?limit=${value}`);
      expect(response.status).toBe(400);
      expect(response.body.error).toContain("positive whole number");
    }
    const ok = await api("GET", `/api/threads/${bot.threadId}/events?limit=1`);
    expect(ok.status).toBe(200);
    expect(Array.isArray(ok.body.entries)).toBe(true);
    expect(ok.body.total).toEqual({ runtime: expect.any(Number), native: expect.any(Number) });
  });

  it("404s unknown routes without echoing the route", async () => {
    const res = await api("GET", "/api/definitely-not-a-route");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: "NOT_FOUND", error: "That page is no longer available. Refresh Wink and try again." });
  });
});

// The memory routes expose plain files in the bot's workspace. The
// traversal cases matter more than the happy path here: a topic name in a
// URL is hostile-adjacent input, and the only defensible answer to "../"
// in any coat of encoding is a rejection before the filesystem is touched.
describe("bot memory API", () => {
  /** raw-path GET: fetch() normalizes "../" segments away client-side, and
   * the traversal tests need the wire to carry exactly the bytes shown */
  const rawGet = async (rawPath: string): Promise<{ status: number; text: string }> => {
    const headers = { authorization: `Bearer ${await harnessToken(BASE)}` };
    return new Promise((resolve, reject) => {
      const req = request({ hostname: "127.0.0.1", port: PORT, path: rawPath, headers }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      });
      req.on("error", reject);
      req.end();
    });
  };

  const workspaceOf = (botId: string) => join(home, ".orbit", "workspaces", botId);

  it("reads empty memory for a fresh bot and 404s a bot that does not exist", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const fresh = await api("GET", `/api/bots/${bot.id}/memory`);
      expect(fresh.status).toBe(200);
      expect(fresh.body).toEqual({ text: "", truncated: false, revision: expect.stringMatching(/^[0-9a-f]{16}$/), topics: [] });
      expect((await api("GET", "/api/bots/does-not-exist/memory")).status).toBe(404);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("round-trips a MEMORY.md edit and rejects non-string or oversized text", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const saved = await api("PUT", `/api/bots/${bot.id}/memory`, { text: "# Memory\n- prefers pnpm\n" });
      expect(saved.status).toBe(200);
      expect(saved.body.truncated).toBe(false);
      const read = await api("GET", `/api/bots/${bot.id}/memory`);
      expect(read.body.text).toBe("# Memory\n- prefers pnpm\n");
      // the write lands in the same file the bot's own tools read
      expect(readFileSync(join(workspaceOf(bot.id), "MEMORY.md"), "utf8")).toContain("prefers pnpm");
      expect(saved.body.revision).toBe(read.body.revision);

      // a stale base is refused with the newer file and writes nothing
      const stale = await api("PUT", `/api/bots/${bot.id}/memory`, { text: "stale", baseRevision: "0000000000000000" });
      expect(stale.status).toBe(409);
      expect(stale.body).toEqual({ error: "conflict", text: "# Memory\n- prefers pnpm\n", revision: read.body.revision });
      expect((await api("GET", `/api/bots/${bot.id}/memory`)).body.text).toBe("# Memory\n- prefers pnpm\n");
      const based = await api("PUT", `/api/bots/${bot.id}/memory`, { text: "# Memory\n- prefers pnpm\n", baseRevision: read.body.revision });
      expect(based.status).toBe(200);
      expect(based.body.revision).toBe(read.body.revision);

      expect((await api("PUT", `/api/bots/${bot.id}/memory`, { text: 7 })).status).toBe(400);
      expect((await api("PUT", `/api/bots/${bot.id}/memory`, {})).status).toBe(400);
      const big = await api("PUT", `/api/bots/${bot.id}/memory`, { text: "x".repeat(256 * 1024 + 1) });
      expect(big.status).toBe(400);
      expect(big.body.error).toContain("256KB");
      // a rejected write must leave the file exactly as it was
      expect((await api("GET", `/api/bots/${bot.id}/memory`)).body.text).toBe("# Memory\n- prefers pnpm\n");
      expect((await api("PUT", "/api/bots/does-not-exist/memory", { text: "x" })).status).toBe(404);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("passes the saved file to a fresh local provider session", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      const memory = "# Memory\n- teacher source: BRAIN.md\n";
      expect((await api("PUT", `/api/bots/${bot.id}/memory`, { text: memory })).status).toBe(200);

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hello" })).status).toBe(202);
      await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 10_000 }).toBe(true);

      const dump = z.object({ argv: z.array(z.string()), systemPrompt: z.string() }).parse(
        JSON.parse(readFileSync(fakeClaudeDump, "utf8")),
      );
      expect(dump.argv).toContain("--session-id");
      expect(dump.argv).not.toContain("--resume");
      expect(dump.argv).toContain("--append-system-prompt-file");
      const system = dump.systemPrompt;
      expect(system).toContain(JSON.stringify(join(workspaceOf(bot.id), "MEMORY.md")));
      expect(system).toContain(memory);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  }, 30_000);

  it("lists memory/ topic files and serves one by (possibly encoded) name", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const memDir = join(workspaceOf(bot.id), "memory");
      mkdirSync(memDir, { recursive: true });
      writeFileSync(join(memDir, "deploys.md"), "- deploy = pnpm ship\n");
      writeFileSync(join(memDir, "my notes.md"), "spaced");
      writeFileSync(join(memDir, "notes.txt"), "text notes");
      writeFileSync(join(memDir, "notes.log"), "other file");
      const listed = await api("GET", `/api/bots/${bot.id}/memory`);
      expect(listed.body.topics).toEqual([
        { name: "deploys.md", bytes: 21 },
        { name: "my notes.md", bytes: 6 },
        { name: "notes.txt", bytes: 10 },
      ]);

      const nested = "계획/Q&A (old).conflict-0123abcd.md";
      mkdirSync(join(memDir, "계획"));
      writeFileSync(join(memDir, nested), "review");
      expect((await api("GET", `/api/bots/${bot.id}/memory/topics/${encodeURIComponent(nested)}`)).body).toEqual({ name: nested, text: "review" });
      const topic = await api("GET", `/api/bots/${bot.id}/memory/topics/deploys.md`);
      expect(topic.status).toBe(200);
      expect(topic.body).toEqual({ name: "deploys.md", text: "- deploy = pnpm ship\n" });
      // a UI-sent name arrives percent-encoded and must resolve to the same file
      expect((await api("GET", `/api/bots/${bot.id}/memory/topics/my%20notes.md`)).body.text).toBe("spaced");
      expect((await api("GET", `/api/bots/${bot.id}/memory/topics/missing.md`)).status).toBe(404);
      // a bot with no picks yet answers the Timeline tab without a failed request
      const empty = await api("GET", `/api/bots/${bot.id}/memory/topics/decisions.md`);
      expect([empty.status, empty.body]).toEqual([200, { name: "decisions.md", text: "", entries: [] }]);
      expect((await api("GET", "/api/bots/does-not-exist/memory/topics/deploys.md")).status).toBe(404);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("serves the decision timeline with its entries for the Timeline tab", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const memDir = join(workspaceOf(bot.id), "memory");
      mkdirSync(memDir, { recursive: true });
      const text = readFileSync("test/fixtures/decision-timeline/decisions.md", "utf8");
      writeFileSync(join(memDir, "decisions.md"), text);
      const topic = await api("GET", `/api/bots/${bot.id}/memory/topics/decisions.md`);
      expect(topic.body.text).toBe(text);
      expect(topic.body.entries.map((entry: { key: string; replacedBy?: string }) => [entry.key, entry.replacedBy ?? null])).toEqual([
        ["Speed board look", "2026-11-14 20:00"],
        ["Speed board look", null],
        ["Map on phone", null],
        ["Forum look", "2026-11-17 11:18"],
        ["Forum look", null],
        ["Model Index on phone", null],
        ["Timeline place", null],
      ]);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("refuses every coat of path traversal without reading the target", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      // plant real files where a traversal would land, so a hole would show
      // as leaked content and not depend on what happens to exist
      mkdirSync(workspaceOf(bot.id), { recursive: true });
      writeFileSync(join(workspaceOf(bot.id), "MEMORY.md"), "TOP-SECRET-MARKER memory");
      writeFileSync(join(home, ".orbit", "secret.md"), "TOP-SECRET-MARKER sibling");

      for (const name of [
        "..%2F..%2Fsecret.md", // encoded slashes
        "%2e%2e%2fsecret.md", // dots encoded too
        "..%2FMEMORY.md", // one level up, inside the workspace
        "..%5C..%5Csecret.md", // encoded backslashes (Windows separators)
        "secret%00.md", // null byte
      ]) {
        const res = await rawGet(`/api/bots/${bot.id}/memory/topics/${name}`);
        expect(res.status, name).toBe(400);
        expect(res.text, name).not.toContain("TOP-SECRET");
      }
      // a raw ../ segment is normalized away by URL parsing before routing —
      // it can only miss the route, never reach a file
      const raw = await rawGet(`/api/bots/${bot.id}/memory/topics/../../secret.md`);
      expect(raw.status).toBe(404);
      expect(raw.text).not.toContain("TOP-SECRET");
      // malformed percent-encoding is a clean 400, not a crash
      expect((await rawGet(`/api/bots/${bot.id}/memory/topics/%zz.md`)).status).toBe(400);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });
});

// Hydration is one call that returns every bot's entire transcript. Over
// loopback that is right; over a phone network it is the whole problem.
describe("message pages", () => {
  /** A room whose default responder is mentions-only, posted to without any
   * mention: the user message lands and nothing answers it. That makes the
   * transcript exactly as long as we asked for — no bot turn racing the
   * assertions. */
  const seedRoom = async (count: number) => {
    const { body } = await api("GET", "/api/bots");
    // setup goes in the create request: a room created without it is already skipped, so a later setup call is a no-op
    const created = await api("POST", "/api/groups", {
      name: "Paging",
      memberIds: [body.bots[0].id],
      setup: { bulletin: "", defaultResponder: { kind: "mentions" } },
    });
    expect(created.status).toBe(201);
    expect(created.body.group.defaultResponder).toEqual({ kind: "mentions" });
    const groupId = created.body.group.id;

    for (let i = 0; i < count; i++) {
      const posted = await api("POST", `/api/groups/${groupId}/messages`, { text: `page probe ${i}` });
      expect(posted.status).toBe(202);
    }
    const after = await api("GET", "/api/bots");
    return after.body.groups.find((g: { id: string }) => g.id === groupId);
  };

  it("returns the opening page by default and marks a short room complete", async () => {
    const room = await seedRoom(6);
    expect(room.messages).toHaveLength(6);
    expect(room.hasMore).toBe(false);
  });

  it("returns only the newest n when asked", async () => {
    const full = await seedRoom(6);
    const { status, body } = await api("GET", "/api/bots?messages=2");
    expect(status).toBe(200);
    const slim = body.groups.find((g: { id: string }) => g.id === full.id);
    expect(slim.messages).toHaveLength(2);
    expect(slim.hasMore).toBe(true);
    // the newest two, not the oldest two
    expect(slim.messages.map((msg: { id: string }) => msg.id)).toEqual(
      full.messages.slice(-2).map((msg: { id: string }) => msg.id),
    );
    // and every 1:1 thread is capped by the same parameter
    expect(body.bots.every((b: { messages: unknown[] }) => b.messages.length <= 2)).toBe(true);
  });

  it("pages backwards from a message the client already holds", async () => {
    const full = await seedRoom(6);
    const fourth = full.messages[3];

    const { status, body } = await api("GET", `/api/threads/${full.threadId}/messages?before=${fourth.id}&limit=2`);
    expect(status).toBe(200);
    expect(body.messages.map((msg: { id: string }) => msg.id)).toEqual(
      full.messages.slice(1, 3).map((msg: { id: string }) => msg.id),
    );
    expect(body.hasMore).toBe(true);

    // walking back far enough reaches the top and says so
    const top = await api("GET", `/api/threads/${full.threadId}/messages?limit=200`);
    expect(top.body.hasMore).toBe(false);
    expect(top.body.messages).toHaveLength(6);
  });

  it("returns a bounded transcript window around a search result", async () => {
    const full = await seedRoom(9);
    const target = full.messages[4];
    const result = await api("GET", `/api/threads/${full.threadId}/messages?around=${target.id}&limit=5`);
    expect(result.status).toBe(200);
    expect(result.body.messages.map((message: { id: string }) => message.id)).toEqual(
      full.messages.slice(2, 7).map((message: { id: string }) => message.id),
    );
    expect(result.body.hasMore).toBe(true);
    expect((await api("GET", `/api/threads/${full.threadId}/messages?around=nope`)).status).toBe(404);
    expect((await api("GET", `/api/threads/${full.threadId}/messages?around=${target.id}&before=${target.id}`)).status).toBe(400);
  });

  it("refuses a cursor or size it cannot page from", async () => {
    const full = await seedRoom(1);
    // silently answering with the newest page would paginate in a circle
    expect((await api("GET", `/api/threads/${full.threadId}/messages?before=nope`)).status).toBe(404);
    expect((await api("GET", "/api/threads/not-a-thread/messages")).status).toBe(404);
    expect((await api("GET", "/api/bots?messages=-1")).status).toBe(400);
    expect((await api("GET", "/api/bots?messages=lots")).status).toBe(400);
    expect((await api("GET", `/api/threads/${full.threadId}/messages?limit=1.5`)).status).toBe(400);
  });

  it("404s an image on a message that has none", async () => {
    const full = await seedRoom(1);
    const res = await fetch(`${BASE}/api/threads/${full.threadId}/messages/${full.messages[0].id}/image`);
    expect(res.status).toBe(404);
  });

  it("404s an image on a conversation that does not exist, without inventing one", async () => {
    // `messagesFor` materialises and caches a ThreadState for any id it is
    // given, so an unguarded route lets a client grow that map by asking
    // for threads that were never real. The 404 is the visible half; not
    // creating the thread is the half worth having.
    const before = (await api("GET", "/api/bots")).body.bots.length;
    const res = await fetch(`${BASE}/api/threads/not-a-thread/messages/not-a-message/image`);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toBe("no such conversation");
    // and the phantom thread is not now answerable as an empty conversation
    expect((await api("GET", "/api/threads/not-a-thread/messages")).status).toBe(404);
    expect((await api("GET", "/api/bots")).body.bots.length).toBe(before);
  });
});

describe("SSE short-reply streaming", () => {
  it("delivers nonempty masked assistant text before turn completion", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const stream = await openSse(`${BASE}/api/events`);
    try {
      await stream.until((frame) => frame.kind === "hello");
      const instances = (await api("GET", "/api/instances")).body.instances;
      const streaming = instances.find((instance: { instanceId: string }) => instance.instanceId === "claudeStream");
      expect(streaming?.snapshot.state).toBe("available");
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claudeStream", model: streaming.models.default },
      })).status).toBe(200);
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "latency probe" })).status).toBe(202);

      const completed = await stream.until((frame) =>
        frame.kind === "runtime" && frame.event?.type === "turn.completed" && frame.event?.threadId === bot.threadId,
      );
      const deltas = stream.frames.filter((frame) =>
        frame.kind === "runtime"
        && frame.event?.type === "content.delta"
        && frame.event?.streamKind === "assistant_text"
        && frame.event?.threadId === bot.threadId,
      );
      const beforeComplete = deltas.filter((frame) => frame.seq < completed.seq);
      const visible = beforeComplete.map((frame) => frame.event.delta).join("");
      expect(visible.length).toBeGreaterThan(0);
      expect(visible).toContain("hello");
      expect(deltas.map((frame) => frame.event.delta).join("")).toContain("hello from fake claude");
    } finally {
      stream.close();
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });
});

// A phone reconnects every time it unlocks, so "what did I miss?" has to
// be answerable without re-downloading every transcript.
describe("resumable event stream", () => {
  /** any request that makes the server broadcast exactly one frame */
  const nudge = async (botId: string) => {
    const res = await api("PATCH", `/api/bots/${botId}`, { unread: true });
    expect(res.status).toBe(200);
  };

  it("hands out a cursor and numbers every frame", async () => {
    const { body } = await api("GET", "/api/bots");
    const botId = body.bots[0].id;

    const stream = await openSse(`${BASE}/api/events`);
    try {
      const hello = await stream.until((f) => f.kind === "hello");
      expect(hello.cursor).toMatch(/^[0-9a-f]{8}:\d+$/);
      // a cold connection offered no cursor, so there is nothing to resume
      expect(hello.resumed).toBe(false);

      await nudge(botId);
      await nudge(botId);
      // the PATCH response and the SSE frame travel on different sockets —
      // wait for the frames themselves rather than assuming they landed
      await stream.until(() => stream.frames.filter((f) => f.kind === "bot").length >= 2);
      const bots = stream.frames.filter((f) => f.kind === "bot");
      expect(bots[1].seq).toBeGreaterThan(bots[0].seq);
    } finally {
      stream.close();
    }
  });

  it("sends browser-visible heartbeats without moving the replay cursor", async () => {
    const { body } = await api("GET", "/api/bots");
    const botId = body.bots[0].id;
    const first = await openSse(`${BASE}/api/events`);
    const hello = await first.until((frame) => frame.kind === "hello");
    let cursor = hello.cursor;
    try {
      expect(hello.now).toEqual(expect.any(Number));
      expect(await first.until((frame) => frame.kind === "ping")).toEqual({ kind: "ping", now: expect.any(Number), moved: expect.any(Number) });
      await nudge(botId);
      const next = await first.until((frame) => frame.kind === "bot" && frame.bot?.id === botId);
      const since = Number(hello.cursor.split(":")[1]);
      const numbered = first.frames.filter((frame) => Number.isSafeInteger(frame.seq) && frame.seq > since && frame.seq <= next.seq);
      expect(next.seq).toBeGreaterThan(since);
      expect(numbered.map((frame) => frame.seq)).toEqual(Array.from({ length: next.seq - since }, (_, index) => since + index + 1));
      cursor = `${hello.cursor.split(":")[0]}:${next.seq}`;
    } finally {
      first.close();
    }

    // Heartbeats describe connection health, not application state. A
    // reconnect from the numbered application frame remains fully resumable.
    const resumed = await openSse(`${BASE}/api/events?since=${encodeURIComponent(cursor)}`);
    try {
      expect((await resumed.until((frame) => frame.kind === "hello")).resumed).toBe(true);
    } finally {
      resumed.close();
    }
  });

  it("replays what a disconnected client missed, in order", async () => {
    const { body } = await api("GET", "/api/bots");
    const botId = body.bots[0].id;

    const first = await openSse(`${BASE}/api/events`);
    const hello = await first.until((f) => f.kind === "hello");
    await nudge(botId);
    const seen = await first.until((f) => f.kind === "bot");
    first.close();
    // a real client advances its cursor as frames arrive — resume from the
    // last frame it actually saw, not from where it connected
    const cursor = `${hello.cursor.split(":")[0]}:${seen.seq}`;

    // ...three things happen while the phone is asleep...
    await nudge(botId);
    await nudge(botId);
    await nudge(botId);

    const resumed = await openSse(`${BASE}/api/events?since=${encodeURIComponent(cursor)}`);
    try {
      // ...and an old cursor still replays them, in order, without a hydrate
      const back = await resumed.until((f) => f.kind === "hello");
      expect(back.resumed).toBe(true);
      // A bot frame carries the whole bot, so the ring keeps only the newest
      // of the three nudges. This file shares one server, so other numbered
      // frames can sit between them.
      await resumed.until((f) => f.kind === "bot" && f.bot?.id === botId && f.seq > seen.seq);
      const replayed = resumed.frames
        .filter((f) => f.kind === "bot" && f.bot?.id === botId)
        .map((f) => f.seq);
      expect(replayed.length).toBeGreaterThanOrEqual(1);
      expect(replayed.every((seq) => seq > seen.seq)).toBe(true);
      expect(replayed).toEqual([...replayed].sort((a, b) => a - b));
    } finally {
      resumed.close();
    }
  });

  it("resumes a browser EventSource through Last-Event-ID alone", async () => {
    const { body } = await api("GET", "/api/bots");
    const botId = body.bots[0].id;

    const first = await openSse(`${BASE}/api/events`);
    const hello = await first.until((f) => f.kind === "hello");
    first.close();
    await nudge(botId);

    // the id: field is what a browser echoes back on its own reconnect
    const resumed = await openSse(`${BASE}/api/events`, { "last-event-id": hello.cursor });
    try {
      expect((await resumed.until((f) => f.kind === "hello")).resumed).toBe(true);
      await resumed.until((f) => f.kind === "bot");
    } finally {
      resumed.close();
    }
  });

  it("prefers a newer Last-Event-ID over the EventSource URL's stale cursor", async () => {
    const { body } = await api("GET", "/api/bots");
    const botId = body.bots[0].id;

    const first = await openSse(`${BASE}/api/events`);
    const hello = await first.until((frame) => frame.kind === "hello");
    await nudge(botId);
    const seen = await first.until((frame) => frame.kind === "bot" && frame.bot?.id === botId);
    first.close();
    await nudge(botId);

    // Native EventSource reconnects reuse their original URL, including its
    // old query, but add Last-Event-ID for the newest numbered frame seen.
    const resumed = await openSse(
      `${BASE}/api/events?since=${encodeURIComponent(hello.cursor)}`,
      { "last-event-id": `${hello.cursor.split(":")[0]}:${seen.seq}` },
    );
    try {
      expect((await resumed.until((frame) => frame.kind === "hello")).resumed).toBe(true);
      await resumed.until((frame) => frame.kind === "bot" && frame.bot?.id === botId);
      const replayed = resumed.frames.filter((frame) => frame.kind === "bot" && frame.bot?.id === botId);
      // Last-Event-ID is the property: the stale ?since= cursor would have
      // replayed `seen` as well. Other numbered frames (runtime leftovers
      // from earlier tests in this file) can sit between the two nudges, so
      // the missed bot frame is not always seen.seq+1.
      expect(replayed.length).toBeGreaterThanOrEqual(1);
      expect(replayed.every((frame) => frame.seq > seen.seq)).toBe(true);
    } finally {
      resumed.close();
    }
  });

  it("keeps delivering everything else when a client declines screen frames", async () => {
    const { body } = await api("GET", "/api/bots");
    const botId = body.bots[0].id;

    // a phone on cellular opts out of the live desktop captures; nothing
    // else about its stream changes
    const stream = await openSse(`${BASE}/api/events?screens=off`);
    try {
      expect((await stream.until((f) => f.kind === "hello")).resumed).toBe(false);
      await nudge(botId);
      await stream.until((f) => f.kind === "bot");
      expect(stream.frames.some((f) => f.kind === "screen")).toBe(false);
    } finally {
      stream.close();
    }
  });

  it("refuses a cursor it cannot honour instead of replaying the wrong run", async () => {
    for (const cursor of ["deadbeef:1", "not-a-cursor", "12345678:999999"]) {
      const stream = await openSse(`${BASE}/api/events?since=${encodeURIComponent(cursor)}`);
      try {
        const hello = await stream.until((f) => f.kind === "hello");
        // false is the signal to hydrate — a partial replay would leave a
        // permanent hole in the client's state
        expect(hello.resumed).toBe(false);
      } finally {
        stream.close();
      }
    }
  });
});

describe("internal computer control", () => {
  it("keeps the internal who-is-driving endpoint behind the boot token", async () => {
    const botId = (await api("POST", "/api/bots", {})).body.bot.id;
    const res = await fetch(`${BASE}/api/internal/computer-control?botId=${botId}`);
    expect(res.status).toBe(401);
  });
});

describe("startTurn presence boundary", () => {
  const hangingModel = async () => {
    const instances = z.array(z.object({
      instanceId: z.string(),
      models: z.object({ default: z.string() }),
      snapshot: z.object({ state: z.string() }),
    }).passthrough()).parse((await api("GET", "/api/instances")).body.instances);
    const hanging = instances.find((instance) => instance.instanceId === "claude");
    expect(hanging?.snapshot.state).toBe("available");
    if (!hanging) throw new Error("fixture instances unavailable");
    return hanging;
  };

  it("announces a new wait when resumeTask calls startTurn", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const hanging = await hangingModel();
    const stream = await openSse(`${BASE}/api/events`);
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: hanging.models.default },
      })).status).toBe(200);
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "Keep going until I stop you" })).status).toBe(202);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body.bots.find(
          (candidate: { id: string }) => candidate.id === bot.id,
        );
        return state?.busy;
      }).toBe(true);
      expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBe(200);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body.bots.find(
          (candidate: { id: string }) => candidate.id === bot.id,
        );
        const packet = state?.tasks?.find((task: { threadId: string }) => task.threadId === bot.threadId)?.taskState;
        return state?.busy === false && packet?.flushReason === "stop";
      }).toBe(true);

      const before = stream.frames.filter((frame) => frame.kind === "turn.dispatch" && frame.threadId === bot.threadId).length;
      expect((await api("POST", `/api/bots/${bot.id}/tasks/${bot.threadId}/resume`, {})).status).toBe(202);
      const dispatched = await stream.until(
        (frame) => frame.kind === "turn.dispatch" && frame.threadId === bot.threadId
          && stream.frames.filter((item) => item.kind === "turn.dispatch" && item.threadId === bot.threadId).length > before,
      );
      expect(dispatched.threadId).toBe(bot.threadId);
    } finally {
      stream.close();
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
    }
  });

  it("announces a new wait when a delegated ask starts a turn", async () => {
    const source = (await api("POST", "/api/bots", {})).body.bot;
    const target = (await api("POST", "/api/bots", {})).body.bot;
    const hanging = await hangingModel();
    const stream = await openSse(`${BASE}/api/events`);
    try {
      expect((await api("PATCH", `/api/bots/${source.id}`, {
        name: "Ask source",
        modelSelection: { instanceId: "claude", model: hanging.models.default },
      })).status).toBe(200);
      expect((await api("PATCH", `/api/bots/${target.id}`, {
        name: "Ask target",
        modelSelection: { instanceId: "claudeHappy", model: "claude-sonnet-5" },
      })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${source.id}/messages`, { text: "open the peer tools" })).status).toBe(202);
      await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 5_000 }).toBe(true);
      const dump = z.object({
        mcpConfig: z.object({
          mcpServers: z.object({
            agents: z.object({ env: z.object({ OMB_COMMS_TOKEN: z.string() }) }),
          }),
        }),
      }).parse(JSON.parse(readFileSync(fakeClaudeDump, "utf8")));
      const token = dump.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
      expect((await api("POST", `/api/bots/${source.id}/interrupt`, { threadId: source.threadId })).status).toBe(200);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body.bots.find(
          (candidate: { id: string }) => candidate.id === source.id,
        );
        return state?.busy === false;
      }).toBe(true);

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${source.id}/messages`, { text: "open the peer tools" })).status).toBe(202);
      await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 5_000 }).toBe(true);

      const asked = fetch(`${BASE}/api/internal/ask-bot`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          fromBotId: source.id,
          fromThreadId: source.threadId,
          toBotId: target.id,
          message: "reply from the peer",
        }),
      });
      void asked.catch(() => undefined);
      const dispatched = await stream.until(
        (frame) => frame.kind === "turn.dispatch" && frame.threadId === target.threadId,
      );
      expect(dispatched.threadId).toBe(target.threadId);
      const result = await asked;
      expect(result.status).toBe(200);
    } finally {
      stream.close();
      await api("POST", `/api/bots/${source.id}/interrupt`, {}).catch(() => undefined);
      await api("POST", `/api/bots/${target.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/bots/${source.id}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${target.id}`).catch(() => undefined);
    }
  });

  it("routes every Code read to the worker map", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    try {
      for (const route of MAP_ROUTES) {
        const ask = new AbortController();
        const res = await fetch(`${BASE}/api/bots/${bot.id}/map/${route}?worker=none`, { signal: ask.signal });
        const body = res.headers.get("content-type")?.startsWith("application/json") ? await res.json() : null;
        ask.abort();
        expect(body, route).not.toEqual(unknownRoute);
      }
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
    }
  });

  it("lets the user's own bot read its worker map", async () => {
    const bot = (await api("POST", "/api/bots", {})).body.bot;
    const hanging = await hangingModel();
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: hanging.models.default },
      })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "open the map" })).status).toBe(202);
      await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 5_000 }).toBe(true);
      const token = z.object({
        mcpConfig: z.object({ mcpServers: z.object({ agents: z.object({ env: z.object({ OMB_COMMS_TOKEN: z.string() }) }) }) }),
      }).parse(JSON.parse(readFileSync(fakeClaudeDump, "utf8"))).mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
      const res = await fetch(`${BASE}/api/bots/${bot.id}/map/repo?worker=none`, { headers: { authorization: `Bearer ${token}` } });
      expect({ status: res.status, body: await res.json() }).toEqual({ status: 404, body: { error: "No such worker" } });
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
    }
  });

  it("announces a new wait when a drained queued send calls startTurn", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const hanging = await hangingModel();
    const stream = await openSse(`${BASE}/api/events`);
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: hanging.models.default },
      })).status).toBe(200);
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "first" })).status).toBe(202);
      await stream.until((frame) => frame.kind === "turn.dispatch" && frame.threadId === bot.threadId);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body.bots.find(
          (candidate: { id: string }) => candidate.id === bot.id,
        );
        return state?.busy;
      }).toBe(true);
      const before = stream.frames.filter((frame) => frame.kind === "turn.dispatch" && frame.threadId === bot.threadId).length;
      expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBe(200);
      const queued = await api("POST", `/api/bots/${bot.id}/messages`, { text: "second" });
      expect(queued.status).toBe(202);
      expect(queued.body.queued === true || queued.body.ok === true).toBe(true);
      await stream.until(
        (frame) => frame.kind === "turn.dispatch" && frame.threadId === bot.threadId
          && stream.frames.filter((item) => item.kind === "turn.dispatch" && item.threadId === bot.threadId).length > before,
      );
    } finally {
      stream.close();
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
    }
  });

  it("queues an ask to a busy target without dispatching it", async () => {
    const source = (await api("POST", "/api/bots", {})).body.bot;
    const target = (await api("POST", "/api/bots", {})).body.bot;
    const hanging = await hangingModel();
    const stream = await openSse(`${BASE}/api/events`);
    try {
      expect((await api("PATCH", `/api/bots/${source.id}`, {
        name: "Ask source",
        modelSelection: { instanceId: "claude", model: hanging.models.default },
      })).status).toBe(200);
      expect((await api("PATCH", `/api/bots/${target.id}`, {
        name: "Busy target",
        modelSelection: { instanceId: "claude", model: hanging.models.default },
      })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${source.id}/messages`, { text: "open the peer tools" })).status).toBe(202);
      await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 5_000 }).toBe(true);
      const dump = z.object({
        mcpConfig: z.object({
          mcpServers: z.object({
            agents: z.object({ env: z.object({ OMB_COMMS_TOKEN: z.string() }) }),
          }),
        }),
      }).parse(JSON.parse(readFileSync(fakeClaudeDump, "utf8")));
      const token = dump.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN;
      expect((await api("POST", `/api/bots/${source.id}/interrupt`, { threadId: source.threadId })).status).toBe(200);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body.bots.find(
          (candidate: { id: string }) => candidate.id === source.id,
        );
        return state?.busy === false;
      }).toBe(true);

      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${source.id}/messages`, { text: "open the peer tools" })).status).toBe(202);
      await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 5_000 }).toBe(true);

      expect((await api("POST", `/api/bots/${target.id}/messages`, { text: "keep working" })).status).toBe(202);
      await stream.until((frame) => frame.kind === "turn.dispatch" && frame.threadId === target.threadId);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body.bots.find(
          (candidate: { id: string }) => candidate.id === target.id,
        );
        return state?.busy;
      }).toBe(true);
      const before = stream.frames.filter(
        (frame) => frame.kind === "turn.dispatch" && frame.threadId === target.threadId,
      ).length;

      const asked = await fetch(`${BASE}/api/internal/ask-bot`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          fromBotId: source.id,
          fromThreadId: source.threadId,
          toBotId: target.id,
          message: "interrupt the live peer",
        }),
      });
      expect(asked.status).toBe(200);
      const body = z.object({ taskId: z.string(), text: z.string() }).parse(await asked.json());
      expect(body.text).toContain(`Queued for @Busy target. Task id: ${body.taskId}.`);
      expect(body.text).toContain("wait_delegation");
      expect(stream.frames.filter(
        (frame) => frame.kind === "turn.dispatch" && frame.threadId === target.threadId,
      ).length).toBe(before);
    } finally {
      stream.close();
      await api("POST", `/api/bots/${source.id}/interrupt`, {}).catch(() => undefined);
      // deleting the source first drops the queued ask, so it never dispatches during cleanup
      await api("DELETE", `/api/bots/${source.id}`).catch(() => undefined);
      await api("POST", `/api/bots/${target.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/bots/${target.id}`).catch(() => undefined);
    }
  });
});
// The retrieval-discipline block rides every turn, and the claude driver folds
// --append-system-prompt into the warm-process argsKey. Two bots with
// deliberately different turn state must therefore carry the same bytes here:
// anything interpolated into the block costs a cold start on every send.
describe("corpus search discipline instructions", () => {
  const BLOCK_START = "When searching any corpus";
  const BLOCK_END = "a true negative.";

  const corpusBlock = (system: string): string => {
    const start = system.indexOf(BLOCK_START);
    expect(start).toBeGreaterThan(-1);
    const end = system.indexOf(BLOCK_END, start);
    expect(end).toBeGreaterThan(-1);
    return system.slice(start, end + BLOCK_END.length);
  };

  const systemForTurn = async (botId: string, text: string): Promise<string> => {
    rmSync(fakeClaudeDump, { force: true });
    expect((await api("POST", `/api/bots/${botId}/messages`, { text })).status).toBe(202);
    await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 10_000 }).toBe(true);
    const dump = z.object({ argv: z.array(z.string()), systemPrompt: z.string() }).parse(
      JSON.parse(readFileSync(fakeClaudeDump, "utf8")),
    );
    await api("POST", `/api/bots/${botId}/interrupt`);
    expect(dump.argv).toContain("--append-system-prompt-file");
    return dump.systemPrompt;
  };

  it("reaches the engine on every turn and stays byte-identical across turn states", async () => {
    const plain = (await api("POST", "/api/bots")).body.bot;
    const decorated = (await api("POST", "/api/bots")).body.bot;
    try {
      expect((await api("PATCH", `/api/bots/${plain.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      expect((await api("PATCH", `/api/bots/${decorated.id}`, {
        name: "Discovery",
        title: "Paralegal",
        description: "Reads OCR'd exhibits.",
        section: "Work",
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);

      const first = await systemForTurn(plain.id, "find the wire confirmation code");
      const second = await systemForTurn(decorated.id, "who is BANQUE GENEVOISE SA");

      expect(first).toContain("match case-insensitively");
      expect(first).toContain("try another search strategy or tool class");
      expect(first).toContain("Never state an unqualified absence");
      // the two prompts are genuinely different turns, so the comparison below
      // is not two copies of one string
      expect(second).not.toEqual(first);
      expect(corpusBlock(second)).toBe(corpusBlock(first));
    } finally {
      await api("DELETE", `/api/bots/${plain.id}`);
      await api("DELETE", `/api/bots/${decorated.id}`);
    }
  }, 30_000);
  it("reaches a room turn as the same block, not a forked copy", async () => {
    const lead = (await api("POST", "/api/bots")).body.bot;
    const peer = (await api("POST", "/api/bots")).body.bot;
    let room: { id: string } | undefined;
    try {
      for (const member of [lead, peer]) {
        expect((await api("PATCH", `/api/bots/${member.id}`, {
          modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
        })).status).toBe(200);
      }
      const direct = await systemForTurn(lead.id, "find the wire confirmation code");

      room = (await api("POST", "/api/groups", {
        name: "Corpus discipline room",
        memberIds: [lead.id, peer.id],
        setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } },
      })).body.group;
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/groups/${room!.id}/messages`, {
        text: "who is BANQUE GENEVOISE SA",
      })).status).toBe(202);
      await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 10_000 }).toBe(true);
      const dump = z.object({ argv: z.array(z.string()), systemPrompt: z.string() }).parse(
        JSON.parse(readFileSync(fakeClaudeDump, "utf8")),
      );
      expect(dump.argv).toContain("--append-system-prompt-file");
      const roomPrompt = dump.systemPrompt;

      // the room assembles its own system, so this is the other path, not a
      // second read of the 1:1 one
      expect(roomPrompt).toContain('a bot in the room "Corpus discipline room"');
      expect(roomPrompt).not.toEqual(direct);
      expect(corpusBlock(roomPrompt)).toBe(corpusBlock(direct));
    } finally {
      if (room) {
        await api("POST", `/api/groups/${room.id}/interrupt`, {}).catch(() => undefined);
        await api("DELETE", `/api/groups/${room.id}`);
      }
      await api("POST", `/api/bots/${lead.id}/interrupt`).catch(() => undefined);
      await api("DELETE", `/api/bots/${lead.id}`);
      await api("DELETE", `/api/bots/${peer.id}`);
    }
  }, 30_000);
});
// The pinned project folder is the bot's shell cwd, but nothing ever told the
// model it existed: asked about "the origin repo" a bot pinned to that folder
// searched GitHub instead. It rides every turn, and the claude driver folds
// --append-system-prompt into the warm-process argsKey, so the line must be
// the same bytes on every send or each one costs a cold start.
describe("project folder in the system prompt", () => {
  const FOLDER_START = "Your project folder is ";
  const FOLDER_END = "before searching anywhere else.";

  const folderBlock = (system: string): string => {
    const start = system.indexOf(FOLDER_START);
    expect(start).toBeGreaterThan(-1);
    const end = system.indexOf(FOLDER_END, start);
    expect(end).toBeGreaterThan(-1);
    return system.slice(start, end + FOLDER_END.length);
  };

  const systemForTurn = async (botId: string, text: string): Promise<string> => {
    rmSync(fakeClaudeDump, { force: true });
    expect((await api("POST", `/api/bots/${botId}/messages`, { text })).status).toBe(202);
    await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 10_000 }).toBe(true);
    const dump = z.object({ argv: z.array(z.string()), systemPrompt: z.string() }).parse(
      JSON.parse(readFileSync(fakeClaudeDump, "utf8")),
    );
    await api("POST", `/api/bots/${botId}/interrupt`);
    expect(dump.argv).toContain("--append-system-prompt-file");
    return dump.systemPrompt;
  };

  // Under the throwaway home so afterAll owns the teardown: the folder is the
  // spawned CLI's cwd, and win32 refuses to remove it while that process lives.
  const projectFolder = (name: string): string => {
    const folder = join(home, name);
    mkdirSync(folder, { recursive: true });
    return folder;
  };

  type BotProfile = { name: string; title: string; description: string; section: string };

  const pinnedBot = async (folder: string, profile?: BotProfile) => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const patched = await api("PATCH", `/api/bots/${bot.id}`, {
      cwd: folder,
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      ...profile,
    });
    expect(patched.status).toBe(200);
    return z.object({ id: z.string(), cwd: z.string() }).parse(patched.body.bot);
  };

  it("names the pinned folder and stays byte-identical across consecutive turns", async () => {
    const folder = projectFolder("Origin");
    const bot = await pinnedBot(folder);
    try {
      const first = await systemForTurn(bot.id, "what is the origin repo about");
      expect(first).toContain(bot.cwd);
      expect(folderBlock(first)).toContain(bot.cwd);

      const second = await systemForTurn(bot.id, "list its top-level files");
      expect(folderBlock(second)).toBe(folderBlock(first));
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  }, 30_000);

  it("carries the same bytes for two bots pinned to one folder", async () => {
    const folder = projectFolder("Exhibits");
    const plain = await pinnedBot(folder);
    const decorated = await pinnedBot(folder, {
      name: "Discovery",
      title: "Paralegal",
      description: "Reads OCR'd exhibits.",
      section: "Work",
    });
    try {
      const first = await systemForTurn(plain.id, "what is the origin repo about");
      const second = await systemForTurn(decorated.id, "who is BANQUE GENEVOISE SA");
      // genuinely different turns, so the comparison below is not one string twice
      expect(second).not.toEqual(first);
      expect(folderBlock(second)).toBe(folderBlock(first));
    } finally {
      for (const id of [plain.id, decorated.id]) await api("DELETE", `/api/bots/${id}`);
    }
  }, 30_000);

  it("says nothing when the bot is on its own private workspace", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      // the chat opens the files it names from here before its first turn too
      expect(bot.workspaceDir).toBe(join(home, ".orbit", "workspaces", bot.id));
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      // names no folder, so the resolver has nothing to pin either
      const system = await systemForTurn(bot.id, "summarize what we discussed yesterday");
      expect(system).not.toContain(FOLDER_START);
      const listed = await api("GET", "/api/bots?messages=0");
      const current = listed.body.bots.find((entry: { id: string }) => entry.id === bot.id);
      expect(current.workspaceDir).toBe(join(home, ".orbit", "workspaces", bot.id));
      expect(current.tasks[0].cwd).toBe(current.workspaceDir);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  }, 30_000);

  // The other way to reach the private workspace: pinned to it explicitly, so
  // the resolver does return a folder and the guard is what rules it out.
  it("says nothing when the pin is the bot's own private workspace", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const workspace = join(home, ".orbit", "workspaces", bot.id);
      mkdirSync(join(workspace, "memory"), { recursive: true });
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        cwd: workspace,
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);

      const system = await systemForTurn(bot.id, "what is the origin repo about");
      expect(system).not.toContain(FOLDER_START);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  }, 30_000);
});

// F10 for rooms: the room's pinned folder is every on-host member's cwd, so
// the room prompt names it the way the 1:1 prompt does.
describe("room project folder in the system prompt", () => {
  const FOLDER_START = "Your project folder is ";

  const roomSystemForTurn = async (room: { roomId: string; botId: string }, text: string): Promise<string> => {
    rmSync(fakeClaudeDump, { force: true });
    expect((await api("POST", `/api/groups/${room.roomId}/messages`, { text })).status).toBe(202);
    await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 10_000 }).toBe(true);
    const dump = z.object({ argv: z.array(z.string()), systemPrompt: z.string() }).parse(
      JSON.parse(readFileSync(fakeClaudeDump, "utf8")),
    );
    await api("POST", `/api/groups/${room.roomId}/interrupt`);
    await expect.poll(async () => {
      const state = (await api("GET", "/api/bots?messages=0")).body;
      return {
        botBusy: state.bots.find((bot: { id: string }) => bot.id === room.botId)?.busy,
        roomBusyBotId: state.groups.find((group: { id: string }) => group.id === room.roomId)?.busyBotId,
      };
    }, { timeout: 5_000 }).toEqual({ botBusy: false, roomBusyBotId: null });
    expect(dump.argv).toContain("--append-system-prompt-file");
    return dump.systemPrompt;
  };

  const roomWithOneMember = async (name: string, folder?: string, memberFolder?: string) => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    // under the throwaway home so afterAll owns the teardown
    if (memberFolder) mkdirSync(memberFolder, { recursive: true });
    const patchedBot = await api("PATCH", `/api/bots/${bot.id}`, {
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      cwd: memberFolder ?? null,
    });
    expect(patchedBot.status).toBe(200);
    const botCwd = memberFolder ? z.string().parse(patchedBot.body.bot.cwd) : undefined;
    const room = (await api("POST", "/api/groups", {
      name,
      memberIds: [bot.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } },
    })).body.group;
    let cwd: string | undefined;
    if (folder) {
      mkdirSync(folder, { recursive: true });
      const patched = await api("PATCH", `/api/groups/${room.id}`, { cwd: folder });
      expect(patched.status).toBe(200);
      cwd = z.string().parse(patched.body.group.cwd);
    }
    return { roomId: z.string().parse(room.id), botId: z.string().parse(bot.id), cwd, botCwd };
  };

  const remove = async (room: { roomId: string; botId: string }) => {
    await api("DELETE", `/api/groups/${room.roomId}`);
    await api("DELETE", `/api/bots/${room.botId}`);
  };

  it("names the room's pinned folder to a member", async () => {
    const room = await roomWithOneMember("Pinned desk room", join(home, "RoomDesk"));
    try {
      const system = await roomSystemForTurn(room, "what is in the desk folder");
      expect(system).toContain(`${FOLDER_START}${room.cwd}. Look there first`);
    } finally {
      await remove(room);
    }
  }, 30_000);

  it("says nothing in a room with no folder", async () => {
    const room = await roomWithOneMember("Folderless room");
    try {
      const system = await roomSystemForTurn(room, "what is in the desk folder");
      expect(system).toContain('a bot in the room "Folderless room"');
      expect(system).not.toContain(FOLDER_START);
    } finally {
      await remove(room);
    }
  }, 30_000);

  it("names a member's own pinned folder in a room that has none", async () => {
    const room = await roomWithOneMember("Own desk room", undefined, join(home, "MemberDesk"));
    try {
      const system = await roomSystemForTurn(room, "what is in my project folder");
      expect(system).toContain(`${FOLDER_START}${room.botCwd}. Look there first`);
    } finally {
      await remove(room);
    }
  }, 30_000);

  it("the room's folder still overrides a member's own pin", async () => {
    const room = await roomWithOneMember("Shared desk room", join(home, "SharedDesk"), join(home, "OwnDesk"));
    try {
      const system = await roomSystemForTurn(room, "what is in the desk folder");
      expect(system).toContain(`${FOLDER_START}${room.cwd}. Look there first`);
      expect(system).not.toContain(String(room.botCwd));
    } finally {
      await remove(room);
    }
  }, 30_000);

  it("keeps the room prompt byte-identical across consecutive turns", async () => {
    const room = await roomWithOneMember("Steady desk room", join(home, "SteadyDesk"));
    try {
      const first = await roomSystemForTurn(room, "what is in the desk folder");
      const second = await roomSystemForTurn(room, "list its top-level files");
      expect(first).toContain(`${FOLDER_START}${room.cwd}.`);
      expect(second).toBe(first);
    } finally {
      await remove(room);
    }
  }, 30_000);
});

describe("approval chip on the claude CLI", () => {
  const argvForTurn = async (botId: string, text: string): Promise<string[]> => {
    rmSync(fakeClaudeDump, { force: true });
    expect((await api("POST", `/api/bots/${botId}/messages`, { text })).status).toBe(202);
    await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 10_000 }).toBe(true);
    const dump = z.object({ argv: z.array(z.string()) }).parse(
      JSON.parse(readFileSync(fakeClaudeDump, "utf8")),
    );
    await api("POST", `/api/bots/${botId}/interrupt`);
    await expect.poll(async () =>
      (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: { id: string }) => bot.id === botId)?.busy,
    ).toBe(false);
    return dump.argv;
  };

  it("asks before edits under Ask for approval and keeps acceptEdits under Auto", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      // New bots now default to Auto (autoApprove: true) — opt back into
      // Ask mode to exercise it before flipping to Auto below.
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
        autoApprove: false,
      })).status).toBe(200);
      const ask = await argvForTurn(bot.id, "create notes.txt");
      expect(ask[ask.indexOf("--permission-mode") + 1]).toBe("default");
      expect(JSON.parse(ask[ask.indexOf("--settings") + 1]).permissions.ask).toEqual(
        expect.arrayContaining(["Write", "Edit", "Bash"]),
      );

      expect((await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: true })).status).toBe(200);
      const auto = await argvForTurn(bot.id, "create todo.txt");
      expect(auto[auto.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
      expect(auto).not.toContain("--settings");
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  }, 30_000);
});

// A missing folder fails the spawn inside sendTurn, so the turn settles before dispatch returns.
describe("a start that fails before dispatch returns", () => {
  const rows = async (threadId: string) => z.array(z.object({
    id: z.string(),
    role: z.string(),
    kind: z.string(),
    tool: z.object({ ok: z.boolean().optional() }).passthrough().optional(),
  }).passthrough()).parse((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages);
  const replies = async (threadId: string) =>
    (await rows(threadId)).filter((message) => message.role === "bot" && message.kind === "text").length;
  const failures = async (threadId: string) =>
    (await rows(threadId)).filter((message) => message.tool?.ok === false).length;
  const busy = async (botId: string) =>
    (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: { id: string }) => bot.id === botId)?.busy;
  // under the throwaway home: win32 cannot remove a folder while a CLI holds it as its cwd
  const folder = (name: string): string => {
    const path = join(home, name);
    mkdirSync(path, { recursive: true });
    return path;
  };

  it("leaves the bot idle after two in a row, so the rerun and the next send run", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const gone = folder("GoneDesk");
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        cwd: gone,
        modelSelection: { instanceId: "claudeHappy", model: "claude-sonnet-5" },
      })).status).toBe(200);
      removeTestData(gone);
      for (const [index, text] of ["first try", "second try"].entries()) {
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { text })).status).toBe(202);
        await expect.poll(() => failures(bot.threadId), { timeout: 10_000 }).toBe(index + 1);
      }
      await expect.poll(() => busy(bot.id), { timeout: 5_000 }).toBe(false);

      expect((await api("PATCH", `/api/bots/${bot.id}`, { cwd: folder("ChosenDesk") })).status).toBe(200);
      const failed = (await rows(bot.threadId)).filter((message) => message.role === "user").at(-1);
      expect((await api("POST", `/api/bots/${bot.id}/messages/${failed?.id}/edit`, { text: "second try" })).status).toBe(202);
      await expect.poll(() => replies(bot.threadId), { timeout: 10_000 }).toBe(1);
      await expect.poll(() => busy(bot.id), { timeout: 5_000 }).toBe(false);
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "after the fix" })).status).toBe(202);
      await expect.poll(() => replies(bot.threadId), { timeout: 10_000 }).toBe(2);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  }, 60_000);

  it("keeps the room dispatching after one, so the rerun and the next message run", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const desk = folder("MemberDesk");
    expect((await api("PATCH", `/api/bots/${bot.id}`, {
      cwd: desk,
      modelSelection: { instanceId: "claudeHappy", model: "claude-sonnet-5" },
    })).status).toBe(200);
    const room = (await api("POST", "/api/groups", {
      name: "Moved desk room",
      memberIds: [bot.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } },
    })).body.group;
    try {
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "one" })).status).toBe(202);
      await expect.poll(() => replies(room.threadId), { timeout: 10_000 }).toBe(1);
      await expect.poll(() => busy(bot.id), { timeout: 5_000 }).toBe(false);
      // the first turn's CLI keeps the desk, so the member moves to a folder nothing holds
      const gone = folder("MovedDesk");
      expect((await api("PATCH", `/api/bots/${bot.id}`, { cwd: gone })).status).toBe(200);
      removeTestData(gone);
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "two" })).status).toBe(202);
      await expect.poll(() => failures(room.threadId), { timeout: 10_000 }).toBe(1);

      expect((await api("PATCH", `/api/bots/${bot.id}`, { cwd: desk })).status).toBe(200);
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "two" })).status).toBe(202);
      await expect.poll(() => replies(room.threadId), { timeout: 10_000 }).toBe(2);
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "three" })).status).toBe(202);
      await expect.poll(() => replies(room.threadId), { timeout: 10_000 }).toBe(3);
    } finally {
      await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  }, 60_000);
});

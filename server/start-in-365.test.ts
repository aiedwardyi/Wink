import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { harnessFetch as fetch, spawnHarness, stopHarness } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");

type Harness = {
  home: string;
  base: string;
  port: number;
  child: ChildProcess;
  stream: SseRecorder;
  stderr: () => string;
  api: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;
  stop: () => Promise<void>;
};

const activeHarnesses: Harness[] = [];
const tempHomes: string[] = [];

afterEach(async () => {
  while (activeHarnesses.length) {
    const h = activeHarnesses.pop()!;
    await h.stop().catch(() => {});
  }
  while (tempHomes.length) {
    removeTestData(tempHomes.pop()!);
  }
});

async function waitReady(fn: () => Promise<boolean>, what: string) {
  await vi.waitFor(async () => expect(await fn(), what).toBe(true), { timeout: 25_000 });
}

async function startServer(opts: {
  home?: string;
  authFile?: string;
  promptLog?: string;
  desktopDir?: string;
  downloadsDir?: string;
  seed?: (home: string) => void;
} = {}): Promise<Harness> {
  const home = opts.home ?? createFixtureHome("omb-start365-");
  if (!tempHomes.includes(home)) tempHomes.push(home);
  const orbitDir = join(home, ".orbit");
  mkdirSync(orbitDir, { recursive: true });
  opts.seed?.(home);

  const claudeEnv: Record<string, string> = { FAKE_CLAUDE_MODE: "stream" };
  if (opts.authFile) claudeEnv.FAKE_CLAUDE_AUTH_FILE = opts.authFile;
  if (opts.promptLog) claudeEnv.FAKE_CLAUDE_PROMPT_LOG = opts.promptLog;

  if (!existsSync(join(orbitDir, "config.json"))) {
    writeFileSync(join(orbitDir, "config.json"), JSON.stringify({
      profile: { name: "Alex" },
      instances: {
        claude: {
          driver: "claudeAgent",
          environment: claudeEnv,
          config: { cli: `"${process.execPath}" "${FAKE_CLAUDE}"`, permissionMode: "bypassPermissions" },
        },
      },
    }));
  }

  const port = await freePortBlock([0, 1]);
  const base = `http://127.0.0.1:${port}`;
  let stderr = "";
  const child = spawnHarness(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: join(SERVER_DIR, ".."),
    env: {
      ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"]
        .flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, "AppData", "Roaming"),
      LOCALAPPDATA: join(home, "AppData", "Local"),
      CODEX_HOME: join(home, ".codex"),
      OMB_PORT: String(port),
      ...(opts.desktopDir ? { OMB_DESKTOP_DIR: opts.desktopDir } : {}),
      ...(opts.downloadsDir ? { OMB_DOWNLOADS_DIR: opts.downloadsDir } : {}),
    },
  });
  child.stdout?.resume();
  child.stderr?.on("data", (chunk) => { stderr += String(chunk); });

  await waitReady(async () => {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}: ${stderr}`);
    return fetch(`${base}/api/health`).then((res) => res.ok, () => false);
  }, "server /api/health");

  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let parsed: any = text;
    try { parsed = JSON.parse(text); } catch {}
    return { status: res.status, body: parsed };
  };

  const stream = await openSse(`${base}/api/events`);
  const harness: Harness = {
    home,
    base,
    port,
    child,
    stream,
    stderr: () => stderr,
    api,
    async stop() {
      stream.close();
      await stopHarness(child);
    },
  };
  activeHarnesses.push(harness);
  return harness;
}

describe("start page persistence, sync, upgrade, auth, and duo on the real server", () => {
  it("closed stays closed after a restart and syncs to the person's other PC", async () => {
    const syncFolder = createFixtureHome("omb-sync365-");
    tempHomes.push(syncFolder);

    // PC 1 starts fresh and attaches the shared sync folder
    let pc1 = await startServer();
    expect((await pc1.api("PUT", "/api/profile-sync", { folder: syncFolder })).status).toBe(200);
    expect((await pc1.api("GET", "/api/about-you")).body.startCard).toBe("show");
    const bot1 = (await pc1.api("POST", "/api/bots")).body.bot;
    expect((await pc1.api("GET", "/api/about-you")).body.startCard).toBeUndefined();
    expect((await pc1.api("GET", `/api/about-you?bot=${bot1.id}`)).body.startCard).toBe("show");

    // Close the start page on PC 1 -> SSE broadcasts close
    const closedFrame = pc1.stream.until((f) => f.kind === "start-card.closed", 10_000);
    expect((await pc1.api("POST", `/api/about-you/start-card?bot=${bot1.id}&thread=${bot1.threadId}`)).status).toBe(200);
    await closedFrame;

    // Restart PC 1 -> stays closed on the same bot and on a brand-new bot
    const pc1Home = pc1.home;
    await pc1.stop();
    pc1 = await startServer({ home: pc1Home });
    expect((await pc1.api("GET", `/api/about-you?bot=${bot1.id}`)).body.startCard).not.toBe("show");
    const bot1b = (await pc1.api("POST", "/api/bots")).body.bot;
    expect((await pc1.api("GET", `/api/about-you?bot=${bot1b.id}`)).body.startCard).toBe("closed");

    // PC 2 (fresh home) attaches the same sync folder -> also closed
    const pc2 = await startServer();
    expect((await pc2.api("PUT", "/api/profile-sync", { folder: syncFolder })).status).toBe(200);
    const bot2 = (await pc2.api("POST", "/api/bots")).body.bot;
    expect((await pc2.api("GET", `/api/about-you?bot=${bot2.id}`)).body.startCard).toBe("closed");
  }, 60_000);

  it("one X holds for good on both PCs, also where the page came back once after the update", async () => {
    const syncFolder = createFixtureHome("omb-sync365-");
    tempHomes.push(syncFolder);
    // What 1.0.367 leaves behind, and writes again as long as one PC still runs it: a close that names no chat.
    const old = (folder: string) => {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "start-card-closed"), "");
    };
    const shared = join(syncFolder, "memory");
    old(shared);
    const updated = async (home?: string) => {
      const pc = await startServer({ home, seed: home ? undefined : (made) => old(join(made, ".orbit", "about-you")) });
      if (!home) expect((await pc.api("PUT", "/api/profile-sync", { folder: syncFolder })).status).toBe(200);
      return pc;
    };
    const offer = async (pc: Harness) => {
      const { bot } = (await pc.api("POST", "/api/bots")).body;
      return { bot, page: (await pc.api("GET", `/api/about-you?bot=${bot.id}`)).body.startCard };
    };
    let pcs = [await updated(), await updated()];
    const [first, second] = [await offer(pcs[0]!), await offer(pcs[1]!)];
    expect([first.page, second.page]).toEqual(["show", "show"]);

    expect((await pcs[0]!.api("POST", `/api/about-you/start-card?bot=${first.bot.id}&thread=${first.bot.threadId}`)).status).toBe(200);
    for (const _start of ["running", "restarted", "restarted again"]) {
      old(shared);
      expect([(await offer(pcs[0]!)).page, (await offer(pcs[1]!)).page]).toEqual(["closed", "closed"]);
      const homes = pcs.map((pc) => pc.home);
      await Promise.all(pcs.map((pc) => pc.stop()));
      pcs = [await updated(homes[0]), await updated(homes[1])];
    }
    // Each PC knows it by itself: the folder may go.
    for (const pc of pcs) {
      expect((await pc.api("DELETE", "/api/profile-sync")).status).toBe(200);
      expect((await offer(pc)).page).toBe("closed");
    }
  }, 120_000);

  it("whoever closed the six older starters still gets the start page after updating", async () => {
    const server = await startServer({
      seed(home) {
        const aboutDir = join(home, ".orbit", "about-you");
        mkdirSync(aboutDir, { recursive: true });
        writeFileSync(join(aboutDir, "start-card-closed"), "old-thread");
      },
    });
    const bot = (await server.api("POST", "/api/bots")).body.bot;
    const about = (await server.api("GET", `/api/about-you?bot=${bot.id}`)).body;
    expect(about.startCard).toBe("show");
  }, 40_000);

  it("an old user with existing chat history sees the start page in a new chat until its X", async () => {
    // Existing Wink user: already has a bot and past conversation messages on disk before updating
    const home = createFixtureHome("omb-olduser365-");
    tempHomes.push(home);
    let server = await startServer({ home });
    await waitReady(async () => {
      const list = (await server.api("GET", "/api/instances")).body.instances;
      return list.some((i: any) => i.instanceId === "claude" && i.snapshot?.state === "available");
    }, "claude ready");

    const oldBot = (await server.api("POST", "/api/bots")).body.bot;
    await server.api("PATCH", `/api/bots/${oldBot.id}`, { name: "Nova", modelSelection: { instanceId: "claude", model: "claude-fake" } });
    const done = server.stream.until((f) => f.kind === "runtime" && f.event?.threadId === oldBot.threadId && f.event?.type === "turn.completed", 15_000);
    expect((await server.api("POST", `/api/bots/${oldBot.id}/messages`, { text: "Hello from 1.0.363" })).status).toBe(202);
    await done;

    // Simulate updating & restarting Wink without ever clicking X on the old start card
    await server.stop();
    server = await startServer({ home });
    const freshBot = (await server.api("POST", "/api/bots")).body.bot;
    const offer = async (id: string) => (await server.api("GET", `/api/about-you?bot=${id}`)).body.startCard;
    expect(await offer(freshBot.id)).toBe("show");
    // A window of 1.0.367 closes without naming a chat once three lines were typed.
    await server.api("POST", `/api/about-you/start-card?bot=${freshBot.id}`);
    expect(await offer(freshBot.id)).toBe("show");
    expect((await server.api("POST", `/api/about-you/start-card?bot=${freshBot.id}&thread=${freshBot.threadId}`)).status).toBe(200);
    const next = (await server.api("POST", "/api/bots")).body.bot;
    expect(await offer(next.id)).toBe("closed");
  }, 50_000);

  it("handles no AI signed in and an AI signing in halfway, then completes a real turn", async () => {
    const home = createFixtureHome("omb-auth365-");
    tempHomes.push(home);
    const authFile = join(home, "auth.json");
    writeFileSync(authFile, JSON.stringify({ loggedIn: false }));

    const server = await startServer({ home, authFile });
    await waitReady(async () => {
      const claude = (await server.api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "claude");
      return claude?.snapshot?.state === "available" && claude?.snapshot?.authenticated === false;
    }, "claude unauthenticated");

    // Sign in halfway
    writeFileSync(authFile, JSON.stringify({ loggedIn: true }));
    await server.api("POST", "/api/instances/refresh").catch(() => {});
    await waitReady(async () => {
      const claude = (await server.api("GET", "/api/instances?refresh=1")).body.instances.find((i: any) => i.instanceId === "claude");
      return claude?.snapshot?.state === "available" && claude?.snapshot?.authenticated === true;
    }, "claude authenticated");

    const bot = (await server.api("POST", "/api/bots")).body.bot;
    await server.api("PATCH", `/api/bots/${bot.id}`, { name: "Nova", modelSelection: { instanceId: "claude", model: "claude-fake" } });
    const done = server.stream.until((f) => f.kind === "runtime" && f.event?.threadId === bot.threadId && f.event?.type === "turn.completed", 15_000);
    expect((await server.api("POST", `/api/bots/${bot.id}/messages`, { text: "Say hello" })).status).toBe(202);
    await done;

    const saved = (await server.api("GET", "/api/bots")).body.bots.find((b: any) => b.id === bot.id);
    expect(saved.messages.some((m: any) => m.role === "bot" && m.kind === "text")).toBe(true);
  }, 50_000);

  it("creates one real two-bot duo group across overlapping starts and survives restart", async () => {
    const server = await startServer();
    const lead = (await server.api("POST", "/api/bots")).body.bot;
    await server.api("PATCH", `/api/bots/${lead.id}`, { name: "Nova", modelSelection: { instanceId: "claude", model: "claude-fake" } });

    const payload = {
      name: "Bot duo",
      memberIds: [lead.id],
      duo: true,
      locale: "en",
      setup: { bulletin: "", defaultResponder: { kind: "everyone" } },
    };
    const [r1, r2] = await Promise.all([
      server.api("POST", "/api/groups", payload),
      server.api("POST", "/api/groups", payload),
    ]);
    expect([200, 201]).toContain(r1.status);
    expect([200, 201]).toContain(r2.status);
    expect([r1.status, r2.status]).toContain(201);
    expect(r1.body.group.id).toBe(r2.body.group.id);
    expect(r1.body.group.memberIds).toHaveLength(2);
    expect(existsSync(r1.body.game)).toBe(true);
    expect(readFileSync(r1.body.game, "utf8")).toContain("Star Hop");

    // Restart server halfway -> group and bots stay intact
    const home = server.home;
    await server.stop();
    const restarted = await startServer({ home });
    const after = (await restarted.api("GET", "/api/bots")).body;
    expect(after.groups.filter((g: any) => g.id === r1.body.group.id)).toHaveLength(1);
    expect(after.bots.filter((b: any) => r1.body.group.memberIds.includes(b.id))).toHaveLength(2);
  }, 50_000);
});

import type { ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";

import { waitForExit } from "./testing/cleanup.ts";
import { spawnTestNode } from "./testing/harness-auth.ts";
import { createFixtureHome } from "./testing/test-home.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const FAKE_ACP = join(root, "server/testing/fake-acp-cli.ts");
let child: ChildProcess | undefined;
let stderr = "";

afterEach(async () => {
  await waitForExit(child, { signal: "SIGTERM" });
  child = undefined;
});

async function freePort(): Promise<number> {
  const listener = createServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const port = z.object({ port: z.number() }).parse(listener.address()).port;
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  return port;
}

type Body = { fromBotId: string; label: string; command: string; cwd: string } | { text: string } | { modelSelection: { instanceId: string; model: string } };

async function start() {
  const home = createFixtureHome("held-spawns-route-");
  mkdirSync(join(home, ".grok"));
  writeFileSync(join(home, ".grok", "auth.json"), JSON.stringify({ account: { key: "test-key" } }));
  mkdirSync(join(home, "data"));
  mkdirSync(join(home, "ui"));
  writeFileSync(join(home, "ui/index.html"), "<h1>shell</h1>");
  // a turn held open until Stop, whatever engines the machine has
  chmodSync(FAKE_ACP, 0o755);
  writeFileSync(join(home, "data/config.json"), JSON.stringify({
    instances: { held: { driver: "grokAgent", environment: { FAKE_ACP_MODE: "hang" }, config: { cli: FAKE_ACP, fullAuto: true } } },
  }));
  const port = await freePort();
  stderr = "";
  child = spawnTestNode(process.execPath, [join(root, "server/index.ts")], {
    cwd: root,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      HOME: home, USERPROFILE: home, OMB_DATA_DIR: join(home, "data"),
      OMB_STATIC_DIR: join(home, "ui"), OMB_PORT: String(port), OMB_WEBHOOK_PORT: "0",
      ORBIT_REMOTE_AUTO: "0", ORBIT_RELAY: "0", ORBIT_NO_WSL: "1",
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  child.stdout!.resume();
  child.stderr!.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000); });
  const token = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`token timed out: ${stderr}`)), 30_000);
    child!.on("message", (value) => {
      const message = z.object({ type: z.literal("orbit:api-token"), token: z.string() }).safeParse(value);
      if (!message.success) return;
      clearTimeout(timer);
      resolve(message.data.token);
    });
    child!.once("exit", () => {
      clearTimeout(timer);
      reject(new Error(`harness exited: ${stderr}`));
    });
  });
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(500) });
      if (response.ok) break;
    } catch {}
    if (Date.now() > deadline) throw new Error(`harness did not start: ${stderr}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return async (method: string, path: string, body?: Body) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
    return z.object({}).passthrough().parse(await response.json());
  };
}

const Bot = z.object({ id: z.string(), busy: z.boolean().optional(), messages: z.array(z.object({ kind: z.string(), noteType: z.string().optional(), quiet: z.boolean().optional() })) });

it("sends a worker spawn held on the playbook even when a plain spawn passes later in the turn", async () => {
  const api = await start();
  const bot = async (id: string) => z.object({ bots: z.array(Bot) }).parse(await api("GET", "/api/bots?messages=30")).bots.find((each) => each.id === id)!;
  const until = async (id: string, busy: boolean) => {
    for (let tries = 0; tries < 400 && Boolean((await bot(id)).busy) !== busy; tries++) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(Boolean((await bot(id)).busy)).toBe(busy);
  };
  const spawn = (id: string, command: string) => api("POST", "/api/internal/spawn-usage", { fromBotId: id, label: "w", command, cwd: "C:\\w" });
  const { id } = z.object({ bot: z.object({ id: z.string() }) }).parse(await api("POST", "/api/bots")).bot;
  const pinned = await api("PATCH", `/api/bots/${id}`, { modelSelection: { instanceId: "held", model: "fake-model" } });
  expect(z.object({ bot: z.object({ modelSelection: z.object({ instanceId: z.string() }) }) }).parse(pinned).bot.modelSelection.instanceId).toBe("held");
  expect(await api("POST", `/api/bots/${id}/messages`, { text: "hello" })).toMatchObject({ ok: true });
  await until(id, true);
  expect((await spawn(id, 'claude "build the login page"')).hold).toContain("has not read the worker playbook");
  expect((await spawn(id, "npm run dev")).hold).toBeUndefined();
  await api("POST", `/api/bots/${id}/interrupt`);
  await until(id, false);
  await expect.poll(async () => (await bot(id)).messages.filter((message) => message.noteType === "held-spawn")).toMatchObject([{ quiet: true }]);
}, 120_000);

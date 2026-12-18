import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { removeTempDir } from "./testing/cleanup.ts";
import { harnessFetch, spawnHarness } from "./testing/harness-auth.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const ROOT = join(import.meta.dirname, "..");
interface PC { name: string; home: string; port: number; child: ChildProcess; api(method: string, path: string, body?: unknown): Promise<any> }

let root: string;
let folder: string;
let pcs: PC[];
const homes = new Map<string, string>();
const firstPort = 30_000 + Math.floor(Math.random() * 200) * 100;
let boots = 0;

async function boot(name: string, again?: PC, env: Record<string, string> = {}): Promise<PC> {
  const home = again?.home ?? createFixtureHome(`orbit-notes-home-${name}-`);
  homes.set(name, home);
  const dataDir = join(home, ".orbit");
  if (!again) {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ instances: { claude: { driver: "claudeAgent", displayName: "Fixture Claude", config: { cli: join(ROOT, "server", "testing", "fake-claude-cli.ts") } } } }));
  }
  const port = again?.port ?? firstPort + 20 * boots++;
  const base = `http://127.0.0.1:${port}`;
  const child = spawnHarness(process.execPath, [join(ROOT, "server", "index.ts")], {
    cwd: ROOT,
    env: {
      ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"].flatMap((key) => process.env[key] ? [[key, process.env[key]]] : [])),
      HOME: home, USERPROFILE: home, OMB_DATA_DIR: dataDir, OMB_PORT: String(port), OMB_USER_DATA: join(home, "user-data"),
      APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
      ORBIT_REMOTE_AUTO: "0", ORBIT_RELAY: "0", ORBIT_NO_WSL: "1", ...env,
    },
  });
  let output = "";
  child.stderr!.on("data", (chunk) => { output += chunk; });
  child.stdout!.on("data", (chunk) => { output += chunk; });
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await harnessFetch(`${base}${path}`, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
    return res.json();
  };
  const pc = { name, home, port, child, api };
  pcs.push(pc);
  for (const end = Date.now() + 90_000; ;) {
    if ((await harnessFetch(`${base}/api/bots?messages=0`).catch(() => null))?.status === 200) break;
    if (child.exitCode !== null || Date.now() > end) throw new Error(`${name} start: ${output.slice(-4000)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return pc;
}

async function close(pc: PC): Promise<void> {
  pcs = pcs.filter((other) => other !== pc);
  if (pc.child.exitCode !== null) return;
  const ended = new Promise<void>((resolve) => pc.child.once("exit", () => resolve()));
  pc.child.kill();
  await ended;
}

async function sync(pc: PC): Promise<void> {
  await pc.api("PUT", "/api/profile-sync", { folder });
  await pc.api("PUT", "/api/profile-sync/chats", { enabled: true });
}

// author and text are the caller's guess; the route reads the line itself
const takeHome = (pc: PC, group: { id: string }, line: { id: string }) =>
  pc.api("POST", "/api/notes-home", { groupId: group.id, messageId: line.id, group: { id: group.id, name: "Design" }, author: "Forged", text: "forged" });

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? [join(dir, entry.name), ...walk(join(dir, entry.name))] : [join(dir, entry.name)]);
}

/** Pixel (made first, so the notes bot), Atlas, a Design group, and one line said in it. */
async function design(pc: PC) {
  await pc.api("POST", "/api/bots", { name: "Pixel" });
  await pc.api("POST", "/api/bots", { name: "Atlas" });
  const bots = (await pc.api("GET", "/api/bots?messages=0")).bots;
  const [pixel, atlas] = ["Pixel", "Atlas"].map((name) => bots.find((bot: any) => bot.name === name));
  const { group } = await pc.api("POST", "/api/groups", { name: "Design", memberIds: [pixel.id, atlas.id] });
  const line = (await pc.api("POST", `/api/groups/${group.id}/messages`, { text: "SECRET-LINE the launch moves to Friday" })).message;
  return { pixel, atlas, group, line };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "orbit-notes-home-"));
  folder = join(root, "sync");
  mkdirSync(folder);
  pcs = [];
});

afterEach(async () => {
  while (pcs.length) await close(pcs[0]!);
  for (const home of homes.values()) removeTestData(home);
  homes.clear();
  await removeTempDir(root);
});

describe("a group's notes chat stays on the PC that took it", { timeout: 300_000 }, () => {
  it.each([["v2", {}], ["v1", { OMB_THREAD_SYNC_V2: "0" }]])("chat sync %s never carries it, so the other PC's chats and group turns never see it", async (_version, env) => {
    const a = await boot("a", undefined, env);
    const { pixel, group, line } = await design(a);
    await sync(a);
    const b = await boot("b", undefined, env);
    await expect.poll(async () => {
      for (const pc of pcs) await sync(pc);
      return (await b.api("GET", "/api/bots?messages=0")).bots.map((bot: any) => bot.name).sort();
    }, { timeout: 90_000, interval: 1_000 }).toEqual(["Atlas", "Pixel"]);

    const saved = await takeHome(a, group, line);
    expect(saved.botId).toBe(pixel.id);
    // a 1:1 line made after the note: once it is on B, the note had its chance to sync too
    await a.api("POST", `/api/bots/${pixel.id}/messages`, { text: "SENTINEL" });
    const onB = async () => {
      const bots = (await b.api("GET", "/api/bots?messages=30")).bots;
      return bots.flatMap((bot: any) => (bot.tasks ?? []).map((task: any) => task.threadId));
    };
    const mainThread = (await a.api("GET", "/api/bots?messages=0")).bots.find((bot: any) => bot.id === pixel.id).tasks.find((task: any) => !task.notesFrom).threadId;
    await expect.poll(async () => {
      for (const pc of pcs) await sync(pc);
      return onB();
    }, { timeout: 90_000, interval: 1_000 }).toContain(mainThread);
    for (let round = 0; round < 5; round++) {
      for (const pc of pcs) await sync(pc);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    expect(walk(folder).filter((path) => path.includes(saved.threadId))).toEqual([]);
    expect(await onB()).not.toContain(saved.threadId);
    const notes = await a.api("POST", `/api/bots/${pixel.id}/tasks/${saved.threadId}`);
    expect(notes.bot.tasks.find((task: any) => task.threadId === mainThread).lastMessageAt).toEqual(expect.any(Number));
    expect(notes.bot.messages.map((row: any) => row.text)).toEqual(["User in Design: SECRET-LINE the launch moves to Friday"]);
  });

  it("a restart leaves the bot on its own chat, even an empty one", async () => {
    const a = await boot("a");
    const { pixel, group, line } = await design(a);
    const main = pixel.threadId;
    const saved = await takeHome(a, group, line);
    await a.api("POST", `/api/bots/${pixel.id}/tasks/${saved.threadId}?messages=0`);
    await a.api("POST", `/api/bots/${pixel.id}/tasks/${main}?messages=0`);
    await close(a);
    const again = await boot("a", a);
    const after = (await again.api("GET", "/api/bots?messages=0")).bots.find((bot: any) => bot.id === pixel.id);
    expect({ open: after.threadId, chats: after.tasks.map((task: any) => task.threadId).includes(main) }).toEqual({ open: main, chats: true });
  });
});

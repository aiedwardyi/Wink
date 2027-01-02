import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, expect, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import { closeMessageDb } from "../message-db.ts";
import { Store } from "../store.ts";
import { waitForExit } from "./cleanup.ts";
import { harnessFetch, spawnHarness, stopHarness } from "./harness-auth.ts";
import { freePort } from "./ports.ts";
import { testHome } from "./test-home.ts";

export const root = resolve(import.meta.dirname, "../..");
export const home = testHome();
const cli = join(root, "server", "testing", "fake-codex-app-server.ts");
export const listed = (engine: string) => join(home, `${engine}-listed`);
export const turnLog = join(home, "turns.ndjson");
export const prompts = (): string[] => existsSync(turnLog) ? readFileSync(turnLog, "utf8").trim().split("\n").map((line) => JSON.parse(line).text) : [];
const engine = (name: string, environment = {}) => ({ driver: "codex", environment: { FAKE_CODEX_MODELS_AFTER: listed(name), FAKE_CODEX_TURN_LOG: turnLog, ...environment }, config: { cli, fullAuto: true } });
export const on = (instanceId: string) => ({ instanceId, model: "gpt-fake-default" });
// what the page shows Continue for
export const offered = (record: any) => ["crash", "shutdown"].includes(record?.flushReason) && record.instructionId !== record.settledInstructionId;
export let child: ChildProcess | undefined;

afterEach(async () => { await stopHarness(child); closeMessageDb(); });

export function seed<T>(make: (store: Store) => T, environment = {}): T {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ instances: { codex: engine("codex", environment), slower: engine("slower", environment) } }));
  for (const path of [listed("codex"), listed("slower"), turnLog]) rmSync(path, { force: true });
  const store = new Store(() => on("codex"));
  const made = make(store);
  store.flushSaves();
  closeMessageDb();
  return made;
}

export async function boot(exitAt?: string, waitFor: "health" | "exit" = "health", environment = {}) {
  const base = `http://127.0.0.1:${await freePort()}`;
  let stderr = "";
  const started = child = spawnHarness(process.execPath, [...exitAt ? ["--import", new URL("./exit-at-hook.ts", import.meta.url).href] : [], join(root, "server", "index.ts")], {
    cwd: root,
    env: {
      ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"].flatMap((key) => process.env[key] ? [[key, process.env[key]]] : [])),
      HOME: home, USERPROFILE: home, OMB_DATA_DIR: DATA_DIR, OMB_PORT: new URL(base).port, OMB_USER_DATA: join(home, "user-data"),
      APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
      ORBIT_REMOTE_AUTO: "0", ORBIT_RELAY: "0", ORBIT_NO_WSL: "1", ...exitAt && { EXIT_AT: exitAt }, ...environment,
    },
  });
  started.stderr!.on("data", (chunk) => { stderr += chunk; });
  const call = async (method: string, path: string, body?: object, headers = {}): Promise<{ status: number; body: any }> => {
    const res = await harnessFetch(`${base}/api/${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  await vi.waitFor(async () => {
    if (waitFor === "exit") return expect(started.signalCode ?? started.exitCode).not.toBeNull();
    if (started.exitCode !== null) throw new Error(`server exited: ${stderr.slice(-4000)}`);
    expect((await call("GET", "health")).status).toBe(200);
  }, { timeout: 60_000, interval: 50 });
  const chats = async () => (await call("GET", "bots?messages=200")).body;
  const find = async (id: string) => { const all = await chats(); return all.bots.find((bot: any) => bot.id === id) ?? all.groups.find((group: any) => group.id === id); };
  const record = async (id: string) => { const chat = await find(id); return chat.tasks.find((task: any) => task.threadId === chat.threadId)?.taskState; };
  const answers = async (id: string) => (await find(id)).messages.filter((row: any) => row.role === "bot" && row.kind === "text" && row.text).length;
  const asked = async (id: string) => (await find(id)).messages.filter((row: any) => row.role === "user").map((row: any) => row.text);
  return { base, call, find, record, answers, asked };
}

export const end = { closed: () => stopHarness(child), killed: async () => { child!.kill("SIGKILL"); await waitForExit(child); } };
export const settled = (app: Awaited<ReturnType<typeof boot>>, id: string) => vi.waitFor(async () => {
  const chat = await app.find(id);
  expect(chat.working ?? chat.busy ?? false).toBe(false);
}, { timeout: 60_000, interval: 100 });

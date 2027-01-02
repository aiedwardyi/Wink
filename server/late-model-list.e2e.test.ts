// The server answers before Codex has listed its models, and whatever judges by that list waits for it.
import type { ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { createSyncOperation, loadProfileSyncSettings, markSynced, saveProfileSyncSettings, syncedModelFields, writeSyncOperation } from "./profile-sync.ts";
import { Store } from "./store.ts";
import { harnessFetch, spawnHarness, stopHarness } from "./testing/harness-auth.ts";
import { freePort } from "./testing/ports.ts";
import { testHome } from "./testing/test-home.ts";

const root = resolve(import.meta.dirname, "..");
const home = testHome();
const listed = join(home, "models-listed");
const LIVE_ONLY = "gpt-page-two";
const base = `http://127.0.0.1:${await freePort()}`;
let child: ChildProcess;
let stderr = "";
let synced = "";
let switched = "";
let ready = "";
let held = "";

function seed(): void {
  mkdirSync(home, { recursive: true });
  const cli = join(root, "server", "testing", "fake-codex-app-server.ts");
  chmodSync(cli, 0o755);
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ instances: { codex: { driver: "codex", environment: { FAKE_CODEX_MODELS_AFTER: listed }, config: { cli, fullAuto: true } }, quick: { driver: "codex", config: { cli, fullAuto: true } } } }));
  const store = new Store(() => ({ instanceId: "codex", model: "gpt-fake-default" }));
  synced = store.createBot({ name: "Synced" }, { seedMessages: false }).id;
  switched = store.createBot({ name: "Switched" }, { seedMessages: false }).id;
  ready = store.createBot({ name: "Ready", modelSelection: { instanceId: "quick", model: "gpt-fake-default" } }, { seedMessages: false }).id;
  held = store.createBot({ name: "Held" }, { seedMessages: false }).id;
  store.flushSaves();
  // Another PC moved the synced bot to a model that only the live list has.
  const folder = join(home, "drive");
  const settings = loadProfileSyncSettings(DATA_DIR);
  const key = { entity: "bot", entityId: "bot-shared" } as const;
  markSynced(settings.syncedHashes, { ...key, changes: syncedModelFields(store.bot(synced)!, () => "codex") });
  saveProfileSyncSettings(DATA_DIR, { ...settings, folder, syncChats: true, botMap: { [synced]: key.entityId } });
  writeSyncOperation(folder, createSyncOperation({
    ...key, deviceId: "pc-b", operationId: "moved", sequence: 1, recordedAt: Date.now(),
    changes: { name: "Synced", instanceId: "codex", model: LIVE_ONLY },
  }));
}

type BotEdit = { name?: string; modelSelection: { instanceId: string; model: string }; requireAvailableModel: boolean };
type Paint = { desktop: boolean; label: string; chatPaint: number; displayMode: string; visibility: string; userAgent: string };
const call = async (method: string, path: string, body?: BotEdit | Paint | { text: string }): Promise<{ status: number; body: any }> => {
  const res = await harnessFetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};
type Line = { role: string; kind: string; text?: string };
const linesOf = async (id: string): Promise<Line[]> => (await call("GET", "/api/bots?messages=200")).body.bots.find((bot: { id: string }) => bot.id === id).messages;
const answered = (row: Line) => row.role === "bot" && row.kind === "text" && Boolean(row.text);
const modelOf = async (id: string) => (await call("GET", "/api/bots")).body.bots.find((bot: { id: string }) => bot.id === id).modelSelection.model;

beforeAll(async () => {
  seed();
  child = spawnHarness(process.execPath, [join(root, "server", "index.ts")], {
    cwd: root,
    env: {
      ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"].flatMap((key) => process.env[key] ? [[key, process.env[key]]] : [])),
      HOME: home, USERPROFILE: home, OMB_DATA_DIR: DATA_DIR, OMB_PORT: new URL(base).port, OMB_USER_DATA: join(home, "user-data"),
      APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
      ORBIT_REMOTE_AUTO: "0", ORBIT_RELAY: "0", ORBIT_NO_WSL: "1",
    },
  });
  child.stderr!.on("data", (chunk) => { stderr += chunk; });
}, 30_000);

afterAll(async () => { await stopHarness(child); });

it("answers before Codex has listed its models, and nothing that needs the list is refused or dropped", async () => {
  // The list comes only once this test says so, so a server that waits for it never gets this far with a live-only model.
  await vi.waitFor(async () => {
    if (child.exitCode !== null) throw new Error(`server exited: ${stderr.slice(-4000)}`);
    expect((await call("GET", "/api/health")).status).toBe(200);
  }, { timeout: 60_000, interval: 50 });

  // The first sync pass starts once the page has painted.
  expect((await call("POST", "/api/diag/cold-open", { desktop: true, label: "open", chatPaint: 1, displayMode: "standalone", visibility: "visible", userAgent: "test" })).status).toBe(200);

  const done: string[] = [];
  const pending = <T>(name: string, work: Promise<T>) => work.finally(() => done.push(name));
  const selection = { modelSelection: { instanceId: "codex", model: LIVE_ONLY }, requireAvailableModel: true };
  const created = pending("create", call("POST", "/api/bots", { name: "Made early", ...selection }));
  const moved = pending("switch", call("PATCH", `/api/bots/${switched}`, selection));
  const picker = pending("picker", call("GET", "/api/instances"));
  expect(await modelOf(synced)).toBe("gpt-fake-default");
  expect(await modelOf(switched)).toBe("gpt-fake-default");
  expect(done).toEqual([]);

  // a message is answered once it is saved, only its turn waits, and only for its own bot's engine
  expect((await call("POST", `/api/bots/${ready}/messages`, { text: "Hello" })).status).toBe(202);
  expect((await call("POST", `/api/bots/${held}/messages`, { text: "Hello" })).status).toBe(202);
  await vi.waitFor(async () => expect((await linesOf(ready)).some(answered)).toBe(true), { timeout: 30_000, interval: 100 });
  expect((await linesOf(held)).map((row) => row.role)).toEqual(["user"]);
  expect((await call("POST", `/api/bots/${held}/prewarm`)).body).toMatchObject({ ok: true, prepared: false });
  expect((await call("POST", "/api/team/active")).status).toBe(200);
  expect(done).toEqual([]);

  writeFileSync(listed, "");
  await vi.waitFor(async () => expect((await linesOf(held)).some(answered)).toBe(true), { timeout: 30_000, interval: 100 });
  expect(await created).toMatchObject({ status: 201, body: { bot: { modelSelection: { model: LIVE_ONLY } } } });
  expect(await moved).toMatchObject({ status: 200, body: { bot: { modelSelection: { model: LIVE_ONLY } } } });
  const codex = (await picker).body.instances.find((row: { instanceId: string }) => row.instanceId === "codex");
  expect(codex.models.options.map((option: { id: string }) => option.id)).toContain(LIVE_ONLY);
  await vi.waitFor(async () => expect(await modelOf(synced)).toBe(LIVE_ONLY), { timeout: 30_000, interval: 100 });
}, 120_000);

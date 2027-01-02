// Updating an AI leaves its older versions, and every file beside it, to that AI's own installer:
// Wink removes nothing after an update, and ignores the list an earlier build saved for removal.
// engine-update-hook.ts swaps the installer for the fake installs under this test's home.
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

import { fakeEngineInstall } from "./testing/fake-engine-install.ts";
import { harnessFetch as fetch, spawnHarness as spawn } from "./testing/harness-auth.ts";
import { freePort } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const FAKE_CODEX = join(SERVER_DIR, "testing", "fake-codex-app-server.ts");
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const windows = process.platform === "win32";
const exe = (name: string) => (windows ? name + ".exe" : name);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let child: ChildProcess;
let home: string;
let stderr = "";
let codexRelease: string;
let savedRow: string;
let aside: string[];
let pinned: string;

const update = async (instanceId: string) => {
  const res = await fetch(`${BASE}/api/instances/${instanceId}/update`, { method: "POST" });
  return { status: res.status, body: await res.json() };
};
const fakeCli = (script: string) => `"${process.execPath}" "${script}"`;

beforeAll(async () => {
  home = createFixtureHome("omb-update-leftovers-");
  const data = join(home, ".orbit");
  mkdirSync(data, { recursive: true });
  const codex = fakeEngineInstall("codex", home, "1.0.0");
  const grok = fakeEngineInstall("grokAgent", home, "1.0.0");
  const claude = fakeEngineInstall("claudeAgent", home, "1.0.0");
  codexRelease = join(home, ".codex", "packages", "standalone", "releases", "1.0.0-fake-target");
  // Another tool's backup and folder that share a name with one of Grok's launchers.
  aside = [join(grok.bin, exe("agent") + ".old.1"), join(grok.bin, "agent.old", "notes.txt")];
  mkdirSync(dirname(aside[1]!), { recursive: true });
  for (const path of aside) writeFileSync(path, "another tool");
  // An older Claude prefix first on PATH: a broken launcher beside versions someone pinned there.
  const prefix = join(home, "tools");
  mkdirSync(join(prefix, "bin"), { recursive: true });
  writeFileSync(join(prefix, "bin", windows ? "claude.cmd" : "claude"), windows ? "@exit /b 1\r\n" : "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  pinned = join(prefix, "share", "claude", "versions", "1.0.0");
  for (const version of ["1.0.0", "2.0.0"]) {
    mkdirSync(join(prefix, "share", "claude", "versions"), { recursive: true });
    writeFileSync(join(prefix, "share", "claude", "versions", version), "pinned");
  }
  // The removal list an earlier build saved.
  savedRow = join(home, "kept-by-user.txt");
  writeFileSync(savedRow, "mine");
  writeFileSync(join(data, "engine-leftovers.json"), JSON.stringify([{ kind: "codex", cli: "codex", path: savedRow }]));
  writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {
    codex: { driver: "codex", config: { cli: fakeCli(FAKE_CODEX) } },
    grok: { driver: "grokAgent", config: { cli: fakeCli(FAKE_ACP) } },
    claude: { driver: "claudeAgent", environment: { FAKE_CLAUDE_MODE: "happy" }, config: { cli: fakeCli(FAKE_CLAUDE) } },
  } }));
  child = spawn(process.execPath, ["--import", pathToFileURL(join(SERVER_DIR, "testing", "engine-update-hook.ts")).href, join(SERVER_DIR, "index.ts")], {
    cwd: join(SERVER_DIR, ".."),
    env: {
      ...Object.fromEntries(["PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"]
        .flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
      PATH: [codex.bin, grok.bin, join(prefix, "bin"), claude.bin, process.env.PATH].join(delimiter),
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, "AppData", "Roaming"),
      LOCALAPPDATA: join(home, "AppData", "Local"),
      OMB_PORT: String(PORT),
      ENGINE_UPDATE_HOME: home,
    },
  });
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  const deadline = Date.now() + 30_000;
  for (;;) {
    if ((await globalThis.fetch(`${BASE}/api/health`).catch(() => null))?.ok) break;
    if (Date.now() > deadline || child.exitCode !== null) throw new Error(`server start: ${stderr.slice(-2000)}`);
    await sleep(150);
  }
  // Update knows an AI once its first check settles.
  for (;;) {
    const { instances } = await (await fetch(`${BASE}/api/instances`)).json() as { instances: { snapshot: { state: string } }[] };
    if (instances.length && instances.every((row) => row.snapshot.state !== "checking")) break;
    if (Date.now() > deadline) throw new Error(`engine checks: ${JSON.stringify(instances.map((row) => row.snapshot))}`);
    await sleep(150);
  }
}, 40_000);

afterAll(async () => {
  child?.kill();
  await new Promise<void>((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    child.on("close", () => resolve());
  });
  removeTestData(home);
});

it("keeps the Codex release the installer kept", async () => {
  expect(await update("codex")).toMatchObject({ status: 200, body: { update: { status: "updated", installed: "2.0.0" } } });
  expect(existsSync(codexRelease)).toBe(true);
}, 30_000);

it("ignores the removal list an earlier build saved", () => {
  expect(existsSync(savedRow)).toBe(true);
});

it("keeps another tool's backup file and folder beside the Grok launcher", async () => {
  expect(await update("grok")).toMatchObject({ status: 200, body: { update: { status: "updated", installed: "2.0.0" } } });
  for (const path of aside) expect(existsSync(path)).toBe(true);
}, 30_000);

it("keeps a Claude version pinned in another install", async () => {
  expect(await update("claude")).toMatchObject({ status: 200, body: { update: { status: "updated", installed: "2.0.0" } } });
  expect(existsSync(pinned)).toBe(true);
}, 30_000);

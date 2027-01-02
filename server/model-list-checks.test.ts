// A real server with made-up AIs: what opening a model list starts on the PC.
import type { ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

import { waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { spawnHarness as spawn, harnessFetch as fetch } from "./testing/harness-auth.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
let child: ChildProcess;
let home: string;
let starts: string;
let origin = "";
let stderr = "";

type Row = { instanceId: string; snapshot: { state: string } };
const read = async (query = "") => (await (await fetch(`${origin}/api/instances${query}`)).json() as { instances: Row[] }).instances;
const state = (rows: Row[], id: string) => rows.find((row) => row.instanceId === id)?.snapshot.state;
const started = () => readFileSync(starts, "utf8").split("\n").filter(Boolean);

beforeAll(async () => {
  const port = await freePortBlock([0, 1], 27_100, 2_000);
  origin = `http://127.0.0.1:${port}`;
  home = createFixtureHome("omb-model-list-checks-");
  starts = join(home, "starts.log");
  writeFileSync(starts, "");
  mkdirSync(join(home, ".orbit"), { recursive: true });
  writeFileSync(join(home, "blocked"), "");
  writeFileSync(join(home, "ai.mjs"), `import { appendFileSync, existsSync } from "node:fs";
const [id, ...argv] = process.argv.slice(2);
appendFileSync(${JSON.stringify(starts)}, id + " " + argv.join(" ") + "\\n");
if (id === "second" && existsSync(${JSON.stringify(join(home, "blocked"))})) { console.error("blocked"); process.exit(1); }
console.log(argv.includes("--version") ? "2.1.0 (Claude Code)" : JSON.stringify({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", email: id + "@example.test" }));
`);
  const cli = (id: string) => `"${process.execPath}" "${join(home, "ai.mjs")}" ${id}`;
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: Object.fromEntries(["first", "second"].map((id) => [id, { driver: "claudeAgent", config: { cli: cli(id) } }])) }));
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"), OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1) };
  if (process.env.PATH) env.PATH = process.env.PATH;
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], { cwd: join(SERVER_DIR, ".."), env, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
  child.stderr?.on("data", (chunk) => { stderr += chunk; });
  for (const deadline = Date.now() + 30_000; !(await fetch(`${origin}/api/health`).catch(() => null))?.ok;) {
    if (Date.now() > deadline || child.exitCode !== null) throw new Error(`server start: ${stderr.slice(-2000)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await read("?refresh=1");
}, 60_000);

afterAll(async () => {
  await waitForExit(child, { signal: "SIGTERM" });
  removeTestData(home);
});

it("starts nothing for an AI that works, and asks one that failed again", async () => {
  const before = await read();
  expect([state(before, "first"), state(before, "second")]).toEqual(["available", "unavailable"]);
  rmSync(join(home, "blocked"));
  writeFileSync(starts, "");
  expect(state(await read("?refresh=failed"), "second")).toBe("available");
  expect(started().filter((line) => line.startsWith("first"))).toEqual([]);
  expect(started().filter((line) => line.startsWith("second")).length).toBeGreaterThan(0);
  writeFileSync(starts, "");
  await read("?refresh=failed");
  expect(started()).toEqual([]);
});

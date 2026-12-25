// A real server with made-up installers: what a press on Install sends, and what Cancel ends.
import type { ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";

import { waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { spawnHarness as spawn, harnessFetch as fetch } from "./testing/harness-auth.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const AIS = ["claudeAgent", "codex", "antigravityAgent", "grokAgent", "museAgent"];
const answer = z.object({ installs: z.record(z.string(), z.object({ status: z.string(), signIn: z.string().optional() })) });

let child: ChildProcess;
let home: string;
let gates: string;
let origin = "";
let stderr = "";

const send = async (method: "POST" | "DELETE", kind: string, body?: { signIn?: string }) => {
  const response = await fetch(`${origin}/api/instances/${kind}/install`, { method, body: body && JSON.stringify(body), headers: { "content-type": "application/json" } });
  return { status: response.status, body: await response.json() as unknown };
};
const installs = (sent: { body: unknown }) => answer.parse(sent.body).installs;

beforeAll(async () => {
  const port = await freePortBlock([0, 1], 24_900, 2_000);
  origin = `http://127.0.0.1:${port}`;
  home = createFixtureHome("omb-engine-install-route-");
  gates = join(home, "gates");
  mkdirSync(gates);
  mkdirSync(join(home, ".orbit"), { recursive: true });
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: Object.fromEntries(AIS.map((driver) => [driver, { driver, config: { cli: "made-up-" + driver } }])) }));
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
    OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1), INSTALL_GATES: gates };
  if (process.env.PATH) env.PATH = process.env.PATH;
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  child = spawn(process.execPath, ["--import", pathToFileURL(join(SERVER_DIR, "testing", "first-install-hook.ts")).href, join(SERVER_DIR, "index.ts")], { cwd: join(SERVER_DIR, ".."), env, windowsHide: true });
  child.stderr?.on("data", (chunk) => { stderr += chunk; });
  for (const deadline = Date.now() + 30_000; !(await fetch(`${origin}/api/health`).catch(() => null))?.ok;) {
    if (Date.now() > deadline || child.exitCode !== null) throw new Error(`server start: ${stderr.slice(-2000)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  // The page shows Install once every AI has been checked.
  await fetch(`${origin}/api/instances?refresh=1`);
}, 40_000);

afterAll(async () => {
  await waitForExit(child, { signal: "SIGTERM" });
  removeTestData(home);
});

it.each(AIS)("starts the install of an AI whose sign-in does not follow by itself: %s", async (kind) => {
  // The page leaves signIn out then, as on Windows.
  const press = await send("POST", kind, { signIn: undefined });
  expect(press).toMatchObject({ status: 200, body: { installs: { [kind]: { status: "installing" } } } });
  expect(installs(press)[kind]!.signIn).toBeUndefined();
  expect(installs(await send("DELETE", kind))[kind]).toBeUndefined();
});

it("keeps the account whose sign-in follows the install", async () => {
  expect(installs(await send("POST", "codex", { signIn: "codex" })).codex).toEqual({ status: "installing", signIn: "codex" });
  await send("DELETE", "codex");
});

it("ends Git with the last AI that uses it, and leaves it to one that only just finished", async () => {
  writeFileSync(join(gates, "no-git"), "");
  expect(installs(await send("POST", "claudeAgent", {})).git?.status).toBe("installing");
  expect(installs(await send("DELETE", "claudeAgent")).git).toBeUndefined();
  writeFileSync(join(gates, "codex"), "");
  await send("POST", "codex", {});
  await expect.poll(async () => installs({ body: await (await fetch(`${origin}/api/engine-installs`)).json() }).codex?.status).toBe("installed");
  await send("POST", "claudeAgent", {});
  const left = installs(await send("DELETE", "claudeAgent"));
  expect(left.claudeAgent).toBeUndefined();
  expect(left.git?.status).toBe("installing");
});

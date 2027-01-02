import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { harnessFetch, spawnHarness, stopHarness } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const ROOT = join(import.meta.dirname, "..");
const TURNS = 62; // past the 60 user turns where Wink summarizes a chat
const home = createFixtureHome("orbit-model-switch-");
const prompts = join(home, "prompts.ndjson");
const sent = (): { pid: number; text: string }[] =>
  existsSync(prompts) ? readFileSync(prompts, "utf8").split("\n").slice(0, -1).map((line) => JSON.parse(line)) : [];
let base: string;
let child: ChildProcess;
let output = "";

type Selection = { mode: string; instanceId: string; model: string; effort: string };
type Body = { text: string } | { modelSelection: Selection; name?: string; title?: string };
async function api(method: string, path: string, body?: Body): Promise<any> {
  const response = await harnessFetch(base + path, {
    method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
  return response.json();
}

beforeAll(async () => {
  const port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  mkdirSync(join(home, ".orbit"), { recursive: true });
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({
    instances: {
      claude: {
        driver: "claudeAgent",
        environment: { FAKE_CLAUDE_PROMPT_LOG: prompts },
        config: { cli: join(ROOT, "server", "testing", "fake-claude-cli.ts") },
      },
    },
  }));
  child = spawnHarness(process.execPath, [join(ROOT, "server", "index.ts")], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_OPTIONS: process.env.NODE_OPTIONS,
      HOME: home, USERPROFILE: home, APPDATA: join(home, "Roaming"), LOCALAPPDATA: join(home, "Local"),
      OMB_DATA_DIR: join(home, ".orbit"), OMB_USER_DATA: join(home, "user-data"), CLAUDE_CONFIG_DIR: join(home, ".claude"),
      OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (chunk) => { output += chunk; });
  await vi.waitFor(async () => {
    const { instances } = await api("GET", "/api/instances");
    expect(instances.find((instance: { instanceId: string }) => instance.instanceId === "claude")?.snapshot.state).toBe("available");
  }, { timeout: 25_000 });
}, 30_000);

afterAll(async () => {
  await stopHarness(child);
  removeTestData(home);
});

it("a Claude model switch in a long chat goes on in the same session with no summary first", async () => {
  const selection = { mode: "pinned", instanceId: "claude", model: "claude-sonnet-5-6", effort: "low" };
  const { bot } = await api("POST", "/api/bots", { name: "Ash", title: "Boxes", modelSelection: selection });
  const send = async (text: string) => {
    await api("POST", `/api/bots/${bot.id}/messages`, { text });
    await expect.poll(async () => {
      const { bots } = await api("GET", "/api/bots?messages=0");
      return sent().some((row) => row.text.includes(text)) && bots.find((item: { id: string }) => item.id === bot.id)?.busy === false;
    }, { timeout: 15_000, interval: 10 }).toBe(true);
  };
  for (let turn = 1; turn <= TURNS; turn++) await send(`box number ${turn}.`);
  const before = sent().at(-1)!.pid;

  await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { ...selection, model: "claude-opus-5-6" } });
  await send("which box came last?");

  expect(sent().at(-1)!.pid).toBe(before);
  // "compact" is a summary the send itself waited for; a background one logs "build"
  expect(output.split("\n").filter((line) => line.startsWith("[summary]") && line.includes('"phase":"compact"'))).toEqual([]);
}, 90_000);

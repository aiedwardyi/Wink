// A command that a typed line moved to the background, on a real harness with a
// fake Claude: whatever needs a new program waits until the result was told.
import type { ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { spawnHarness as spawn, harnessFetch as fetch } from "./testing/harness-auth.ts";
import { freePort } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const QUICK = /reply to: [^]*swap the logo[^]*steered: [^]*and also this/;
const TOLD = "background task done";

describe.skipIf(process.platform !== "win32")("a command a typed line moved to the background", () => {
  let child: ChildProcess;
  let home: string;
  let gate: string;
  let prompts: string;
  let stderr = "";
  let sends = 0;

  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: body ? { "content-type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const view = async (id: string) => (await api("GET", "/api/bots")).body.bots.find((row: any) => row.id === id);
  const waitFor = async (predicate: () => Promise<unknown>, what: string) => {
    const deadline = Date.now() + 30_000;
    while (!(await predicate())) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}. stderr: ${stderr.slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const texts = async (id: string): Promise<string[]> => (await view(id)).messages.filter((m: any) => m.kind === "text").map((m: any) => m.text as string);
  const toldTimes = async (id: string) => (await texts(id)).filter((text) => text === TOLD).length;
  const send = async (id: string, text: string) =>
    (await api("POST", `/api/bots/${id}/messages`, { text, sendId: `send-moved-${String(++sends).padStart(8, "0")}` })).body;
  const received = () => readFileSync(prompts, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { pid: number; text: string });
  const command = async (id: string) => (await view(id)).messages.find((m: any) => m.kind === "activity" && m.tool?.name === "Bash")?.tool;
  /** A bot whose first command a typed line moved to the background, right after the quick answer. */
  const moved = async () => {
    const { id } = (await api("POST", "/api/bots")).body.bot;
    await api("PATCH", `/api/bots/${id}`, { notifications: false, autoApprove: true, modelSelection: { instanceId: "claude", model: "claude-fake" } });
    await send(id, "swap the logo");
    await waitFor(() => command(id), "the command");
    expect(await send(id, "and also this")).toMatchObject({ steered: true });
    await waitFor(async () => (await texts(id)).some((text) => QUICK.test(text)), "the quick answer");
    return id;
  };
  const boot = async () => {
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."),
      env: {
        ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"]
          .flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
        HOME: home,
        USERPROFILE: home,
        APPDATA: join(home, "AppData", "Roaming"),
        LOCALAPPDATA: join(home, "AppData", "Local"),
        OMB_PORT: String(PORT),
      },
    });
    child.stderr!.on("data", (c) => (stderr += c));
    await waitFor(async () => {
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
      return fetch(`${BASE}/api/health`).then((res) => res.ok, () => false);
    }, "the server");
    await waitFor(async () => (await api("GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "claude")?.snapshot.state === "available", "the engine");
  };
  const quit = async () => {
    if (!child || child.exitCode !== null) return;
    child.kill();
    await new Promise((r) => child.once("exit", r));
  };

  beforeAll(async () => {
    home = createFixtureHome("omb-moved-command-");
    gate = join(home, "command-done");
    prompts = join(home, "prompts.ndjson");
    mkdirSync(join(home, ".orbit"), { recursive: true });
    writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({
      profile: { name: "Pat" },
      instances: {
        claude: { driver: "claudeAgent", environment: { FAKE_CLAUDE_MODE: "command", FAKE_CLAUDE_TASK_GATE: gate, FAKE_CLAUDE_PROMPT_LOG: prompts }, config: { cli: `"${process.execPath}" "${FAKE_CLAUDE}"`, permissionMode: "acceptEdits" } },
      },
    }));
    await boot();
  }, 60_000);
  beforeEach(() => rmSync(gate, { force: true }));

  afterAll(async () => {
    await quit();
    removeTestData(home);
  });

  it("a changed setting waits for the result", async () => {
    const id = await moved();
    const path = join(home, ".orbit", "config.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    config.instances.claude.environment.MADE_UP_SETTING = "changed";
    writeFileSync(path, JSON.stringify(config));
    expect((await api("PUT", "/api/config", { openaiCompat: { key: "made-up-key" } })).status).toBe(200);
    writeFileSync(gate, "");
    await waitFor(async () => (await toldTimes(id)) === 1, "the result");
  }, 60_000);

  it.each([
    ["Ask instead of Auto", { autoApprove: false }, "now the footer"],
    ["another model", { modelSelection: { instanceId: "claude", model: "claude-fake-next" } }, "now the header"],
  ])("a message that needs a new program waits for the result, told once (%s)", async (_what, patch, next) => {
    const id = await moved();
    expect((await api("PATCH", `/api/bots/${id}`, patch)).status).toBe(200);
    expect(await send(id, next)).toMatchObject({ queued: true });
    expect((await view(id)).busy).toBe(true);
    writeFileSync(gate, "");
    await waitFor(async () => (await texts(id)).includes(next), "the waiting message");
    const said = await texts(id);
    expect(said.filter((text) => text === TOLD)).toHaveLength(1);
    expect(said.indexOf(TOLD)).toBeLessThan(said.indexOf(next));
    await waitFor(async () => received().some(({ text }) => text.includes(next)), "the next program");
    expect(received().filter(({ text }) => text.includes(next))).toHaveLength(1);
    expect(await toldTimes(id)).toBe(1);
    await api("POST", `/api/bots/${id}/interrupt`, {});
  }, 60_000);

  it("Send now on a message that needs a new program leaves the command running", async () => {
    const id = await moved();
    await api("PATCH", `/api/bots/${id}`, { autoApprove: false });
    const text = "now the banner";
    const { queueId, threadId } = await send(id, text);
    const sendId = `send-moved-${String(sends).padStart(8, "0")}`;
    expect((await api("POST", `/api/bots/${id}/messages`, { text, sendId, queueId, threadId })).body).toMatchObject({ queued: true });
    expect((await view(id)).busy).toBe(true);
    writeFileSync(gate, "");
    await waitFor(async () => received().some((prompt) => prompt.text.includes(text)), "the waiting message");
    expect((await texts(id)).filter((said) => said === TOLD || said === text)).toEqual([TOLD, text]);
    expect(received().filter((prompt) => prompt.text.includes(text))).toHaveLength(1);
    await api("POST", `/api/bots/${id}/interrupt`, {});
  }, 60_000);

  it("Stop hands a waiting message back at once and ends the command", async () => {
    const id = await moved();
    await api("PATCH", `/api/bots/${id}`, { autoApprove: false });
    expect(await send(id, "now the sidebar")).toMatchObject({ queued: true });
    const stopped = await api("POST", `/api/bots/${id}/interrupt`, {});
    expect(stopped.body.returned.map((row: any) => row.text)).toEqual(["now the sidebar"]);
    await send(id, "now the sidebar");
    await waitFor(async () => received().some(({ text }) => text.includes("now the sidebar")), "the next program");
    writeFileSync(gate, "");
    expect(await toldTimes(id)).toBe(0);
  }, 60_000);

  it("the row of a moved command has no end until it ended", async () => {
    const id = await moved();
    expect((await command(id)).ok).toBeUndefined();
    writeFileSync(gate, "");
    await waitFor(async () => (await toldTimes(id)) === 1, "the result");
    expect((await command(id)).ok).toBe(true);
  }, 60_000);

  it("a restart while the command runs is said once", async () => {
    const id = await moved();
    await quit();
    await boot();
    // the chat's cut-off strip with Continue reads this
    expect((await view(id)).tasks[0].taskState).toMatchObject({ flushReason: "crash", nextAction: "swap the logo" });
    expect(await toldTimes(id)).toBe(0);
  }, 90_000);
});

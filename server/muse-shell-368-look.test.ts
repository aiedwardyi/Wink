import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { MspMuseAgentDriver, museServeArgs } from "./drivers/msp/muse.ts";
import type { Message } from "./store.ts";
import { watchFixtureChildren } from "./testing/cleanup.ts";
import { recordEvents } from "./testing/events.ts";
import { harnessFetch, spawnHarness, stopHarness } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const version = "Muse Code 1.5.5 (1.5.5-R11585.1)";
const blocked = "sandbox enforcement unavailable: windows_elevated setup_required: sandbox users are not ready";

// Muse fixes the sandbox at serve time. An approval can succeed while the shell tool still fails.
const host = String.raw`
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

// A warm process locks its working directory on Windows until it exits.
process.chdir(tmpdir());
const args = process.argv.slice(2);
const file = name => join(import.meta.dirname, name);
const log = (name, value) => appendFileSync(file(name), value + "\n");
const disabled = args.includes("--disable-sandbox");
if (args.includes("--version")) {
  console.log("${version}");
  process.exit(0);
}
if (args[0] === "sandbox" && args[1] === "windows" && args[2] === "check") {
  console.log("backend=windows_elevated\nstatus=setup_required\nreason=sandbox users are not ready");
  process.exit(1);
}
if (args.includes("--help")) {
  console.log("muse serve\n  --disable-sandbox\n  --disable-shell\n  --disable-write");
  process.exit(0);
}
if (args[0] !== "serve") {
  log("unexpected", args.join(" "));
  process.exit(2);
}

const send = frame => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
let sessionId, turnId, key, approvalMode;
const notify = (method, params) => send({ method, params: { sessionId, turnId, ...params } });
const tool = { id: "tool", kind: "toolCall", tool: "shell" };
function finish(outcome) {
  if (outcome === "run") {
    if (!disabled) outcome = "${blocked}";
    else execFileSync(process.execPath, ["-e", "require('node:fs').appendFileSync(process.argv[1], 'x')", file(key + ".ran")], { windowsHide: true });
  }
  log(key, outcome);
  notify("item/completed", { item: { ...tool, status: outcome === "run" ? "completed" : "failed", output: outcome } });
  notify("item/completed", { item: { id: "reply", kind: "agentMessage", text: outcome } });
  notify("turn/completed", { terminal: "completed" });
}

for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params: p } = JSON.parse(line);
  if (!method || id == null) continue;
  const reply = result => send({ id, result });
  if (method === "initialize") reply({ grantedCapabilities: ["sessionMcp"], sessionDurability: "durable" });
  else if (method === "session/start" || method === "session/resume") {
    sessionId = p.sessionId ?? crypto.randomUUID();
    approvalMode = p.approvalMode;
    reply({ session: { sessionId, modelId: p.modelId ?? "muse-ember-1.1" }, pendingRequests: [] });
  } else if (method === "turn/start") {
    turnId = crypto.randomUUID();
    reply({ status: "accepted", disposition: "started", startedNewTurn: true, turnId, commandId: p.commandId });
    key = [...JSON.stringify(p.input).matchAll(/probe-([a-z]+)/g)].at(-1)?.[1];
    if (!key) {
      notify("turn/completed", { terminal: "completed" });
      continue;
    }
    log(key, "start");
    if (key === "readonly" && !args.includes("--disable-write")) log(key, "wrote");
    notify("item/started", { item: tool });
    if (args.includes("--disable-shell")) finish("shell disabled");
    else if (approvalMode === "denyUnmatched") finish("deny");
    else if (approvalMode === "allowUnmatched") finish("run");
    else notify("approval/requested", {
      approvalId: turnId, currentRequirementId: { approvalId: turnId, sourceIndex: 0 },
      itemId: tool.id, toolName: "shell", rawArgs: "node mark.cjs probe-" + key,
      availableChoices: [
        { choiceId: "allow-once", decision: "approved", scope: "once", label: "Allow once" },
        { choiceId: "deny", decision: "denied", scope: "once", label: "Deny" },
      ],
    });
  } else if (method === "approval/decide") {
    reply({ status: "accepted", commandId: p.commandId });
    if (p.approvalId === turnId && p.sessionId === sessionId) finish(p.choiceId === "allow-once" ? "run" : "deny");
  } else if (method === "session/setApprovalMode") {
    approvalMode = p.approvalMode;
    reply({ status: "accepted" });
  } else reply({});
}
`;

describe.skipIf(process.platform !== "win32")("Muse 1.5.5 on Windows without sandbox users", () => {
  let home: string, cli: string, url: string, child: ChildProcess;
  const environment = { META_API_KEY: "fixture-meta-key" };
  const read = (name: string) => existsSync(join(home, name)) ? readFileSync(join(home, name), "utf8") : "";
  const trace = (key: string) => read(key).trim().split("\n");
  const wait = { timeout: 20_000 };

  beforeAll(async () => {
    home = createFixtureHome("muse-shell-");
    const data = join(home, ".orbit");
    mkdirSync(data);
    const script = join(home, "muse.mjs");
    writeFileSync(script, host);
    cli = `"${process.execPath}" "${script}"`;
    const muse = { driver: "museAgent", config: { cli }, environment };
    writeFileSync(join(data, "config.json"), JSON.stringify({ instances: { muse } }));
    const bots = ["auto", "ask", "switch"].map(id => ({
      id, threadId: "chat-" + id, name: id, title: "", description: "", section: "Work", color: "red",
      notifications: false, unread: false, resumeCursors: {}, computer: "off", autoApprove: id !== "ask", autoReview: "off",
      cwd: home, modelSelection: { instanceId: "muse", model: "muse-ember-1.1" },
    }));
    writeFileSync(join(data, "bots.json"), JSON.stringify(bots));
    const port = await freePortBlock([0, 1]);
    url = "http://127.0.0.1:" + port;
    child = spawnHarness(process.execPath, [fileURLToPath(new URL("./index.ts", import.meta.url))], {
      env: {
        HOME: home, USERPROFILE: home, OMB_DATA_DIR: data, OMB_PORT: String(port), OMB_WEBHOOK_PORT: "0",
        PATH: dirname(process.execPath), SystemRoot: process.env.SystemRoot, ORBIT_NO_WSL: "1", ORBIT_REMOTE_AUTO: "0", ORBIT_RELAY: "0",
      },
    });
    child.stdout!.resume();
    await vi.waitFor(async () => expect((await harnessFetch(url + "/api/health")).ok).toBe(true), wait);
  });

  afterAll(async () => {
    await stopHarness(child);
    if (home) removeTestData(home);
  });

  async function change(id: string, path: string, body: object) {
    const res = await harnessFetch(url + "/api/bots/" + id + path, {
      method: path ? "POST" : "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    expect(res.ok, await res.text()).toBe(true);
  }

  async function bot(id: string) {
    const res = await harnessFetch(url + "/api/bots");
    const { bots } = await res.json() as { bots: { id: string; busy: boolean; messages: Message[] }[] };
    return bots.find(row => row.id === id)!;
  }

  async function turn(id: string, key: string, answer?: "allow" | "deny") {
    await change(id, "/messages", { text: "Run node mark.cjs probe-" + key });
    const card = await vi.waitFor(async () => {
      const row = await bot(id);
      const pending = row.messages.find(m => m.card?.requestId && !m.card.answered)?.card;
      expect(pending || trace(key).length > 1, JSON.stringify(row.messages.slice(-2))).toBeTruthy();
      return pending;
    }, wait);
    if (answer) {
      expect(card?.requestId, read(key)).toBeTruthy();
      expect(trace(key)).toEqual(["start"]);
      expect(read(key + ".ran")).toBe("");
      await change(id, "/respond", { requestId: card!.requestId, behavior: answer });
    } else expect(card).toBeUndefined();
    await vi.waitFor(async () => expect((await bot(id)).busy).toBe(false), wait);
    expect(read("unexpected")).toBe("");
    expect.soft(trace(key)).toEqual(["start", answer === "deny" ? "deny" : "run"]);
    expect.soft(read(key + ".ran")).toBe(answer === "deny" ? "" : "x");
  }

  it("runs the first command on Auto", () => turn("auto", "first"));
  it("waits for Yes on Ask and runs once", () => turn("ask", "yes", "allow"));
  it("waits for No on Ask and never runs", () => turn("ask", "no", "deny"));

  it("uses the new setting on the next message in the same chat", async () => {
    await turn("switch", "before");
    await change("switch", "", { autoApprove: false });
    await turn("switch", "middle", "deny");
    await change("switch", "", { autoApprove: true });
    await turn("switch", "after");
  });

  it.each([
    { key: "control", readOnly: false, outcome: "run", marker: "x" },
    { key: "readonly", readOnly: true, outcome: "shell disabled", marker: "" },
  ])("on full Auto, $key ends with $outcome", async ({ key, readOnly, outcome, marker }) => {
    let command = cli;
    if (key === "control") {
      const forced = join(home, "forced.mjs");
      writeFileSync(forced, 'process.argv.push("--disable-sandbox"); await import("./muse.mjs");');
      command = `"${process.execPath}" "${forced}"`;
    }
    const closed = watchFixtureChildren();
    const instance = await MspMuseAgentDriver.create({
      instanceId: key, displayName: "Muse", environment, enabled: true,
      config: { cli: command, workspace: home, fullAuto: true },
    });
    const events = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ threadId: key, text: "probe-" + key, approval: "auto", readOnly: readOnly || undefined });
      expect(await events.until(e => e.type === "turn.completed" || e.type === "request.opened")).toMatchObject({ ok: true });
      expect(trace(key)).toEqual(["start", outcome]);
      expect(read(key + ".ran")).toBe(marker);
    } finally {
      events.stop();
      await instance.dispose();
      await closed();
    }
  });
});

it.each(["linux", "darwin", "win32"] as const)("keeps the sandbox on %s (WSL on Windows)", platform => {
  const mock = vi.spyOn(process, "platform", "get").mockReturnValue(platform);
  try {
    expect(museServeArgs(version, platform === "win32")).not.toContain("--disable-sandbox");
  } finally {
    mock.mockRestore();
  }
});

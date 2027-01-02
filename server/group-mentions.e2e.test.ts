import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

import { waitForExit } from "./testing/cleanup.ts";
import { spawnHarness as spawn, harnessFetch as fetch, spawnTestNode } from "./testing/harness-auth.ts";
import { freePort } from "./testing/ports.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SERVER_DIR, "..");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const PORT = await freePort();
const BASE = "http://127.0.0.1:" + PORT;

let child: ChildProcess;
let home: string;
let stderr = "";
const proxies: ChildProcess[] = [];

const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(BASE + path, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
const waitFor = async (predicate: () => Promise<boolean> | boolean, what: string, ms = 40_000) => {
  const deadline = Date.now() + ms;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for " + what + ". stderr: " + stderr.slice(-2000));
    await new Promise((r) => setTimeout(r, 50));
  }
};
const newBot = async (instanceId: string, name: string): Promise<string> => {
  const bot = (await api("POST", "/api/bots")).body.bot;
  expect((await api("PATCH", "/api/bots/" + bot.id, { name, modelSelection: { instanceId, model: "claude-fake" } })).status).toBe(200);
  return bot.id;
};

beforeAll(async () => {
  home = createFixtureHome("group-mentions-");
  mkdirSync(join(home, ".orbit"), { recursive: true });
  const script = (name: string, text: string) => {
    writeFileSync(join(home, name), JSON.stringify([
      { type: "assistant", message: { id: "msg-1", content: [{ type: "text", text }] } },
      { type: "result", subtype: "success", is_error: false, result: text, total_cost_usd: 0 },
    ]));
    return join(home, name);
  };
  const instance = (environment: Record<string, string>) => ({
    driver: "claudeAgent", environment,
    config: { cli: '"' + process.execPath + '" "' + FAKE_CLAUDE + '"', permissionMode: "bypassPermissions" },
  });
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances: {
    poster: instance({ FAKE_CLAUDE_REPLY_FIXTURE: script("post.json", "Private turn done."), FAKE_CLAUDE_HOLD_DIR: home }),
    worker: instance({ FAKE_CLAUDE_REPLY_FIXTURE: script("review.json", "Reviewed."), FAKE_CLAUDE_HOLD_DIR: home }),
  } }));
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: ROOT,
    env: {
      ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"].flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
      HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"), OMB_PORT: String(PORT),
    },
  });
  child.stderr!.on("data", (c) => (stderr += c));
  await waitFor(async () => {
    if (child.exitCode !== null) throw new Error("server exited " + child.exitCode + ". stderr:\n" + stderr);
    return (await fetch(BASE + "/api/health").catch(() => null))?.ok === true;
  }, "the server");
}, 60_000);

afterAll(async () => {
  await Promise.all([...proxies, child].map(proc => waitForExit(proc, { signal: "SIGTERM" })));
  removeTestData(home);
});

type Agents = { command: string; args: string[]; env: Record<string, string> };
const heldTools = async (hold: string): Promise<Agents> => {
  const path = join(home, hold + ".argv");
  await waitFor(() => existsSync(path), "the turn " + hold);
  const { argv } = JSON.parse(readFileSync(path, "utf8"));
  return JSON.parse(readFileSync(argv[argv.indexOf("--mcp-config") + 1]!, "utf8")).mcpServers.agents;
};
const callTool = (agents: Agents, name: string, args: object) => new Promise<{ text: string; isError?: boolean }>((resolve, reject) => {
  const proc = spawnTestNode(agents.command, agents.args, { env: { ...process.env, ...agents.env, HOME: home, USERPROFILE: home }, stdio: ["pipe", "pipe", "inherit"] });
  proxies.push(proc);
  let out = "";
  proc.stdout.on("data", (chunk) => {
    out += chunk;
    const line = out.split("\n").find((row) => row.includes('"id":2,') || row.includes('"id":2}'));
    if (!line) return;
    const msg = JSON.parse(line);
    proc.stdin.end();
    resolve(msg.error ? { text: "rpc error: " + msg.error.message, isError: true } : { text: String(msg.result?.content?.[0]?.text ?? ""), isError: msg.result?.isError });
  });
  proc.once("error", reject);
  const send = (body: object) => proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
  send({ id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/call", params: { name, arguments: args } });
});

const release = (hold: string) => writeFileSync(join(home, hold), "");
const room = async (id: string) => (await api("GET", "/api/bots?messages=200")).body.groups.find((g: any) => g.id === id);
const words = (row: any) => row.text ?? row.tool?.name ?? row.card?.title ?? "";
const rows = async (id: string) => (await room(id)).messages.map((row: any) => [row.role === "user" ? "You" : row.from?.name ?? "(nobody)", row.kind, words(row)] as [string, string, string]);
const quiet = async (id: string) => { const g = await room(id); return !g.working && !g.waitingBotIds?.length && !g.stoppable; };

async function setup(tag: string, hosted: boolean) {
  const names = { penny: "Penny" + tag, benno: "Benno" + tag, gilda: "Gilda" + tag };
  const penny = await newBot("poster", names.penny);
  const benno = await newBot("worker", names.benno);
  const gilda = await newBot("worker", names.gilda);
  const made = await api("POST", "/api/groups", { name: "Crew" + tag, memberIds: [penny, benno, gilda], ...(hosted && { hosted }) });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const id: string = made.body.group.id;
  const hold = "penny" + tag;
  expect((await api("POST", "/api/bots/" + penny + "/messages", { text: "Tell the crew. hold:" + hold })).status).toBe(202);
  const tools = await heldTools(hold);
  const post = (text: string) => callTool(tools, "post_to_group", { group: "Crew" + tag, text });
  return { id, names, penny, benno, post, hold };
}

function check(seen: [string, string, string][], tool: unknown, name: string) {
  const answers = seen.filter(([who, kind, text]) => who === name && kind === "text" && text !== "Cancelled.");
  const lines = seen.filter(([who, kind, text]) => kind !== "text" && who !== "You" && (who === name || text.includes(name)) || kind === "text" && who === "(nobody)" && text.includes(name));
  expect(answers.length + lines.length, JSON.stringify({ seen, tool })).toBe(1);
}
const kinds = [["own", false], ["shared", true]] as const;

it.each(kinds)("the turn that posts is over (%s group)", async (kind, hosted) => {
  const c = await setup("C" + kind, hosted);
  release(c.hold);
  await waitFor(async () => !(await api("GET", "/api/bots?messages=5")).body.bots.find((b: any) => b.id === c.penny).busy, "the private turn to end");
  const tool = await c.post("@" + c.names.benno + " please check the plan");
  await waitFor(() => quiet(c.id), "the group to rest");
  check(await rows(c.id), tool, c.names.benno);
}, 120_000);

it.each(kinds)("the teammate is not in this group (%s group)", async (kind, hosted) => {
  const c = await setup("Da" + kind, hosted);
  const olga = "Olga" + kind;
  await newBot("worker", olga);
  const tool = await c.post("@" + olga + " please check the plan");
  await waitFor(() => quiet(c.id), "the group to rest");
  release(c.hold);
  check(await rows(c.id), tool, olga);
}, 120_000);

it.each(kinds)("the teammate is archived (%s group)", async (kind, hosted) => {
  const c = await setup("Db" + kind, hosted);
  const hidden = await api("PATCH", "/api/bots/" + c.benno, { hidden: true });
  expect(hidden.status, JSON.stringify(hidden.body)).toBe(200);
  const tool = await c.post("@" + c.names.benno + " please check the plan");
  await waitFor(() => quiet(c.id), "the group to rest");
  release(c.hold);
  check(await rows(c.id), tool, c.names.benno);
}, 120_000);

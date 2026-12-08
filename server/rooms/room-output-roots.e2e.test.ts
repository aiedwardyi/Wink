import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { basename, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import type { BotRecord, GroupRecord } from "../store.ts";
import { spawnHarness, harnessFetch as fetch } from "../testing/harness-auth.ts";
import { openSse } from "../testing/sse.ts";
import { createFixtureHome, removeTestData } from "../testing/test-home.ts";

const server = join(import.meta.dirname, "..");
const origin = `http://127.0.0.1:${27800 + Math.floor(Math.random() * 6_000)}`;
const identity = z.object({ id: z.string() });
const botCreated = z.object({ bot: identity });
const roomCreated = z.object({ group: identity.extend({ threadId: z.string() }) });
const message = z.object({ verify: z.object({ owner: z.string(), entry: z.string(), status: z.string() }).optional() });
const chat = identity.extend({ messages: z.array(message) });
const stateSchema = z.object({ bots: z.array(chat), groups: z.array(chat.extend({ working: z.boolean() })) });
type VerifyMessage = z.infer<typeof message>;
type RequestBody =
  | Pick<BotRecord, "name" | "cwd" | "autoApprove" | "modelSelection">
  | Pick<GroupRecord, "name" | "memberIds"> & { setup: Pick<GroupRecord, "bulletin" | "defaultResponder"> }
  | { cwd: string }
  | { text: string; mentionIds?: string[] };
const counts = { planned: 1, completed: 1, passed: 1, failed: 0, blocked: 0, notRun: 0 };
const bridge = createServer((req, res) => {
  const path = req.url?.split("?")[0] ?? "";
  if (req.method === "POST" && path.endsWith("/runs")) return res.writeHead(202).end("{}");
  const runId = path.match(/\/runs\/([^/]+)$/)?.[1];
  if (runId) return res.writeHead(200).end(JSON.stringify({
    state: "completed", revision: 1, counts,
    result: { v: 1, runId, site: "page", counts, issues: [], issueTotal: 0, durationMs: 1 },
  }));
  res.writeHead(404).end("{}");
});

let child: ChildProcess;
let home: string;
let stdout = "";
let stderr = "";
const poll = <T>(fn: () => T) => expect.poll(fn, { timeout: 12_000, interval: 50 });
const misses = () => (stdout.match(/Live Verify: no entry for /g) ?? []).length;
const cards = (messages: VerifyMessage[]) => messages.flatMap(row => row.verify ? [row.verify] : []);
const cardFiles = (messages: VerifyMessage[]) => cards(messages).map(card => [card.owner, basename(card.entry), card.status]).sort();
const finished = (messages: VerifyMessage[]) => cards(messages).filter(card => card.status === "completed" || card.status === "blocked").length;
const artifact = (instance: string) => instance === "report" ? "Report.md" : `${instance}.html`;
const release = (instance: string, gate: string) => writeFileSync(join(home, instance, gate), "");

async function api(method: string, path: string, body?: RequestBody) {
  const response = await fetch(origin + path, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  expect(response.ok, response.ok ? undefined : await response.text()).toBe(true);
  return response;
}

async function bot(name: string, cwd: string, instanceId = name) {
  const response = await api("POST", "/api/bots");
  const { bot } = botCreated.parse(await response.json());
  await api("PATCH", `/api/bots/${bot.id}`, { name, cwd, autoApprove: true, modelSelection: { instanceId, model: "claude-fake" } });
  return bot;
}

async function room(name: string, memberIds: string[], cwd?: string) {
  const response = await api("POST", "/api/groups", {
    name, memberIds, setup: { bulletin: "", defaultResponder: { kind: "member", botId: memberIds[0] } },
  });
  const { group } = roomCreated.parse(await response.json());
  if (cwd) await api("PATCH", `/api/groups/${group.id}`, { cwd });
  return group;
}

async function state() {
  const response = await api("GET", "/api/bots");
  return stateSchema.parse(await response.json());
}
const readRoom = async (id: string) => (await state()).groups.find(group => group.id === id)!;
const readBot = async (id: string) => (await state()).bots.find(bot => bot.id === id)!;

describe.skipIf(process.platform !== "win32")("Live Verify in rooms with tagged writers", () => {
  beforeAll(async () => {
    home = createFixtureHome("omb-room-output-roots-");
    mkdirSync(join(home, ".orbit"));
    const instances = Object.fromEntries(["Scout", "Pixel", "report"].map(instance => {
      const dir = join(home, instance);
      mkdirSync(dir);
      const name = artifact(instance);
      const file = join(dir, name);
      const fixture = join(dir, "reply.json");
      const reply = instance === "Scout" ? `Saved ${name}.` : "I finished the draft.";
      writeFileSync(file, instance === "report" ? "The survay results are ready. " + "This report covers the responses. ".repeat(35) : "<h1>My page</h1>");
      writeFileSync(fixture, JSON.stringify([
        { type: "assistant", message: { id: "work", content: [{ type: "tool_use", id: "save", name: "Bash", input: { command: `cat > ${name}` } }] } },
        { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "save", content: "", is_error: false }] } },
        { type: "assistant", message: { id: "answer", content: [{ type: "text", text: reply }] } },
        { type: "result", subtype: "success", is_error: false, result: reply, total_cost_usd: 0 },
      ]));
      return [instance, {
        driver: "claudeAgent",
        environment: {
          FAKE_CLAUDE_HOLD_DIR: dir, FAKE_CLAUDE_REPLY_FIXTURE: fixture, FAKE_CLAUDE_REPLY_FILE: file,
          FAKE_CLAUDE_GENERATE_TEXT: JSON.stringify({ findings: [{ kind: "spelling", quote: "survay", fix: "survey" }] }),
        },
        config: { cli: `"${process.execPath}" "${join(server, "testing", "fake-claude-cli.ts")}"` },
      }];
    }));
    writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances }));
    await new Promise<void>(resolve => bridge.listen(0, "127.0.0.1", resolve));
    const { port } = z.object({ port: z.number() }).parse(bridge.address());
    child = spawnHarness(process.execPath, [join(server, "index.ts")], {
      cwd: join(server, ".."),
      env: {
        ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec"].flatMap(key => process.env[key] ? [[key, process.env[key]]] : [])),
        HOME: home, USERPROFILE: home, OMB_PORT: new URL(origin).port,
        OMB_TERMINAL_URL: `http://127.0.0.1:${port}`, OMB_TERMINAL_TOKEN: "fixture-bridge",
      },
    });
    child.stdout!.on("data", chunk => (stdout += chunk));
    child.stderr!.on("data", chunk => (stderr += chunk));
    const deadline = Date.now() + 30_000;
    for (;;) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error(`Test server did not start. ${stderr}`);
      if ((await fetch(`${origin}/api/health`).catch(() => null))?.ok) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }, 40_000);

  afterAll(async () => {
    if (child && child.exitCode === null) {
      const closed = new Promise<void>(resolve => child.once("close", resolve));
      child.kill();
      await closed;
    }
    await new Promise<void>(resolve => bridge.close(() => resolve()));
    removeTestData(home);
  });

  it.each(["shared", "nested", "pinned", "alias", "untagged", "disjoint", "document"])("checks each author's shell output with %s roots", async kind => {
    const root = join(home, kind);
    const first = join(root, "main");
    const second = kind === "nested" || kind === "document" ? join(first, "child") : kind === "shared" ? first : join(root, "main-other");
    for (const dir of [first, second]) mkdirSync(dir, { recursive: true });
    const pinned = kind === "pinned" ? join(root, "pinned") : undefined;
    if (pinned) mkdirSync(pinned);
    const alias = join(root, "Alias");
    if (kind === "alias") symlinkSync(first, alias, "junction");

    const pixelInstance = kind === "document" ? "report" : "Pixel";
    const scout = await bot("Scout", first);
    const pixel = await bot("Pixel", kind === "alias" ? alias.toLowerCase() : second, pixelInstance);
    const members = [scout.id, pixel.id];
    if (kind === "untagged") members.push((await bot("Juno", first, "Scout")).id);
    const group = await room(kind, members, pinned);
    const read = () => readRoom(group.id);
    const stream = await openSse(`${origin}/api/events`);
    const turns = () => stream.frames.flatMap(({ event }) => event?.type === "turn.started" || event?.type === "turn.completed" ? [event] : []);
    const starts = () => turns().filter(event => event.type === "turn.started");
    const before = misses();
    const checked = async () => finished((await read()).messages) + misses() - before;
    try {
      await api("POST", `/api/groups/${group.id}/messages`, {
        text: `@Scout @Pixel hold:${kind} each save your file`, mentionIds: [scout.id, pixel.id],
      });
      const parallel = kind === "disjoint";
      await poll(() => starts().length).toBeGreaterThanOrEqual(parallel ? 2 : 1);
      expect.soft(starts().every(event => (event.threadId !== group.threadId) === parallel)).toBe(true);

      release("Scout", kind);
      await poll(checked).toBeGreaterThanOrEqual(1);
      release(pixelInstance, kind);
      await poll(checked).toBeGreaterThanOrEqual(2);
      await poll(async () => (await read()).working).toBe(false);

      if (!parallel) expect.soft(turns().map(event => event.type)).toEqual(["turn.started", "turn.completed", "turn.started", "turn.completed"]);
      expect(existsSync(join(pinned ?? first, artifact("Scout")))).toBe(true);
      expect(existsSync(join(pinned ?? (kind === "alias" ? first : second), artifact(pixelInstance)))).toBe(true);
      expect(cardFiles((await read()).messages)).toEqual([
        [scout.id, artifact("Scout"), "completed"], [pixel.id, artifact(pixelInstance), "completed"],
      ].sort());
    } finally {
      release("Scout", kind);
      release(pixelInstance, kind);
      stream.close();
    }
  }, 40_000);

  it.each(["1:1", "one-bot room"])("keeps the shell output check in a %s", async scope => {
    const cwd = join(home, scope === "1:1" ? "direct" : "solo");
    mkdirSync(cwd);
    const scout = await bot("Scout", cwd);
    const group = scope === "1:1" ? undefined : await room(scope, [scout.id], cwd);
    await api("POST", group ? `/api/groups/${group.id}/messages` : `/api/bots/${scout.id}/messages`, { text: "Build a page" });
    const read = () => group ? readRoom(group.id) : readBot(scout.id);
    await poll(async () => cardFiles((await read()).messages)).toEqual([[scout.id, artifact("Scout"), "completed"]]);
  });
});

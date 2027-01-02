import type { ChildProcess } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { TestCa } from "../phone-relay/testing/pki.ts";
import { harnessFetch, runTestNode, spawnHarness, stopHarness } from "../testing/harness-auth.ts";
import { freePortBlock } from "../testing/ports.ts";
import { createFixtureHome, removeTestData } from "../testing/test-home.ts";
import type { RoomAsk } from "./asks.ts";
import type { JoinedEntry } from "./joined.ts";

const server = join(import.meta.dirname, "..");
type Json = string | number | boolean | Json[] | { [key: string]: Json };
const until = <T>(fn: () => Promise<T>) => expect.poll(fn, { timeout: 20_000, interval: 50 });

const FIRST = "I'll check";
const RESULT = "The ledger is right.";
const own = { threadId: "codex-thread-1", turnId: "native-turn-1" };
const helped = JSON.stringify([
  { method: "item/completed", params: { ...own, item: { id: "c1", type: "agentMessage", phase: "commentary", text: FIRST } } },
  { method: "turn/completed", params: { threadId: "helper-thread", turn: { id: "helper-turn", status: "completed" } } },
  { method: "item/started", params: { ...own, item: { id: "own-step", type: "commandExecution", command: "ls -la" } } },
]);
const codex = {
  codex: { FAKE_CODEX_MESSAGES: JSON.stringify([{ text: RESULT, phase: "final_answer" }]) },
  fails: { FAKE_CODEX_TOOL_FIXTURE: "failed.json" },
  silent: { FAKE_CODEX_MESSAGES: "[]" },
};

function pc(name: string) {
  const home = createFixtureHome("omb-group-sign-");
  const gate = join(home, "gate");
  let child: ChildProcess;
  let base: string;
  let stderr = "";
  const api = async (method: string, path: string, body?: Json) => {
    const res = await harnessFetch(base + "/api/" + path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const data = JSON.parse(await res.text());
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(data)} ${stderr}`);
    return data;
  };
  const boot = async () => {
    child = spawnHarness(process.execPath, ["--import", new URL("../testing/team-room-hook.ts", import.meta.url).href, join(server, "index.ts")], {
      cwd: join(server, ".."),
      env: {
        ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec"].map((key) => [key, process.env[key]])),
        HOME: home, USERPROFILE: home, OMB_PORT: new URL(base).port, CODEX_HOME: join(home, ".codex"),
        APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
      },
    });
    child.stdout!.resume();
    child.stderr!.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    await vi.waitFor(async () => expect((await harnessFetch(base + "/api/health").catch(() => null))?.ok, stderr).toBe(true), { timeout: 20_000, interval: 100 });
  };
  return {
    name, home, gate, api,
    async start(ca: TestCa, host: string, port: number, peer: number) {
      const { keyPem, certPem } = await ca.issue(host);
      writeFileSync(join(home, "relay.json"), JSON.stringify({ host, key: keyPem, cert: certPem, ca: ca.certPem, port: port + 2, peer: peer + 2 }));
      writeFileSync(join(home, "failed.json"), JSON.stringify([{ method: "turn/completed", params: { turn: { status: "failed", error: { message: "stream closed" } } } }]));
      const instances = {
        claude: { driver: "claudeAgent", environment: { FAKE_CLAUDE_HOLD_DIR: home }, config: { cli: join(server, "testing", "fake-claude-cli.ts") } },
        ...Object.fromEntries(Object.entries(codex).map(([id, env]) => [id, {
          driver: "codex", config: { cli: join(server, "testing", "fake-codex-app-server.ts") },
          environment: { FAKE_CODEX_FIRST: helped, FAKE_CODEX_TOOL_GATE: gate, FAKE_CODEX_STEERS: '[["accept","read:0"]]', ...env, ...(id === "fails" && { FAKE_CODEX_TOOL_FIXTURE: join(home, "failed.json") }) },
        }])),
      };
      mkdirSync(join(home, ".orbit"), { recursive: true });
      writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances, profile: { name }, features: { memoryNotes: false } }));
      base = `http://127.0.0.1:${port}`;
      await boot();
    },
    async restart() {
      await stopHarness(child);
      await boot();
    },
    async stop() {
      await stopHarness(child);
      removeTestData(home);
    },
  };
}

const ada = pc("Ada");
const ben = pc("Ben");
beforeAll(async () => {
  const port = await freePortBlock([0, 1, 2, 3, 4, 5]);
  const ca = await TestCa.create();
  await Promise.all([ada.start(ca, "abcdefghijklmnop.wink.test", port, port + 3), ben.start(ca, "ponmlkjihgfedcba.wink.test", port + 3, port)]);
}, 60_000);
afterAll(async () => { await Promise.all([ada.stop(), ben.stop()]); });
beforeEach(() => { for (const side of [ada, ben]) writeFileSync(side.gate, ""); });

/** Ada hosts Alpha, Ben joins with Beta. */
async function crew(instanceId: string) {
  const model = instanceId === "claude" ? "claude-sonnet-5-5" : "gpt-6.2-sol";
  const bots = await Promise.all([ada, ben].map(async (side) => {
    const { bot } = await side.api("POST", "bots", { notifications: false });
    await side.api("PATCH", "bots/" + bot.id, { name: side === ada ? "Alpha" : "Beta", autoApprove: true, modelSelection: { instanceId, model, mode: "pinned" } });
    return bot.id as string;
  }));
  const { group } = await ada.api("POST", "groups", { name: "Crew " + instanceId, memberIds: [bots[0]!], hosted: true });
  const roomId: string = group.hosted.roomId;
  const joined = "joined/rooms/" + roomId;
  const { code } = await ada.api("POST", `rooms/${roomId}/invites`);
  const person = (await ben.api("POST", "joined/join", { code })).room.me.id;
  await ben.api("POST", joined + "/bots", { botId: bots[1]! });
  const room = async () => (await ben.api("GET", joined)).room;
  await until(async () => (await room()).state?.teamBots?.[0]?.name).toBe("Beta");
  await ada.api("POST", `rooms/${roomId}/people/${person}/works`, { on: true });
  const hosted = async () => (await ada.api("GET", "bots?messages=200")).groups.find((each: { id: string }) => each.id === group.id);
  const entries = async (): Promise<JoinedEntry[]> => (await room()).entries;
  return {
    entries,
    said: async () => (await entries()).filter((line) => line.author.kind === "bot"),
    ask: (from: typeof ada, text: string) => from.api("POST", from === ada ? `groups/${group.id}/messages` : joined + "/send", { text }),
    stop: async () => ben.api("POST", joined + "/stop", { seq: (await entries()).at(-1)!.seq }),
    /** What Ada's PC shows, then Ben's. */
    async signs() {
      const [here, there] = await Promise.all([hosted(), room()]);
      return [Boolean(here.working || here.room?.working?.length), Boolean(there.working.length || there.myBots.some((bot: { working?: boolean }) => bot.working))];
    },
    /** The turn reported the step after its first line, or was already closed. */
    async stepped() {
      const [here, there] = await Promise.all([hosted(), room()]);
      return here.messages.some((row: { tool?: object }) => row.tool) || (here.room?.working ?? []).some((bot: { stepAt?: number }) => bot.stepAt)
        || there.entries.some((line: JoinedEntry) => line.author.kind === "bot");
    },
    heard: async (text: string) => (await hosted()).messages.some((row: { text?: string }) => row.text?.includes(text)),
    async asks() {
      const read = await runTestNode(["--input-type=module", "-e", `import { roomAsks } from ${JSON.stringify(pathToFileURL(join(server, "rooms", "asks.ts")).href)}; console.log(JSON.stringify(roomAsks(${JSON.stringify(roomId)}, ["held", "queued", "running", "stopping", "done", "failed", "cancelled"])))`], {
        cwd: join(server, ".."), env: { ...process.env, HOME: ada.home, USERPROFILE: ada.home, OMB_DATA_DIR: join(ada.home, ".orbit") },
      });
      expect(read.status, read.stderr).toBe(0);
      return (JSON.parse(read.stdout) as RoomAsk[]).map((ask) => ask.state);
    },
  };
}
const open = () => { for (const side of [ada, ben]) rmSync(side.gate, { force: true }); };

it.each([
  ["a member asks the host's bot", ben, "Alpha"],
  ["the host asks their own bot", ada, "Alpha"],
  ["a member asks their own bot", ben, "Beta"],
] as const)("%s: the sign stays on past the first line, to the result", async (_, from, bot) => {
  const group = await crew("codex");
  await group.ask(from, `@${bot} check the ledger`);
  await until(group.stepped).toBe(true);
  expect(await group.signs()).toEqual([true, true]);
  const asked = from === ben && bot === "Alpha";
  if (asked) expect(await group.asks()).toEqual(["running"]);
  open();
  await until(group.signs).toEqual([false, false]);
  await until(async () => (await group.said()).length).toBe(1);
  const lines = await group.entries();
  expect(lines.map((line) => line.author.name)).toEqual([from.name, bot]);
  expect(lines[1]).toMatchObject({ text: expect.stringContaining(RESULT) });
  expect(lines[1]!.replyToId ?? lines[0]!.id).toBe(lines[0]!.id);
  if (asked) expect(await group.asks()).toEqual(["done"]);
}, 60_000);

it("a Claude bot keeps the sign past its first line", async () => {
  const group = await crew("claude");
  writeFileSync(join(ada.home, "ledger.say"), FIRST);
  await group.ask(ben, "@Alpha check the ledger hold:ledger");
  await until(() => group.heard(FIRST)).toBe(true);
  expect(await group.signs()).toEqual([true, true]);
  expect(await group.asks()).toEqual(["running"]);
  writeFileSync(join(ada.home, "ledger"), "");
  await until(group.signs).toEqual([false, false]);
  await until(async () => (await group.said()).length).toBe(1);
  expect(await group.asks()).toEqual(["done"]);
}, 60_000);

it.each([["fails", "done"], ["silent", "done"], ["stopped", "cancelled"]])("the sign goes off when the turn ends after its first line: %s", async (how, state) => {
  const group = await crew(how === "stopped" ? "codex" : how);
  await group.ask(ben, "@Alpha check the ledger");
  await until(group.stepped).toBe(true);
  expect(await group.signs()).toEqual([true, true]);
  if (how === "stopped") await group.stop();
  else open();
  await until(group.signs).toEqual([false, false]);
  await until(group.asks).toEqual([state]);
  expect((await group.said()).length).toBeLessThan(2);
}, 60_000);

it("a restart after the first line leaves no sign behind", async () => {
  const group = await crew("codex");
  await group.ask(ben, "@Alpha check the ledger");
  await until(group.stepped).toBe(true);
  expect(await group.signs()).toEqual([true, true]);
  await ada.restart();
  open();
  await until(async () => (await group.asks()).some((state) => ["held", "queued", "running", "stopping"].includes(state))).toBe(false);
  await until(group.signs).toEqual([false, false]);
  expect((await group.said()).filter((line) => line.text.includes(RESULT)).length).toBeLessThan(2);
}, 90_000);

it("a second question while the bot works leaves the sign on until both are over", async () => {
  const group = await crew("codex");
  await group.ask(ben, "@Alpha check the ledger");
  await until(group.stepped).toBe(true);
  await group.ask(ada, "@Alpha and the stock list");
  await until(async () => (await group.entries()).filter((line) => line.author.kind !== "bot").length).toBe(2);
  expect(await group.signs()).toEqual([true, true]);
  expect((await group.asks())[0]).toBe("running");
  open();
  await until(async () => (await group.asks()).every((state) => state === "done")).toBe(true);
  await until(group.signs).toEqual([false, false]);
  const texts = (await group.said()).map((line) => line.id);
  expect(new Set(texts).size).toBe(texts.length);
}, 60_000);

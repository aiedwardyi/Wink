// Two PCs in one hosted group, two made-up Claude sign-ins on the member's: its bot goes on with the next one as the host's bot does.
import { createHash } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { askLimitLine } from "../../shared/ask-end.ts";
import { AccountService } from "../accounts.ts";
import { TestCa } from "../phone-relay/testing/pki.ts";
import { harnessFetch, spawnHarness, stopHarness } from "../testing/harness-auth.ts";
import { freePortBlock } from "../testing/ports.ts";
import { createFixtureHome, removeTestData } from "../testing/test-home.ts";

const server = join(import.meta.dirname, "..");
const hook = (name: string) => new URL(`../testing/${name}.ts`, import.meta.url).href;
const until = <T>(fn: () => T | Promise<T>) => vi.waitFor(async () => {
  const got = await fn();
  expect(got).toBeTruthy();
  return got;
}, { timeout: 30_000, interval: 50 });
/** What each person's bot wrote before its limit: it tags the other's. */
const before = { Alpha: "Work saved so far, @Beta.", Beta: "Work saved so far, @Alpha." };
const save = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));
type Entry = { text: string; askEnd?: string; replyToId?: string; id: string; author: { name: string } };

const children: ChildProcess[] = [];
const homes: string[] = [];
afterEach(async () => {
  await Promise.all(children.splice(0).map(stopHarness));
  for (const home of homes.splice(0)) removeTestData(home);
});

async function crew({ full = false, host = false } = {}) {
  const port = await freePortBlock([0, 1, 2, 3, 4, 5]);
  const ca = await TestCa.create();
  const resetsAt = Math.ceil(Date.now() / 60_000) * 60_000 + 7_200_000;
  const pc = async (person: string, botName: "Alpha" | "Beta", host: string, at: number, peer: number) => {
    const home = createFixtureHome("omb-next-plan-");
    homes.push(home);
    const { keyPem, certPem } = await ca.issue(host);
    save(join(home, "relay.json"), { host, key: keyPem, cert: certPem, ca: ca.certPem, port: at + 2, peer: peer + 2 });
    const dir = join(home, ".orbit");
    mkdirSync(dir);
    const accounts = new AccountService(dir, () => ({ claude: { driver: "claudeAgent" } }));
    const extra = await accounts.add("claude");
    const folders = [join(home, ".claude"), extra.home];
    for (const [index, folder] of folders.entries()) {
      const email = `slot${index}@example.test`;
      mkdirSync(join(folder, "holds"), { recursive: true });
      save(join(folder, "status.json"), { loggedIn: true, email, authMethod: "claude.ai", configDirectory: folder });
      const window = { utilization: full ? 100 : 4, resets_at: full && index ? new Date(resetsAt).toISOString() : null };
      save(join(folder, "usage.json"), { rate_limits_available: true, rate_limits: { five_hour: window, seven_day: window } });
      save(join(folder, "fixture.json"), {
        FAKE_CLAUDE_MODE: index ? "happy" : "usage-limit-after-text", FAKE_CLAUDE_LIMIT_TEXT: before[botName], FAKE_CLAUDE_AUTH_FILE: join(folder, "status.json"), FAKE_CLAUDE_GET_USAGE: join(folder, "usage.json"),
        FAKE_CLAUDE_PROMPT_LOG: join(folder, "prompts"), FAKE_CLAUDE_HOLD_DIR: join(folder, "holds"),
      });
      if (index) await accounts.identify(extra.id, createHash("sha256").update(email).digest("hex"));
    }
    save(join(dir, "config.json"), {
      profile: { name: person }, features: { memoryNotes: false }, usageOrder: { orders: { claude: ["claude", extra.id] } },
      instances: { claude: {
        driver: "claudeAgent", config: { cli: join(server, "testing", "fake-claude-cli.ts") },
        environment: { FAKE_CLAUDE_PROFILES: "1", CLAUDE_CONFIG_DIR: folders[0], CLAUDE_CODE_OAUTH_TOKEN: "fixture-oauth", FAKE_CLAUDE_RESET_AT: String(Math.ceil(Date.now() / 1000) + 10_800) },
      } },
    });
    const base = `http://127.0.0.1:${at}`;
    children.push(spawnHarness(process.execPath, ["--import", hook("team-room-hook"), join(server, "index.ts")], {
      cwd: join(server, ".."), stdio: "ignore",
      env: {
        ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec"].map((key) => [key, process.env[key]])),
        HOME: home, USERPROFILE: home, OMB_PORT: String(at), APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
      },
    }));
    await until(async () => (await harnessFetch(`${base}/api/health`).catch(() => null))?.ok);
    const api = async (method: string, path: string, body?: object): Promise<any> => {
      const res = await harnessFetch(`${base}/api/${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
      return res.json();
    };
    await api("GET", "instances?refresh=1");
    const { id } = (await api("POST", "bots", { notifications: false })).bot;
    await api("PATCH", `bots/${id}`, { name: botName, autoApprove: true, modelSelection: { instanceId: "claude", model: "claude-opus-5-5", mode: "pinned" } });
    const prompts = (index: number): { text: string; argv: string[] }[] => {
      const path = join(folders[index]!, "prompts");
      return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((row) => JSON.parse(row)) : [];
    };
    return { api, id, prompts, held: (index: number) => until(() => existsSync(join(folders[index]!, "holds", "job.argv"))), open: (index: number) => writeFileSync(join(folders[index]!, "holds", "job"), "") };
  };
  const [a, b] = await Promise.all([pc("Ada", "Alpha", "abcdefghijklmnop.wink.test", port, port + 3), pc("Ben", "Beta", "ponmlkjihgfedcba.wink.test", port + 3, port)]);
  const { group } = await a.api("POST", "groups", { name: "Crew", memberIds: [a.id], hosted: true });
  const joined = `joined/rooms/${group.hosted.roomId}`;
  await b.api("POST", "joined/join", { code: (await a.api("POST", `rooms/${group.hosted.roomId}/invites`)).code });
  await b.api("POST", `${joined}/bots`, { botId: b.id });
  const room = async () => (await b.api("GET", joined)).room;
  await until(async () => (await room()).state?.teamBots?.length);
  await a.api("POST", `groups/${group.id}/messages`, { text: `@${host ? "Alpha" : "Beta"} hold:job check the page` });
  await (host ? a : b).held(0);
  const working = async () => (await a.api("GET", "bots")).groups.find((each: { id: string }) => each.id === group.id).room.working;
  const lines = async (): Promise<Entry[]> => (await room()).entries.slice(1);
  const idle = () => until(async () => !(await room()).myBots[0].working);
  return { a, b, group, room, working, lines, idle, resetsAt };
}

it("a member's bot goes on with the next plan, read-only as before, and the group gets one whole answer", async () => {
  const { a, b, room, working, lines, idle } = await crew();
  await until(async () => (await working())?.length);
  b.open(0);
  await b.held(1);
  expect([(await working()).length, (await room()).myBots[0].working, await lines()]).toEqual([1, true, []]);
  b.open(1);
  await until(async () => (await lines()).length);
  await idle();
  expect((await lines()).map((line) => [line.author.name, line.text, line.askEnd])).toEqual([["Beta", `${before.Beta}\n\nhello from fake claude`, undefined]]);
  expect([b.prompts(0).length, b.prompts(1).length]).toEqual([1, 1]);
  expect(b.prompts(1)[0]!.text).toContain("check the page");
  const { argv } = b.prompts(1)[0]!;
  expect(argv[argv.indexOf("--disallowedTools") + 1]).toMatch(/Bash.*Edit.*Write/);
  // the whole answer succeeded, so the bot its first part tags starts
  await a.held(0);
}, 90_000);

it("a member's bot with every plan used up leaves its words and why, once", async () => {
  const { a, b, group, lines, idle, resetsAt } = await crew({ full: true });
  b.open(0);
  await until(async () => (await lines()).length);
  await idle();
  expect((await lines()).map((line) => line.text)).toEqual([`${before.Beta}\n\n${askLimitLine("Beta", resetsAt)}`]);
  expect(b.prompts(1)).toEqual([]);
  await a.api("POST", `groups/${group.id}/messages`, { text: "@Alpha hold:job are you there?" });
  await a.held(0);
  expect(a.prompts(0).map((prompt) => prompt.text.includes("are you there?"))).toEqual([true]);
}, 90_000);

it("the host's bot with every plan used up leaves its words and why for everyone, once", async () => {
  const { a, b, group, working, lines, resetsAt } = await crew({ full: true, host: true });
  a.open(0);
  await until(async () => (await lines()).length);
  await until(async () => !(await working())?.length);
  expect((await lines()).map((line) => line.text)).toEqual([`${before.Alpha}\n\n${askLimitLine("Alpha", resetsAt)}`]);
  expect(a.prompts(1)).toEqual([]);
  await a.api("POST", `groups/${group.id}/messages`, { text: "@Beta hold:job are you there?" });
  await b.held(0);
  expect(b.prompts(0).map((prompt) => prompt.text.includes("are you there?"))).toEqual([true]);
}, 90_000);

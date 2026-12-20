import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { TestCa } from "../phone-relay/testing/pki.ts";
import { harnessFetch, spawnHarness, stopHarness } from "../testing/harness-auth.ts";
import { freePortBlock } from "../testing/ports.ts";
import { createFixtureHome, removeTestData } from "../testing/test-home.ts";
import type { JoinedEntry } from "./joined.ts";

const server = join(import.meta.dirname, "..");
const engines = [
  ["claude", "claudeAgent", "claude-cli", "claude-sonnet-5-5"],
  ["codex", "codex", "codex-app-server", "gpt-6.2-sol"],
  ["gemini", "antigravityAgent", "agy-cli", "gemini-4-hydrogen-high"],
  ["grok", "grokAgent", "acp-cli", "grok-4.7"],
  ["muse", "museAgent", "msp-cli", "muse-spark-1.3"],
] as const;
type Json = string | boolean | Json[] | { [key: string]: Json };
const poll = <T>(fn: () => Promise<T>) => expect.poll(fn, { timeout: 20_000, interval: 100 });
let next = 0;

function pc(name: string, bot: string) {
  const home = createFixtureHome("omb-team-");
  const note = join(home, "notes", "team-check.txt");
  let child: ChildProcess;
  let base: string;
  let stderr = "";
  const api = async (method: string, path: string, body?: Json) => {
    const res = await harnessFetch(base + "/api/" + path, {
      method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const data = JSON.parse(await res.text());
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(data)} ${stderr}`);
    return data;
  };
  return {
    name, bot, note, api, id: "",
    receipts() {
      const path = join(home, "receipts");
      return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
    },
    async start(ca: TestCa, host: string, port: number, peer: number) {
      const { keyPem, certPem } = await ca.issue(host);
      writeFileSync(join(home, "relay.json"), JSON.stringify({ host, key: keyPem, cert: certPem, ca: ca.certPem, port: port + 2, peer: peer + 2 }));
      const instances = Object.fromEntries(engines.map(([id, driver, cli]) => [id, {
        driver, environment: { FAKE_ENGINE: id, FAKE_TEAM_HOME: home, ...(id === "muse" && { META_API_KEY: "fixture-meta-key" }) },
        config: { cli: join(server, "testing", `fake-${cli}.ts`) },
      }]));
      mkdirSync(join(home, ".orbit"), { recursive: true });
      writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances, profile: { name }, features: { memoryNotes: false } }));
      base = `http://127.0.0.1:${port}`;
      child = spawnHarness(process.execPath, ["--import", new URL("../testing/team-room-hook.ts", import.meta.url).href, join(server, "index.ts")], {
        cwd: join(server, ".."),
        env: {
          ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec"].map(key => [key, process.env[key]])),
          HOME: home, USERPROFILE: home, OMB_PORT: String(port), CODEX_HOME: join(home, ".codex"),
          APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
        },
      });
      child.stdout!.resume();
      child.stderr!.on("data", chunk => { stderr = (stderr + chunk).slice(-2000); });
      await vi.waitFor(async () => {
        expect((await harnessFetch(base + "/api/health").catch(() => null))?.ok, stderr).toBe(true);
      }, { timeout: 20_000, interval: 100 });
      this.id = (await api("POST", "bots", { notifications: false })).bot.id;
    },
    async stop() {
      await stopHarness(child);
      removeTestData(home);
    },
  };
}

const a = pc("Ada", "Alpha");
const b = pc("Ben", "Beta");

beforeAll(async () => {
  const port = await freePortBlock([0, 1, 2, 3, 4, 5]);
  const ca = await TestCa.create();
  await Promise.all([a.start(ca, "abcdefghijklmnop.wink.test", port, port + 3), b.start(ca, "ponmlkjihgfedcba.wink.test", port + 3, port)]);
}, 60_000);
afterAll(async () => { await Promise.all([a.stop(), b.stop()]); });

for (const [instanceId, , , model] of engines) {
  for (const [host, guest] of [[a, b], [b, a]] as const) {
    describe.each([false, true])(`${instanceId} in ${host.name}'s group, handoff %s`, (pass) => {
      let group: { id: string; threadId: string; hosted: { roomId: string } };
      let joined: string;
      let person: string;
      const room = async () => (await guest.api("GET", joined)).room;
      beforeAll(async () => {
        for (const side of [host, guest]) {
          const { bot } = await side.api("PATCH", "bots/" + side.id, { name: side.bot, autoApprove: true, modelSelection: { instanceId, model, mode: "pinned" } });
          expect(bot.autoApprove).toBe(true);
        }
        group = (await host.api("POST", "groups", { name: (pass ? "Relay " : "Crew ") + instanceId, memberIds: [host.id], hosted: true })).group;
        joined = "joined/rooms/" + group.hosted.roomId;
        const { code } = await host.api("POST", "rooms/" + group.hosted.roomId + "/invites");
        person = (await guest.api("POST", "joined/join", { code })).room.me.id;
        await guest.api("POST", joined + "/bots", { botId: guest.id });
        await vi.waitFor(async () => expect((await room()).state?.teamBots?.[0]?.name).toBe(guest.bot));
        expect((await room()).state.people[0].works).toBe(false);
        expect((await room()).works).toEqual([]);
      }, 40_000);

      for (const target of [host, guest]) {
        const sender = target === host ? guest : host;
        for (const on of [true, false]) {
          it(`${sender.name}${pass ? "'s bot" : ""} asks ${target.bot} with work ${on ? "on" : "off"}`, async () => {
            const path = target === host ? `rooms/${group.hosted.roomId}/people/${person}` : joined + "/people/host";
            await target.api("POST", path + "/works", { on });
            for (const side of [host, guest]) rmSync(side.note, { force: true });
            const tag = "ticket-" + ++next;
            const text = pass ? `@${sender.bot} pass to ${target.bot} ${tag}` : `@${target.bot} create notes/team-check.txt with the word ok and run node -e "console.log(1)" ${tag}`;
            const before = (await room()).entries.length;
            await sender.api("POST", sender === host ? `groups/${group.id}/messages` : joined + "/send", { text });
            const lines = async (): Promise<JoinedEntry[]> => (await room()).entries.slice(before);
            await poll(async () => (await lines()).map(line => line.author.name)).toContain(target.bot);
            const answer = (await lines()).find(line => line.author.name === target.bot)!;
            const turns = target.receipts().filter(row => row.tag === tag);
            expect(turns, answer.text).toHaveLength(1);
            const { argv, sandbox, system, prompt, reply, engine } = turns[0];
            expect(engine).toBe(instanceId);
            expect(prompt).toContain("create notes/team-check.txt");
            expect(prompt).toContain("console.log(1)");
            expect(answer.text).toBe(reply);
            await poll(async () => (await host.api("GET", `threads/${group.threadId}/messages`)).messages.find((m: { roomEntryId?: string }) => m.roomEntryId === answer.id)?.text).toBe(reply);
            if (pass) expect((await lines())[1]).toMatchObject({ author: { kind: "bot", name: sender.bot }, text: expect.stringContaining("@" + target.bot) });
            expect(existsSync(sender.note)).toBe(false);
            expect(reply).toBe(on ? tag + " ok 1" : (target === host ? "The host" : guest.name) + " has to turn this on for you.");
            expect(existsSync(target.note)).toBe(on);
            if (on) {
              expect(readFileSync(target.note, "utf8")).toBe("ok");
              expect(system + prompt).not.toContain("Read-only turn: no file edits or commands.");
              expect(system + prompt).not.toMatch(/you cannot (edit files|run commands)/);
            } else expect(system + prompt).toContain("Read-only turn: no file edits or commands.");
            if (instanceId === "codex") expect(sandbox).toBe(on ? "danger-full-access" : "read-only");
            if (instanceId === "claude") {
              expect(argv[argv.indexOf("--disallowedTools") + 1].includes("Write")).toBe(!on);
              expect(argv.includes("--no-chrome")).toBe(!on);
              expect(argv[argv.indexOf("--permission-mode") + 1]).toBe(on ? "acceptEdits" : "default");
            }
            if (instanceId === "muse") {
              expect(argv.includes("--disable-shell")).toBe(!on);
              expect(argv.includes("--disable-write")).toBe(!on);
            }
            if (instanceId === "grok" || instanceId === "gemini") expect(argv.includes("plan")).toBe(!on);
            if (instanceId === "gemini") expect(argv.includes("--dangerously-skip-permissions")).toBe(on);
          }, 45_000);
        }
      }
    });
  }
}

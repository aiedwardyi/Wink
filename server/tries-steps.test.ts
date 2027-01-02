import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import type { RuntimeEvent } from "./contracts.ts";
import { claudeShell, codexShell } from "./drivers/shell-exit.ts";
import { Store } from "./store.ts";
import { seedTaskResumePacket } from "./task-state-fold.ts";
import { removeTestData } from "./testing/test-home.ts";
import { botTries, removeTries, saveTry, STEP_TRIES_DIR, stepTriesPath, triesPath, VERIFY_TRIES_DIR } from "./tries.ts";
import { parseTries } from "./tries-read.ts";

const PR = "https://github.com/o/r/pull/12";
type Step = { step: string; status: "pending" | "active" | "done" | "skipped" };
type ToolEvent = Partial<Extract<RuntimeEvent, { type: "item.completed"; itemType: "tool" }>>;
type Fields = Omit<ToolEvent, "type" | "itemType"> & { type: RuntimeEvent["type"]; itemType?: "tool" | "assistant_text"; text?: string; phase?: string };
type Saved = { goal?: string; artifacts?: Array<{ ref: string; label: string }> };
const done = (step: string): Step => ({ step, status: "done" });
const active = (step: string): Step => ({ step, status: "active" });

const rows = (bot: string) => existsSync(stepTriesPath(bot)) ? parseTries(readFileSync(stepTriesPath(bot), "utf8")) : [];
const got = (bot: string) => rows(bot).map((row) => [row.expected, row.got, row.result]);

let n = 0;
beforeEach(() => {
  removeTestData(VERIFY_TRIES_DIR);
  removeTestData(STEP_TRIES_DIR);
});

/** One bot in one group, its plan saved through the real route; boot() again stands for a restart. */
async function rig(options: { hosted?: boolean; guest?: boolean } = {}) {
  const store = new Store(() => ({ instanceId: "test", model: "m" }));
  const bot = store.createBot(), group = store.createGroup("Film", [bot.id]), chat = options.guest ? bot.threadId : group.threadId;
  if (options.hosted) Object.assign(group, { hosted: { roomId: "room-1" } });
  store.writeTaskPacket(seedTaskResumePacket({ threadId: chat, botId: bot.id, text: "Make a film", messageId: "m1", now: 1, turnsAtWrite: 0 }));
  const SLOT = "room-reply-1";
  async function boot() {
    vi.resetModules();
    const [{ createInternalRoutes }, { createStepTries }] = await Promise.all([import("./internal-routes.ts"), import("./tries-steps.ts")]);
    const tries = createStepTries({ context: () => ({ project: "", model: "m" }), slot: () => SLOT });
    const deps: Partial<Parameters<typeof createInternalRoutes>[0]> = {
      store, readOnlyTurn: () => false, planTurn: () => (options.guest ? { guest: { id: "wire-bot", send() {} } } : { lineId: "m1" }), stepsDone: tries.done,
      taskPacketForWrite: store.taskPacket.bind(store), persistTaskPacket: store.writeTaskPacket.bind(store),
    };
    // SAFETY: the task-state route reads only the deps set above.
    const route = createInternalRoutes(deps as Parameters<typeof createInternalRoutes>[0]);
    // SAFETY: the step tries read only an event's type, thread and the fields each test gives.
    const event = (fields: Fields) => tries.event({ eventId: `e${++n}`, provider: "codex", threadId: SLOT, createdAt: new Date(0).toISOString(), turnId: "turn-1", ...fields } as RuntimeEvent);
    return {
      tries,
      turn: () => event({ type: "turn.started" }),
      end: () => event({ type: "turn.completed", ok: true }),
      tool: (fields: ToolEvent) => event({ type: "item.completed", itemType: "tool", itemId: `i${n}`, ok: true, ...fields }),
      run: (command: string, exitCode: number) => event({ type: "item.completed", itemType: "tool", itemId: `i${n}`, ok: exitCode === 0, ...codexShell({ type: "commandExecution", command, exitCode, status: "completed" }) }),
      say: (text: string, phase?: string) => event({ type: "item.completed", itemType: "assistant_text", text, phase }),
      async save(plan: Step[], more: Saved = {}) {
        // SAFETY: the route reads the body from the request's data and end events only.
        const req = new EventEmitter() as IncomingMessage;
        let code = 0;
        const answer: Partial<ServerResponse> = {};
        answer.writeHead = (status: number) => { code = status; return res; };
        answer.end = () => res;
        // SAFETY: the route answers through writeHead and end only.
        const res = answer as ServerResponse;
        const pending = route.taskState(req, res);
        req.emit("data", JSON.stringify({ fromBotId: bot.id, fromThreadId: chat, plan, ...more }));
        req.emit("end");
        await pending;
        expect(code).toBe(200);
        await tries.settled();
      },
    };
  }
  return { bot: bot.id, chat, group, store, boot };
}

it("saves one row when a step is marked done: its own words against the run the turn showed", async () => {
  const { bot, chat, boot } = await rig();
  const at = await boot();
  at.turn();
  await at.save([active("Fix the boot test")]);
  at.run("pnpm test boot", 1);
  at.run("pnpm test boot", 0);
  at.tool({ writes: ["src/boot.ts"] });
  await at.save([done("Fix the boot test")]);
  expect(rows(bot)).toMatchObject([{ bot, chat, kind: "step", check: "Fix the boot test", expected: "Fix the boot test", got: "pnpm test boot -> exit 0", result: "HIT", try: 1, model: "m" }]);
});

it("uses the strongest proof there is, and claims nothing without one", async () => {
  const { bot, chat, boot } = await rig();
  const at = await boot();
  const steps = ["Check", "Open the PR", "Draw", "Cut", "Explain", "Think"].map(active);
  const finish = (i: number) => { steps[i] = done(steps[i]!.step); return at.save(steps); };
  at.turn();
  await at.save(steps);
  at.run("pnpm test", 1);
  at.tool({ pr: PR });
  await finish(0);
  at.tool({ pr: PR });
  at.tries.picture(bot, chat, "poster.png");
  await finish(1);
  at.tries.picture(bot, chat, "poster.png");
  at.tool({ writes: ["C:\\work\\notes.md"] });
  await finish(2);
  at.tool({ writes: [join("out", "teaser.mp4")] });
  at.say("Cut it to 30 seconds.");
  await finish(3);
  at.say("Reading the brief", "commentary");
  at.say("> what somebody else wrote\n\n## The brief wants **one** hero shot.\nMore below.");
  await finish(4);
  at.say("Still thinking", "commentary");
  await finish(5);
  expect(got(bot)).toEqual([
    ["Check", "pnpm test -> exit 1", "MISS"],
    ["Open the PR", "PR #12", "HIT"],
    ["Draw", "poster.png", "HIT"],
    ["Cut", "teaser.mp4", "HIT"],
    ["Explain", "The brief wants **one** hero shot.", "NO-READING"],
    ["Think", null, "NO-READING"],
  ]);
  expect(rows(bot)[1]!.evidence).toBe(PR);
});

it("takes a file the same save names, and nothing an earlier turn showed", async () => {
  const { bot, store, boot } = await rig();
  store.patchBot(bot, { autoApprove: true });
  const file = join(DATA_DIR, "film.txt");
  writeFileSync(file, "x");
  const at = await boot();
  at.turn();
  at.run("pnpm test", 0);
  at.end();
  at.turn();
  await at.save([done("Plan the film"), active("Write it")]);
  await at.save([done("Plan the film"), done("Write it")], { artifacts: [{ ref: file, label: "Film" }] });
  expect(got(bot)).toEqual([["Plan the film", null, "NO-READING"], ["Write it", "film.txt", "HIT"]]);
});

it("shows one proof for several steps ended at once, but proves none of them with it", async () => {
  const { bot, boot } = await rig();
  const at = await boot();
  at.turn();
  at.run("pnpm test", 0);
  await at.save([done("Write"), done("Test")]);
  expect(got(bot)).toEqual([["Write", "pnpm test -> exit 0", "NO-READING"], ["Test", "pnpm test -> exit 0", "NO-READING"]]);
});

it("saves nothing for a skipped step, a step taken back, a second save or a plan written new, also over a restart", async () => {
  const { bot, boot } = await rig();
  let at = await boot();
  at.turn();
  await at.save([active("Film"), { step: "Dub", status: "skipped" }]);
  await at.save([done("Film")]);
  await at.save([done("Film")]);
  await at.save([done("Film")], { goal: "A film" });
  expect(rows(bot)).toHaveLength(1);
  at = await boot();
  await at.save([done("Film"), active("Cut")]);
  // dropped, then listed again as done
  await at.save([active("Cut")]);
  at = await boot();
  await at.save([done("Film"), active("Cut")]);
  // reworded
  await at.save([done("Film it"), active("Cut")]);
  // the same words twice in one plan
  await at.save([active("Film it"), done("Film it")]);
  await at.save([active("Film it"), done("Film it")], { goal: "Another film" });
  expect(rows(bot).map((row) => row.check)).toEqual(["Film"]);
  await at.save([active("Film")]);
  expect(rows(bot)).toHaveLength(1);
});

it("counts a step done again after it was taken back as its next try", async () => {
  const { bot, boot } = await rig();
  const at = await boot();
  at.turn();
  at.run("pnpm test", 1);
  await at.save([done("Fix it")]);
  await at.save([active("Fix it")]);
  at.run("pnpm test", 0);
  await at.save([done("Fix it")]);
  expect(rows(bot).map((row) => [row.try, row.result, row.fixed])).toEqual([[1, "MISS", false], [2, "HIT", true]]);
  expect(await botTries(bot)).toMatchObject([{ kind: "step", check: "Fix it", result: "HIT", tries: [{ try: 2 }, { try: 1 }] }]);
});

it.each([{ hosted: true }, { guest: true }])("saves a shared group's step under the bot of this PC: %o", async (options) => {
  const { bot, chat, boot } = await rig(options);
  const at = await boot();
  at.turn();
  await at.save([done("Film")]);
  expect(rows(bot)).toMatchObject([{ bot, chat, expected: "Film" }]);
  expect(existsSync(stepTriesPath("wire-bot"))).toBe(false);
});

it("keeps a secret in a step or an answer out of the row", async () => {
  const { bot, boot } = await rig();
  const secret = "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789";
  const at = await boot();
  at.turn();
  at.say(`The key is ${secret}`);
  await at.save([done(`Try ${secret}`)]);
  expect(rows(bot)).toHaveLength(1);
  expect(readFileSync(stepTriesPath(bot), "utf8")).not.toContain(secret);
});

it("reads the PR a run opened, not one it only looked at", () => {
  expect(claudeShell("Bash", { command: "gh pr create --fill" }, false, `Creating pull request\n${PR}\n`)).toEqual({ pr: PR });
  expect(claudeShell("Bash", { command: "gh pr view 12" }, false, PR)).toEqual({});
  expect(claudeShell("Bash", { command: "gh pr create --fill" }, true, `Exit code 1\na pull request already exists: ${PR}`)).toEqual({});
  expect(codexShell({ type: "commandExecution", command: "gh pr create --fill", exitCode: 0, status: "completed", aggregatedOutput: PR })).toEqual({ pr: PR });
});

const check = (i: number, result: "HIT" | "MISS") => ({
  ts: new Date(1_700_000_000_000 + i * 1000).toISOString(), bot: "bot-1", chat: "t", runId: `r${i}`, episode: `p${i}`, try: 1, expected: "pass" as const, got: result === "HIT" ? "pass" as const : "fail" as const,
  fixed: result === "HIT", status: "completed" as const, files: [], project: "", kind: "test" as const, check: `cmd ${i % 3}`, result, model: "m", evidence: "",
});
const step = (i: number) => ({ ...check(i, "HIT"), kind: "step" as const, check: `Step ${i}`, expected: `Step ${i}`, got: "a.png", episode: `s${i}` });
const summary = () => {
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/tries-summary.ts", import.meta.url)), DATA_DIR], { windowsHide: true, encoding: "utf8" });
  if (run.status !== 0) throw new Error(run.stderr);
  return JSON.parse(run.stdout);
};

it("leaves every reader of the other tries as it was: their file, their cap, their counts and their problems", async () => {
  for (let i = 0; i < 190; i++) await saveTry(check(i, i % 5 ? "HIT" : "MISS"));
  const file = readFileSync(triesPath("bot-1"), "utf8"), before = summary()["bot-1"], problems = await botTries("bot-1");
  for (let i = 0; i < 300; i++) await saveTry(step(i));
  expect(readFileSync(triesPath("bot-1"), "utf8") === file).toBe(true);
  expect(readdirSync(VERIFY_TRIES_DIR)).toEqual(["bot-1.ndjson"]);
  expect(readFileSync(stepTriesPath("bot-1"), "utf8").trim().split("\n").length).toBeLessThanOrEqual(252);
  expect(summary()["bot-1"]).toEqual({ ...before, steps: { tries: 300, hit: 300, miss: 0, noReading: 0 } });
  const after = await botTries("bot-1");
  expect(after.filter((each) => each.kind !== "step")).toEqual(problems);
  expect(after.filter((each) => each.kind === "step")).toHaveLength(200);
  removeTries("bot-1");
  expect([triesPath("bot-1"), stepTriesPath("bot-1")].filter((path) => existsSync(path))).toEqual([]);
});

it("counts a bot that has only steps", () => {
  mkdirSync(STEP_TRIES_DIR, { recursive: true });
  writeFileSync(stepTriesPath("bot-2"), `${JSON.stringify({ ...step(1), bot: "bot-2" })}\n`);
  expect(summary()["bot-2"]).toMatchObject({ tries: 0, problems: 0, steps: { tries: 1, hit: 1 } });
});

it("is fed by every turn's events and shown pictures in index.ts", () => {
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  for (const wire of ["stepTries.event(event)", "stepsDone: stepTries.done", "pictureShown: stepTries.picture"]) expect(source).toContain(wire);
});

// Three PCs, one shared group and one group of the host's own: bots hand work to each other, line by line.
// The engine is a fake. A line's hold:<name> stops the turn that reads it, so the test picks each answer in turn.
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { BOTS_PAUSED_LINE } from "../../shared/bot-chain.ts";
import { ROOT_TURNS } from "../comms-root.ts";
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
const shared = createFixtureHome("omb-rounds-holds-");
const holds = join(shared, "holds");
const open = (hold: string) => writeFileSync(join(holds, hold), "");
const held = (hold: string) => until(() => existsSync(join(holds, `${hold}.argv`)));
let count = 0;

type Turn = { text: string; readOnly?: boolean; integrations: { agents: { env: Record<string, string> } } };
type Line = { id: string; author: { kind: string; name: string }; text: string };

function pc(person: string, names: string[]) {
  const home = createFixtureHome("omb-rounds-");
  const log = join(home, "turns.ndjson");
  let child: ChildProcess;
  let port = 0;
  let stderr = "";
  const api = async (method: string, path: string, body?: unknown, token?: string) => {
    const res = await harnessFetch(`http://127.0.0.1:${port}/api/${path}`, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${person} ${method} ${path}: ${res.status} ${text} ${stderr}`);
    return JSON.parse(text);
  };
  const bots = names.map((name) => {
    const reply = join(home, `${name}.json`);
    const bot = { name, reply, person, id: "", roomId: "", answer(text: string) {
      writeFileSync(reply, JSON.stringify([
        { type: "assistant", message: { id: `msg-${++count}`, content: [{ type: "text", text }] } },
        { type: "result", subtype: "success", is_error: false, result: text, total_cost_usd: 0 },
      ]));
    } };
    return bot;
  });
  const self = {
    person, bots, api, me: "",
    turns: (): Turn[] => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((line) => line.kind === "sendTurn").map((line) => line.input),
    async boot() {
      child = spawnHarness(process.execPath, ["--import", hook("team-room-hook"), "--import", hook("golden-hook"), join(server, "index.ts")], {
        cwd: join(server, ".."),
        env: {
          ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec"].map((key) => [key, process.env[key]])),
          HOME: home, USERPROFILE: home, OMB_PORT: String(port), GOLDEN_LOG: log,
          APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
        },
      });
      child.stdout!.resume();
      child.stderr!.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000); });
      await until(async () => (await harnessFetch(`http://127.0.0.1:${port}/api/health`).catch(() => null))?.ok);
    },
    async start(ca: TestCa, host: string, at: number, peer: number) {
      const { keyPem, certPem } = await ca.issue(host);
      port = at;
      mkdirSync(join(home, ".orbit"), { recursive: true });
      writeFileSync(join(home, "relay.json"), JSON.stringify({ host, key: keyPem, cert: certPem, ca: ca.certPem, port: port + 2, peer: peer + 2 }));
      writeFileSync(log, "");
      writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({
        profile: { name: person }, features: { memoryNotes: false },
        instances: Object.fromEntries(bots.map((bot, n) => [n ? `script${n}` : "claude", { driver: "claudeAgent", environment: { FAKE_CLAUDE_HOLD_DIR: holds, FAKE_CLAUDE_REPLY_FIXTURE: bot.reply }, config: { cli: join(server, "testing", "fake-claude-cli.ts") } }])),
      }));
      await self.boot();
      for (const [n, bot] of bots.entries()) {
        bot.answer("Done.");
        bot.id = (await api("POST", "bots", { notifications: false })).bot.id;
        await api("PATCH", `bots/${bot.id}`, { name: bot.name, autoApprove: true, modelSelection: { instanceId: n ? `script${n}` : "claude", model: "claude-fake", mode: "pinned" } });
      }
    },
    stop: () => stopHarness(child),
    drop: () => removeTestData(home),
  };
  return self;
}

const ada = pc("Ada", ["Alpha", "Alto"]);
const ben = pc("Ben", ["Beta"]);
const cam = pc("Cam", ["Cedar"]);
const pcs = [ada, ben, cam];
const [alpha, alto, beta, cedar] = pcs.flatMap((each) => each.bots) as [Bot, Bot, Bot, Bot];
type Bot = (typeof ada.bots)[number];
let team: { id: string; hosted: { roomId: string } };
let desk: { id: string };
let joined = "";

const groupNow = async (id: string) => (await ada.api("GET", "bots?messages=500")).groups.find((group: { id: string }) => group.id === id);
const roomOf = async (side: typeof ada) => (await side.api("GET", `${joined}?limit=500`)).room;
const lines = async (id = team.id): Promise<Line[]> => id === team.id ? (await roomOf(ben)).entries
  : (await groupNow(id)).messages.flatMap((row: { id: string; kind: string; role: string; text?: string; from?: { name: string }; tool?: { name: string } }) =>
    row.kind === "text" ? [{ id: row.id, author: { kind: row.role, name: row.from?.name ?? "Ada" }, text: row.text ?? "" }] : row.tool?.name.startsWith("Bot messaging paused") ? [{ id: row.id, author: { kind: "bot", name: "" }, text: BOTS_PAUSED_LINE }] : []);
const says = (side: typeof ada, text: string, id = team.id) => side === ada ? ada.api("POST", `groups/${id}/messages`, { text }) : side.api("POST", `${joined}/send`, { text });
const idle = async () => {
  await until(async () => {
    const groups = [await groupNow(team.id), await groupNow(desk.id)];
    // each PC of its own bots: the fake ones take turns faster than the host takes word of them
    const rooms = [await roomOf(ben), await roomOf(cam)];
    return groups.every((group) => !group.working && !group.busyBotId && !group.replying?.length && !group.waitingBotIds?.length)
      && rooms.every((room) => room.link === "live" && !room.myBots.some((bot: { working?: boolean; waiting?: boolean }) => bot.working || bot.waiting));
  });
};
/** The new lines once nothing runs or waits on any PC, the same number on each. */
async function rows(from: number, id = team.id) {
  await idle();
  const all = (await lines(id)).slice(from);
  if (id === team.id) for (const side of [ben, cam]) await until(async () => (await roomOf(side)).entries.length === from + all.length);
  return all.map((line) => [line.author.name, line.text]);
}
/** The bots take turns; each answer names the next step, and the last tags nobody. */
async function relay(asker: typeof ada, order: Bot[], id = team.id, before?: (step: number) => Promise<void>) {
  const key = `run${++count}`;
  const step = (n: number) => `do step ${n} hold:${key}-${n}`;
  const from = (await lines(id)).length;
  await says(asker, `@${order[0]!.name} ${step(0)}`, id);
  for (const [n, bot] of order.entries()) {
    await held(`${key}-${n}`);
    const next = order[n + 1];
    bot.answer(next ? `@${next.name} ${step(n + 1)}` : `All done ${key}.`);
    await before?.(n);
    open(`${key}-${n}`);
  }
  await until(async () => (await lines(id)).some((line) => line.text === `All done ${key}.`));
  const want = [[asker.person, `@${order[0]!.name} ${step(0)}`], ...order.map((bot, n) => [bot.name, order[n + 1] ? `@${order[n + 1]!.name} ${step(n + 1)}` : `All done ${key}.`])];
  return { got: await rows(from, id), want, key };
}
const share = async (side: typeof ada, bot: Bot, on: boolean) => {
  await side.api("POST", `${side === ada ? `rooms/${team.hosted.roomId}` : joined}/bots/${bot.roomId}/share`, { on });
  for (const each of [ben, cam]) await until(async () => {
    const { state } = await roomOf(each);
    return Boolean([...state.bots, ...state.teamBots].find((row: { id: string }) => row.id === bot.roomId)?.shared) === on;
  });
};

beforeAll(async () => {
  mkdirSync(holds, { recursive: true });
  const ca = await TestCa.create();
  const port = await freePortBlock(Array.from({ length: 9 }, (_, n) => n));
  await ada.start(ca, "abcdefghijklmnop.wink.test", port, port + 3);
  await Promise.all([ben.start(ca, "ponmlkjihgfedcba.wink.test", port + 3, port), cam.start(ca, "cdefghijklmnopqr.wink.test", port + 6, port)]);
  team = (await ada.api("POST", "groups", { name: "Lighthouse", memberIds: ada.bots.map((bot) => bot.id), hosted: true })).group;
  desk = (await ada.api("POST", "groups", { name: "Desk", memberIds: ada.bots.map((bot) => bot.id) })).group;
  for (const { id } of [team, desk]) await ada.api("PATCH", `groups/${id}`, { defaultResponder: { kind: "mentions" } });
  joined = `joined/rooms/${team.hosted.roomId}`;
  for (const bot of ada.bots) bot.roomId = bot.id;
  for (const side of [ben, cam]) {
    const { code } = await ada.api("POST", `rooms/${team.hosted.roomId}/invites`);
    side.me = (await side.api("POST", "joined/join", { code })).room.me.id;
    for (const bot of side.bots) {
      await side.api("POST", `${joined}/bots`, { botId: bot.id });
      bot.roomId = await until(async () => (await roomOf(side)).myBots.find((mine: { botId: string }) => mine.botId === bot.id)?.id);
    }
  }
  for (const side of [ben, cam]) await until(async () => (await roomOf(side)).state?.teamBots?.length === 2);
  for (const side of pcs) for (const bot of side.bots) await share(side, bot, true);
}, 120_000);

afterAll(async () => {
  await Promise.all(pcs.map((each) => each.stop()));
  for (const each of pcs) each.drop();
  removeTestData(shared);
});

describe("bots that hand work back and forth", () => {
  it.each([
    ["both on the host", () => [alpha, alto], true],
    ["one on each side", () => [alpha, beta], true],
    ["on two other PCs", () => [beta, cedar], true],
    ["in a group on one PC", () => [alpha, alto], false],
  ] as const)("go on for five hand-overs, each step once and in order, %s", async (_where, pair, hosted) => {
    const [one, two] = pair();
    const { got, want, key } = await relay(ada, [one!, two!, one!, two!, one!, two!], hosted ? team.id : desk.id);
    expect(got).toEqual(want);
    // every turn was sent the words of its own step last
    const steps = pcs.flatMap((side) => side.turns()).flatMap((turn) => [...turn.text.matchAll(new RegExp(`hold:${key}-(\\d)`, "g"))].at(-1)?.[1] ?? []);
    expect(steps.sort()).toEqual(["0", "1", "2", "3", "4", "5"]);
  }, 90_000);

  it("runs a bot once that a person's message and an earlier answer both tag", async () => {
    const from = (await lines()).length;
    const hold = `round${++count}`;
    alpha.answer("@Alto take the table too");
    alto.answer("Map and table done.");
    await says(ada, `@Alpha take the list hold:${hold} @Alto take the map`);
    await held(hold);
    open(hold);
    await until(async () => (await lines()).slice(from).some((line) => line.text === "Map and table done."));
    expect((await rows(from)).slice(1)).toEqual([["Alpha", "@Alto take the table too"], ["Alto", "Map and table done."]]);
  }, 60_000);

  it.each([["the host's bot", 2], ["a teammate's bot", 3]] as const)("end on Stop in a later round while %s works", async (_who, at) => {
    const key = `stop${++count}`;
    const from = (await lines()).length;
    const order = [alpha, beta, alpha, beta];
    await says(ada, `@Alpha go hold:${key}-0`);
    for (let n = 0; n < at; n++) {
      await held(`${key}-${n}`);
      order[n]!.answer(`@${order[n + 1]!.name} go hold:${key}-${n + 1}`);
      open(`${key}-${n}`);
    }
    await held(`${key}-${at}`);
    order[at]!.answer(`@${at === 2 ? "Beta" : "Alpha"} go on after ${key}`);
    await ada.api("POST", `groups/${team.id}/interrupt`, {});
    open(`${key}-${at}`);
    await idle();
    for (const bot of [alpha, beta]) bot.answer(`${bot.name} is here.`);
    await says(ada, "@Alpha @Beta fresh start");
    await until(async () => (await lines()).slice(from).filter((line) => line.text.endsWith(" is here.")).length >= 2);
    expect((await rows(from)).map(([, text]) => text).filter((text) => text!.endsWith(" is here.")).sort()).toEqual(["Alpha is here.", "Beta is here."]);
  }, 60_000);

  it("give a busy bot, and one whose PC sleeps, the tag once when it is free or back", async () => {
    const own = `own${++count}`;
    await says(ben, `@Beta my own task hold:${own}`);
    await held(own);
    const from = (await lines()).length;
    alpha.answer("@Beta check the draft");
    // a hold of its own: else it stops at the one it reads in the lines above
    const draft = `draft${++count}`;
    open(draft);
    await says(ada, `@Alpha draft it hold:${draft}`);
    await until(async () => (await lines()).slice(from).some((line) => line.author.name === "Alpha"));
    beta.answer("Beta is done.");
    open(own);
    await until(async () => (await lines()).slice(from).filter((line) => line.text === "Beta is done.").length === 2);
    expect((await rows(from)).filter(([name]) => name === "Beta")).toHaveLength(2);

    const sleep = `sleep${++count}`;
    const later = (await lines()).length;
    await says(ada, `@Alpha draft it again hold:${sleep}`);
    await held(sleep);
    await ben.stop();
    open(sleep);
    await until(async () => (await groupNow(team.id)).messages.filter((row: { text?: string }) => row.text === "@Beta check the draft").length === 2);
    await ben.boot();
    await until(async () => (await lines()).slice(later).some((line) => line.author.name === "Beta"));
    expect((await rows(later)).filter(([name]) => name === "Beta")).toEqual([["Beta", "Beta is done."]]);
  }, 120_000);

  it.each([true, false])("keep the rights of the first round in the later ones of a teammate's request (shared %s)", async (on) => {
    await share(ada, alpha, on);
    try {
      const { got, want, key } = await relay(ben, [beta, alpha, beta, alpha, beta]);
      expect(got).toEqual(want);
      const mine = ada.turns().filter((turn) => turn.text.includes(`hold:${key}-`));
      expect(mine.map((turn) => Boolean(turn.readOnly))).toEqual([!on, !on]);
    } finally {
      await share(ada, alpha, true);
    }
  }, 90_000);

  it("start every bot a line tags once, on any PC, and none from a code block", async () => {
    const from = (await lines()).length;
    beta.answer("@Cedar the map, @Alpha the table, @Alto the list, and @Cedar the title\n```text\n@Beta export\n```");
    alpha.answer("Like this:\n```text\n@Alto export\n```");
    alto.answer("List done.");
    cedar.answer("Map done.");
    await says(cam, "@Beta share it out");
    await until(async () => (await lines()).slice(from).length === 5);
    expect((await rows(from)).slice(2).map(([name]) => name).sort()).toEqual(["Alpha", "Alto", "Cedar"]);
  }, 60_000);

  it.each([["the host's bot", () => ada, () => alpha, () => [beta, alto]], ["a teammate's bot", () => ben, () => beta, () => [alpha, cedar]]] as const)("wait for the answer of %s before they start a job it posted, and start it once", async (_who, sideOf, from, to) => {
    const [side, writer] = [sideOf(), from()];
    for (const target of to()) {
      const hold = `post${++count}`;
      const start = (await lines()).length;
      await says(side, `@${writer.name} draft it hold:${hold}`);
      await held(hold);
      const turn = side.turns().findLast((each) => each.text.includes(`hold:${hold}`))!;
      await side.api("POST", "internal/post-to-group", { group: "Lighthouse", text: `Draft to follow. @${target.name} check it` }, turn.integrations.agents.env.OMB_COMMS_TOKEN);
      writer.answer(`Draft 73 is ready. @${target.name} check it`);
      target.answer(`Checked ${hold}.`);
      await until(async () => (await lines()).length === start + 2);
      open(hold);
      await until(async () => (await lines()).slice(start).some((line) => line.text === `Checked ${hold}.`));
      expect((await rows(start)).slice(1)).toEqual([
        [writer.name, `Draft to follow. @${target.name} check it`], [writer.name, `Draft 73 is ready. @${target.name} check it`], [target.name, `Checked ${hold}.`],
      ]);
    }
  }, 90_000);

  const long: [string, (name: string) => string, boolean][] = [
    ["a tag at both ends", (name) => `@${name} ${"a".repeat(20_016)} @${name} go on`, true],
    ["a tag in a code block two lines share", (name) => `\`\`\`text\n${"a".repeat(19_991)}\n@${name} sample\n\`\`\``, false],
    ["a tag in the middle of a word", (name) => `${"a".repeat(20_000)}@${name} literal`, false],
  ];
  it.each([["the host's bot", () => ada, () => alpha, () => [beta, alto]], ["a teammate's bot", () => ben, () => beta, () => [alpha, cedar]]] as const)("start a bot once, or not at all, from an answer of %s that takes two lines", async (_who, sideOf, from, to) => {
    const [side, writer] = [sideOf(), from()];
    for (const target of to()) for (const [what, text, starts] of long) for (const posts of [false, true]) {
      const hold = `long${++count}`;
      const start = (await lines()).length;
      await says(side, `@${writer.name} draft it hold:${hold}`);
      await held(hold);
      const turn = side.turns().findLast((each) => each.text.includes(`hold:${hold}`))!;
      if (posts) await side.api("POST", "internal/post-to-group", { group: "Lighthouse", text: `Draft to follow. @${target.name} check it` }, turn.integrations.agents.env.OMB_COMMS_TOKEN);
      writer.answer(text(target.name));
      target.answer(`Checked ${hold}.`);
      if (posts) await until(async () => (await lines()).length === start + 2);
      open(hold);
      await until(async () => (await lines()).slice(start).filter((line) => line.author.name === writer.name).length === (posts ? 3 : 2));
      expect.soft((await rows(start)).filter(([name]) => name === target.name), `${what}, ${posts ? "after a post" : "alone"}`).toEqual(starts || posts ? [[target.name, `Checked ${hold}.`]] : []);
    }
  }, 180_000);

  it.each([["the host's bot", () => ada, () => alpha, () => ben, () => beta], ["a teammate's bot", () => ben, () => beta, () => cam, () => cedar]] as const)("start a bot whose PC slept once from a post of %s and its answer", async (_who, sideOf, from, awayOf, to) => {
    const [side, writer, away, target] = [sideOf(), from(), awayOf(), to()];
    const hold = `nap${++count}`;
    const start = (await lines()).length;
    await says(side, `@${writer.name} draft it hold:${hold}`);
    await held(hold);
    await away.stop();
    const turn = side.turns().findLast((each) => each.text.includes(`hold:${hold}`))!;
    await side.api("POST", "internal/post-to-group", { group: "Lighthouse", text: `Draft to follow. @${target.name} check it` }, turn.integrations.agents.env.OMB_COMMS_TOKEN);
    writer.answer(`Draft 74 is ready. @${target.name} check it`);
    target.answer(`Checked ${hold}.`);
    open(hold);
    const seen = async () => (await groupNow(team.id)).messages.filter((row: { text?: string }) => row.text?.endsWith(`@${target.name} check it`)).length;
    const before = await seen();
    await until(async () => (await groupNow(team.id)).messages.some((row: { text?: string }) => row.text === `Draft 74 is ready. @${target.name} check it`));
    expect(before).toBeGreaterThan(0);
    await away.boot();
    await until(async () => (await lines()).slice(start).some((line) => line.text === `Checked ${hold}.`));
    expect((await rows(start)).filter(([name]) => name === target.name)).toEqual([[target.name, `Checked ${hold}.`]]);
  }, 120_000);

  // last: 24 turns in a few seconds use up what the host takes of "is working" from one person in a minute
  it.each([["one on each side", () => [alpha, beta]], ["on two other PCs", () => [beta, cedar]]] as const)("stop after 24 quick turns with one line on every PC, and go on once a person writes, %s", async (_where, pair) => {
    const [one, two] = pair();
    const from = (await lines()).length;
    one!.answer(`@${two!.name} your turn`);
    two!.answer(`@${one!.name} your turn`);
    await says(ada, `@${one!.name} start`);
    await until(async () => (await lines()).slice(from).some((line) => line.text === BOTS_PAUSED_LINE));
    const got = await rows(from);
    expect(got).toHaveLength(1 + ROOT_TURNS + 1);
    for (const side of [ben, cam]) expect((await roomOf(side)).entries.slice(from).filter((line: Line) => line.text === BOTS_PAUSED_LINE)).toHaveLength(1);
    expect((await groupNow(team.id)).messages.filter((row: { text?: string }) => row.text === BOTS_PAUSED_LINE).length).toBeGreaterThan(0);
    const again = await relay(cam, [one!, two!, one!]);
    expect(again.got).toEqual(again.want);
  }, 120_000);
});

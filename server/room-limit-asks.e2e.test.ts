import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, expect, it } from "vitest";
import { z } from "zod";

import { formatAskReset } from "../shared/ask-end.ts";
import { beside, continuationNote, handed, hour, pastDue, promptEntries, read, setup, until } from "./testing/room-limit.ts";
import { TASK_RESUME_PROMPT } from "./turn-context.ts";

it("continues a teammate room ask on the next Claude sign-in after usage_limit_reached without posting a failure line", async () => {
  const h = await setup({ alternatives: 1, spent: true });
  const mina = await h.addPerson("Mina", true);
  const sent = await h.teammateSend(mina.id, "@Scout check the deploy status");
  assert(sent.ask);

  const settled = await h.waitAskSettled(sent.ask.id);
  expect(settled.state).toBe("done");
  await until(async () => expect((await h.currentGroup()).working).toBeFalsy());

  const roomLines = (await h.entries()).filter((e) => e.author.kind === "bot");
  expect(roomLines).toHaveLength(1);
  expect(roomLines[0]).toMatchObject({
    author: { kind: "bot", id: h.bot.id, name: "Scout" },
    text: "hello from fake claude",
    replyToId: sent.entry.id,
    askId: sent.ask.id,
  });
  expect(roomLines[0]!.askEnd).toBeUndefined();
  expect(roomLines.some((e) => e.text.includes("couldn't finish this"))).toBe(false);

  const firstPrompts = promptEntries(h.claude);
  const secondPrompts = promptEntries(h.profiles[0]!.home);
  expect(firstPrompts).toHaveLength(1);
  expect(secondPrompts).toHaveLength(1);
  expect(secondPrompts[0]!.text).toContain("check the deploy status");
  expect(secondPrompts[0]!.text).toContain('"Mina" asked you:');
  expect(secondPrompts[0]!.text).toContain(TASK_RESUME_PROMPT);
  expect(secondPrompts[0]!.text).toContain(continuationNote);
  expect(read(join(h.profiles[0]!.home, "reads")).trim().length).toBeGreaterThan(0);
  expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults.deskClaude).toBe(h.profiles[0]!.id);
  const waitsRaw = read(join(h.dir, "limit-waits.json"));
  expect(waitsRaw ? JSON.parse(waitsRaw).rows : []).toEqual([]);
}, 60_000);

it("echoes the teammate's message in the bot's 1:1 instead of an older owner line", async () => {
  const h = await setup({ happyFirst: true, hostName: "Eddie" });
  const mina = await h.addPerson("Mina", true);

  await h.api(`groups/${h.group.id}/messages`, "POST", { text: "@Scout @Other older owner line" });
  await until(async () => {
    const botEntries = (await h.entries()).filter((e) => e.author.kind === "bot");
    expect(botEntries).toHaveLength(1);
    expect((await h.currentGroup()).working).toBeFalsy();
  });

  const sent = await h.teammateSend(mina.id, "@Scout what is the current release status?");
  assert(sent.ask);
  expect((await h.waitAskSettled(sent.ask.id)).state).toBe("done");
  await until(async () => expect((await h.currentGroup()).working).toBeFalsy());

  const echoes = (await h.messages(h.bot.threadId)).filter((row) => row.roomEcho?.groupId === h.group.id);
  expect(echoes).toHaveLength(2);
  expect(echoes[1]!.text).toContain('In "TK", Mina said: "@Scout what is the current release status?"');
  expect(echoes[1]!.text).toContain('You answered: "hello from fake claude"');
  expect(echoes[1]!.text).not.toContain("older owner line");
  expect(echoes[1]!.text).not.toContain("Eddie");
}, 60_000);

it("continues a room ask across AI families in Usage order, skipping spent and reserved sign-ins", async () => {
  const h = await setup({
    alternatives: 1,
    full: true,
    gemini: true,
    engines: ["deskClaude", "deskGemini", "deskCodex"],
    reserved: ["gemini:fixture@example.test"],
  });
  const mina = await h.addPerson("Mina", true);
  const sent = await h.teammateSend(mina.id, "@Scout check cross-engine fallback");
  assert(sent.ask);

  expect((await h.waitAskSettled(sent.ask.id)).state).toBe("done");
  await until(async () => expect((await h.currentGroup()).working).toBeFalsy());

  const roomLines = (await h.entries()).filter((e) => e.author.kind === "bot");
  expect(roomLines).toHaveLength(1);
  expect(roomLines[0]!.text).toBe("done from fake codex");
  expect(roomLines[0]!.askEnd).toBeUndefined();
  expect((await h.currentBot()).modelSelection).toMatchObject({ instanceId: "deskCodex", mode: "pinned" });
  expect(promptEntries(h.profiles[0]!.home)).toHaveLength(0);
  expect(read(join(h.profiles[0]!.home, "reads")).trim().length).toBeGreaterThan(0);
  expect(existsSync(h.geminiPrompts)).toBe(false);
  expect(h.turns()).toHaveLength(1);
  expect(h.turns()[0]!).toContain("check cross-engine fallback");
  expect(h.turns()[0]!).toContain(TASK_RESUME_PROMPT);
  expect(h.turns()[0]!).toContain(continuationNote);
}, 60_000);

it("continues a room ask on the next Codex sign-in when its ChatGPT plan ended", async () => {
  const h = await setup({ engine: "codex", codexEnded: true, codexLimit: true });
  assert(h.codexSlot);
  const mina = await h.addPerson("Mina", true);
  const sent = await h.teammateSend(mina.id, "@Scout check codex fallback");
  assert(sent.ask);

  expect((await h.waitAskSettled(sent.ask.id)).state).toBe("done");
  await until(async () => expect((await h.currentGroup()).working).toBeFalsy());

  const roomLines = (await h.entries()).filter((e) => e.author.kind === "bot");
  expect(roomLines).toHaveLength(1);
  expect(roomLines[0]!.text).toBe("done from fake codex");
  expect(roomLines[0]!.askEnd).toBeUndefined();
  const moved = read(join(h.codexSlot.home, "plan.json.turns"));
  expect(moved).toContain("check codex fallback");
  expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults?.deskCodex).toBe(h.codexSlot.id);
  expect(moved).toContain(TASK_RESUME_PROMPT);
}, 60_000);

it("continues a room ask when Claude rejects the subscription as payment-due", async () => {
  const h = await setup({ alternatives: 1, spent: true, errors: [pastDue] });
  const mina = await h.addPerson("Mina", true);
  const sent = await h.teammateSend(mina.id, "@Scout check unpaid sub");
  assert(sent.ask);

  expect((await h.waitAskSettled(sent.ask.id)).state).toBe("done");
  await until(async () => expect((await h.currentGroup()).working).toBeFalsy());

  const roomLines = (await h.entries()).filter((e) => e.author.kind === "bot");
  expect(roomLines).toHaveLength(1);
  expect(roomLines[0]!.text).toBe("hello from fake claude");
  expect(promptEntries(h.claude)).toHaveLength(1);
  expect(promptEntries(h.profiles[0]!.home)).toHaveLength(1);
  expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults?.deskClaude).toBe(h.profiles[0]!.id);
}, 60_000);

it("keeps a read-only teammate's room ask read-only on the next sign-in", async () => {
  const h = await setup({ alternatives: 1, spent: true, autoApprove: true });
  const mina = await h.addPerson("Mina", false);
  const sent = await h.teammateSend(mina.id, "@Scout inspect the config");
  assert(sent.ask);

  expect((await h.waitAskSettled(sent.ask.id)).state).toBe("done");
  await until(async () => expect((await h.currentGroup()).working).toBeFalsy());

  const second = promptEntries(h.profiles[0]!.home);
  expect(second).toHaveLength(1);
  const argv = second[0]!.argv ?? [];
  expect(argv).toContain("--strict-mcp-config");
  const disallowedIdx = argv.indexOf("--disallowedTools");
  expect(disallowedIdx).toBeGreaterThan(-1);
  expect(argv[disallowedIdx + 1]).toContain("Bash");
  expect(argv[disallowedIdx + 1]).toContain("Edit");
  expect(argv[disallowedIdx + 1]).toContain("Write");
}, 60_000);

it("explains the used-up plan with the earliest sign-in reset time when no sign-in has room and writes no usage wait or failure echo", async () => {
  const earlierResetSec = Math.ceil((Date.now() + 2 * hour) / 1000);
  const h = await setup({ alternatives: 1, full: true, spent: true, slotResets: [earlierResetSec] });
  const mina = await h.addPerson("Mina", true);
  const sent = await h.teammateSend(mina.id, "@Scout check when all spent");
  assert(sent.ask);

  expect((await h.waitAskSettled(sent.ask.id)).state).toBe("failed");
  await until(async () => expect((await h.currentGroup()).working).toBeFalsy());

  const roomLines = (await h.entries()).filter((e) => e.author.kind === "bot");
  expect(roomLines).toHaveLength(1);
  const expectedMs = earlierResetSec * 1000;
  const expectedTime = formatAskReset(expectedMs, "en");
  expect(roomLines[0]).toMatchObject({
    text: `Scout can't reply right now: its AI plan is used up until ${expectedTime}.`,
    askEnd: "failed",
    askWhy: `limit:${expectedMs}`,
    replyToId: sent.entry.id,
    askId: sent.ask.id,
  });
  expect(read(join(h.profiles[0]!.home, "reads")).trim().length).toBeGreaterThan(0);
  expect(promptEntries(h.profiles[0]!.home)).toHaveLength(0);
  const waitsRaw = read(join(h.dir, "limit-waits.json"));
  expect(waitsRaw ? JSON.parse(waitsRaw).rows : []).toEqual([]);
  const echoes = (await h.messages(h.bot.threadId)).filter((row) => row.roomEcho?.groupId === h.group.id);
  expect(echoes).toEqual([]);
}, 60_000);

it.each(["owner", "teammate"])("stops only the owner's room ask before sending to the next sign-in: %s", async (who) => {
  const h = await setup({ gate: true });
  const sender = who === "owner" ? await h.ownerSeat() : await h.addPerson("Mina", true);
  const sent = await h.teammateSend(sender.id, "@Scout cancel during scan");
  assert(sent.ask);

  await until(async () => {
    const ask = await h.askById(sent.ask!.id);
    expect(existsSync(join(h.codex, "ready")) || ["done", "failed", "cancelled"].includes(ask.state)).toBe(true);
  });
  expect(existsSync(join(h.codex, "ready"))).toBe(true);
  expect((await h.askById(sent.ask.id)).state).toBe("running");
  expect((await h.currentBot()).modelSelection.instanceId).toBe("deskCodex");

  await h.api(`groups/${h.group.id}/interrupt`, "POST", { threadId: h.group.threadId });
  writeFileSync(join(h.codex, "release"), "");

  const own = who === "owner";
  expect((await h.waitAskSettled(sent.ask.id)).state).toBe(own ? "cancelled" : "done");
  await until(async () => expect((await h.currentGroup()).working).toBeFalsy());
  expect(h.turns()).toHaveLength(own ? 0 : 1);
  expect(promptEntries(h.claude)).toHaveLength(1);
  const waitsRaw = read(join(h.dir, "limit-waits.json"));
  expect(waitsRaw ? JSON.parse(waitsRaw).rows : []).toEqual([]);
}, 60_000);

it("replaces the spent-plan warning when a local group finishes on another sign-in", async () => {
  const h = await setup({ alternatives: 1, spent: true });
  const { group } = z.object({ group: z.object({ id: z.string(), threadId: z.string() }) }).parse(await h.api("groups", "POST", {
    name: "Bakery", memberIds: [h.bot.id], setup: { bulletin: "", defaultResponder: { kind: "mentions" } },
  }));
  await h.api(`groups/${group.id}/messages`, "POST", { text: "@Scout check the trays" });
  await until(async () => expect((await h.messages(group.threadId)).filter(row => row.text === "hello from fake claude")).toHaveLength(1));
  expect(promptEntries(h.profiles[0]!.home)).toHaveLength(1);
  const { messages } = z.object({ messages: z.array(z.object({
    tool: z.object({ usageLimit: z.unknown().optional(), usageWait: z.object({ account: z.string().optional() }).optional() }).optional(),
  })) }).parse(await h.api(`threads/${group.threadId}/messages`));
  expect(messages.filter(row => row.tool?.usageLimit).map(row => row.tool?.usageWait?.account)).toEqual(["Claude 2"]);
}, 60_000);

it("continues a host room ask on the next Claude sign-in after usage_limit_reached", async () => {
  const h = await setup({ alternatives: 1, spent: true });
  await h.api(`groups/${h.group.id}/messages`, "POST", { text: "@Scout host check" });
  await until(async () => {
    const botLines = (await h.entries()).filter((e) => e.author.kind === "bot");
    expect(botLines).toHaveLength(1);
    expect((await h.currentGroup()).working).toBeFalsy();
  });
  const botLines = (await h.entries()).filter((e) => e.author.kind === "bot");
  expect(botLines[0]!.text).toBe("hello from fake claude");
  expect(promptEntries(h.claude)).toHaveLength(1);
  expect(promptEntries(h.profiles[0]!.home)).toHaveLength(1);
  expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults.deskClaude).toBe(h.profiles[0]!.id);
}, 60_000);

it("goes on with the next sign-in as the team's bot while a guest link is open", async () => {
  const h = await setup({ alternatives: 1, spent: true });
  await h.guestLink();
  await h.api(`groups/${h.group.id}/messages`, "POST", { text: "@Scout host check" });
  const next = h.profiles[0]!.home;
  await until(async () => expect(promptEntries(next)).toHaveLength(1));
  expect(promptEntries(next)[0]!.systemPrompt).toBe(promptEntries(h.claude)[0]!.systemPrompt);
}, 60_000);

it("moves a bot to the next sign-in while another keeps working on the first, untouched", async () => {
  const h = await beside({ alternatives: 1, spent: true, happyFirst: true });
  h.fail(false);
  await h.post("@Scout hold:video cut the long video");
  const { pid } = await h.held("video");
  h.fail(true);
  h.open("avatar");
  await h.post("@Bolt hold:avatar draw the avatar");
  await until(async () => expect(await h.lines()).toEqual([["Bolt", "hello from fake claude"]]));

  expect(h.asked(h.claude, "draw the avatar")).toBe(1);
  expect(h.asked(h.profiles[0]!.home, "draw the avatar")).toBe(1);
  expect((await h.currentGroup()).working).toBe(true);
  expect(() => process.kill(pid, 0)).not.toThrow();
  h.open("video");
  await h.idle();
  expect(await h.lines()).toEqual([["Bolt", "hello from fake claude"], ["Scout", "hello from fake claude"]]);
  expect(promptEntries(h.claude).filter((entry) => entry.text.includes("cut the long video") && !entry.text.includes("draw the avatar"))).toHaveLength(1);
}, 60_000);

it("moves the bot in the long job to the next sign-in while the one beside it keeps working", async () => {
  const h = await beside({ alternatives: 1, spent: true, happyFirst: true });
  h.fail(true);
  await h.post("@Scout hold:video cut the long video");
  await h.held("video");
  h.fail(false);
  await h.post("@Bolt hold:avatar draw the avatar");
  const { pid } = await h.held("avatar");
  h.open("video");
  await until(async () => expect(await h.lines()).toEqual([["Scout", "hello from fake claude"]]));

  expect(promptEntries(h.profiles[0]!.home)).toHaveLength(1);
  expect((await h.currentGroup()).working).toBe(true);
  expect(() => process.kill(pid, 0)).not.toThrow();
  h.open("avatar");
  await h.idle();
  expect(await h.lines()).toEqual([["Scout", "hello from fake claude"], ["Bolt", "hello from fake claude"]]);
  expect(h.asked(h.claude, "draw the avatar")).toBe(1);
}, 60_000);

it("starts a free bot for a read-only teammate while the owner's job runs, still read-only", async () => {
  const h = await beside({ happyFirst: true });
  h.fail(false);
  const mina = await h.addPerson("Mina", false);
  await h.post("@Scout hold:video cut the long video");
  await h.held("video");
  const sent = await h.teammateSend(mina.id, "@Bolt hold:config inspect the config");
  assert(sent.ask);
  const { argv } = await h.held("config");
  expect(argv[argv.indexOf("--disallowedTools") + 1]).toMatch(/Bash.*Edit.*Write/);
  h.open("config");
  expect((await h.waitAskSettled(sent.ask.id)).state).toBe("done");
  expect((await h.currentGroup()).working).toBe(true);
  expect(await h.lines()).toEqual([["Bolt", "hello from fake claude"]]);
  h.open("video");
  await h.idle();
  expect(await h.lines()).toHaveLength(2);
}, 60_000);

it.each([["the owner's", "a teammate's"], ["a teammate's", "the owner's"]])("keeps %s turn who asked for it when it moves to the next sign-in beside %s", async (moved) => {
  const h = await beside({ alternatives: 1, spent: true, happyFirst: true });
  const next = join(h.home, "next");
  mkdirSync(next);
  const path = join(h.profiles[0]!.home, "fixture.json");
  writeFileSync(path, JSON.stringify({ ...JSON.parse(read(path)), FAKE_CLAUDE_HOLD_DIR: next }));
  const mina = await h.addPerson("Mina", true);
  const says = (owner: boolean, text: string) => owner ? h.post(text) : h.teammateSend(mina.id, text);
  /** What a held turn hears when it hands another bot work. */
  const hands = async (argv: string[], toBotId: string) => {
    const token = JSON.parse(read(argv[argv.indexOf("--mcp-config") + 1]!)).mcpServers.agents.env.OMB_COMMS_TOKEN;
    return h.api("internal/delegate-bot", "POST", { toBotId, message: "count the files" }, { authorization: "Bearer " + token }).then(() => "sent", (error: Error) => error.message);
  };
  const refused = expect.stringContaining("Only the owner can ask you to message other bots.");
  const owners = moved === "the owner's";

  h.fail(true);
  await says(owners, "@Scout hold:video cut the long video");
  await h.held("video");
  h.fail(false);
  await says(!owners, "@Bolt hold:avatar draw the avatar");
  const bolt = await h.held("avatar");
  h.open("video");
  // the moved turn also reads the other bot's line, so it can wait under either name
  const waits = await until(async () => { const file = readdirSync(next).find((name) => name.endsWith(".argv")); assert(file); return join(next, file); });
  const scout = z.object({ argv: z.array(z.string()) }).parse(JSON.parse(read(waits)));

  expect(await hands(scout.argv, h.bolt.id)).toEqual(owners ? "sent" : refused);
  expect(await hands(bolt.argv, h.bot.id)).toEqual(owners ? refused : "sent");
  writeFileSync(waits.slice(0, -".argv".length), "");
  h.open("avatar");
  await h.idle();
}, 60_000);

it("answers an open ask and one that waits behind it after the helper changes sign-ins", async () => {
  const h = await handed();
  h.next({ FAKE_CLAUDE_USAGE_GATE: h.gate });
  const first = await h.hand("ask-bot");
  expect(first.text).toBe(`@Bolt is still working. Task id: ${first.taskId}. Collect the reply with wait_delegation; do not ask again.`);
  const second = await h.hand("ask-bot", "Count the crates.");
  expect(h.asked(h.claude, "Count the crates.")).toBe(0);
  writeFileSync(h.gate, "");
  h.open("lead");
  await until(async () => expect(await h.results()).toEqual([[first.taskId, "hello from fake claude"], [second.taskId, "hello from fake claude"]]));
}, 60_000);

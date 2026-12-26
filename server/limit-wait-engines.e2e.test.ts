import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, expect, it } from "vitest";
import { z } from "zod";

import { marker, read, until, botSchema, messageSchema, stop, chat } from "./testing/limit-wait-chat.ts";

it.each([
  { scenario: "all Claude logins spent", options: { alternatives: 1, failAll: true }, destination: "deskCodex" },
  { scenario: "Gemini first", options: { gemini: true, engines: ["deskClaude", "deskGemini", "deskCodex"] }, destination: "deskGemini" },
  { scenario: "Codex key only", options: { gemini: true, key: true }, destination: "deskGemini" },
  { scenario: "Codex spent", options: { gemini: true, spent: true }, destination: "deskGemini" },
  { scenario: "wrap past reserved Gemini", options: { gemini: true, engines: ["deskCodex", "deskClaude", "deskGemini"], reserved: "gemini:fixture@example.test" }, destination: "deskCodex" },
])("moves a picked model in Usage order ($scenario)", async ({ options, destination }) => {
  const h = await chat("claude", { pinned: true, ...options });
  await until(async () => expect(["finished", "waiting", "manual"]).toContain(await h.wait()));
  expect((await h.current()).modelSelection).toMatchObject({ mode: "pinned", instanceId: destination });
  expect(await h.wait()).toBe("finished");
  const codex = destination === "deskCodex";
  expect(h.turns()).toHaveLength(codex ? 1 : 0);
  const prompt = codex ? h.turns()[0] : JSON.parse(read(h.dump)).prompt;
  expect(prompt.split(marker)).toHaveLength(2);
  expect(prompt).toContain("Work saved so far.");
  expect((await h.rows()).filter(row => row.role === "user")).toHaveLength(1);
}, 60_000);

it("keeps a manual pick during the scan", async () => {
  const h = await chat("claude", { pinned: true, alternatives: 2, failAll: true });
  await until(async () => expect(await h.wait()).toBe("dispatching"));
  await h.pick();
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect((await h.current()).modelSelection).toMatchObject({ instanceId: "deskClaude", effort: "high" });
  expect(h.turns()).toHaveLength(0);
  expect(h.profiles.map(slot => read(join(slot.home, "prompts")))).toEqual(["", ""]);
}, 60_000);

it("restores the first handoff and attachment after reload", async () => {
  const h = await chat("claude", { pinned: true, noReply: true, effort: "high", nickname: "Studio" });
  await until(async () => expect(["finished", "waiting", "manual"]).toContain(await h.wait()));
  await stop();
  await h.boot();
  expect((await h.current()).modelSelection).toMatchObject({ mode: "pinned", instanceId: "deskCodex", effort: "high" });
  const rows = await h.rows();
  expect(rows.filter(row => row.role === "user")).toMatchObject([{ turnModel: { instanceId: "deskClaude" } }]);
  expect(rows.find(row => row.tool?.usageWait)?.turnModel?.instanceId).toBe("deskCodex");
  expect(h.turns()).toHaveLength(1);
  expect(h.turns()[0].split("fixture-ref.txt")).toHaveLength(2);
  expect(rows.find(row => row.tool?.usageWait)?.tool?.usageWait?.account).toBe("Studio");
  await h.say("Check the outline");
  await until(async () => expect(h.turns()).toHaveLength(2));
  expect(h.turns()[1]).toContain("Check the outline");
}, 60_000);

it("skips a spent Main and checks the next sign-in before changing engines", async () => {
  const h = await chat("claude", { pinned: true, spent: true, codexLimit: true });
  assert(h.codexSlot);
  await until(async () => expect(["finished", "waiting", "manual"]).toContain(await h.wait()));
  expect(await h.wait()).toBe("finished");
  expect(h.turns()).toHaveLength(0);
  expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults.deskCodex).toBe(h.codexSlot.id);
  expect(read(join(h.codexSlot.home, "plan.json.turns")).split(marker)).toHaveLength(2);
}, 60_000);

it.each(["deskGemini", "deskGrok", "deskMuse"])("leaves the final notice on %s", async terminal => {
  const h = await chat("claude", { terminal, engines: ["deskClaude", terminal, "deskCodex"] });
  await until(async () => expect(["finished", "waiting", "manual"]).toContain(await h.wait()));
  expect((await h.current()).modelSelection).toMatchObject({ instanceId: terminal, mode: "automatic" });
  expect(await h.wait()).toBe("finished");
  const rows = await h.rows();
  expect(rows.filter(row => row.role === "user")).toHaveLength(1);
  expect(rows.some(row => row.tool?.ok === false && !row.tool.usageWait)).toBe(true);
  expect(h.turns()).toHaveLength(0);
  expect(read(join(h.dir, "limit-waits.json"))).not.toContain("dispatching");
}, 60_000);

it("continues from Codex through Claude to Gemini without starting another circuit", async () => {
  const h = await chat("codex", { gemini: true, engines: ["deskGemini", "deskCodex", "deskClaude"] });
  await until(async () => expect(["finished", "waiting", "manual"]).toContain(await h.wait()));
  expect(await h.wait()).toBe("finished");
  expect((await h.current()).modelSelection).toMatchObject({ mode: "pinned", instanceId: "deskGemini" });
  expect(h.turns()).toHaveLength(1);
  const prompt = JSON.parse(read(h.dump)).prompt;
  expect(prompt.split(marker)).toHaveLength(2);
  expect(prompt).toContain("Work saved so far.");
  expect((await h.rows()).filter(row => row.role === "user")).toHaveLength(1);
}, 60_000);

it("continues chats waiting on a replaced Claude model once after the update", async () => {
  const h = await chat("claude", { pinned: true, spent: true, oldModel: "claude-opus-5-5" });
  const chats = [{ ...await h.current(), moved: "claude-opus-5-6" }];
  for (const [model, mode, moved] of [["claude-sonnet-5-5", "pinned", "claude-sonnet-5-6"], ["claude-opus-5-5", "automatic", "claude-opus-5-6"], ["claude-fable-5-1", "pinned", "claude-fable-5-1"]] as const) {
    const { bot } = z.object({ bot: botSchema }).parse(await h.api("bots", "POST", { name: model + " " + mode }));
    await h.api("bots/" + bot.id, "PATCH", { modelSelection: { instanceId: "deskClaude", model, mode } });
    await h.say(marker, bot);
    chats.push({ ...bot, moved });
  }
  const messages = async (threadId: string) => z.object({ messages: z.array(messageSchema) }).parse(await h.api("threads/" + threadId + "/messages")).messages;
  const waits = () => Promise.all(chats.map(async item => (await messages(item.threadId)).find(row => row.tool?.usageWait)?.tool?.usageWait));
  const saved = () => JSON.parse(read(join(h.dir, "limit-waits.json"))).rows.map((row: { selection: { model: string } }) => row.selection.model).sort();
  await until(async () => expect((await waits()).map(wait => wait?.state)).toEqual(chats.map(() => "waiting")));
  expect(saved()).toEqual(["claude-fable-5-1", "claude-opus-5-5", "claude-opus-5-5", "claude-sonnet-5-5"]);
  const before = await waits();
  await stop();
  await h.boot();
  expect(await waits()).toEqual(before);
  expect(saved()).toEqual(chats.map(item => item.moved).sort());
  const { bots } = z.object({ bots: z.array(botSchema) }).parse(await h.api("bots?messages=0"));
  expect(chats.map(item => bots.find(bot => bot.id === item.id)?.modelSelection.model)).toEqual(chats.map(item => item.moved));
  const profile = join(h.claude, "fixture.json");
  writeFileSync(profile, JSON.stringify({ ...JSON.parse(read(profile)), FAKE_CLAUDE_MODE: "happy" }));
  // An Opus wait also needs its own weekly window in the fresh reading.
  const window = { utilization: 4, resets_at: null };
  writeFileSync(join(h.claude, "usage.json"), JSON.stringify({ rate_limits_available: true, rate_limits: { five_hour: window, seven_day: window, seven_day_opus: window } }));
  h.advance(Math.max(...before.map(wait => wait?.resumesAt ?? 0)) - Date.now() + 60_000);
  await until(async () => expect((await waits()).map(wait => wait?.state)).toEqual(chats.map(() => "finished")));
  for (const item of chats) {
    const rows = await messages(item.threadId);
    expect(rows.filter(row => row.text === "hello from fake claude")).toHaveLength(1);
    expect(rows.filter(row => row.role === "user")).toHaveLength(1);
  }
  expect(read(join(h.claude, "prompts")).trim().split("\n")).toHaveLength(8);
}, 120_000);

it("continues a chat waiting on a replaced Codex model once after the update", async () => {
  const h = await chat("codex", { oldModel: "gpt-5.5" });
  await until(async () => expect(await h.wait()).toBe("waiting"));
  await stop();
  h.usage(1);
  await h.boot();
  expect(await h.wait()).toBe("waiting");
  expect((await h.current()).modelSelection.model).toBe("gpt-6.2-sol");
  h.advance();
  await until(async () => expect(["finished", "manual"]).toContain(await h.wait()));
  expect(await h.wait()).toBe("finished");
  expect(h.turns()).toHaveLength(2);
}, 120_000);

it("still corrects a Codex question when Astra falls back on Codex", async () => {
  const h = await chat("codex", { astra: true });
  await until(async () => expect((await h.rows()).some(row => row.text === "done from fake codex")).toBe(true));
  expect((await h.rows()).find(row => row.role === "user")?.turnModel).toMatchObject({ instanceId: "deskCodex", model: "gpt-6.2-astra" });
}, 60_000);

it("keeps the original Sonnet label when Astra starts and after reload", async () => {
  const h = await chat("claude", { pinned: true, astra: true });
  await until(async () => expect(await h.wait()).toBe("finished"));
  const check = async () => {
    const rows = await h.rows();
    expect(rows.find(row => row.tool?.usageWait)?.turnModel?.model).toBe("gpt-6.3-astra");
    expect(rows.find(row => row.role === "user")?.turnModel?.model).toBe("claude-sonnet-5-6");
  };
  await check();
  await stop();
  await h.boot();
  await check();
}, 60_000);

it("finishes five simultaneous requests with one Main change on each engine", async () => {
  const h = await chat("claude", { pinned: true, alternatives: 1, codexLimit: true, five: true, weekOnly: true });
  assert(h.codexSlot);
  await until(async () => expect((await h.transcripts()).every(rows =>
    rows.some(row => ["finished", "manual", "waiting"].includes(row.tool?.usageWait?.state ?? "")))).toBe(true));
  const destinations = [read(join(h.profiles[0].home, "prompts")), read(join(h.codexSlot.home, "plan.json.turns"))];
  for (const [i, rows] of (await h.transcripts()).entries()) {
    expect(rows.filter(row => row.role === "user")).toHaveLength(1);
    expect(rows.find(row => row.tool?.usageWait)?.tool?.usageWait?.state).toBe("finished");
    expect(destinations[i < 3 ? 0 : 1].split(marker + " hold:gate" + i), "request " + i).toHaveLength(2);
    expect(rows.filter(row => row.text === (i < 3 ? "hello from fake claude" : "done from fake codex"))).toHaveLength(1);
  }
  expect(h.turns()).toHaveLength(2);
  const { engines } = z.object({ engines: z.array(z.object({ base: z.string(), events: z.array(z.object({ kind: z.string() })) })) }).parse(await h.board());
  for (const base of ["deskClaude", "deskCodex"]) {
    expect(engines.find(e => e.base === base)?.events.filter(e => e.kind === "main")).toHaveLength(1);
  }
  expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults).toMatchObject({ deskClaude: h.profiles[0].id, deskCodex: h.codexSlot.id });
}, 90_000);

it("follows Codex Main changed between thread start and the provider write", async () => {
  const h = await chat("claude", { pinned: true, gate: true });
  assert(h.codexSlot);
  await until(async () => expect(existsSync(join(h.codex, "ready"))).toBe(true));
  await h.useMain(h.codexSlot.id);
  writeFileSync(join(h.codex, "release"), "");
  await until(async () => expect(["manual", "waiting", "finished"]).toContain(await h.wait()));
  expect(await h.wait()).toBe("finished");
  expect(h.turns()).toHaveLength(0);
  expect(read(join(h.codexSlot.home, "plan.json.turns")).split(marker)).toHaveLength(2);
}, 60_000);

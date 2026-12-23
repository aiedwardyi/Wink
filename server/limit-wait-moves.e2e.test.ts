import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, expect, it } from "vitest";
import { z } from "zod";

import { marker, read, until, botSchema, messageSchema, asked, stop, chat } from "./testing/limit-wait-chat.ts";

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

it.each(["together", "during a reply", "out of accounts"])("continues three chats once each (%s)", async scenario => {
  const codex = scenario === "out of accounts";
  const h = await chat("claude", { group: true, alternatives: codex ? 0 : 1 });
  const prompts = (folder: string) => read(join(folder, "prompts")).trim().split("\n").filter(Boolean);
  const release = (folder: string, i: number) => writeFileSync(join(folder, "gate" + i), "");
  const target = h.profiles[0]?.home;
  await until(async () => expect(prompts(h.claude)).toHaveLength(3));
  release(h.claude, 0);
  if (scenario === "during a reply") {
    await until(async () => expect(h.turns().length || prompts(target).length).toBeGreaterThan(0));
    expect(h.turns()).toHaveLength(0);
    expect(prompts(target)).toHaveLength(1);
  }
  release(h.claude, 1);
  release(h.claude, 2);
  const states = async () => (await h.transcripts()).map(rows => rows.find(row => row.tool?.usageWait)?.tool?.usageWait?.state);
  await until(async () => {
    const current = await states();
    const sent = codex ? h.turns().length === 3 : h.turns().length > 0 || prompts(target).length === 3;
    expect(current.includes("manual") || current.includes("waiting") || sent).toBe(true);
  });
  if (!codex) expect(h.turns()).toHaveLength(0);
  const sent = codex ? h.turns() : prompts(target);
  expect(sent).toHaveLength(3);
  for (const i of [0, 1, 2]) {
    expect(sent.join("").split(marker + " hold:gate" + i)).toHaveLength(2);
    if (!codex) release(target, i);
  }
  await until(async () => expect(await states()).toEqual(["finished", "finished", "finished"]));
  for (const rows of await h.transcripts()) {
    expect(rows.filter(row => row.role === "user")).toHaveLength(1);
    expect(rows.filter(row => row.text === (codex ? "done from fake codex" : "hello from fake claude"))).toHaveLength(1);
  }
  if (!codex) expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults.deskClaude).toBe(h.profiles[0].id);
}, 90_000);

it("resumes a waiting chat when Usage picks a Main with room", async () => {
  const h = await chat("claude", { alternatives: 1, full: true, spent: true });
  await until(async () => expect(await h.wait()).toBe("waiting"));
  const slot = h.profiles[0];
  const window = { utilization: 4, resets_at: null };
  writeFileSync(join(slot.home, "usage.json"), JSON.stringify({
    rate_limits_available: true, rate_limits: { five_hour: window, seven_day: window },
  }));
  const cache = join(slot.home, ".claude.json");
  const config = JSON.parse(read(cache));
  config.cachedUsageUtilization.fetchedAtMs -= 60_000;
  writeFileSync(cache, JSON.stringify(config));
  await h.useMain(slot.id);
  await until(async () => expect(["finished", "manual"]).toContain(await h.wait()));
  expect(await h.wait()).toBe("finished");
  expect(read(join(slot.home, "prompts")).split(marker)).toHaveLength(2);
}, 60_000);

it("takes a weekly-only Claude login before Codex", async () => {
  const h = await chat("claude", { alternatives: 1, weekOnly: true });
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect(h.turns()).toHaveLength(0);
  expect(read(join(h.profiles[0].home, "prompts")).split(marker)).toHaveLength(2);
}, 60_000);

it("keeps a weekly-only reading through a live Claude event and restart", async () => {
  const h = await chat("claude", { weekOnly: true, spent: true });
  await until(async () => expect(await h.wait()).toBe("waiting"));
  const file = join(h.dir, "rate-limits.json");
  await until(async () => expect(JSON.parse(read(file)).deskClaude.windows[0].usedPercent).toBe(100));
  await stop();
  const check = () => {
    expect(JSON.parse(read(file)).deskClaude).toMatchObject({ singleWindow: true, windows: [{ id: "seven_day", usedPercent: 100 }] });
    expect(JSON.parse(read(join(h.dir, "limit-waits.json"))).rows[0].requiredWindows).toEqual(["seven_day"]);
  };
  check();
  await h.boot();
  expect(await h.wait()).toBe("waiting");
  check();
}, 60_000);

it("resumes a saved Claude wait with an assumed five-hour window after a weekly reset", async () => {
  const h = await chat("claude", { weekOnly: true, spent: true });
  await until(async () => expect(await h.wait()).toBe("waiting"));
  await stop();
  const file = join(h.dir, "limit-waits.json");
  const saved = JSON.parse(read(file));
  saved.rows[0].requiredWindows = ["five_hour", "seven_day"];
  writeFileSync(file, JSON.stringify(saved));
  const profile = join(h.claude, "fixture.json");
  writeFileSync(profile, JSON.stringify({ ...JSON.parse(read(profile)), FAKE_CLAUDE_MODE: "happy" }));
  h.advance();
  await h.boot();
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect((await h.rows()).filter(row => row.text === "hello from fake claude")).toHaveLength(1);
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

it("answers the waiting message once after Claude reports an expired login", async () => {
  const h = await chat("claude", { pinned: true, alternatives: 1, signedOutAt: 0 });
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect((await h.rows()).some(row => row.tool?.name === "error: Signed out")).toBe(true);
  await until(async () => expect((await h.rows()).filter(row => row.text === "hello from fake claude")).toHaveLength(1));
  expect([asked(h.claude), asked(h.profiles[0].home)]).toEqual([1, 1]);
  expect(h.turns()).toHaveLength(0);
}, 60_000);

it("keeps the sign-in error for Retry when no account can answer", async () => {
  const h = await chat("claude", { pinned: true, signedOutAt: 0, reserved: "codex:fixture@example.test" });
  await until(async () => expect((await h.current()).busy).toBe(false));
  expect((await h.rows()).flatMap(row => row.tool ?? [])).toEqual([{ name: "error: Claude is not signed in.", ok: false, signIn: true }]);
  expect(asked(h.claude)).toBe(1);
  expect(h.turns()).toHaveLength(0);
}, 60_000);

it("continues on the third Claude when the second returns a sign-in error after a limit", async () => {
  const h = await chat("claude", { pinned: true, alternatives: 2, signedOutAt: 1 });
  await until(async () => expect(["finished", "manual", "waiting"]).toContain(await h.wait()));
  expect(await h.wait()).toBe("finished");
  expect([h.claude, ...h.profiles.map(slot => slot.home)].map(asked)).toEqual([1, 1, 1]);
  expect((await h.rows()).filter(row => row.text === "hello from fake claude")).toHaveLength(1);
  expect(h.turns()).toHaveLength(0);
}, 60_000);

it("uses this PC's Claude on launch when the added Main signed out", async () => {
  const h = await chat("claude", { pinned: true, alternatives: 1, errors: [] });
  await until(async () => expect((await h.current()).busy).toBe(false));
  const { id, threadId } = await h.current();
  const main = h.profiles[0];
  await h.useMain(main.id);
  await stop();
  writeFileSync(join(main.home, "status.json"), JSON.stringify({ loggedIn: false, authMethod: "none" }));
  await h.boot(false);
  expect(await h.api(`bots/${id}/tasks/${threadId}/${main.id}/recover-account`, "POST")).toEqual({ switched: true });
  expect((await h.current()).modelSelection.instanceId).toBe("deskClaude");
  expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults.deskClaude).toBeUndefined();
}, 60_000);

it.each(["limit", "sign-in"] as const)("keeps going when the next Claude reports room but returns a %s error", async refusal => {
  const h = await chat("claude", { alternatives: 2, pinned: true, refusal });
  await until(async () => expect(["finished", "manual", "waiting"]).toContain(await h.wait()));
  expect(await h.wait()).toBe("finished");
  expect(h.turns()).toHaveLength(0);
  for (const slot of h.profiles) expect(read(join(slot.home, "prompts")).split(marker)).toHaveLength(2);
  expect((await h.rows()).filter(row => row.text === "hello from fake claude")).toHaveLength(1);
  expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults.deskClaude).toBe(h.profiles[1].id);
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

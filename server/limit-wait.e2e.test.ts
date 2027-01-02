import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, expect, it } from "vitest";
import { z } from "zod";

import { marker, read, until, answer, asked, stop, chat } from "./testing/limit-wait-chat.ts";

it.each([
  { scenario: "live replacement", swap: true, restart: false, weekly: false },
  { scenario: "replacement during restart", swap: true, restart: true, weekly: false },
  { scenario: "same login with refreshed token", swap: false, restart: false, weekly: false },
  { scenario: "weekly only after restart", swap: false, restart: true, weekly: true },
  { scenario: "both windows after restart", swap: false, restart: true, weekly: false },
])("resumes only the original Codex login with fresh capacity ($scenario)", async ({ swap, restart, weekly }) => {
  const h = await chat("codex", { weekly });
  await until(async () => expect(await h.wait()).toBe("waiting"));
  expect(read(join(h.dir, "limit-waits.json"))).not.toContain("fixture-original");
  if (restart) await stop();
  h.login(swap ? "replacement" : "original", 2);
  h.usage(1);
  if (restart) await h.boot();
  else await h.refresh();
  const reads = read(h.plan + ".reads").length;
  h.advance();
  await until(async () => expect(["finished", "manual"]).toContain(await h.wait()));
  expect(h.turns()).toHaveLength(swap ? 1 : 2);
  expect(await h.wait()).toBe(swap ? "manual" : "finished");
  if (!swap) {
    expect(h.turns()[1]).toContain("The previous turn was interrupted");
    expect(read(h.plan + ".reads").length - reads).toBe(1);
  }
  expect((await h.rows()).filter(row => row.role === "user")).toHaveLength(1);
}, 120_000);

it.each([true, false])("rechecks an added Codex Main on restart (same login: %s)", async same => {
  const h = await chat("codex", { addedMain: true });
  await until(async () => expect(await h.wait()).toBe("waiting"));
  await stop();
  assert(h.main);
  expect(JSON.parse(read(join(h.dir, "limit-waits.json"))).rows[0].selection.instanceId).toBe(h.main.id);
  h.usage(1);
  if (same) h.advance(); // Already due when the startup tick runs.
  else writeFileSync(join(h.main.home, "auth.json"), JSON.stringify({ auth_mode: "apikey" }));
  await h.boot();
  await until(async () => expect(["finished", "manual"]).toContain(await h.wait()));
  expect(await h.wait()).toBe(same ? "finished" : "manual");
  expect(h.turns()).toHaveLength(same ? 2 : 1);
  if (same) {
    expect(h.turns()[1]).toContain(marker);
    expect(h.turns()[1]).toContain("The previous turn was interrupted");
  }
  expect((await h.rows()).filter(row => row.role === "user")).toHaveLength(1);
}, 120_000);

it.each([false, true])("Auto continues a partial Claude reply once on Codex Main (peer tools required: %s)", async tools => {
  const h = await chat("claude", { tools });
  await until(async () => expect((await h.rows()).some(row => row.text === "Work saved so far.")).toBe(true));
  await until(async () => expect((await h.current()).modelSelection.instanceId).toBe("deskCodex"));
  await until(async () => expect((await h.rows()).some(row => row.text === "done from fake codex")).toBe(true));
  expect(h.turns()).toHaveLength(1);
  expect(h.turns()[0]).toContain(marker);
  expect(h.turns()[0]).toContain("Work saved so far.");
  expect(h.turns()[0]).toContain("The previous turn was interrupted");
  const rows = await h.rows();
  expect(rows.filter(row => row.role === "user")).toMatchObject([{ turnModel: { instanceId: "deskClaude" } }]);
  expect(rows.find(row => row.tool?.usageWait)?.turnModel?.instanceId).toBe("deskCodex");
  expect(rows.find(row => row.text === "done from fake codex")?.turnLineId).toBe(rows.find(row => row.role === "user")?.id);
  expect((await h.current()).modelSelection.mode).toBe("automatic");
}, 60_000);

it.each([false, true])("the part after a limit names the last line that joined the turn (resumed: %s)", async resumed => {
  const h = await chat("claude", { alternatives: 1, errors: [undefined], hold: true });
  await until(async () => expect((await h.rows()).some(row => row.text === "hello from fake claude")).toBe(true));
  await until(async () => expect((await h.current()).busy).toBeFalsy());
  writeFileSync(join(h.claude, "reply.json"), JSON.stringify([
    { type: "system", subtype: "status", status: "requesting" },
    { type: "assistant", error: "rate_limit", message: { content: [{ type: "text", text: "You've hit your limit. Send Continue after it resets." }] } },
    { type: "result", is_error: true, errors: ["You've hit your limit. Send Continue after it resets."] },
  ]));
  await h.say("Choose a color hold:color");
  await until(async () => expect(read(join(h.claude, "prompts"))).toContain("hold:color"));
  expect(await h.say("Pick a dark one")).toMatchObject({ steered: true });
  if (resumed) {
    await h.stopChat();
    await until(async () => expect((await h.current()).busy).toBeFalsy());
    const { id, threadId } = await h.current();
    await h.api(`bots/${id}/tasks/${threadId}/resume`, "POST", {});
  }
  for (const folder of [h.claude, h.profiles[0]!.home]) for (const gate of ["gate0", "color"]) writeFileSync(join(folder, gate), "");
  await until(async () => expect(await h.wait()).toBe("finished"));
  const rows = await h.rows();
  const joined = rows.find(row => row.text === "Pick a dark one")!;
  expect(rows.at(-1)).toMatchObject({ text: "hello from fake claude", turnLineId: joined.id });
  expect(rows.slice(rows.indexOf(joined) + 1).filter(row => row.role === "bot" && row.text)).toHaveLength(1);
}, 60_000);

it.each([false, true])("preserves the original wait with exhausted Codex (pinned: %s)", async pinned => {
  const h = await chat("claude", { pinned, spent: true });
  await until(async () => expect(await h.wait()).toBe("waiting"));
  expect((await h.current()).modelSelection.instanceId).toBe("deskClaude");
  expect(h.turns()).toHaveLength(0);
}, 60_000);

it.each([
  { scenario: "available alternative", alternatives: 2, failAll: false, calls: 0 },
  { scenario: "no alternative", alternatives: 0, failAll: false, calls: 1 },
  { scenario: "two successive limits", alternatives: 2, failAll: true, calls: 1 },
])("continues in Usage order then hands off once ($scenario)", async ({ alternatives, failAll, calls }) => {
  const h = await chat("claude", { alternatives, failAll });
  await until(async () => expect(await h.wait()).toBe("finished"));
  const messages = await h.rows();
  expect(messages.filter(row => row.role === "user")).toHaveLength(1);
  expect(h.turns()).toHaveLength(calls);
  expect((await h.current()).modelSelection).toMatchObject({ mode: "automatic", instanceId: calls ? "deskCodex" : "deskClaude" });
  const prompts = h.profiles.map(slot => read(join(slot.home, "prompts")));
  if (alternatives) {
    expect(prompts.map(Boolean)).toEqual([true, failAll]);
    expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults.deskClaude).toBe(h.profiles[failAll ? 1 : 0].id);
    expect(prompts[0]).not.toContain("after an engine switch");
  }
  for (const prompt of [...prompts.filter(Boolean), ...h.turns()]) {
    expect(prompt.split(marker)).toHaveLength(2);
    expect(prompt).toContain("Work saved so far.");
  }
  expect(messages.find(row => row.tool?.usageWait)?.tool?.usageWait?.account).toBe(calls ? "fixture@example.test" : "slot1@example.test");
}, 60_000);

it("resumes private work at reset with a group still queued", async () => {
  const h = await chat("claude", { room: true, weekOnly: true, spent: true, resetReply: true });
  try {
    await until(async () => expect(await h.wait()).toBe("waiting"));
    const bot = await h.current();
    const { group } = z.object({ group: z.object({ id: z.string() }) }).parse(await h.api("groups", "POST", {
      name: "Planning", memberIds: [bot.id], hosted: true,
    }));
    await h.api("groups/" + group.id + "/messages", "POST", { text: "@Fixture plan the changes" });
    const queued = async () => expect(await h.api("bots")).toMatchObject({
      groups: expect.arrayContaining([expect.objectContaining({ id: group.id, waitingBotIds: [bot.id] })]),
    });
    await until(queued);
    answer(h.claude);
    h.advance();
    await until(async () => expect(await h.wait()).toBe("finished"));
    expect((await h.rows()).filter(row => row.text === "hello from fake claude")).toHaveLength(1);
    await queued();
  } finally {
    writeFileSync(join(h.claude, "review"), "");
  }
}, 75_000);

it("tells a typed turn's rows from those of an alarm that ran while it waited", async () => {
  const h = await chat("claude", { weekOnly: true, spent: true, resetReply: true });
  await until(async () => expect(await h.wait()).toBe("waiting"));
  const { id: botId, threadId } = await h.current();
  const { routine } = z.object({ routine: z.object({ id: z.string() }) }).parse(await h.api("routines", "POST", {
    name: "Oven", prompt: "Check the oven.", botId, runOn: "maus", enabled: false, schedule: { type: "once", at: Date.now() + 86_400_000 },
  }));
  await h.api("routines/" + routine.id + "/run", "POST");
  const starts = async () => z.object({ messages: z.array(z.object({ turnStart: z.string().optional() })) })
    .parse(await h.api("threads/" + threadId + "/messages")).messages.flatMap(row => row.turnStart ?? []);
  await until(async () => expect(await starts()).toEqual(["typed", "alarm"]));
  answer(h.claude);
  h.advance();
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect((await h.rows()).at(-1)?.text).toBe("hello from fake claude");
  expect(await starts()).toEqual(["typed", "alarm", "typed"]);
}, 75_000);

it("moves a limited private chat to the next login while its room stays on the first", async () => {
  const h = await chat("claude", { room: true, alternatives: 1 });
  try {
    await until(async () => expect(await h.wait()).toBe("finished"));
    const next = read(join(h.profiles[0]!.home, "prompts"));
    expect(next).toContain(marker);
    expect(next).not.toContain("hold:review");
    const { groups } = z.object({ groups: z.array(z.object({ busyBotId: z.string(), working: z.boolean() })) }).parse(await h.api("bots"));
    expect(groups).toEqual([{ busyBotId: (await h.current()).id, working: true }]);
    expect(read(join(h.claude, "prompts")).split("hold:review")).toHaveLength(2);
  } finally {
    writeFileSync(join(h.claude, "review"), "");
  }
}, 60_000);

it("skips a reserved Claude login without a usage read or prompt", async () => {
  const h = await chat("claude", { alternatives: 2, reserved: "claude:Slot1@example.test" });
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect(read(join(h.profiles[0].home, "reads"))).toBe("");
  expect(read(join(h.profiles[0].home, "prompts"))).toBe("");
  expect(asked(h.profiles[1].home)).toBe(1);
  expect(h.turns()).toHaveLength(0);
}, 60_000);

it("leaves Auto on Claude when Codex Main is reserved", async () => {
  const h = await chat("claude", { reserved: "codex:fixture@example.test" });
  await until(async () => expect(["waiting", "finished"]).toContain(await h.wait()));
  expect(await h.wait()).toBe("waiting");
  expect(h.turns()).toHaveLength(0);
  expect(read(h.plan + ".reads")).toBe("");
}, 60_000);

it("checks Codex Main before sending any part of an Auto handoff", async () => {
  const h = await chat("claude", { codexLimit: true });
  assert(h.codexSlot);
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect((await h.current()).modelSelection).toMatchObject({ instanceId: "deskCodex", mode: "automatic" });
  expect(h.turns()).toHaveLength(0);
  expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults.deskCodex).toBe(h.codexSlot.id);
  const prompt = read(join(h.codexSlot.home, "plan.json.turns"));
  expect(prompt).toContain(marker);
  expect(prompt).toContain("Work saved so far.");
  expect(prompt.trim().split("\n")).toHaveLength(1);
  expect((await h.rows()).filter(row => row.role === "user")).toHaveLength(1);
}, 60_000);

it("replays the original request when pinned Claude got no answer on its first turn", async () => {
  const h = await chat("claude", { alternatives: 1, pinned: true, noReply: true });
  await until(async () => expect(await h.wait()).toBe("finished"));
  const prompt = read(join(h.profiles[0].home, "prompts"));
  expect(prompt.split(marker)).toHaveLength(2);
  expect(prompt.split("fixture-ref.txt")).toHaveLength(2);
  expect(prompt).toContain("after an account change");
  expect(h.turns()).toHaveLength(0);
  expect((await h.rows()).filter(row => row.role === "user")).toHaveLength(1);
}, 60_000);

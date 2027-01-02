import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";

import { chat, marker, read, until } from "./testing/limit-wait-chat.ts";

const next = { instanceId: "deskClaude", model: "claude-opus-5-6", mode: "pinned" };
const question = "What did we agree on? 그대로 알려줘.";
const error = { codexErrorInfo: "cyberPolicy", message: "This content was flagged for possible cybersecurity risk." };
const row = z.object({
  id: z.string(), role: z.string(), text: z.string().optional(), turnLineId: z.string().optional(),
  tool: z.object({ name: z.string(), safetyRefusal: z.string().optional(), usageLimit: z.unknown().optional() }).optional(),
});

async function refused(group: boolean, message = error.message, partial?: string, routed = false) {
  const h = await chat("codex", { availableCodex: true, codexLimit: true, engines: ["deskCodex", "deskClaude"], errors: [undefined], alternatives: routed ? 1 : 0 });
  if (routed) await h.useMain(h.profiles[0]!.id);
  await until(async () => expect((await h.rows()).at(-1)?.text).toContain("done from fake codex"));
  const bot = await h.current();
  const room = group && z.object({ group: z.object({ id: z.string(), threadId: z.string() }) }).parse(await h.api("groups", "POST", {
    name: "Review", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } },
  })).group;
  const threadId = room ? room.threadId : bot.threadId;
  const rows = async () => z.object({ messages: z.array(row) }).parse(await h.api("threads/" + threadId + "/messages")).messages;
  const say = (text: string) => room ? h.api("groups/" + room.id + "/messages", "POST", { text }) : h.say(text);
  if (room) {
    await say(marker);
    await until(async () => expect((await rows()).some(r => r.text?.includes("done from fake codex"))).toBe(true));
  }
  writeFileSync(h.plan + ".error", JSON.stringify(partial ? { codex_error_info: "cyber_policy", message, partial } : { ...error, message }));
  await say(question);
  const blocked = await until(async () => {
    const failure = (await rows()).findLast(r => r.tool?.name.startsWith("error:"));
    expect(failure).toBeDefined();
    expect((await h.current()).busy).toBeFalsy();
    return failure!;
  });
  const pick = (modelSelection = next) => h.api("bots/" + bot.id, "PATCH", {
    modelSelection, continueRefusal: { threadId, messageId: blocked.id },
  });
  return { h, blocked, rows, say, pick, prompts: () => read(join(h.claude, "prompts")) };
}

it("keeps the original account, question and refusal even when the words suggest a limit", async () => {
  const { h, blocked, rows, prompts } = await refused(false, "You've hit your usage limit.");
  expect(blocked.tool).toMatchObject({ safetyRefusal: "ChatGPT" });
  expect(blocked.tool?.usageLimit).toBeUndefined();
  expect(await h.wait()).toBeUndefined();
  expect((await h.current()).modelSelection.instanceId).toBe("deskCodex");
  expect(read(join(h.codexSlot!.home, "plan.json.turns"))).toBe("");
  expect(h.turns()).toHaveLength(2);
  expect(prompts()).toBe("");
  expect((await rows()).filter(r => r.text === question)).toHaveLength(1);
});

it.each([false, true])("accepts the next message on the same AI without a pick, group %s", async group => {
  const { h, rows, say, pick, prompts } = await refused(group);
  unlinkSync(h.plan + ".error");
  await say("A new question");
  await until(async () => expect((await rows()).at(-1)?.text).toContain("done from fake codex"));
  expect((await h.current()).modelSelection.instanceId).toBe("deskCodex");
  expect(h.turns()).toHaveLength(group ? 4 : 3);
  expect(prompts()).toBe("");
  await expect(pick()).rejects.toThrow();
});

it("hands off to the selected AI through its existing Main account", async () => {
  const { h, pick, prompts, rows } = await refused(false, error.message, undefined, true);
  await pick();
  await until(async () => expect((await rows()).at(-1)?.text).toContain("hello from fake claude"));
  expect(read(join(h.profiles[0]!.home, "prompts")).split(question)).toHaveLength(2);
  expect(prompts()).toBe("");
});

it("rejects a choice of the same engine", async () => {
  const { pick } = await refused(false);
  await expect(pick({ ...next, instanceId: "deskCodex", model: "gpt-5.5" })).rejects.toThrow();
});

it.each([false, true])("only a deliberate switch continues the original line once, group %s", async group => {
  const partial = "Let me check.";
  const { h, blocked, rows, pick, prompts } = await refused(group, error.message, partial);
  expect((await rows()).filter(row => row.text === partial)).toHaveLength(1);
  expect((await rows()).at(-1)?.id).toBe(blocked.id);
  expect(prompts()).toBe("");
  expect.soft(blocked.tool?.safetyRefusal).toBe("ChatGPT");
  const results = await Promise.allSettled([pick(), pick()]);
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  await until(async () => expect((await rows()).some(r => r.text?.includes("hello from fake claude"))).toBe(true));
  expect(prompts().split(marker)).toHaveLength(2);
  expect(prompts().split(question)).toHaveLength(2);
  expect(prompts()).toContain("done from fake codex");
  expect(prompts()).toContain(partial);
  expect((await rows()).filter(r => r.text === question)).toHaveLength(1);
  expect(h.turns()).toHaveLength(group ? 3 : 2);
  await expect(pick()).rejects.toThrow();
});

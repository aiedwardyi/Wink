import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";

import { answer, chat, messageSchema, pastDue, read, stop, until } from "./testing/limit-wait-chat.ts";

const main = (dir: string) => JSON.parse(read(join(dir, "accounts.json"))).defaults?.deskClaude;
const sent = (home: string, text: string) => read(join(home, "prompts")).split("\n").filter(line => line.includes(text)).length;
const answered = (rows: z.infer<typeof messageSchema>[]) => rows.filter(row => row.text === "hello from fake claude").length;
const gates = (home: string) => {
  for (const n of [0, 1, 2]) writeFileSync(join(home, "gate" + n), "");
};

it("asks the chosen account after a restart without turning past due into a missing model", async () => {
  const h = await chat("claude", { errors: [pastDue, pastDue], alternatives: 1, spent: true });
  const [backup] = h.profiles;
  await until(async () => {
    expect(read(join(backup.home, "prompts"))).not.toBe("");
    expect(await h.wait()).not.toBe("dispatching");
    expect((await h.current()).busy).toBeFalsy();
  });
  await stop();
  await h.boot();
  answer(h.claude);
  answer(backup.home);
  await h.say("I paid");
  await until(async () => {
    expect((await h.rows()).filter(row => row.role === "user")).toHaveLength(2);
    expect((await h.current()).busy).toBeFalsy();
    expect((await h.rows()).at(-1)?.role).toBe("bot");
  });
  expect(sent(h.claude, "I paid")).toBe(1);
  expect(sent(backup.home, "I paid")).toBe(0);
  expect(answered(await h.rows())).toBe(1);
  expect((await h.rows()).flatMap(row => row.tool ?? []).map(tool => tool.name)).toEqual(["error: " + pastDue]);
}, 60_000);

it("keeps three simultaneous chats on the first account that answers", async () => {
  const h = await chat("claude", { errors: [pastDue], alternatives: 2, group: true, pinned: true, spent: true });
  for (const slot of h.profiles) gates(slot.home);
  gates(h.claude);
  await until(async () => expect((await h.transcripts()).map(answered)).toEqual([1, 1, 1]));
  expect(main(h.dir)).toBe(h.profiles[0].id);
  expect(read(join(h.profiles[1].home, "prompts"))).toBe("");
}, 60_000);

it("honors a restored Main after three simultaneous refusals even when the backup runs out", async () => {
  const h = await chat("claude", { errors: ["Your plan does not include access to Claude Opus 5.6."], alternatives: 1, group: true, pinned: true, spent: true });
  const [backup] = h.profiles;
  gates(h.claude);
  await until(async () => expect(sent(h.claude, "hold:gate")).toBe(3));
  gates(backup.home);
  await until(async () => {
    expect((await h.transcripts()).map(answered)).toEqual([1, 1, 1]);
    expect(main(h.dir)).toBe(backup.id);
  });

  answer(h.claude);
  await h.api("usage/refresh/deskClaude?fresh=1", "POST");
  await h.useMain("deskClaude");
  await h.say("after the upgrade");
  await until(async () => {
    expect(answered(await h.rows())).toBe(2);
    expect((await h.current()).busy).toBeFalsy();
  });
  expect.soft(sent(h.claude, "after the upgrade")).toBe(1);
  expect.soft(sent(backup.home, "after the upgrade")).toBe(0);
  expect.soft(main(h.dir)).toBeUndefined();

  const resetsAt = Math.ceil(Date.now() / 1000) + 3600;
  writeFileSync(join(backup.home, "reply.json"), JSON.stringify([
    { type: "rate_limit_event", rate_limit_info: { status: "rejected", unifiedWindows: { seven_day: { utilization: 1, resetsAt } } } },
    { type: "result", is_error: true, errors: ["You've hit your limit. Send Continue after it resets."] },
  ]));
  await h.say("no room on the backup");
  await until(async () => {
    const rows = await h.rows();
    expect(rows.filter(row => row.role === "user")).toHaveLength(3);
    expect(rows.at(-1)?.role).toBe("bot");
    expect((await h.current()).busy).toBeFalsy();
  });
  expect(sent(h.claude, "no room on the backup")).toBe(1);
  expect(sent(backup.home, "no room on the backup")).toBe(0);
  expect(answered(await h.rows())).toBe(3);
}, 60_000);

it("keeps the next group message off the account that refused all three members", async () => {
  const h = await chat("claude", { errors: [], alternatives: 1, group: true, pinned: true, spent: true });
  gates(h.claude);
  await until(async () => expect((await h.transcripts()).map(answered)).toEqual([1, 1, 1]));
  answer(h.claude, pastDue);
  const [backup] = h.profiles;
  writeFileSync(join(backup.home, "room"), "");
  const { bots } = z.object({ bots: z.array(z.object({ id: z.string(), name: z.string() })) }).parse(await h.api("bots?messages=0"));
  const memberIds = bots.filter(bot => ["Fixture", "Second", "Third"].includes(bot.name)).map(bot => bot.id);
  const { group } = z.object({ group: z.object({ id: z.string(), threadId: z.string() }) }).parse(await h.api("groups", "POST", {
    name: "Review", memberIds, setup: { bulletin: "", defaultResponder: { kind: "everyone" } },
  }));
  const say = (text: string) => h.api("groups/" + group.id + "/messages", "POST", { text: "@Fixture @Second @Third " + text });
  const rows = async () => z.object({ messages: z.array(messageSchema) }).parse(await h.api("threads/" + group.threadId + "/messages")).messages;
  expect(memberIds).toHaveLength(3);
  await say("how many crates are there? hold:room");
  await until(async () => expect(read(join(h.claude, "prompts")).split("how many crates")).toHaveLength(4));
  writeFileSync(join(h.claude, "room"), "");
  await until(async () => expect(answered(await rows())).toBe(3));
  expect.soft(main(h.dir)).toBe(backup.id);
  const first = (await rows()).length;
  await say("how many crates are left? hold:room");
  await until(async () => expect(answered(await rows())).toBe(6));
  expect(sent(h.claude, "crates are left")).toBe(0);
  expect((await rows()).slice(first).some(row => row.tool?.ok === false)).toBe(false);
}, 60_000);

it("keeps an answer eligible to move Main when a second message arrives", async () => {
  const h = await chat("claude", { errors: [], alternatives: 1, pinned: true, spent: true, hold: true });
  await until(async () => expect(answered(await h.rows())).toBe(1));
  answer(h.claude, pastDue);
  const [backup] = h.profiles;
  writeFileSync(join(h.claude, "answer"), "");
  await h.say("first question hold:answer");
  await until(async () => expect(sent(backup.home, "first question")).toBe(1));
  expect((await h.current()).busy).toBeTruthy();
  expect(main(h.dir)).toBeUndefined();
  await h.say("second question");
  writeFileSync(join(backup.home, "answer"), "");
  await until(async () => {
    expect(answered(await h.rows())).toBeGreaterThanOrEqual(2);
    expect((await h.current()).busy).toBeFalsy();
  });
  expect(main(h.dir)).toBe(backup.id);
  expect(sent(h.claude, "second question")).toBe(0);
  expect(sent(backup.home, "second question")).toBeGreaterThan(0);
}, 60_000);

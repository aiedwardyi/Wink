import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, expect, it } from "vitest";

import { marker, read, until, pastDue, codexEnded, planEnded, answer, asked, stop, chat } from "./testing/limit-wait-chat.ts";

it.each([
  ["a payment that is past due", pastDue],
  ["an organization plan that ended", planEnded],
])("goes on with the next Claude after %s", async (_reason, error) => {
  const h = await chat("claude", { alternatives: 2, errors: [error] });
  await until(async () => expect(await h.wait()).toBe("finished"));
  const rows = await h.rows();
  expect(rows.filter(row => row.role === "user")).toHaveLength(1);
  expect(rows.filter(row => row.text === "hello from fake claude")).toHaveLength(1);
  expect(rows.flatMap(row => row.tool ?? [])).toMatchObject([{ usageWait: { account: "slot1@example.test" } }]);
  expect([h.claude, ...h.profiles.map(slot => slot.home)].map(asked)).toEqual([1, 1, 0]);
  expect(h.turns()).toHaveLength(0);
  expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults.deskClaude).toBe(h.profiles[0].id);
  expect((await h.signIns()).find(account => account.id === "deskClaude")?.signIn).toBe("payment-due");
}, 60_000);

it("tries the next Claude once each after two changed limit notices", async () => {
  const h = await chat("claude", { alternatives: 2, errors: [
    "Notice: You've hit your 5-hour limit. Try again in 2 hours.",
    "Weekly limit reached. Resets tomorrow.",
  ] });
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect([h.claude, ...h.profiles.map(slot => slot.home)].map(asked)).toEqual([1, 1, 1]);
  expect(h.turns()).toHaveLength(0);
  const rows = await h.rows();
  expect(rows.filter(row => row.role === "user")).toHaveLength(1);
  expect(rows.filter(row => row.text === "hello from fake claude")).toHaveLength(1);
}, 60_000);

it("goes to Codex once every Claude is unpaid or spent", async () => {
  const h = await chat("claude", { alternatives: 2, errors: [pastDue, undefined, planEnded], refusal: "limit" });
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect((await h.current()).modelSelection).toMatchObject({ instanceId: "deskCodex", mode: "automatic" });
  expect([h.claude, ...h.profiles.map(slot => slot.home)].map(asked)).toEqual([1, 1, 1]);
  expect(h.turns()).toHaveLength(1);
  expect(h.turns()[0].split(marker)).toHaveLength(2);
  const rows = await h.rows();
  expect(rows.filter(row => row.role === "user")).toHaveLength(1);
  expect(rows.flatMap(row => row.tool ?? [])).toMatchObject([{ usageWait: { account: "fixture@example.test" } }]);
}, 60_000);

it("goes on with the next Codex when its ChatGPT plan has ended", async () => {
  const h = await chat("codex", { codexEnded: true, codexLimit: true });
  assert(h.codexSlot);
  await until(async () => expect(await h.wait()).toBe("finished"));
  const rows = await h.rows();
  expect(rows.filter(row => row.role === "user")).toHaveLength(1);
  expect(rows.flatMap(row => row.tool ?? [])).toMatchObject([{ usageWait: { account: "other@example.test" } }]);
  expect(h.turns()).toHaveLength(1);
  expect(read(join(h.codexSlot.home, "plan.json.turns")).split(marker)).toHaveLength(2);
  expect((await h.signIns()).find(account => account.id === "deskCodex")?.signIn).toBe("payment-due");
}, 60_000);

it("keeps the plan card while waiting for Main after the backup reports a paused subscription", async () => {
  const message = "Your subscription is paused.";
  const models = ["gpt-6.3-astra", "gpt-6.2-astra"];
  const h = await chat("codex", {
    astra: true, rejectAstra: false, codexLimit: true, codexModels: models, codexSlotModels: models,
    codexSlotError: JSON.stringify({ message, codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 402 } } }),
  });
  const backup = h.codexSlot;
  assert(backup);
  await until(async () => {
    expect(await h.signIns()).toContainEqual({ id: backup.id, signIn: "payment-due" });
    expect((await h.current()).busy).toBeFalsy();
    expect(await h.wait()).toBe("waiting");
  });
  const reset = JSON.parse(read(h.plan)).secondary.resetsAt * 1000;
  const threadId = (await h.current()).threadId;
  const page = await h.api("threads/" + threadId + "/messages");
  expect(page).toMatchObject({
    messages: expect.arrayContaining([expect.objectContaining({ tool: expect.objectContaining({
      name: "error: " + message, usageLimit: expect.objectContaining({ resetsAt: reset }),
    }) })]),
  });
  h.usage(1);
  h.advance();
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect((await h.rows()).filter(row => row.text === "done from fake codex")).toHaveLength(1);
  expect(read(join(backup.home, "plan.json.turns")).split(marker)).toHaveLength(2);
}, 60_000);

it("keeps Codex's own line when nobody is left after its plan ended", async () => {
  const h = await chat("codex", { codexEnded: true });
  await until(async () => expect(h.turns()).toHaveLength(1));
  await until(async () => expect((await h.current()).busy).toBe(false));
  await until(async () => expect(read(join(h.dir, "limit-waits.json"))).toContain('"manual"'));
  expect((await h.rows()).flatMap(row => row.tool ?? [])).toEqual([{ name: "error: " + codexEnded, ok: false }]);
  expect(h.turns()).toHaveLength(1);
}, 60_000);

it("keeps the provider's message when nobody is left", async () => {
  const h = await chat("claude", { alternatives: 1, spent: true, errors: [pastDue, planEnded] });
  await until(async () => expect(asked(h.profiles[0].home)).toBe(1));
  await until(async () => expect((await h.current()).busy).toBe(false));
  await until(async () => expect(read(join(h.dir, "limit-waits.json"))).toContain('"manual"'));
  expect((await h.rows()).flatMap(row => row.tool ?? [])).toEqual([{ name: "error: " + planEnded, ok: false }]);
  expect(asked(h.claude)).toBe(1);
  expect(h.turns()).toHaveLength(0);
  expect((await h.signIns()).filter(account => account.signIn === "payment-due")).toHaveLength(2);
}, 60_000);

it.each(["Stop", "a picked model"])("%s wins while an unpaid chat is moving", async choice => {
  const h = await chat("claude", { errors: [pastDue], gate: true });
  assert(h.codexSlot);
  await until(async () => expect(existsSync(join(h.codex, "ready"))).toBe(true));
  await (choice === "Stop" ? h.stopChat() : h.pick());
  writeFileSync(join(h.codex, "release"), "");
  await until(async () => expect((await h.current()).busy).toBe(false));
  expect(h.turns()).toHaveLength(0);
  expect(read(join(h.codexSlot.home, "plan.json.turns"))).toBe("");
  expect(asked(h.claude)).toBe(1);
  expect(await h.wait()).toBeUndefined();
  if (choice !== "Stop") expect((await h.current()).modelSelection).toMatchObject({ instanceId: "deskClaude", effort: "high" });
}, 60_000);

it("a second chat skips a Claude that was refused as unpaid", async () => {
  const h = await chat("claude", { alternatives: 1, errors: [pastDue] });
  await until(async () => expect(await h.wait()).toBe("finished"));
  answer(h.profiles[0].home, planEnded);
  await h.another();
  await until(async () => expect(h.turns()).toHaveLength(1));
  expect([h.claude, h.profiles[0].home].map(asked)).toEqual([1, 2]);
}, 60_000);

it("sends nothing twice when a restart interrupts an unpaid chat's move", async () => {
  const h = await chat("claude", { alternatives: 1, errors: [pastDue], hold: true });
  const next = h.profiles[0].home;
  await until(async () => expect(asked(next)).toBe(1));
  await stop();
  writeFileSync(join(next, "gate0"), "");
  await h.boot();
  expect(await h.wait()).toBeUndefined();
  const requests = (home: string) => read(join(home, "prompts")).trim().split("\n");
  for (const home of [h.claude, next]) expect(requests(home)).toHaveLength(1);
  await h.say("a new message");
  await until(async () => expect((await h.rows()).some(row => row.text === "hello from fake claude")).toBe(true));
  for (const home of [h.claude, next]) {
    expect(requests(home)).toEqual([expect.stringContaining(marker), expect.stringContaining("a new message")]);
  }
  expect(h.turns()).toHaveLength(0);
}, 90_000);

it.each([
  'API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}',
  "API Error: Connection error.",
  "API Error: 404 model: claude-opus-5-6",
])("moves only for the subscription, not for %s", async fault => {
  const h = await chat("claude", { alternatives: 1, errors: [fault] });
  await until(async () => expect((await h.rows()).some(row => row.tool?.ok === false)).toBe(true));
  await until(async () => expect((await h.current()).busy).toBe(false));
  expect(asked(h.profiles[0].home)).toBe(0);
  answer(h.claude, pastDue);
  await h.say("again");
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect(read(join(h.profiles[0].home, "prompts")).trim().split("\n")).toHaveLength(1);
  expect(h.turns()).toHaveLength(0);
}, 60_000);

it.each(["deskGrok", "deskGemini", "deskMuse"])("goes on with the next AI once the plan on %s is used up", async terminal => {
  const h = await chat("terminal", { terminal, planSpent: true, engines: ["deskCodex", "deskClaude", terminal] });
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect((await h.current()).modelSelection).toMatchObject({ instanceId: "deskCodex", mode: "pinned" });
  expect(h.turns()).toHaveLength(1);
  expect(h.turns()[0].split(marker)).toHaveLength(2);
  expect(asked(h.claude)).toBe(0);
  const rows = await h.rows();
  expect(rows.filter(row => row.role === "user")).toHaveLength(1);
  expect(rows.flatMap(row => row.tool?.ok === false ? row.tool : [])).toMatchObject([{ usageWait: { account: "fixture@example.test" } }]);
}, 60_000);

it("goes once around from a used-up Muse, then waits for Claude", async () => {
  const h = await chat("terminal", { terminal: "deskMuse", planSpent: true, spent: true, engines: ["deskMuse", "deskCodex", "deskClaude"] });
  await until(async () => expect(await h.wait()).toBe("waiting"));
  expect((await h.current()).modelSelection.instanceId).toBe("deskClaude");
  expect(asked(h.claude)).toBe(1);
  expect(h.turns()).toHaveLength(0);
}, 60_000);

it("goes on from a used-up Muse it was moved to", async () => {
  const h = await chat("claude", { terminal: "deskMuse", planSpent: true, engines: ["deskClaude", "deskMuse", "deskCodex"] });
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect((await h.current()).modelSelection).toMatchObject({ instanceId: "deskCodex", mode: "automatic" });
  expect(h.turns()).toHaveLength(1);
  expect((await h.rows()).flatMap(row => row.tool ?? [])).toMatchObject([{ usageWait: { account: "fixture@example.test" } }]);
}, 60_000);

it("keeps Grok's notice when nobody can take over its used-up plan", async () => {
  const h = await chat("terminal", { terminal: "deskGrok", planSpent: true, spent: true });
  await until(async () => expect(read(join(h.dir, "limit-waits.json"))).toContain('"manual"'));
  expect((await h.rows()).flatMap(row => row.tool ?? [])).toEqual([{ name: expect.stringMatching(/^error: /), ok: false }]);
  expect((await h.current()).modelSelection.instanceId).toBe("deskGrok");
  expect(h.turns()).toHaveLength(0);
}, 60_000);

it("stays on Grok when it only throttles", async () => {
  const h = await chat("terminal", { terminal: "deskGrok", engines: ["deskCodex", "deskClaude", "deskGrok"] });
  await until(async () => expect((await h.rows()).some(row => row.tool?.ok === false)).toBe(true));
  await until(async () => expect((await h.current()).busy).toBe(false));
  expect((await h.current()).modelSelection.instanceId).toBe("deskGrok");
  expect(read(join(h.dir, "limit-waits.json"))).toBe("");
  expect(h.turns()).toHaveLength(0);
}, 60_000);

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";

import { asked, chat, codexEnded, marker, messageSchema, pastDue, read, stop, until } from "./testing/limit-wait-chat.ts";
import { astraRefusal as message } from "./testing/plan-failures.ts";
import { openSse } from "./testing/sse.ts";

const error = { message, codexErrorInfo: "modelNotFound" };
const options = { astra: true, codexLimit: true, availableCodex: true };
const completed = async (h: Awaited<ReturnType<typeof chat>>) => until(async () => {
  expect((await h.rows()).some(row => row.tool || row.text === "done from fake codex")).toBe(true);
  expect((await h.current()).busy).toBeFalsy();
  expect(await h.wait()).not.toBe("dispatching");
});
const handedOff = async (h: Awaited<ReturnType<typeof chat>>) => until(async () => {
  expect(await h.wait()).toBe("finished");
  expect((await h.rows()).some(row => row.text === "done from fake codex")).toBe(true);
});
const main = (h: Awaited<ReturnType<typeof chat>>) => JSON.parse(read(join(h.dir, "accounts.json"))).defaults?.deskCodex;
const nextTurns = (h: Awaited<ReturnType<typeof chat>>) => read(join(h.codexSlot!.home, "plan.json.turns")).trim().split("\n").filter(Boolean);
const models = async (h: Awaited<ReturnType<typeof chat>>) => {
  const catalog = z.object({ options: z.array(z.object({ id: z.string() })) });
  const { instances } = z.object({ instances: z.array(z.object({ instanceId: z.string(), models: catalog, pickerModels: catalog.optional() })) }).parse(await h.refresh());
  const base = instances.find(row => row.instanceId === "deskCodex")!;
  return (base.pickerModels ?? base.models).options.map(row => row.id);
};
const free = (h: Awaited<ReturnType<typeof chat>>, freeModels = ["gpt-6-luna", "gpt-5.6-luna"]) => writeFileSync(h.plan, JSON.stringify({
  planType: "free", freeModels, primary: { usedPercent: 0, windowDurationMins: 43200, resetsAt: null }, secondary: null,
}));
const refresh = (h: Awaited<ReturnType<typeof chat>>) => h.api("usage/refresh/deskCodex?fresh=1", "POST");

it.each(["group", "routine"])("continues the same %s after the provider drops Astra", async place => {
  const h = await chat("codex", { ...options, modelError: "" });
  await completed(h);
  writeFileSync(h.plan + ".error", JSON.stringify(error));
  const botId = (await h.current()).id;
  const id = z.string();
  let again: () => Promise<unknown>;
  if (place === "group") {
    const { group } = z.object({ group: z.object({ id, threadId: id }) }).parse(await h.api("groups", "POST", {
      name: "Review", memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } },
    }));
    again = () => h.api("groups/" + group.id + "/messages", "POST", { text: "@Fixture second count" });
    await h.api("groups/" + group.id + "/messages", "POST", { text: "@Fixture count the crates" });
    await until(async () => {
      const { messages } = z.object({ messages: z.array(messageSchema) }).parse(await h.api("threads/" + group.threadId + "/messages"));
      expect(messages.filter(row => row.text === "done from fake codex")).toHaveLength(1);
    });
  } else {
    const { routine } = z.object({ routine: z.object({ id }) }).parse(await h.api("routines", "POST", {
      name: "Inventory", prompt: "count the crates", botId, runOn: "maus", enabled: false, schedule: { type: "once", at: Date.now() + 3_600_000 },
    }));
    again = () => h.api("routines/" + routine.id + "/run", "POST");
    await again();
    await until(async () => expect(await h.api("routines")).toMatchObject({ runs: [expect.objectContaining({ status: "completed" })] }));
  }
  expect(nextTurns(h)).toHaveLength(1);
  expect(nextTurns(h)[0]).toContain("count the crates");
  await again();
  await until(async () => expect(nextTurns(h)).toHaveLength(2));
  expect(main(h)).toBe(h.codexSlot!.id);
  expect(h.turns()).toHaveLength(3);
}, 60_000);

it("carries a call to one spoken answer after the first account loses the model", async () => {
  const h = await chat("codex", { ...options, modelError: "", voice: true });
  await completed(h);
  const bot = await h.current();
  const stream = await openSse(h.events());
  const sendId = "openai-" + crypto.randomUUID();
  try {
    writeFileSync(h.plan + ".error", JSON.stringify(error));
    await h.api("bots/" + bot.id + "/messages", "POST", {
      threadId: bot.threadId, text: "answer this call", sendId, call: { id: "c-0123456789ab", order: true },
    });
    const terminal = await stream.until(frame => frame.sendId === sendId && (frame.kind === "voice.answer" ||
      (frame.kind === "voice.outcome" && frame.outcome !== "moving")), 20_000);
    expect(terminal).toMatchObject({ kind: "voice.answer" });
    await handedOff(h);
    expect(stream.frames.filter(frame => frame.sendId === sendId && frame.kind === "voice.answer")).toHaveLength(1);
    expect(nextTurns(h)).toHaveLength(1);
    expect(nextTurns(h)[0]).toContain("answer this call");
    expect(main(h)).toBe(h.codexSlot!.id);
  } finally {
    stream.close();
  }
}, 60_000);

it("keeps the partial answer and passes the same job on once", async () => {
  const h = await chat("codex", { ...options, modelError: JSON.stringify({ ...error, partial: "Step one is complete." }) });
  await handedOff(h);
  expect((await h.rows()).filter(row => row.text?.includes("Step one is complete."))).toHaveLength(1);
  expect(nextTurns(h)).toHaveLength(1);
  expect(nextTurns(h)[0]).toContain(marker);
  expect(nextTurns(h)[0]).toContain("Step one is complete.");
  expect(h.turns()).toHaveLength(1);
  expect(await h.wait()).toBe("finished");
}, 60_000);

it("lets the chosen account confirm the downgrade before sending the message on", async () => {
  const h = await chat("codex", { ...options, modelError: "" });
  await completed(h);
  free(h);
  await refresh(h);
  await h.say("continue after downgrade");
  await until(async () => expect((await h.rows()).filter(row => row.role === "user")).toHaveLength(2));
  await handedOff(h);
  expect(h.turns()).toHaveLength(2);
  expect(nextTurns(h)).toHaveLength(1);
  expect(nextTurns(h)[0]).toContain("continue after downgrade");
}, 60_000);

it.each([error, { message, codex_error_info: "model_not_found" }])("shows the account chooser for %j when no plan includes Astra", async refusal => {
  const h = await chat("codex", { astra: true, availableCodex: true, modelError: JSON.stringify(refusal) });
  await completed(h);
  expect(await h.api("threads/" + (await h.current()).threadId + "/messages")).toMatchObject({
    messages: expect.arrayContaining([expect.objectContaining({ tool: expect.objectContaining({
      usageLimit: expect.objectContaining({ planModel: true }),
    }) })]),
  });
  expect(h.turns()).toHaveLength(2);
}, 60_000);

it("tries a hand-picked Main once before moving on after a real refusal", async () => {
  const h = await chat("codex", { ...options, modelError: "" });
  await completed(h);
  free(h);
  await refresh(h);
  await h.useMain(h.codexSlot!.id);
  await h.useMain("deskCodex");
  await h.say("use my chosen model");
  await until(async () => expect((await h.rows()).filter(row => row.role === "user")).toHaveLength(2));
  await handedOff(h);
  expect(nextTurns(h)).toHaveLength(1);
  expect(h.turns()).toHaveLength(2);
}, 60_000);

it("answers on the first message after renewal without reopening Usage", async () => {
  const h = await chat("codex", { astra: true, availableCodex: true, modelError: "" });
  await completed(h);
  free(h);
  await refresh(h);
  await h.say("after the plan ended");
  await until(async () => expect((await h.rows()).some(row => row.tool?.ok === false)).toBe(true));
  expect.soft(h.turns()).toHaveLength(2);
  h.usage(2);
  await h.say("paid again");
  await until(async () => {
    const rows = await h.rows();
    expect(rows.filter(row => row.role === "user")).toHaveLength(3);
    expect(rows.filter(row => row.role === "bot")).toHaveLength(3);
    expect((await h.current()).busy).toBeFalsy();
  });
  expect(h.turns()).toHaveLength(3);
  expect((await h.rows()).filter(row => row.text === "done from fake codex")).toHaveLength(2);
  expect(await models(h)).toContain("gpt-6.3-astra");
}, 60_000);

it.each([true, false])("tries the chosen account first on the next message after a plan refusal (renewed %s)", async renewed => {
  const h = await chat("codex", { ...options, modelError: "" });
  await completed(h);
  const backup = join(h.codexSlot!.home, "plan.json");
  const paid = read(backup);
  free(h);
  writeFileSync(backup, read(h.plan));
  await refresh(h);
  await h.api("usage/refresh/" + h.codexSlot!.id + "?fresh=1", "POST");
  await h.say("after downgrade");
  await until(async () => {
    expect(h.turns()).toHaveLength(2);
    expect((await h.rows()).some(row => row.tool?.ok === false)).toBe(true);
    expect((await h.current()).busy).toBeFalsy();
  });
  writeFileSync(backup, paid);
  await h.api("usage/refresh/" + h.codexSlot!.id + "?fresh=1", "POST");
  if (renewed) h.usage(2);
  await h.say("next message");
  await until(async () => expect((await h.rows()).filter(row => row.text === "done from fake codex")).toHaveLength(2));
  expect(h.turns()).toHaveLength(3);
  expect(nextTurns(h)).toHaveLength(renewed ? 0 : 1);
  if (!renewed) expect(nextTurns(h)[0]).toContain("next message");
}, 60_000);

it("offers Luna on free and restores Astra on renewal under the same sign-in", async () => {
  const h = await chat("codex", { astra: true, availableCodex: true, modelError: "" });
  await completed(h);
  free(h);
  await refresh(h);
  expect.soft(await models(h)).toEqual(["gpt-6-luna", "gpt-5.6-luna"]);
  expect.soft(await h.signIns()).toContainEqual({ id: "deskCodex", signIn: "free" });
  const path = "bots/" + (await h.current()).id;
  const select = (model: string) => h.api(path, "PATCH", { modelSelection: { instanceId: "deskCodex", model, mode: "pinned" } });
  await select("gpt-5.6-luna");
  await h.say("stay on free");
  const answers = async () => (await h.rows()).filter(row => row.text === "done from fake codex");
  await until(async () => expect(await answers()).toHaveLength(2));
  h.usage(2);
  await refresh(h);
  expect(await models(h)).toContain("gpt-6.3-astra");
  expect(await h.signIns()).toContainEqual({ id: "deskCodex", signIn: "ready" });
  await select("gpt-6.3-astra");
  await h.say("use the renewed plan");
  await until(async () => expect(await answers()).toHaveLength(3));
  expect(h.turns()).toHaveLength(3);
}, 60_000);

it("takes the Free model list from a successful read after the downgrade", async () => {
  const h = await chat("codex", { astra: true, availableCodex: true, modelError: "" });
  await completed(h);
  free(h, ["gpt-6-luna", "gpt-new-free"]);
  await refresh(h);
  expect(await models(h)).toEqual(["gpt-6-luna", "gpt-new-free"]);
  await h.api("bots/" + (await h.current()).id, "PATCH", { modelSelection: { instanceId: "deskCodex", model: "gpt-new-free", mode: "pinned" } });
  await h.say("try the new model");
  await until(async () => expect((await h.rows()).filter(row => row.text === "done from fake codex")).toHaveLength(2));
  expect(h.turns()).toHaveLength(2);
}, 60_000);

it.each(["badRequest", "usageLimitExceeded"])("keeps the payment link for %s before and after a restart", async codexErrorInfo => {
  const modelError = JSON.stringify({ codexErrorInfo, message: codexEnded });
  const h = await chat("codex", { astra: true, availableCodex: true, modelError });
  await completed(h);
  const path = "threads/" + (await h.current()).threadId + "/messages";
  const payment = async () => {
    const { messages } = z.object({ messages: z.array(z.object({ tool: z.object({
      name: z.string(), usageLimit: z.unknown().optional(),
    }).optional() })) }).parse(await h.api(path));
    const row = messages.find(row => row.tool?.name.includes("upgrade to Plus"));
    expect.soft(row?.tool?.name).toBe("error: " + codexEnded);
    expect.soft(row?.tool?.usageLimit).toBeUndefined();
  };
  await payment();
  await stop();
  await h.boot();
  await payment();
  await h.say("one more question");
  await until(async () => expect((await h.rows()).filter(row => row.tool?.ok === false)).toHaveLength(2));
  expect(h.turns()).toHaveLength(2);
}, 60_000);

it("moves on when the upgrade message arrives as a bad request", async () => {
  const modelError = JSON.stringify({ codexErrorInfo: "badRequest", message: codexEnded });
  const h = await chat("codex", { ...options, modelError });
  await handedOff(h);
  expect(h.turns()).toHaveLength(1);
  expect(nextTurns(h)).toHaveLength(1);
  expect(await h.signIns()).toContainEqual({ id: "deskCodex", signIn: "payment-due" });
}, 60_000);

it("carries a refused Claude turn past a spent Codex Main to the next Codex", async () => {
  const h = await chat("claude", { errors: [pastDue], codexLimit: true });
  await handedOff(h);
  expect(asked(h.claude)).toBe(1);
  expect(h.turns()).toHaveLength(0);
  expect(nextTurns(h)).toHaveLength(1);
  expect(nextTurns(h)[0].split(marker)).toHaveLength(2);
  expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults.deskCodex).toBe(h.codexSlot!.id);
}, 60_000);

it("continues a new chat on the next account when Main refuses both Astras", async () => {
  const h = await chat("codex", { ...options, modelError: JSON.stringify(error) });
  await until(async () => expect((await h.rows()).some(row => row.text === "done from fake codex")).toBe(true));
  expect(await h.wait()).toBe("finished");
  expect((await h.rows()).find(row => row.role === "user")?.turnModel).toMatchObject({ instanceId: "deskCodex", model: "gpt-6.3-astra" });
}, 60_000);

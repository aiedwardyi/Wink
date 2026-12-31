import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";

import { CODEX_ASTRA_FALLBACK, CODEX_ASTRA_UPDATE } from "../shared/codex-astra.ts";
import { CODEX_ASTRA, PREVIOUS_CODEX_ASTRA } from "../shared/replaced-models.ts";
import { asked, chat, codexEnded, pastDue, read, stop, until } from "./testing/limit-wait-chat.ts";

const previous = PREVIOUS_CODEX_ASTRA.id;
const picked = { astra: true, picked: previous, codexModels: [previous], availableCodex: true };
const ready = async (h: Awaited<ReturnType<typeof chat>>) => until(async () => {
  // busy first: a notice is written between the answer and the end of the turn
  expect((await h.current()).busy).toBeFalsy();
  const rows = await h.rows();
  expect(rows.some(row => row.tool?.ok === false || row.text?.startsWith("done from fake codex") || row.text === "hello from fake claude")).toBe(true);
  expect(await h.wait()).not.toBe("dispatching");
  return rows;
});
const replied = async (h: Awaited<ReturnType<typeof chat>>, count: number) => until(async () => {
  const { busy } = await h.current();
  const rows = await h.rows();
  expect(rows.filter(row => row.text === "done from fake codex")).toHaveLength(count);
  expect(busy).toBeFalsy();
  return rows;
});
const requests = (h: Awaited<ReturnType<typeof chat>>, home = h.codex) => read(join(home, "requests")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line).model);

const picker = async (h: Awaited<ReturnType<typeof chat>>, id: string) => {
  const catalog = z.object({ default: z.string(), options: z.array(z.object({ id: z.string() })) });
  const instances = z.object({ instances: z.array(z.object({ instanceId: z.string(), models: catalog, pickerModels: catalog.optional() })) });
  const row = instances.parse(await h.api("instances")).instances.find(item => item.instanceId === id)!;
  return row.pickerModels ?? row.models;
};

it.each(["claude", "codex"] as const)("keeps the only %s account's models visible when payment is due", async engine => {
  const h = engine === "claude" ? await chat("claude", { errors: [pastDue], pinned: true, spent: true })
    : await chat("codex", { astra: true, availableCodex: true, modelError: JSON.stringify({ message: codexEnded, codexErrorInfo: "usageLimitExceeded" }) });
  await ready(h);
  const id = engine === "claude" ? "deskClaude" : "deskCodex";
  const catalog = await picker(h, id);
  const account = z.object({ id: z.string(), signIn: z.string(), paymentUrl: z.string().optional() });
  const board = z.object({ engines: z.array(z.object({ accounts: z.array(account) })) }).parse(await h.board());
  const paymentUrl = engine === "claude" ? "https://claude.ai/settings/billing" : "https://chatgpt.com/explore/plus";
  expect(board.engines.flatMap(row => row.accounts)).toContainEqual({ id, signIn: "payment-due", paymentUrl });
  expect(catalog.options.map(row => row.id)).toContain(engine === "claude" ? "claude-opus-5-6" : CODEX_ASTRA.id);
  expect(catalog.options.map(row => row.id)).toContain(catalog.default);
}, 60_000);

it.each([1, 2])("keeps Gemini in the picker and sends the next message after %i refusals", async count => {
  const h = await chat("claude", { errors: [], gemini: true, spent: true });
  await ready(h);
  await stop();
  const once = join(h.dir, "refusal");
  const file = join(h.dir, "config.json");
  const config = JSON.parse(read(file));
  config.instances.deskClaude.enabled = config.instances.deskCodex.enabled = false;
  config.instances.deskGemini.environment.FAKE_AGY_RESULT_ERROR_FILE = once;
  writeFileSync(file, JSON.stringify(config));
  await h.boot();
  const model = "gemini-4-neon-medium";
  const path = "bots/" + (await h.current()).id;
  const pick = (model: string) => h.api(path, "PATCH", { modelSelection: { instanceId: "deskGemini", model, mode: "pinned" } });
  const check = async () => expect.soft((await picker(h, "deskGemini")).options.map(option => option.id)).toContain(model);
  await pick(model);
  writeFileSync(once, count === 1
    ? "Permission 'aiplatform.endpoints.predict' denied on resource '/publishers/google/models/gemini-4-neon-medium' (or it may not exist)."
    : "This model is not available on your current plan.");
  for (let n = 1; n <= count; ++n) {
    await h.say("refusal " + n);
    await until(async () => {
      expect((await h.rows()).filter(row => row.tool?.ok === false)).toHaveLength(n);
      expect((await h.current()).busy).toBeFalsy();
    });
    await check();
  }
  rmSync(once);
  const ask = async (text: string, total: number) => {
    await h.say(text);
    await until(async () => {
      expect((await h.rows()).filter(row => row.text === "done from fake agy")).toHaveLength(total);
      expect((await h.current()).busy).toBeFalsy();
    });
  };
  if (count === 2) {
    await pick("gemini-4-hydrogen-medium");
    await ask("another model", 1);
    await check();
    await h.refresh();
    await h.api("usage/refresh/deskGemini?fresh=1", "POST");
    await check();
    await pick(model);
  }
  await ask("works again", count);
}, 60_000);

it("sends a pinned Claude model missing from the static list", async () => {
  const h = await chat("claude", { picked: "claude-opus-4-8", pinned: true, errors: [] });
  const rows = await ready(h);
  expect(asked(h.claude)).toBe(1);
  expect(rows.filter(row => row.text === "hello from fake claude")).toHaveLength(1);
  expect(h.turns()).toHaveLength(0);
}, 60_000);

it("keeps the update action for an older Codex that lists no Astra", async () => {
  const h = await chat("codex", { ...picked, picked: CODEX_ASTRA.id, codexVersion: "0.177.0", codexModels: ["gpt-6-luna"] });
  const rows = await ready(h);
  expect(requests(h).at(-1)).toBe(previous);
  expect(rows.filter(row => row.text === "done from fake codex")).toHaveLength(1);
  expect(rows.flatMap(row => row.tool ?? [])).toMatchObject([{ name: CODEX_ASTRA_UPDATE, ok: true }]);
}, 60_000);

it("keeps a listed 6.2 Astra and says so once when no account has 6.3", async () => {
  const h = await chat("codex", picked);
  for (const count of [1, 2, 3]) {
    if (count > 1) await h.say("message " + count);
    await replied(h, count);
  }
  expect(requests(h)).toEqual([previous, previous, previous]);
  expect((await h.rows()).flatMap(row => row.tool ?? [])).toMatchObject([{ name: CODEX_ASTRA_FALLBACK, ok: true }]);
}, 60_000);

it.each([true, false])("uses the account's own 6.2 after a 6.3 refusal (listed %s)", async listed => {
  const codexModels = ["gpt-6.2-sol", CODEX_ASTRA.id, ...(listed ? [previous] : [])];
  const h = await chat("codex", { ...picked, picked: CODEX_ASTRA.id, codexModels });
  const rows = await replied(h, 1);
  expect((await picker(h, "deskCodex")).options.map(row => row.id)).not.toContain(previous);
  expect(requests(h)).toEqual([CODEX_ASTRA.id, previous]);
  expect(rows.flatMap(row => row.tool ?? [])).toMatchObject([{ name: CODEX_ASTRA_FALLBACK, ok: true }]);
}, 60_000);

for (const [first, second] of [[previous, previous], [previous, CODEX_ASTRA.id], [CODEX_ASTRA.id, previous]]) {
  it.each(["payment", "limit", "sign-out"])(`moves a pinned ${first} to the backup's listed ${second} on %s`, async reason => {
    const message = reason === "payment" ? codexEnded : "You've hit your usage limit. Try again later.";
    const h = await chat("codex", { ...picked, picked: first, codexModels: [first], codexLimit: true, codexSlotModels: [second],
      codexSignedOut: reason === "sign-out", modelError: reason === "sign-out" ? "" : JSON.stringify({ message, codexErrorInfo: "usageLimitExceeded" }) });
    const backup = h.codexSlot!;
    const answered = async (count: number) => until(async () => {
      expect((await h.rows()).filter(row => row.text === "done from fake codex")).toHaveLength(count);
      expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults?.deskCodex).toBe(backup.id);
      expect((await h.current()).busy).toBeFalsy();
    });
    await answered(1);
    await h.say("next message");
    await answered(2);
    expect(requests(h, backup.home)).toEqual([second, second]);
    expect(requests(h)).toHaveLength(1);
  }, 60_000);
}

it.each(["known limit", "new limit", "payment"])("returns to the first account's 6.2 when the chosen Main cannot answer (%s)", async reason => {
  const h = await chat("codex", { ...picked, picked: CODEX_ASTRA.id, codexModels: [CODEX_ASTRA.id, previous], codexLimit: true });
  const next = h.codexSlot!;
  const main = () => JSON.parse(read(join(h.dir, "accounts.json"))).defaults?.deskCodex ?? "deskCodex";
  const plan = join(next.home, "plan.json");
  await replied(h, 1);
  expect(requests(h)).toEqual([CODEX_ASTRA.id, previous]);
  expect(main()).toBe("deskCodex");
  await h.useMain(next.id);
  expect(main()).toBe(next.id);

  if (reason === "known limit") {
    const limits = JSON.parse(read(plan));
    limits.secondary.usedPercent = 100;
    limits.secondary.resetsAt = Math.ceil(Date.now() / 1000) + 3600;
    writeFileSync(plan, JSON.stringify(limits));
    await h.api("usage/refresh/" + next.id + "?fresh=1", "POST");
  } else {
    const message = reason === "payment" ? codexEnded : "You've hit your usage limit. Try again later.";
    writeFileSync(plan + ".error", JSON.stringify({ message, codexErrorInfo: "usageLimitExceeded" }));
  }
  await h.say("keep this message");
  await until(async () => {
    const rows = await h.rows();
    expect(rows.filter(row => row.text === "done from fake codex")).toHaveLength(2);
    expect(rows.filter(row => row.tool?.name === CODEX_ASTRA_FALLBACK)).toHaveLength(1);
    expect(main()).toBe("deskCodex");
  });
  expect(requests(h)).toEqual([CODEX_ASTRA.id, previous, previous]);
  expect(read(plan + ".turns").trim().split("\n")).toHaveLength(1);
}, 60_000);

it.each([false, true])("answers on the selected account's 6.2 before another account's 6.3 (both listed %s)", async both => {
  const codexModels = both ? [CODEX_ASTRA.id, previous] : [previous];
  const h = await chat("codex", { ...picked, codexModels, codexLimit: true });
  const rows = await replied(h, 1);
  expect(requests(h)).toEqual(both ? [CODEX_ASTRA.id, previous] : [previous]);
  expect(read(join(h.codexSlot!.home, "plan.json.turns"))).toBe("");
  expect(rows.filter(row => row.tool?.name === CODEX_ASTRA_FALLBACK)).toHaveLength(1);
}, 60_000);

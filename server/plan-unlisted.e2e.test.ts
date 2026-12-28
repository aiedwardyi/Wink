import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { z } from "zod";

import { CODEX_ASTRA, PREVIOUS_CODEX_ASTRA } from "../shared/replaced-models.ts";
import { chat, messageSchema, read, stop, until } from "./testing/limit-wait-chat.ts";
import { astraRefusal } from "./testing/plan-failures.ts";

const model = CODEX_ASTRA.id;
const limit = JSON.stringify({ message: "You've hit your usage limit. Try again later.", codexErrorInfo: "usageLimitExceeded" });
const requests = (home: string) => read(join(home, "requests")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line).model);

it.each(["sign-out", "limit", "limit with Claude", "refusal with Claude"])("asks the backup that lists neither Astra after a %s", async reason => {
  const signedOut = reason === "sign-out";
  const refuses = reason === "refusal with Claude";
  const claude = reason.endsWith("Claude");
  const h = await chat("codex", {
    astra: true, picked: model, availableCodex: true, codexLimit: true, pinned: !claude,
    codexModels: ["gpt-6.2-sol", model], codexSlotModels: ["gpt-6.2-sol", "gpt-6-luna"],
    codexSignedOut: signedOut, modelError: signedOut ? "" : limit,
    codexSlotError: refuses ? JSON.stringify({ message: astraRefusal, codexErrorInfo: "modelNotFound" }) : undefined,
    ...(claude && { engines: ["deskCodex", "deskClaude"], errors: [] }),
  });
  const backup = h.codexSlot!;
  const answered = async (count: number) => until(async () => {
    const rows = await h.rows();
    expect(rows.filter(row => row.text === "done from fake codex" || row.text === "hello from fake claude")
      .map(row => row.text)).toEqual(Array(count).fill(refuses ? "hello from fake claude" : "done from fake codex"));
    expect((await h.current()).busy).toBeFalsy();
    expect(await h.wait()).not.toBe("dispatching");
    expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults?.deskCodex ?? "deskCodex").toBe(refuses ? "deskCodex" : backup.id);
    expect(rows.filter(row => row.tool?.ok === false && !row.tool.usageWait?.account)).toEqual([]);
  });
  await answered(1);
  expect(requests(backup.home)).toEqual(refuses ? [model, PREVIOUS_CODEX_ASTRA.id] : [model]);
  const instance = z.object({ instanceId: z.string(), models: z.object({ options: z.array(z.object({ id: z.string() })) }) });
  const { instances } = z.object({ instances: z.array(instance) }).parse(await h.api("instances"));
  expect(instances.find(row => row.instanceId === backup.id)?.models.options.map(row => row.id)).toEqual(["gpt-6.2-sol", "gpt-6-luna"]);
  await h.say("next message");
  await answered(2);
  expect(requests(h.codex)).toEqual([model]);
  expect(requests(backup.home)).toEqual(refuses ? [model, PREVIOUS_CODEX_ASTRA.id] : [model, model]);
}, 60_000);

it("waits after a limit on 6.2 when the backup lists neither Astra", async () => {
  const h = await chat("codex", {
    astra: true, picked: model, availableCodex: true, codexLimit: true, modelError: limit,
    codexModels: ["gpt-6.2-sol", PREVIOUS_CODEX_ASTRA.id], codexSlotModels: ["gpt-6.2-sol", "gpt-6-luna"],
  });
  await until(async () => {
    expect(requests(h.codex)).toEqual([PREVIOUS_CODEX_ASTRA.id]);
    expect((await h.current()).busy).toBeFalsy();
    expect(await h.wait()).not.toBe("dispatching");
  });
  expect(requests(h.codexSlot!.home)).toEqual([]);
  expect(await h.wait()).toBe("waiting");
}, 60_000);

it("returns to the bot's Astra on an unlisted backup after both versions refused on Main", async () => {
  const previous = PREVIOUS_CODEX_ASTRA.id;
  const h = await chat("codex", {
    astra: true, picked: model, availableCodex: true, codexLimit: true,
    codexModels: [model, previous], codexSlotModels: ["gpt-6.2-sol", "gpt-6-luna"],
    modelError: JSON.stringify({ message: astraRefusal, codexErrorInfo: "modelNotFound" }),
  });
  await until(async () => {
    expect((await h.rows()).filter(row => row.text === "done from fake codex")).toHaveLength(1);
    expect((await h.current()).busy).toBeFalsy();
  });
  expect(requests(h.codex)).toEqual([model, previous]);
  expect(requests(h.codexSlot!.home)).toEqual([model]);
}, 60_000);

it.each(["O1s", "O1s after restart", "O1c", "U6", "B5c with Claude ready"])("skips a backup listing neither Astra when 6.2 hits its limit (%s)", async scenario => {
  const old = scenario.startsWith("O1");
  const overloaded = scenario === "B5c with Claude ready";
  const claude = scenario === "O1c" || overloaded;
  const unlisted = ["gpt-6.2-sol", "gpt-6-luna"];
  const h = await chat("codex", {
    astra: true, codexLimit: true, pinned: !claude, rejectAstra: old,
    codexVersion: old ? "0.170.0" : "0.180.0", codexModels: old ? unlisted : ["gpt-6.2-sol", PREVIOUS_CODEX_ASTRA.id],
    codexSlotModels: unlisted,
    ...(overloaded ? { codexSlotError: JSON.stringify({ message: "Selected model is at capacity.", codexErrorInfo: "serverOverloaded" }) }
      : { codexSlotRefusal: astraRefusal }),
    ...(claude && { engines: ["deskCodex", "deskClaude"], errors: [] }),
    ...(scenario === "O1c" && { availableCodex: true, modelError: limit }),
  });
  const backup = h.codexSlot!.home;
  const answers = async () => (await h.rows()).filter(row => row.text && row.role === "bot" && !row.tool).map(row => row.text);
  await until(async () => {
    expect(requests(h.codex)).toEqual([...(old ? [model] : []), PREVIOUS_CODEX_ASTRA.id]);
    expect((await h.current()).busy).toBeFalsy();
    expect(await h.wait()).not.toBe("dispatching");
  });
  expect(requests(backup)).toEqual([]);
  if (claude) {
    expect(await answers()).toEqual(["hello from fake claude"]);
    expect(await h.wait()).toBe("finished");
    await h.say("next message");
    await until(async () => expect(await answers()).toEqual(["hello from fake claude", "hello from fake claude"]));
  } else {
    const reset = JSON.parse(read(h.plan)).secondary.resetsAt * 1000;
    const saved = () => JSON.parse(read(join(h.dir, "limit-waits.json"))).rows;
    expect(saved()).toMatchObject([{
      state: "waiting", selection: { instanceId: "deskCodex", model }, effectiveModel: PREVIOUS_CODEX_ASTRA.id,
      resetsAt: reset, nextCheckAt: reset + 30_000,
    }]);
    expect(await h.wait()).toBe("waiting");
    const restart = scenario !== "O1s";
    if (restart) await stop();
    h.usage(1);
    if (restart) await h.boot();
    h.advance();
    await until(async () => expect(await h.wait()).toBe("finished"));
    expect(await answers()).toEqual(["done from fake codex"]);
    expect(saved()).toEqual([]);
    expect((await h.rows()).filter(row => row.role === "user")).toHaveLength(1);
  }
  expect(requests(backup)).toEqual([]);
  expect((await h.rows()).filter(row => row.tool?.ok === false && !row.tool.usageWait)).toEqual([]);
}, 90_000);

const previous = PREVIOUS_CODEX_ASTRA.id;
const both = ["gpt-6.2-sol", model, previous];
const older = ["gpt-6.2-sol", previous];

const slotFailures = {
  B8x: { message: "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header", codexErrorInfo: "unauthorized" },
  B5x: { message: "Selected model is at capacity. Please try a different model.", codexErrorInfo: "serverOverloaded" },
};

it.each(["U9", "U7o", "U7ox", "U7g", "U8", "U8x", "B8x", "B5x"])("answers on the account's own 6.2 while OpenAI refuses it 6.3 (%s)", async scenario => {
  const failure = scenario === "B8x" || scenario === "B5x" ? slotFailures[scenario] : undefined;
  const noReport = scenario.startsWith("U8");
  const listsOlder = !!failure || scenario === "U9";
  const asked = listsOlder ? [previous] : [model, previous];
  const h = await chat("codex", {
    astra: true, codexModels: listsOlder ? older : both, codexListUnreadable: scenario === "U7ox" || scenario === "U8x", rejectAstra: true,
    spent: scenario.startsWith("U7o"), codexNoReport: noReport, codexLimit: listsOlder || scenario === "U7g",
    codexSlotModels: scenario === "U9" ? both : ["gpt-6.2-sol", "gpt-6-luna"], codexSlotSpent: scenario === "U9",
    codexSlotRefusal: scenario === "U7g" ? astraRefusal : undefined,
    ...(failure && { codexSlotList: "unreadable", codexSlotError: JSON.stringify(failure) }),
  });
  const answers = async () => (await h.rows()).filter(row => row.text === "done from fake codex");
  await until(async () => {
    expect(requests(h.codex)).toEqual(asked);
    expect((await h.current()).busy).toBeFalsy();
    expect(await h.wait()).not.toBe("dispatching");
    if (noReport) expect(await answers()).toHaveLength(1);
  });
  if (!noReport) {
    const reset = JSON.parse(read(h.plan)).secondary.resetsAt * 1000;
    expect((await h.rows()).filter(row => row.tool?.ok === false).map(row => row.tool)).toMatchObject([{
      name: expect.stringContaining("Plan spent"), usageWait: { state: "waiting", resumesAt: reset + 30_000 },
    }]);
    expect(await answers()).toHaveLength(0);
    h.usage(1);
    h.advance();
    await until(async () => expect(await h.wait()).toBe("finished"));
    expect(requests(h.codex)).toEqual([...asked, ...asked]);
  }
  expect(await answers()).toHaveLength(1);
  if (h.codexSlot) expect(requests(h.codexSlot.home)).toEqual([]);
  if (noReport) {
    await h.say("second message");
    await until(async () => expect(await answers()).toHaveLength(2));
    expect(requests(h.codex)).toEqual([...asked, previous]);
  }
}, 90_000);

it.each([["6.2", "B5x"], ["6.2", "B8x"], ["both", "B5x"], ["both", "B8x"], ["both", "no usage"]] as const)(
  "never leaves an account that can answer on 6.2 (lists %s, %s)", async (own, reason) => {
  const claude = reason === "no usage";
  const h = await chat("codex", {
    astra: true, codexModels: own === "both" ? both : older, rejectAstra: true, availableCodex: true, codexLimit: true, pinned: !claude,
    codexSlotModels: claude ? ["gpt-6.2-sol", "gpt-6-luna"] : both, codexNoReport: claude,
    ...(claude ? { engines: ["deskCodex", "deskClaude"], errors: [] } : { codexSlotError: JSON.stringify(slotFailures[reason]) }),
  });
  for (const count of [1, 2]) {
    if (count > 1) await h.say("next message");
    await until(async () => {
      expect((await h.rows()).filter(row => row.text && row.role === "bot" && !row.tool).map(row => row.text)).toEqual(Array(count).fill("done from fake codex"));
      expect((await h.current()).busy).toBeFalsy();
    });
  }
  expect(requests(h.codexSlot!.home)).toEqual([]);
  expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults?.deskCodex ?? "deskCodex").toBe("deskCodex");
}, 90_000);

it.each([
  ["both", both, [model, previous]],
  ["only 6.3", ["gpt-6.2-sol", model], [model, previous]],
  ["only 6.2", older, [previous]],
])("waits for Main again when the backup is refused what its own list names (%s)", async (_, listed, asked) => {
  const h = await chat("codex", {
    astra: true, codexModels: both, rejectAstra: true, codexLimit: true, codexSlotModels: listed,
    codexSlotError: JSON.stringify({ message: astraRefusal, codexErrorInfo: "modelNotFound" }),
  });
  const backup = h.codexSlot!.home;
  await until(async () => {
    expect(requests(backup)).toEqual(asked);
    expect((await h.current()).busy).toBeFalsy();
    expect(await h.wait()).not.toBe("dispatching");
  });
  const reset = JSON.parse(read(h.plan)).secondary.resetsAt * 1000;
  expect((await h.rows()).filter(row => row.tool?.ok === false).map(row => row.tool)).toMatchObject([{
    name: expect.stringContaining("Plan spent"), usageWait: { state: "waiting", resumesAt: reset + 30_000 },
  }]);
  expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults?.deskCodex ?? "deskCodex").toBe("deskCodex");
  h.usage(1);
  h.advance();
  await until(async () => expect(await h.wait()).toBe("finished"));
  expect((await h.rows()).filter(row => row.text === "done from fake codex")).toHaveLength(1);
  expect(requests(backup)).toEqual(asked);
}, 90_000);

it.each([
  ["only 6.3", ["gpt-6.2-sol", model], undefined], ["neither", ["gpt-6.2-sol", "gpt-6-luna"], undefined], ["unread", both, "unreadable"],
] as const)("moves back to an account that just answered on 6.2 (%s)", async (_, listed, codexSlotList) => {
  const h = await chat("codex", {
    astra: true, codexModels: both, rejectAstra: true, availableCodex: true, codexLimit: true,
    codexSlotModels: [...listed], codexSlotList, codexSlotRefusal: astraRefusal,
  });
  const backup = h.codexSlot!;
  const answers = async (count: number) => until(async () => {
    expect((await h.rows()).filter(row => row.text === "done from fake codex")).toHaveLength(count);
    expect((await h.current()).busy).toBeFalsy();
  });
  await answers(1);
  await h.useMain(backup.id);
  await h.say("second message");
  await answers(2);
  expect(requests(backup.home)).toEqual([model, previous]);
  await h.useMain("deskCodex");
  writeFileSync(h.plan + ".error", limit);
  await h.say("third message");
  await answers(3);
  expect(requests(backup.home)).toEqual([model, previous, previous]);
}, 60_000);

it.each([model, previous, "Claude"])("goes on with a ready %s once 6.2 is spent on the account that refused 6.3", async choice => {
  const claude = choice === "Claude";
  const h = await chat("codex", {
    astra: true, codexModels: both, rejectAstra: true, codexLimit: true, pinned: !claude,
    codexSlotModels: ["gpt-6.2-sol", claude ? "gpt-6-luna" : choice],
    ...(claude && { engines: ["deskCodex", "deskClaude"], errors: [] }),
  });
  await until(async () => {
    expect((await h.rows()).filter(row => row.text && row.role === "bot" && !row.tool).map(row => row.text))
      .toEqual([claude ? "hello from fake claude" : "done from fake codex"]);
    expect((await h.current()).busy).toBeFalsy();
  });
  expect(requests(h.codex)).toEqual([model, previous]);
  expect(requests(h.codexSlot!.home)).toEqual(claude ? [] : [choice]);
  expect(await h.wait()).toBe("finished");
}, 60_000);

it.each(["none", model, previous])("reports the 6.2 limit to a group unless a listed backup has room (%s)", async choice => {
  const h = await chat("codex", {
    astra: true, codexModels: both, rejectAstra: true, availableCodex: true,
    ...(choice !== "none" && { codexLimit: true, codexSlotModels: ["gpt-6.2-sol", choice] }),
  });
  await until(async () => {
    expect((await h.rows()).some(row => row.text === "done from fake codex")).toBe(true);
    expect((await h.current()).busy).toBeFalsy();
  });
  expect(requests(h.codex)).toEqual([model, previous]);
  const backup = h.codexSlot?.home;
  const before = backup ? requests(backup).length : 0;
  const botId = (await h.current()).id;
  const { group } = z.object({ group: z.object({ id: z.string(), threadId: z.string() }) }).parse(await h.api("groups", "POST", {
    name: "Review", memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } },
  }));
  h.usage(100);
  const from = requests(h.codex).length;
  await h.api("groups/" + group.id + "/messages", "POST", { text: "@Fixture count the crates" });
  await until(async () => {
    const { messages } = z.object({ messages: z.array(messageSchema) }).parse(await h.api("threads/" + group.threadId + "/messages"));
    if (backup) expect(messages.filter(row => row.text === "done from fake codex")).toHaveLength(1);
    else expect(messages.some(row => row.tool?.name.includes("Plan spent"))).toBe(true);
  });
  expect(requests(h.codex).slice(from)).toEqual([previous]);
  if (backup) expect(requests(backup).slice(before)).toEqual([choice]);
}, 60_000);

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";

import { CODEX_ASTRA_FALLBACK } from "../shared/codex-astra.ts";
import { CODEX_ASTRA, PREVIOUS_CODEX_ASTRA } from "../shared/replaced-models.ts";
import { chat, marker, read, until } from "./testing/limit-wait-chat.ts";
import { astraRefusal } from "./testing/plan-failures.ts";

const current = CODEX_ASTRA.id;
const previous = PREVIOUS_CODEX_ASTRA.id;
const wrapped = JSON.stringify({ detail: astraRefusal });

const pages = (models: string[]) => JSON.stringify([{ nextCursor: null, data: models.map((id, i) => ({ id, displayName: id, isDefault: !i })) }]);
const offers = async (h: Awaited<ReturnType<typeof chat>>, model: string) => {
  const { instances } = z.object({ instances: z.array(z.object({ instanceId: z.string(), models: z.object({ options: z.array(z.object({ id: z.string() })) }) })) }).parse(await h.api("instances"));
  return instances.some(row => row.instanceId === "deskCodex" && row.models.options.some(option => option.id === model));
};

it("checks for 6.3 again without reopening a list that named only 6.2", async () => {
  const h = await chat("codex", { astra: true, picked: current, codexModels: ["gpt-6.2-sol", previous] });
  const answered = (count: number) => until(async () => {
    expect((await h.rows()).filter(row => row.text === "done from fake codex")).toHaveLength(count);
    expect((await h.current()).busy).toBeFalsy();
  });
  await answered(1);
  const fixture = join(h.codex, "fixture.json");
  const list = join(h.codex, "list-now");
  const set = (values: object) => writeFileSync(fixture, JSON.stringify({ ...JSON.parse(read(fixture)), ...values }));
  set({ FAKE_CODEX_MODE: "resume" });
  for (const [i, minutes] of [14, 16, 17, 40].entries()) {
    if (minutes === 16) {
      writeFileSync(join(h.codex, "reject"), "");
      set({ FAKE_CODEX_MODEL_PAGES: pages(["gpt-6.2-sol", current, previous]), FAKE_CODEX_MODELS_AFTER: list });
    }
    h.advance(minutes * 60_000);
    await h.say("after " + minutes);
    await answered(i + 2);
    if (minutes === 16) {
      writeFileSync(list, "");
      await until(async () => expect(await offers(h, current)).toBe(true));
    }
  }
  const requests = read(join(h.codex, "requests")).trim().split("\n").map(line => JSON.parse(line));
  expect(requests.map(request => request.model)).toEqual([previous, previous, previous, current, current]);
  expect(JSON.stringify(requests[3])).toContain("after 14");
  expect(JSON.stringify(requests[4])).not.toContain("after 14");
}, 60_000);

it("a chat on an account whose list names only 6.2 stays in its session for an hour of messages", async () => {
  const h = await chat("codex", { astra: true, picked: current, codexModels: ["gpt-6.2-sol", previous], rejectAstra: true });
  const answered = (count: number) => until(async () => {
    expect((await h.rows()).filter(row => row.text === "done from fake codex")).toHaveLength(count);
    expect((await h.current()).busy).toBeFalsy();
  });
  await answered(1);
  const fixture = join(h.codex, "fixture.json");
  // A real Codex opens a saved session again.
  writeFileSync(fixture, JSON.stringify({ ...JSON.parse(read(fixture)), FAKE_CODEX_MODE: "resume" }));
  let n = 1;
  for (const minutes of [2, 16, 18, 34, 36, 52]) {
    h.advance(minutes * 60_000);
    await h.say(`message ${++n}`);
    await answered(n);
  }
  const requests = read(join(h.codex, "requests")).trim().split("\n").map(line => JSON.parse(line));
  const told = requests.map(request => ({ model: request.model, whole: JSON.stringify(request).includes(marker) || "history" in request }));
  // Every message goes to 6.2, and only the first request tells the chat.
  expect(told.map(({ model, whole }) => [model, whole])).toEqual([[previous, true], ...Array(6).fill([previous, false])]);
}, 90_000);

it.each<[string, Parameters<typeof chat>[1]]>([
  ["a ChatGPT plan", {}],
  ["an own OpenAI key", { key: true }],
  ["a reserved account", { reserved: "codex:fixture@example.test" }],
  ["an unread list", { codexListUnreadable: true }],
  ["wrapped words", { rejectAstra: wrapped }],
  ["words behind a status", { rejectAstra: "unexpected status 400 Bad Request: " + wrapped }],
  ["other words", { rejectAstra: "The model 'gpt-6.3-astra' does not exist or you do not have access to it." }],
  ["a list without 6.3", { codexModels: ["gpt-6.2-sol", previous] }],
])("answers every message on the account's 6.2 in one session while OpenAI holds 6.3 back (%s)", async (_, options) => {
  const h = await chat("codex", { astra: true, codexModels: ["gpt-6.2-sol", current, previous], rejectAstra: true, ...options });
  const answered = (count: number) => until(async () => {
    const rows = await h.rows();
    expect(rows.filter(row => row.text === "done from fake codex")).toHaveLength(count);
    expect(rows.flatMap(row => row.tool ?? [])).toMatchObject([{ name: CODEX_ASTRA_FALLBACK, ok: true }]);
    expect(rows.findIndex(row => row.tool)).toBeLessThan(rows.findIndex(row => row.text === "done from fake codex"));
    expect((await h.current()).busy).toBeFalsy();
  });
  await answered(1);
  await h.say("second message");
  await answered(2);
  const requests = read(join(h.codex, "requests")).trim().split("\n").map(line => JSON.parse(line));
  expect(requests.map(request => request.model)).toEqual([...(options?.codexModels ? [] : [current]), previous, previous]);
  // Only the new words. A new session would be told the whole chat again.
  expect(requests.at(-1)).not.toHaveProperty("history");
  expect(requests.at(-1).text).toContain("second message");
  expect(requests.at(-1).text).not.toContain(marker);
}, 60_000);

// One chat over a day: the model each message went to, the sessions opened and how often the whole chat was sent.
it.each<[string, Parameters<typeof chat>[1], boolean, string[], number]>([
  ["names 6.3", { codexModels: ["gpt-6.2-sol", current, previous], rejectAstra: false, availableCodex: true }, false,
    [current, current, current, current, current, current], 1],
  ["lacks 6.3", { codexModels: ["gpt-6.2-sol", previous], rejectAstra: true }, false,
    [previous, previous, previous, previous, previous, previous], 1],
  ["gets 6.3 at noon", { codexModels: ["gpt-6.2-sol", previous], rejectAstra: true }, true,
    [previous, previous, previous, previous, current, current], 2],
  // The list promises 6.3, so only a message can tell when the refusals end.
  ["names 6.3 but is refused", { codexModels: ["gpt-6.2-sol", current, previous], rejectAstra: true }, false,
    [current, previous, previous, previous, current, previous, previous, current, previous], 6],
])("a day of one chat on an account whose list %s", async (_, options, noon, models, opened) => {
  const h = await chat("codex", { astra: true, picked: current, ...options });
  const answered = (count: number) => until(async () => {
    expect((await h.rows()).filter(row => row.text === "done from fake codex")).toHaveLength(count);
    expect((await h.current()).busy).toBeFalsy();
  });
  await answered(1);
  const fixture = join(h.codex, "fixture.json");
  const list = join(h.codex, "list-now");
  const set = (values: object) => writeFileSync(fixture, JSON.stringify({ ...JSON.parse(read(fixture)), ...values }));
  set({ FAKE_CODEX_MODE: "resume" });
  for (const [i, minutes] of [5, 10, 240, 245, 480].entries()) {
    const listed = noon && minutes === 240;
    if (listed) {
      writeFileSync(join(h.codex, "reject"), "");
      set({ FAKE_CODEX_MODEL_PAGES: pages(["gpt-6.2-sol", current, previous]), FAKE_CODEX_MODELS_AFTER: list });
    }
    h.advance(minutes * 60_000);
    await h.say("after " + minutes);
    await answered(i + 2);
    if (listed) {
      writeFileSync(list, "");
      await until(async () => expect(await offers(h, current)).toBe(true));
    }
  }
  const requests = read(join(h.codex, "requests")).trim().split("\n").map(line => JSON.parse(line));
  expect(requests.map(request => request.model)).toEqual(models);
  expect(requests.filter(request => request.opened)).toHaveLength(opened);
  expect(requests.filter(request => JSON.stringify(request).includes(marker))).toHaveLength(opened);
}, 90_000);

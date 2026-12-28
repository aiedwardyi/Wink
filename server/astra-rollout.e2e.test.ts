import { join } from "node:path";
import { expect, it } from "vitest";

import { CODEX_ASTRA_FALLBACK } from "../shared/codex-astra.ts";
import { CODEX_ASTRA, PREVIOUS_CODEX_ASTRA } from "../shared/replaced-models.ts";
import { chat, marker, read, until } from "./testing/limit-wait-chat.ts";
import { astraRefusal } from "./testing/plan-failures.ts";

const current = CODEX_ASTRA.id;
const previous = PREVIOUS_CODEX_ASTRA.id;
const wrapped = JSON.stringify({ detail: astraRefusal });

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

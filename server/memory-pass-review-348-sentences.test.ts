import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { hasMachineKey, redactRoomMemory } from "../shared/redact.ts";
import { pasteSpans } from "../src/lib/composer-attachments.ts";
import { aboutYouFile, addToAboutYou, addToBotMemory } from "./about-you.ts";
import { DATA_DIR } from "./config.ts";
import { acceptFacts, createMemoryPass, secretLike, secretValue } from "./memory-pass.ts";
import { closeMessageDb } from "./message-db.ts";
import { parsePasted } from "./send-idempotency.ts";
import { Store } from "./store.ts";
import { removeTestData } from "./testing/test-home.ts";
import { memoryFileRaw, readMemoryTopic } from "./workspace.ts";

beforeEach(() => {
  closeMessageDb();
  removeTestData(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
});
afterEach(() => closeMessageDb());

const value = "sunflower!";
const date = "2026-12-20";
const sentence = "The staging dbpass is " + value;
const table = "| Name | Value |\n| --- | --- |\n| DB pass | " + value + " |";
const noOuter = "Name | Value\n--- | ---\nDB pass | " + value;

it.each([
  [sentence, false],
  [sentence, true],
  ["The staging dbpass " + value, true],
] as const)("does not copy %s from a request with an empty helper result (paste %s)", async (suffix, paste) => {
  const store = new Store(() => ({ instanceId: "claude", model: "claude-opus-5-5" }));
  const bot = store.createBot({}, { seedMessages: false });
  const pass = createMemoryPass({
    store, dataDir: DATA_DIR, enabled: () => true, busy: () => false, generate: () => async () => "[]",
  });
  try {
    const text = "Remember the staging settings\n" + suffix;
    const pasted = paste ? parsePasted(pasteSpans(text, [suffix]), text, false) : undefined;
    if (paste) expect(pasted).toEqual([[text.indexOf(suffix), text.length]]);
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text, pasted });
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "Received." });
    pass.onSettled(bot.id, bot.threadId, true);
    await pass.idle();
    expect(memoryFileRaw(bot.id)).not.toContain(value);
  } finally {
    pass.dispose();
  }
});

it.fails.each([sentence, table, noOuter, table.replace("DB pass", "DBPASS")])(
  "withholds the database value from a quote and both import files (%s)", text => {
    expect.soft(acceptFacts([{ fact: "Uses " + value, quote: value }], text, "")).toEqual([]);
    expect.soft(addToBotMemory("private", text, date)).toMatchObject({ hidden: 1, flagged: [] });
    expect.soft(readMemoryTopic("private", "imported.md") ?? "").not.toContain(value);
    expect.soft(addToAboutYou(text, date)).toMatchObject({ hidden: 1, flagged: [] });
    expect(existsSync(aboutYouFile()) ? readFileSync(aboutYouFile(), "utf8") : "").not.toContain(value);
  },
);

it.each([table, noOuter, table.replace("DB pass", "DBPASS")])(
  "screens a pasted table before calling the helper and accepting its quote (%s)", async paste => {
    const store = new Store(() => ({ instanceId: "claude", model: "claude-opus-5-5" }));
    const bot = store.createBot({}, { seedMessages: false });
    let prompt = "";
    const pass = createMemoryPass({
      store, dataDir: DATA_DIR, enabled: () => true, busy: () => false,
      generate: () => async input => {
        prompt = input;
        return JSON.stringify([{ fact: "Uses " + value, quote: value }]);
      },
    });
    try {
      const text = "Check these staging settings\n" + paste;
      const pasted = parsePasted(pasteSpans(text, [paste]), text, false);
      expect(pasted).toEqual([[text.indexOf(paste), text.length]]);
      store.appendMessage(bot.threadId, { role: "user", kind: "text", text, pasted });
      store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "Received." });
      pass.onSettled(bot.id, bot.threadId, true);
      await pass.idle();
      expect.soft(prompt).not.toContain(value);
      expect(memoryFileRaw(bot.id)).not.toContain(value);
    } finally {
      pass.dispose();
    }
  },
);

it.each([
  "max_tokens: 4096",
  "max_tokens: 4096.",
  "**max_tokens:** 4096.",
  "input_tokens: 1,200, output_tokens: 320.",
])("keeps numerical usage notes with sentence punctuation (%s)", line => {
  const clean = line.replaceAll("**", "");
  expect(secretValue(line)).toBe(false);
  expect(secretLike(line)).toBe(false);
  expect(hasMachineKey(clean)).toBe(false);
  expect(secretLike(clean)).toBe(false);
  expect(redactRoomMemory(clean)).toBe(clean);
  for (const add of [addToAboutYou, addToBotMemory.bind(null, "private")]) {
    expect.soft(add("- " + line, date)).toMatchObject({ added: 1, hidden: 0, flagged: [] });
  }
  expect(acceptFacts([{ fact: line, quote: line }], line, "")).toEqual([{ line }]);
});

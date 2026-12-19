import { mkdirSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { createMemoryPass, type NoteGenerator } from "./memory-pass.ts";
import { closeMessageDb } from "./message-db.ts";
import { Store } from "./store.ts";
import { removeTestData } from "./testing/test-home.ts";
import { memoryFileRaw, memorySystemPrompt } from "./workspace.ts";

const OLD = "I use the cobalt ferry depot.";
const EDITED = "The ferry paragraph was sample data. Leave my depot unassigned.";
const FACT = "Uses the cobalt ferry depot";

describe("auto notes read only the active branch", () => {
  beforeEach(() => {
    closeMessageDb();
    removeTestData(DATA_DIR);
    mkdirSync(DATA_DIR, { recursive: true });
  });

  const chat = (onPrompt: (prompt: string) => void = () => {}) => {
    const store = new Store(() => ({ instanceId: "claude", model: "claude-opus-5-5" }));
    const bot = store.createBot({}, { seedMessages: false });
    const generate: NoteGenerator = async (prompt) => {
      onPrompt(prompt);
      return JSON.stringify(prompt.includes(OLD) ? [{ fact: FACT, quote: OLD }] : []);
    };
    const pass = createMemoryPass({ store, dataDir: DATA_DIR, generate: () => generate, enabled: (id) => id === bot.id, busy: () => false });
    const say = (text: string) => {
      const row = store.appendMessage(bot.threadId, { role: "user", kind: "text", text });
      store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "Received." });
      return row;
    };
    const settle = async () => {
      pass.onSettled(bot.id, bot.threadId, true);
      await pass.idle();
    };
    return { store, bot, pass, say, settle };
  };

  it("never notes a message edited out before the pass", async () => {
    const prompts: string[] = [];
    const { store, bot, pass, say, settle } = chat((prompt) => prompts.push(prompt));
    const sent = say(OLD);
    store.branchMessage(bot.threadId, sent.id, EDITED);
    await settle();
    pass.dispose();
    expect(prompts.join("\n")).not.toContain(OLD);
    expect(memoryFileRaw(bot.id)).not.toContain(FACT);
    expect(memorySystemPrompt(bot.id)).not.toContain(FACT);
  });

  it("drops a note whose only row is edited out while the pass runs", async () => {
    let edit: (() => void) | undefined;
    const { store, bot, pass, say, settle } = chat(() => {
      edit?.();
      edit = undefined;
    });
    const sent = say(OLD);
    edit = () => store.branchMessage(bot.threadId, sent.id, EDITED);
    await settle();
    pass.dispose();
    expect(store.activePath(bot.threadId).some((row) => row.text === OLD)).toBe(false);
    expect(memoryFileRaw(bot.id)).not.toContain(FACT);
  });

  it("drops an explicit request edited out while the helper returns no facts", async () => {
    const request = "remember that the ferry runs on Fridays";
    const { store, bot, pass, say, settle } = chat(() => store.branchMessage(bot.threadId, sent.id, EDITED));
    const sent = say(request);
    await settle();
    pass.dispose();
    expect(memoryFileRaw(bot.id)).not.toContain(request);
  });

  it("keeps a note an earlier row on the branch also says", async () => {
    let edit: (() => void) | undefined;
    const { store, bot, pass, say, settle } = chat(() => {
      edit?.();
      edit = undefined;
    });
    say(OLD);
    const sent = say(`${OLD} We ship on Fridays.`);
    edit = () => store.branchMessage(bot.threadId, sent.id, EDITED);
    await settle();
    pass.dispose();
    expect(memoryFileRaw(bot.id)).toContain(FACT);
  });
});

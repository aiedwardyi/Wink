import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { expect, it, vi } from "vitest";

import { appMakerId, makeLine } from "../shared/app-maker.ts";
import type { Message } from "./store.ts";
import { boot, end, home, prompts, seed, settled } from "./testing/start-recovery.ts";
import { workspaceDir } from "./workspace.ts";

it("lies in the bot's own folder with the pick, and is the page the names go to after a restart", async () => {
  mkdirSync(join(home, "Desktop"), { recursive: true });
  const { id, threadId } = seed((store) => {
    const bot = store.createBot({ name: "Nova" }, { seedMessages: false });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: makeLine.en, sendId: appMakerId() });
    store.appendMessage(bot.threadId, { role: "bot", kind: "options", card: { title: "Your bot has a question", subtitle: "Which one?", options: ["A universe", "Daily checklist", "Color palette"], askUser: true, staysOpen: true } });
    return bot;
  });
  const folder = workspaceDir(id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "universe.html"), "their own page");
  let app = await boot(undefined, "health", { OMB_DESKTOP_DIR: join(home, "Desktop") });
  const rows = async (): Promise<Message[]> => (await app.find(id)).messages;
  const turn = async (text: string, extra = {}) => {
    const before = prompts().length;
    await app.call("POST", `bots/${id}/messages`, { threadId, text, ...extra });
    await vi.waitFor(() => expect(prompts()).toHaveLength(before + 1), { timeout: 30_000 });
    await settled(app, id);
    return prompts()[before]!;
  };
  const pages = () => readdirSync(folder).filter((name) => name.endsWith(".html")).sort();

  const receipt = await app.call("POST", `bots/${id}/messages`, { threadId, text: "A universe", cardId: (await rows())[1]!.id });
  expect(receipt).toMatchObject({ status: 202 });
  const [pick, link, asked] = (await rows()).slice(-3);
  const path = /\(<([^>]+)>\)/.exec(link!.text!)![1]!;
  expect([pick!.text, link!.text, asked!.card!.subtitle]).toEqual(["A universe", `Your universe is ready. Press the light: [My universe](<${path}>)`, "Who should be a star in it?"]);
  expect(Math.round(statSync(path).mtimeMs)).toBeGreaterThanOrEqual(pick!.at);
  expect(prompts()).toEqual([]);
  expect(pages()).toEqual([basename(path), "universe.html"].sort());
  expect(readFileSync(join(folder, "universe.html"), "utf8")).toBe("their own page");

  await end.closed();
  app = await boot(undefined, "health", { OMB_DESKTOP_DIR: join(home, "Desktop") });
  const who = (await rows()).findLast((row) => row.kind === "options")!;
  const names = await turn("me, my dog Max and grandma", { cardId: who.id });
  expect(names).toContain(`(<${path}>)`);
  expect(names).toContain("first 40 lines");
  expect(pages()).toEqual([basename(path), "universe.html"].sort());
  expect(await turn("Thanks, and now a poem")).not.toContain("They picked the universe");
  expect(JSON.stringify(await rows())).not.toContain("They picked the universe");
}, 180_000);

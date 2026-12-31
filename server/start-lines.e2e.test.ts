import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { appMakerId, fetchFileId, fetchLine, makeLine, startQuestions } from "../shared/app-maker.ts";
import type { Message, Store } from "./store.ts";
import { boot, home, prompts, seed, settled } from "./testing/start-recovery.ts";

const desktop = join(home, "Desktop");

async function chat(before: (store: Store, threadId: string) => void = () => {}) {
  mkdirSync(desktop, { recursive: true });
  writeFileSync(join(desktop, "winter-menu.pdf"), "");
  const { id, threadId } = seed((store) => {
    const bot = store.createBot({ name: "Nova" }, { seedMessages: false });
    before(store, bot.threadId);
    return bot;
  });
  const app = await boot(undefined, "health", { OMB_DESKTOP_DIR: desktop });
  const rows = async (): Promise<Message[]> => (await app.find(id)).messages;
  const send = (text: string, extra = {}) => app.call("POST", `bots/${id}/messages`, { threadId, text, ...extra });
  /** What the bot read. */
  const turn = async (text: string, extra = {}) => {
    const before = prompts().length;
    await send(text, extra);
    await vi.waitFor(() => expect(prompts()).toHaveLength(before + 1), { timeout: 30_000 });
    await settled(app, id);
    return prompts()[before]!;
  };
  return { rows, send, turn };
}

it("tells the file names to the turn of the press alone and leaves them out of the chat", async () => {
  const { rows, turn } = await chat();
  expect(await turn(makeLine.en, { sendId: appMakerId() })).toContain('<wink-desktop>["winter-menu.pdf"]');
  const said = await rows();
  expect(said[0]).toMatchObject({ role: "user", text: makeLine.en });
  expect(said.filter((row) => row.kind === "options")).toEqual([]);
  const next = await turn("And now a poem", { sendId: "send-own-line-0001" });
  expect(next).toContain("And now a poem");
  expect(next).not.toMatch(/winter-menu|wink-desktop/);
  expect(JSON.stringify(await rows())).not.toMatch(/winter-menu|stands for/);
}, 120_000);

it("answers the names question a chat of 1.0.367 still holds", async () => {
  const { note, options } = startQuestions.en.names;
  const { rows, turn } = await chat((store, threadId) => {
    store.appendMessage(threadId, { role: "user", kind: "text", text: makeLine.en, sendId: appMakerId() });
    store.appendMessage(threadId, { role: "bot", kind: "options", card: { title: "Your bot has a question", subtitle: `May I look at your file names?\n${note}`, options, askUser: true, staysOpen: true } });
  });
  expect(await turn(options[0]!, { cardId: (await rows())[1]!.id })).toContain('<wink-desktop>["winter-menu.pdf"]');
}, 120_000);

it("offers the newest files on the desktop and has the picked one sent", async () => {
  const { rows, send, turn } = await chat();
  await send(fetchLine.en, { sendId: fetchFileId() });
  const asked = (await rows()).at(-1);
  expect(asked).toMatchObject({ kind: "options", card: { options: ["winter-menu.pdf"] } });
  expect(await turn("winter-menu.pdf", { cardId: asked!.id })).toContain(JSON.stringify([join(desktop, "winter-menu.pdf")]));
}, 120_000);

it("starts in a chat this AI has already spoken in", async () => {
  const { rows, turn } = await chat();
  await turn("Hello there");
  expect(await turn(makeLine.en, { sendId: appMakerId() })).toContain('<wink-desktop>["winter-menu.pdf"]');
  expect((await rows()).filter((row) => row.tool?.name.startsWith("error"))).toEqual([]);
}, 120_000);

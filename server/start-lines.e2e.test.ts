import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { appMakerId, fetchFileId, fetchLine, makeLine, startQuestions } from "../shared/app-maker.ts";
import type { Message } from "./store.ts";
import { boot, home, prompts, seed, settled } from "./testing/start-recovery.ts";

const desktop = join(home, "Desktop");

async function chat() {
  mkdirSync(desktop, { recursive: true });
  writeFileSync(join(desktop, "winter-menu.pdf"), "");
  const { id, threadId } = seed((store) => store.createBot({ name: "Nova" }, { seedMessages: false }));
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

it("asks about the file names first, tells them to one turn and leaves them out of the chat", async () => {
  const { rows, send, turn } = await chat();
  const names = startQuestions.en.names;
  expect((await send(makeLine.en, { sendId: appMakerId() })).body).toMatchObject({ ok: true, idle: true });
  const [said, asked] = await rows();
  expect(said).toMatchObject({ role: "user", text: makeLine.en });
  expect(asked).toMatchObject({ kind: "options", card: { options: names.options, askUser: true } });
  expect(prompts()).toEqual([]);

  expect(await turn(names.options[0]!, { cardId: asked!.id })).toContain('<wink-desktop>["winter-menu.pdf"]');
  const next = await turn("And now a poem", { sendId: "send-own-line-0001" });
  expect(next).toContain("And now a poem");
  expect(next).not.toMatch(/winter-menu|wink-desktop/);
  expect(JSON.stringify(await rows())).not.toMatch(/winter-menu|stands for/);
}, 120_000);

it("offers the newest files on the desktop and has the picked one sent", async () => {
  const { rows, send, turn } = await chat();
  await send(fetchLine.en, { sendId: fetchFileId() });
  const asked = (await rows()).at(-1);
  expect(asked).toMatchObject({ kind: "options", card: { options: ["winter-menu.pdf"] } });
  expect(await turn("winter-menu.pdf", { cardId: asked!.id })).toContain(JSON.stringify([join(desktop, "winter-menu.pdf")]));
}, 120_000);

import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import type { Message } from "./store.ts";
import { answers, api, held, home, hostSays, idle, lead, letGo, newGroup, nova, prompts, teammate, until } from "./testing/report-wake-host.ts";

it("answers a line a group member took in a turn another bot started", async () => {
  const group = await newGroup("Mix");
  await api(`bots/${lead.id}`, "PATCH", { modelSelection: { instanceId: "scripted", model: "claude-fake" } });
  teammate(group, "Petra", true);
  const robin = teammate(group, "Robin");
  const bot = await nova(group, "Petra");
  answers("");
  await bot("@Lead check the files hold:band", await robin("@Nova have Lead check the files"));
  const job = await held("band");
  const question = "@Lead check the duet too hold:chorus";
  await hostSays(group, question);
  const rows = async (): Promise<Message[]> => (await api(`threads/${group.threadId}/messages`)).messages;
  const input = (await rows()).find(row => row.text === question);
  expect(input?.steered).toBe(true);
  writeFileSync(join(home, "holds", "band.read"), "");
  letGo(job);
  const answer = join(home, "holds", "chorus");
  await until(() => expect(existsSync(answer + ".argv")).toBe(true));
  answers("The left take.");
  writeFileSync(answer, "");
  await idle();
  const chat = await rows();
  expect(chat.filter(row => row.text === question)).toHaveLength(1);
  expect(chat.filter(row => row.text === "The left take." && row.from?.botId === lead.id)).toHaveLength(1);
  expect(prompts().filter(text => text.includes("got no visible answer."))).toHaveLength(1);
});

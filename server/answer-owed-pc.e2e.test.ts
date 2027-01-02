import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";

import type { Message } from "./store.ts";
import { harnessFetch, spawnHarness, stopHarness } from "./testing/harness-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { answers, api, dir, home, idle, inApp, lead, mate, prompts, rebootWith, side, until } from "./testing/report-wake-host.ts";
import { createFixtureHome, removeTestData } from "./testing/test-home.ts";

it("sends only from the PC that read the line, including a restart and a late sync", async () => {
  const other = createFixtureHome("second-pc-");
  const data = join(other, ".orbit");
  mkdirSync(data, { recursive: true });
  const port = await freePortBlock([0, 1]);
  const url = "http://127.0.0.1:" + port + "/api/";
  const reply = "Use the left take.";
  answers(reply);
  for (const bot of [mate, side]) await api(`bots/${bot.id}`, "PATCH", { modelSelection: { instanceId: "scripted", model: "claude-fake" } });
  const config = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
  for (const instance of Object.values<any>(config.instances)) instance.environment.FAKE_CLAUDE_PROMPT_LOG = join(other, "prompts");
  writeFileSync(join(data, "config.json"), JSON.stringify(config));
  copyFileSync(join(dir, "bots.json"), join(data, "bots.json"));
  const entry = join(other, "start.mjs");
  copyFileSync(join(home, "start.mjs"), entry);
  const child = spawnHarness(process.execPath, [entry], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: { ...process.env, HOME: other, USERPROFILE: other, OMB_DATA_DIR: data, OMB_USER_DATA: join(other, "user-data"), OMB_PORT: String(port) },
  });
  let output = "";
  child.stdout!.on("data", text => output += text);
  child.stderr!.on("data", text => output += text);
  const remote = async (path: string) => (await harnessFetch(url + path)).json();
  const chat = z.object({ messages: z.array(z.looseObject({ id: z.string(), text: z.string().optional() })) });
  let seq = 0;
  const copy = (threadId: string, append: Message) => new Promise<void>((resolve, reject) => {
    const call = ++seq;
    const receive = (m: any) => {
      if (m?.call !== call) return;
      child.off("message", receive);
      if (m.error) reject(Error(m.error)); else resolve();
    };
    child.on("message", receive);
    child.send({ call, chat: { threadId, append } });
  });
  try {
    await until(() => expect(output.slice(-2000)).toContain("wink server on http:"), 60_000);
    expect(await remote("bots?messages=0")).toMatchObject({ bots: expect.arrayContaining([expect.objectContaining({ id: mate.id })]) });
    const rows = (threadId: string) => "threads/" + threadId + "/messages";
    for (const bot of [lead, mate, side]) {
      const { threadId } = bot;
      const text = "Which take for " + bot.id + "?";
      const id = await inApp({ chat: { threadId, append: { role: "user", kind: "text", text, steered: true, takenBy: bot.id } } });
      const line = (await api(rows(threadId))).messages.find((row: Message) => row.id === id);
      expect(line.takenBy).toBeUndefined();
      await copy(threadId, line);
      if (bot === lead) continue;
      await inApp({ chat: { threadId, settle: bot.id, id } });
      if (bot === side) {
        const late: Message = { id: "late", role: "bot", kind: "text", replyToId: id, text: "Already answered.", at: Date.now() };
        await copy(threadId, late);
        const synced = chat.parse(await remote(rows(threadId))).messages.find(row => row.id === "late")!;
        expect(synced).toMatchObject(late);
        await inApp({ chat: { threadId, append: synced } });
      }
    }
    await rebootWith(() => {});
    await until(() => expect(prompts().some(text => text.includes("got no visible answer."))).toBe(true));
    await idle();
    const answersHere = prompts().filter(text => text.includes("got no visible answer."));
    expect(answersHere).toHaveLength(1);
    expect(answersHere[0]).toContain("Which take for " + mate.id);
    const answer = (await api(rows(mate.threadId))).messages.find((row: Message) => row.text === reply);
    expect(answer).toBeDefined();
    await copy(mate.threadId, answer);
    expect(chat.parse(await remote(rows(mate.threadId))).messages.filter(row => row.text === reply)).toHaveLength(1);
    await rebootWith(() => {});
    await idle();
    expect(prompts().filter(text => text.includes("got no visible answer."))).toHaveLength(1);
    expect(existsSync(join(other, "prompts")) ? readFileSync(join(other, "prompts"), "utf8") : "").not.toContain("got no visible answer.");
  } finally {
    await stopHarness(child);
    removeTestData(other);
  }
});

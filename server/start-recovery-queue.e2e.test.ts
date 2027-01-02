import { readFileSync, writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";

import { waitForExit } from "./testing/cleanup.ts";
import { boot, child, end, listed, offered, on, prompts, seed, settled, turnLog } from "./testing/start-recovery.ts";

it.each((["closed", "killed"] as const).flatMap((how) => [
  { how, ends: 1, back: false }, { how, ends: 1, back: true }, { how, ends: 2, back: false }, { how, ends: 2, back: true },
]))("a second line in a bot's chat is answered once after Wink is $how $ends times, the first taken back: $back", async ({ how, ends, back }) => {
  const { id, threadId } = seed((store) => store.createBot({ name: "Blue" }, { seedMessages: false }));
  let app = await boot();
  const sendIds = [0, 1].map((n) => `send-pair-${how}-${ends}-${back}-${n}`);
  for (const [n, text] of ["Make a list", "Paint it red"].entries()) {
    expect((await app.call("POST", `bots/${id}/messages`, { threadId, sendId: sendIds[n], text })).status).toBe(202);
  }
  if (back) expect((await app.call("DELETE", `bots/${id}/queue/${sendIds[0]}`)).body.cancelled).toBe(true);
  await end[how]();
  app = await boot();
  if (ends === 2) {
    // the waiting line starts by itself and gets no further than its engine
    await vi.waitFor(async () => expect(await app.asked(id)).toEqual(["Make a list", "Paint it red"]), { timeout: 30_000, interval: 50 });
    await end[how]();
    app = await boot();
  }

  for (const name of ["codex", "slower"]) writeFileSync(listed(name), "");
  if (ends === 2) expect((await app.call("POST", `bots/${id}/tasks/${threadId}/resume`, {})).status).toBe(202);
  await vi.waitFor(async () => {
    expect(await app.answers(id)).toBe(1);
    expect(offered(await app.record(id))).toBe(false);
  }, { timeout: 60_000, interval: 100 });
  expect(await app.asked(id)).toEqual(["Make a list", "Paint it red"]);
  expect(prompts()).toEqual([expect.stringContaining("Paint it red")]);
  // a line taken back stands in the chat, never as work to do
  if (back) expect(prompts()[0]).not.toContain("request: Make a list");
  else if (ends === 2) expect(JSON.parse(readFileSync(turnLog, "utf8")).history).toContainEqual(expect.objectContaining({
    role: "user", content: [expect.objectContaining({ text: expect.stringContaining("Make a list") })],
  }));
  else expect(prompts()[0]).toContain("Make a list");
}, 240_000);

const ready = () => { for (const name of ["codex", "slower"]) writeFileSync(listed(name), ""); };
const replies = async (app: Awaited<ReturnType<typeof boot>>, id: string): Promise<string[]> => {
  const { messages } = await app.find(id);
  return messages.filter((row: any) => row.role === "bot" && row.kind === "text" && row.text)
    .map((row: any) => `${row.from?.name ?? "Blue"}: ${messages.find((line: any) => line.id === row.turnLineId)?.text ?? ""}`).sort();
};

it.each((["bots", "groups"] as const).flatMap((kind) => ["said:1", "ended", "record"].map((at) => [kind, at] as const)))("a question in %s gets one answer when Wink dies as its turn ends (%s)", async (kind, at) => {
  const made = seed((store) => {
    const bot = store.createBot({ name: "Blue" }, { seedMessages: false });
    if (kind === "bots") return { id: bot.id, bot: bot.id, threadId: bot.threadId };
    const other = store.createBot({ name: "Green" }, { seedMessages: false });
    const group = store.createGroup("Colors", [bot.id, other.id], false, undefined, { completed: true, defaultResponder: { kind: "member", botId: bot.id } });
    return { id: group.id, bot: bot.id, threadId: group.threadId };
  }, { FAKE_CODEX_MESSAGES: JSON.stringify([{ text: "Here is the list", phase: "final_answer" }]) });
  ready();
  const first = await boot(at);
  expect((await first.call("POST", `${kind}/${made.id}/messages`, { threadId: made.threadId, sendId: `send-once-0001-${kind}-${at.replace(":", "-")}`, text: "Make a list" })).status).toBe(202);
  await waitForExit(child);

  const next = await boot();
  expect(await next.answers(made.id)).toBe(1);
  expect(offered(await next.record(made.id))).toBe(false);
  expect((await next.call("POST", `bots/${made.bot}/tasks/${made.threadId}/resume`, {})).status).toBe(409);
  await settled(next, made.id);
  expect(await next.answers(made.id)).toBe(1);
  expect(prompts().length).toBe(1);
}, 240_000);

it.each(["bots", "groups"] as const)("a reply cut before its last words is offered again in %s", async (kind) => {
  const made = seed((store) => {
    const bot = store.createBot({ name: "Blue" }, { seedMessages: false });
    if (kind === "bots") return { id: bot.id, bot: bot.id, threadId: bot.threadId };
    const other = store.createBot({ name: "Green" }, { seedMessages: false });
    const group = store.createGroup("Colors", [bot.id, other.id], false, undefined, { completed: true, defaultResponder: { kind: "member", botId: bot.id } });
    return { id: group.id, bot: bot.id, threadId: group.threadId };
  }, { FAKE_CODEX_MESSAGES: JSON.stringify([{ text: "Reading it" }, { text: "Here is the list" }]) });
  ready();
  const first = await boot("said:2");
  expect((await first.call("POST", `${kind}/${made.id}/messages`, { threadId: made.threadId, sendId: `send-half-0001-${kind}`, text: "Make a list" })).status).toBe(202);
  await waitForExit(child);

  const next = await boot();
  expect((await next.find(made.id)).messages.some((row: any) => row.turnEnd || row.lastWords)).toBe(false);
  expect(offered(await next.record(made.id))).toBe(true);
  expect((await next.call("POST", `bots/${made.bot}/tasks/${made.threadId}/resume`, {})).status).toBe(202);
  await vi.waitFor(async () => expect(offered(await next.record(made.id))).toBe(false), { timeout: 30_000, interval: 100 });
  expect((await next.find(made.id)).messages.at(-1).text).toBe("Here is the list");
}, 240_000);

it("a waiting line is answered once when Wink dies as the queue lets go of it", async () => {
  const { id, threadId } = seed((store) => store.createBot({ name: "Blue" }, { seedMessages: false }));
  const sendIds = [0, 1].map((n) => `send-let-go-000${n}`);
  let app = await boot(`dropped:${sendIds[1]}`);
  for (const [n, text] of ["Make a list", "Paint it red"].entries()) {
    expect((await app.call("POST", `bots/${id}/messages`, { threadId, sendId: sendIds[n], text })).status).toBe(202);
  }
  expect((await app.call("DELETE", `bots/${id}/queue/${sendIds[0]}`)).body.cancelled).toBe(true);
  ready();
  await waitForExit(child);

  app = await boot();
  if (offered(await app.record(id))) expect((await app.call("POST", `bots/${id}/tasks/${threadId}/resume`, {})).status).toBe(202);
  await vi.waitFor(async () => expect(prompts().filter((prompt) => prompt.includes("Paint it red")).length).toBe(1), { timeout: 30_000, interval: 100 });
  await settled(app, id);
  expect(await app.answers(id)).toBe(1);
  expect(offered(await app.record(id))).toBe(false);
  expect(await app.asked(id)).toEqual(["Make a list", "Paint it red"]);
}, 240_000);

it("a waiting line Wink died on reaches the bot as unfinished with the one that waited behind it", async () => {
  const { id, threadId } = seed((store) => store.createBot({ name: "Blue" }, { seedMessages: false }));
  const sendIds = [0, 1, 2].map((n) => `send-behind-000${n}`), lines = ["Make a list", "Paint it red", "Frame it"];
  let app = await boot(`dropped:${sendIds[1]}`);
  for (const [n, text] of lines.entries()) {
    expect((await app.call("POST", `bots/${id}/messages`, { threadId, sendId: sendIds[n], text })).status).toBe(202);
  }
  expect((await app.call("DELETE", `bots/${id}/queue/${sendIds[0]}`)).body.cancelled).toBe(true);
  ready();
  await waitForExit(child);

  app = await boot();
  await vi.waitFor(async () => expect(await app.answers(id)).toBe(1), { timeout: 30_000, interval: 100 });
  await settled(app, id);
  expect(prompts()).toEqual([expect.stringContaining("Unfinished request: Paint it red")]);
  expect(prompts()[0]!.match(/Paint it red|Frame it/g)).toEqual(lines.slice(1));
  expect(offered(await app.record(id))).toBe(false);
  expect(await app.asked(id)).toEqual(lines);
}, 240_000);

it.each(["closed", "killed"] as const)("lines that waited in a group leave the first question's Continue in place after Wink is %s", async (how) => {
  const { group, blue } = seed((store) => {
    const bots = ["Blue", "Green"].map((name) => store.createBot({ name, modelSelection: on(name === "Blue" ? "codex" : "slower") }, { seedMessages: false }));
    return { blue: bots[0]!.id, group: store.createGroup("Colors", bots.map((bot) => bot.id), false, undefined, { completed: true, defaultResponder: { kind: "member", botId: bots[0]!.id } }) };
  });
  let app = await boot();
  const send = async (n: number, text: string) => expect((await app.call("POST", `groups/${group.id}/messages`, { threadId: group.threadId, sendId: `send-plate-000${n}-${how}`, text })).status).toBe(202);
  await send(1, "@Blue @Green First plate");
  await end[how]();

  // the page holds the later lines and sends them one by one once the group is free
  app = await boot();
  ready();
  for (const [n, text] of ["@Blue Second plate", "@Green Third plate"].entries()) {
    await send(n + 2, text);
    await settled(app, group.id);
    expect(offered(await app.record(group.id))).toBe(true);
  }
  expect((await app.call("POST", `bots/${(await app.record(group.id)).botId ?? blue}/tasks/${group.threadId}/resume`, {})).status).toBe(202);
  await settled(app, group.id);
  expect(await replies(app, group.id)).toEqual(["Blue: @Blue @Green First plate", "Blue: @Blue Second plate", "Green: @Blue @Green First plate", "Green: @Green Third plate"]);
  expect(offered(await app.record(group.id))).toBe(false);
}, 240_000);

// A line answered while the engines still load is never lost by a close or a crash, and Stop reaches it at once.
import { writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";

import { boot, end, listed, offered, on, prompts, seed } from "./testing/start-recovery.ts";

it.each([
  ["closed", "bots", "shutdown"], ["killed", "bots", "crash"],
  ["closed", "groups", "shutdown"], ["killed", "groups", "crash"],
] as const)("a line answered before its engine is ready stays when Wink is %s, and Continue answers it once (%s)", async (how, kind, reason) => {
  const made = seed((store) => {
    const bot = store.createBot({ name: "Blue" }, { seedMessages: false });
    if (kind === "bots") return { id: bot.id, bot: bot.id, threadId: bot.threadId };
    const other = store.createBot({ name: "Green" }, { seedMessages: false });
    const group = store.createGroup("Colors", [bot.id, other.id], false, undefined, { completed: true, defaultResponder: { kind: "member", botId: bot.id } });
    return { id: group.id, bot: bot.id, threadId: group.threadId };
  });
  const first = await boot();
  const send = { threadId: made.threadId, sendId: `send-line-0001-${how}-${kind}`, text: "Make a list" };
  expect((await first.call("POST", `${kind}/${made.id}/messages`, send)).status).toBe(202);
  expect((await first.record(made.id))?.flushReason ?? "progress").toBe("progress");
  await end[how]();

  const next = await boot();
  expect(await next.asked(made.id)).toEqual(["Make a list"]);
  expect((await next.record(made.id))?.flushReason).toBe(reason);
  expect(offered(await next.record(made.id))).toBe(true);
  expect((await next.find(made.id)).busy ?? false).toBe(false);
  writeFileSync(listed("codex"), "");
  writeFileSync(listed("slower"), "");
  expect((await next.call("POST", `bots/${made.bot}/tasks/${made.threadId}/resume`, {})).status).toBe(202);
  await vi.waitFor(async () => expect(await next.answers(made.id)).toBe(1), { timeout: 30_000, interval: 100 });
  await vi.waitFor(async () => expect(offered(await next.record(made.id))).toBe(false), { timeout: 30_000, interval: 100 });
  expect(await next.asked(made.id)).toEqual(["Make a list"]);

  // settled: another end offers nothing
  await end[how]();
  const last = await boot();
  expect(offered(await last.record(made.id))).toBe(false);
}, 240_000);

it.each([["Stop", "bots"], ["Stop", "groups"], ["The cancel of a send", "bots"]] as const)("%s reaches a turn while the engines still list their models (%s)", async (how, kind) => {
  const made = seed((store) => {
    const bot = store.createBot({ name: "Blue" }, { seedMessages: false });
    const other = store.createBot({ name: "Green" }, { seedMessages: false });
    if (kind === "bots") return { id: bot.id, other: other.id, threadId: bot.threadId };
    const group = store.createGroup("Colors", [bot.id, other.id], false, undefined, { completed: true, defaultResponder: { kind: "member", botId: bot.id } });
    return { id: group.id, other: other.id, threadId: group.threadId };
  });
  const app = await boot();
  expect((await app.call("POST", `${kind}/${made.id}/messages`, { threadId: made.threadId, sendId: `send-stop-0001-${kind}`, text: "Make a list" })).status).toBe(202);
  // no engine has listed its models: this answer cannot come from one
  expect((how === "Stop" ? await app.call("POST", `${kind}/${made.id}/interrupt`, { threadId: made.threadId }) : await app.call("DELETE", `bots/${made.id}/queue/send-stop-0001-${kind}`)).status).toBe(200);
  const stopped = how === "Stop" && kind === "bots" ? "stop" : "progress";
  expect((await app.record(made.id))?.flushReason).toBe(stopped);

  // the turn's own engine is ready, the other one still lists
  writeFileSync(listed("codex"), "");
  expect((await app.call("POST", `bots/${made.other}/messages`, { sendId: `send-after-0001-${kind}`, text: "Hello" })).status).toBe(202);
  await vi.waitFor(async () => expect(await app.answers(made.other)).toBe(1), { timeout: 30_000, interval: 100 });
  expect(await app.answers(made.id)).toBe(0);
  expect((await app.record(made.id))?.flushReason).toBe(stopped);
}, 180_000);

it.each(["closed", "killed"] as const)("a line taken back before its engine is ready stays back when Wink is %s", async (how) => {
  const { id, threadId } = seed((store) => store.createBot({ name: "Blue" }, { seedMessages: false }));
  const first = await boot();
  const sendId = `send-back-line-0001-${how}`;
  expect((await first.call("POST", `bots/${id}/messages`, { threadId, sendId, text: "Make a list" })).status).toBe(202);
  expect((await first.call("DELETE", `bots/${id}/queue/${sendId}`)).body).toEqual({ ok: true, cancelled: true });
  await end[how]();

  const next = await boot();
  expect(offered(await next.record(id))).toBe(false);
  for (const name of ["codex", "slower"]) writeFileSync(listed(name), "");
  expect((await next.call("POST", `bots/${id}/tasks/${threadId}/resume`, {})).status).toBe(409);
  expect(prompts()).toEqual([]);
}, 180_000);

it.each([["taken back", "closed"], ["taken back", "killed"], ["stopped", "closed"]] as const)("a question %s before its engine is ready stays that way in later prompts after Wink is %s", async (how, ends) => {
  const { id, threadId } = seed((store) => store.createBot({ name: "Blue" }, { seedMessages: false }));
  let app = await boot();
  const sendId = `send-question-${how === "stopped" ? "stop" : "back"}-${ends}`;
  expect((await app.call("POST", `bots/${id}/messages`, { threadId, sendId, text: "Could you send MARK9100?" })).status).toBe(202);
  // the page's Stop cancels the send too
  expect((await app.call("DELETE", `bots/${id}/queue/${sendId}${how === "stopped" ? "?stop=1" : ""}`)).body.cancelled).toBe(true);
  if (how === "stopped") expect((await app.call("POST", `bots/${id}/interrupt`, { threadId })).status).toBe(200);
  await end[ends]();

  app = await boot();
  for (const name of ["codex", "slower"]) writeFileSync(listed(name), "");
  for (const [n, text] of ["Please handle MARK9101", "What's left?"].entries()) {
    expect((await app.call("POST", `bots/${id}/messages`, { threadId, sendId: `send-later-line-000${n}`, text })).status).toBe(202);
    await vi.waitFor(async () => expect(await app.answers(id)).toBe(n + 1), { timeout: 30_000, interval: 100 });
  }
  expect(await app.asked(id)).toEqual(["Could you send MARK9100?", "Please handle MARK9101", "What's left?"]);
  if (how === "stopped") expect(prompts()[1]).toContain("open unchecked: Could you send MARK9100?");
  else expect(prompts().join()).not.toContain("MARK9100");
}, 240_000);

it.each([
  ["closed", "right after it was sent"], ["killed", "right after it was sent"], ["killed", "while it waits behind the older one"],
] as const)("an older unfinished line is still offered, alone, when Wink is %s after a newer one was taken back %s", async (how, when) => {
  const { id, threadId } = seed((store) => store.createBot({ name: "Blue" }, { seedMessages: false }));
  let app = await boot();
  const send = async (sendId: string, text: string) => expect((await app.call("POST", `bots/${id}/messages`, { threadId, sendId, text })).status).toBe(202);
  await send("send-older-line-0001", "Make a list");
  const older = (await app.record(id)).instructionId;
  if (when === "right after it was sent") {
    await end[how]();
    app = await boot();
    expect(offered(await app.record(id))).toBe(true);
  }
  await send("send-newer-line-0001", "Paint it red");
  expect((await app.call("DELETE", `bots/${id}/queue/send-newer-line-0001`)).body.cancelled).toBe(true);
  if (when === "right after it was sent") expect(offered(await app.record(id))).toBe(true);
  await end[how]();

  app = await boot();
  const record = await app.record(id);
  expect([offered(record), record.instructionId]).toEqual([true, older]);
  for (const name of ["codex", "slower"]) writeFileSync(listed(name), "");
  expect((await app.call("POST", `bots/${id}/tasks/${threadId}/resume`, {})).status).toBe(202);
  await vi.waitFor(async () => expect(await app.answers(id)).toBe(1), { timeout: 30_000, interval: 100 });
  expect(prompts()).toEqual([expect.stringContaining("Make a list")]);
  expect(prompts()[0]).not.toContain("Paint it red");
}, 240_000);

it.each([["bots", "stop"], ["groups", "progress"]] as const)("a Stop before the engine is ready keeps its own reason when Wink closes (%s)", async (kind, reason) => {
  const made = seed((store) => {
    const bot = store.createBot({ name: "Blue" }, { seedMessages: false });
    if (kind === "bots") return bot;
    const other = store.createBot({ name: "Green" }, { seedMessages: false });
    return store.createGroup("Colors", [bot.id, other.id], false, undefined, { completed: true, defaultResponder: { kind: "member", botId: bot.id } });
  });
  const first = await boot();
  expect((await first.call("POST", `${kind}/${made.id}/messages`, { threadId: made.threadId, sendId: `send-halt-line-0001-${kind}`, text: "Make a list" })).status).toBe(202);
  expect((await first.call("POST", `${kind}/${made.id}/interrupt`, { threadId: made.threadId })).status).toBe(200);
  await end.closed();
  expect((await (await boot()).record(made.id))?.flushReason).toBe(reason);
}, 180_000);

it.each((["closed", "killed"] as const).flatMap((how): Array<{ how: typeof how; name: string; lines: string[]; ready?: string }> => [
  { how, name: "one line each for two bots", lines: ["@Blue sort the list", "@Green paint the wall"] },
  { how, name: "one line each for three bots", lines: ["@Blue sort the list", "@Green paint the wall", "@Pink water the plants"] },
  { how, name: "two lines for one bot", lines: ["@Blue sort the list", "@Blue paint the wall"] },
  { how, name: "one line for two bots", lines: ["@Blue @Green sort the list"] },
  { how, name: "two lines, the later one answered", lines: ["@Green sort the list", "@Blue paint the wall"], ready: "Blue" },
]))("a group answers each open line once after Wink is $how: $name", async ({ how, lines, ready }) => {
  const group = seed((store) => {
    const bots = ["Blue", "Green", "Pink"].map((name) => store.createBot({ name, modelSelection: on(name === "Blue" ? "codex" : "slower") }, { seedMessages: false }));
    return store.createGroup("Colors", bots.map((bot) => bot.id), false, undefined, { completed: true, defaultResponder: { kind: "member", botId: bots[0]!.id } });
  });
  const wanted = lines.flatMap((line) => [...line.matchAll(/@(\w+)/g)].map(([, bot]) => `${bot}: ${line}`)).sort();
  const linked = async (app: Awaited<ReturnType<typeof boot>>) => {
    const { messages } = await app.find(group.id);
    return messages.filter((row: any) => row.role === "bot" && row.kind === "text" && row.text)
      .map((row: any) => `${row.from.name}: ${messages.find((line: any) => line.id === row.turnLineId)?.text}`).sort();
  };
  let app = await boot();
  for (const [n, text] of lines.entries()) {
    expect((await app.call("POST", `groups/${group.id}/messages`, { threadId: group.threadId, sendId: `send-open-line-000${n}-${how}`, text })).status).toBe(202);
  }
  if (ready) {
    writeFileSync(listed("codex"), "");
    await vi.waitFor(async () => expect(await linked(app)).toEqual(wanted.filter((line) => line.startsWith(ready))), { timeout: 30_000, interval: 100 });
  }
  await end[how]();

  app = await boot();
  const record = await app.record(group.id);
  expect(offered(record)).toBe(true);
  for (const name of ["codex", "slower"]) writeFileSync(listed(name), "");
  expect((await app.call("POST", `bots/${record.botId}/tasks/${group.threadId}/resume`, {})).status).toBe(202);
  await vi.waitFor(async () => expect((await app.find(group.id)).working).toBe(false), { timeout: 60_000, interval: 100 });
  expect(await linked(app)).toEqual(wanted);
  expect(prompts().length).toBe(wanted.length);
  expect(offered(await app.record(group.id))).toBe(false);
  expect((await app.call("POST", `bots/${record.botId}/tasks/${group.threadId}/resume`, {})).status).toBe(409);
  await end[how]();
  expect(offered(await (await boot()).record(group.id))).toBe(false);
}, 240_000);

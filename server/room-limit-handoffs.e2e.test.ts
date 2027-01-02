import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";

import { answer, botSchema, handed, hour, read, until } from "./testing/room-limit.ts";

/** Bolt's turn on its first sign-in queues a part for Pine, then that sign-in is spent. The second one's usage waits for the gate. `alarm` runs one of Bolt's in between. */
async function passedOn(from: string) {
  const h = await handed();
  const { bot: pine } = z.object({ bot: botSchema }).parse(await h.api("bots", "POST", { name: "Pine" }));
  await h.api(`bots/${pine.id}`, "PATCH", { modelSelection: { instanceId: "deskClaude", model: "claude-opus-5-5", mode: "pinned" }, notifications: false });
  const holds = join(h.home, "next");
  mkdirSync(holds);
  const asks = join(h.home, "asks");
  h.next({ FAKE_CLAUDE_USAGE_GATE: h.gate, FAKE_CLAUDE_STDIN_LOG: asks, FAKE_CLAUDE_HOLD_DIR: holds });
  const text = "hold:trays Count the trays.";
  if (from === "a handed job") await h.hand("delegate-bot", text);
  else if (from === "a group message") await h.post("@Bolt " + text);
  else await h.api(`bots/${h.bolt.id}/messages`, "POST", { text });
  h.open("lead");
  const { argv } = await h.held("trays");
  const token = JSON.parse(read(argv[argv.indexOf("--mcp-config") + 1]!)).mcpServers.agents.env.OMB_COMMS_TOKEN;
  await h.api("internal/delegate-bot", "POST", { toBotId: pine.id, message: "Check the side shelf." }, { authorization: "Bearer " + token });
  h.open("trays");
  const rows = async () => z.object({ messages: z.array(z.object({
    text: z.string().optional(), tool: z.object({ name: z.string() }).optional(), comm: z.object({ peer: z.string().optional() }).optional(),
  })) }).parse(await h.api(`threads/${from === "a group message" ? h.group.threadId : h.bolt.threadId}/messages`)).messages;
  const chips = async () => (await rows()).flatMap((row) => row.comm?.peer !== "reply" && row.tool?.name.includes("@Pine") ? row.tool.name : []);
  const replies = async () => (await rows()).filter((row) => row.comm?.peer === "reply").map((row) => row.text);
  const pines = async () => (await h.messages(pine.threadId)).filter((row) => row.kind === "text").map((row) => row.role);
  await until(async () => expect(h.waits()).toEqual(["dispatching"]));
  const alarm = async (end: string) => {
    // a bot found busy before its usage is asked for does not move on
    await until(async () => expect(read(asks)).toContain("get_usage"));
    h.fail(false);
    if (end === "fails") {
      answer(h.claude, "Could not read the oven.");
      const path = join(h.claude, "fixture.json");
      writeFileSync(path, JSON.stringify({ ...JSON.parse(read(path)), FAKE_CLAUDE_REPLY_FIXTURE: join(h.claude, "reply.json") }));
    }
    const { routine } = z.object({ routine: z.object({ id: z.string() }) }).parse(await h.api("routines", "POST", {
      name: "Oven", prompt: "hold:oven Read the oven.", botId: h.bolt.id, runOn: "maus", enabled: false, schedule: { type: "once", at: Date.now() + hour },
    }));
    const { run } = z.object({ run: z.object({ id: z.string() }) }).parse(await h.api(`routines/${routine.id}/run`, "POST"));
    await h.held("oven");
    if (end === "is stopped") await h.api(`routine-runs/${run.id}/cancel`, "POST");
    h.open("oven");
    await until(async () => expect(await h.busy()).toBeFalsy());
    expect(h.waits()).toEqual(["dispatching"]);
  };
  // after an alarm the chat's last hold is the alarm's
  const last = ["trays", "oven"];
  return { ...h, alarm, chips, replies, pines, resumed: () => until(async () => expect(last.some((name) => existsSync(join(holds, name + ".argv")))).toBe(true)), finish: () => last.forEach((name) => writeFileSync(join(holds, name), "")) };
}

const queuedPart = "Queued for @Pine, sends when this reply ends";
const droppedPart = "Delegation to @Pine dropped - the turn did not finish";

it.each(["a handed job", "a typed request", "a group message"])("sends a queued handoff once, when %s ends on the next sign-in", async (from) => {
  const h = await passedOn(from);
  expect(await h.chips()).toEqual([queuedPart]);
  writeFileSync(h.gate, "");
  await h.resumed();
  expect(await h.chips()).toEqual([queuedPart]);
  expect(await h.pines()).toEqual([]);
  h.finish();
  await until(async () => expect(await h.chips()).toEqual(["@Pine replied"]));
  await until(async () => expect(await h.busy()).toBeFalsy());
  expect(await h.pines()).toEqual(["user", "bot"]);
  expect(await h.replies()).toEqual(["hello from fake claude"]);
}, 60_000);

it.each([["a handed job", "ends"], ["a typed request", "ends"], ["a handed job", "fails"], ["a handed job", "is stopped"]])("sends a queued handoff when %s ends, not when an alarm before the next sign-in %s", async (from, end) => {
  const h = await passedOn(from);
  await h.alarm(end);
  writeFileSync(h.gate, "");
  await h.resumed();
  expect(await h.chips()).toEqual([queuedPart]);
  expect(await h.pines()).toEqual([]);
  h.finish();
  await until(async () => expect(await h.chips()).toEqual(["@Pine replied"]));
  await until(async () => expect(await h.busy()).toBeFalsy());
  expect(await h.pines()).toEqual(["user", "bot"]);
  expect(await h.replies()).toEqual(["hello from fake claude"]);
}, 90_000);

it.each([
  ["Stop between the sign-ins", ""], ["Stop on the next sign-in", ""], ["a full next sign-in", ""], ["a spent next sign-in", ""], ["an error on the next sign-in", ""],
  ["Stop between the sign-ins", " that follows an alarm"], ["Stop on the next sign-in", " that follows an alarm"], ["an error on the next sign-in", " that follows an alarm"],
])("drops a queued handoff after %s%s", async (why, alarm) => {
  const h = await passedOn("a typed request");
  if (alarm) await h.alarm("ends");
  expect(await h.chips()).toEqual([queuedPart]);
  if (why === "a full next sign-in") {
    const window = { utilization: 100, resets_at: new Date(Date.now() + hour).toISOString() };
    writeFileSync(join(h.second, "usage.json"), JSON.stringify({ rate_limits_available: true, rate_limits: { five_hour: window, seven_day: window } }));
  }
  if (why === "a spent next sign-in") h.next({ FAKE_CLAUDE_MODE: "usage-limit-result" });
  if (why === "an error on the next sign-in") {
    answer(h.second, "Could not read this file.");
    h.next({ FAKE_CLAUDE_REPLY_FIXTURE: join(h.second, "reply.json") });
  }
  if (why === "Stop between the sign-ins") await h.api(`bots/${h.bolt.id}/interrupt`, "POST");
  writeFileSync(h.gate, "");
  if (why === "Stop on the next sign-in") {
    await h.resumed();
    await h.api(`bots/${h.bolt.id}/interrupt`, "POST");
  }
  h.finish();
  await until(async () => expect(await h.chips()).toEqual([droppedPart]));
  await until(async () => expect(await h.busy()).toBeFalsy());
  expect(await h.pines()).toEqual([]);
}, 90_000);

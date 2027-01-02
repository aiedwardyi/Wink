import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import { handed, hour, promptEntries, read, stop, until } from "./testing/room-limit.ts";
import { TASK_RESUME_PROMPT } from "./turn-context.ts";

it.each([["a spent plan", false], ["a signed-out account", true]])("reports a helper's completed answer to the sender after the helper changes sign-ins (%s)", async (_why, signedOut) => {
  const h = await handed(signedOut);
  const { taskId } = await h.hand("delegate-bot");
  h.open("lead");
  await until(async () => expect(await h.answers()).toBe(1));
  await until(async () => expect(await h.told()).toEqual([["@Bolt replied", true]]));
  expect(promptEntries(h.second).filter((entry) => entry.text.includes(TASK_RESUME_PROMPT))).toHaveLength(1);
  expect(await h.results()).toEqual([[taskId, "hello from fake claude"]]);
}, 60_000);

it("tells the sender when the helper's next sign-in is spent too", async () => {
  const h = await handed();
  h.next({ FAKE_CLAUDE_MODE: "usage-limit-result" });
  await h.hand("delegate-bot");
  h.open("lead");
  await until(async () => expect(h.waits()).toEqual(["waiting"]));
  expect(h.asked(h.second, TASK_RESUME_PROMPT)).toBe(1);
  await until(async () => expect(await h.told()).toEqual([["Delegated turn did not finish", false]]));
  expect(await h.results()).toEqual([]);
}, 60_000);

/** Every sign-in is spent and Scout heard that Bolt did not finish. `reset` moves the clock past it, `mode` is what Bolt's turn does then. */
async function unfinished(route: "delegate-bot" | "ask-bot" = "delegate-bot") {
  const h = await handed();
  h.next({ FAKE_CLAUDE_MODE: "usage-limit-after-text" });
  const { taskId } = await h.hand(route);
  h.open("lead");
  await until(async () => expect(h.waits()).toEqual(["waiting"]));
  // an ask's outcome is a row of its own, without the job's text
  const told = async () => (await h.rows()).filter((row) => row.comm?.taskId === taskId && row.tool?.ok !== undefined).map((row) => [row.tool!.name, row.tool!.ok]);
  await until(async () => expect(await told()).toEqual([["Delegated turn did not finish", false]]));
  let at = h.now;
  // the spent plan names its model week, two days behind the session
  const reset = (mode = "happy") => {
    at += 50 * hour;
    const window = { utilization: 4, resets_at: null };
    for (const folder of [h.claude, h.second]) {
      const path = join(folder, "fixture.json");
      writeFileSync(path, JSON.stringify({ ...JSON.parse(read(path)), FAKE_CLAUDE_MODE: mode, FAKE_CLAUDE_RESET_AT: String(Math.ceil((at + hour) / 1000)) }));
      writeFileSync(join(folder, "usage.json"), JSON.stringify({ rate_limits_available: true, rate_limits: { five_hour: window, seven_day: window, seven_day_opus: window } }));
    }
    writeFileSync(join(h.home, "clock"), "=" + at);
  };
  const resumed = () => h.asked(h.claude, TASK_RESUME_PROMPT) + h.asked(h.second, TASK_RESUME_PROMPT);
  return { ...h, taskId, told, reset, resumed, late: [[taskId, "Work saved so far.\nhello from fake claude"]] };
}

it.each([
  ["a handoff", "delegate-bot", false],
  ["an ask", "ask-bot", false],
  ["a handoff over a restart", "delegate-bot", true],
] as const)("gives the sender the helper's late answer once, after the reset (%s)", async (_what, route, restart) => {
  const h = await unfinished(route);
  if (restart) await stop();
  h.reset();
  if (restart) await h.boot();
  await until(async () => expect(await h.results()).toEqual(h.late));
  expect(await h.told()).toEqual([["@Bolt replied", true]]);
  const woken = () => h.asked(h.claude, "Reply from another bot") + h.asked(h.second, "Reply from another bot");
  await until(async () => expect(woken()).toBe(1));
  expect(h.waits()).toEqual([]);
  expect(await h.results()).toEqual(h.late);
}, 90_000);

it.each(["was stopped", "is gone"])("leaves the late answer in the helper's chat when the asking one %s", async (what) => {
  const h = await unfinished();
  if (what === "is gone") await h.api(`bots/${h.bot.id}`, "DELETE");
  else await h.api(`bots/${h.bot.id}/interrupt`, "POST");
  h.reset();
  await until(async () => expect(await h.answers()).toBe(1));
  await until(async () => expect(await h.busy()).toBeFalsy());
  expect(JSON.parse(read(join(h.dir, "delegation-receipts.json")))).toMatchObject([{ id: h.taskId, state: "failed" }]);
  if (what === "is gone") return;
  expect(await h.told()).toEqual([["Delegated turn did not finish", false]]);
  expect(await h.results()).toEqual([]);
}, 90_000);

it.each([
  ["the asking chat stops", "hang", "Cancelled."],
  ["the helper stops", "hang", "Delegated turn did not finish"],
  ["the plan is spent again", "usage-limit-result", "Delegated turn did not finish"],
])("ends the helper's late turn like any job's when %s", async (what, mode, says) => {
  const h = await unfinished();
  h.reset(mode);
  await until(async () => expect(h.resumed()).toBe(2));
  if (mode === "hang") await h.api(`bots/${what === "the helper stops" ? h.bolt.id : h.bot.id}/interrupt`, "POST");
  await until(async () => expect(await h.busy()).toBeFalsy());
  await until(async () => expect(await h.told()).toEqual([[says, false]]));
  expect(await h.results()).toEqual([]);
  if (mode === "hang") return;
  h.reset();
  await until(async () => expect(await h.results()).toEqual(h.late));
}, 120_000);

it.each([
  ["the asking chat stops", "Cancelled.", ["manual"]],
  ["the helper stops", "Delegated turn did not finish", []],
])("ends the job once when %s between the helper's sign-ins", async (what, says, waits) => {
  const h = await handed();
  h.next({ FAKE_CLAUDE_USAGE_GATE: h.gate });
  await h.hand("delegate-bot");
  h.open("lead");
  await h.between();
  await h.api(`bots/${what === "the helper stops" ? h.bolt.id : h.bot.id}/interrupt`, "POST");
  await until(async () => expect(await h.told()).toEqual([[says, false]]));
  writeFileSync(h.gate, "");
  await until(async () => expect(h.waits()).toEqual(waits));
  await until(async () => expect(await h.busy()).toBeFalsy());
  expect(await h.answers()).toBe(0);
  expect(await h.told()).toEqual([[says, false]]);
  expect(await h.results()).toEqual([]);
}, 60_000);

it("stops the helper on its next sign-in when the asking chat stops", async () => {
  const h = await handed();
  const holds = join(h.home, "next");
  mkdirSync(holds);
  h.next({ FAKE_CLAUDE_HOLD_DIR: holds });
  h.open("trays");
  const message = "hold:trays Count the trays.";
  await h.hand("delegate-bot", message);
  h.open("lead");
  await until(async () => expect(existsSync(join(holds, "trays.argv"))).toBe(true));
  expect(await h.busy()).toBe(true);
  await h.api(`bots/${h.bot.id}/interrupt`, "POST");
  await until(async () => expect(await h.told(message)).toEqual([["Cancelled.", false]]));
  await until(async () => expect(await h.busy()).toBeFalsy());
  expect(await h.answers()).toBe(0);
}, 60_000);

import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { boot, end, home, prompts, root, seed, settled, turnLog } from "./testing/start-recovery.ts";

const ADDED = "Also add the tax, 7.5 percent, and send it to Kim";

it.each([
  ["a restart, it had read it", undefined, false],
  ["a restart, it had said OK", "OK, I'll do that too.", false],
  ["Stop, it had said OK", "OK, I'll do that too.", true],
])("a group bot that goes on still knows the line typed while it worked (after %s)", async (_what, says, stop) => {
  const modelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
  const { id, threadId, botId } = seed((store) => {
    const bot = store.createBot({ name: "Blue", modelSelection }, { seedMessages: false });
    const other = store.createBot({ name: "Green", modelSelection }, { seedMessages: false });
    const group = store.createGroup("Colors", [bot.id, other.id], false, undefined, { completed: true, defaultResponder: { kind: "member", botId: bot.id } });
    return { id: group.id, threadId: group.threadId, botId: bot.id };
  });
  const environment = { FAKE_CLAUDE_HOLD_DIR: home, FAKE_CLAUDE_PROMPT_LOG: turnLog, FAKE_CLAUDE_HOLD_TOOL: "1" };
  const cli = join(root, "server", "testing", "fake-claude-cli.ts");
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ instances: { claude: { driver: "claudeAgent", environment, config: { cli, permissionMode: "bypassPermissions" } } } }));
  const app = await boot();
  const send = (text: string, sendId: string) => app.call("POST", `groups/${id}/messages`, { threadId, text, sendId });
  const gate = join(home, id);
  try {
    expect((await send("Make the invoice hold:" + id, "send-start-line-0001")).status).toBe(202);
    await vi.waitFor(() => expect(existsSync(gate + ".argv")).toBe(true), { timeout: 30_000 });
    expect((await send(ADDED, "send-added-line-0001")).body.message.steered).toBe(true);
    await vi.waitFor(() => expect(prompts().some((text) => text.includes("7.5 percent"))).toBe(true));
    writeFileSync(gate + ".read-next", "");
    await vi.waitFor(() => expect(existsSync(gate + ".read-next")).toBe(false));
    if (says) {
      writeFileSync(gate + ".say", says);
      await vi.waitFor(async () => expect((await app.find(id)).messages.some((row: any) => row.role === "bot" && row.text === says)).toBe(true));
    }
    if (stop) {
      expect((await app.call("POST", `groups/${id}/interrupt`, { threadId })).status).toBe(200);
      await settled(app, id);
    } else {
      // an update, a reboot, a closed lid: Wink ends while the bot still works on it
      await end.closed();
    }
  } finally {
    writeFileSync(gate, "");
  }
  const before = prompts().length;
  const next = stop ? app : await boot();
  expect((await next.call("POST", `bots/${botId}/tasks/${threadId}/resume`, {})).status).toBe(202);
  const goesOn = () => prompts().slice(before).find((text) => !text.includes("got no visible answer."));
  await vi.waitFor(() => expect(goesOn()).toBeTruthy(), { timeout: 60_000 });
  await settled(next, id);
  expect(goesOn()).toContain("7.5 percent");
}, 180_000);

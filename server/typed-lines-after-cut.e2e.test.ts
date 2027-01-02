import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { boot, end, home, prompts, root, seed, settled, turnLog } from "./testing/start-recovery.ts";

const typed = { before: "Add MARK101", during: "No, add MARK102", after: "Add MARK103" };
const marks = (text: string) => text.match(/MARK\d+/g) ?? [];

it.each((["bots", "groups"] as const).flatMap((kind) => (["Stop", "Stop and a restart", "a crash", "a close"] as const).map((cut) => [kind, cut] as const)))("in %s the bot is told each typed line once, in order, after %s", async (kind, cut) => {
  const modelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
  const { id, threadId, botId } = seed((store) => {
    const bot = store.createBot({ name: "Blue", modelSelection }, { seedMessages: false });
    if (kind === "bots") return { id: bot.id, threadId: bot.threadId, botId: bot.id };
    const other = store.createBot({ name: "Green", modelSelection }, { seedMessages: false });
    const group = store.createGroup("Colors", [bot.id, other.id], false, undefined, { completed: true, defaultResponder: { kind: "member", botId: bot.id } });
    return { id: group.id, threadId: group.threadId, botId: bot.id };
  });
  const environment = { FAKE_CLAUDE_HOLD_DIR: home, FAKE_CLAUDE_PROMPT_LOG: turnLog, FAKE_CLAUDE_HOLD_TOOL: "1" };
  const cli = join(root, "server", "testing", "fake-claude-cli.ts");
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ instances: { claude: { driver: "claudeAgent", environment, config: { cli, permissionMode: "bypassPermissions" } } } }));
  let app = await boot();
  const gate = join(home, id);
  const send = async (text: string) => {
    const sent = await app.call("POST", `${kind}/${id}/messages`, { threadId, text, sendId: `send-${id}-${marks(text)}` });
    expect(sent.status).toBe(202);
    return sent.body;
  };
  const add = async (text: string) => {
    const body = await send(text);
    expect(body.steered ?? body.message.steered).toBe(true);
    await vi.waitFor(() => expect(prompts().flatMap(marks)).toContain(marks(text)[0]), { timeout: 30_000 });
  };
  const plays = async (step: string, text: string) => {
    writeFileSync(gate + step, text);
    await vi.waitFor(() => expect(existsSync(gate + step)).toBe(false), { timeout: 30_000 });
  };
  const words = "On it, the list comes next.";
  try {
    await send("Make a list hold:" + id);
    await vi.waitFor(() => expect(existsSync(gate + ".argv")).toBe(true), { timeout: 30_000 });
    await add(typed.before);
    await plays(".read-next", "");
    await plays(".stream", "On it");
    await add(typed.during);
    await plays(".read-next", "");
    await plays(".say", words);
    await vi.waitFor(async () => expect((await app.find(id)).messages.some((row: { role: string; text?: string }) => row.role === "bot" && row.text === words)).toBe(true), { timeout: 30_000 });
    await add(typed.after);
    if (cut.startsWith("Stop")) {
      // Stop marks a group's unread line as stopped, and history leaves such lines out
      if (kind === "groups") await plays(".read-next", "");
      expect((await app.call("POST", `${kind}/${id}/interrupt`, { threadId })).status).toBe(200);
      await settled(app, id);
    }
    if (cut !== "Stop") await end[cut === "a crash" ? "killed" : "closed"]();
  } finally {
    writeFileSync(gate, "");
  }
  const before = prompts().length;
  if (cut !== "Stop") app = await boot();
  // a line the bot had not read starts its own chat again
  if (kind === "groups" || cut.startsWith("Stop")) expect((await app.call("POST", `bots/${botId}/tasks/${threadId}/resume`, {})).status).toBe(202);
  const launches = () => readFileSync(turnLog, "utf8").trim().split("\n").slice(before).map((line) => JSON.parse(line) as { argv: string[]; text: string }).filter(({ text }) => !text.startsWith("Reply only.") && !text.includes("\nReply only."));
  await vi.waitFor(() => expect(launches().length).toBeGreaterThan(0), { timeout: 60_000 });
  await settled(app, id);
  const [first] = launches();
  // a session that goes on still holds what it had read
  const held = first!.argv.includes("--resume") ? [typed.before, typed.during] : [];
  expect([...held, ...launches().map(({ text }) => text)].flatMap(marks)).toEqual(Object.values(typed).flatMap(marks));
  expect(await app.asked(id)).toEqual(["Make a list hold:" + id, ...Object.values(typed)]);
}, 180_000);

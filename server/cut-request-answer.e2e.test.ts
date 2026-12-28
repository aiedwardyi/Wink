import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import type { Message } from "./store.ts";
import { boot, end, home, prompts, root, seed, settled, turnLog } from "./testing/start-recovery.ts";

it.each(["reply", "card"])("still says what the cut request answered (%s) when the waiting line starts a new session", async (kind) => {
  const modelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
  const { id, threadId } = seed(store => {
    const bot = store.createBot({ name: "Blue", modelSelection }, { seedMessages: false });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Which paints do we have?" });
    for (const paint of ["Amber for the door.", "Teal for the fence.", "Coral for the bench."]) store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: paint, engine: "claudeAgent" });
    if (kind === "card") for (const subtitle of ["Paint the door today?", "Order more brushes?"]) store.appendMessage(bot.threadId, { role: "bot", kind: "options", card: { askUser: true, staysOpen: true, title: "Question", subtitle, options: ["Yes", "No"] } });
    return { id: bot.id, threadId: bot.threadId };
  });
  const environment = { FAKE_CLAUDE_HOLD_DIR: home, FAKE_CLAUDE_PROMPT_LOG: turnLog, FAKE_CLAUDE_HOLD_TOOL: "1" };
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ instances: { claude: { driver: "claudeAgent", environment, config: { cli: join(root, "server", "testing", "fake-claude-cli.ts"), permissionMode: "bypassPermissions" } } } }));
  const app = await boot();
  const send = (text: string, extra = {}) => app.call("POST", `bots/${id}/messages`, { threadId, text, ...extra });
  const rows = (await app.find(id)).messages as Message[];
  const target = kind === "reply" ? rows.find(row => row.text === "Teal for the fence.")! : rows.find(row => row.kind === "options" && row.card?.subtitle === "Paint the door today?")!;
  const gate = join(home, id);
  try {
    const first = kind === "reply" ? { replyToId: target.id } : { cardId: target.id, answered: "Yes" };
    expect((await send("Yes, take this one hold:" + id, { sendId: "send-cut-request-01", ...first })).status).toBe(202);
    await vi.waitFor(() => expect(existsSync(gate + ".argv")).toBe(true), { timeout: 30_000 });
    const sentAfterId = ((await app.find(id)).messages as Message[]).findLast(row => row.role === "user")!.id;
    const waiting = await send("And tell me the price", { sendId: "send-waiting-line-01", sendSeq: 2, sentAfterId, deliver: "after" });
    expect(waiting.body.queued).toBe(true);
    await end.killed();
  } finally {
    writeFileSync(gate, "");
  }
  const before = prompts().length;
  const next = await boot();
  await vi.waitFor(async () => expect(prompts().length).toBeGreaterThan(before), { timeout: 30_000 });
  await settled(next, id);
  const told = prompts().slice(before);
  const text = told[0]!;
  expect(text).toContain("And tell me the price");
  expect(text).toContain("Yes, take this one");
  if (kind === "reply") expect(text).toMatch(/replying to [^\n]*Teal for the fence|quoted excerpt[^]*Teal for the fence/);
  else expect(text).toMatch(/Paint the door today\?[^\n]*\n?[^\n]*Yes, take this one|answered: Yes, take/);
}, 120_000);

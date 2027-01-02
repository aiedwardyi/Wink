import { readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";

import { boot, end, listed, seed, settled, turnLog } from "./testing/start-recovery.ts";

const first = "Review the ledger.\n" + "ledger.".repeat(25_000);
const answer = "네, 오늘 오후에 보내드리겠습니다!!";
const next = "Compare the new ledger.\n" + "entry.".repeat(50_000);
type Turn = { text: string; history?: Array<{ role: string; content: Array<{ text: string }> }> };

it.each(["saved chat", "restart"])("never leaves a bare speaker label when the first letter of the answer cannot fit after a %s", async (way) => {
  const id = seed((store) => {
    const bot = store.createBot({ name: "Records" }, { seedMessages: false });
    if (way === "saved chat") {
      store.appendMessage(bot.threadId, { role: "user", kind: "text", text: first });
      store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: answer, engine: "codex" });
    }
    return bot.id;
  }, { FAKE_CODEX_MODE: "bench-quiet", FAKE_CODEX_MESSAGES: JSON.stringify([{ text: answer }]) });
  for (const name of ["codex", "slower"]) writeFileSync(listed(name), "");
  let app = await boot();
  if (way === "restart") {
    expect((await app.call("POST", `bots/${id}/messages`, { text: first })).status).toBe(202);
    await settled(app, id);
    expect((await app.find(id)).messages.at(-1)?.text).toBe(answer);
    await end.closed();
    app = await boot();
  }
  expect((await app.call("POST", `bots/${id}/messages`, { text: next })).status).toBe(202);
  await settled(app, id);
  const turns: Turn[] = readFileSync(turnLog, "utf8").trimEnd().split("\n").map((row) => JSON.parse(row));
  const turn = turns.findLast((row) => row.text.includes("Compare the new ledger."))!;
  const items = turn.history ?? [];
  console.log(JSON.stringify({ way, fallback: turn.text.includes("provider session could not be resumed"), bytes: Buffer.byteLength(answer), prompt: turn.text.length, rows: items.map(({ role, content }) => [role, content[0]!.text.length, content[0]!.text.slice(0, 82)]) }));
  expect(turn.text.endsWith(next)).toBe(true);
  expect(items.some((row) => row.role === "user" && row.content[0]!.text.includes("[shortened for model context"))).toBe(true);
  expect(items.filter((row) => row.role === "assistant").map((row) => row.content[0]!.text)).not.toContain("Assistant:");
}, 60_000);

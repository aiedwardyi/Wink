// Opt-in wire receipts for multi-engine tests. Replayed history comes before
// the current request. Only the last tag should be answered on this turn.
import { once } from "node:events";
import { appendFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";

const dir = process.env.FAKE_RECEIPTS;
if (dir) {
  // OS closes this connection even on a hard kill. Unref so it cannot
  // prolong the CLI's life. If the test dies, its fakes should exit too.
  const socket = createConnection(Number(process.env.FAKE_TRACKER_PORT), "127.0.0.1");
  await once(socket, "connect");
  socket.write(process.pid + " " + process.env.FAKE_ENGINE);
  socket.on("close", () => process.exit(1));
  socket.resume();
  socket.unref();
}

export function taggedReply(input: string | { text?: string }[]): string | undefined {
  if (!dir) return;
  const prompt = Array.isArray(input) ? input.map(part => part.text).join("\n") : input;
  const tag = prompt.match(/ticket-\d+/g)?.at(-1);
  const reply = prompt.includes("background task done") && prompt.includes("A pane note arrived.")
    ? `ack background by ${process.env.FAKE_ENGINE}`
    : `ack ${tag} by ${process.env.FAKE_ENGINE}`;
  appendFileSync(join(dir, "receipts"), JSON.stringify({ reply, prompt, pid: process.pid }) + "\n");
  return reply;
}

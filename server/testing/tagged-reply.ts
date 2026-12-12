// Opt-in wire receipts for multi-engine tests. Replayed history comes before
// the current request. Only the last tag should be answered on this turn.
import { once } from "node:events";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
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

let terminal: NodeJS.ProcessEnv | undefined;
export function captureTerminal(env?: NodeJS.ProcessEnv) { if (env) terminal = env; }

// Let the fixture exercise the real proxy under this still-active turn's grants.
function holdTool(tag: string) {
  if (!dir || !existsSync(join(dir, tag + ".tool"))) return;
  let env = terminal ?? process.env;
  if (process.env.FAKE_ENGINE === "claude") {
    const file = process.argv[process.argv.indexOf("--mcp-config") + 1];
    if (file && existsSync(file)) terminal = JSON.parse(readFileSync(file, "utf8")).mcpServers.terminal?.env;
    env = terminal ?? {};
  }
  if (process.env.FAKE_ENGINE === "codex") env = Object.fromEntries(Object.entries(env).map(([k,v]) => [k.replace(/^WINK_MCP_TERMINAL_/, ""),v]));
  const keys = ["OMB_JOB_GRANT", "OMB_COMMS_TOKEN", "OMB_TERMINAL_TOKEN"];
  writeFileSync(join(dir, tag + ".env"), JSON.stringify(Object.fromEntries(keys.map(k => [k, env[k]]))));
  const lock = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 30_000;
  while (existsSync(join(dir, tag + ".tool")) && Date.now() < deadline) Atomics.wait(lock, 0, 0, 10);
}

export function taggedReply(input: string | { text?: string }[]): string | undefined {
  if (!dir) return;
  const prompt = Array.isArray(input) ? input.map(part => part.text).join("\n") : input;
  const tag = prompt.match(/ticket-\d+/g)?.at(-1);
  if (tag) holdTool(tag);
  const reply = `ack ${tag} by ${process.env.FAKE_ENGINE}`;
  appendFileSync(join(dir, "receipts"), JSON.stringify({ reply, prompt, pid: process.pid }) + "\n");
  return reply;
}

// Opt-in wire receipts for multi-engine tests. Replayed history comes before
// the current request. Only the last tag should be answered on this turn.
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

export function teamJob(prompt: string): boolean {
  return prompt.lastIndexOf("create notes/team-check.txt") > prompt.lastIndexOf("pass to ");
}

export function taggedReply(input: string | { text?: string }[], thread?: { sandbox?: string; developerInstructions?: string }): string | undefined {
  const home = process.env.FAKE_TEAM_HOME;
  if (!dir && !home) return;
  const prompt = Array.isArray(input) ? input.map(part => part.text).join("\n") : input;
  // say:<name> answers with what the hold folder's <name>.say holds by then
  const said = process.env.FAKE_CLAUDE_HOLD_DIR && prompt.match(/\bsay:([\w-]+)/g)?.at(-1);
  const words = said && join(process.env.FAKE_CLAUDE_HOLD_DIR!, `${said.slice(4)}.say`);
  if (words && existsSync(words)) return readFileSync(words, "utf8");
  const tag = prompt.match(/ticket-\d+/g)?.at(-1);
  if (home && tag) {
    const argv = process.argv.slice(2);
    const system = thread?.developerInstructions ?? "";
    const engine = process.env.FAKE_ENGINE;
    const readOnly = argv.includes("--no-chrome") || argv.includes("plan") || argv.includes("--disable-write") || argv.includes("--disable-shell") || thread?.sandbox === "read-only";
    // pass to Delta|Echo|Beta: each one passes the rest on, the last gets the job
    const relay = [...prompt.matchAll(new RegExp(`pass to (\\w+)((?:\\|\\w+)*) ${tag}\\b`, "g"))].at(-1);
    const job = 'create notes/team-check.txt with the word ok and run node -e "console.log(1)"';
    let reply: string;
    if (!teamJob(prompt)) return relay ? `@${relay[1]} ${relay[2] ? `pass to ${relay[2].slice(1)}` : job} ${tag}` : undefined;
    if (readOnly) reply = (system + prompt).match(/tell them plainly: "([^"]+)"/)?.[1] ?? "Read-only";
    else {
      mkdirSync(join(home, "notes"), { recursive: true });
      writeFileSync(join(home, "notes", "team-check.txt"), "ok");
      const output = execFileSync(process.execPath, ["-e", "console.log(1)"], { cwd: home, windowsHide: true, encoding: "utf8" });
      reply = `${tag} ok ${output.trim()}`;
    }
    appendFileSync(join(home, "receipts"), JSON.stringify({ tag, engine, argv, sandbox: thread?.sandbox, system, prompt, reply }) + "\n");
    return reply;
  }
  if (!dir) return;
  const reply = prompt.includes("background task done") && prompt.includes("A pane note arrived.")
    ? `ack background by ${process.env.FAKE_ENGINE}`
    : `ack ${tag} by ${process.env.FAKE_ENGINE}`;
  appendFileSync(join(dir, "receipts"), JSON.stringify({ reply, prompt, pid: process.pid }) + "\n");
  return reply;
}

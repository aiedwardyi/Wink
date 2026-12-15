import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { createPickup } from "./pickup.mjs";
import { openTools } from "./tools.mjs";

const preload = join(import.meta.dirname, "provider.cjs");
const provider = `
  // Echo the session request in place of the Windows Muse launcher.
  const flags = process.argv[3] === "--trust-workspace" ? ["--trust-workspace", "--disable-sandbox"] : ["--disable-shell", "--disable-write"];
  const child = require("node:child_process").spawn(process.execPath,
    ["-e", "process.stdin.pipe(process.stdout)", "--", "/d", "/c", "muse.cmd", "serve", ...flags],
    { windowsHide: true, env: { ...process.env, T3CODE_THREAD_ID: process.argv[1] } });
  child.stdout.pipe(process.stdout, { end: false });
  const config = process.argv[1].startsWith("mcp:") ? { mcpServers: { "t3-code": { transport: "streamableHttp", mode: "optional" } } } : undefined;
  child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: process.argv[2],
    params: { sessionId: "existing", config } }) + "\\n");
`;

const tool = `
  const name = process.env.TOOL;
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    const { id, method, params } = JSON.parse(line);
    const result = method === "tools/list" ? { tools: [{ name }] }
      : params.name === name ? { content: [{ type: "text", text: process.env.CHAT }] } : null;
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
`;

async function session(pickup, id, method, mode = "--trust-workspace") {
  const host = spawn(process.execPath, ["--require", preload, "-e", provider, id, method, mode], { windowsHide: true });
  pickup.attach(host);
  try {
    for await (const line of createInterface({ input: host.stdout })) {
      if (!line.startsWith("{")) continue;
      const request = JSON.parse(line);
      assert.equal(request.method, method);
      assert.equal(request.params.sessionId, "existing");
      const { "t3-code": builtIn, ...servers } = request.params.config?.mcpServers ?? {};
      if (mode === "--trust-workspace") assert.equal(builtIn, undefined);
      return servers;
    }
    assert.fail("No session request");
  } finally {
    host.stdin.end();
    if (host.exitCode === null && !host.signalCode) await once(host, "exit");
  }
}

async function check(server, name, chat) {
  assert.equal(server.transport, "stdio");
  assert.equal(server.env.CHAT, undefined);
  const relay = spawn(server.command, server.args, { windowsHide: true, env: { ...process.env, ...server.env } });
  try {
    const replies = createInterface({ input: relay.stdout })[Symbol.asyncIterator]();
    const request = async (id, method, params) => {
      relay.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      return JSON.parse((await replies.next()).value).result;
    };
    assert.deepEqual((await request(1, "tools/list", {})).tools, [{ name }]);
    assert.equal((await request(2, "tools/call", { name })).content[0].text, chat);
  } finally {
    relay.kill();
  }
}

test("Muse starts and resumes with only the current chat's tool servers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-tools-"));
  const tools = await openTools((bot, thread, depth) => {
    const stub = name => ({ command: process.execPath, args: ["-e", tool], env: { TOOL: name, CHAT: [bot, thread, depth].join("/") } });
    return { agents: stub("list_bots"), terminal: bot === "A" ? stub("terminal_snapshot") : null };
  });
  const pickup = createPickup(dir, { museServers: tools.museServers });
  try {
    const a = "mcp:launch:" + randomBytes(32).toString("hex"), b = randomUUID();
    tools.bind(a, "A", "first", 2);
    tools.bind(b, "B", "second");
    for (const method of ["session/start", "session/resume"]) {
      const both = await session(pickup, a, method);
      assert.deepEqual(Object.keys(both).sort(), ["agents", "terminal"]);
      assert.equal(both.agents.env.T3CODE_THREAD_ID, a);
      await check(both.agents, "list_bots", "A/first/2");
      await check(both.terminal, "terminal_snapshot", "A/first/2");
      const limited = await session(pickup, b, method);
      assert.deepEqual(Object.keys(limited), ["agents"]);
      await check(limited.agents, "list_bots", "B/second/0");
    }
    assert.deepEqual(await session(pickup, randomUUID(), "session/start"), {});
    assert.deepEqual(await session(pickup, a, "session/start", "--disable-shell"), {});
  } finally {
    tools.close();
    pickup.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a chat without a tool gets a server that answers with none", async () => {
  const tools = await openTools(() => ({ agents: null, terminal: null }));
  const relay = thread => {
    const { command, args, env } = tools.mcpServers.terminal.transport;
    return spawn(command, args, { windowsHide: true, env: { ...process.env, ...Object.fromEntries(env.map(({ name, value }) => [name, value])), T3CODE_THREAD_ID: thread } });
  };
  const chat = randomUUID();
  tools.bind(chat, "A", "first");
  const child = relay(chat), stranger = relay(randomUUID());
  try {
    const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const send = message => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
    const answer = async () => JSON.parse((await replies.next()).value ?? "null");
    send({ id: 0, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    const { id, result } = await answer();
    assert.equal(id, 0);
    assert.equal(result.protocolVersion, "2025-06-18");
    send({ method: "notifications/initialized" });
    // Wink refreshes a bot's tools whenever its settings change.
    tools.refresh("A");
    send({ id: 1, method: "tools/list" });
    assert.deepEqual(await answer(), { jsonrpc: "2.0", id: 1, result: { tools: [] } });
    if (stranger.exitCode === null) await once(stranger, "exit");
  } finally {
    tools.close();
    child.kill();
    stranger.kill();
  }
});

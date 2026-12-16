import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";

// IPC observes writes before the echo filter. Stdout carries provider events.
const adapter = `
  async function run() {
    const { once } = require("node:events");
    const { args, owner, steps, last } = JSON.parse(process.env.SCENARIO);
    const env = { ...process.env };
    delete env.T3CODE_THREAD_ID;
    if (owner) env.T3CODE_THREAD_ID = owner;
    const cli = 'require("node:readline").createInterface({input:process.stdin}).on("line", line => process.send(line)).on("close", () => process.stdout.end(JSON.parse(process.env.SCENARIO).last || "")); process.on("message", data => process.stdout.write(data)); process.channel.unref();';
    const child = require("node:child_process").spawn(process.execPath, ["-e", cli, "--", ...args],
      { env, windowsHide: true, stdio: ["pipe", "pipe", "pipe", "ipc"] });
    const rows = [];
    let output = "";
    child.stdout.on("data", chunk => output += chunk);
    const closed = once(child, "close");
    for (const step of steps) {
      if (step.out || step.unread) {
        const read = once(child.stdout, "data");
        if (step.out) child.send(JSON.stringify(step.out) + "\\n");
        else child.stdin.write(JSON.stringify(step.unread) + "\\n");
        await read;
      } else {
        const sent = once(child, "message");
        child.stdin.write((typeof step === "string" ? step : JSON.stringify(step)) + "\\n");
        rows.push((await sent)[0]);
      }
    }
    child.stdin.end();
    await closed;
    console.log(JSON.stringify({ rows, output }));
  }
  run();
`;

const owner = "mcp:chat:one";
const id = randomUUID(), marker = "[wink:" + id + "]";
const input = marker + "\nhello";
const part = text => ({ type: "text", text });
const request = (method, params, id = 1) => ({ id, method, params });
const decode = key => Buffer.from(key, "base64url").toString();
async function run(steps, args = [], options = {}) {
  const calls = [];
  const script = options.worker ? 'new (require("node:worker_threads").Worker)(' + JSON.stringify(adapter) + ', { eval: true })' : adapter;
  const env = { ...process.env, SCENARIO: JSON.stringify({ args, owner: options.probe ? null : owner, steps, last: options.last }) };
  const child = spawn(process.execPath, ["--require", join(import.meta.dirname, "provider.cjs"), "-e", script],
    { windowsHide: true, env, timeout: 15000 });
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith("wink:told:")) { calls.push(JSON.parse(decode(line.slice(10)))); continue; }
      const match = /^wink:pickup:([^:]+):(.+)$/.exec(line);
      if (!match) {
        const { rows, output } = JSON.parse(line);
        return { rows, output, calls, data: rows.map(s => { try { return JSON.parse(s); } catch { return s; } }) };
      }
      const [, request, key] = match;
      const [prefix, suffix] = key.split(":");
      let instructions = options.extra ?? (options.probe && !args.includes("app-server") ? "unexpected" : "");
      if (prefix === "brief") { calls.push(JSON.parse(decode(suffix))); instructions = "standing"; }
      else if (prefix === "muse") { calls.push(decode(suffix)); instructions = { wink: {} }; }
      else calls.push([prefix, suffix && decode(suffix)]);
      child.stdin.write(JSON.stringify({ request, id: key, instructions }) + "\n");
    }
    assert.fail("Provider stopped before completing its writes");
  } finally { child.stdin.end(); }
}

test("Claude starts with a private system prompt, keeps other hooks and reports compaction", async () => {
  const chat = randomUUID();
  const init = { request: { subtype: "initialize", hooks: { SubagentStart: [{}], Stop: [] }, appendSystemPrompt: "old" } };
  const servers = { request: { subtype: "mcp_set_servers", servers: { "t3-code": {}, personal: {}, wink: {} } } };
  const user = { type: "user", message: { content: input } };
  const { data, calls } = await run([init, servers, user, { out: { subtype: "compact_boundary" } }], ["--session-id=" + chat]);
  assert.equal(data[0].request.appendSystemPrompt, "standing");
  assert.deepEqual(data[0].request.hooks, { Stop: [] });
  assert.deepEqual(data[1].request.servers, { personal: {}, wink: {} });
  assert.equal(data[2].message.content, "hello");
  assert.deepEqual(calls, [[chat, owner, true, true], [id, chat], { conversation: chat }]);
  for (const args of [["--resume", chat], ["--resume=" + chat]]) {
    assert.deepEqual((await run([init], args)).calls, [[chat, owner, false, true]]);
  }
});

const config = { "shell_environment_policy.set.T3CODE_THREAD_ID": owner, "mcp_servers.t3-code": {},
  "mcp_servers.t3-code-direct": {}, "mcp_servers.personal": {}, "mcp_servers.wink": {} };
const codex = ["app-server"];
test("new and forked threads get their own system text and switch to the returned id", async () => {
  for (const method of ["thread/start", "thread/fork"]) {
    const { data, calls } = await run([request(method, { config, threadId: "source" }, 0),
      { out: { id: 0, result: { thread: { id: "thread" } } } },
      request("turn/start", { threadId: "thread", additionalContext: { t3_code_tools: "old", t3_code_workspace: "folder", personal: "mine" }, input: [part(input)] }),
      { out: { method: "item/completed", params: { threadId: "thread", item: { type: "contextCompaction" } } } },
      { out: { method: "thread/compacted", params: { threadId: "thread" } } },
    ], codex, { probe: true });
    assert.equal(data[0].params.developerInstructions, "standing");
    assert.deepEqual(Object.keys(data[0].params.config), ["shell_environment_policy.set.T3CODE_THREAD_ID", "mcp_servers.personal", "mcp_servers.wink"]);
    const temporary = calls[0][0];
    assert.notEqual(temporary, "source");
    assert.deepEqual(calls, [[temporary, owner, true, false], { conversation: "thread", was: temporary },
      [id, "thread"], { conversation: "thread" }, { conversation: "thread" }]);
    assert.deepEqual(data[1].params.additionalContext, { t3_code_workspace: "folder", personal: "mine" });
    assert.deepEqual(data[1].params.input, [part("hello")]);
  }
});

test("a worker resumes the right thread, leaves its title alone and flushes a final partial echo", async () => {
  const title = request("thread/name/set", { name: "turn/start " + marker });
  const last = "last [wink-context:" + id + "]private[end-wink:" + id + "]";
  const { data, output, calls } = await run([request("thread/resume", { threadId: "thread", config }), title,
    request("turn/steer", { threadId: "thread", input: [part(input)] })], codex, { worker: true, extra: "private", last });
  assert.equal(output, "last " + marker);
  assert.deepEqual(data[1], title);
  assert.equal(data[0].params.developerInstructions, "standing");
  assert.deepEqual(calls, [["thread", owner, false, false], [id, "thread"]]);
  assert.match(data[2].params.input[0].text, /private/);
});

test("an unterminated last line reaches the client even without a marker in the output", async () => {
  const { output } = await run([request("session/prompt", { sessionId: "chat", prompt: [part(input)] })], [], { extra: "notes", last: "last line" });
  assert.equal(output, "last line");
});

test("a loaded prompt is unwrapped before pickup and only another wrapper signals compaction", async () => {
  const servers = [{ name: "t3-code" }, { name: "personal" }, { name: "wink" }];
  const params = { sessionId: "chat", mcpServers: servers };
  const wrapped = "<t3_code_instructions>other\nrules</t3_code_instructions>\n\n<user_request>\n" + input + "\n</user_request>";
  const prompt = request("session/prompt", { sessionId: "chat", prompt: [part(wrapped), part("<runtime_info>..."), { type: "image" }] });
  const { data, calls } = await run([request("session/load", params), prompt, prompt, request("session/resume", params), prompt], [], { worker: true });
  assert.deepEqual(data[0].params.mcpServers, servers.slice(1));
  assert.deepEqual(data[1].params.prompt, [part("hello"), { type: "image" }]);
  assert.deepEqual(calls, [[id, "chat"], { conversation: "chat" }, [id, "chat"], [id, "chat"]]);
});

test("Muse hides runtime instructions and preserves the saved display text", async () => {
  const { data, calls } = await run([request("session/start", { sessionId: "m", config: { mcpServers: { "t3-code": {}, mine: {} } } }),
    request("turn/start", { sessionId: "m", displayText: input, input: [part("<runtime_info>..."), part(input)] }),
    { out: { kind: "compaction" } }], ["serve", "--trust-workspace"]);
  assert.deepEqual(data[0].params.config.mcpServers, { mine: {}, wink: {} });
  assert.equal(data[1].params.displayText, input);
  assert.deepEqual(data[1].params.input, [part("hello")]);
  assert.deepEqual(calls, [owner, [id, "m"], { conversation: "m" }]);
});

test("a withdrawn report never reaches the provider and leaves the running reply open for the next message", async () => {
  const turn = { threadId: "thread", expectedTurnId: "turn", input: [part(marker + "\n")] };
  const next = request("turn/steer", { ...turn, input: [part("more")] }, 8);
  const read = { jsonrpc: "2.0", id: 7, result: { turnId: "turn" } };
  const item = { type: "userMessage", id: "report", clientId: "report", content: [] };
  for (const [args, steer, heard] of [
    [codex, request("turn/steer", { ...turn, clientUserMessageId: "report" }, 7),
      [read, { jsonrpc: "2.0", method: "item/completed", params: { threadId: "thread", turnId: "turn", item } }]],
    [["serve", "--trust-workspace"], request("turn/steer", turn, 7), [read]],
    [["--resume", randomUUID()], { type: "user", priority: "next", uuid: "report", message: { content: marker + "\n" } },
      [{ type: "command_lifecycle", command_uuid: "report", state: "started" }]],
  ]) {
    const { data, output } = await run([{ unread: steer }, next], args, { extra: false });
    assert.deepEqual(data, [next]);
    const lines = output.trim().split("\n").map(line => JSON.parse(line));
    delete lines[1]?.params.completedAtMs;
    assert.deepEqual(lines, heard);
  }
});

test("ownerless probes and malformed records pass byte for byte", async () => {
  const lines = [' { "method": "session/new", "params": { "mcpServers": [{"name":"t3-code"}] } } ',
    ' {"method":"thread/start","params":{"config":{"mcp_servers.t3-code":{}}}}', ' {"request":{"subtype":"initialize"}}', 'broken session/',
    JSON.stringify(request("thread/name/set", { name: "turn/start " + marker }))];
  for (const args of [[], ["serve"], ["--session-id=" + randomUUID()], codex]) {
    const { rows, calls } = await run(lines, args, { probe: true });
    assert.deepEqual(rows, lines);
    assert.deepEqual(calls, []);
  }
});

test("an empty pickup removes just the prefix, even when the person quotes it", async () => {
  const original = "hello " + marker;
  const { data } = await run([request("session/prompt", { sessionId: "c", prompt: [part(marker + "\n" + original)] })]);
  assert.deepEqual(data[0].params.prompt, [part(original)]);
});

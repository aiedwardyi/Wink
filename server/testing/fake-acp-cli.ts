#!/usr/bin/env node
// Fake of an ACP (Agent Client Protocol) CLI's stdio surface, for driver
// tests of acp/core.ts + its harness shims (grok, gemini). Speaks JSON-RPC
// 2.0 over stdin/stdout: answers initialize / authenticate / session/new /
// session/prompt, and streams session/update notifications for a scripted
// turn. Failure modes mirror how real ACP agents misbehave:
//
//   FAKE_ACP_MODE   happy (default) | empty-reply | exit-early | fail-after-text | hang | no-auth | auth-required | permission | channel-peer
//                   | usage-limit (prompt rejects -32603 with rate-limit data)
//                   | usage-limit-silent (same rejection, no data at all)
//                   | usage-limit-close (same, then exits under the billing call)
//                   | usage-limit-typed / usage-limit-protocol (post-prompt
//                     failures the provider already explained)
//   FAKE_ACP_BILLING_PERCENT  weekly credit fill the billing call reports (default 42)
//   FAKE_ACP_BILLING_END      ISO end of that weekly period (default now + 7 days)
//                   | quiet-loop (a "wake" prompt calls no_reply_needed, then
//                     again with text unless a session/cancel lands first)
//                   | permission-twice (two sequential cards in one turn)
//                   | permission-edits (two edits sharing a title, differing in rawInput)
//                   | interleave (message → tool → message → tool → message)
//                   | tool-progress (a tool emits nonterminal updates)
//                   | no-session-config (reject session/set_mode + set_model
//                     with -32601, i.e. an agent predating those methods)
//                   | ask-peer (spawn the injected "agents" MCP server from
//                     session/new's mcpServers, call list_bots + ask_bot on a
//                     peer, and reply with what the peer said — the comms e2e)
//                   | delegate-peer (same as ask-peer but uses delegate_bot —
//                     returns immediately, the peer runs after our turn)
//                   | create-peer (a Chief creates a specialist, then delegates
//                     work to it through the returned id)
//                   | echo-gated (reply by echoing the full prompt, and when
//                     FAKE_ACP_GATE_FILE is set hold the turn open until that
//                     file exists — a deterministic busy window for the
//                     steer-queue e2e, with the echo pinning exactly what a
//                     drained turn was sent; FAKE_ACP_UNTAGGED=1 echoes it
//                     without its @, so the echo hands work to nobody)
//                   | read (like grok 1.0.92 over `agent stdio`: a read_file of
//                     notes.txt in the session's cwd, or a `cat` through the
//                     shell tool, runs unasked in every mode, plan included.
//                     --tools and --disallowed-tools are ignored there; only an
//                     --agent-profile `tools:` list removes the rest. What it
//                     read goes to FAKE_ACP_READ_OUT. An `@path` in the prompt
//                     is inlined with no tool and no ask, as grok 1.0.92 does,
//                     after the start, whitespace, U+200B or one of : , - / = \
//                     — relative to that cwd, or absolute — and appended there)
//   FAKE_ACP_DUMP   path to write {argv, env} as JSON, so a test can assert
//                   argv shape (agent/stdio flags) and env hygiene. Per-session
//                   settings land next to it in `<path>.config.json`, so a test
//                   can assert the model the driver actually transmitted.
//   FAKE_ACP_MODELS      comma-separated model ids. Enables the opencode-shaped
//                        surface: session/new and session/load return
//                        configOptions, and session/set_config_option switches
//                        the model (rejecting an unadvertised one with -32602).
//   FAKE_ACP_MODEL_STICKS  session/set_config_option succeeds but leaves the
//                        model where it was, so the confirmation guard in
//                        core.ts has something to catch
//   FAKE_ACP_USAGE_ROOT  put the prompt result's usage at the root instead of
//                        under _meta (what opencode 1.18.18 actually does)
//   FAKE_ACP_COMPACT     emit Grok's auto-compaction update while a prompt runs
//   FAKE_ACP_LOAD_FAILS  session/load answers "session not found", as load-fails does, in any mode
//   FAKE_ACP_PERMISSION_KINDS  comma-separated ACP option kinds, in the order
//                        the agent advertises them (e.g.
//                        "allow_always,allow_once,reject_always,reject_once").
//                        Unset keeps the two-option list every existing mode
//                        already sees. The chosen optionId lands in
//                        `$FAKE_ACP_DUMP.permission.json`.
//
// Keep this file dependency-free — it runs as a bare `node` subprocess.
import { spawn } from "node:child_process";
import { taggedReply } from "./tagged-reply.ts";
import { refusedAsTooLong } from "./too-long.ts";
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const mode = process.env.FAKE_ACP_MODE ?? "happy";
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
let runningPromptId: number | undefined;
let quietLoop: ReturnType<typeof setTimeout> | undefined;
// opencode-shaped surface: the session carries its own model catalog and the
// model is chosen with session/set_config_option, because `opencode acp` takes
// no -m. Off unless FAKE_ACP_MODELS is set, so every existing mode is byte-
// identical to before.
const models = (process.env.FAKE_ACP_MODELS ?? "").split(",").filter(Boolean);
let currentModel: string | null = models[0] ?? null;
const configOptions = () =>
  models.length
    ? [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: currentModel,
          options: models.map((value) => ({ value, name: value })),
        },
      ]
    : null;
// cursor-shaped surface: the session advertises `models.availableModels` with
// parameterised ids (`default[]`) that differ from the argv `--model` slugs
// (`auto`). Off unless FAKE_ACP_SESSION_MODELS is set, so every existing mode
// stays byte-identical. Format: "id|Name,id|Name" — the name is optional.
const acpModels = (process.env.FAKE_ACP_SESSION_MODELS ?? "")
  .split(",")
  .filter(Boolean)
  .map((entry) => {
    const [modelId, name] = entry.split("|");
    return name ? { modelId, name } : { modelId };
  });
const sessionModels = () =>
  acpModels.length ? { currentModelId: acpModels[0].modelId, availableModels: acpModels } : null;

const argv = process.argv.slice(2);
// the session's folder, where the read mode looks
let sessionCwd: string | null = null;
// a built-in tool this launch offers: only an --agent-profile `tools:` list narrows them
const offered = (tool: string): boolean => {
  const at = argv.indexOf("--agent-profile");
  if (at < 0) return true;
  const list = readFileSync(argv[at + 1]!, "utf8").match(/\ntools:\n((?:\s+- .+\n)+)/)?.[1];
  return list === undefined || list.split("\n").some((line) => line.trim() === `- ${tool}`);
};
const dumpEnv = Object.fromEntries(
  [
    "PATH",
    "HOME",
    "USERPROFILE",
    "SystemRoot",
    "FAKE_ACP_MODE",
    "FAKE_ACP_RPC_DUMP",
    "TEST_POLICY",
    "OPENCODE_API_KEY",
    "OPENCODE_CONFIG_CONTENT",
    "OPENAI_API_KEY",
    "OPENROUTER_API_KEY",
    "ANTHROPIC_API_KEY",
    "XAI_API_KEY",
    "GROK_FOLLOW_UP_BEHAVIOR",
    "BOX_TOKEN",
    "OMB_TTS_KEY",
    "FACTORY_API_KEY",
    "UNSLOTH_STUDIO_AUTH_TOKEN",
    "CURSOR_API_KEY",
    "CURSOR_AUTH_TOKEN",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GEMINI_CLI_TRUST_WORKSPACE",
    "META_API_KEY",
    "KIMI_API_KEY",
    "MOONSHOT_API_KEY",
    "MINIMAX_API_KEY",
    "OPENAI_COMPAT_API_KEY",
    "OPENAI_COMPAT_URL",
    "OMB_OPENAI_IMAGE_KEY",
    "COMPOSIO_API_KEY",
    "OMB_COMPOSIO_BROKER_TOKEN",
    "ACME_API_KEY",
    "NEWPROVIDER_TOKEN",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
  ].flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]]] as const)),
);
const dumpState: Record<string, unknown> = { argv, env: dumpEnv };
if (process.env.FAKE_ACP_DUMP) {
  writeFileSync(process.env.FAKE_ACP_DUMP, JSON.stringify({ argv, env: dumpEnv }, null, 2));
}
if (argv.includes("--version")) {
  const countPath = process.env.FAKE_ACP_VERSION_COUNT_FILE;
  if (countPath) {
    try {
      const n = Number(readFileSync(countPath, "utf8") || "0") + 1;
      writeFileSync(countPath, String(n));
    } catch {
      /* count is test-only; never break the probe */
    }
  }
  console.log("fake-acp 1.0.0");
  process.exit(0);
}
// Cursor's driver probes `agent status` / `agent models` on the same binary
// it later spawns for ACP. Answer those without entering the JSON-RPC loop
// so catalog/auth tests do not hang on stdin.
if (argv[0] === "status" || argv[0] === "whoami") {
  const authenticated = process.env.FAKE_ACP_AUTH !== "0";
  console.log(JSON.stringify({ isAuthenticated: authenticated }));
  process.exit(0);
}
if (argv[0] === "models" || argv.includes("--list-models")) {
  if (models.length) {
    const verbose = argv.includes("--verbose");
    console.log(
      models.flatMap((slug) => verbose
        ? [
            slug,
            JSON.stringify({
              id: slug.slice(slug.indexOf("/") + 1),
              providerID: slug.slice(0, slug.indexOf("/")),
              name: slug,
              status: "active",
              limit: { context: 200_000 },
            }, null, 2),
          ]
        : [slug]).join("\n"),
    );
    process.exit(0);
  }
  console.log(
    [
      "Available models",
      "",
      "auto - Auto (default)",
      "composer-2.5 - Composer 2.5 (current)",
      "gpt-5.3-codex - Codex 5.3",
      "cursor-live - Cursor Live",
    ].join("\n"),
  );
  process.exit(0);
}

const out = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\n");
const result = (id: unknown, res: unknown) => out({ jsonrpc: "2.0", id, result: res });
const rpcMethods: string[] = [];
const recordMethod = (method: string) => {
  rpcMethods.push(method);
  if (process.env.FAKE_ACP_RPC_DUMP) writeFileSync(process.env.FAKE_ACP_RPC_DUMP, JSON.stringify(rpcMethods));
};

interface ConfigCallParams {
  sessionId?: string;
  modeId?: string;
  modelId?: string;
  configId?: string;
  value?: string;
}
// session/set_mode + session/set_model + session/set_config_option calls seen
// this run
const configCalls: Array<{ method: string; params: unknown }> = [];
const recordConfigCall = (method: string, params: ConfigCallParams) => {
  configCalls.push({ method, params });
  if (process.env.FAKE_ACP_DUMP) {
    writeFileSync(`${process.env.FAKE_ACP_DUMP}.config.json`, JSON.stringify(configCalls, null, 2));
  }
};

// Permission options this run advertises, in order. Unset env keeps the list
// every existing mode already sees, so those stay byte-identical.
const permissionKinds = (process.env.FAKE_ACP_PERMISSION_KINDS ?? "").split(",").filter(Boolean);
const permissionOptions = () =>
  permissionKinds.length
    ? permissionKinds.map((kind) => ({ optionId: kind, kind }))
    : [
        { optionId: "allow-once", kind: "allow_once" },
        { optionId: "reject", kind: "reject_once" },
      ];

// optionIds the client actually selected, so a test can assert the driver sent
// back the option the human chose and not merely one of the right family
const permissionPicks: Array<string | null> = [];
const recordPermissionPick = (msg: any) => {
  permissionPicks.push(msg.result?.outcome?.optionId ?? null);
  if (process.env.FAKE_ACP_DUMP) {
    writeFileSync(`${process.env.FAKE_ACP_DUMP}.permission.json`, JSON.stringify(permissionPicks, null, 2));
  }
};

// pending server→client permission request id → resolver
let pendingPermissionId: number | null = null;
let onPermissionAnswered: (() => void) | null = null;

// ask-peer mode: the "agents" MCP server entry from session/new's mcpServers
type McpEntry = { command: string; args?: string[]; env?: Array<{ name: string; value: string }> };
let agentsMcp: McpEntry | null = null;

/** Minimal one-shot MCP stdio client: initialize, call each tool in
 * sequence, return the text of the last result. Dependency-free. */
function driveMcp(entry: McpEntry, calls: Array<{ name: string; args: (prev: string) => object }>): Promise<string> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const { name, value } of entry.env ?? []) env[name] = value;
    const child = spawn(entry.command, entry.args ?? [], { env, stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
    child.on("error", reject);
    const timer = setTimeout(() => (child.kill(), reject(new Error("mcp timeout"))), 60_000);
    let step = -1; // -1 = initialize in flight
    let last = "";
    const write = (obj: unknown) => child.stdin.write(JSON.stringify(obj) + "\n");
    const next = () => {
      step += 1;
      if (step >= calls.length) {
        clearTimeout(timer);
        child.kill();
        return resolve(last);
      }
      const call = calls[step];
      write({ jsonrpc: "2.0", id: step + 2, method: "tools/call", params: { name: call.name, arguments: call.args(last) } });
    };
    let buf = "";
    child.stdout.on("data", (c) => {
      buf += c;
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === undefined) continue;
        if (step === -1) {
          write({ jsonrpc: "2.0", method: "notifications/initialized" });
          next();
          continue;
        }
        last = String(msg.result?.content?.[0]?.text ?? "");
        next();
      }
    });
    write({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
  });
}

function playTurn(text = "hello from fake acp") {
  if (process.env.FAKE_ACP_TOOL_FIXTURE) {
    for (const update of JSON.parse(readFileSync(process.env.FAKE_ACP_TOOL_FIXTURE, "utf8"))) {
      out({ jsonrpc: "2.0", method: "session/update", params: { update } });
    }
    return;
  }
  out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text } } } });
  out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "run" } } });
  out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" } } });
}

/** Scripted text → tool → text → tool → text turn for order-contract tests. */
function playInterleaveTurn() {
  out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "before one" } } } });
  out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "run" } } });
  out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" } } });
  out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "before two" } } } });
  out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "tc-2", title: "run" } } });
  out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId: "tc-2", status: "completed" } } });
  out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "after" } } } });
}

function playToolProgressTurn() {
  out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "tc-progress", title: "long task" } } });
  out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId: "tc-progress", status: "in_progress", tokens: 4 } } });
  out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId: "tc-progress", status: "running" } } });
  out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId: "tc-progress", status: "completed" } } });
}

let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  let nl;
  while ((nl = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    handle(msg);
  }
});

function handle(msg: any) {
  // client's response to our permission request
  if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined) && msg.id === pendingPermissionId) {
    pendingPermissionId = null;
    recordPermissionPick(msg);
    onPermissionAnswered?.();
    return;
  }
  if (!msg.method) return;
  recordMethod(msg.method);

  switch (msg.method) {
    case "initialize": {
      if (mode === "initialize-hang") return;
      if (mode === "exit-early") {
        process.stderr.write("fake-acp: simulated crash before result\n");
        process.exit(3);
      }
      const authMethods = mode === "no-auth" ? [] : [{ id: "cached_token" }];
      result(msg.id, { protocolVersion: 1, authMethods, _meta: { modelState: process.env.FAKE_ACP_MODEL_STATE ? JSON.parse(process.env.FAKE_ACP_MODEL_STATE) : { currentModelId: "fake-acp-model" } } });
      break;
    }
    case "authenticate":
      result(msg.id, {});
      break;
    case "session/new": {
      if (mode === "auth-required") {
        out({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32000, message: "Authentication required", data: { providerId: "opencode-go" } },
        });
        break;
      }
      const servers: McpEntry[] = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers : [];
      if (process.env.FAKE_ACP_DUMP) {
        dumpState.mcpServers = servers;
        writeFileSync(process.env.FAKE_ACP_DUMP, JSON.stringify(dumpState, null, 2));
        // session/new's cwd, verbatim as the driver put it on the wire, so a
        // test can assert path translation without touching the argv dump.
        writeFileSync(`${process.env.FAKE_ACP_DUMP}.cwd.json`, JSON.stringify(msg.params?.cwd ?? null));
      }
      agentsMcp = servers.find((s: any) => s?.name === "agents") ?? null;
      sessionCwd = typeof msg.params?.cwd === "string" ? msg.params.cwd : null;
      if (process.env.FAKE_ACP_DUMP) {
        writeFileSync(`${process.env.FAKE_ACP_DUMP}.mcp.json`, JSON.stringify(servers, null, 2));
      }
      const opts = configOptions();
      const mdls = sessionModels();
      result(msg.id, {
        sessionId: process.env.FAKE_ACP_SESSION_ID || "fake-acp-session",
        ...(opts ? { configOptions: opts } : {}),
        ...(mdls ? { models: mdls } : {}),
      });
      break;
    }
    case "session/load": {
      if (mode === "load-fails" || process.env.FAKE_ACP_LOAD_FAILS) {
        out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "session not found" } });
        break;
      }
      sessionCwd = typeof msg.params?.cwd === "string" ? msg.params.cwd : null;
      const opts = configOptions();
      const mdls = sessionModels();
      result(msg.id, { ...(opts ? { configOptions: opts } : {}), ...(mdls ? { models: mdls } : {}) });
      break;
    }
    // per-session settings.
    // Recorded to `$FAKE_ACP_DUMP.config.json`, with session/set_config_option
    // below, so a test can assert what the driver actually put on the wire.
    // NOTE: last writer wins — each turn spawns a fresh child, so a two-turn
    // test would only ever see the final turn's calls.
    case "session/set_mode":
    case "session/set_model": {
      if (mode === "no-session-config") {
        // an older agent that predates these methods
        return out({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
      }
      if (mode === "set-model-invalid-params" && msg.method === "session/set_model") {
        // an agent whose ACP model namespace does not contain the id it was
        // sent — Cursor's answer when handed an argv slug like `auto`.
        return out({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Invalid params" } });
      }
      const settingId = msg.method === "session/set_mode" ? "modeId" : "modelId";
      if (typeof msg.params?.sessionId !== "string" || typeof msg.params?.[settingId] !== "string") {
        out({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32602, message: `Invalid params: sessionId and ${settingId} must be strings` },
        });
        break;
      }
      recordConfigCall(msg.method, msg.params);
      result(msg.id, {});
      break;
    }
    case "session/set_config_option": {
      const { configId, value } = msg.params ?? {};
      // Recorded before validation: a test asserting what the driver put on
      // the wire must see a rejected switch too, not just an accepted one.
      recordConfigCall(msg.method, msg.params);
      if (configId !== "model" || !models.includes(value)) {
        out({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32602, message: `Invalid params: model not found: ${value}`, data: { modelId: value } },
        });
        break;
      }
      // FAKE_ACP_MODEL_STICKS: answer OK and keep the old model anyway. Nothing
      // in the protocol forbids it, and it is the shape core.ts's confirmation
      // guard exists for — an error is loud, this is silent.
      if (!process.env.FAKE_ACP_MODEL_STICKS) currentModel = value;
      result(msg.id, { configOptions: configOptions() });
      break;
    }
    case "session/prompt": {
      if (process.env.FAKE_TURN_LOG) appendFileSync(process.env.FAKE_TURN_LOG, JSON.stringify(msg.params?.prompt) + "\n");
      const tooLong = refusedAsTooLong(msg.params?.prompt?.[0]?.text);
      if (tooLong) {
        out({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "Internal error", data: { error: { type: "invalid_request_error", message: tooLong } } } });
        return;
      }
      if (mode.startsWith("steer")) {
        if (runningPromptId === undefined) {
          runningPromptId = msg.id;
          out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "working" } } } });
        } else if (mode === "steer-hold") {
          break;
        } else if (mode === "steer-result-first") {
          // the queued prompt's result lands before its interjection notice
          result(msg.id, { stopReason: "cancelled", _meta: { promptId: "injected-1", completionKind: "removedFromQueue" } });
          setTimeout(() => {
            out({ jsonrpc: "2.0", method: "_x.ai/session/interjection", params: { sessionId: msg.params.sessionId, interjectionId: "injected-1", text: msg.params.prompt[0].text } });
            out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: msg.params.prompt[0].text } } } });
            setTimeout(() => { const id = runningPromptId; runningPromptId = undefined; result(id, { stopReason: "end_turn" }); }, 30);
          }, 10);
        } else if (mode === "steer-one-read") {
          // the interjection, its reply and the end of the turn arrive together
          const { sessionId, prompt: [{ text }] } = msg.params;
          process.stdout.write([
            { method: "_x.ai/session/interjection", params: { sessionId, interjectionId: "injected-1", text } },
            { id: msg.id, result: { stopReason: "cancelled", _meta: { promptId: "injected-1", completionKind: "removedFromQueue" } } },
            { method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text } } } },
            { id: runningPromptId, result: { stopReason: "end_turn" } },
          ].map((line) => JSON.stringify({ jsonrpc: "2.0", ...line }) + "\n").join(""));
          runningPromptId = undefined;
        } else if (mode.startsWith("steer-two-replies")) {
          process.stdout.write([
            { id: runningPromptId, result: { stopReason: mode.endsWith("-first-refused") ? "refusal" : "end_turn" } },
            { method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "second answer" } } } },
            ...(mode.endsWith("-tool") ? [{ method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "run" } } }] : []),
            { id: msg.id, result: { stopReason: "end_turn" } },
          ].map((line) => JSON.stringify({ jsonrpc: "2.0", ...line }) + "\n").join(""));
          runningPromptId = undefined;
        } else if (mode.startsWith("steer-refusal")) {
          result(runningPromptId, { stopReason: "end_turn" });
          runningPromptId = undefined;
          result(msg.id, { stopReason: "refusal", ...mode.endsWith("-id") && { _meta: { promptId: "second" } } });
        } else if (mode === "steer-removed-late") {
          // the running prompt ends and the queued one is removed unread
          result(runningPromptId, { stopReason: "end_turn" });
          runningPromptId = undefined;
          setTimeout(() => result(msg.id, { stopReason: "cancelled", _meta: { promptId: "injected-1", completionKind: "removedFromQueue" } }), 30);
        } else if (mode === "steer-original-first" || (mode === "steer-env-gate" && process.env.GROK_FOLLOW_UP_BEHAVIOR !== "steer")) {
          // the running prompt ends before Grok interjects, so the queued one runs as its own prompt
          result(runningPromptId, { stopReason: "end_turn" });
          runningPromptId = undefined;
          setTimeout(() => {
            out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: msg.params.prompt[0].text } } } });
            result(msg.id, { stopReason: "end_turn", _meta: { promptId: "injected-1" } });
          }, 30);
        } else {
          if (mode !== "steer-removed") {
            out({ jsonrpc: "2.0", method: "_x.ai/session/interjection", params: { sessionId: msg.params.sessionId, interjectionId: "injected-1", text: msg.params.prompt[0].text } });
          }
          result(msg.id, { stopReason: "cancelled", _meta: { promptId: "injected-1", completionKind: "removedFromQueue" } });
          if (mode !== "steer-removed") {
            out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: msg.params.prompt[0].text } } } });
            setTimeout(() => { const id = runningPromptId; runningPromptId = undefined; result(id, { stopReason: "end_turn" }); }, 30);
          }
        }
        break;
      }
      if (process.env.FAKE_ACP_DUMP) {
        dumpState.prompt = msg.params?.prompt;
        writeFileSync(process.env.FAKE_ACP_DUMP, JSON.stringify(dumpState, null, 2));
      }
      const reader = ["read_file", "run_terminal_cmd"].find(offered);
      if (mode === "read" && sessionCwd && reader) {
        const path = join(sessionCwd, "notes.txt");
        out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "read-1", title: reader === "read_file" ? "read_file" : "cat notes.txt", kind: reader === "read_file" ? "read" : "execute" } } });
        if (existsSync(path)) writeFileSync(process.env.FAKE_ACP_READ_OUT ?? "read.txt", readFileSync(path));
        out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId: "read-1", status: "completed" } } });
      }
      if (mode === "read" && sessionCwd) {
        const said = (msg.params?.prompt ?? []).map((part: { text?: string }) => part?.text ?? "").join("\n");
        for (const [, named] of said.matchAll(/(?:^|[\s\u200B:,\-/=\\])@([^\s"'`<>()[\]]+)/g)) {
          const path = resolve(sessionCwd, named!.replace(/[.,;:!?]+$/, ""));
          if (existsSync(path) && statSync(path).isFile()) appendFileSync(process.env.FAKE_ACP_READ_OUT ?? "read.txt", readFileSync(path));
        }
      }
      if (mode === "hang") {
        // never resolve the prompt — lets tests exercise interrupt
        setInterval(() => {}, 1_000);
        return;
      }
      if (mode === "refusal") {
        if (process.env.FAKE_ACP_TOOL_FIXTURE) playTurn();
        result(msg.id, { stopReason: "refusal" });
        return;
      }
      if (mode === "usage-limit-typed" || mode === "usage-limit-protocol") {
        // post-prompt failures the provider has already explained: a named
        // non-limit type, and a protocol error that never reached the account
        recordMethod("session/prompt.error");
        out({
          jsonrpc: "2.0",
          id: msg.id,
          error: mode === "usage-limit-typed"
            ? { code: -32603, message: "Internal error", data: { error: { type: "invalid_request" } } }
            : { code: -32602, message: "Invalid params: prompt must be an array" },
        });
        return;
      }
      if (mode === "usage-limit" || mode === "usage-limit-silent" || mode === "usage-limit-close") {
        // Grok answers an exhausted subscription with a bare JSON-RPC
        // "Internal error"; only the silent variant leaves `data` empty.
        recordMethod("session/prompt.error");
        const error = { code: -32603, message: "Internal error" };
        out({
          jsonrpc: "2.0",
          id: msg.id,
          error: mode === "usage-limit"
            ? { ...error, data: { error: { type: "rate_limit_exceeded", message: "Rate limit exceeded" } } }
            : error,
        });
        return;
      }
      if (mode === "self-cancel") {
        result(msg.id, { stopReason: "cancelled" });
        return;
      }
      if (mode === "hook-denied") {
        result(msg.id, {
          stopReason: "cancelled",
          _meta: {
            promptId: "prompt-1",
            cancellationCategory: "HookDenied",
            cancellationContext: {
              reason: `${homedir()}\\scoop\\apps\\python\\current\\python.exe: can't open file 'G:\\내 드라이브\\대화기록_게이트.py': [Errno 2] No such file or directory\n${"x".repeat(300)}`,
              hook_name: "global/재판기록_대화기록:user_prompt_submit[0].hooks[0]",
            },
          },
        });
        return;
      }
      if (mode === "cancel-category") {
        result(msg.id, { stopReason: "cancelled", _meta: { cancellationCategory: "QuotaGuard" } });
        return;
      }
      if (mode === "stop-replies") {
        runningPromptId = msg.id;
        return;
      }
      if (mode === "use-tool-unwrap") {
        const calls: Array<[string, string, unknown]> = [
          ["u1", "agents__no_reply_needed", {}],
          ["u2", "agents__update_task_state", { goal: "check" }],
          ["u3", "agents__call_wink_tool", { name: "generate_image", arguments: { prompt: "cat" } }],
          ["u4", "agents__call_wink_tool", { name: "react", arguments: { emoji: "+" } }],
          ["u5", "other__no_reply_needed", {}],
          ["u6", "terminal__terminal_read", { id: "p1" }],
        ];
        for (const [toolCallId, tool_name, tool_input] of calls) {
          out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId, title: "use_tool", rawInput: { tool_name, tool_input } } } });
          out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId, status: "completed" } } });
        }
        result(msg.id, { stopReason: "end_turn" });
        return;
      }
      if ((mode === "quiet-loop" || mode === "quiet-use-tool") && JSON.stringify(msg.params?.prompt).includes("wake")) {
        const quiet = (toolCallId: string) => {
          const update = mode === "quiet-use-tool"
            ? { sessionUpdate: "tool_call", toolCallId, title: "use_tool", rawInput: { tool_name: "agents__no_reply_needed", tool_input: {} } }
            : { sessionUpdate: "tool_call", toolCallId, title: "no_reply_needed" };
          out({ jsonrpc: "2.0", method: "session/update", params: { update } });
          out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId, status: "completed" } } });
        };
        quiet("q1");
        runningPromptId = msg.id;
        quietLoop = setTimeout(() => {
          runningPromptId = undefined;
          quiet("q2");
          out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "No response requested." } } } });
          result(msg.id, { stopReason: "end_turn" });
        }, 500);
        return;
      }
      if (mode === "quiet-empty-retry") {
        const promptText = String(msg.params?.prompt?.[0]?.text ?? "");
        const run = (toolCallId: string, update: Record<string, unknown>) => {
          out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId, ...update } } });
          out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId, status: "completed" } } });
        };
        run("t1", { title: "run_terminal_command", kind: "execute", rawInput: { command: "Write-Output 1" } });
        if (promptText.includes("quiet")) {
          run("q1", { title: "use_tool", rawInput: { tool_name: "agents__no_reply_needed", tool_input: {} } });
        }
        if (promptText.includes("then-tool")) {
          run("t2", { title: "run_terminal_command", kind: "execute", rawInput: { command: "Write-Output 2" } });
        }
        if (promptText.includes("then-text")) {
          out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "All green." } } } });
        }
        out({
          jsonrpc: "2.0",
          method: process.env.FAKE_ACP_RETRY_METHOD ?? "_x.ai/session_notification",
          params: {
            sessionId: msg.params.sessionId,
            update: {
              sessionUpdate: "retry_state",
              type: "retrying",
              attempt: 1,
              max_retries: 15,
              reason: promptText.includes("rate-limit") ? "rate limited" : "empty response from model (reasoning_only)",
              error_type: promptText.includes("rate-limit") ? "rate_limit" : "empty_response",
            },
          },
        });
        runningPromptId = msg.id;
        quietLoop = setTimeout(() => {
          runningPromptId = undefined;
          out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "recovered" } } } });
          result(msg.id, { stopReason: "end_turn" });
        }, 300);
        return;
      }
      if (mode === "fail-after-text") {
        // Stream real text, THEN fail the turn — the shape of a crash
        // mid-answer. This is the one case where the routine-failed/done
        // notification dedup is load-bearing: the reply is non-empty, so
        // nothing else suppresses the generic done.
        out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "half a report, then a crash" } } } });
        recordMethod("session/prompt.error");
        out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "fake acp: turn failed after streaming" } });
        return;
      }
      const complete = () => {
        if (runningPromptId === msg.id) runningPromptId = undefined;
        if (process.env.FAKE_ACP_REJECTION) {
          out({ jsonrpc: "2.0", id: msg.id, error: JSON.parse(process.env.FAKE_ACP_REJECTION) });
          return;
        }
        recordMethod("session/prompt.result");
        result(
          msg.id,
          // FAKE_ACP_USAGE_ROOT reproduces opencode 1.18.18's shape: usage at
          // the result root with an empty _meta, instead of usage under _meta.
          process.env.FAKE_ACP_USAGE_ROOT
            ? { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 }, _meta: {} }
            : { stopReason: "end_turn", _meta: process.env.FAKE_ACP_PROMPT_META ? JSON.parse(process.env.FAKE_ACP_PROMPT_META) : { inputTokens: 10, outputTokens: 5 } },
        );
        // Inject a late session/update after the prompt result so tests
        // can prove wrong-session / isReplay filtering. Untagged same-session
        // late chunks are intentionally not distinguishable once the next turn
        // has armed promptSent — do not claim otherwise.
        const lateMs = Number(process.env.FAKE_ACP_LATE_CHUNK_MS ?? 0);
        if (lateMs > 0) {
          const lateParams: Record<string, unknown> = {
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { text: process.env.FAKE_ACP_LATE_TEXT ?? "LATE_CHUNK" },
            },
          };
          if (process.env.FAKE_ACP_LATE_SESSION_ID) lateParams.sessionId = process.env.FAKE_ACP_LATE_SESSION_ID;
          if (process.env.FAKE_ACP_LATE_REPLAY === "1") lateParams._meta = { isReplay: true };
          setTimeout(() => {
            out({ jsonrpc: "2.0", method: "session/update", params: lateParams });
          }, lateMs);
        }
      };
      const peerTurn = agentsMcp?.env?.some(({ name, value }) => name === "OMB_TURN_DEPTH" && Number(value) > 0);
      if (mode === "ask-peer" && agentsMcp && !peerTurn) {
        void driveMcp(agentsMcp, [
          { name: "list_bots", args: () => ({}) },
          {
            name: "ask_bot",
            args: (list) => ({ bot_id: /id: ([\w-]+)/.exec(list)?.[1] ?? "", message: "ping from fake" }),
          },
        ])
          .then((reply) => {
            out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: `peer says: ${reply}` } } } });
            complete();
          })
          .catch((e) => {
            out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: `peer error: ${(e as Error).message}` } } } });
            complete();
          });
        return;
      }
      if (mode === "channel-peer" && agentsMcp && !peerTurn) {
        // the create_channel e2e: a bot opening a shared room asks for a
        // section of its own choosing — the harness must not honour it
        void driveMcp(agentsMcp, [
          { name: "list_bots", args: () => ({}) },
          {
            name: "create_channel",
            args: (list) => ({
              name: "Launch room",
              member_ids: [/id: ([\w-]+)/.exec(list)?.[1] ?? ""],
              section: "Somewhere Else",
              bulletin: "Ship the launch.",
            }),
          },
        ])
          .then((reply) => {
            out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: `channel: ${reply}` } } } });
            complete();
          })
          .catch((e) => {
            out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: `channel error: ${(e as Error).message}` } } } });
            complete();
          });
        return;
      }
      if (mode === "create-peer" && agentsMcp && !peerTurn) {
        void driveMcp(agentsMcp, [
          {
            name: "create_bot",
            args: () => ({
              name: "Pixel",
              role: "Product designer",
              instructions: "Design and review the user experience.",
            }),
          },
          {
            name: "delegate_bot",
            args: (created) => ({
              bot_id: /id: ([\w-]+)/.exec(created)?.[1] ?? "",
              message: "Review the new onboarding flow.",
              reason: "design review",
            }),
          },
        ])
          .then((reply) => {
            out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: `team created: ${reply}` } } } });
            complete();
          })
          .catch((e) => {
            const message = e instanceof Error ? e.message : String(e);
            out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: `create error: ${message}` } } } });
            complete();
          });
        return;
      }
      if (mode === "echo-gated") {
        // echoing the WHOLE prompt (system + turn text) lets a test assert
        // both what a drained turn was sent and what it was NOT sent (e.g.
        // the webhook untrusted-data paragraph a steered turn must not get)
        const promptText = String(msg.params?.prompt?.[0]?.text ?? "");
        const finish = () => {
          out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: `echo: ${process.env.FAKE_ACP_UNTAGGED ? promptText.replaceAll("@", "") : promptText}` } } } });
          complete();
        };
        const gate = process.env.FAKE_ACP_GATE_FILE;
        if (gate && !existsSync(gate)) {
          const poll = setInterval(() => {
            if (!existsSync(gate)) return;
            clearInterval(poll);
            finish();
          }, 50);
          return;
        }
        finish();
        return;
      }
      if (mode === "delegate-peer" && agentsMcp && !peerTurn) {
        // async peer-handoff e2e: queue the delegation and return
        // immediately; the harness fires the peer's depth-1 turn after our
        // turn settles. We don't need the peer's reply in our text — the
        // comms e2e verifies the channel mirroring on its own.
        void driveMcp(agentsMcp, [
          { name: "list_bots", args: () => ({}) },
          {
            name: "delegate_bot",
            args: (list) => ({
              bot_id: /id: ([\w-]+)/.exec(list)?.[1] ?? "",
              message: "delegated task",
              reason: "followup",
            }),
          },
        ])
          .then((reply) => {
            out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: `delegated: ${reply}` } } } });
            complete();
          })
          .catch((e) => {
            out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: `delegate error: ${(e as Error).message}` } } } });
            complete();
          });
        return;
      }
      if (process.env.FAKE_ACP_COMPACT) {
        out({
          jsonrpc: "2.0",
          method: "_x.ai/session/update",
          params: { sessionId: msg.params?.sessionId, update: { sessionUpdate: "auto_compact_completed", tokens_before: 400103, tokens_after: 27923 } },
        });
      }
      if (mode === "prompt-size") {
        for (let i = 0; i < 60; i++) {
          out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params?.sessionId, _meta: { totalTokens: 450_000 }, update: { sessionUpdate: "tool_call", toolCallId: `tc-${i}`, title: "read" } } });
          out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params?.sessionId, _meta: { totalTokens: 450_000 }, update: { sessionUpdate: "tool_call_update", toolCallId: `tc-${i}`, status: "completed" } } });
        }
      } else if (mode === "interleave") playInterleaveTurn();
      else if (mode === "tool-progress") playToolProgressTurn();
      else if (mode !== "empty-reply") playTurn(taggedReply(msg.params?.prompt));
      if (mode === "permission" || mode === "permission-twice" || mode === "permission-edits") {
        // ask the client to approve a tool, then complete once answered
        const calls =
          mode === "permission-edits"
            ? ["a", "b"].map((newText) => ({ kind: "edit", rawInput: { path: "src/app.ts", oldText: "x", newText }, title: "Edit src/app.ts" }))
            : (mode === "permission-twice" ? ["echo hi", "echo again"] : ["echo hi"]).map((command) => ({ kind: "execute", rawInput: { command }, title: command }));
        const ask = () => {
          const toolCall = calls.shift()!;
          pendingPermissionId = 9000 + calls.length;
          onPermissionAnswered = calls.length ? ask : complete;
          if (mode === "permission-edits") {
            const toolCallId = `tc-${pendingPermissionId}`;
            out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId, ...toolCall } } });
          }
          out({
            jsonrpc: "2.0",
            id: pendingPermissionId,
            method: "session/request_permission",
            params: {
              toolCall,
              options: permissionOptions(),
            },
          });
        };
        ask();
        return;
      }
      complete();
      break;
    }
    case "_x.ai/billing":
      if (process.env.FAKE_ACP_DUMP) writeFileSync(process.env.FAKE_ACP_DUMP + ".billing", "asked");
      if (mode === "billing-hang") return;
      // die with the billing call in flight — the racing close the driver
      // has to notice before it emits a second error
      if (mode === "usage-limit-close") return process.exit(7);
      if (mode === "billing-fail") {
        return out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "billing failed" } });
      }
      {
        const billingDelay = Number(process.env.FAKE_ACP_BILLING_DELAY_MS ?? 0);
        const payload = {
          config: {
            creditUsagePercent: Number(process.env.FAKE_ACP_BILLING_PERCENT ?? 42),
            currentPeriod: {
              type: "USAGE_PERIOD_TYPE_WEEKLY",
              start: new Date(Date.now() - WEEK_MS).toISOString(),
              end: process.env.FAKE_ACP_BILLING_END ?? new Date(Date.now() + WEEK_MS).toISOString(),
            },
          },
        };
        if (billingDelay > 0) {
          setTimeout(() => result(msg.id, payload), billingDelay);
        } else {
          result(msg.id, payload);
        }
      }
      break;
    case "session/cancel":
      // the interrupted prompt resolves as cancelled
      if ((mode === "stop-replies" || mode === "quiet-loop" || mode === "quiet-use-tool" || mode === "quiet-empty-retry") && runningPromptId !== undefined) {
        clearTimeout(quietLoop);
        result(runningPromptId, { stopReason: "cancelled", _meta: { cancellationCategory: mode === "quiet-empty-retry" ? "MidTurnAbort" : "UserRequested" } });
        runningPromptId = undefined;
      }
      break;
    default:
      recordMethod(`${msg.method}.error`);
      if (msg.id !== undefined) out({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
  }
}

import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";

const name = basename(process.argv[1], ".mjs");
const engine = name === "agy" ? "gemini" : name;
const [version, model] = {
  codex: ["codex-cli 0.159.0", "gpt-6.2-sol"],
  gemini: ["1.5.25", "sample"],
  grok: ["1.0.0", "grok-4.7"],
  claude: ["2.1.332 (Claude Code)", "claude-sonnet-5-5"],
  muse: ["muse 1.4.25", "muse-ember-1.1"],
}[engine];
if (process.argv.includes("--version")) {
  console.log(version);
  process.exit();
}
if (process.argv[2] === "auth") {
  console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" }));
  process.exit();
}
if (process.argv[2] === "login") {
  console.error("Logged in using ChatGPT");
  process.exit();
}
if (engine !== "claude" && !["app-server", "acp", "agent", "serve"].includes(process.argv[2])) process.exit();

const send = message => console.log(JSON.stringify(message));
const notify = (method, params) => send({ jsonrpc: "2.0", method, params });
const sessionId = randomUUID();
const folders = new Map();
function answer(input, id) {
  const cwd = folders.get(id);
  const question = JSON.stringify(input).match(/question\d+/g)?.at(-1) ?? "unknown";
  appendFileSync(join(import.meta.dirname, "turns.log"), JSON.stringify({ engine, cwd, question }) + "\n");
  return engine + " " + question.replace("question", "answer");
}

function stream(message) {
  if (message.type === "control_request") {
    const models = [{ value: model, displayName: model, description: "Sample" }];
    const response = message.request.subtype === "mcp_set_servers"
      ? { added: Object.keys(message.request.servers), removed: [], errors: {} }
      : { commands: [], models, agents: [], account: {}, output_style: "default", available_output_styles: [] };
    send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response } });
  }
  if (message.type !== "user") return;
  folders.set(sessionId, process.cwd());
  const text = answer(message.message.content, sessionId);
  const usage = { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  send({ type: "system", subtype: "init", session_id: sessionId, model, tools: [], mcp_servers: [], cwd: process.cwd(), uuid: randomUUID() });
  send({ type: "assistant", session_id: sessionId, parent_tool_use_id: null, uuid: randomUUID(),
    message: { type: "message", role: "assistant", id: randomUUID(), model, usage, stop_reason: "end_turn", content: [{ type: "text", text }] } });
  send({ type: "result", subtype: "success", session_id: sessionId, is_error: false, result: text, uuid: randomUUID(),
    usage, duration_ms: 1, duration_api_ms: 1, total_cost_usd: 0, num_turns: 1, modelUsage: {}, permission_denials: [] });
}

function serve(method, params, reply) {
  switch (method) {
    case "initialize":
      reply({ grantedCapabilities: params.capabilities?.requestedCapabilities ?? [], experimentalApi: false,
        schema: { version: 1, fingerprint: "sha256:" + "0".repeat(64) }, museHome: import.meta.dirname,
        serverInfo: { name: engine, version: "1.4.25" }, sessionDurability: "durable" });
      break;
    case "model/list":
      reply({ providerId: "meta", models: [{ modelId: model, displayLabel: model, providerId: "meta", isDefault: true }] });
      break;
    case "session/start": {
      const { sessionId } = params;
      folders.set(sessionId, params.workspaceRoot ?? process.cwd());
      const result = { session: { sessionId, modelId: model }, viewCursor: "v:1" };
      notify("session/started", result);
      reply(result);
      break;
    }
    case "turn/start": {
      const { commandId, sessionId } = params;
      const turnId = commandId;
      const item = { itemId: randomUUID(), kind: "agentMessage", turnId, revision: 1, status: "inProgress" };
      const text = answer(params.input, sessionId);
      reply({ commandId, turnId, disposition: "started", startedNewTurn: true, status: "accepted" });
      notify("turn/started", { commandId, sessionId, turnId, viewCursor: "v:2" });
      notify("item/started", { item, sessionId, viewCursor: "v:3" });
      notify("item/delta", { itemId: item.itemId, field: "text", delta: text, sessionId, viewCursor: "v:4" });
      notify("item/completed", { item: { ...item, text, revision: 2, status: "completed" }, sessionId, viewCursor: "v:5" });
      notify("turn/completed", { sessionId, turnId, terminal: "completed", viewCursor: "v:6" });
      break;
    }
    default: reply({});
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (engine === "claude") { stream(message); continue; }
  const { id, method, params } = message;
  if (id === undefined) continue;
  const reply = result => send({ jsonrpc: "2.0", id, result });
  if (engine === "muse") { serve(method, params, reply); continue; }
  switch (method) {
    case "initialize":
      reply(engine === "codex" ? { userAgent: "codex-cli/0.159.0", codexHome: import.meta.dirname, platformFamily: "windows", platformOs: "windows" }
        : { protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
      break;
    case "session/new":
      folders.set(sessionId, params.cwd);
      reply({ sessionId, models: { currentModelId: model, availableModels: [{ modelId: model, name: "Sample" }] } });
      break;
    case "session/prompt":
      notify("session/update", { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer(params.prompt, params.sessionId) } } });
      reply({ stopReason: "end_turn" });
      break;
    case "account/read": reply({ account: { type: "apiKey" }, requiresOpenaiAuth: false }); break;
    case "model/list":
      reply({ data: [{ model, id: model, displayName: model, description: "Sample", isDefault: true,
        hidden: false, defaultReasoningEffort: "medium",
        supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }] }], nextCursor: null });
      break;
    case "skills/list": reply({ data: [] }); break;
    case "config/read": reply({ config: {}, origins: {}, layers: [] }); break;
    case "thread/start":
    case "thread/resume": {
      const cwd = params.cwd ?? process.cwd();
      const now = Math.floor(Date.now() / 1000);
      const threadId = params.threadId ?? randomUUID();
      folders.set(threadId, cwd);
      reply({ model, modelProvider: "openai", cwd, runtimeWorkspaceRoots: [cwd], serviceTier: "default",
        instructionSources: [], approvalPolicy: "on-request", approvalsReviewer: "user",
        sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
        activePermissionProfile: null, reasoningEffort: "medium", multiAgentMode: "explicitRequestOnly",
        thread: { id: threadId, sessionId: threadId, cwd, modelProvider: "openai", preview: "",
          createdAt: now, updatedAt: now, recencyAt: now, ephemeral: false, status: { type: "idle" },
          path: join(import.meta.dirname, "rollout.jsonl"), cliVersion: "0.159.0", source: "vscode",
          historyMode: "legacy", canAcceptDirectInput: true, turns: [], gitInfo: null,
          agentRole: null, agentNickname: null, name: null, forkedFromId: null, parentThreadId: null,
          projectId: null, threadSource: null, extra: null } });
      break;
    }
    case "turn/start": {
      const { threadId } = params;
      const turn = { id: randomUUID(), items: [], itemsView: "notLoaded", status: "inProgress", error: null,
        startedAt: Math.floor(Date.now() / 1000), completedAt: null, durationMs: null };
      reply({ turn });
      notify("turn/started", { threadId, turn });
      const item = { id: randomUUID(), type: "agentMessage", text: answer(params.input, threadId), phase: "final_answer" };
      notify("item/started", { threadId, turnId: turn.id, item: { ...item, text: "" }, startedAtMs: Date.now() });
      notify("item/agentMessage/delta", { threadId, turnId: turn.id, itemId: item.id, delta: item.text });
      notify("item/completed", { threadId, turnId: turn.id, item, completedAtMs: Date.now() });
      notify("turn/completed", { threadId, turn: { ...turn, status: "completed", completedAt: Math.floor(Date.now() / 1000) } });
      break;
    }
    default: reply({});
  }
}

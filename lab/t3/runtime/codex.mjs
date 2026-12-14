import { createHash, randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

if (process.argv.at(-1) === "--version") {
  console.log("codex-cli 0.159.0");
  process.exit(0);
}

const { HOME, CODEX_HOME } = process.env;
const trace = entry => appendFileSync(join(HOME, "fixture.ndjson"), JSON.stringify({ pid: process.pid, ...entry }) + "\n");
const write = data => process.stdout.write(JSON.stringify(data) + "\n");
const notify = (method, params) => write({ jsonrpc: "2.0", method, params });
const time = () => Math.floor(Date.now() / 1000);
const cwd = process.cwd();
const turns = new Map();
const retried = new Set();
const racing = new Set();
const models = ["gpt-5.4", "gpt-5.5"].map((model, index) => ({
  model, id: model, displayName: model, description: "Trial", isDefault: index === 0,
  hidden: false, defaultReasoningEffort: "medium",
  supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
}));

function threadStart({ threadId = randomUUID(), model = models[0].model }) {
  const now = time();
  return {
    model, modelProvider: "openai", cwd, runtimeWorkspaceRoots: [cwd], serviceTier: "default",
    instructionSources: [], approvalPolicy: "on-request", approvalsReviewer: "user",
    sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false,
      excludeTmpdirEnvVar: false, excludeSlashTmp: false },
    activePermissionProfile: null, reasoningEffort: "medium", multiAgentMode: "explicitRequestOnly",
    thread: {
      id: threadId, sessionId: threadId, cwd, modelProvider: "openai", preview: "",
      createdAt: now, updatedAt: now, recencyAt: now, ephemeral: false, status: { type: "idle" },
      path: join(CODEX_HOME, "rollout.jsonl"), cliVersion: "0.159.0", source: "vscode",
      historyMode: "legacy", canAcceptDirectInput: true, turns: [], gitInfo: null,
      agentRole: null, agentNickname: null, name: null, forkedFromId: null, parentThreadId: null,
      projectId: null, threadSource: null, extra: null,
    },
  };
}

function complete(threadId, status) {
  const turn = turns.get(threadId);
  turns.delete(threadId);
  notify("turn/completed", { threadId, turn: { ...turn, status, completedAt: time() } });
}

function answer(threadId, text) {
  const turnId = turns.get(threadId).id;
  const item = { id: randomUUID(), type: "agentMessage", text: "", phase: "final_answer" };
  const base = { threadId, turnId };
  notify("item/started", { ...base, item, startedAtMs: Date.now() });
  const delta = part => {
    item.text += part;
    notify("item/agentMessage/delta", { ...base, itemId: item.id, delta: part });
  };
  if (text === "Draft the report for Friday.") return delta("Checking the schedule. ");
  if (text === "Stop this draft.") return delta("The draft is still in progress.");
  if (text === "Pause for review.") return delta("Review underway.");
  if (text === "Finish during Stop.") {
    racing.add(turnId);
    return delta("The last line is pending.");
  }
  const finish = () => {
    if (turns.get(threadId)?.id !== turnId) return;
    notify("item/completed", { ...base, item, completedAtMs: Date.now() });
    complete(threadId, "completed");
  };
  if (text === "Use Monday instead.") {
    delta("The report is due Monday.");
    return setTimeout(finish, 2500);
  }
  delta("reply ");
  if (text === "hold") return;
  delta(text);
  finish();
}

const lines = createInterface({ input: process.stdin });
lines.on("line", line => {
  const { id, method, params = {} } = JSON.parse(line);
  if (!method) return;
  const reply = result => write({ id, result });
  const { threadId } = params;
  const text = params.input?.findLast(part => part.type === "text")?.text?.replace(/^\[T3 Code: .*?\]\n\n/, "");
  const inputHash = text && createHash("sha256").update(text).digest("hex");
  const effort = method === "turn/start" ? params.effort ?? "medium" : undefined;
  trace({ method, model: params.model, threadId, turnId: params.turnId ?? params.expectedTurnId,
    inputHash, effort, requestedEffort: params.effort });
  switch (method) {
    case "initialize":
      return reply({ userAgent: "codex-cli/0.159.0", codexHome: CODEX_HOME, platformFamily: "windows", platformOs: "windows" });
    case "account/read":
      return reply({ account: { type: "apiKey" }, requiresOpenaiAuth: false });
    case "model/list":
      return reply({ data: models, nextCursor: null });
    case "skills/list":
      return reply({ data: [] });
    case "config/read":
      return reply({ config: {}, origins: {}, layers: [] });
    case "thread/start":
    case "thread/resume":
      return reply(threadStart(params));
    case "turn/start": {
      const turn = { id: randomUUID(), items: [], itemsView: "notLoaded", status: "inProgress",
        error: null, startedAt: time(), completedAt: null, durationMs: null };
      turns.set(threadId, turn);
      reply({ turn });
      notify("turn/started", { threadId, turn });
      if (text === "question") {
        return write({ id: randomUUID(), method: "item/tool/requestUserInput",
          params: { threadId, turnId: turn.id, isBlocking: true, itemId: randomUUID(),
            questions: [{ id: "choice", header: "Confirm", question: "Continue?" }] } });
      }
      if (text === "failure" || (text === "Retry this check." && !retried.has(threadId))) {
        retried.add(threadId);
        turn.error = { message: "Scripted failure" };
        return complete(threadId, "failed");
      }
      return answer(threadId, text);
    }
    case "turn/steer":
      if (params.expectedTurnId !== turns.get(threadId)?.id) {
        return write({ id, error: { code: -32000, message: "Wrong steer target" } });
      }
      if (text === "Hold without confirming.") return reply({ turnId: params.expectedTurnId });
      notify("item/completed", { threadId, turnId: params.expectedTurnId, completedAtMs: Date.now(),
        item: { type: "userMessage", clientId: params.clientUserMessageId, id: randomUUID(), content: params.input } });
      reply({ turnId: turns.get(threadId).id });
      return answer(threadId, text);
    case "turn/interrupt":
      if (turns.get(threadId)?.id !== params.turnId) {
        return write({ id, error: { code: -32000, message: "Wrong turn" } });
      }
      reply({});
      if (racing.delete(params.turnId)) {
        trace({ method: "completed-on-interrupt" });
        return complete(threadId, "completed");
      }
      return complete(threadId, "interrupted");
    default:
      if (id !== undefined) reply({});
  }
});
lines.on("close", () => trace({ method: "exit" }));

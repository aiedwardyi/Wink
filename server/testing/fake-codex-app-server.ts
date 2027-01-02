#!/usr/bin/env node
// Fake of the codex CLI's `app-server` JSON-RPC surface, for driver
// tests. Speaks newline-delimited JSON-RPC on stdio: answers the
// initialize/thread/turn handshake, then plays a scripted turn. Like the
// real app-server, it never exits on its own — the driver kills it.
//
//   FAKE_CODEX_MODE   happy (default) | approval | resume | stream | windows-command |
//                     mcp-elicitation | logged-in-stdout | logged-out | unauthorized
//                     | bench-quiet (no tool items — latency floor)
//                     | accepted (wait for Stop before showing work)
//                     | usage-calls (two model calls: `last` per call, `total` the thread)
//                     | steer (works until a turn/steer) | steer-reject | steer-quiet (shows no work before the steer)
//                     | approval-pair (two approvals in one stdout chunk, then exits)
//   FAKE_CODEX_ELICIT  "server/tool" the mcp-elicitation asks about (default agents/list_bots);
//                     a tool behind a mounted Wink catalog is asked as agents/call_wink_tool
//   FAKE_CODEX_ASKS   JSON array of {method, params, item?}: the turn's approval requests, each after its item starts
//   FAKE_CODEX_DUMP   path to write {argv, env, calls, decision} as JSON
//   FAKE_CODEX_USAGE  JSON array of tokenUsage payloads, one
//                     thread/tokenUsage/updated per model call of the turn
//   FAKE_CODEX_USAGE_TURNS  JSON array, one FAKE_CODEX_USAGE list per turn of this process
//   FAKE_CODEX_USAGE_REPLAY  JSON tokenUsage the app-server replays after
//                     thread/resume, stamped with an earlier turn's id
//   FAKE_CODEX_MESSAGES  JSON array of {text, phase?}: the turn's agentMessage
//                     items, in place of the one default reply
//   FAKE_CODEX_FIRST  JSON array of {method, params} the turn reports before its tools
//   FAKE_CODEX_SUMMARY_FILE  JSON fixture with a body and quotes for the summary helper.
//   FAKE_CODEX_QUESTION_FILE  JSON fixture with a trigger and requestUserInput questions.
//   FAKE_CODEX_COMMENTARY  steer modes: JSON array of {text, phase?} agentMessage items
//                     the turn completes before it waits for the steer
//   FAKE_CODEX_STEERS  steer modes: JSON array, one step list per turn/steer, from accept | reject | read:<n> (names
//                     the nth steer as read) | say:<text> | work | done | fail | exit (default accept, read, work, done)
//   FAKE_CODEX_READS  steer modes: id (default, reads echo the client's id) | text (no id) | none (older: names nothing)
//   FAKE_CODEX_NO_INJECT  thread/inject_items fails, like a CLI without it
//   FAKE_CODEX_CONFIG  JSON config that config/read answers
//   FAKE_CODEX_MODELS_AFTER  path: model/list answers once this file exists
//   FAKE_CODEX_LOG_OPENED  the turn log also says which turns opened a session
//   thread/fork answers a new thread id and echoes `ephemeral`; the params land in the dump's calls
//
// Keep this file dependency-free — it runs as a bare `node` subprocess.
import { appendFileSync, existsSync, readFileSync, watch, writeFileSync, writeSync } from "node:fs";
import { taggedReply } from "./tagged-reply.ts";
import { refusedAsTooLong } from "./too-long.ts";
import { join } from "node:path";

if (process.env.FAKE_CODEX_PROFILES && process.env.CODEX_HOME) {
  try { Object.assign(process.env, JSON.parse(readFileSync(join(process.env.CODEX_HOME, "fixture.json"), "utf8"))); } catch {}
}
const mode = process.env.FAKE_CODEX_MODE ?? "happy";
const astraRejection = process.env.FAKE_CODEX_ASTRA_REJECTION;
const version = process.env.FAKE_CODEX_VERSION ?? "0.147.0";
let selectedModel: string | undefined;
let opened = false;
let thread: { sandbox?: string; developerInstructions?: string } | undefined;

if (process.argv[2] === "--version") {
  process.stdout.write(`codex-cli ${version}\n`);
  process.exit(0);
}
if (process.argv[2] === "login" && process.argv[3] === "status") {
  if (mode === "logged-out") {
    process.stderr.write("Not logged in\n");
    process.exit(1);
  }
  // Codex 0.147.0 reports a successful login on stderr; retain a mode for
  // older versions that wrote the same status on stdout.
  const statusStream = mode === "logged-in-stdout" ? process.stdout : process.stderr;
  statusStream.write("Logged in using ChatGPT\n");
  process.exit(0);
}
// startup-race script: the first FAKE_CODEX_EARLY_EXITS launches write
// FAKE_CODEX_EARLY_EXIT_MESSAGE to stderr and exit before initialize. The
// launch count lives in FAKE_CODEX_STATE, as with the transient script.
if (process.env.FAKE_CODEX_EARLY_EXITS && process.env.FAKE_CODEX_STATE) {
  let launched = 0;
  try {
    launched = Number(readFileSync(process.env.FAKE_CODEX_STATE, "utf8")) || 0;
  } catch {}
  writeFileSync(process.env.FAKE_CODEX_STATE, String(launched + 1));
  if (launched < (Number(process.env.FAKE_CODEX_EARLY_EXITS) || 0)) {
    writeSync(2, `${process.env.FAKE_CODEX_EARLY_EXIT_MESSAGE ?? "boom"}\n`);
    process.exit(1);
  }
}
const calls: Array<{ method: string; params: unknown }> = [];
const injected = new Map<string, unknown[]>();
let decision: unknown = null;
let openAsks = 0;

const out = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\n");
const notify = (method: string, params: unknown) => out({ jsonrpc: "2.0", method, params });

const dump = () => {
  if (process.env.FAKE_CODEX_DUMP) {
    writeFileSync(
      process.env.FAKE_CODEX_DUMP,
      JSON.stringify({ argv: process.argv.slice(2), env: process.env, calls, decision }, null, 2),
    );
  }
};

let turns = 0;
const finishTurn = (text = "done from fake codex") => {
  const usage = process.env.FAKE_CODEX_USAGE_TURNS ? JSON.stringify(JSON.parse(process.env.FAKE_CODEX_USAGE_TURNS)[turns++] ?? []) : process.env.FAKE_CODEX_USAGE;
  // bench-quiet never started tool items (see turn/start), so there is
  // nothing to complete — a text-only fixture turn.
  if (process.env.FAKE_CODEX_TOOL_FIXTURE) {
    for (const frame of JSON.parse(readFileSync(process.env.FAKE_CODEX_TOOL_FIXTURE, "utf8"))) {
      if (frame.type === "event_msg") out(frame);
      else notify(frame.method, frame.params);
    }
  } else if (mode !== "bench-quiet") {
    notify("item/completed", { item: { id: "i1", type: "commandExecution", status: "completed" } });
    notify("item/completed", { item: { id: "w1", type: "webSearch", status: "completed" } });
  }
  if (mode === "stream") {
    // token deltas, then the whole message — the driver must not double-emit
    notify("item/agentMessage/delta", { itemId: "m1", delta: "done from " });
    notify("item/agentMessage/delta", { itemId: "m1", delta: "fake codex" });
  }
  const messages = process.env.FAKE_CODEX_MESSAGES ? JSON.parse(process.env.FAKE_CODEX_MESSAGES) : [{ text }];
  messages.forEach((message: object, i: number) => notify("item/completed", { item: { id: `m${i + 1}`, type: "agentMessage", ...message } }));
  if (usage) {
    // like the real app-server: one report per model call, each carrying
    // that call (`last`) and the running thread total
    for (const tokenUsage of JSON.parse(usage)) {
      notify("thread/tokenUsage/updated", { threadId: "codex-thread-1", turnId: "native-turn-1", tokenUsage });
    }
  } else if (mode === "usage-calls") {
    const call = (inputTokens: number, cachedInputTokens: number, outputTokens: number) => ({ inputTokens, cachedInputTokens, outputTokens });
    notify("thread/tokenUsage/updated", {
      tokenUsage: { total: call(25_881, 11_008, 583), last: call(25_881, 11_008, 583), modelContextWindow: 258_400 },
    });
    notify("thread/tokenUsage/updated", {
      tokenUsage: { total: call(55_238, 36_352, 830), last: call(29_357, 25_344, 247), modelContextWindow: 258_400 },
    });
  } else {
    notify("thread/tokenUsage/updated", { tokenUsage: { total: { inputTokens: 7, cachedInputTokens: 4, outputTokens: 3 } } });
  }
  // ChatGPT-plan accounts get this alongside the token count; resetsAt is
  // epoch SECONDS on the wire
  if (process.env.FAKE_CODEX_RATE_LIMITS) {
    notify("account/rateLimits/updated", {
      rateLimits: {
        planType: "plus",
        primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1_790_000_000 },
        secondary: { usedPercent: 76, windowDurationMins: 10_080, resetsAt: 1_790_172_800 },
      },
    });
  }
  dump();
  notify("turn/completed", { turn: { status: "completed" } });
};

const steers: Array<{ text: string; id?: string }> = [];
const nameRead = ({ text, id }: { text: string; id?: string }) => {
  const reads = process.env.FAKE_CODEX_READS ?? "id";
  if (reads === "none") return;
  const item = { type: "userMessage", id: "u1", clientId: (reads === "id" && id) || null, content: [{ type: "text", text }] };
  for (const method of ["item/started", "item/completed"]) notify(method, { threadId: "codex-thread-1", turnId: "native-turn-1", item });
};

let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk;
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

    // response to our own server->client request (approval decision)
    if ((msg.id === 100 || msg.id === 101) && (msg.result !== undefined || msg.error !== undefined)) {
      decision = msg.result ?? { error: msg.error };
      if (process.env.FAKE_CODEX_STEPS && msg.result?.decision === "approved") appendFileSync(process.env.FAKE_CODEX_STEPS, "ran\n");
      finishTurn();
      continue;
    }

    if (msg.id >= 200 && msg.result !== undefined) {
      if (--openAsks === 0) finishTurn();
      continue;
    }

    if (msg.method) calls.push({ method: msg.method, params: msg.params ?? null });

    if (msg.method === "thread/start" || msg.method === "thread/resume") thread = msg.params;
    switch (msg.method) {
      case "initialize":
        out({ jsonrpc: "2.0", id: msg.id, result: { ok: true, userAgent: `codex/${version}` } });
        break;
      case "plugin/reconcile":
        out(process.env.FAKE_CODEX_RECONCILE_ERROR
          ? { jsonrpc: "2.0", id: msg.id, error: { code: Number(process.env.FAKE_CODEX_RECONCILE_ERROR), message: "reconcile failed" } }
          : { jsonrpc: "2.0", id: msg.id, result: { changedPlugins: [], failedRemotePluginIds: [], failedMaterializationRemotePluginIds: [] } });
        break;
      case "skills/list":
        out({ jsonrpc: "2.0", id: msg.id, result: { data: [] } });
        break;
      case "model/list":
        while (process.env.FAKE_CODEX_MODELS_AFTER && !existsSync(process.env.FAKE_CODEX_MODELS_AFTER)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        const profile = process.env.FAKE_CODEX_PLAN && JSON.parse(readFileSync(process.env.FAKE_CODEX_PLAN, "utf8"));
        if (profile?.freeModels) {
          const data = profile.freeModels.map((id: string, i: number) => ({ id, displayName: id, isDefault: !i }));
          out({ jsonrpc: "2.0", id: msg.id, result: { data, nextCursor: null } });
        } else if (process.env.FAKE_CODEX_MODEL_PAGES) {
          const pages: Array<{ nextCursor: string | null }> = JSON.parse(process.env.FAKE_CODEX_MODEL_PAGES);
          const page = msg.params?.cursor ? pages.findIndex((_, i) => pages[i - 1]?.nextCursor === msg.params.cursor) : 0;
          out({ jsonrpc: "2.0", id: msg.id, result: pages[page] });
        } else if (msg.params?.cursor === "page-2") {
          out({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              data: [
                { id: "gpt-hidden", displayName: "Hidden", hidden: true, isDefault: false },
                { id: "gpt-page-two", displayName: "GPT Page Two", hidden: false, isDefault: false },
              ],
              nextCursor: null,
            },
          });
        } else {
          out({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              data: [
                { id: "gpt-fake-default", displayName: "GPT Fake Default", hidden: false, isDefault: true },
              ],
              nextCursor: "page-2",
            },
          });
        }
        break;
      case "account/rateLimits/read": {
        const file = process.env.FAKE_CODEX_PLAN;
        if (file) {
          writeFileSync(file + ".reads", "1", { flag: "a" });
          out({ jsonrpc: "2.0", id: msg.id, result: { rateLimits: JSON.parse(readFileSync(file, "utf8")) } });
        } else out({ jsonrpc: "2.0", id: msg.id, result: {} });
        break;
      }
      case "account/read": {
        let apiKey = false;
        if (process.env.CODEX_HOME) {
          try { apiKey = JSON.parse(readFileSync(join(process.env.CODEX_HOME, "auth.json"), "utf8")).auth_mode === "apikey"; } catch {}
        }
        out({ jsonrpc: "2.0", id: msg.id, result: { account: mode === "logged-out" ? null : apiKey ? { type: "apiKey" } : { type: "chatgpt", email: process.env.FAKE_CODEX_EMAIL ?? "fixture@example.test", planType: "pro" } } });
        break;
      }
      case "thread/resume":
        if (mode === "resume" || mode === "steer-resume") {
          selectedModel = msg.params?.model;
          out({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: msg.params?.threadId } } });
          if (process.env.FAKE_CODEX_USAGE_REPLAY) {
            notify("thread/tokenUsage/updated", {
              threadId: msg.params?.threadId,
              turnId: "codex-turn-earlier",
              tokenUsage: JSON.parse(process.env.FAKE_CODEX_USAGE_REPLAY),
            });
          }
        } else {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: -1, message: "no such thread" } });
        }
        break;
      case "thread/start": {
        selectedModel = msg.params?.model;
        opened = true;
        const ready = () => out({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "codex-thread-1" }, model: astraRejection || process.env.FAKE_CODEX_PROFILES ? selectedModel : "fake-codex-model" } });
        const gate = process.env.FAKE_CODEX_THREAD_GATE;
        if (!gate) ready();
        else {
          const watcher = watch(gate, () => {
            if (!existsSync(join(gate, "release"))) return;
            watcher.close();
            ready();
          });
          writeFileSync(join(gate, "ready"), "");
        }
        break;
      }
      case "config/read":
        out({ jsonrpc: "2.0", id: msg.id, result: { config: JSON.parse(process.env.FAKE_CODEX_CONFIG ?? "{}") } });
        break;
      case "thread/fork":
        out({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "codex-fork-1", ephemeral: msg.params?.ephemeral === true }, model: "fake-codex-model" } });
        break;
      case "thread/inject_items":
        if (mode === "disconnect-history") {
          dump();
          process.exit(0);
        }
        if ((process.env.FAKE_CODEX_PLAN || process.env.FAKE_CODEX_TURN_LOG) && !process.env.FAKE_CODEX_NO_INJECT) {
          const { threadId, items } = msg.params;
          injected.set(threadId, [...injected.get(threadId) ?? [], ...items]);
        }
        out(process.env.FAKE_CODEX_NO_INJECT
          ? { jsonrpc: "2.0", id: msg.id, error: { code: Number(process.env.FAKE_CODEX_NO_INJECT) < 0 ? Number(process.env.FAKE_CODEX_NO_INJECT) : -32601, message: "injection failed" } }
          : { jsonrpc: "2.0", id: msg.id, result: {} });
        break;
      case "turn/interrupt":
        dump();
        if (mode !== "steer-no-completion") notify("turn/completed", { turn: { id: "native-turn-1", status: "interrupted" } });
        out({ jsonrpc: "2.0", id: msg.id, result: {} });
        break;
      case "turn/steer": {
        if (mode === "steer-reject" || msg.params.expectedTurnId !== "native-turn-1") {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "turn mismatch" } });
          break;
        }
        const text = msg.params.input[0].text;
        const nth = steers.push({ text, id: msg.params.clientUserMessageId }) - 1;
        const steps: string[] = JSON.parse(process.env.FAKE_CODEX_STEERS ?? "[]")[nth] ?? ["accept", `read:${nth}`, "work", "done"];
        for (const step of steps) {
          if (step === "accept") out({ jsonrpc: "2.0", id: msg.id, result: { turnId: "native-turn-1" } });
          else if (step === "reject") out({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "no active turn to steer" } });
          else if (step === "work") notify("item/agentMessage/delta", { delta: text });
          else if (step === "other-work") notify("item/agentMessage/delta", { delta: "Still checking the first file" });
          else if (step === "done") setTimeout(finishTurn, 30);
          else if (step === "fail") setTimeout(() => notify("turn/completed", { turn: { status: "failed", error: { message: "stream closed" } } }), 30);
          else if (step === "exit") setTimeout(() => process.exit(1), 30);
          else if (step.startsWith("say:")) notify("item/completed", { item: { id: `said-${nth}`, type: "agentMessage", phase: "final_answer", text: step.slice("say:".length) } });
          else nameRead(steers[Number(step.slice("read:".length))]!);
        }
        break;
      }
      case "turn/start": {
        const history = injected.get(msg.params.threadId) ?? [];
        injected.delete(msg.params.threadId);
        if (process.env.FAKE_CODEX_TURN_LOG) {
          appendFileSync(process.env.FAKE_CODEX_TURN_LOG, JSON.stringify({ model: selectedModel, text: msg.params?.input?.[0]?.text, ...(history.length && { history }), ...(process.env.FAKE_CODEX_LOG_OPENED && opened && { opened }) }) + "\n");
          opened = false;
        }
        const refuse = process.env.FAKE_CODEX_REFUSE;
        if (mode === "refused" || (refuse && msg.params?.input?.[0]?.text?.includes(refuse))) {
          out({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "native-turn-1" } } });
          const error = { codex_error_info: "cyber_policy", message: "refusal" };
          dump();
          out({ type: "event_msg", payload: { type: "task_complete", turn_id: "native-turn-1", last_agent_message: null, error } });
          notify("turn/completed", { turn: { id: "native-turn-1", status: "failed", last_agent_message: null, error } });
          break;
        }
        const tooLong = refusedAsTooLong(msg.params?.input?.[0]?.text);
        if (tooLong) {
          out({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "native-turn-1" } } });
          const error = { message: tooLong, codexErrorInfo: "contextWindowExceeded" };
          notify("error", { error, willRetry: false, threadId: "codex-thread-1", turnId: "native-turn-1" });
          notify("turn/completed", { turn: { status: "failed", error } });
          break;
        }
        if (selectedModel === "gpt-6.3-astra" && astraRejection) {
          const message = readFileSync(astraRejection, "utf8");
          if (message) {
            out({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "native-turn-1" } } });
            const error = { message, codexErrorInfo: "badRequest" };
            notify("error", { error, willRetry: false, threadId: "codex-thread-1", turnId: "native-turn-1" });
            notify("turn/completed", { turn: { status: "failed", error } });
            break;
          }
        }
        const plan = process.env.FAKE_CODEX_PLAN;
        if (plan) {
          const rateLimits = JSON.parse(readFileSync(plan, "utf8"));
          writeFileSync(plan + ".turns", JSON.stringify([...history, ...msg.params.input]) + "\n", { flag: "a" });
          if (existsSync(plan + ".error")) {
            const { partial, ...error } = JSON.parse(readFileSync(plan + ".error", "utf8"));
            out({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "blocked" } } });
            notify("turn/started", { turn: { id: "blocked" } });
            if (partial) notify("item/agentMessage/delta", { itemId: "m1", delta: partial });
            if (error.codex_error_info) {
              out({ type: "event_msg", payload: { type: "task_complete", turn_id: "blocked", last_agent_message: null, error } });
              break;
            }
            notify("error", { error, willRetry: false });
            notify("turn/completed", { turn: { status: "failed", error } });
            break;
          }
          if (rateLimits.planType === "free" && !(rateLimits.freeModels ?? ["gpt-6-luna"]).includes(selectedModel)) {
            const error = { codexErrorInfo: "usageLimitExceeded", message: "To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus." };
            out({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "ended" } } });
            notify("turn/started", { turn: { id: "ended" } });
            notify("error", { error, willRetry: false });
            notify("turn/completed", { turn: { status: "failed", error } });
            break;
          }
          const spent = [rateLimits.primary, rateLimits.secondary].find(window => window?.usedPercent >= 100);
          if (spent) {
            out({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "limited" } } });
            notify("turn/started", { turn: { id: "limited" } });
            notify("account/rateLimits/updated", { rateLimits });
            notify("turn/completed", { turn: { status: "failed", error: { codexErrorInfo: "usageLimitExceeded", message: "Plan spent", resets_at: spent.resetsAt } } });
            break;
          }
        }
        if (mode === "text-rate-limited") {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "HTTP 429", data: { codexErrorInfo: "usageLimitExceeded" } } });
          break;
        }
        if (mode === "unauthorized") {
          out({
            jsonrpc: "2.0",
            id: msg.id,
            error: {
              code: -32603,
              message: "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header",
            },
          });
          break;
        }
        // transient-failure script for retry tests. FAKE_CODEX_TRANSIENTS is
        // how many launches fail transiently; the launch count lives in a
        // state FILE because child processes cannot mutate the parent's env.
        // FAKE_CODEX_PARTIAL_FAILS makes the FIRST failing turn stream a text
        // delta first, so the partial-output guard has something to see.
        if (process.env.FAKE_CODEX_TRANSIENTS && process.env.FAKE_CODEX_STATE) {
          let launched = 0;
          try {
            launched = Number(readFileSync(process.env.FAKE_CODEX_STATE, "utf8")) || 0;
          } catch {}
          const quota = Number(process.env.FAKE_CODEX_TRANSIENTS) || 0;
          writeFileSync(process.env.FAKE_CODEX_STATE, String(launched + 1));
          if (launched < quota) {
            if (mode === "prior-answer") {
              notify("turn/started", { turn: { id: "native-turn-1" } });
              notify("item/completed", { turnId: "prior", item: { id: "m0", type: "agentMessage", phase: "final_answer", text: "old" } });
            }
            if (mode === "late-answer" || mode === "late-tool" || mode === "late-dynamic") {
              notify("turn/started", { turn: { id: "native-turn-1" } });
              if (mode === "late-answer") {
                notify("item/agentMessage/delta", { itemId: "m1", delta: "done" });
                notify("item/completed", { item: { id: "m1", type: "agentMessage", phase: "final_answer", text: "done" } });
              } else if (mode === "late-dynamic") {
                notify("item/completed", { item: { id: "call", type: "dynamicToolCall", status: "completed" } });
              } else {
                notify("item/completed", { item: { id: "cmd", type: "commandExecution", command: "echo done", status: "completed", exitCode: 0 } });
              }
            }
            if (process.env.FAKE_CODEX_PARTIAL_FAILS) {
              out({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
              notify("item/agentMessage/delta", { itemId: "m1", delta: "half an answer" });
              notify("turn/completed", { turn: { status: "failed", error: { message: "provider overloaded, try again" } } });
              break;
            }
            out({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32603, message: "provider returned 503: upstream capacity exceeded" },
            });
            // a retired attempt keeps talking until its kill lands
            if (process.env.FAKE_CODEX_LATE_COMPLETE) {
              const late = setInterval(() => notify("turn/completed", { turn: { status: "completed" } }), 5);
              setTimeout(() => clearInterval(late), 400);
            }
            break;
          }
        }
        if (mode === "refusal-with-start") {
          const ack = { jsonrpc: "2.0", id: msg.id, result: { turn: { id: "same" } } };
          const end = { type: "event_msg", payload: { type: "task_complete", turn_id: "same", last_agent_message: null, error: { codex_error_info: "cyber_policy" } } };
          process.stdout.write(JSON.stringify(ack) + "\n" + JSON.stringify(end) + "\n");
          notify("turn/completed", { turn: { id: "same", status: "failed" } });
          break;
        }
        out({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "native-turn-1" } } });
        notify("turn/started", { threadId: "codex-thread-1", turn: { id: "native-turn-1" } });
        if (mode === "accepted") {
          notify("thread/tokenUsage/updated", { tokenUsage: { total: { inputTokens: 7, outputTokens: 0 } } });
          break;
        }
        for (const { method, params } of JSON.parse(process.env.FAKE_CODEX_FIRST ?? "[]")) notify(method, params);
        const prompt = msg.params.input?.[0]?.text ?? "";
        const summaryFile = process.env.FAKE_CODEX_SUMMARY_FILE;
        if (summaryFile && prompt.endsWith("\n</new_history>")) {
          const { body, quotes }: { body: string; quotes: string[] } = JSON.parse(readFileSync(summaryFile, "utf8"));
          // Background summaries must not overwrite the chat turn's dump.
          const batch = String(process.pid).padStart(8, "0");
          const text = ["SUMMARY", `Review batch ${batch}`, body, ...quotes.filter((line) => prompt.includes(line))].join("\n");
          writeFileSync(`${summaryFile}.${batch}`, text);
          notify("item/completed", { item: { id: "m1", type: "agentMessage", text, phase: "final_answer" } });
          notify("turn/completed", { turn: { status: "completed" } });
          break;
        }
        const questionFixture = process.env.FAKE_CODEX_QUESTION_FILE;
        if (questionFixture) {
          const { trigger, questions } = JSON.parse(readFileSync(questionFixture, "utf8"));
          if (prompt.endsWith(trigger)) {
            out({ jsonrpc: "2.0", id: 101, method: "item/tool/requestUserInput", params: { questions } });
            break;
          }
        }
        if (mode === "steer-resume" && calls.some(call => call.method === "thread/resume")) {
          notify("item/completed", { item: { type: "agentMessage", text: "reply to " + prompt } });
          notify("turn/completed", { turn: { status: "completed" } });
          break;
        }
        if (mode.startsWith("steer")) {
          nameRead({ text: prompt });
          if (mode === "steer-compacting") notify("item/started", { turnId: "native-turn-1", item: { type: "contextCompaction", id: "compact" } });
          if (mode === "steer-quiet") {
            notify("thread/tokenUsage/updated", { tokenUsage: { total: { inputTokens: 7, outputTokens: 0 } } });
            break;
          }
          notify("item/agentMessage/delta", { delta: "working" });
          for (const [i, message] of JSON.parse(process.env.FAKE_CODEX_COMMENTARY ?? "[]").entries()) notify("item/completed", { item: { id: `c${i + 1}`, type: "agentMessage", ...message } });
          break;
        }
        const command = mode === "windows-command"
          ? [
              "\"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\"",
              "-Command",
              `\"Get-Content -Raw -LiteralPath 'C:\\Users\\Ada\\workspaces\\${"very-long-folder\\".repeat(8)}NOTES.md'\"`,
            ].join(" ")
          : "ls -la";
        if (mode !== "bench-quiet" && !process.env.FAKE_CODEX_TOOL_FIXTURE) {
          notify("item/started", { item: { id: "i1", type: "commandExecution", command } });
          notify("item/started", { item: { id: "w1", type: "webSearch", query: "OpenMausBot" } });
        }
        if (mode === "mcp-elicitation") {
          const [serverName, named] = (process.env.FAKE_CODEX_ELICIT ?? "agents/list_bots").split("/");
          // with the catalog mounted the model reaches these only through the gateway (tool-catalog.ts OPTIONAL)
          const hidden = ["create_bot", "create_channel", "generate_image", "call_api", "request_credential", "usage_status", "pc_load", "link_room_fix", "post_to_group", "post_to_owner", "board_search", "board_post", "wake_me", "web_read"];
          const tool = serverName === "agents" && process.env.WINK_MCP_AGENTS_OMB_WINK_TOOL_CATALOG === "1" && hidden.includes(named) ? "call_wink_tool" : named;
          out({
            jsonrpc: "2.0",
            id: 101,
            method: "mcpServer/elicitation/request",
            params: {
              serverName,
              mode: "form",
              _meta: { codex_approval_kind: "mcp_tool_call", tool_params: {} },
              message: `Allow the ${serverName} MCP server to run tool "${tool}"?`,
              requestedSchema: { type: "object", properties: {} },
            },
          });
        } else if (process.env.FAKE_CODEX_ASKS) {
          for (const { item, method, params } of JSON.parse(process.env.FAKE_CODEX_ASKS)) {
            if (item) notify("item/started", { item });
            out({ jsonrpc: "2.0", id: 200 + openAsks++, method, params });
          }
        } else if (mode === "approval-pair") {
          const ask = (id: number) => JSON.stringify({ jsonrpc: "2.0", id, method: "execCommandApproval", params: { command: "rm -rf scratch" } });
          writeSync(1, `${ask(100)}\n${ask(101)}\n`);
          process.exit(0);
        } else if (mode === "approval" || mode === "windows-command" || (process.env.FAKE_CODEX_APPROVAL && JSON.stringify(msg.params.input).includes(process.env.FAKE_CODEX_APPROVAL))) {
          const approvalCommand = mode === "windows-command" ? command : "rm -rf scratch";
          out({ jsonrpc: "2.0", id: 100, method: "execCommandApproval", params: { command: approvalCommand } });
          // turn continues from the approval response handler above
        } else {
          const reply = taggedReply(msg.params.input, thread);
          // Leave the command open until the test has switched and queued sends.
          const gate = process.env.FAKE_CODEX_TOOL_GATE;
          if (gate && existsSync(gate)) {
            const poll = setInterval(() => {
              if (existsSync(gate)) return;
              clearInterval(poll);
              finishTurn(reply);
            }, 10);
          } else finishTurn(reply);
        }
        break;
      }
      default:
        if (msg.id !== undefined) out({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  }
});

// match the real app-server: stay alive until killed
setInterval(() => {}, 1_000);

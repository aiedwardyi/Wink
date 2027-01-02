#!/usr/bin/env node
// Fake of the claude CLI's stream-json surface, for driver tests.
// Reads the prompt from stdin (one stream-json line), then plays a
// scripted session. Failure modes are toggled by env var, mirroring how
// the real thing misbehaves:
//
//   FAKE_CLAUDE_MODE   happy (default) | exit-early | resume-fails | resume-fails-multiline
//                      | resume-fails-unknown | resume-fails-real | hang | malformed
//                      | stream (partial-message text deltas before the
//                        whole-message frame, plus subagent noise to drop)
//                      | edit (a Write then a Bash, gated like the real CLI)
//                      | wink-tool (FAKE_CLAUDE_TOOL, gated the same way; running
//                        it writes ran-tool.txt)
//                      | read (a Read of notes.txt in the cwd, gated the same way;
//                        what it read goes to FAKE_CLAUDE_READ_OUT;
//                        FAKE_CLAUDE_READ_TOOL names another read tool, e.g. LSP)
//                      | bench-quiet (text only, no tool_use — latency floor)
//                      | late-wake (wakes after `result` and asks for a Bash)
//                      | subagent-wake (a subagent's final lands after `result`,
//                        then the parent wakes and replies itself)
//                      | late-after-stop (hangs; prints one more reply once stopped)
//                      | late-steer (a steer that misses the final request is
//                        answered as its own query after `result`)
//                      | fail-steer (the turn fails with a steer still queued;
//                        FAKE_CLAUDE_FAIL_STEER: "" answers it as its own query
//                        after the error `result`, like the real CLI; "exit"
//                        dies first; "carried" fails the request that took it)
//                      | background-task | foreground-task (the first turn
//                        starts task-1 with is_backgrounded true / false)
//                      | background-hang (starts background task-1, then hangs)
//                      | narration-notice (summaries on one message id, then a
//                        tool_use; waits and logs steers before the next request)
//                      | narration-only (summary, same message id, no tool_use)
//                      | narration-plain (text and a tool, narration not flagged)
//                      | narration-subagent (flagged narration on a subagent)
//                      | narration-next-response (summary, then a tool_use on
//                        a new message id)
//                      | narration-repeat (two summarized tool responses; a
//                        mid-turn message may arrive between them)
//                      | narration-tag (FAKE_CLAUDE_NARRATION_TEXT as the
//                        summary, then a tool_use)
//                      | usage-calls (two main calls and a subagent's, each
//                        with its own usage; modelUsage names the windows)
//                      | think-steer (thinks with no tool; a line written
//                        after `requesting` misses the reply unless an
//                        interrupt aborts it first)
//                      | command (a Bash runs until FAKE_CLAUDE_TASK_GATE
//                        exists; background_tasks moves it once registered)
//   FAKE_CLAUDE_COMMAND  command only: late / late-two (registered at the
//                      first / second mid-turn line) | pair (two run at once)
//                      | batch (a Read follows in the same message) | helper
//                      | web | old (refuses the move) | hold (never answers
//                      it) | exit (dies on it) | die (dies as the command ends)
//   FAKE_CLAUDE_COMMAND_FAIL  command only: a moved command ends with exit 1
//   FAKE_CLAUDE_INTERRUPT  think-steer only: late (finish the reply before
//                      reading the interrupt) | lag (one text delta after the
//                      ack) | hold (ack, never end) | drops (end, run nothing)
//                      | tool (start a tool block; a steer rides the next request)
//   FAKE_CLAUDE_THINK_MS  think-steer only: ms from `requesting` to the
//                      natural reply on the first query of a session
//                      started without --resume (default 400; later
//                      queries and resumed sessions keep 400)
//   FAKE_CLAUDE_FOLD_MS  think-steer only: ms after the interrupt to fold
//                      queued steers (default 20)
//   FAKE_CLAUDE_STDIN_LOG  path; each stdin line's type is appended, a
//                      control request as its subtype
//   FAKE_CLAUDE_EFFORT_LOG  path; the effort of each scripted main call is
//                      appended: --effort, then what apply_flag_settings set
//   FAKE_CLAUDE_EFFORT_REPLY  how apply_flag_settings is answered: success
//                      (default; applied at once, like the real CLI) | error
//                      | none (never answered) | crash (success, then a
//                      503-shaped exit before the turn's result)
//   FAKE_CLAUDE_MODEL_REPLY  how set_model is answered: success (default;
//                      echoed first as a replayed user line, like 2.1.332;
//                      later inits and replies name the new model) | error | none
//   FAKE_CLAUDE_MODEL_GATE  path; set_model is answered once it exists
//   FAKE_CLAUDE_USAGE  path; once it exists, usage-calls reads {first, last,
//                      window} from it each turn: the two main calls' prompts
//                      and the main model's window
//   FAKE_CLAUDE_STEER_LOG  path; those seven modes write
//                      { beforeRequest: string[] } after the steer window
//   FAKE_CLAUDE_TASK_GATE  path; once it exists, a background task-1 finishes
//                      and its notification wakes the CLI after `result`
//   FAKE_CLAUDE_WAKE_RESULT  path; after init wait for "ok", "fail" or "empty"
//   FAKE_CLAUDE_WAKE_DELAY_MS  ms between that notification and the wake's init;
//                      "never" sends the notification and no wake
//   FAKE_CLAUDE_NOTIFY_REPEAT_MS  ms between replays of that same notification,
//                      until the process exits
//   FAKE_CLAUDE_USER_ALLOW  tools the user's own settings.json allows, e.g.
//                      "Write,Bash" — only `edit` reads it
//   FAKE_CLAUDE_DUMP   path to write {argv, env, prompt, mcpConfig} as JSON,
//                      so the test can assert on argv shape and env hygiene.
//                      Turns overwrite it; text generation creates it only
//                      when missing, preserving the last turn's dump.
//                      mcpConfig is read back from the --mcp-config file the
//                      way the real CLI reads it — the driver writes it to a
//                      private temp file and deletes it when the turn settles,
//                      so a test cannot open it after the fact.
//   FAKE_CLAUDE_REPLY_FIXTURE  path to a JSON array of recorded stream-json
//                      messages, written after init in place of the reply. Before a
//                      compact_boundary the SessionStart callbacks `initialize` named
//                      for "compact" are asked, all at once, as 2.1.358 does. Its `ask`
//                      names other parts or another session, takes every ask back
//                      (cancel), or leaves the boundary itself out (dropped).
//                      A {wait} holds the rest back that many ms
//   FAKE_CLAUDE_COMPACT_LOG  path; what those callbacks answered, one JSON array
//                      of {id, response} per shortening or tool_hook frame
//   FAKE_CLAUDE_HELPER_REPLY  path; what a one-shot helper answers, its prompts
//                      go to <path>.asked
//   FAKE_CLAUDE_TAGS   path; while it exists, it holds how many more fixture
//                      replies keep their @: the ones after that tag nobody
//   FAKE_CLAUDE_AUTH   in (default) | out | unsupported | malformed |
//                      inherited-api-key — what `auth status` reports
//   FAKE_CLAUDE_AUTH_FILE  path; while it exists, its JSON is what `auth status`
//                      prints, read per call so a test can switch accounts live
//   FAKE_CLAUDE_PROMPT_LOG  path; every stdin message is appended as a JSON
//                      line {pid, argv, systemPrompt, text}, so a test sees
//                      what each turn of a retained process was sent
//   FAKE_CLAUDE_INIT_REPLY  error: refuse an `initialize` control request
//   FAKE_CLAUDE_GET_USAGE  path to the JSON a `get_usage` control request
//                      answers with; FAKE_USAGE_CALLS gets that path per answer
//   FAKE_CLAUDE_USAGE_GATE  path; `get_usage` is answered once it exists
//   FAKE_CLAUDE_RENEW  token endpoint URL: at start the CLI redeems the
//                      refreshToken in $CLAUDE_CONFIG_DIR/.credentials.json
//                      there and saves what it answers, as the real CLI renews
//                      an expired login; stdin's end GETs <URL>/eof, and the
//                      process exits only once that save is done
//   FAKE_CLAUDE_EAGER_INIT  path; a session process prints `init` before any
//                      stdin, then writes its pid here
//   FAKE_CLAUDE_SPAWN_LOG  path; a session process appends {pid, argv} as a
//                      JSON line when it starts, before any stdin
//   FAKE_CLAUDE_HOLD_DIR  path. The last hold:<name> in a prompt writes
//                      {pid, argv} to <dir>/<name>.argv and waits for <dir>/<name>.
//                      A partial:<words> after it streams first as one text
//                      delta, dashes as spaces. A last:<name> says the reply as
//                      its last words, and the result waits for <dir>/<name>.
//                      <name>.steps beside it (JSON {name, input, content,
//                      is_error}[]) is played once before that hold.
//                      <name>.stream, written while it holds, is one text delta and
//                      <name>.say one whole message.
//                      A summary:<name> in a one-shot helper's prompt waits the
//                      same way, and the helper says <name>.say
//   FAKE_CLAUDE_HOLD_TOOL  1: bracket a hold with a Read call and its result
//   FAKE_CLAUDE_SIGNED_OUT  a word; a prompt holding it is answered "Not logged in",
//                      as auth-recovery is, while the other prompts run as usual
//   FAKE_CLAUDE_REJECT_FLAG  a flag the text helper rejects the way an older
//                      CLI's Commander does: unknown option, exit 1
//   FAKE_CLAUDE_VERBOSE  1: the json helper prints every message as one array,
//                      as the real CLI does with "verbose": true in its config
//   FAKE_CLAUDE_HOOKS  1: run SessionStart (once per process) and UserPromptSubmit
//                      command hooks loaded the way 2.1.326 loads them: each
//                      --setting-sources file (the last flag wins; user,project,local
//                      when none), enabled installed plugins, --plugin-dir and --settings
//   FAKE_CLAUDE_FORK_MODE / FAKE_CLAUDE_FORK_FIXTURE  what a --fork-session
//                      process plays in place of FAKE_CLAUDE_MODE (default
//                      happy) / FAKE_CLAUDE_REPLY_FIXTURE
//
// Keep this file dependency-free — it runs as a bare `node` subprocess.
import { randomUUID } from "node:crypto";
import { taggedReply, teamJob } from "./tagged-reply.ts";
import { refusedAsTooLong } from "./too-long.ts";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { writeFileAtomic } from "../atomic.ts";
import { execSync, spawn } from "node:child_process";
import { connect, createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

// A profile fixture lets one server run independent fake subscriptions.
if (process.env.FAKE_CLAUDE_PROFILES && process.env.CLAUDE_CONFIG_DIR) {
  const profile = join(process.env.CLAUDE_CONFIG_DIR, "fixture.json");
  if (existsSync(profile)) Object.assign(process.env, JSON.parse(readFileSync(profile, "utf8")));
}
if (process.env.FAKE_CLAUDE_CLOCK) {
  process.env.CLOCK_FILE = process.env.FAKE_CLAUDE_CLOCK;
  await import("./clock-hook.ts");
}
const home = homedir();
const forked = process.argv.includes("--fork-session");
const mode = (forked ? process.env.FAKE_CLAUDE_FORK_MODE : process.env.FAKE_CLAUDE_MODE) ?? "happy";
const replyFixture = forked ? process.env.FAKE_CLAUDE_FORK_FIXTURE : process.env.FAKE_CLAUDE_REPLY_FIXTURE;
let recorded: string | undefined;
const authReady = Boolean(process.env.FAKE_CLAUDE_AUTH_GATE && existsSync(process.env.FAKE_CLAUDE_AUTH_GATE));

const argv = process.argv.slice(2);
const argAfter = (flag: string): string | null => {
  const i = argv.indexOf(flag);
  return i === -1 ? null : (argv[i + 1] ?? null);
};

const systemPromptPath = argAfter("--append-system-prompt-file");
let systemPrompt = systemPromptPath ? readFileSync(systemPromptPath, "utf8") : argAfter("--append-system-prompt");

const out = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\n");

// Snapshot probes: both answer on argv alone and exit without reading stdin.
if (argv[0] === "--version") {
  process.stdout.write("2.1.232 (Claude Code)\n");
  process.exit(0);
}

const answerAuth = async (body: string, code = 0) => {
  await new Promise<void>((done) => process.stdout.write(body, () => done()));
  process.exit(code);
};
const authFile = process.env.FAKE_CLAUDE_AUTH_FILE;
if (argv[0] === "auth" && argv[1] === "status" && authFile && existsSync(authFile)) {
  await answerAuth(readFileSync(authFile, "utf8"));
} else if (argv[0] === "auth" && argv[1] === "status") {
  const auth = process.env.FAKE_CLAUDE_AUTH ?? "in";
  if (auth === "unsupported") {
    process.stderr.write("error: unknown command 'auth'\n");
    process.exit(1);
  }
  if (auth === "malformed") {
    process.stdout.write("not json\n");
    process.exit(0);
  }
  const loggedIn = auth === "in" || (auth === "inherited-api-key" && Boolean(process.env.ANTHROPIC_API_KEY));
  await answerAuth(
    JSON.stringify({ loggedIn, authMethod: loggedIn ? "claude.ai" : "none", apiProvider: "firstParty" }) + "\n",
    auth === "out" ? 1 : 0,
  );
}

// One-shot helper mode used by generateText/reviewPermission. The prompt is
// deliberately read from stdin so sensitive review text never appears in
// argv or process listings.
if (argAfter("--output-format") === "json" || argv.includes("--safe-mode")) {
  const rejected = process.env.FAKE_CLAUDE_REJECT_FLAG;
  if (rejected && argv.includes(rejected)) {
    process.stderr.write(`error: unknown option '${rejected}'\n`);
    process.exit(1);
  }
  const prompt = await new Promise<string>((resolve) => {
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { input += chunk; });
    process.stdin.on("end", () => resolve(input));
  });
  if (process.env.FAKE_CLAUDE_DUMP) {
    try {
      writeFileSync(
        process.env.FAKE_CLAUDE_DUMP,
        JSON.stringify({ pid: process.pid, argv, env: process.env, prompt, mcpConfig: null }, null, 2),
        { flag: "wx" },
      );
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
  }
  const delayMs = Number(process.env.FAKE_CLAUDE_GENERATE_DELAY_MS ?? 0);
  if (Number.isFinite(delayMs) && delayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  const answers = process.env.FAKE_CLAUDE_HELPER_REPLY;
  if (process.env.FAKE_CLAUDE_HELPER_FAILURE) {
    const { stdout, stderr, exitCode } = JSON.parse(process.env.FAKE_CLAUDE_HELPER_FAILURE);
    writeFileSync(2, stderr);
    writeFileSync(1, stdout);
    process.exit(exitCode);
  }
  if (answers) appendFileSync(`${answers}.asked`, `${JSON.stringify(prompt)}\n`);
  // a group's short answer: logged, held and answered like a turn
  const asked = argv.includes("stream-json") && prompt.includes("[Newest lines in the group]") ? String(JSON.parse(prompt).message.content) : undefined;
  if (asked && process.env.FAKE_CLAUDE_PROMPT_LOG) appendFileSync(process.env.FAKE_CLAUDE_PROMPT_LOG, JSON.stringify({ pid: process.pid, argv, systemPrompt: argAfter("--system-prompt") ?? "", text: asked }) + "\n");
  const summary = !asked && process.env.FAKE_CLAUDE_HOLD_DIR && /\bsummary:([\w-]+)/.exec(prompt)?.[1];
  if (summary) writeFileSync(join(process.env.FAKE_CLAUDE_HOLD_DIR!, summary + ".argv"), "");
  const hold = summary || (asked && process.env.FAKE_CLAUDE_HOLD_DIR && [...asked.matchAll(/\bhold:([\w-]+)/g)].at(-1)?.[1]);
  while (hold && !existsSync(join(process.env.FAKE_CLAUDE_HOLD_DIR!, hold))) await new Promise((resolve) => setTimeout(resolve, 20));
  const said = summary ? readFileSync(join(process.env.FAKE_CLAUDE_HOLD_DIR!, summary + ".say"), "utf8") : asked && process.env.FAKE_CLAUDE_REPLY_FIXTURE && JSON.parse(readFileSync(process.env.FAKE_CLAUDE_REPLY_FIXTURE, "utf8")).at(-1).result;
  const result = { type: "result", subtype: "success", is_error: false, result: said || (answers && existsSync(answers) ? readFileSync(answers, "utf8") : "fake generated text"), usage: { input_tokens: 2, cache_creation_input_tokens: 468, cache_read_input_tokens: 5718, output_tokens: 1436 } };
  const reply = process.env.FAKE_CLAUDE_VERBOSE === "1"
    ? [{ type: "system", subtype: "init", model: "claude-haiku-5-5" }, { type: "assistant", message: { content: [{ type: "text", text: "fake generated text" }] } }, result]
    : result;
  process.stdout.write(`${JSON.stringify(reply)}\n`);
  // A CLI that has answered and is still closing: stays until it is killed.
  if (process.env.FAKE_CLAUDE_GENERATE_LINGER === "1") await new Promise(() => setInterval(() => {}, 60_000));
  process.exit(0);
}

// late-after-stop: Stop force-kills the CLI tree on Windows (taskkill /F)
// while it ends stdin, so the fake itself cannot be relied on to outlive the
// kill and speak. A speaker process that holds our stdout says the late reply
// once we are gone, however we died. A relay launches it and exits, so the
// speaker is outside the tree taskkill /T walks; on POSIX it is detached from
// the process group Stop signals. It connects to a socket we listen on: the
// connection closing is our death, and its arrival is the ready signal we
// wait for before emitting anything, so a test cannot stop the turn first.
const lateRole = process.env.FAKE_CLAUDE_LATE_ROLE;
if (lateRole === "relay") {
  spawn(process.execPath, [...process.execArgv, process.argv[1]], {
    env: { ...process.env, FAKE_CLAUDE_LATE_ROLE: "speaker" },
    stdio: ["ignore", "inherit", "ignore"],
    detached: true,
    windowsHide: true,
  }).unref();
  process.exit(0);
}
if (lateRole === "speaker") {
  process.stdout.on("error", () => process.exit(0));
  const link = connect(process.env.FAKE_CLAUDE_LATE_SOCKET ?? "");
  link.on("error", () => {});
  link.resume();
  link.once("close", () => {
    out({ type: "assistant", message: { content: [{ type: "text", text: "LATE AFTER STOP" }] } });
    process.stdout.write(JSON.stringify({ type: "system", subtype: "thinking_tokens", estimated_tokens: 1 }) + "\n", () => process.exit(0));
  });
  // hold the rest of the module back: the speaker plays no turns
  await new Promise(() => {});
} else if (mode === "late-after-stop") {
  const socketPath = process.platform === "win32"
    ? `\\\\.\\pipe\\fake-claude-late-${process.pid}-${randomUUID()}`
    : join(tmpdir(), `fake-claude-late-${process.pid}-${randomUUID().slice(0, 8)}.sock`);
  const server = createServer();
  // a kill before the speaker connects (a probe or prewarm the harness drops)
  // would leave the socket file behind
  const dropSocket = () => {
    if (process.platform !== "win32") rmSync(socketPath, { force: true });
  };
  const killedEarly = () => {
    dropSocket();
    process.exit(143);
  };
  process.once("SIGTERM", killedEarly);
  process.once("exit", dropSocket);
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const linked = new Promise<void>((resolve) => server.once("connection", () => resolve()));
  spawn(process.execPath, [...process.execArgv, process.argv[1]], {
    env: { ...process.env, FAKE_CLAUDE_LATE_ROLE: "relay", FAKE_CLAUDE_LATE_SOCKET: socketPath },
    stdio: ["ignore", "inherit", "ignore"],
    windowsHide: true,
  });
  await linked;
  // the live link needs no path, and Stop's SIGTERM must kill us outright
  process.off("SIGTERM", killedEarly);
  dropSocket();
}

// Line-driven, like the real CLI under --input-format stream-json: each user
// message starts a turn; a message that arrives WHILE a turn is playing is
// folded into it (the real CLI delivers it before the next model call — the
// harness calls that a steer); the process stays alive with stdin open and
// exits only when stdin ends. `slow` leaves a gap between the tool result
// and the reply so a test can steer into it.
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type StdinLine = {
  type?: string; request_id?: string; response?: { request_id?: string; response?: JsonValue };
  request?: { subtype?: string; tool_use_id?: string; settings?: { effortLevel?: string }; appendSystemPrompt?: string; model?: string; hooks?: Partial<Record<"SessionStart" | "PostToolUse", Array<{ matcher?: string; hookCallbackIds: string[] }>>> };
};
let compactHooks: string[] = [];
const compactUsage = process.env.FAKE_CLAUDE_CONTEXT_USAGE && JSON.parse(process.env.FAKE_CLAUDE_CONTEXT_USAGE);
const hookAnswers = new Map<string, (response: JsonValue) => void>();
const askCompactHooks = async (helper: string | undefined, ask: { parts?: number[]; session?: string; cancel?: boolean } = {}) => {
  const answers = await Promise.all((ask.parts?.map((part) => compactHooks[part]!) ?? compactHooks).map((id) => new Promise<{ id: string; response: JsonValue }>((resolve) => {
    const requestId = randomUUID();
    hookAnswers.set(requestId, (response) => {
      if (ask.cancel) out({ type: "control_cancel_request", request_id: requestId });
      resolve({ id, response });
    });
    out({ type: "control_request", request_id: requestId, request: { subtype: "hook_callback", callback_id: id,
      input: { session_id: ask.session ?? sessionId, hook_event_name: "SessionStart", source: "compact", model, ...(helper && { agent_id: helper }) } } });
  })));
  if (process.env.FAKE_CLAUDE_COMPACT_LOG) appendFileSync(process.env.FAKE_CLAUDE_COMPACT_LOG, JSON.stringify(answers) + "\n");
};
let toolHooks: Array<{ matcher?: string; hookCallbackIds: string[] }> = [];
/** A tool call's hooks; with `until`, tools go on until one hands text over. */
const askToolHooks = async ({ until, ...input }: { tool_name: string; until?: boolean }): Promise<void> => {
  const answers = await Promise.all(toolHooks.filter(({ matcher }) => !matcher || new RegExp(matcher).test(input.tool_name)).flatMap(({ hookCallbackIds }) => hookCallbackIds).map((id) => new Promise<{ id: string; response: JsonValue }>((resolve) => {
    const requestId = randomUUID();
    hookAnswers.set(requestId, (response) => resolve({ id, response }));
    out({ type: "control_request", request_id: requestId, request: { subtype: "hook_callback", callback_id: id, input: { session_id: sessionId, hook_event_name: "PostToolUse", ...input } } });
  })));
  if (until && !JSON.stringify(answers).includes("additionalContext")) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    return askToolHooks({ until, ...input });
  }
  if (process.env.FAKE_CLAUDE_COMPACT_LOG) appendFileSync(process.env.FAKE_CLAUDE_COMPACT_LOG, JSON.stringify(answers) + "\n");
};
const sessionId = forked ? (argAfter("--session-id") ?? `${argAfter("--resume")}-fork`) : (argAfter("--resume") ?? argAfter("--session-id") ?? "fake-session");
let model = argAfter("--model") ?? "claude-fake";
let effort = argAfter("--effort");
let dumped = false;
let turnRunning = false;
let steered: string[] = [];
let stdinEnded = false;
let steerGateArmed = false;
let onSteer: (() => void) | null = null;
let lateSteerAnswered = false;
let completedCost = 0;

function meteredCost(cost: number) {
  completedCost += cost;
  return {
    total_cost_usd: completedCost,
    model_usage_since_last_result: { [model]: { costUSD: cost } },
  };
}
if (process.env.FAKE_CLAUDE_SPAWN_LOG && argv[0] !== "auth") appendFileSync(process.env.FAKE_CLAUDE_SPAWN_LOG, JSON.stringify({ pid: process.pid, argv }) + "\n");
if (process.env.FAKE_CLAUDE_EAGER_INIT) {
  out({ type: "system", subtype: "init", session_id: sessionId, model });
  writeFileAtomic(process.env.FAKE_CLAUDE_EAGER_INIT, String(process.pid));
}

// Ownership-race fixture: after accepting the first prompt, stop consuming
// stdin until the test creates this file. A large second write then leaves
// adapter.steer() genuinely pending while the first turn settles and another
// HTTP request deletes or switches the bot.
const armSteerGate = () => {
  const gate = process.env.FAKE_CLAUDE_STEER_GATE;
  if (!gate || steerGateArmed) return;
  steerGateArmed = true;
  process.stdin.pause();
  const poll = setInterval(() => {
    if (!existsSync(gate)) return;
    clearInterval(poll);
    process.stdin.resume();
  }, 10);
};

const promptText = (prompt: JsonValue): string => {
  const m = prompt && typeof prompt === "object" && !Array.isArray(prompt) ? (prompt as { message?: { content?: unknown } }).message : undefined;
  return typeof m?.content === "string" ? m.content : "";
};

const finishIfDone = () => {
  if (stdinEnded && !turnRunning) process.exit(0);
};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const logSteers = () => {
  const path = process.env.FAKE_CLAUDE_STEER_LOG;
  if (path) writeFileSync(path, JSON.stringify({ beforeRequest: steered.slice() }));
};

const scriptResult = () => {
  out({ type: "result", is_error: false, stop_reason: "end_turn", ...meteredCost(0.01), usage: { input_tokens: 10, cache_read_input_tokens: 2, output_tokens: 5 } });
  turnRunning = false;
  finishIfDone();
};

// Lengths are duplicated in claude.test.ts, which asserts the 600-char cap.
const playNarrationScript = async () => {
  const thinking = (text: string) => ({ type: "thinking", thinking: text, signature: "sig" });
  const bash = (id: string, command: string) => ({ type: "tool_use", id, name: "Bash", input: { command } });
  try {
    if (mode === "narration-notice") {
      const part1 = `https://example.com/a/${"a".repeat(478)}`;
      const part2 = "b".repeat(200);
      out({ type: "assistant", message: { id: "msg-0", content: [thinking("private reasoning")] } });
      out({ type: "assistant", narration_block_indexes: [0], message: { id: "msg-1", content: [thinking(part1)] } });
      out({
        type: "assistant",
        narration_block_indexes: [0],
        message: { id: "msg-1", content: [thinking(part2), bash("tu-1", "echo hi")] },
      });
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-1", is_error: false }] } });
      const started = Date.now();
      while (steered.length === 0 && Date.now() - started < 2_000) await pause(10);
      await pause(30);
      logSteers();
      // A text echo of stdin must not become a chat item.
      if (steered[0]) out({ type: "user", message: { role: "user", content: [{ type: "text", text: steered[0] }] } });
      out({ type: "system", subtype: "status", status: "requesting" });
      out({ type: "assistant", message: { id: "msg-2", content: [{ type: "text", text: "next request done" }] } });
    } else if (mode === "narration-only") {
      out({ type: "assistant", narration_block_indexes: [0], message: { id: "msg-1", content: [thinking("only a summary")] } });
      out({ type: "assistant", message: { id: "msg-1", content: [{ type: "text", text: "final answer" }] } });
      await pause(800);
      logSteers();
    } else if (mode === "narration-plain") {
      out({
        type: "assistant",
        message: {
          id: "msg-1",
          content: [thinking("private reasoning"), { type: "text", text: "plain reply" }, bash("tu-1", "echo hi")],
        },
      });
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-1", is_error: false }] } });
      await pause(800);
      logSteers();
      out({ type: "system", subtype: "status", status: "requesting" });
      out({ type: "assistant", message: { id: "msg-2", content: [{ type: "text", text: "done" }] } });
    } else if (mode === "narration-subagent") {
      out({
        type: "assistant",
        parent_tool_use_id: "task-1",
        narration_block_indexes: [0],
        message: { id: "msg-sub", content: [thinking("SUBAGENT NARRATION")] },
      });
      out({
        type: "assistant",
        parent_tool_use_id: "task-1",
        message: { id: "msg-sub", content: [bash("tu-sub", "echo sub")] },
      });
      out({ type: "assistant", message: { id: "msg-main", content: [bash("tu-1", "echo main")] } });
      await pause(800);
      logSteers();
    } else if (mode === "narration-next-response") {
      out({ type: "assistant", narration_block_indexes: [0], message: { id: "msg-1", content: [thinking("stale summary")] } });
      out({ type: "system", subtype: "status", status: "requesting" });
      out({ type: "assistant", message: { id: "msg-2", content: [bash("tu-1", "echo hi")] } });
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-1", is_error: false }] } });
      await pause(800);
      logSteers();
      out({ type: "system", subtype: "status", status: "requesting" });
      out({ type: "assistant", message: { id: "msg-3", content: [{ type: "text", text: "done" }] } });
    } else if (mode === "narration-repeat") {
      const waitSteers = async (n: number, ms: number) => {
        const started = Date.now();
        while (steered.length < n && Date.now() - started < ms) await pause(10);
      };
      out({ type: "assistant", narration_block_indexes: [0], message: { id: "msg-1", content: [thinking("first summary"), bash("tu-1", "echo one")] } });
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-1", is_error: false }] } });
      await waitSteers(1, 2_000);
      await waitSteers(2, 600);
      out({ type: "system", subtype: "status", status: "requesting" });
      out({ type: "assistant", narration_block_indexes: [0], message: { id: "msg-2", content: [thinking("second summary"), bash("tu-2", "echo two")] } });
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-2", is_error: false }] } });
      await waitSteers(steered.length + 1, 600);
      await pause(30);
      logSteers();
      out({ type: "system", subtype: "status", status: "requesting" });
      out({ type: "assistant", message: { id: "msg-3", content: [{ type: "text", text: "done" }] } });
    } else if (mode === "narration-tag") {
      const summary = process.env.FAKE_CLAUDE_NARRATION_TEXT ?? "";
      out({ type: "assistant", narration_block_indexes: [0], message: { id: "msg-1", content: [thinking(summary), bash("tu-1", "echo hi")] } });
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-1", is_error: false }] } });
      const started = Date.now();
      while (steered.length === 0 && Date.now() - started < 2_000) await pause(10);
      await pause(30);
      logSteers();
      out({ type: "system", subtype: "status", status: "requesting" });
      out({ type: "assistant", message: { id: "msg-2", content: [{ type: "text", text: "done" }] } });
    }
  } finally {
    scriptResult();
  }
};

// The real CLI's order, checked against 2.1.x: a --settings ask rule beats
// the user's allow list, which beats the permission mode; anything left
// goes to the --permission-prompt-tool, which forwards to Orbit's broker.
// Under the ask rules, a read tool on a path inside the cwd runs in any mode.
const allowedBy = (rules: string | null | undefined, tool: string): boolean =>
  (rules ?? "").split(",").some((rule) => rule === tool || (rule.startsWith("mcp__") && tool.startsWith(`${rule}__`)));
const READ_TOOLS = ["Read", "Glob", "Grep", "LSP"];
const insideCwd = (path: string): boolean => {
  const rel = relative(process.cwd(), resolve(path));
  return !rel.startsWith("..") && !isAbsolute(rel);
};
const needsPrompt = (tool: string, input: { [key: string]: JsonValue } = {}): boolean => {
  const settings = argAfter("--settings");
  const askRules: unknown = settings ? JSON.parse(settings)?.permissions?.ask : undefined;
  if (Array.isArray(askRules) && askRules.includes(tool)) return true;
  if (READ_TOOLS.includes(tool) && insideCwd(String(input.file_path ?? input.path ?? "."))) return false;
  if (allowedBy(process.env.FAKE_CLAUDE_USER_ALLOW, tool) || allowedBy(argAfter("--allowedTools"), tool)) return false;
  const permissionMode = argAfter("--permission-mode");
  if (permissionMode === "bypassPermissions") return false;
  return !(permissionMode === "acceptEdits" && tool === "Write");
};

const askBroker = (socketPath: string, tool: string, input: { [key: string]: JsonValue }): Promise<string> =>
  new Promise((resolve) => {
    const conn = connect(socketPath);
    let settled = false;
    const settle = (behavior: string) => {
      if (settled) return;
      settled = true;
      conn.end();
      resolve(behavior);
    };
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      try {
        settle(String(JSON.parse(buf.slice(0, nl)).behavior));
      } catch {
        settle("deny");
      }
    });
    conn.on("error", () => settle("deny"));
    conn.on("close", () => settle("deny"));
    conn.write(JSON.stringify({ t: "ask", id: randomUUID(), tool, input }) + "\n");
  });

type HookLayer = { hooks?: { [event: string]: Array<{ hooks?: Array<{ type?: string; command?: string }> }> }; enabledPlugins?: { [id: string]: boolean } };
const readLayer = (path: string): HookLayer | null => {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
};
let sessionHooksRan = false;
const runSettingHooks = () => {
  if (process.env.FAKE_CLAUDE_HOOKS !== "1") return;
  const at = argv.lastIndexOf("--setting-sources");
  const sources = (at === -1 ? "user,project,local" : argv[at + 1] ?? "").split(",").filter(Boolean);
  const userDir = process.env.CLAUDE_CONFIG_DIR ?? join(home, ".claude");
  const files: { [source: string]: string } = { user: join(userDir, "settings.json"), project: join(process.cwd(), ".claude", "settings.json"), local: join(process.cwd(), ".claude", "settings.local.json") };
  const layers = sources.flatMap((source) => readLayer(files[source] ?? "") ?? []);
  const inline = argAfter("--settings");
  if (inline) layers.push(JSON.parse(inline));
  const enabled: { [id: string]: boolean } = Object.assign({}, ...layers.map((layer) => layer.enabledPlugins ?? {}));
  const installed = (readLayer(join(userDir, "plugins", "installed_plugins.json")) as { plugins?: { [id: string]: Array<{ installPath: string }> } } | null)?.plugins ?? {};
  const pluginDirs = [
    ...Object.keys(enabled).filter((id) => enabled[id]).flatMap((id) => (installed[id] ?? []).map((entry) => entry.installPath)),
    ...argv.flatMap((arg, i) => (arg === "--plugin-dir" ? [argv[i + 1] ?? ""] : [])),
  ];
  const all = [...layers, ...pluginDirs.flatMap((dir) => readLayer(join(dir, "hooks", "hooks.json")) ?? [])];
  const events = sessionHooksRan ? ["UserPromptSubmit"] : ["SessionStart", "UserPromptSubmit"];
  sessionHooksRan = true;
  for (const event of events) {
    for (const hook of all.flatMap((layer) => layer.hooks?.[event] ?? []).flatMap((entry) => entry.hooks ?? [])) {
      if (hook.type === "command" && hook.command) execSync(hook.command, { input: JSON.stringify({ session_id: sessionId, hook_event_name: event, cwd: process.cwd() }), windowsHide: true });
    }
  }
};

// --settings PreToolUse hooks run before the permission check; a deny wins.
const hookDecision = (tool: string, input: { [key: string]: JsonValue }): string | null => {
  const settings = argAfter("--settings");
  const hooks: Array<{ hooks?: Array<{ command?: string }> }> = (settings ? JSON.parse(settings)?.hooks?.PreToolUse : undefined) ?? [];
  let decision: string | null = null;
  for (const command of hooks.flatMap((entry) => entry.hooks ?? []).map((hook) => hook.command).filter(Boolean)) {
    const payload = JSON.stringify({ session_id: sessionId, hook_event_name: "PreToolUse", cwd: process.cwd(), tool_name: tool, tool_input: input });
    const said = JSON.parse(execSync(command!, { input: payload, encoding: "utf8", windowsHide: true }) || "{}")?.hookSpecificOutput?.permissionDecision;
    if (said === "deny") return "deny";
    if (said === "allow") decision = "allow";
  }
  return decision;
};

// A retained process outlives the temporary launch file.
const launchConfig = argAfter("--mcp-config");
const teamConfig = process.env.FAKE_TEAM_HOME && launchConfig ? JSON.parse(readFileSync(launchConfig, "utf8")) : undefined;
let toolConfig = teamConfig;
const playTools = async (tools: Array<[id: string, name: string, input: { [key: string]: JsonValue }, run: () => void]>, answer?: () => string | undefined) => {
  // the driver deletes this file when the first turn settles
  toolConfig ??= JSON.parse(readFileSync(launchConfig ?? "", "utf8"));
  const socketPath = String(toolConfig.mcpServers.ogb.args[1]);
  const denials: string[] = [];
  const useTool = async (id: string, name: string, input: { [key: string]: JsonValue }, run: () => void) => {
    out({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
    const behavior = (argAfter("--disallowedTools") ?? "").split(",").includes(name) ? "deny" : hookDecision(name, input) ?? (needsPrompt(name, input) ? await askBroker(socketPath, name, input) : "allow");
    if (behavior !== "allow") denials.push(name);
    if (behavior === "allow") run();
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: behavior !== "allow" }] } });
  };
  for (const [id, name, input, run] of tools) await useTool(id, name, input, run);
  if (answer) out({ type: "assistant", message: { content: [{ type: "text", text: denials.length ? "Denied " + denials.join(", ") : answer() }] } });
  out({ type: "result", is_error: false, stop_reason: "end_turn", ...meteredCost(0.01), usage: { input_tokens: 10, output_tokens: 5 }, permission_denials: denials });
  turnRunning = false;
  finishIfDone();
};

// `late-wake`: after the first turn's result the process wakes on its own,
// the way a finished background Bash task restarts the real CLI, and asks
// the broker for another Bash call before settling again. A steer folds into
// its reply the way `slow` does.
let lateWakeScheduled = false;
const playLateWake = async (socketPath: string) => {
  turnRunning = true;
  steered = [];
  out({ type: "system", subtype: "init", session_id: `${sessionId}-woken`, model });
  out({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu-late", name: "Bash", input: { command: "echo late" } }] } });
  const behavior = await askBroker(socketPath, "Bash", { command: "echo late" });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-late", is_error: behavior !== "allow" }] } });
  out({ type: "system", subtype: "status", status: "requesting" });
  const tail = steered.length ? ` + steered: ${steered.join(" | ")}` : "";
  out({ type: "assistant", message: { content: [{ type: "text", text: `background ${behavior}${tail}` }] } });
  out({ type: "result", is_error: false, stop_reason: "end_turn", ...meteredCost(0.01), usage: { input_tokens: 10, output_tokens: 5 } });
  turnRunning = false;
  finishIfDone();
};

// `subagent-wake`: the live order seen in the real CLI log. A Task's final
// report arrives after `result`, then the parent's notification wakes it.
let subagentWakeScheduled = false;
const playSubagentWake = () => {
  turnRunning = true;
  out({ type: "assistant", parent_tool_use_id: "task-1", message: { content: [{ type: "text", text: "SUBAGENT FINAL" }] } });
  out({ type: "system", subtype: "init", session_id: sessionId, model });
  out({ type: "assistant", message: { content: [{ type: "text", text: "research done" }] } });
  out({ type: "result", is_error: false, stop_reason: "end_turn", ...meteredCost(0.01), usage: { input_tokens: 10, output_tokens: 5 } });
  turnRunning = false;
  finishIfDone();
};

// `background-task`: the live order seen in the real CLI log. The task
// outlives its turn; its notification lands between turns, then the parent
// wakes and replies itself.
let taskStarted = false;
const playTaskWake = (tasks: [toolUseId: string, taskId: string][] = [["tu-task", "task-1"]]) => {
  turnRunning = true;
  const [status, summary] = process.env.FAKE_CLAUDE_COMMAND_FAIL ? ["failed", 'Background command "npm test" failed with exit code 1'] : ["completed", "fake task"];
  const notify = () => {
    for (const [toolUseId, taskId] of tasks) out({ type: "system", subtype: "task_notification", task_id: taskId, tool_use_id: toolUseId, status, output_file: "", summary, session_id: sessionId });
  };
  notify();
  if (process.env.FAKE_CLAUDE_NOTIFY_REPEAT_MS) setInterval(notify, Number(process.env.FAKE_CLAUDE_NOTIFY_REPEAT_MS));
  const delay = process.env.FAKE_CLAUDE_WAKE_DELAY_MS;
  if (delay === "never") {
    turnRunning = false;
    finishIfDone();
    return;
  }
  if (delay) setTimeout(playWakeReply, Number(delay));
  else playWakeReply();
};
const playWakeReply = () => {
  out({ type: "system", subtype: "init", session_id: sessionId, model });
  out({ type: "system", subtype: "status", status: "requesting" });
  const path = process.env.FAKE_CLAUDE_WAKE_RESULT;
  if (!path) return finishWake("ok");
  const poll = setInterval(() => {
    if (!existsSync(path)) return;
    const result = readFileSync(path, "utf8");
    if (!result) return;
    clearInterval(poll);
    finishWake(result);
  }, 10);
};
const finishWake = (result: string) => {
  if (result === "ok") out({ type: "assistant", message: { content: [{ type: "text", text: "background task done" }] } });
  out({ type: "result", is_error: result === "fail", stop_reason: "end_turn", ...meteredCost(0.01), usage: { input_tokens: 10, output_tokens: 5 } });
  turnRunning = false;
  finishIfDone();
};
const watchTaskGate = () => {
  const gate = process.env.FAKE_CLAUDE_TASK_GATE;
  if (!gate) return;
  const poll = setInterval(() => {
    if (!existsSync(gate)) return;
    clearInterval(poll);
    playTaskWake();
  }, 10);
};

// `think-steer`, after the steer-merge probe's real runs. A line that lands
// before `requesting` rides that request; a later one misses the reply and
// runs as its own query after `result` (r1). An interrupt instead acks,
// ends the reply with an error `result` and answers every queued line in one
// query, the first message still in its history (r3-r5).
let onInterrupt: ((requestId: string) => void) | null = null;
let thinkPinSpent = false;
const ackInterrupt = (requestId: string) =>
  out({ type: "control_response", response: { subtype: "success", request_id: requestId, response: { still_queued: [] } } });
const answerFlagSettings = (requestId: string, effortLevel: string | undefined) => {
  const how = process.env.FAKE_CLAUDE_EFFORT_REPLY;
  if (how === "none") return;
  if (how === "error") return out({ type: "control_response", response: { subtype: "error", request_id: requestId, error: "unsupported" } });
  effort = effortLevel ?? effort;
  out({ type: "control_response", response: { subtype: "success", request_id: requestId } });
  if (how === "crash") {
    setTimeout(() => process.stderr.write("claude: API error (503): service temporarily unavailable\n", () => process.exit(5)), 100);
  }
};
const answerUsage = (requestId: string, source: string) => {
  const gate = process.env.FAKE_CLAUDE_USAGE_GATE;
  if (gate && !existsSync(gate)) return void setTimeout(answerUsage, 10, requestId, source);
  if (process.env.FAKE_USAGE_CALLS) appendFileSync(process.env.FAKE_USAGE_CALLS, `${source}\n`);
  out({ type: "control_response", response: { subtype: "success", request_id: requestId, response: usageReply(source) } });
};
const answerSetModel = (requestId: string, next: string | undefined) => {
  const how = process.env.FAKE_CLAUDE_MODEL_REPLY;
  if (how === "none") return;
  const gate = process.env.FAKE_CLAUDE_MODEL_GATE;
  if (gate && !existsSync(gate)) return void setTimeout(answerSetModel, 10, requestId, next);
  if (how === "error") return out({ type: "control_response", response: { subtype: "error", request_id: requestId, error: "unsupported" } });
  model = next ?? model;
  out({ type: "user", message: { role: "user", content: `<local-command-stdout>Set model to \`${model}\`</local-command-stdout>` }, session_id: sessionId, isReplay: true });
  out({ type: "control_response", response: { subtype: "success", request_id: requestId, response: { model } } });
};
const logEffort = () => {
  if (process.env.FAKE_CLAUDE_EFFORT_LOG) appendFileSync(process.env.FAKE_CLAUDE_EFFORT_LOG, `${effort ?? ""}\n`);
};
const playThinkSteer = (prompt: JsonValue) => {
  const how = process.env.FAKE_CLAUDE_INTERRUPT;
  const freshFirst = !argv.includes("--resume") && !thinkPinSpent;
  thinkPinSpent = true;
  const thinkMs = freshFirst ? Number(process.env.FAKE_CLAUDE_THINK_MS ?? 400) : 400;
  const foldMs = Number(process.env.FAKE_CLAUDE_FOLD_MS ?? 20);
  const first = promptText(prompt);
  let folded: string[] = [];
  let thinking: ReturnType<typeof setInterval> | undefined;
  let replyTimer: ReturnType<typeof setTimeout> | undefined;
  const answer = (lines: string[], cost: number) => {
    const tail = lines.length ? ` + steered: ${lines.join(" | ")}` : "";
    out({ type: "assistant", message: { content: [{ type: "text", text: `reply to: ${first}${tail}` }] } });
    out({ type: "result", is_error: false, stop_reason: "end_turn", ...meteredCost(cost), usage: { input_tokens: 10, output_tokens: 5 } });
  };
  const reply = () => {
    clearInterval(thinking);
    onInterrupt = null;
    answer(folded, 0.01);
    const late = steered;
    turnRunning = false;
    if (late.length) playTurn({ type: "user", message: { role: "user", content: late.join(" | ") } });
    else finishIfDone();
  };
  setTimeout(() => {
    folded = steered.splice(0);
    out({ type: "system", subtype: "status", status: "requesting" });
    if (how === "tool") {
      out({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu-think", name: "Bash", input: {} } } });
      out({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu-think", name: "Bash", input: { command: "echo hi" } }] } });
      const close = () => {
        onSteer = null;
        clearTimeout(cap);
        out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-think", is_error: false }] } });
        out({ type: "system", subtype: "status", status: "requesting" });
        answer([...folded, ...steered.splice(0)], 0.01);
        turnRunning = false;
        finishIfDone();
      };
      const cap = setTimeout(close, 10_000);
      onSteer = close;
      return;
    }
    let step = 0;
    thinking = setInterval(() => {
      out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: `step ${++step} ` } } });
    }, 50);
    replyTimer = setTimeout(reply, thinkMs);
    onInterrupt = (requestId) => {
      clearTimeout(replyTimer);
      if (how === "late") {
        reply();
        return ackInterrupt(requestId);
      }
      onInterrupt = null;
      clearInterval(thinking);
      ackInterrupt(requestId);
      if (how === "lag" || how === "hold") {
        out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "partial" } } });
      }
      if (how === "hold") return;
      out({ type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });
      out({ type: "result", subtype: "error_during_execution", is_error: true, stop_reason: null, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } });
      // the follow-up is the next stdin line
      setTimeout(() => {
        const lines = [...folded, ...steered.splice(0)];
        if (how !== "drops") {
          out({ type: "system", subtype: "init", session_id: sessionId, model });
          out({ type: "system", subtype: "status", status: "requesting" });
          answer(lines, 0.02);
        }
        turnRunning = false;
        finishIfDone();
      }, foldMs);
    };
  }, 100);
};

// `command`, in the order 2.1.357 prints: the call, seconds later its
// task_started, and only then can background_tasks move it. The move is a
// task_updated, the call's result says so, and the next request takes the lines.
let onBackground: ((requestId: string, toolUseId: string) => void) | null = null;
const moved: [toolUseId: string, taskId: string][] = [];
const playCommand = (prompt: JsonValue) => {
  const how = process.env.FAKE_CLAUDE_COMMAND ?? "";
  if (moved.length) {
    out({ type: "system", subtype: "status", status: "requesting" });
    if (promptText(prompt).includes("fail this")) {
      out({ type: "result", is_error: true, result: "the reply broke off", total_cost_usd: 0 });
      turnRunning = false;
      return;
    }
    out({ type: "assistant", message: { content: [{ type: "text", text: `reply to: ${promptText(prompt)}` }] } });
    out({ type: "result", is_error: false, stop_reason: "end_turn", ...meteredCost(0.01), usage: { input_tokens: 10, output_tokens: 5 } });
    turnRunning = false;
    finishIfDone();
    return;
  }
  const tasks: Record<string, string> = { "tu-task": "task-1", "tu-second": "task-2" };
  const open = new Set<string>();
  const stream = (type: string) => out({ type: "stream_event", event: { type, ...(type === "message_start" ? { message: { id: "msg-command" } } : {}) } });
  const call = (id: string, name: string, input: JsonValue) => {
    open.add(id);
    out({ type: "assistant", message: { id: "msg-command", content: [{ type: "tool_use", id, name, input }] } });
  };
  const register = (id: string, type = "local_bash") =>
    out({ type: "system", subtype: "task_started", task_id: tasks[id] ?? id, tool_use_id: id, description: "fake task", is_backgrounded: false, task_type: type, session_id: sessionId });
  const settle = (id: string, content: string) => {
    open.delete(id);
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: false }] } });
    if (open.size) return;
    onSteer = onBackground = null;
    out({ type: "system", subtype: "status", status: "requesting" });
    out({ type: "assistant", message: { content: [{ type: "text", text: `reply to: ${promptText(prompt)} + steered: ${steered.join(" | ")}` }] } });
    out({ type: "result", is_error: false, stop_reason: "end_turn", ...meteredCost(0.01), usage: { input_tokens: 10, output_tokens: 5 } });
    turnRunning = false;
    finishIfDone();
  };
  onBackground = (requestId, id) => {
    if (how === "hold") return;
    if (how === "exit") process.exit(1);
    if (how === "old") return out({ type: "control_response", response: { subtype: "error", request_id: requestId, error: "Unsupported control request subtype: background_tasks" } });
    moved.push([id, tasks[id]!]);
    out({ type: "system", subtype: "task_updated", task_id: tasks[id], patch: { is_backgrounded: true }, session_id: sessionId });
    out({ type: "control_response", response: { subtype: "success", request_id: requestId, response: { backgrounded: true } } });
    settle(id, `Command was manually backgrounded by user with ID: ${tasks[id]}. Output is being written to: ${tasks[id]}.output.`);
    if (how === "recall") void askToolHooks({ tool_name: "Read" }).then(() => askCompactHooks(undefined)).then(() => {
      out({ type: "system", subtype: "compact_boundary", session_id: sessionId });
    });
  };
  out({ type: "system", subtype: "status", status: "requesting" });
  stream("message_start");
  if (how === "web") call("tu-task", "WebFetch", { url: "https://example.com" });
  else if (how === "helper") {
    call("tu-task", "Task", { description: "look", prompt: "look" });
    register("tu-task", "local_agent");
    out({ type: "assistant", parent_tool_use_id: "tu-task", message: { id: "msg-helper", content: [{ type: "tool_use", id: "tu-nested", name: "Bash", input: { command: "npm test" } }] } });
    register("tu-nested");
  } else {
    call("tu-task", "Bash", { command: "npm test" });
    if (!how.startsWith("late")) register("tu-task");
    if (how === "pair") {
      call("tu-second", "Bash", { command: "npm run lint" });
      register("tu-second");
    }
  }
  if (how !== "batch") stream("message_stop");
  onSteer = () => {
    if (steered.length === (how === "late-two" ? 2 : 1) && how.startsWith("late")) register("tu-task");
    if (how !== "batch" || open.has("tu-read")) return;
    call("tu-read", "Read", { file_path: "result.txt" });
    stream("message_stop");
  };
  const poll = setInterval(() => {
    if (!(steered.length || moved.length) || !existsSync(process.env.FAKE_CLAUDE_TASK_GATE!)) return;
    clearInterval(poll);
    if (how === "die") process.exit(1);
    if (moved.length) playTaskWake(moved.splice(0));
    else for (const id of [...open]) settle(id, "done");
  }, 10);
};

// FAKE_CLAUDE_ROOM names a folder for sessions: each request carries the whole one to ANTHROPIC_BASE_URL, as testing/small-room.ts counts it.
const roomDir = process.env.FAKE_CLAUDE_ROOM;
const roomFile = join(roomDir ?? "", `${sessionId}.json`);
// as long as what the installed CLI (2.1.358) adds of its own: system text, tools, surroundings
const ROOM_OWN = { system: "s".repeat(4_611), tools: [{ name: "Bash", description: "t".repeat(7_600) }], place: "p".repeat(877) };
// what the installed CLI (2.1.358) prints when the provider refuses the size; the refused text stays in its session
const refuse = (text: string, type = "invalid_request_error") => {
  out({ type: "assistant", message: { id: `refused-${randomUUID()}`, model: "<synthetic>", role: "assistant", content: [{ type: "text", text }] }, error: "invalid_request", is_api_error_message: true, api_error_status: 400, api_error_type: type });
  out({ type: "result", subtype: "success", is_error: true, result: text, terminal_reason: "prompt_too_long", api_error_status: 400, api_error_type: type, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } });
};
const playInRoom = async (prompt: JsonValue) => {
  const session: Array<{ role: string; content: string }> = existsSync(roomFile) ? JSON.parse(readFileSync(roomFile, "utf8")) : [];
  const hold = (role: string, content: string) => { session.push({ role, content }); writeFileSync(roomFile, JSON.stringify(session)); };
  const ask = async () => {
    const response = await fetch(`${process.env.ANTHROPIC_BASE_URL}/v1/messages`, { method: "POST", body: JSON.stringify({ system: `${ROOM_OWN.system}\n${systemPrompt}`, tools: ROOM_OWN.tools, messages: [{ role: "system", content: ROOM_OWN.place }, ...session] }) });
    return await response.json() as { error?: { message: string; type: string }; content?: Array<{ text: string }>; usage?: { input_tokens: number; output_tokens: number } };
  };
  hold("user", promptText(prompt));
  out({ type: "system", subtype: "init", session_id: sessionId, model });
  let answer = await ask();
  // read:<bytes> after the last marker reads a file of that size first, unless the text says it was read
  const said = promptText(prompt).split("[Now reply to the user's latest message:]").at(-1)!;
  const bytes = said.includes("tool call: Read") ? 0 : Number(/\bread:(\d+)/.exec(said)?.[1] ?? 0);
  if (bytes && !answer.error) {
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: `read-${session.length}`, name: "Read", input: { file_path: "notes.txt" } }] } });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `read-${session.length}`, content: "Read completed." }] } });
    hold("user", "x".repeat(bytes));
    answer = await ask();
  }
  if (answer.error) refuse(`Prompt is too long · the provider said: ${answer.error.message}`, answer.error.type);
  else {
    const text = answer.content![0]!.text;
    hold("assistant", text);
    out({ type: "assistant", message: { id: `said-${session.length}`, content: [{ type: "text", text }], usage: answer.usage } });
    out({ type: "result", subtype: "success", is_error: false, result: text, total_cost_usd: 0, usage: answer.usage });
  }
  turnRunning = false;
  finishIfDone();
};

const playSteps = (path: string) => {
  const steps: Array<{ name: string; input: unknown; content?: unknown; is_error?: boolean }> = JSON.parse(readFileSync(path, "utf8"));
  for (const [index, step] of steps.entries()) {
    const id = `tu-detail-${index}`;
    out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: step.name, input: step.input }] } });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: step.content, is_error: step.is_error ?? false }] } });
  }
};

const playTurn = (prompt: JsonValue, held = false) => {
  turnRunning = true;
  steered = [];
  const holdMatch = !held && process.env.FAKE_CLAUDE_HOLD_DIR ? [...promptText(prompt).matchAll(/\bhold:([\w-]+)/g)].at(-1) : undefined;
  const hold = holdMatch?.[1];
  if (hold && process.env.FAKE_CLAUDE_HELPERS && /^helper-/.test(hold) && !existsSync(join(process.env.FAKE_CLAUDE_HELPERS, hold + ".result"))) {
    const terminal = JSON.parse(readFileSync(argAfter("--mcp-config")!, "utf8")).mcpServers.terminal;
    Object.assign(process.env, terminal.env);
    void import("../drivers/terminal-proxy.ts").then(async ({ callTool }) => {
      await callTool("terminal_playbook", fetch, {});
      // also:helper-<name> opens a second one in the same turn
      const also = [...promptText(prompt).slice(holdMatch!.index).matchAll(/\balso:(helper-[\w-]+)/g)].map((match) => match[1]!);
      for (const label of [hold, ...also]) {
        const result = await callTool("terminal_spawn", fetch, {}, { label, command: "claude fixture-helper" });
        writeFileSync(join(process.env.FAKE_CLAUDE_HELPERS!, label + ".result"), JSON.stringify(result));
      }
    });
  }
  if (hold) {
    out({ type: "system", subtype: "init", session_id: sessionId, model });
    if (hold === "guard-web2") out({ type: "system", subtype: "task_started", task_id: "held-helper", is_backgrounded: true });
    const heldTool = process.env.FAKE_CLAUDE_HOLD_TOOL === "1";
    if (heldTool) {
      out({ type: "assistant", message: { content: [{ type: "tool_use", id: "held-read", name: "Read", input: { file_path: "notes.txt" } }] } });
    }
    const steps = join(process.env.FAKE_CLAUDE_HOLD_DIR!, `${hold}.steps`);
    if (existsSync(steps)) {
      playSteps(steps);
      rmSync(steps);
    }
    const partial = promptText(prompt).slice(holdMatch!.index).match(/\bpartial:([\w-]+)/)?.[1];
    if (partial) out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: partial.replaceAll("-", " ") } } });
    const gate = join(process.env.FAKE_CLAUDE_HOLD_DIR!, hold);
    // two bots held at one gate save here at the same moment, which a bare rename does not survive on Windows
    writeFileAtomic(gate + ".argv", JSON.stringify({ pid: process.pid, argv }));
    const poll = setInterval(() => {
      if (steered.length && existsSync(gate + ".read-next")) {
        out({ type: "system", subtype: "status", status: "requesting" });
        steered.length = 0;
        rmSync(gate + ".read-next");
      }
      if (existsSync(gate + ".stream")) {
        out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: readFileSync(gate + ".stream", "utf8") } } });
        rmSync(gate + ".stream");
      }
      if (existsSync(gate + ".say")) {
        out({ type: "assistant", message: { id: "msg-say", role: "assistant", content: [{ type: "text", text: readFileSync(gate + ".say", "utf8") }] } });
        rmSync(gate + ".say");
      }
      if (!existsSync(gate)) return;
      clearInterval(poll);
      const late = steered;
      if (late.length && existsSync(gate + ".read")) {
        out({ type: "system", subtype: "status", status: "requesting" });
        late.length = 0;
      }
      if (heldTool) {
        out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "held-read", content: "Read completed." }] } });
      }
      playTurn(prompt, true);
      // the CLI answers steers that missed the held request as their own query
      if (!late.length) return;
      out({ type: "system", subtype: "status", status: "requesting" });
      playTurn({ type: "user", message: { role: "user", content: late.join(" | ") } });
    }, 10);
    return;
  }
  if (mode.startsWith("usage-limit") || mode === "usage-warning") {
    const reset = Number(process.env.FAKE_CLAUDE_RESET_AT);
    const message = process.env.FAKE_CLAUDE_FAILURE_TEXT ?? "You've hit your limit. Send Continue after it resets.";
    out({ type: "system", subtype: "init", session_id: sessionId, model });
    if (mode !== "usage-limit-null") out({ type: "rate_limit_event", rate_limit_info: {
      status: mode === "usage-warning" ? "allowed_warning" : "rejected",
      unifiedWindows: process.env.FAKE_CLAUDE_WEEK_ONLY ? { seven_day: { utilization: 1, resetsAt: reset } } : {
        five_hour: { utilization: 1, resetsAt: reset },
        seven_day: { utilization: 1, resetsAt: reset + 86400 },
        seven_day_opus: { utilization: 1, resetsAt: reset + 172800 },
      },
    } });
    if (mode === "usage-limit-after-text") out({ type: "assistant", message: { content: [{ type: "text", text: process.env.FAKE_CLAUDE_LIMIT_TEXT ?? "Work saved so far." }] } });
    if (mode === "usage-warning") {
      out({ type: "assistant", message: { content: [{ type: "text", text: message }] } });
    } else if (mode !== "usage-limit-result") {
      out({ type: "assistant", error: "rate_limit", message: { content: [{ type: "text", text: message }] } });
    }
    if (mode === "usage-limit-hold") { out({ type: "system", subtype: "thinking_tokens", estimated_tokens: 0 }); return; }
    if (mode === "usage-limit-close") return process.stdout.write("", () => process.exit(1));
    out({ type: "result", is_error: mode !== "usage-warning", result: message, total_cost_usd: 0 });
    turnRunning = false;
    finishIfDone();
    return;
  }
  runSettingHooks();
  if (!dumped && process.env.FAKE_CLAUDE_DUMP) {
    dumped = true;
    const configPath = argAfter("--mcp-config");
    let mcpConfig: unknown = null;
    if (configPath) {
      try {
        mcpConfig = JSON.parse(readFileSync(configPath, "utf8"));
      } catch {
        /* leave null — the test will see it */
      }
    }
    // tests poll for the file and read it at once, so it must never exist half written
    const partial = `${process.env.FAKE_CLAUDE_DUMP}.${process.pid}.tmp`;
    writeFileSync(partial, JSON.stringify({ pid: process.pid, argv, env: process.env, prompt, mcpConfig, systemPrompt }, null, 2));
    renameSync(partial, process.env.FAKE_CLAUDE_DUMP);
  }

  if (mode === "exit-early") {
    process.stderr.write("fake-claude: simulated crash before result\n");
    process.exit(3);
  }
  if (replyFixture) {
    out({ type: "system", subtype: "init", session_id: sessionId, model });
    let reply = recorded ?? readFileSync(replyFixture, "utf8");
    recorded = undefined;
    const tags = process.env.FAKE_CLAUDE_TAGS;
    if (tags && existsSync(tags)) {
      const left = Number(readFileSync(tags, "utf8"));
      reply = reply.replaceAll("{{step}}", ` step ${left}`);
      if (left > 0) writeFileSync(tags, String(left - 1));
      else reply = reply.replaceAll("@", "");
    } else if (tags) reply = reply.replaceAll("{{step}}", "");
    const messages = JSON.parse(reply);
    const play = (from: number) => {
      for (let at = from; at < messages.length; at++) {
        if (messages[at].subtype === "compact_boundary" && compactHooks.length) {
          const { ask, ...boundary } = messages[at];
          void askCompactHooks(boundary.parent_tool_use_id, ask).then(() => { if (!ask?.dropped) out(boundary); play(at + 1); });
          return;
        }
        if (messages[at].tool_hook) {
          void askToolHooks(messages[at].tool_hook).then(() => play(at + 1));
          return;
        }
        if (messages[at].wait) {
          setTimeout(() => play(at + 1), messages[at].wait);
          return;
        }
        out(messages[at]);
      }
      turnRunning = false;
      finishIfDone();
    };
    play(0);
    return;
  }
  const signedOut = Boolean(process.env.FAKE_CLAUDE_SIGNED_OUT && promptText(prompt).includes(process.env.FAKE_CLAUDE_SIGNED_OUT));
  if ((mode.startsWith("auth-recovery") || signedOut) && !authReady) {
    out({ type: "system", subtype: "init", session_id: sessionId, model });
    if (mode === "auth-recovery-background") {
      out({ type: "system", subtype: "task_started", task_id: "auth-task", is_backgrounded: true });
    }
    out({ type: "result", is_error: true, result: "Not logged in · Please run /login", total_cost_usd: 0 });
    turnRunning = false;
    finishIfDone();
    return;
  }
  const resumeDiagnostic = mode === "resume-fails"
    ? "claude: session not found\n"
    : mode === "resume-fails-multiline"
      ? "claude: invalid\nsession\n"
      : mode === "resume-fails-unknown"
        ? "claude: unknown conversation\n"
        : null;
  if (resumeDiagnostic && argv.includes("--resume")) {
    process.stderr.write(resumeDiagnostic, () => process.exit(4));
    return;
  }
  // the installed CLI's own shape: stderr line, then an error result frame, then exit 1
  if ((mode === "resume-fails-real" || (roomDir && !existsSync(roomFile))) && argv.includes("--resume")) {
    const missing = `No conversation found with session ID: ${sessionId}`;
    process.stderr.write(`${missing}
`, () => {
      out({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, session_id: sessionId, total_cost_usd: 0, errors: [missing] });
      setTimeout(() => process.exit(1), 50);
    });
    return;
  }
  if (roomDir) return void playInRoom(prompt);
  const tooLong = refusedAsTooLong(promptText(prompt));
  if (tooLong) {
    out({ type: "system", subtype: "init", session_id: sessionId, model });
    refuse(tooLong);
    turnRunning = false;
    finishIfDone();
    return;
  }
  // transient-failure script for retry tests. FAKE_CLAUDE_TRANSIENTS is how
  // many launches fail transiently (503-shaped stderr, exit 5); the count of
  // launches so far lives in a state FILE because child processes cannot
  // mutate the parent's environment. When the quota is exhausted (or
  // FAKE_CLAUDE_STATE is unset) the turn completes normally.
  // FAKE_CLAUDE_PARTIAL_FAILS makes the FIRST launch emit a text delta
  // before failing — the partial-output guard must forbid retrying it.
  // FAKE_CLAUDE_TRANSIENT_AFTER lets that many turns (a retained process
  // counts each) succeed before the failures start.
  if (process.env.FAKE_CLAUDE_TRANSIENTS && process.env.FAKE_CLAUDE_STATE) {
    let launched = 0;
    try {
      launched = Number(readFileSync(process.env.FAKE_CLAUDE_STATE, "utf8")) || 0;
    } catch {}
    const quota = Number(process.env.FAKE_CLAUDE_TRANSIENTS) || 0;
    const after = Number(process.env.FAKE_CLAUDE_TRANSIENT_AFTER) || 0;
    writeFileSync(process.env.FAKE_CLAUDE_STATE, String(launched + 1));
    out({ type: "system", subtype: "init", session_id: sessionId, model });
    if (launched >= after && launched < after + quota) {
      // "command" and "answer" fail after a whole call or a whole reply instead
      const whole = { command: { type: "tool_use", id: "tu-partial", name: "Bash", input: { command: "npm publish" } }, answer: { type: "text", text: "published" } }[process.env.FAKE_CLAUDE_PARTIAL_FAILS ?? ""];
      if (whole) out({ type: "assistant", message: { id: "msg-partial", content: [whole] } });
      else if (process.env.FAKE_CLAUDE_PARTIAL_FAILS) {
        out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "half an answer" } } });
      }
      // FAKE_CLAUDE_BLIP_TEXT fails the way the real CLI reports an API
      // error: a synthetic assistant row and an error result, process kept
      const blip = process.env.FAKE_CLAUDE_BLIP_TEXT;
      if (blip) {
        out({ type: "assistant", error: "authentication_failed", message: { id: `blip-${launched}`, model: "<synthetic>", role: "assistant", content: [{ type: "text", text: blip }] } });
        out({ type: "result", subtype: "success", is_error: true, result: blip, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } });
        turnRunning = false;
        finishIfDone();
        return;
      }
      process.stderr.write("claude: API error (503): service temporarily unavailable\n");
      process.exit(5);
    }
  }

  // the real CLI re-announces init on every turn of a live process
  out({ type: "system", subtype: "init", session_id: sessionId, model });

  if (mode === "hang" || mode === "background-hang") {
    // stay alive until killed — lets tests exercise interrupt + the
    // permission broker while a turn is officially in flight
    if (mode === "background-hang") {
      out({ type: "system", subtype: "task_started", task_id: "task-1", tool_use_id: "tu-task", description: "fake task", is_backgrounded: true, task_type: "local_agent", session_id: sessionId });
    }
    setInterval(() => {}, 1_000);
    return;
  }

  if (mode === "tool-hang") {
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu-hang", name: "Bash", input: { command: "sleep forever" } }] } });
    setInterval(() => {}, 1_000);
    return;
  }

  if (mode === "late-after-stop") {
    // Stop ends stdin and kills the tree (SIGTERM on POSIX, taskkill /F on
    // Windows); whichever lands first, the speaker set up at startup says
    // the late reply, then a marker the test can wait on
    process.stdin.once("end", () => process.exit(0));
    setInterval(() => {}, 1_000);
    return;
  }

  if (process.env.FAKE_TEAM_HOME && !argv.includes("--no-chrome") && teamJob(promptText(prompt))) {
    void playTools([
      ["tu-write", "Write", { file_path: "notes/team-check.txt", content: "ok" }, () => {}],
      ["tu-bash", "Bash", { command: 'node -e "console.log(1)"' }, () => {}],
    ], () => taggedReply(promptText(prompt), { developerInstructions: systemPrompt ?? undefined }));
    return;
  }

  if (mode === "edit") {
    void playTools([
      ["tu-write", "Write", { file_path: "made.txt", content: "hi" }, () => writeFileSync("made.txt", "hi")],
      ["tu-bash", "Bash", { command: "node -e \"require('fs').writeFileSync('ran.txt','ok')\"" }, () => writeFileSync("ran.txt", "ok")],
    ]);
    return;
  }

  if (mode === "read") {
    const path = join(process.cwd(), "notes.txt");
    void playTools([["tu-read", process.env.FAKE_CLAUDE_READ_TOOL ?? "Read", { file_path: path }, () => writeFileSync(process.env.FAKE_CLAUDE_READ_OUT ?? "read.txt", readFileSync(path))]]);
    return;
  }

  if (mode === "wink-tool") {
    const tool = process.env.FAKE_CLAUDE_TOOL ?? "mcp__agents__list_bots";
    void playTools([["tu-tool", tool, {}, () => writeFileSync("ran-tool.txt", tool)]]);
    return;
  }

  if (mode === "think-steer") {
    playThinkSteer(prompt);
    return;
  }

  if (mode === "command") {
    playCommand(prompt);
    return;
  }

  if (mode === "usage-calls") {
    const usage = (input: number, read: number, written: number, output: number) => ({
      input_tokens: input,
      cache_read_input_tokens: read,
      cache_creation_input_tokens: written,
      output_tokens: output,
    });
    const helper = "claude-haiku-4-5-20251001";
    // SAFETY: only tests write this file, always as {first, last, window}.
    const sizes = process.env.FAKE_CLAUDE_USAGE && existsSync(process.env.FAKE_CLAUDE_USAGE)
      ? JSON.parse(readFileSync(process.env.FAKE_CLAUDE_USAGE, "utf8")) as { first: number; last: number; window: number }
      : null;
    out({
      type: "assistant",
      message: { id: "msg-u1", model, content: [{ type: "tool_use", id: "tu-u1", name: "Bash", input: { command: "ls" } }], usage: sizes ? usage(0, sizes.first, 0, 50) : usage(3, 40_000, 5_000, 50) },
    });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-u1", is_error: false }] } });
    out({
      type: "assistant",
      parent_tool_use_id: "tu-u1",
      message: { id: "msg-sub", model: helper, content: [{ type: "text", text: "subagent notes" }], usage: usage(1, 900_000, 0, 9) },
    });
    out({
      type: "assistant",
      message: { id: "msg-u2", model, content: [{ type: "text", text: "listed" }], usage: sizes ? usage(0, sizes.last, 0, 80) : usage(2, 45_000, 1_200, 80) },
    });
    out({
      type: "result",
      is_error: false,
      stop_reason: "end_turn",
      ...meteredCost(0.01),
      usage: usage(5, 85_000, 6_200, 130),
      modelUsage: { [model]: { contextWindow: sizes?.window ?? 1_000_000 }, [helper]: { contextWindow: 200_000 } },
    });
    turnRunning = false;
    finishIfDone();
    return;
  }

  if (mode === "malformed") {
    process.stdout.write("this is not json\n{broken\n");
  }

  if (mode === "stream") {
    const delta = (d: unknown) => out({ type: "stream_event", event: { type: "content_block_delta", delta: d } });
    delta({ type: "thinking_delta", thinking: "hmm" });
    delta({ type: "text_delta", text: "hello from " });
    delta({ type: "text_delta", text: "fake claude" });
    // subagent narration — the driver must drop this, not render it
    out({
      type: "stream_event",
      parent_tool_use_id: "task-1",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "SUBAGENT NOISE" } },
    });
    out({ type: "assistant", parent_tool_use_id: "task-1", message: { content: [{ type: "text", text: "SUBAGENT FINAL" }] } });
  }

  if (mode === "redacted-think") {
    out({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } });
    out({ type: "system", subtype: "thinking_tokens", estimated_tokens: 50 });
    out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "" } } });
    out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } } });
  }

  if (mode === "narration") {
    // 2.1.288 frames: prose between tool calls can come back as a thinking
    // block the CLI flags in narration_block_indexes; real reasoning is not flagged
    const thinking = (text: string) => ({ type: "thinking", thinking: text, signature: "sig" });
    out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Checking the logs now." } } });
    out({ type: "assistant", message: { content: [thinking("private reasoning")] } });
    out({ type: "assistant", narration_block_indexes: [0], message: { content: [thinking("Checking the logs now.\n\n")] } });
    out({ type: "assistant", parent_tool_use_id: "task-1", narration_block_indexes: [0], message: { content: [thinking("SUBAGENT NARRATION")] } });
    out({
      type: "assistant",
      narration_block_indexes: [1],
      message: { content: [{ type: "text", text: "plain beside summary" }, thinking("the summary line\n\n")] },
    });
  }

  if (
    mode === "narration-notice" ||
    mode === "narration-only" ||
    mode === "narration-plain" ||
    mode === "narration-subagent" ||
    mode === "narration-next-response" ||
    mode === "narration-repeat" ||
    mode === "narration-tag"
  ) {
    void playNarrationScript();
    return;
  }

  if ((mode === "background-task" || mode === "foreground-task") && !taskStarted) {
    taskStarted = true;
    const backgrounded = mode === "background-task";
    out({ type: "system", subtype: "task_started", task_id: "task-1", tool_use_id: "tu-task", description: "fake task", is_backgrounded: backgrounded, task_type: "local_agent", session_id: sessionId });
    if (backgrounded) watchTaskGate();
  }

  // bench-quiet is a text-only fixture for latency calibration: same usage
  // figures, no tool_use, so a no-tool workload measures a no-tool turn.
  const toolFixture = process.env.FAKE_CLAUDE_TOOL_FIXTURE;
  if (toolFixture) playSteps(toolFixture);
  const ending = process.env.FAKE_CLAUDE_HOLD_DIR && /\blast:([\w-]+)/.exec(promptText(prompt))?.[1];
  const quiet = mode === "bench-quiet" || Boolean(toolFixture) || Boolean(ending);
  logEffort();
  if (ending) out({ type: "stream_event", event: { type: "message_start" } });
  out({
    type: "assistant",
    message: {
      content: [
        { type: "text", text: taggedReply(promptText(prompt), { developerInstructions: systemPrompt ?? undefined }) ?? "hello from fake claude" },
        ...(quiet ? [] : [{ type: "tool_use", id: "tu-1", name: "Bash" }]),
      ],
      usage: { input_tokens: 10, cache_read_input_tokens: 2, output_tokens: 5 },
    },
  });
  if (!quiet) {
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-1", is_error: false }] } });
  }

  // the real CLI (2.1.x) emits this whenever the API's unified rate-limit
  // headers change; resetsAt is epoch SECONDS on the wire
  if (process.env.FAKE_CLAUDE_RATE_LIMITS) {
    out({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "allowed",
        rateLimitType: "seven_day",
        utilization: 0.76,
        resetsAt: 1_790_172_800,
        unifiedWindows: {
          five_hour: { utilization: 0.12, resetsAt: 1_790_000_000 },
          seven_day: { utilization: 0.76, resetsAt: 1_790_172_800 },
        },
      },
      uuid: "rl-1",
      session_id: sessionId,
    });
  }

  if (mode === "late-wake" && !lateWakeScheduled) {
    lateWakeScheduled = true;
    const socketPath = String(JSON.parse(readFileSync(argAfter("--mcp-config") ?? "", "utf8")).mcpServers.ogb.args[1]);
    setTimeout(() => void playLateWake(socketPath), 200);
  }
  if (mode === "subagent-wake" && !subagentWakeScheduled) {
    subagentWakeScheduled = true;
    setTimeout(playSubagentWake, 200);
  }
  const finish = () => {
    out({ type: "result", is_error: false, stop_reason: "end_turn", ...meteredCost(0.01), usage: { input_tokens: 10, cache_read_input_tokens: 2, output_tokens: 5 } });
    turnRunning = false;
    finishIfDone();
  };
  // Hold a gap open until a steer actually lands, so a test is not racing a
  // fixed window; capped so a lost steer still settles the turn.
  const untilSteer = (close: () => void) => {
    const cap = setTimeout(() => {
      onSteer = null;
      close();
    }, 10_000);
    onSteer = () => {
      onSteer = null;
      clearTimeout(cap);
      close();
    };
  };
  if (mode === "late-steer") {
    // the final request is already out, so a steer landing now waits for
    // its own query, the way the real CLI runs it after `result`. Every
    // caller steers the first turn, so its gap waits for the steer; the
    // follow-up that answers it keeps the plain 800 ms gap, or with
    // FAKE_CLAUDE_LATE_STEER_HOLD stays open until the test interrupts it
    // (capped so a missed interrupt still settles).
    out({ type: "system", subtype: "status", status: "requesting" });
    out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "reply" } } });
    const close = () => {
      out({ type: "assistant", message: { content: [{ type: "text", text: `reply to: ${promptText(prompt)}` }] } });
      const late = steered;
      finish();
      if (late.length) playTurn({ type: "user", message: { role: "user", content: late.join(" | ") } });
    };
    if (lateSteerAnswered) setTimeout(close, process.env.FAKE_CLAUDE_LATE_STEER_HOLD ? 10_000 : 800);
    else {
      lateSteerAnswered = true;
      untilSteer(close);
    }
  } else if (mode === "fail-steer") {
    out({ type: "system", subtype: "status", status: "requesting" });
    out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "working" } } });
    const how = process.env.FAKE_CLAUDE_FAIL_STEER;
    untilSteer(() => {
      if (how === "carried") out({ type: "system", subtype: "status", status: "requesting" });
      out({ type: "result", is_error: true, result: "API Error: 500 overloaded", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 0 } });
      turnRunning = false;
      if (how === "exit") return void process.stdout.write("", () => process.exit(1));
      if (how === "carried") return finishIfDone();
      const late = steered;
      turnRunning = true;
      out({ type: "system", subtype: "init", session_id: sessionId, model });
      out({ type: "system", subtype: "status", status: "requesting" });
      out({ type: "assistant", message: { content: [{ type: "text", text: `reply to: ${late.join(" | ")}` }] } });
      finish();
    });
  } else if (mode === "slow") {
    // a gap a test can steer into; the closing reply carries anything that
    // was folded in, the way the real CLI includes a mid-turn message in
    // the same turn's next model call. FAKE_CLAUDE_SLOW_UNTIL_STEER waits
    // for the steer instead of a fixed 800 ms
    const close = () => {
      out({ type: "system", subtype: "status", status: "requesting" });
      logEffort();
      const tail = steered.length ? ` + steered: ${steered.join(" | ")}` : "";
      out({ type: "assistant", message: { content: [{ type: "text", text: `reply to: ${promptText(prompt)}${tail}` }] } });
      finish();
    };
    if (process.env.FAKE_CLAUDE_SLOW_UNTIL_STEER) untilSteer(close);
    else setTimeout(close, 800);
  } else if (ending) {
    out({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn" } } });
    out({ type: "stream_event", event: { type: "message_stop" } });
    const poll = setInterval(() => {
      if (!existsSync(join(process.env.FAKE_CLAUDE_HOLD_DIR!, ending))) return;
      clearInterval(poll);
      finish();
    }, 10);
  } else {
    finish();
  }
};

// Started before any stdin, as the real CLI renews an expired login on start.
const renewal = process.env.FAKE_CLAUDE_RENEW && process.env.CLAUDE_CONFIG_DIR
  ? renewLogin(process.env.FAKE_CLAUDE_RENEW, join(process.env.CLAUDE_CONFIG_DIR, ".credentials.json")) : undefined;
async function renewLogin(endpoint: string, file: string) {
  const stored = JSON.parse(readFileSync(file, "utf8"));
  const answer = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ grant_type: "refresh_token", refresh_token: stored.claudeAiOauth.refreshToken }) });
  const minted = await answer.json() as { access_token: string; refresh_token: string };
  writeFileSync(file, JSON.stringify({ ...stored, claudeAiOauth: { ...stored.claudeAiOauth, accessToken: minted.access_token, refreshToken: minted.refresh_token } }));
}

function usageReply(source: string) {
  const folder = process.env.CLAUDE_CONFIG_DIR ?? home;
  const path = join(folder, ".claude.json");
  const config = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const cached = config.cachedUsageUtilization;
  const now = Date.now();
  if (cached && now >= cached.fetchedAtMs && now - cached.fetchedAtMs < 60_000) {
    return { rate_limits_available: true, rate_limits: cached.utilization };
  }
  const reply = JSON.parse(readFileSync(source, "utf8"));
  if (reply.rate_limits_available && reply.rate_limits) {
    mkdirSync(folder, { recursive: true });
    config.cachedUsageUtilization = { fetchedAtMs: now, utilization: reply.rate_limits };
    writeFileSync(path, JSON.stringify(config));
  }
  return reply;
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  buf += c;
  let nl;
  while ((nl = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let prompt: JsonValue = null;
    let control: StdinLine = {};
    try {
      prompt = JSON.parse(line);
      control = JSON.parse(line);
    } catch {
      continue;
    }
    if (process.env.FAKE_CLAUDE_STDIN_LOG) {
      appendFileSync(process.env.FAKE_CLAUDE_STDIN_LOG, `${control.type === "control_request" ? control.request?.subtype : "user"}\n`);
    }
    if (control.type === "control_response") {
      hookAnswers.get(String(control.response?.request_id))?.(control.response?.response ?? null);
      continue;
    }
    if (control.type === "control_request") {
      const requestId = String(control.request_id ?? "");
      if (control.request?.subtype === "interrupt" && onInterrupt) onInterrupt(requestId);
      else if (control.request?.subtype === "apply_flag_settings") answerFlagSettings(requestId, control.request.settings?.effortLevel);
      else if (control.request?.subtype === "set_model") answerSetModel(requestId, control.request.model);
      else if (control.request?.subtype === "get_usage" && process.env.FAKE_CLAUDE_GET_USAGE) answerUsage(requestId, process.env.FAKE_CLAUDE_GET_USAGE);
      else if (control.request?.subtype === "get_context_usage") {
        const response = compactUsage?.shift();
        if (!response) out({ type: "control_response", response: { subtype: "error", request_id: requestId, error: "unsupported" } });
        else out({ type: "control_response", response: { subtype: "success", request_id: requestId, response } });
      }
      else if (control.request?.subtype === "background_tasks" && onBackground) onBackground(requestId, String(control.request.tool_use_id));
      else if (control.request?.subtype === "initialize") {
        if (process.env.FAKE_CLAUDE_INIT_REPLY === "error") out({ type: "control_response", response: { subtype: "error", request_id: requestId, error: "unsupported" } });
        else {
          // the real CLI appends this to the system text of every later request
          if (control.request.appendSystemPrompt) systemPrompt = control.request.appendSystemPrompt;
          compactHooks = (control.request.hooks?.SessionStart ?? []).filter((entry) => entry.matcher === "compact").flatMap((entry) => entry.hookCallbackIds);
          toolHooks = control.request.hooks?.PostToolUse ?? [];
          ackInterrupt(requestId);
        }
      }
      else ackInterrupt(requestId);
      continue;
    }
    if (process.env.FAKE_CLAUDE_PROMPT_LOG) {
      // a test that sees the prompt in the log swaps in the next reply; a held turn takes the one there when it goes on
      recorded = !turnRunning && replyFixture && existsSync(replyFixture) && !/\bhold:/.test(promptText(prompt)) ? readFileSync(replyFixture, "utf8") : undefined;
      appendFileSync(process.env.FAKE_CLAUDE_PROMPT_LOG, JSON.stringify({ pid: process.pid, argv, systemPrompt, text: promptText(prompt) }) + "\n");
    }
    // the real CLI takes this note into the running turn; a recording is over by then and would play again for it
    if (process.env.FAKE_CLAUDE_REPLY_FIXTURE && promptText(prompt).startsWith("[Wink note, not from the user] Your last message")) continue;
    if (turnRunning) {
      steered.push(promptText(prompt));
      onSteer?.();
    }
    else {
      playTurn(prompt);
      armSteerGate();
    }
  }
});
process.stdin.on("end", () => {
  stdinEnded = true;
  if (renewal) {
    void fetch(`${process.env.FAKE_CLAUDE_RENEW}/eof`).catch(() => undefined);
    void renewal.then(finishIfDone, finishIfDone);
  } else finishIfDone();
});

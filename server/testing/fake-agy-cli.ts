#!/usr/bin/env node
// Fake of the Antigravity `agy` CLI's print-mode stdio surface, for driver
// tests of drivers/antigravity.ts. On `--version` it prints a version; on a
// stream-json print-mode invocation (`--input-format stream-json
// --output-format stream-json`) it reads one NDJSON user event from stdin
// (agy 1.1.15+ / verified 1.2.4: {"event":"user","message":{...}}), then
// emits a canned NDJSON turn: init → tool step (ACTIVE then DONE) →
// agent_response step with usage → result with status SUCCESS.
// While FAKE_AGY_CHECKPOINT_FILE exists, agy's checkpoint step precedes the response;
// while FAKE_AGY_RESUME_FAIL_FILE exists, `--conversation` launches fail.
// FAKE_AGY_RESULT_ERROR, when set, is the result.error of a status ERROR turn.
// FAKE_AGY_RESULT_RESPONSE, with it, is that turn's result.response (else "").
// While FAKE_AGY_RESULT_ERROR_FILE exists, its text is that result.error.
// FAKE_AGY_CREDENTIAL_FILE, when set, is agy's saved sign-in, reread for the request as agy before 1.5 does:
// while it is missing, the turn fails as signed out (401).
// FAKE_AGY_DENIED_MODEL, when set, is a --model whose turns fail with Vertex's permission denial.
// FAKE_AGY_USAGE, when set, is the JSON usage on the response step and the result.
// FAKE_AGY_STREAM=1 streams result.response as two text_delta steps first.
// FAKE_AGY_WRITE_HOME=1 writes what real agy writes under HOME/.gemini on a turn.
// FAKE_AGY_CONVERSATIONS_DIR, when set, is agy's one conversation store for every account:
// a new conversation is named for the account in FAKE_AGY_ACCOUNT_FILE (read on every call),
// and resuming one another account started fails the way the API refused it on 11-22
// (init, user_input, error_message, result ERROR "Corrupted thought signature.") on any model.
// FAKE_AGY_CALLS, when set, gets one JSON line per usage, text or turn run: its HOME, and whether it opened Google's sign-in page.
// FAKE_AGY_AUTH_FILE, with it, is reread on every run: "unified" finds a sign-in only as the unified token beside its
// session marker under HOME, "dead" never finds one, "touched" neither, rewriting the token file as it fails, "offline" neither, with the network down. Finding none, the run
// logs what agy 1.6.2's print mode logs as it opens the page, waits FAKE_AGY_PAGE_MS, then exits 1.
// Deterministic, no network.
//
// Keep this file dependency-free — it runs as a bare `node` subprocess.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { taggedReply } from "./tagged-reply.ts";
import { refusedAsTooLong } from "./too-long.ts";

const argv = process.argv.slice(2);
const home = process.env.HOME || process.env.USERPROFILE || "";
if (argv[0] === "models") {
  const file = process.env.FAKE_AGY_MODELS_FILE;
  if (file && existsSync(file)) {
    process.stdout.write(readFileSync(file, "utf8"));
    process.exit(0);
  }
  process.exit(1);
}
if (process.env.FAKE_AGY_IGNORE_SIGTERM === "1") {
  process.on("SIGTERM", () => {});
}
if (process.env.FAKE_AGY_READY_FILE) {
  writeFileSync(process.env.FAKE_AGY_READY_FILE, "ready");
}
if (argv.includes("--version") || argv.includes("/usage")) {
  if (process.env.FAKE_AGY_DUMP) {
    writeFileSync(process.env.FAKE_AGY_DUMP, JSON.stringify({ argv, env: process.env }, null, 2));
  }
}
if (argv.includes("--version")) {
  console.log("1.1.12");
  process.exit(0);
}

if (process.env.FAKE_AGY_CALLS && argv[0] !== "login") {
  const auth = process.env.FAKE_AGY_AUTH_FILE ? readFileSync(process.env.FAKE_AGY_AUTH_FILE, "utf8") : "ok";
  const cli = join(home, ".gemini", "antigravity-cli");
  const token = join(cli, "antigravity-oauth-token-unified");
  const page = ["dead", "touched", "offline"].includes(auth) || (auth === "unified" && !(existsSync(token) && existsSync(`${token}-session`)));
  appendFileSync(process.env.FAKE_AGY_CALLS, `${JSON.stringify({ home, page })}\n`);
  if (page) {
    if (auth === "touched" && existsSync(token)) writeFileSync(token, readFileSync(token, "utf8") + ".");
    const now = new Date();
    const two = (n: number) => String(n).padStart(2, "0");
    const day = two(now.getMonth() + 1) + two(now.getDate());
    const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(two);
    const line = (text: string) => `I${day} ${time.join(":")}.000001 261 printmode.go:1] ${text}\n`;
    mkdirSync(join(cli, "log"), { recursive: true });
    const work = line("Workspace: " + process.cwd());
    writeFileSync(join(cli, "log", `cli-${now.getFullYear()}${day}_${time.join("")}-${process.pid}.log`),
      (auth === "offline" ? line("token refresh: dial tcp: lookup oauth2.googleapis.com: no such host") : "") +
      work + line("Print mode: silent auth failed") + line("Print mode: triggering interactive OAuth"));
    await new Promise((resolve) => setTimeout(resolve, Number(process.env.FAKE_AGY_PAGE_MS ?? 0)));
    process.stderr.write("Error: authentication required. Run 'agy' to log in.\n");
    process.exit(1);
  }
}

// `-p /usage`: FAKE_AGY_USAGE_MODE_FILE names a file holding the mode, read on every call so a test can switch
// accounts without a restart. plan = FAKE_AGY_USAGE_FIXTURE's stream-json lines; apikey = agy's own refusal
// (exit 2); adc = what agy 1.5.12 printed for Cloud ADC with unusable credentials (exit 1, "authentication required");
// transient = any other plain failure (exit 1); signedout = empty groups, exit 0. verify = an account Google holds until it
// is verified: agy 1.5.25's eligibility refusal (exit 1); verify-body = the 403 VALIDATION_REQUIRED body agy's log holds
// (cli-*.log, 2026-12-06), the plt token cut to a stand-in.
if (argv.includes("-p") && argv[argv.indexOf("-p") + 1] === "/usage") {
  const mode = process.env.FAKE_AGY_USAGE_MODE_FILE && existsSync(process.env.FAKE_AGY_USAGE_MODE_FILE)
    ? readFileSync(process.env.FAKE_AGY_USAGE_MODE_FILE, "utf8").trim() : "plan";
  if (mode === "plan" && process.env.FAKE_AGY_USAGE_FIXTURE) {
    process.stdout.write(readFileSync(process.env.FAKE_AGY_USAGE_FIXTURE, "utf8"));
    process.exit(0);
  }
  if (mode === "signedout") {
    process.stdout.write(`${JSON.stringify({ event: "command_result", command: { name: "usage", data: { groups: [] } } })}\n`);
    process.exit(0);
  }
  if (mode === "apikey") {
    process.stderr.write("/usage is not available with a Gemini API key\n");
    process.exit(2);
  }
  if (mode === "adc") {
    process.stdout.write(`${JSON.stringify({ event: "result", result: { conversation_id: "", status: "ERROR", response: "", error: "authentication failed or timed out", finished_reason: "error" } })}\n`);
    process.stderr.write("Error: authentication required. Run 'agy.exe' to log in.\nerror: authentication failed or timed out\n");
    process.exit(1);
  }
  const link = "https://accounts.google.com/v3/signin/continue?plt=DUMMY-PLT&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&sarp=1&scc=1&flowName=GlifWebSignIn&authuser";
  if (mode === "verify") {
    const words = `Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.\n\nAlternatively, try signing in with another personal Google account.\n\nPlease verify your account in your browser to continue:\n${link}`;
    process.stdout.write(`${JSON.stringify({ event: "result", result: { conversation_id: "", status: "ERROR", response: "", error: words, finished_reason: "error" } })}\n`);
    process.stderr.write(`error: ${words}\n`);
    process.exit(1);
  }
  if (mode === "verify-body") {
    const help = [{ description: "Verify your account", url: link }, { description: "Learn more", url: "https://support.google.com/accounts?p=al_alert" }];
    process.stderr.write(`Failed to make code assist backend request (https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary): ${JSON.stringify({ error: {
      code: 403, message: "Verify your account to continue.", status: "PERMISSION_DENIED", details: [
        { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "VALIDATION_REQUIRED", domain: "cloudcode-pa.googleapis.com", metadata: {
          validation_error_message: "Verify your account to continue.", validation_url_link_text: "Verify your account", validation_url: link,
          validation_learn_more_link_text: "Learn more", validation_learn_more_url: "https://support.google.com/accounts?p=al_alert" } },
        { "@type": "type.googleapis.com/google.rpc.Help", links: help },
      ] } }, null, 2)}\n`);
    process.exit(1);
  }
  process.stderr.write("usage failed\n");
  process.exit(1);
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", reject);
  });
}

function promptFromStreamJson(raw: string): string | undefined {
  const line = raw.split(/\r?\n/).find((row) => row.trim());
  if (!line) return undefined;
  let msg: { event?: unknown; message?: { content?: unknown } };
  try {
    msg = JSON.parse(line) as { event?: unknown; message?: { content?: unknown } };
  } catch {
    process.stderr.write("error: stream input message is not valid JSON\n");
    process.exit(1);
  }
  if (msg.event !== "user") {
    process.stderr.write('error: stream input message is missing the "event" field\n');
    process.exit(1);
  }
  const content = msg.message?.content;
  if (typeof content === "string") return content;
  if (content == null) return undefined;
  return JSON.stringify(content);
}

const inputFormatIdx = argv.indexOf("--input-format");
const inputFormat = inputFormatIdx !== -1 ? argv[inputFormatIdx + 1] : undefined;
const printIdx = argv.includes("--print") ? argv.indexOf("--print") : argv.indexOf("-p");
let stdinRaw = "";
let prompt: string | undefined;
if (inputFormat === "stream-json") {
  stdinRaw = await readStdin();
  prompt = promptFromStreamJson(stdinRaw);
} else if (printIdx !== -1) {
  prompt = argv[printIdx + 1];
}

if (process.env.FAKE_TURN_LOG) appendFileSync(process.env.FAKE_TURN_LOG, JSON.stringify(prompt) + "\n");
// A background --version probe can overwrite the last invocation dump.
if (process.env.FAKE_AGY_PROMPT_LOG && prompt) appendFileSync(process.env.FAKE_AGY_PROMPT_LOG, JSON.stringify(prompt) + "\n");
// The same for argv: FAKE_AGY_TURN_DUMP holds the last turn, and no probe writes it.
for (const file of [process.env.FAKE_AGY_DUMP, process.env.FAKE_AGY_TURN_DUMP]) {
  if (!file) continue;
  writeFileSync(
    file,
    JSON.stringify(
      {
        argv,
        env: process.env,
        // Lengths only — tests that need the prompt body read `prompt` explicitly.
        stdinBytes: Buffer.byteLength(stdinRaw),
        promptChars: prompt?.length ?? 0,
        prompt,
      },
      null,
      2,
    ),
  );
}

const delayMs = Number(process.env.FAKE_AGY_DELAY_MS ?? 0);
if (Number.isFinite(delayMs) && delayMs > 0) {
  await new Promise((resolve) => setTimeout(resolve, delayMs));
}
const out = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\n");
// Held open until the test creates this file, so overlapping turns are observable.
if (process.env.FAKE_AGY_BEFORE_HOLD && prompt && process.env.FAKE_AGY_HOLD_FILE && !existsSync(process.env.FAKE_AGY_HOLD_FILE)) {
  for (const line of JSON.parse(process.env.FAKE_AGY_BEFORE_HOLD)) out(line);
}
while (process.env.FAKE_AGY_HOLD_FILE && !existsSync(process.env.FAKE_AGY_HOLD_FILE)) {
  await new Promise((resolve) => setTimeout(resolve, 20));
}
if (process.env.FAKE_AGY_MCP_DUMP) {
  let config = "null";
  try {
    config = readFileSync(join(home, ".gemini", "config", "mcp_config.json"), "utf8");
  } catch {}
  writeFileSync(process.env.FAKE_AGY_MCP_DUMP, config);
}

if (process.env.FAKE_AGY_WRITE_HOME === "1" && prompt) {
  const gemini = join(home, ".gemini");
  const cli = join(gemini, "antigravity-cli");
  const id = `helper-${process.pid}`;
  for (const dir of ["conversations", "log", `brain/${id}`, "cache", "presence"]) mkdirSync(join(cli, dir), { recursive: true });
  writeFileSync(join(cli, "conversations", `${id}.db`), "conversation");
  writeFileSync(join(cli, "brain", id, "note.md"), "brain");
  writeFileSync(join(cli, "presence", `${id}.lock`), "lock");
  appendFileSync(join(cli, "log", `cli-${id}.log`), "helper log\n");
  writeFileSync(join(cli, "cache", "last_conversations.json"), JSON.stringify({ [process.cwd()]: id }));
  writeFileSync(join(cli, "settings.json"), JSON.stringify({ trustedFolders: [process.cwd()] }));
  writeFileSync(join(gemini, "state.json"), JSON.stringify({ last: id }));
  appendFileSync(join(gemini, "trustedFolders.json"), `${process.cwd()}\n`);
}

const model = argv.includes("--model") ? argv[argv.indexOf("--model") + 1] : undefined;
const resumed = argv.includes("--conversation") ? argv[argv.indexOf("--conversation") + 1] : undefined;
const store = process.env.FAKE_AGY_CONVERSATIONS_DIR;
const account = process.env.FAKE_AGY_ACCOUNT_FILE && existsSync(process.env.FAKE_AGY_ACCOUNT_FILE)
  ? readFileSync(process.env.FAKE_AGY_ACCOUNT_FILE, "utf8").trim()
  : "default";
const storedConversation = () => {
  if (resumed) return resumed;
  mkdirSync(store!, { recursive: true });
  const id = `conv-${account}-${process.pid}-${Date.now()}`;
  writeFileSync(join(store!, id), account);
  return id;
};
const CONV = store && prompt ? storedConversation() : "conv-fake-123";
if (store && prompt && resumed) {
  const owner = existsSync(join(store, resumed)) ? readFileSync(join(store, resumed), "utf8") : undefined;
  if (owner !== account) {
    const step = (step_index: number, step_type: string) =>
      out({ event: "step_update", conversation_id: CONV, step_update: { conversation_id: CONV, step_index, state: "DONE", step_type } });
    out({ event: "init", conversation_id: CONV, init: { model, cwd: process.cwd(), tools: ["run_command"], permission_mode: "accept-edits" } });
    step(78, "user_input");
    step(79, "system_message");
    step(81, "error_message");
    out({
      event: "result",
      conversation_id: CONV,
      result: {
        conversation_id: CONV,
        status: "ERROR",
        response: "",
        error: "INVALID_ARGUMENT (code 400): Corrupted thought signature.",
        duration_seconds: 874867.3,
        num_turns: 15,
        usage: { input_tokens: 554552, output_tokens: 4902, thinking_tokens: 0, cache_read_tokens: 1819326, total_tokens: 559454 },
        finished_reason: "error",
      },
    });
    process.exit(0);
  }
}
const systemNotice = "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n<SYSTEM_MESSAGE>internal notice</SYSTEM_MESSAGE>";
const cancelledTool = process.env.FAKE_AGY_CANCELLED_TOOL === "1";
const errorFile = process.env.FAKE_AGY_RESULT_ERROR_FILE;
const deniedModel = process.env.FAKE_AGY_DENIED_MODEL && model === process.env.FAKE_AGY_DENIED_MODEL
  ? `Permission 'aiplatform.endpoints.predict' denied on resource '/publishers/google/models/${model.replace(/-low$/, "")}' (or it may not exist).`
  : undefined;
const credentialFile = process.env.FAKE_AGY_CREDENTIAL_FILE;
const signedOut = credentialFile && !existsSync(credentialFile) ? "Request failed with status 401: UNAUTHENTICATED" : undefined;
const resultError = signedOut || deniedModel || refusedAsTooLong(prompt) || process.env.FAKE_AGY_RESULT_ERROR || (errorFile && existsSync(errorFile) ? readFileSync(errorFile, "utf8") : undefined);

// stream-json / --print with no prompt yields no turn (mirrors real CLI).
if (!prompt) process.exit(0);
const resumeFails = Boolean(process.env.FAKE_AGY_RESUME_FAIL)
  || Boolean(process.env.FAKE_AGY_RESUME_FAIL_FILE && existsSync(process.env.FAKE_AGY_RESUME_FAIL_FILE));
if (resumeFails && argv.includes("--conversation")) {
  const diagnostic = process.env.FAKE_AGY_RESUME_FAIL === "multiline"
    ? "agy: conversation 8f2c\nnot found\n"
    : "agy: conversation not found\n";
  await new Promise<never>(() => {
    process.stderr.write(diagnostic, () => process.exit(4));
  });
}

if (process.env.FAKE_AGY_REPLAY) {
  for (const line of JSON.parse(process.env.FAKE_AGY_REPLAY)) out(line);
  process.exit(0);
}

out({ event: "init", conversation_id: CONV, init: { cwd: process.cwd(), tools: ["run_command", "write_to_file"], permission_mode: "accept-edits" } });
out({ event: "step_update", conversation_id: CONV, step_update: { conversation_id: CONV, step_index: 0, state: "ACTIVE", step_type: "tool", tool_name: "write_to_file", tool_info: { name: "write_to_file", parameters: {} } } });
out({
  event: "step_update",
  conversation_id: CONV,
  step_update: {
    conversation_id: CONV,
    step_index: 0,
    state: cancelledTool ? "ERROR" : "DONE",
    step_type: "tool",
    tool_name: "write_to_file",
    tool_info: cancelledTool
      ? { name: "write_to_file", parameters: {}, output: "context canceled" }
      : { name: "write_to_file", parameters: {} },
  },
});
if (process.env.FAKE_AGY_CHECKPOINT_FILE && existsSync(process.env.FAKE_AGY_CHECKPOINT_FILE)) {
  out({ event: "step_update", conversation_id: CONV, step_update: { conversation_id: CONV, step_index: 3, state: "DONE", step_type: "checkpoint", duration_seconds: 9.7 } });
}
if (process.env.FAKE_AGY_SYSTEM_NOTICE === "1") {
  out({ event: "step_update", conversation_id: CONV, step_update: { conversation_id: CONV, step_index: 2, state: "DONE", step_type: "agent_response", text_delta: systemNotice } });
}
const response = resultError
  ? (process.env.FAKE_AGY_RESULT_RESPONSE ?? "")
  : process.env.FAKE_AGY_SYSTEM_NOTICE === "1"
    ? systemNotice + (process.env.FAKE_AGY_AFTER_NOTICE ?? "")
    : process.env.FAKE_AGY_NO_FINAL === "1"
      ? ""
      : cancelledTool
        ? "final text after cancellation"
        : taggedReply(prompt) ?? "done from fake agy";
if (process.env.FAKE_AGY_STREAM === "1") {
  const half = Math.ceil(response.length / 2);
  for (const text_delta of [response.slice(0, half), response.slice(half)].filter(Boolean)) {
    out({ event: "step_update", conversation_id: CONV, step_update: { conversation_id: CONV, step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta } });
  }
}
const fakeUsage = process.env.FAKE_AGY_USAGE
  ? JSON.parse(process.env.FAKE_AGY_USAGE)
  : { input_tokens: 100, output_tokens: 20, thinking_tokens: 0, cache_read_tokens: 5, total_tokens: 125 };
out({ event: "step_update", conversation_id: CONV, step_update: { conversation_id: CONV, step_index: 1, state: "DONE", step_type: "agent_response", usage: fakeUsage } });
if (resultError && process.env.FAKE_AGY_LAST_STEP_TYPE) {
  out({ event: "step_update", conversation_id: CONV, step_update: { conversation_id: CONV, step_index: 2, state: process.env.FAKE_AGY_LAST_STEP_STATE ?? "DONE", step_type: process.env.FAKE_AGY_LAST_STEP_TYPE } });
}
out({
  event: "result",
  conversation_id: CONV,
  result: {
    conversation_id: CONV,
    status: resultError ? "ERROR" : "SUCCESS",
    response,
    error: resultError,
    duration_seconds: 1,
    num_turns: 1,
    usage: fakeUsage,
  },
});
const postResultDelayMs = Number(process.env.FAKE_AGY_POST_RESULT_DELAY_MS ?? 0);
if (Number.isFinite(postResultDelayMs) && postResultDelayMs > 0) {
  await new Promise((resolve) => setTimeout(resolve, postResultDelayMs));
}
process.exit(0);

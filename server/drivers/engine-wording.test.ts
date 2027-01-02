import { expect, it, vi } from "vitest";

import { engineFailure } from "./engine-errors.ts";

const engines = ["claude", "codex", "gemini", "grok", "muse"] as const;
// Claude 2.1.358 (checked against a local server that answers 429), a short throttle on a plan with room.
const throttled = "API Error: Server is temporarily limiting requests (not your usage limit)";
const notices = {
  limit: [
    "You've hit your weekly limit · resets Nov 2, 9am (Asia/Seoul)",
    "You've hit your usage limit. Try again at 11:59 PM.",
    "Individual quota reached. Resets in 90h50m44s.",
    "Rate limit exceeded",
    "API error 429 [request_id=req-test]: Subscription quota exhausted. (rate_limit_error)",
  ],
  "signed-out": [
    "Not logged in · Please run /login",
    "unexpected status 401 Unauthorized",
    "Authentication expired. Please log back in.",
    "Error: Session expired. Run `grok login` to re-authenticate.",
    "run ended with Failed: still unauthorized after a token refresh; run `muse login` again",
  ],
  busy: [
    "API Error: 529 overloaded_error",
    "503 Service Unavailable",
    "503: Please try again later.",
    "Provider overloaded",
    "Service unavailable",
  ],
  payment: [
    "Claude Code can't use your Claude subscription, usually because a payment is past due",
    "To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus.",
    "Payment is past due. Renew your subscription.",
    "Payment is past due. Renew your subscription.",
    "Payment is past due. Renew your subscription.",
  ],
};

function wordings(kind: string, sentence: string) {
  return [
    `Provider error: ${sentence}`,
    `${sentence} See account settings.`,
    `Request failed.\n${sentence}`,
    `${sentence}\nPlease try once more.`,
    sentence.toUpperCase(),
    `\u201c${sentence.replaceAll("'", "’")}\u201d`,
    `Account \u2013 ${sentence}`,
    `${sentence}\r\n`,
    kind === "limit" ? "You've hit your 5-hour limit. Resets at 16:30 UTC." : `Error [request_id=req-test]: ${sentence}`,
    kind === "limit" ? "Weekly limit reached. Resets tomorrow at noon." : `Request rejected: ${sentence} (see details)`,
  ];
}

function classify(engine: typeof engines[number], message: string) {
  const reason = engine === "claude" ? engineFailure(engine, { source: "result", result: { is_error: true, result: message } })
    : engine === "gemini" ? engineFailure(engine, { source: "result", result: { status: "ERROR", error: message } })
    : engine === "muse" ? engineFailure(engine, { source: "turn", status: "failed", error: { kind: "modelError", message } })
    : engineFailure(engine, { source: "rpc", error: { message, ...(engine === "grok" && { code: -32603 }) } });
  if (reason === "rate_limited" || reason === "server_error" || reason === "overloaded") return "busy";
  if (reason === "plan" || reason === "individual" || reason === "model-limit") return "limit";
  return reason === "sign-in" ? "signed-out" : reason;
}

for (const [i, engine] of engines.entries()) {
  for (const [kind, examples] of Object.entries(notices)) {
    it.each(wordings(kind, examples[i]))(`${engine} recognizes a failed ${kind} diagnostic %#`, (message) => {
      expect(classify(engine, message)).toBe(kind);
    });
  }
}

for (const engine of engines) {
  it(`${engine} ignores a success, a tool result, and a file path in a failed diagnostic`, () => {
    const words = "Not logged in. Weekly limit reached. 503 unavailable.";
    expect(engineFailure(engine, { source: "turn", status: "completed", error: { message: words } })).toBeNull();
    expect(engineFailure(engine, { source: "exit", code: 0, stderr: words })).toBeNull();
    expect(engineFailure(engine, { source: "rpc", error: { message: "Tool output: " + words } })).toBeNull();
    expect(engineFailure(engine, { source: "rpc", error: { message: "Cannot read C:\\notes\\" + words + "txt" } })).toBeNull();
    expect(engineFailure(engine, { source: "rpc", error: { message: "File error: 'quota exceeded.txt'" } })).toBeNull();
    expect(engineFailure(engine, { source: "rpc", error: { message: "User said: " + words } })).toBeNull();
    expect(engineFailure(engine, { source: "rpc", error: { message: "Internal error", data: { output: words, file: words } } })).toBeNull();
  });
}

it("leaves a failed command's new diagnostic in the log once, without its secrets", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const stderr = "Account A: weekly limit reached.\nAuthorization: Bearer test-secret-value-1234567890123456 for ed@example.org";
    const input = { source: "exit", code: 1, stderr } as const;
    expect(engineFailure("claude", input, "v2.1.359")).toBe("limit");
    expect(engineFailure("claude", input, "v2.1.359")).toBe("limit");
    expect(warn).toHaveBeenCalledTimes(1);
    const row = String(warn.mock.calls[0]?.[0]);
    expect(row).toContain("claude");
    expect(row).toContain("2.1.359");
    expect(row).toContain("weekly limit reached");
    expect(row).not.toMatch(/test-secret|ed@example|[\r\n]/);
    vi.resetModules();
    const restarted = await import("./engine-errors.ts");
    expect(restarted.engineFailure("claude", input, "v2.1.359")).toBe("limit");
    expect(warn).toHaveBeenCalledTimes(2);
  } finally {
    warn.mockRestore();
  }
});

it("uses specific codes before known diagnostics, and known diagnostics before matching words", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const message = "Not logged in · Please run /login";
    expect(engineFailure("claude", { source: "result", result: { is_error: true, api_error_status: 503, result: message } })).toBe("server_error");
    expect(engineFailure("claude", { source: "result", result: { is_error: false, result: message } })).toBeNull();
    expect(engineFailure("claude", { source: "result", result: { is_error: true, result: message } })).toBe("signed-out");
    expect(engineFailure("codex", { source: "rpc", error: { message, codexErrorInfo: "badRequest" } })).toBeNull();
    expect(engineFailure("muse", { source: "turn", status: "failed", error: { kind: "authRequired", message: "quota exceeded" } })).toBe("signed-out");
    expect(engineFailure("grok", { source: "rpc", error: { code: -32602, message: "usage limit reached" } })).toBeNull();
    expect(engineFailure("grok", { source: "rpc", error: { code: -32603, message: "usage limit reached", data: { error: { type: "invalid_request" } } } })).toBeNull();
    expect(engineFailure("gemini", { source: "result", result: { status: "ERROR", error: "PERMISSION_DENIED (code 403): sign in" } })).toBe("refused");
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

it.each([
  ["claude", { source: "result", result: { is_error: true, api_error_status: 429, result: "Not logged in · Please run /login" } }, "rate_limited"],
  ["claude", { source: "result", result: { is_error: true, api_error_status: 429, result: "Weekly limit reached. See settings." } }, "limit"],
  ["codex", { source: "rpc", error: { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } }, message: "Usage limit reached" } }, "server_error"],
  ["codex", { source: "rpc", error: { codexErrorInfo: "usageLimitExceeded", message: "Provider: You've hit your GPT-6.3 limit. See usage." } }, "model-limit"],
  ["gemini", { source: "result", result: { status: "ERROR", error: "RESOURCE_EXHAUSTED (code 429): billing account required. Review settings." } }, "quota"],
  ["claude", { source: "exit", code: 1, stderr: "New CLI: unknown option '--safe-mode'. See help." }, "option"],
  ["grok", { source: "exit", code: 2, command: "quick", stderr: "error: unexpected argument '--tools' found. See help." }, "option"],
  ["gemini", { source: "exit", code: 2, command: "acp", stderr: 'Invalid: unexpected argument "acp".' }, "no-acp"],
  ["gemini", { source: "exit", code: 1, command: "usage", stderr: "Notice: authentication required. Open the CLI." }, "no-plan"],
  ["gemini", { source: "result", result: { status: "ERROR", error: "INVALID_ARGUMENT (code 400): Invalid thought signature for a previous step." } }, "signature"],
  ["gemini", { source: "result", result: { status: "ERROR", error: "INVALID_ARGUMENT (code 400): API key not valid anymore." } }, "key"],
  ["gemini", { source: "result", result: { status: "ERROR", error: "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets tomorrow." } }, "individual"],
  ["gemini", { source: "result", result: { status: "ERROR", error: "RESOURCE_EXHAUSTED (code 429): Quota exceeded for metric requests." } }, "quota"],
  ["gemini", { source: "result", result: { status: "ERROR", error: "UNAVAILABLE (code 503): not signed in" } }, "server_error"],
  ["gemini", { source: "result", result: { status: "ERROR", error: "INVALID_ARGUMENT (code 400): not signed in" } }, null],
  ["claude", { source: "result", result: { is_error: true, result: "New: You've reached your Opus limit for now." }, assistant: { error: "rate_limit" } }, "model-limit"],
  ["claude", { source: "result", result: { is_error: true, result: "Try again" }, assistant: { error: "usage_limit_reached" } }, "limit"],
  ["claude", { source: "result", result: { is_error: true, api_error_status: 429, api_error_type: "rate_limit_error", result: `${throttled} · Error` }, assistant: { error: "rate_limit", api_error_type: "rate_limit_error" } }, "rate_limited"],
  ["claude", { source: "result", result: { is_error: true, api_error_status: 429, api_error_type: "rate_limit_error", result: `${throttled} · This request would exceed the rate limit. Please try again later.` }, assistant: { error: "rate_limit" } }, "rate_limited"],
  ["claude", { source: "result", result: { is_error: true, api_error_status: 429, api_error_type: "rate_limit_error", result: "API Error: Request rejected (429) · Error" }, assistant: { error: "rate_limit" } }, "rate_limited"],
  ["claude", { source: "result", result: { is_error: true, result: "" }, assistant: { type: "assistant", error: "rate_limit", message: { content: [{ type: "text", text: throttled }] } } }, "rate_limited"],
  ["claude", { source: "exit", code: 1, stderr: `${throttled} · Error` }, null],
  ["claude", { source: "exit", code: 1, stderr: "429 Too Many Requests" }, "rate_limited"],
  ["claude", { source: "result", result: { is_error: true, api_error_status: 429, api_error_type: "rate_limit_error", api_error: "usage_limit_reached", result: "You've hit your 5-hour limit · resets 6:31am (Asia/Seoul)" }, assistant: { error: "rate_limit" } }, "limit"],
  ["claude", { source: "result", result: { is_error: true, api_error_type: "rate_limit_error", result: "You've hit your session limit" }, assistant: { error: "rate_limit" } }, "limit"],
  ["claude", { source: "result", result: { is_error: true, result: "" }, assistant: { type: "assistant", error: "rate_limit", message: { content: [{ type: "text", text: "You've hit your session limit" }] } } }, "limit"],
  ["claude", { source: "result", result: { is_error: true, result: "" }, assistant: { error: "rate_limit", resetsAt: 1798407110 } }, "limit"],
  ["claude", { source: "result", result: { is_error: true, result: "API Error: 403 Attention Required! | Cloudflare" } }, "server_error"],
  ["codex", { source: "rpc", error: { message: "Quota exceeded", codexErrorInfo: "serverOverloaded" } }, "overloaded"],
  ["codex", { source: "rpc", error: { message: "New: To use Codex with your ChatGPT plan, upgrade to Plus now.", codexErrorInfo: "usageLimitExceeded" } }, "payment"],
  ["muse", { source: "turn", status: "failed", error: { kind: "modelError", message: "Subscription quota exhausted. Resets later." } }, "limit"],
] as const)("keeps the provider detail for %s %j", (engine, failure, reason) => {
  expect(engineFailure(engine, failure)).toBe(reason);
});

it.each([
  "Cannot read 'not logged in'",
  "Failed to open 'weekly limit reached'",
  "Tool returned: rate limit exceeded",
  "The user wrote: Please run /login",
  "User input: quota exceeded",
  "Assistant response: Not logged in",
  "Answer: 503 Service unavailable",
  "Cannot access file 'weekly limit reached'",
  "Tool output:\nNot logged in · Please run /login",
  "File contains: 401 Unauthorized",
  "ENOENT: usage limit reached",
  "Command output: 503 service unavailable",
])("keeps a quoted failure out of the log and decision: %s", (message) => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    for (const engine of engines) expect(classify(engine, message)).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

it("rejects tool errors and successful results before reading any fields", () => {
  const line = "Usage limit reached";
  for (const type of ["tool_result", "assistant", "user"]) {
    expect(engineFailure("claude", { source: "result", result: { type, is_error: true, result: line } })).toBeNull();
  }
  expect(engineFailure("gemini", { source: "result", result: { status: "SUCCESS", error: line } })).toBeNull();
  expect(engineFailure("claude", { source: "result", result: { is_error: true, errors: [line] } })).toBeNull();
  expect(engineFailure("grok", { source: "rpc", error: { message: "Internal error", data: { message: line } } })).toBeNull();
});

import type { Engine, FailureReason, engineFailure } from "../drivers/engine-errors.ts";

const unavailable = "This model is not available on your current plan.";
export const astraRefusal = "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.";
export const reasons = ["plan-model", "limit", "signed-out"] as const;
type Diagnostic = { failure: Parameters<typeof engineFailure>[1]; reason: FailureReason };

export const diagnostics = {
  claude: {
    "plan-model": { failure: { source: "result", result: { type: "result", is_error: true, api_error_status: 403, result: unavailable } }, reason: "plan-model" },
    limit: { failure: { source: "result", result: { type: "result", is_error: true, api_error: "rate_limit", result: "You've hit your weekly limit" } }, reason: "limit" },
    "signed-out": { failure: { source: "result", result: { type: "result", is_error: true, api_error_status: 401 } }, reason: "signed-out" },
  },
  codex: {
    "plan-model": { failure: { source: "turn", status: "failed", error: { codex_error_info: "model_not_found", message: astraRefusal } }, reason: "plan-model" },
    limit: { failure: { source: "turn", status: "failed", error: { codexErrorInfo: "usageLimitExceeded" } }, reason: "limit" },
    "signed-out": { failure: { source: "turn", status: "failed", error: { codexErrorInfo: "unauthorized" } }, reason: "signed-out" },
  },
  gemini: {
    "plan-model": { failure: { source: "result", result: { status: "ERROR", error: "PERMISSION_DENIED (code 403): " + unavailable } }, reason: "plan-model" },
    limit: { failure: { source: "result", result: { status: "ERROR", error: "You have exhausted your quota on this model." } }, reason: "plan" },
    "signed-out": { failure: { source: "result", result: { status: "ERROR", error: "authentication expired; please sign in again" } }, reason: "signed-out" },
  },
  grok: {
    "plan-model": { failure: { source: "rpc", error: { code: -32603, data: { error: { code: "model_not_in_plan", message: unavailable } } } }, reason: "plan-model" },
    limit: { failure: { source: "rpc", error: { code: -32603, data: { error: { type: "usage_pool_exhausted" } } } }, reason: "limit" },
    "signed-out": { failure: { source: "rpc", error: { code: -32603, data: { error: { type: "unauthorized" } } } }, reason: "signed-out" },
  },
  muse: {
    "plan-model": { failure: { source: "turn", status: "failed", error: { kind: "modelError", message: unavailable } }, reason: "plan-model" },
    limit: { failure: { source: "turn", status: "failed", error: { message: "Subscription quota exhausted.", quota: { limitKind: "tierLimit" } } }, reason: "limit" },
    "signed-out": { failure: { source: "turn", status: "failed", error: { kind: "authRequired" } }, reason: "signed-out" },
  },
} satisfies Record<Engine, Record<typeof reasons[number], Diagnostic>>;

export const engines = Object.keys(diagnostics) as Engine[];

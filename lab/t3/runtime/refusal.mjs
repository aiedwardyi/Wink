// Which failures prove that the engine did not take a message. Anything else leaves the delivery unknown.
// The command list follows dispatchWasNotAccepted in T3 0.1.16 (MIT, T3 Tools Inc.),
// apps/server/src/orchestration-v2/ThreadMessageIntake.ts.
const commands = new Set([
  "OrchestratorCommandRejectedError", "OrchestratorThreadAlreadyExistsError", "OrchestratorProjectionError",
  "OrchestratorProviderAdapterError", "OrchestratorCommandPreviouslyRejectedError", "OrchestratorCommandIdConflictError",
  "OrchestratorSubagentThreadReadOnlyError", "OrchestratorThreadMovedError", "OrchestratorThreadAboveModeLimitError",
  "OrchestratorProviderSelectionBusyError", "OrchestratorRuntimeModeAboveCeilingError",
  "OrchestratorSteerBlockedByQuestionError", "ThreadManagementProviderInstanceDisabledError",
  "ThreadManagementWorktreeRestoreError",
]);
const calls = new Set(["invalid_request", "thread_not_sendable", "thread_not_found", "capability_denied"]);

export function uncertainDelivery() {
  return Object.assign(new Error("T3 delivery uncertain"), { uncertain: true });
}

export function refusedCommand(type, exit) {
  const failure = exit?.cause?.find?.(entry => entry._tag === "Fail")?.error;
  const { _tag, name } = failure?.cause ?? {};
  const tag = _tag ?? name;
  const refused = commands.has(tag);
  const detail = [refused && tag, failure?.message].filter(Boolean).join(": ");
  return Object.assign(new Error("T3 refused " + type + (detail && ": " + detail)), { refused });
}

export function failedCall(name, text = "no structured result") {
  let code, message = text;
  try {
    const failure = JSON.parse(text);
    if (typeof failure.code === "string" && typeof failure.message === "string") {
      ({ code } = failure);
      message = code + ": " + failure.message;
    }
  } catch {}
  return Object.assign(new Error(name + " failed: " + message), {
    refused: calls.has(code), uncertain: name === "t3_thread_send" && code === "thread_not_found",
  });
}

/**
 * Frees a message that the engine did not take, so the same message can be sent again.
 * Sets `error.refused` for the chat. The ledger has the last word: an earlier attempt may still be unknown.
 */
export async function releaseRefused(receipts, { threadId, messageId }, { key, sending }, error) {
  // A 401 or a refused connection means that the engine never read the request.
  const refused = !sending || error.refused === true || error.status === 401 || error.cause?.code === "ECONNREFUSED";
  if (refused && key) await receipts.release?.(threadId, messageId, key);
  error.refused = refused && receipts.pending?.(threadId).some(row => row.messageId === messageId) === false;
}

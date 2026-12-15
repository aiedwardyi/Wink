// T3 0.1.16 emits provider-turn.updated while the active attempt's pointer is still null.
// Never guess across roots, sessions or retries, and never replace an explicit pointer.
export function withActiveTurn(run, attempt, turns) {
  if (!attempt || attempt.providerTurnId !== null || !run || run.activeAttemptId !== attempt.id ||
      !run.id || run.id !== attempt.runId || !attempt.id || !run.rootNodeId ||
      run.rootNodeId !== attempt.rootNodeId || !run.providerThreadId ||
      run.providerThreadId !== attempt.providerThreadId || !run.providerInstanceId ||
      run.providerInstanceId !== attempt.providerInstanceId || attempt.status !== "running" ||
      attempt.completedAt != null || !["running", "waiting"].includes(run.status) || run.completedAt != null) return attempt;
  let match;
  for (const turn of turns.values()) {
    if (turn.runAttemptId !== attempt.id || turn.status !== "running" ||
        turn.nodeId !== run.rootNodeId || turn.providerThreadId !== run.providerThreadId || turn.completedAt != null) continue;
    if (match || typeof turn.id !== "string" || !turn.id.trim()) return attempt;
    match = turn.id;
  }
  return match ? { ...attempt, providerTurnId: match } : attempt;
}

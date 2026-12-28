import type { SafetyEngine } from "./chat-error.ts";

/** Durable, non-actionable projection of one routine run.
 *
 * Upserted into the conversation the routine reports to. A local run's turn
 * follows it there; cloud and webhook runs keep an isolated execution task.
 */
export interface RoutineRunCardData {
  runId: string;
  routineId: string;
  routineName: string;
  status: "queued" | "running" | "waiting" | "completed" | "failed" | "cancelled" | "missed";
  runOn?: "maus" | "cloud";
  scheduledFor?: number;
  startedAt?: number;
  finishedAt?: number;
  instruction?: string;
  executionThreadId?: string;
  summary?: string;
  error?: string;
  safetyRefusal?: SafetyEngine;
  /** The plan limit a failed run hit: when it comes back and which AI. */
  usageLimit?: { resetsAt: number | null; driverKind: string; planModel?: boolean };
  /** Outside words started it, so its result never becomes part of the bot's later turns. */
  outside?: true;
  /** A bot's own wake_me or ask-due reminder: the bot hears it, the chat does not show it. */
  wake?: true;
}

export function isWakeCard(message: { kind?: string; routineRun?: { wake?: boolean } }): boolean {
  return message.kind === "routine.run" && message.routineRun?.wake === true;
}

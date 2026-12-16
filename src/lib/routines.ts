import type { RoutineRequestSchedule as RoutineSchedule } from "../../shared/routine-request";

type RoutineRunOn = "maus" | "cloud";

type RoutineRunTrigger = "schedule" | "manual" | "webhook";

type RoutineRunStatus =
  | "queued"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"
  | "missed";

export interface Routine {
  id: string;
  name: string;
  prompt: string;
  botId: string;
  runOn: RoutineRunOn;
  enabled: boolean;
  schedule: RoutineSchedule;
  githubError?: string;
  durationMinutes: number;
  sourceThreadId?: string;
  wake?: true;
  nextRunAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface RoutineRun {
  id: string;
  routineId: string;
  routineName: string;
  prompt?: string;
  durationMinutes?: number;
  botId: string;
  runOn: RoutineRunOn;
  scheduledFor: number;
  status: RoutineRunStatus;
  manual: boolean;
  triggerSource?: RoutineRunTrigger;
  webhookId?: string;
  deliveryId?: string;
  /** The conversation this run reports to; the execution stays on `threadId`. */
  sourceThreadId?: string;
  threadId?: string;
  wakeChat?: true;
  replyMessageId?: string;
  cardMessageId?: string;
  startedAt?: number;
  finishedAt?: number;
  output?: string;
  error?: string;
  /** Concise, redacted question or approval reason while status is waiting. */
  attention?: string;
  cost?: number | null;
  denials?: string[];
  createdAt: number;
  seenAt?: number;
}

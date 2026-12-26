import type { GithubProblem } from "../../shared/routine-request";
import type { Translate } from "./i18n";

type RoutineSchedule =
  | { type: "github"; repo: string; event: "opened" | "checks" | "comment" }
  | { type: "once"; at: number }
  | { type: "interval"; minutes: number; weekdays: number[] }
  | { type: "daily"; time: string; weekdays: number[] };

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
  githubError?: GithubProblem;
  durationMinutes?: number;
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
  wake?: true;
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

export function dayNames(weekdays: number[], tag: string): string {
  // 2026-01-04 is a Sunday, so day n of the week is the 4th plus n
  return [...weekdays].sort((a, b) => a - b).map((day) => new Date(2026, 0, 4 + day).toLocaleDateString(tag, { weekday: "short" })).join(", ");
}

export function intervalText(minutes: number, weekdays: number[], tag: string, t: Translate): string {
  const every = minutes % 60
    ? t(minutes === 1 ? "bot.alarmsEveryMinute" : "bot.alarmsEveryMinutes", { n: minutes })
    : t(minutes === 60 ? "bot.alarmsEveryHour" : "bot.alarmsEveryHours", { n: minutes / 60 });
  return weekdays.length === 7 ? every : `${every} · ${dayNames(weekdays, tag)}`;
}

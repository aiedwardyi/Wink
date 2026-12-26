/**
 * Durable payload carried by a chat routine confirmation card.
 *
 * Tool input is normalized before it reaches this shape: timestamps are
 * milliseconds, weekly day names are the scheduler's numeric weekday values,
 * and every text field has already been scrubbed for credential-shaped data.
 * Keeping the normalized operation on the card lets a confirmation survive an
 * app restart without asking the model to interpret the request again.
 */

export type RoutineRequestRunOn = "maus" | "cloud";

/** Why a routine that waits for GitHub does not start right now. */
export type GithubProblem = "missing" | "signin" | "slow" | "unread" | "device" | "elsewhere";

export type RoutineRequestSchedule =
  | { type: "github"; repo: string; event: "opened" | "checks" | "comment" }
  | { type: "once"; at: number }
  | { type: "interval"; minutes: number; weekdays: number[] }
  | { type: "daily"; time: string; weekdays: number[] };

export interface RoutineRequestDefinition {
  name: string;
  instructions: string;
  schedule: RoutineRequestSchedule;
  runOn: RoutineRequestRunOn;
  durationMinutes?: number;
}

export type RoutineRequestChanges = Partial<RoutineRequestDefinition>;

export type RoutineRequestOperation =
  | { action: "create"; routine: RoutineRequestDefinition }
  | { action: "update"; routineId: string; expectedUpdatedAt: number; changes: RoutineRequestChanges }
  | { action: "pause"; routineId: string; expectedUpdatedAt: number }
  | { action: "resume"; routineId: string; expectedUpdatedAt: number }
  | { action: "run_now"; routineId: string; expectedUpdatedAt: number }
  | { action: "delete"; routineId: string; expectedUpdatedAt: number };

export interface RoutineRequestCardData {
  version: 1;
  /** Also used as the scheduler's idempotency key after confirmation. */
  requestId: string;
  /** Authority is fixed when the card is created; an agent cannot redirect it later. */
  botId: string;
  threadId: string;
  createdAt: number;
  operation: RoutineRequestOperation;
  requestedBy?: string[];
  webhook?: true;
  /** Written after a successful confirmation. Useful for support/debugging. */
  appliedAt?: number;
  resultId?: string;
  /** Confirmed on another of the person's PCs than the one that made the card. */
  elsewhere?: true;
  /** Done without a Confirm: the person typed the ask in this chat. */
  atOnce?: true;
}

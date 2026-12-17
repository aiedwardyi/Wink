import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { groupPlanSchema, localPlanSchema, type GroupPlan } from "../shared/group-steps.ts";
import { writeFileAtomic } from "./atomic.ts";
import { redactSecretsInText } from "./redact.ts";
import { TASK_STATE_DIR, type TaskResumePacket } from "./task-state.ts";
import type { GroupRecord, Store } from "./store.ts";
import { broadcastDoorPlan } from "./rooms/door-streams.ts";

export const GROUP_PLAN_NOTICE = " Everyone in this group sees the goal and steps you save. Leave out private details and file paths.";

const cache = new Map<string, GroupPlan[]>();

function path(thread: string) {
  if (!/^[\w-]{1,160}$/.test(thread)) throw new Error("invalid group thread");
  return join(TASK_STATE_DIR, thread + ".steps.json");
}

export function groupPlans(thread: string): GroupPlan[] {
  const known = cache.get(thread);
  if (known) return known;
  let plans: GroupPlan[] = [];
  try {
    plans = localPlanSchema.array().parse(JSON.parse(readFileSync(path(thread), "utf8")));
  } catch { /* A missing or unreadable plan leaves the replies list available. */ }
  cache.set(thread, plans);
  return plans;
}

export function deleteGroupPlans(thread: string) {
  cache.delete(thread);
  rmSync(path(thread), { force: true });
}

function clean(text: string, limit: number) {
  return redactSecretsInText(text.trim()).slice(0, limit);
}

// A folder path is cut to the end, since its names may hold spaces. A web address or relative file loses only its own word.
// "EN/KO", "24/7" and "/evals" are words, not paths.
const PATHS = /(?<![^\s"'“‘(<[])(?:(?:file:\/|[a-z]:[\\/]|~\/|\.{1,2}\/|\/[^\s/]+\/|\S*\\)[\s\S]*|[a-z][a-z\d+.-]*:\/\/\S*|[^\s/]+(?:\/[^\s/]+)*\/[^\s/]+\.\p{L}[\p{L}\d]{0,7}\b)/giu;

// Project to the wire fields even for a plan supplied by a teammate.
export function sharedPlan(plan: GroupPlan): GroupPlan {
  const visible = (text: string, limit: number) => clean(text, limit).replace(PATHS, "…");
  const safe = groupPlanSchema.parse(plan);
  return {
    ...safe, goal: safe.goal && visible(safe.goal, 500),
    plan: safe.plan.map(item => ({ ...item, step: visible(item.step, 200) })),
  };
}

export function putPlan(thread: string, plan: GroupPlan, group?: GroupRecord, store?: Pick<Store, "emit">) {
  const plans = groupPlans(thread);
  const old = plans.find(p => p.botId === plan.botId);
  if (old && (old.updatedAt > plan.updatedAt || JSON.stringify(old) === JSON.stringify(plan))) return;
  const next = [...plans.filter(p => p !== old), plan];
  mkdirSync(TASK_STATE_DIR, { recursive: true });
  writeFileAtomic(path(thread), JSON.stringify(next), { mode: 0o600 });
  cache.set(thread, next);
  if (group?.threadId !== thread) return;
  if (group.hosted) broadcastDoorPlan(group.hosted.roomId, sharedPlan(plan));
  store?.emit({ type: "group", groupId: group.id });
}

export function saveGroupPlan(
  thread: string, botId: string, at: number, fields: Partial<Pick<TaskResumePacket, "plan" | "goal">>,
  lineId?: string, group?: GroupRecord, store?: Pick<Store, "emit">,
) {
  const old = groupPlans(thread).find(p => p.botId === botId);
  const plan = fields.plan?.map(({ step: raw, status }) => {
    const step = clean(raw, 200);
    const prior = old?.plan.find(item => item.step === step);
    if (status === "done" && prior?.status === "done") return prior;
    return { step, status, lineId, doneAt: status === "done" ? at : undefined };
  }) ?? old?.plan ?? [];
  const goal = fields.goal === undefined ? old?.goal : clean(fields.goal, 500);
  const goalAt = fields.goal === undefined ? old?.goalAt : at;
  if (old && goalAt === old.goalAt && goal === old.goal && JSON.stringify(old.plan) === JSON.stringify(plan)) return false;
  putPlan(thread, { botId, goal, goalAt, updatedAt: at, plan }, group, store);
  return true;
}

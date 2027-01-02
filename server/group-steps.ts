import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { groupPlanSchema, localPlanSchema, type GroupPlan } from "../shared/group-steps.ts";
import { steadyNow } from "../shared/steady-time.ts";
import { readJsonFile, writeFileAtomic } from "./atomic.ts";
import { redactSecretsInText } from "./redact.ts";
import { TASK_STATE_DIR, type TaskResumePacket } from "./task-state.ts";
import type { GroupRecord, Store } from "./store.ts";
import { broadcastDoorPlan } from "./rooms/door-streams.ts";

export const GROUP_PLAN_NOTICE = " When someone gives you work of more than one step here, save the steps with update_task_state's plan before you start and mark each done as it ends; quick answers need none. Everyone in this group sees the goal and steps you save. Leave out private details and file paths.";

const cache = new Map<string, GroupPlan[]>();

function path(thread: string) {
  if (!/^[\w-]{1,160}$/.test(thread)) throw new Error("invalid group thread");
  return join(TASK_STATE_DIR, thread + ".steps.json");
}

/** For whoever saves them again: throws while the file cannot be read. */
function savedPlans(thread: string): GroupPlan[] {
  const plans = cache.get(thread) ?? readJsonFile(path(thread), localPlanSchema.array(), []);
  cache.set(thread, plans);
  return plans;
}

export function groupPlans(thread: string): GroupPlan[] {
  try {
    return savedPlans(thread);
  } catch { /* An unreadable plan leaves the replies list available. */
    return [];
  }
}

export function deleteGroupPlans(thread: string) {
  cache.delete(thread);
  rmSync(path(thread), { force: true });
}

const letters = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** The start of a text, never cut inside an emoji. */
export function cutText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = 0;
  for (const { index, segment } of letters.segment(text)) {
    if (index + segment.length > limit) break;
    end = index + segment.length;
  }
  return text.slice(0, end);
}

const clean = (text: string, limit: number) => cutText(redactSecretsInText(text.trim()), limit);

// A folder path is cut to the end, since its names may hold spaces. A web address or relative file loses only its own word.
// "EN/KO", "24/7" and "/evals" are words, not paths.
const PATHS = /(?<![^\s"'“‘(<[])(?:(?:file:\/|[a-z]:[\\/]|~\/|\.{1,2}\/|\/[^\s/]+\/|\S*\\)[\s\S]*|[a-z][a-z\d+.-]*:\/\/\S*|[^\s/]+(?:\/[^\s/]+)*\/[^\s/]+\.\p{L}[\p{L}\d]{0,7}\b)/giu;

export const visibleText = (text: string, limit: number) => clean(text, limit).replace(PATHS, "…");

// Project to the wire fields even for a plan supplied by a teammate.
export function sharedPlan(plan: GroupPlan): GroupPlan {
  const safe = groupPlanSchema.parse(plan);
  return {
    ...safe, goal: safe.goal && visibleText(safe.goal, 500),
    plan: safe.plan.map(item => ({ ...item, step: visibleText(item.step, 200) })),
  };
}

/** False when a newer plan, or this one, is already saved. */
export function putPlan(thread: string, plan: GroupPlan, group?: GroupRecord, store?: Pick<Store, "emit">): boolean {
  const plans = savedPlans(thread);
  const old = plans.find(p => p.botId === plan.botId);
  if (old && (old.updatedAt > plan.updatedAt || JSON.stringify({ ...old, savedAt: undefined }) === JSON.stringify(plan))) return false;
  const next = [...plans.filter(p => p !== old), { ...plan, savedAt: steadyNow() }];
  mkdirSync(TASK_STATE_DIR, { recursive: true });
  writeFileAtomic(path(thread), JSON.stringify(next), { mode: 0o600 });
  cache.set(thread, next);
  if (group?.threadId !== thread) return true;
  if (group.hosted) broadcastDoorPlan(group.hosted.roomId, sharedPlan(plan));
  store?.emit({ type: "group", groupId: group.id });
  return true;
}

/** A step a save marked done. open: the plan held it unfinished before, so this is a real finish and not one listed again. */
export interface EndedStep { step: string; open: boolean }

// A new done step beside a done step that went missing is that one reworded.
function endedSteps(before: GroupPlan["plan"], after: GroupPlan["plan"]): EndedStep[] {
  const was = (step: string) => before.filter(item => item.step === step);
  const ended = [...new Set(after.filter(item => item.status === "done").map(item => item.step))].filter(step => !was(step).some(item => item.status === "done"));
  const reworded = before.filter(item => item.status === "done" && !after.some(each => each.step === item.step)).length;
  return [
    ...ended.filter(step => was(step).length).map(step => ({ step, open: true })),
    ...ended.filter(step => !was(step).length).slice(reworded).map(step => ({ step, open: false })),
  ];
}

/** The steps this save ended, or false when it changed nothing. */
export function saveGroupPlan(
  thread: string, botId: string, at: number, fields: Partial<Pick<TaskResumePacket, "plan" | "goal">>,
  lineId?: string, group?: GroupRecord, store?: Pick<Store, "emit">, line?: string,
): EndedStep[] | false {
  const old = savedPlans(thread).find(p => p.botId === botId);
  const plan = fields.plan?.map(({ step: raw, status }) => {
    const step = clean(raw, 200);
    const prior = old?.plan.find(item => item.step === step);
    if (status === "done" && prior?.status === "done") return prior;
    return { step, status, lineId, doneAt: status === "done" ? at : undefined };
  }) ?? old?.plan ?? [];
  const goal = fields.goal === undefined ? old?.goal : clean(fields.goal, 500);
  const goalAt = fields.goal === undefined ? old?.goalAt : at;
  const askId = fields.plan ? line : old?.askId;
  if (old && goalAt === old.goalAt && goal === old.goal && askId === old.askId && JSON.stringify(old.plan) === JSON.stringify(plan)) return false;
  return putPlan(thread, { botId, goal, goalAt, updatedAt: at, plan, askId }, group, store) ? endedSteps(old?.plan ?? [], plan) : [];
}

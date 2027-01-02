// What a guest gets of the bots' plans in their room: the steps a member's PC gets, masked as a line is.
import type { GroupPlan } from "../../shared/group-steps.ts";
import type { VisitorPlan } from "../../shared/visitors.ts";
import { groupPlans, sharedPlan } from "../group-steps.ts";
import { visitorText } from "./visitor-text.ts";
import { mayReadPlan, type Visitor } from "./visitors.ts";

function planFor(saved: GroupPlan): VisitorPlan {
  const { botId, goal, goalAt, updatedAt, plan } = sharedPlan(saved);
  return { botId, goal: goal && visitorText(goal), goalAt, updatedAt, steps: plan.map(({ step, status, doneAt }) => ({ step: visitorText(step), status, doneAt })) };
}

/** The plans of the bots a page shows, read once for all its guests. A guest without one gets no field. */
export function visitorPlans(threadId: string, botIds: readonly string[]): (visitor: Visitor) => { plans?: VisitorPlan[] } {
  const all = groupPlans(threadId).filter(({ botId }) => botIds.includes(botId)).map((saved) => ({ saved, shown: planFor(saved) }));
  return (visitor) => {
    const plans = all.flatMap(({ saved, shown }) => (mayReadPlan(visitor, saved) ? [shown] : []));
    return plans.length ? { plans } : {};
  };
}

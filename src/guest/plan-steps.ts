import { isVisitorId, type VisitorState } from "../../shared/visitors";
import type { Speaker } from "./parts";

export interface Step {
  key: string;
  title: string;
  owner: Speaker;
  /** begun: started, but its bot is not at work on it. */
  state: "todo" | "begun" | "run" | "done";
  doneAt?: number;
}

export interface Plan {
  goal: string;
  /** In the order of the list. */
  open: Step[];
  /** The newest first. */
  done: Step[];
}

const stepKey = (step: string) => step.trim().replace(/\s+/g, " ").toLowerCase();
const firstSentence = (text: string) => text.trim().split(/(?<=[.!?])(?:\s+|$)|(?<=[。！？])|\r?\n/u, 1)[0]!;

/** As groupTasks in the app: the bots' plans are one list, the newest goal on top. Null while no bot has a step. */
export function planOf(state: VisitorState): Plan | null {
  const plans = (state.plans ?? []).filter((plan) => state.bots.some((bot) => bot.id === plan.botId));
  const members: Speaker[] = [
    ...state.bots.map(({ id, name }) => ({ kind: "bot" as const, id, name })),
    ...state.people.filter(({ id }) => !isVisitorId(id)).map(({ id, name }) => ({ kind: "person" as const, id, name })),
  ].filter(({ name }) => name).sort((a, b) => b.name.length - a.name.length);
  const ownerOf = (step: string, botId: string): Speaker => {
    const text = step.replace(/^@/, "").toLowerCase();
    return members.find(({ name }) => text.startsWith(name.toLowerCase()) && (!text[name.length] || /^[\s,:.·—–-]/u.test(text[name.length]!)))
      ?? { kind: "bot", id: botId, name: state.bots.find((bot) => bot.id === botId)!.name };
  };

  const goalTime = (plan: (typeof plans)[number]) => (plan.goal ? plan.goalAt ?? plan.updatedAt : -1);
  const seat = (botId: string) => state.bots.findIndex((bot) => bot.id === botId);
  const byGoal = [...plans].sort((a, b) => goalTime(b) - goalTime(a) || seat(a.botId) - seat(b.botId));
  const places = new Map<string, number>();
  for (const { steps } of byGoal) for (const { step } of steps) if (!places.has(stepKey(step))) places.set(stepKey(step), places.size);

  const steps = new Map<string, Step>();
  for (const plan of [...plans].sort((a, b) => a.updatedAt - b.updatedAt)) {
    for (const { step, status, doneAt } of plan.steps) {
      const key = stepKey(step);
      if (status === "skipped") {
        steps.delete(key);
        continue;
      }
      const owner = ownerOf(step, plan.botId);
      const named = step.startsWith(`${owner.name}:`) && step.slice(owner.name.length + 1).trim();
      steps.set(key, { key, title: firstSentence(named || step), owner, state: status === "done" ? "done" : status === "active" ? "begun" : "todo", doneAt });
    }
  }
  if (!steps.size) return null;
  const all = [...steps.values()].sort((a, b) => places.get(a.key)! - places.get(b.key)!);
  for (const id of state.working) {
    const now = all.find((step) => step.state === "begun" && step.owner.kind === "bot" && step.owner.id === id);
    if (now) now.state = "run";
  }
  const done = all.filter((step) => step.state === "done").sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0) || places.get(b.key)! - places.get(a.key)!);
  return { goal: byGoal.find((plan) => plan.goal)?.goal ?? state.group, open: all.filter((step) => step.state !== "done"), done };
}

import { describe, expect, it } from "vitest";
import type { VisitorPlan, VisitorState } from "../../shared/visitors";
import { groupTasks } from "@/lib/group-tasks";
import { translate } from "@/lib/i18n";
import { planOf } from "./plan-steps";

const bots = [{ id: "a", name: "Atlas", color: "blue" }, { id: "j", name: "Juno", color: "coral" }];
const plans: VisitorPlan[] = [
  { botId: "a", goal: "A page for the cafe", goalAt: 1, updatedAt: 9, steps: [
    { step: "Collect the photos", status: "done", doneAt: 4 }, { step: "Juno: Choose the colors", status: "done", doneAt: 6 },
    { step: "Build the menu. Prices last.", status: "active" }, { step: "@Edward: Say yes", status: "pending" }, { step: "Put it online", status: "pending" }, { step: "A blog", status: "pending" },
  ] },
  { botId: "j", goal: "The colors", goalAt: 2, updatedAt: 7, steps: [{ step: "Choose the letters", status: "active" }, { step: "put it  Online", status: "done", doneAt: 5 }] },
  { botId: "a2", goal: "Of a bot that left", goalAt: 8, updatedAt: 8, steps: [{ step: "Unseen", status: "active" }] },
];
const state = (more: Partial<VisitorState> = {}): VisitorState => ({
  group: "Cafe", host: "Edward", me: { id: "visitor-1", name: "Mina" }, people: [{ id: "host", name: "Edward" }, { id: "p", name: "Kim" }, { id: "visitor-1", name: "Mina" }], bots, working: [], plans, ...more,
});

describe("a guest's plan", () => {
  it.each([[[]], [["a"]], [["j", "a"]]])("has the goal, steps and order the members see, while %j work", (working) => {
    const seen = planOf(state({ working }))!;
    const members = groupTasks({
      name: "Cafe", host: "Edward", me: { id: "host", host: true }, bots, people: [{ id: "p", name: "Kim" }], lines: [], working: working.map((id) => ({ id, label: "Preparing" })),
      plans: plans.map(({ steps, ...plan }) => ({ ...plan, plan: steps })),
    }, (key) => translate("en", key))!;
    expect(seen.goal).toBe(members.goal);
    const rows = [...members.current, ...members.next].sort((a, b) => a.place - b.place);
    expect(seen.open.map(({ key, owner, state: at }) => [key, owner.name, at])).toEqual(rows.map((row) => [row.key, row.owner.name, row.state]));
    expect(seen.done.map(({ key, doneAt }) => [key, doneAt])).toEqual(members.done.map((row) => [row.key, row.doneAt]));
  });

  it("names a step without its owner and by its first sentence", () => {
    expect(planOf(state())!.open.map(({ title }) => title)).toEqual(["Choose the letters", "Put it online", "Build the menu.", "@Edward: Say yes", "A blog"]);
  });

  it("is none without a step", () => {
    expect(planOf(state({ plans: undefined }))).toBeNull();
    expect(planOf(state({ plans: [{ botId: "a", goal: "Soon", updatedAt: 1, steps: [] }] }))).toBeNull();
    expect(planOf(state({ plans: [{ botId: "a", updatedAt: 1, steps: [{ step: "Dropped", status: "skipped" }] }] }))).toBeNull();
  });
});

// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { VisitorPlan, VisitorState } from "../../shared/visitors";
import { planOf } from "./plan-steps";
import { PlanView } from "./PlanView";
import { Room } from "./room";

const state: VisitorState = { group: "Menu", host: "Eddie", me: { id: "visitor-1", name: "Kim" }, people: [{ id: "host", name: "Eddie" }], bots: [{ id: "a", name: "Atlas", color: "blue" }], working: ["a"] };
const steps = (...each: [string, VisitorPlan["steps"][number]["status"]][]): VisitorState => ({
  ...state, plans: [{ botId: "a", goal: "The winter menu", updatedAt: 2, steps: each.map(([step, status], at) => ({ step, status, ...(status === "done" ? { doneAt: at + 1 } : {}) })) }],
});
let host: HTMLElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const show = (shown: VisitorState) => act(async () => root.render(createElement(PlanView, { plan: planOf(shown)!, state: shown, pictures: { url: async () => null } as unknown as Room["pictures"] })));
const rows = () => [...host.querySelectorAll<HTMLElement>("li")].map((row) => [row.dataset.state, row.querySelector("b")?.firstChild?.textContent ?? row.textContent]);

it("shows the goal, the step a bot is on, and moves on with it", async () => {
  await show(steps(["Collect the dishes", "done"], ["Draw the menu", "active"], ["Eddie: Say yes", "pending"]));
  expect(host.querySelector("h3")!.textContent).toBe("The winter menu");
  expect(host.querySelector(".plan-pill")!.textContent).toBe("Step 2/3");
  expect(rows()).toEqual([["done", "1 done"], ["run", "Draw the menu"], ["todo", "Say yes"]]);
  await act(async () => host.querySelector("button")!.click());
  expect(rows()[1]).toEqual(["done", "Collect the dishes"]);
  await show({ ...steps(["Collect the dishes", "done"], ["Draw the menu", "done"], ["Eddie: Say yes", "done"]), working: [] });
  expect(host.querySelector(".plan-pill")!.textContent).toBe("All done");
  expect(rows().at(-1)).toEqual(["done", "Say yes"]);
});

it("has nothing to change the plan with", async () => {
  await show(steps(["Collect the dishes", "done"], ["Draw the menu", "active"]));
  expect(host.querySelector("input, textarea, a, form, [contenteditable]")).toBeNull();
  expect(host.querySelectorAll("button")).toHaveLength(1);
});

// @vitest-environment happy-dom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { applyLocale } from "@/lib/i18n";
import { VerdictCard, type VerdictCardProps } from "./VerdictCard";

const first = { id: "a", decision: "Take the train", reason: "It gets there sooner." };
const second = { id: "b", decision: "Take the bus", reason: "It costs less." };
const vote = (respondentId: string, answerId: string) => ({ respondentId, answerId });
const complete = {
  eligibleIds: ["1", "2", "3"],
  answers: [first, second],
  votes: [vote("1", "a"), vote("2", "a"), vote("3", "b")],
} satisfies VerdictCardProps;

function render(props: VerdictCardProps) {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(createElement(VerdictCard, props));
  return host;
}

describe("group verdict", () => {
  afterEach(() => applyLocale("en"));

  it("counts each eligible respondent once and shows one share beside the verdict", () => {
    const card = render({
      ...complete,
      eligibleIds: [...complete.eligibleIds, "1"],
      votes: [...complete.votes, vote("1", "a"), vote("guest", "a")],
    });
    expect(Array.from(card.querySelectorAll("header span"), el => el.textContent)).toEqual(["Verdict", "67% agree"]);
    expect(card.textContent?.match(/%/g)).toHaveLength(1);
    expect(card.querySelector("h2")?.textContent).toBe(first.decision);
    expect(card.querySelector("p")?.textContent).toBe(first.reason);
    expect(card.textContent).toContain(second.decision);
    expect(card.textContent).not.toContain(second.reason);
    expect(card.querySelector("button, a, ul, img")).toBeNull();
  });

  it("uses completed votes, independent of roster size and answer order", () => {
    const card = render({
      ...complete,
      eligibleIds: ["1", "2", "3", "4"],
      votes: complete.votes.map(({ respondentId }) => vote(respondentId, "b")),
    });
    expect(card.textContent).toContain("100% agree");
    expect(card.querySelector("h2")?.textContent).toBe(second.decision);
    expect(card.querySelectorAll("p")).toHaveLength(1);
    expect(card.textContent).not.toContain(first.decision);
  });

  it("keeps an even split neutral even when the choices have identical text", () => {
    const splitReason = "Cost and speed matter to different people.";
    const card = render({
      ...complete, splitReason,
      answers: [first, { ...first, id: "b" }],
      votes: [vote("2", "b"), vote("1", "a")],
    });
    expect(card.textContent).toContain("50% each");
    expect(card.querySelector("h2")?.textContent).toBe("No majority");
    expect(card.querySelector("p")?.textContent).toBe(splitReason);
    expect(card.textContent).not.toContain(first.decision);
    expect(card.textContent).not.toContain("agree");
  });

  it("does not declare a winner at half the votes across three choices", () => {
    const card = render({
      ...complete,
      eligibleIds: ["1", "2", "3", "4"],
      answers: [...complete.answers, { ...first, id: "c" }],
      votes: [...complete.votes, vote("4", "c")],
    });
    expect(card.textContent).toContain("Top share 50%");
    expect(card.querySelector("h2")?.textContent).toBe("No majority");
    expect(card.textContent).not.toContain(first.reason);
  });

  it("keeps a three-way tie neutral", () => {
    const card = render({
      ...complete,
      answers: [...complete.answers, { id: "c", decision: "Walk", reason: "It is close." }],
      votes: [vote("1", "a"), vote("2", "b"), vote("3", "c")],
    });
    expect(card.textContent).toContain("33% each");
    expect(card.querySelector("h2")?.textContent).toBe("No majority");
  });

  it("never rounds a dissenting vote into unanimity", () => {
    const eligibleIds = Array.from({ length: 200 }, (_, i) => String(i));
    const card = render({ ...complete, eligibleIds, votes: eligibleIds.map(id => vote(id, id === "0" ? "b" : "a")) });
    expect(card.textContent).not.toContain("100%");
    expect(card.textContent).toContain(second.decision);
  });

  it.each([
    ["no votes", { ...complete, votes: [] }],
    ["one respondent", { ...complete, votes: [vote("1", "a"), vote("1", "a")] }],
    ["conflicting votes", { ...complete, votes: [...complete.votes, vote("1", "b")] }],
    ["missing choice", { ...complete, answers: [first] }],
    ["ambiguous choice", { ...complete, answers: [first, second, first] }],
    ["empty decision", { ...complete, answers: [{ ...first, decision: " " }, second] }],
  ] as const)("draws nothing for %s", (_, props) => {
    expect(render(props).innerHTML).toBe("");
  });

  it("localizes the labels while preserving long supplied text", () => {
    applyLocale("ko");
    const decision = "예약한 열차로 이동하세요. ".repeat(12).trim();
    const card = render({ ...complete, answers: [{ ...first, decision }, second] });
    expect(Array.from(card.querySelectorAll("header span"), el => el.textContent)).toEqual(["결론", "67% 동의"]);
    expect(card.querySelector("h2")?.textContent).toBe(decision);
    expect(card.textContent).toContain("다른 의견");
    expect(render({ ...complete, votes: complete.votes.slice(1) }).textContent).toContain("각 50%");
  });
});

// @vitest-environment happy-dom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { councilView, type Council, type CouncilVote, type LiveCouncil } from "../../shared/council";
import { applyLocale } from "@/lib/i18n";
import { CouncilCard } from "./CouncilCard";
import { QuestionChoiceCard } from "./QuestionChoiceCard";
import { VerdictCard } from "./VerdictCard";

const NAMES = ["Atlas", "Juno", "Lyra", "Vega", "Orion", "Mira", "Nova", "Cleo"];
const pick = (decision: string, reason = `Why ${decision}.`): CouncilVote => ({ pick: decision.toLowerCase(), decision, reason, model: "m" });

function render(votes: (CouncilVote | undefined)[], { live, opened, ...council }: Partial<Council> & { live?: Partial<LiveCouncil>; opened?: string } = {}) {
  const asked: Council = { seats: votes.map((_, i) => ({ botId: NAMES[i]!, name: NAMES[i]!, engine: "codex" })), ...council };
  const rows = votes.flatMap((vote, i) => vote ? [{ id: `row-${NAMES[i]}`, turnLineId: "q", from: { botId: NAMES[i]! }, vote }] : []);
  const running = live && { id: "q", seats: {}, ...live };
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(createElement(CouncilCard, {
    view: councilView("q", asked, rows, running), live: running, opened,
    renderAnswer: (rowId) => `full text of ${rowId}`, modelName: () => "Big Model", onJump: () => {},
  }));
  const seat = (name: string) => host.querySelector<HTMLButtonElement>(`[data-seat][aria-label*="${name}"]`)!;
  return {
    host, seat, text: host.textContent ?? "",
    title: host.querySelector("h2")?.textContent,
    percent: host.querySelector("[data-council-percent]")?.textContent,
    seats: [...host.querySelectorAll<HTMLElement>("[data-seat]")].map((el) => el.dataset.seat),
  };
}
const NAMED: Record<string, number> = { lg: 18, xl: 20, "2xl": 24, "3xl": 30 };
const sizes = (host: Element) => [...host.innerHTML.matchAll(/text-(?:\[([\d.]+)px\]|(lg|xl|2xl|3xl)\b)/g)].map((size) => size[1] ? Number(size[1]) : NAMED[size[2]!]!);
const waiting = (...names: string[]) => ({ seats: Object.fromEntries(names.map((name) => [name, "asked" as const])) });

describe("a question's card", () => {
  afterEach(() => applyLocale("en"));

  it("stands with a seat for each AI before the first answer", () => {
    const card = render([undefined, undefined, undefined, undefined], { live: waiting(...NAMES.slice(0, 4)) });
    expect(card.title).toContain("Asking 4 AIs");
    expect(card.seats).toEqual(["asked", "asked", "asked", "asked"]);
    expect(card.text).toContain("Atlas, Juno, Lyra and Vega are thinking");
    expect(card.percent).toBeUndefined();
    expect(card.seat("Atlas").disabled).toBe(true);
  });

  it("names each choice as it comes in and who is still thinking", () => {
    const card = render([undefined, pick("Wait"), undefined, pick("Buy")], { live: waiting("Atlas", "Lyra") });
    expect(card.title).toBe("2 of 4 answered");
    expect(card.text).toContain("Juno: Wait");
    expect(card.text).toContain("Vega: Buy");
    expect(card.text).toContain("Atlas and Lyra are thinking");
  });

  it("shows the big answer, the share, one reason and the other side", () => {
    const card = render([pick("Wait"), pick("Wait"), pick("Buy"), pick("Wait")]);
    expect(card.title).toBe("Wait");
    expect(card.text).toContain("3 of 4 AIs agree");
    expect(card.percent).toBe("75%");
    expect(card.seats).toEqual(["agree", "agree", "agree", "in"]);
    expect(card.text).toContain("Why Wait.");
    expect(card.text).toContain("Buy. Why Buy.");
  });

  it("does not wait for an answer that cannot turn the result", () => {
    const card = render([pick("Wait"), pick("Wait"), pick("Wait"), undefined], { live: waiting("Vega") });
    expect([card.title, card.percent]).toEqual(["Wait", "75%"]);
    const open = render([pick("Wait"), pick("Wait"), pick("Buy"), undefined], { live: waiting("Vega") });
    expect([open.title, open.percent]).toEqual(["3 of 4 answered", undefined]);
  });

  it("reads well as a tie and as a three-way split", () => {
    const tie = render([pick("Red"), pick("Blue"), pick("Red"), pick("Blue")]);
    expect([tie.title, tie.percent]).toEqual(["No clear winner", "50%"]);
    expect(tie.text).toContain("2 of 4 each");
    const split = render([pick("Red"), pick("Blue"), pick("Green")]);
    expect([split.title, split.percent]).toEqual(["No clear winner", "33%"]);
    for (const side of ["Red", "Blue", "Green"]) expect(split.text).toContain(side);
  });

  it("starts the second row flush when the winning votes fill the first row", () => {
    const card = render([pick("Wait"), pick("Wait"), pick("Wait"), pick("Go"), pick("Go"), {}]);
    expect(card.seat("Vega").classList.contains("ml-2")).toBe(false);
    const split = render([pick("Wait"), pick("Wait"), pick("Wait"), pick("Wait"), pick("Go"), {}]);
    expect(split.seat("Orion").classList.contains("ml-2")).toBe(true);
  });

  it("lets a five-seat phone row grow for a wrapped status", () => {
    const card = render([pick("Wait"), {}, pick("Wait"), pick("Go"), pick("Go")]);
    expect(card.seat("Juno").classList.contains("min-h-[60px]")).toBe(true);
    expect(card.seat("Juno").classList.contains("h-[60px]")).toBe(false);
  });

  it("writes nothing bigger than the question card it stands beside", () => {
    const question = document.createElement("div");
    question.innerHTML = renderToStaticMarkup(createElement(QuestionChoiceCard, { question: "Which one?", options: ["Wait", "Buy"], onPick: () => {} }));
    const title = Math.max(...sizes(question.querySelector("h2")!.parentElement!));
    const old = document.createElement("div");
    old.innerHTML = renderToStaticMarkup(createElement(VerdictCard, { eligibleIds: ["1", "2", "3"], answers: [{ id: "a", decision: "Wait", reason: "Why." }, { id: "b", decision: "Buy", reason: "Why." }], votes: [{ respondentId: "1", answerId: "a" }, { respondentId: "2", answerId: "a" }, { respondentId: "3", answerId: "b" }] }));
    const cards = [
      render([undefined, undefined], { live: waiting("Atlas", "Juno") }).host,
      render([pick("Wait"), undefined], { live: waiting("Juno") }).host,
      render([pick("Wait"), pick("Wait"), pick("Buy")]).host,
      render([pick("Red"), pick("Blue"), pick("Green"), {}, pick("Sky")]).host,
      old,
    ];
    for (const card of cards) expect(Math.max(...sizes(card))).toBeLessThanOrEqual(title);
  });

  it("says in the seat why there is no pick and lets the others decide", () => {
    const card = render([pick("Wait"), {}, undefined, undefined, pick("Wait")], { ends: { Lyra: "limit", Vega: "failed" } });
    expect(card.title).toBe("Wait");
    expect(card.text).toContain("2 of 3 AIs agree");
    expect(card.seat("Juno").textContent).toContain("no clear pick");
    expect(card.seat("Lyra").textContent).toContain("limit");
    expect(card.seat("Vega").textContent).toContain("no answer");
    expect(card.seat("Lyra").disabled).toBe(true);
    expect(card.seat("Juno").disabled).toBe(false);
  });

  it("leaves an open seat without a word where nobody knows how it ended", () => {
    const card = render([pick("Wait"), undefined, undefined]);
    expect(card.text).not.toMatch(/stopped|no answer|thinking/);
    expect(render([undefined, undefined]).title).toBe("Asking 2 AIs");
  });

  it("opens one AI's full answer in place, with the model that wrote it", () => {
    const card = render([pick("Wait"), pick("Wait")], { opened: "Juno" });
    expect(card.seat("Juno").getAttribute("aria-expanded")).toBe("true");
    expect(card.seat("Atlas").getAttribute("aria-expanded")).toBe("false");
    expect(card.text).toContain("full text of row-Juno");
    expect(card.text).toContain("Juno · Big Model");
  });

  it("puts more than five AIs in two rows and speaks Korean", () => {
    const card = render(NAMES.map(() => pick("Wait")));
    expect(card.seats).toHaveLength(8);
    expect(card.host.innerHTML).toContain("repeat(4,");
    const five = render(NAMES.slice(0, 5).map(() => pick("Wait")));
    expect(five.host.innerHTML).toContain("repeat(5,");
    expect(render([undefined, pick("Wait")]).seat("Atlas").title).toBe("Atlas");
    applyLocale("ko");
    expect(render([pick("기차"), pick("기차"), pick("버스")]).text).toContain("AI 3개 중 2개 동의");
  });
});

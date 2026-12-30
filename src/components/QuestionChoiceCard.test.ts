import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { QuestionChoiceCard } from "./QuestionChoiceCard";
import { choiceLabel } from "@/lib/choice-label";
import { applyLocale } from "@/lib/i18n";

describe("QuestionChoiceCard", () => {
  it("renders the compact choice layout with A/B markers and no unanswered footer", () => {
    applyLocale("en");
    const html = renderToStaticMarkup(
      createElement(QuestionChoiceCard, {
        question: "How should the app close?",
        options: ["Finish the current task, then close", "Ask me each time"],
        onPick: () => {},
      }),
    );
    expect(html).toContain("orbit-question-card");
    expect(html).toContain("Your choice");
    expect(html).toContain("How should the app close?");
    expect(html).toContain(">A<");
    expect(html).toContain(">B<");
    expect(html).not.toContain("Write my own answer");
    expect(html).not.toContain("Click a choice to reply");
    expect(html).not.toContain("Answer sent");
    expect(html).not.toContain("min-h-[46px]");
    expect(html).not.toContain("rounded-full border");
  });

  it("shows Answer sent and locks rows when a listed choice was picked", () => {
    applyLocale("en");
    const onPick = vi.fn();
    const html = renderToStaticMarkup(
      createElement(QuestionChoiceCard, {
        question: "Pick?",
        options: ["one", "two"],
        selectedOption: "one",
        onPick,
      }),
    );
    expect(html).toContain("Answered");
    expect(html).toContain("Answer sent");
    expect(html).toContain("data-answered=\"true\"");
    expect(html).toMatch(/disabled/);
  });

  it.each([["en", "Recommended"], ["ko", "추천"]] as const)("shows the bot's own pick as a badge in %s, whichever way it was marked", (locale, badge) => {
    applyLocale(locale);
    for (const mark of ["my pick", "Recommended", "추천", "내 선택"]) {
      const html = renderToStaticMarkup(createElement(QuestionChoiceCard, { options: [`Today (${mark})`, "Tomorrow"], onPick: () => {} }));
      expect(html).toContain(`>${badge}</span>`);
      expect(html).not.toContain(`(${mark})`);
      expect(html.split(badge)).toHaveLength(2);
    }
    applyLocale("en");
  });

  it("takes the mark out only where it starts or ends the choice, every other word stays the bot's own", () => {
    for (const said of ['Name A "(추천)"', "Name A “(my pick)”", 'Call it "Today (추천)"', "이름 「(추천)」", "Don't use '(recommended)'", "Today (morning)",
      "Keep `(my pick)` in the title", "report[recommended].txt", "report(recommended).txt", "Leave config[recommended] empty", "《[추천]》"]) {
      expect(choiceLabel(said)).toEqual({ text: said, recommended: false });
    }
    for (const marked of ["Today (추천)", "Today(추천)", "Today （추천）", "Today (my pick)", "(my pick) Today"]) expect(choiceLabel(marked)).toEqual({ text: "Today", recommended: true });
    expect(choiceLabel('"Today" (추천)')).toEqual({ text: '"Today"', recommended: true });
  });

  it("custom answers show receipt without selecting a row", () => {
    applyLocale("en");
    const html = renderToStaticMarkup(
      createElement(QuestionChoiceCard, {
        options: ["one", "two"],
        customAnswered: true,
        onPick: () => {},
      }),
    );
    expect(html).toContain("Answer sent");
    expect(html).not.toContain("border-accent-text");
  });
});

describe("QuestionChoiceCard subtitle", () => {
  it("keeps Korean words whole at the line end", () => {
    applyLocale("ko");
    const html = renderToStaticMarkup(
      createElement(QuestionChoiceCard, { question: "질문", subtitle: "나중에 다른 일에도 활용할 수 있습니다.", options: ["하나"], onPick: () => {} }),
    );
    applyLocale("en");
    expect(html).toMatch(/<p class="[^"]*break-keep[^"]*">나중에/);
  });
});

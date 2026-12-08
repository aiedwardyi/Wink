import "./ProfileFields.test-dom.ts";
import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { PromptBanner } from "./PromptBanner";

it("staggers individual chevron and cursor marks from left to right", () => {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(createElement(PromptBanner, { cell: 14, transcriptRef: createRef<HTMLDivElement>(), intro: null }));

  for (const selector of ['[fill="var(--prompt-chevron)"] > .prompt-banner-stroke', '[fill="var(--prompt-cursor)"].prompt-banner-stroke']) {
    const marks = [...host.querySelectorAll<SVGTextElement>(`${selector} > text`)];
    const row = marks.filter((mark) => mark.getAttribute("y") === marks[0].getAttribute("y"));
    const delays = row.map((mark) => Number.parseFloat(mark.style.animationDelay));

    expect(delays.length).toBeGreaterThan(1);
    expect(delays.every((delay, i) => i === 0 || delay > delays[i - 1])).toBe(true);
  }
});

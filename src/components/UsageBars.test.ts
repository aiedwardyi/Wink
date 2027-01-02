import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { translate, type LocaleId } from "@/lib/i18n";
import type { UsageBoardWindow } from "@/lib/usage-board";
import { AccountBars } from "./UsageBars";

it("names Spark even when its five-hour limit comes first", () => {
  const session = { id: "five_hour", kind: "session" as const, usedPercent: 20, resetsAt: null, windowMinutes: 300 };
  const windows = [{ ...session, id: "spark:five_hour", usedPercent: 100 }, session];
  const html = renderToStaticMarkup(createElement(AccountBars, {
    engine: "codex", account: { windows }, now: Date.now(), t: (key, vars) => translate("en", key, vars),
  }));
  expect(html).toMatch(/aria-label="[^"]*spark 5h[^"]*0%/i);
});

it("localizes both Gemini quota headings along with the meters in Korean Usage", () => {
  const windows: UsageBoardWindow[] = [
    { id: "five_hour", kind: "session", usedPercent: 30, resetsAt: null, windowMinutes: 300 },
    { id: "seven_day", kind: "week", usedPercent: 10, resetsAt: null, windowMinutes: 10080 },
  ];
  const poolWindows = ["gemini:", "3p:"].flatMap(prefix => windows.map(w => ({ ...w, id: prefix + w.id })));
  const render = (locale: LocaleId) => renderToStaticMarkup(createElement(AccountBars, {
    engine: "gemini", account: { windows, poolWindows }, now: Date.now(),
    t: (key, vars) => translate(locale, key, vars),
  })).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  const english = render("en");
  const korean = render("ko");
  expect(english).toContain("Gemini Models");
  expect(english).toContain("Claude and GPT models");
  expect(korean).toContain("5시간");
  expect(korean).toContain("7일");
  expect(korean).toContain("Gemini 모델");
  expect(korean).toContain("Claude 및 GPT 모델");
  expect(korean).toMatch(/Gemini.*Claude.*GPT/);
  expect(korean).not.toMatch(/Gemini Models|Claude and GPT models/);
});

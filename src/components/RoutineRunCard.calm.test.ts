import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyLocale, type LocaleId } from "@/lib/i18n";
import type { RoutineRunCardData } from "../../shared/routine-run";
import type { Message } from "@/state/store";
import { RoutineRunCard } from "./RoutineRunCard";

const plain = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const outside = (html: string) => plain(html.replace(/<details[\s\S]*?<\/details>/g, ""));
const inside = (html: string) => [...html.matchAll(/<details[\s\S]*?<\/details>/g)].map((m) => plain(m[0])).join("\n");

const now = new Date(2026, 11, 18, 12, 0).getTime();
const resetsAt = new Date(2026, 11, 21, 5, 0).getTime();
const clock = (locale: LocaleId) => new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(resetsAt);

function render(locale: LocaleId, patch: Partial<RoutineRunCardData>) {
  applyLocale(locale);
  const message: Message = { id: "c", role: "bot", kind: "routine.run", at: now, text: "", routineRun: { runId: "r", routineId: "x", routineName: "아침 브리핑 Morning brief", status: "failed", ...patch } };
  return renderToStaticMarkup(createElement(RoutineRunCard, { message }));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
});
afterEach(() => {
  vi.useRealTimers();
  applyLocale("en");
});

describe("a routine run that didn't finish", () => {
  it.each([["en", "Check billing"], ["ko", "결제 확인하기"]] as const)("points to billing after the trial ends (%s)", (locale, label) => {
    const html = render(locale, { error: "Your Pro trial has expired." });
    expect(html).toContain('href="https://claude.ai/settings/billing"');
    expect(outside(html)).toContain(label);
    expect(inside(html)).toContain("Your Pro trial has expired.");
  });

  it.each([
    ["en", (time: string) => `This run didn't finish. Claude's plan is used up. It's back at ${time}.`],
    ["ko", (time: string) => `이번 실행은 끝나지 않았어요. Claude 플랜을 다 썼어요. ${time}에 다시 쓸 수 있어요.`],
  ] as const)("%s: says why with the plan line and its time, under an amber mark", (locale, expected) => {
    const html = render(locale, { error: "usage_limit", usageLimit: { resetsAt, driverKind: "claudeAgent" } });
    expect(outside(html)).toContain(expected(clock(locale)));
    expect(html).toContain("text-warning");
    expect(html).not.toContain("text-danger");
    expect(outside(html)).not.toContain("usage_limit");
    expect(inside(html)).toContain("usage_limit");
  });

  it("shows the whole reason in full color", () => {
    const html = render("en", { error: "usage_limit", usageLimit: { resetsAt, driverKind: "claudeAgent" } });
    expect(html).not.toContain("opacity-70");
    expect(html).toContain('<span aria-live="polite" class="min-w-0">');
  });

  it("uses the chat's plain line for other reasons and keeps the code in Details", () => {
    const html = render("en", { error: "no_final_text" });
    expect(outside(html)).toContain("This run didn't finish. ");
    expect(outside(html)).not.toContain("Failed");
    expect(outside(html)).not.toContain("no_final_text");
    expect(inside(html)).toContain("no_final_text");
  });

  it("still says it calmly for an older card that kept only the code", () => {
    expect(outside(render("ko", { error: "usage_limit" }))).toContain("이번 실행은 끝나지 않았어요. 지금은 이 AI 플랜을 다 썼어요.");
  });
});

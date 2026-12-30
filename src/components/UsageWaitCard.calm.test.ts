import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyLocale, type LocaleId } from "@/lib/i18n";
import { UsageWaitCard } from "./UsageWaitCard";

const plain = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const outside = (html: string) => plain(html.replace(/<details[\s\S]*?<\/details>/g, ""));
const inside = (html: string) => [...html.matchAll(/<details[\s\S]*?<\/details>/g)].map((m) => plain(m[0])).join("\n");

const now = new Date(2026, 11, 18, 12, 0).getTime();
const clock = (locale: LocaleId, at: number) => new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(at);
const CODEX = "You’ve hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Dec 22nd, 9:00 AM.";
const QUOTA = "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 90h50m44s.";
const WEEKLY = "You've hit your weekly limit · resets Dec 21, 5am (Asia/Seoul)";
const codexAt = new Date(2026, 11, 22, 9, 0).getTime();
const quotaAt = now + (90 * 3600 + 50 * 60 + 44) * 1000;
const weeklyAt = Date.UTC(2026, 11, 20, 20, 0);

function card(locale: LocaleId, message: string, driverKind: string | undefined, resetsAt: number | null) {
  applyLocale(locale);
  return renderToStaticMarkup(createElement(UsageWaitCard, { message, receivedAt: now, botId: "b", usageLimit: { resetsAt }, driverKind }));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
});
afterEach(() => {
  vi.useRealTimers();
  applyLocale("en");
});

describe("the plan limit card", () => {
  it.each(["en", "ko"] as const)("shows a plan refusal and the account without a retry (%s)", locale => {
    applyLocale(locale);
    const props = { message: "model_not_found", botId: "b", driverKind: "codex", usageLimit: { resetsAt: null, planModel: true }, onRetry: vi.fn() };
    const empty = renderToStaticMarkup(createElement(UsageWaitCard, { ...props, onDismiss: vi.fn(), chooser: "Choose" }));
    expect(outside(empty)).toContain(locale === "en" ? "This plan doesn't include this model." : "이 요금제에서는 이 모델을 사용할 수 없어요.");
    expect(outside(empty)).toContain("Choose");
    expect(outside(empty)).not.toMatch(/Retry|다시 시도|model_not_found/);
    const moved = renderToStaticMarkup(createElement(UsageWaitCard, { ...props,
      usageWait: { id: "w", ownerDeviceId: "here", state: "finished", resumesAt: null, weekly: false, account: "Studio" } }));
    expect(plain(moved)).toContain(locale === "en" ? "Switched to Studio" : "Studio 계정으로 전환");
    expect(plain(moved)).not.toMatch(/Limit reached|한도 도달/);
  });

  it.each([["en", "Continuing with the Claude 2 account."], ["ko", "Claude 2 계정으로 이어갈게요."]] as const)("never says signed out after going over from a free account (%s)", (locale, words) => {
    applyLocale(locale);
    const html = renderToStaticMarkup(createElement(UsageWaitCard, { message: "Signed out", botId: "b", usageLimit: { resetsAt: null }, limitHandoff: true,
      usageWait: { id: "w", ownerDeviceId: "here", state: "finished", resumesAt: null, weekly: false, account: "Claude 2", signedOut: true, free: true } }));
    expect(plain(html)).toBe(words);
  });

  it("keeps the reason visible after resuming on the same account", () => {
    const html = renderToStaticMarkup(createElement(UsageWaitCard, {
      message: CODEX, receivedAt: now - 7_200_000, botId: "b", driverKind: "codex",
      usageLimit: { resetsAt: now - 60_000 },
      usageWait: { id: "wait", ownerDeviceId: "desk", state: "finished", resumesAt: now - 30_000, weekly: false },
    }));
    expect(html).toContain("data-usage-wait");
    expect(outside(html).trim()).toMatch(/limit|resumed|used up|reset/i);
  });

  it.each([
    ["en", "dispatching", "Limit reached."],
    ["en", "finished", "Limit reached."],
    ["ko", "dispatching", "한도에 닿았어요."],
    ["ko", "finished", "한도에 닿았어요."],
  ] as const)("%s: keeps a heading once the wait is %s", (locale, state, expected) => {
    applyLocale(locale);
    const html = renderToStaticMarkup(createElement(UsageWaitCard, {
      message: CODEX, receivedAt: now - 7_200_000, botId: "b", driverKind: "codex", usageLimit: { resetsAt: now - 60_000 },
      usageWait: { id: "wait", ownerDeviceId: "desk", state, resumesAt: null, weekly: false },
    }));
    expect(outside(html)).toContain(expected);
  });

  it.each([
    ["en", WEEKLY, "claudeAgent", weeklyAt, (time: string) => `Claude's weekly plan is used up. It's back at ${time}. You can switch this bot to another AI until then.`],
    ["ko", WEEKLY, "claudeAgent", weeklyAt, (time: string) => `Claude 주간 플랜을 다 썼어요. ${time}에 다시 쓸 수 있어요. 그동안 다른 AI로 바꿔 쓸 수 있어요.`],
    ["en", QUOTA, "antigravityAgent", quotaAt, (time: string) => `Gemini's plan is used up. It's back at ${time}. You can switch this bot to another AI until then.`],
    ["ko", QUOTA, "antigravityAgent", quotaAt, (time: string) => `Gemini 플랜을 다 썼어요. ${time}에 다시 쓸 수 있어요. 그동안 다른 AI로 바꿔 쓸 수 있어요.`],
    ["en", CODEX, "codex", codexAt, (time: string) => `Codex's plan is used up. It's back at ${time}. You can switch this bot to another AI until then.`],
    ["ko", CODEX, "codex", codexAt, (time: string) => `Codex 플랜을 다 썼어요. ${time}에 다시 쓸 수 있어요. 그동안 다른 AI로 바꿔 쓸 수 있어요.`],
  ] as const)("%s: names the AI and the time for %s", (locale, message, driverKind, at, expected) => {
    const html = card(locale, message, driverKind, at);
    expect(outside(html)).toContain(expected(clock(locale, at)));
  });

  it.each([
    ["en", "Claude's plan is used up for now. You can switch this bot to another AI, or wait until it's back."],
    ["ko", "지금은 Claude 플랜을 다 썼어요. 다른 AI로 바꾸거나 다시 쓸 수 있을 때까지 기다려 주세요."],
  ] as const)("%s: says it calmly when the time is not known", (locale, expected) => {
    expect(outside(card(locale, "Usage limit reached", "claudeAgent", null))).toContain(expected);
  });

  it("shows the Codex reset beyond the text cap and keeps the long link only in Details", () => {
    const link = `https://chatgpt.com/codex/settings/usage?next=${"a".repeat(180)}`;
    const message = CODEX.replace(/https:\S+/, link);
    const html = card("en", message, "codex", null);
    expect(outside(html)).toContain(clock("en", codexAt));
    expect(outside(html)).not.toContain("chatgpt.com");
    expect(inside(html)).toContain(link);
  });

  it("keeps the AI app's own words, links included, inside Details folded shut", () => {
    for (const message of [CODEX, QUOTA]) {
      const html = card("en", message, message === CODEX ? "codex" : "antigravityAgent", message === CODEX ? codexAt : quotaAt);
      expect(outside(html)).not.toContain(message.slice(0, 20));
      expect(outside(html)).not.toContain("chatgpt.com");
      expect(inside(html)).toContain(message === CODEX ? "chatgpt.com/codex/settings/usage" : "Please upgrade your subscription");
      expect(html).not.toMatch(/<details[^>]*\bopen\b/);
    }
  });
});

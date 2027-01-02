import { describe, expect, it } from "vitest";
import { chatUsageLimit, quotaReached, resetFromText } from "./rate-limits.ts";
import { agyAccountError } from "./antigravity.ts";
import { busyResumeReason } from "./retry.ts";

const now = new Date(2026, 11, 18, 12, 0).getTime();
const QUOTA = "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 90h50m44s.";
const codex = (when: string) => `You’ve hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at ${when}.`;

describe("plan limits an AI app words in its own sentence", () => {
  it("reads Antigravity's individual quota as a used-up plan with a clock time", () => {
    expect(agyAccountError(QUOTA)).toBeNull();
    expect(busyResumeReason(QUOTA)).toBeNull();
    expect(quotaReached(QUOTA, now)).toEqual({ resetsAt: now + (90 * 3600 + 50 * 60 + 44) * 1000 });
    expect(quotaReached("You have exhausted your quota on this model.", now)).toEqual({ resetsAt: null });
    expect(quotaReached("You've reached your quota limit. Resets in 3 hours.", now)).toEqual({ resetsAt: now + 3 * 3600 * 1000 });
    expect(quotaReached("Quota exceeded for quota metric 'Generate requests'.", now)).toBeNull();
  });

  it.each([
    ["typed", { error: { codexErrorInfo: "usageLimitExceeded", message: codex("Dec 22nd, 9:00 AM") } }],
    ["untyped", { error: { message: codex("Dec 22nd, 9:00 AM") } }],
    ["object kind", { error: { codexErrorInfo: { usageLimitExceeded: {} }, message: codex("Dec 22nd, 9:00 AM") } }],
    ["bare text", codex("Dec 22nd, 9:00 AM")],
    ["with a year", codex("Dec 22nd, 2026 9:00 AM")],
  ])("reads every form of Codex's usage limit (%s) with its clock time", (_form, failure) => {
    expect(chatUsageLimit("codex", failure, [], true, now)).toMatchObject({ usageLimit: { resetsAt: new Date(2026, 11, 22, 9, 0).getTime() } });
  });

  it("turns Codex's other reset wordings into a clock time", () => {
    expect(chatUsageLimit("codex", { message: codex("9:00 AM") }, [], true, now)?.usageLimit.resetsAt).toBe(new Date(2026, 11, 19, 9, 0).getTime());
    expect(chatUsageLimit("codex", { message: "You've hit your usage limit. Upgrade to Pro (https://openai.com/chatgpt/pricing) or try again in 4 days 3 hours 20 minutes." }, [], true, now)?.usageLimit.resetsAt)
      .toBe(now + ((4 * 24 + 3) * 60 + 20) * 60_000);
    expect(chatUsageLimit("codex", { message: "You've hit your usage limit. Try again later." }, [], true, now)?.usageLimit.resetsAt).toBeNull();
    expect(resetFromText(codex("Jan 2nd, 9:00 AM"), new Date(2026, 11, 30, 12).getTime())).toBe(new Date(2027, 0, 2, 9, 0).getTime());
  });

  it("keeps what is not a plan limit out", () => {
    expect(chatUsageLimit("codex", { message: "stream closed" }, [], true, now)).toBeNull();
    expect(chatUsageLimit("codex", { message: codex("Dec 22nd, 9:00 AM") }, [], false, now)).toBeNull();
    expect(chatUsageLimit("claude", "You've hit your usage limit", [{ id: "five_hour", usedPercent: 40, resetsAt: now + 1000 }], true, now)).toBeNull();
  });
});

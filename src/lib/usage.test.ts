import { describe, expect, it } from "vitest";

import { translate } from "./i18n";
import {
  botUsage,
  cachedInput,
  costCaption,
  formatTokens,
  formatUsd,
  museReading,
  percentUsed,
  planMeterWindows,
  providerReset,
  resetCompact,
  resetCountdown,
  resetPhrase,
  sumUsage,
  usageDetail,
  usageLimitReset,
  windowFillPercent,
  windowKind,
} from "./usage";
import { windowExpired } from "../../shared/usage-limits.ts";

describe("usage formatting", () => {
  it("formats token counts compactly", () => {
    expect(formatTokens(950)).toBe("950");
    expect(formatTokens(12_400)).toBe("12.4k");
    expect(formatTokens(120_000)).toBe("120k");
    expect(formatTokens(2_300_000)).toBe("2.3M");
  });

  it("keeps small dollar amounts visible", () => {
    expect(formatUsd(0)).toBe("$0");
    expect(formatUsd(0.004)).toBe("$0.004");
    expect(formatUsd(0.31)).toBe("$0.31");
  });

  it("does not throw on missing usage fields from older bots.json", () => {
    expect(formatUsd(undefined as unknown as number)).toBe("");
    expect(formatTokens(undefined as unknown as number)).toBe("0");
  });

  it("treats NaN and Infinity cost as missing", () => {
    expect(formatUsd(Number.NaN)).toBe("");
    expect(formatUsd(Number.POSITIVE_INFINITY)).toBe("");
    expect(formatTokens(Number.NaN)).toBe("0");
    expect(formatTokens(Number.POSITIVE_INFINITY)).toBe("0");
    expect(
      sumUsage([
        { input: 1, output: 1, costUsd: Number.NaN, turns: 1 },
        { input: 2, output: 2, costUsd: 0.01, turns: 1 },
      ]),
    ).toEqual({ input: 3, output: 3, costUsd: 0.01, turns: 2 });
  });

  it("carries the cached share through sums and names it in the breakdown", () => {
    // records from before the field existed simply don't contribute to it
    expect(sumUsage([{ input: 100, output: 10, costUsd: null, turns: 1 }, { input: 200, output: 20, cachedInput: 150, costUsd: null, turns: 1 }]))
      .toEqual({ input: 300, output: 30, cachedInput: 150, costUsd: null, turns: 2 });
    expect(sumUsage([{ input: 100, output: 10, costUsd: null, turns: 1 }])).toEqual({ input: 100, output: 10, costUsd: null, turns: 1 });
    // the headline stays the whole figure; the split is what explains it
    const withCached = usageDetail({ input: 88_200, output: 1_200, cachedInput: 79_000, costUsd: null, turns: 5 });
    expect(translate("en", withCached.key, withCached.vars)).toBe("88.2k in (79k cached) · 1.2k out");
    expect(translate("ko", withCached.key, withCached.vars)).toBe("입력 88.2k(캐시 79k) · 출력 1.2k");
    const plain = usageDetail({ input: 900, output: 50, costUsd: null, turns: 1 });
    expect(translate("en", plain.key, plain.vars)).toBe("900 in · 50 out");
    expect(translate("ko", plain.key, plain.vars)).toBe("입력 900 · 출력 50");
    const zeroCache = usageDetail({ input: 900, output: 50, cachedInput: 0, costUsd: null, turns: 1 });
    expect(translate("en", zeroCache.key, zeroCache.vars)).toBe("900 in · 50 out");
    // a cached figure can never exceed the input it is part of, or go negative
    expect(cachedInput({ input: 100, output: 0, cachedInput: 250, costUsd: null, turns: 1 })).toBe(100);
    expect(cachedInput({ input: 100, output: 0, cachedInput: -3, costUsd: null, turns: 1 })).toBe(0);
    expect(cachedInput({ input: 100, output: 0, cachedInput: Number.NaN, costUsd: null, turns: 1 })).toBe(0);
  });

  it("sums across tasks and leaves cost null until one reports it", () => {
    expect(sumUsage([{ input: 1, output: 1, costUsd: null, turns: 1 }, undefined, { input: 2, output: 2, costUsd: null, turns: 1 }])).toEqual({
      input: 3,
      output: 3,
      costUsd: null,
      turns: 2,
    });
    expect(
      botUsage({
        tasks: [
          { threadId: "a", title: "", createdAt: 0, usage: { input: 5, output: 5, costUsd: 0.01, turns: 1 } },
          { threadId: "b", title: "", createdAt: 0 },
          { threadId: "c", title: "", createdAt: 0, usage: { input: 5, output: 5, costUsd: null, turns: 2 } },
        ],
      }),
    ).toEqual({ input: 10, output: 10, costUsd: 0.01, turns: 3 });
  });

  it("captions cost by billing", () => {
    expect(costCaption("subscription")).toMatch(/not billed/);
    expect(costCaption("metered")).toMatch(/API key/);
    expect(costCaption(undefined)).toMatch(/reported/);
  });
});

describe("subscription windows", () => {
  const now = Date.UTC(2026, 8, 3, 12, 0, 0);
  const hours = (n: number) => now + n * 3_600_000;
  const minutes = (n: number) => now + n * 60_000;

  it("classes a window by its id first, then by its length", () => {
    expect(windowKind("five_hour")).toBe("session");
    expect(windowKind("seven_day")).toBe("weekly");
    expect(windowKind("seven_day_opus")).toBe("weekly");
    expect(windowKind("primary", 300)).toBe("session");
    expect(windowKind("secondary", 10_080)).toBe("weekly");
    expect(windowKind("primary")).toBe("session");
    expect(windowKind("secondary")).toBe("weekly");
    expect(windowKind("primary", 1_440)).toBe("other");
  });

  it("shows whole percents and keeps overage honest", () => {
    expect(percentUsed(76.4)).toBe(76);
    expect(percentUsed(0)).toBe(0);
    expect(percentUsed(120)).toBe(120);
    expect(percentUsed(-3)).toBe(0);
    expect(percentUsed(Number.NaN)).toBeNull();
    expect(percentUsed(Number.POSITIVE_INFINITY)).toBeNull();
    expect(percentUsed(undefined)).toBeNull();
    expect(percentUsed("76")).toBeNull();
  });

  it("counts down in days, then hours, then minutes", () => {
    expect(resetCountdown(hours(49), now)).toEqual({ unit: "days", value: 2 });
    expect(resetCountdown(hours(36), now)).toEqual({ unit: "days", value: 2 });
    expect(resetCountdown(hours(30), now)).toEqual({ unit: "days", value: 1 });
    expect(resetCountdown(hours(23.6), now)).toEqual({ unit: "days", value: 1 });
    expect(resetCountdown(hours(5.4), now)).toEqual({ unit: "hours", value: 5 });
    expect(resetCountdown(minutes(59.4), now)).toEqual({ unit: "hours", value: 1 });
    expect(resetCountdown(minutes(20), now)).toEqual({ unit: "minutes", value: 20 });
    expect(resetCountdown(now + 10, now)).toEqual({ unit: "minutes", value: 1 });
    expect(resetCountdown(now, now)).toBeNull();
    expect(resetCountdown(now - 1, now)).toBeNull();
    expect(resetCountdown(null, now)).toBeNull();
    expect(resetCountdown(undefined, now)).toBeNull();
  });

  it("phrases the reset as one complete message, including unknown and passed", () => {
    expect(resetPhrase(hours(49), now)).toEqual({ key: "usage.limits.resetsInDays", vars: { days: 2 } });
    expect(resetPhrase(hours(30), now)).toEqual({ key: "usage.limits.resetsInOneDay" });
    expect(resetPhrase(hours(3), now)).toEqual({ key: "usage.limits.resetsInHours", vars: { hours: 3 } });
    expect(resetPhrase(hours(1), now)).toEqual({ key: "usage.limits.resetsInOneHour" });
    expect(resetPhrase(minutes(5), now)).toEqual({ key: "usage.limits.resetsInMinutes", vars: { minutes: 5 } });
    expect(resetPhrase(now + 30_000, now)).toEqual({ key: "usage.limits.resetsInOneMinute" });
    expect(resetPhrase(null, now)).toEqual({ key: "usage.limits.resetUnknown" });
    expect(resetPhrase(Number.NaN, now)).toEqual({ key: "usage.limits.resetUnknown" });
    expect(resetPhrase(now - 1, now)).toEqual({ key: "usage.limits.resetPassed" });
  });

  it("knows a passed reset from a missing one", () => {
    expect(windowExpired(now - 1, now)).toBe(true);
    expect(windowExpired(now, now)).toBe(true);
    expect(windowExpired(hours(1), now)).toBe(false);
    expect(windowExpired(null, now)).toBe(false);
    expect(windowExpired(undefined, now)).toBe(false);
  });

  it("treats a passed reset as an unusable fill, same as Settings", () => {
    expect(windowFillPercent({ usedPercent: 40, resetsAt: now - 1 }, now)).toBeNull();
    expect(windowFillPercent({ usedPercent: 40, resetsAt: hours(1) }, now)).toBe(40);
    expect(windowFillPercent({ usedPercent: 76.4, resetsAt: null }, now)).toBe(76);
  });

  it("writes the remaining time as 1h55m / 2d5h, not a sentence", () => {
    expect(resetCompact(minutes(115), now)).toEqual({
      key: "usage.limits.compactHm",
      vars: { hours: 1, minutes: 55 },
    });
    expect(resetCompact(hours(53), now)).toEqual({
      key: "usage.limits.compactDh",
      vars: { days: 2, hours: 5 },
    });
    expect(resetCompact(hours(48), now)).toEqual({ key: "usage.limits.compactD", vars: { days: 2 } });
    expect(resetCompact(hours(3), now)).toEqual({ key: "usage.limits.compactH", vars: { hours: 3 } });
    expect(resetCompact(minutes(20), now)).toEqual({ key: "usage.limits.compactM", vars: { minutes: 20 } });
    expect(resetCompact(now + 10, now)).toEqual({ key: "usage.limits.compactM", vars: { minutes: 1 } });
    expect(resetCompact(null, now)).toBeNull();
    expect(resetCompact(now - 1, now)).toBeNull();
  });

  it("picks a live 5-hour and weekly window and hides empty or stale reports", () => {
    expect(planMeterWindows(undefined, now)).toEqual([]);
    expect(planMeterWindows([], now)).toEqual([]);
    expect(
      planMeterWindows([{ id: "five_hour", usedPercent: 40, resetsAt: now - 60_000 }], now),
    ).toEqual([]);

    const five = { id: "five_hour", usedPercent: 10, resetsAt: hours(2) };
    const week = { id: "seven_day", usedPercent: 49, resetsAt: hours(53) };
    const opus = { id: "seven_day_opus", usedPercent: 75, resetsAt: hours(53) };
    const stale = { id: "stale", usedPercent: 40, resetsAt: now - 60_000 };
    expect(planMeterWindows([five, week, opus, stale], now)).toEqual([five, week]);
    expect(planMeterWindows([opus], now)).toEqual([opus]);
    expect(planMeterWindows([{ id: "primary", usedPercent: 12, resetsAt: hours(2), windowMinutes: 300 }], now)).toEqual([
      { id: "primary", usedPercent: 12, resetsAt: hours(2), windowMinutes: 300 },
    ]);
    const primary = { id: "primary", usedPercent: 12, resetsAt: hours(2) };
    const secondary = { id: "secondary", usedPercent: 40, resetsAt: hours(53) };
    expect(planMeterWindows([primary, secondary], now)).toEqual([primary, secondary]);
  });
});

describe("providerReset", () => {
  it.each([
    ["1:30am (America/Los_Angeles)", Date.UTC(2027, 10, 7, 9), Date.UTC(2027, 10, 7, 9, 30)],
    ["1:15am (America/Los_Angeles)", Date.UTC(2027, 10, 7, 8, 45), Date.UTC(2027, 10, 7, 9, 15)],
    ["Jan 2, 9:20pm (America/Los_Angeles)", Date.UTC(2026, 11, 30), Date.UTC(2027, 0, 3, 5, 20)],
    ["Dec 31, 10pm (America/Los_Angeles)", Date.UTC(2027, 0, 1, 8), Date.UTC(2027, 0, 1, 6)],
    ["12:30am (Asia/Kathmandu)", Date.UTC(2026, 11, 31, 18), Date.UTC(2026, 11, 31, 18, 45)],
    ["3:30am (America/Los_Angeles)", Date.UTC(2027, 2, 14, 9), Date.UTC(2027, 2, 14, 10, 30)],
  ] as const)("resolves %s from the receipt date in the provider zone", (text, receivedAt, expected) => {
    expect(providerReset(`resets ${text}`, receivedAt)?.at).toBe(expected);
  });

  it.each(["Feb 30, 9am (UTC)", "Mar 14, 2:30am (America/Los_Angeles)", "Jan 4, 12am (Unknown/Zone)"])("rejects %s", (text) => {
    expect(providerReset(`resets ${text}`, Date.UTC(2027, 0, 1))?.at).toBeNull();
  });
});

describe("usageLimitReset", () => {
  const now = Date.parse("2026-09-13T00:00:00Z");

  it("phrases a reported reset and stays silent about one the provider never sent", () => {
    expect(usageLimitReset(now + 2 * 60 * 60_000, now)).toEqual({ key: "usage.limits.resetsInHours", vars: { hours: 2 } });
    expect(usageLimitReset(null, now)).toBeNull();
    expect(usageLimitReset(undefined, now)).toBeNull();
    expect(usageLimitReset(now - 1, now)).toBeNull();
  });

  it("applies the Muse age rule only to Muse, muting past one hour", () => {
    const t = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) => translate("en", key, vars);
    const at = (ms: number) => new Date(now - ms).toISOString();
    expect(museReading("claudeAgent", at(5 * 3_600_000), now)).toBeNull();
    expect(museReading("museAgent", undefined, now)).toBeNull();
    expect(museReading("museAgent", at(30_000), now)?.label(t)).toBe("As of just now");
    expect(museReading("museAgent", at(60 * 60_000), now)).toMatchObject({ stale: false });
    expect(museReading("museAgent", at(60 * 60_000), now)?.label(t)).toBe("As of 1h ago");
    expect(museReading("museAgent", at(60 * 60_000 + 1), now)).toMatchObject({ stale: true });
    expect(museReading("museAgent", at(4 * 86_400_000), now)?.label(t)).toBe("Last seen 4d ago");
    expect(museReading("museAgent", at(4 * 86_400_000), now)?.label((key, vars) => translate("ko", key, vars))).toBe("마지막 확인 4일 전");
  });
});

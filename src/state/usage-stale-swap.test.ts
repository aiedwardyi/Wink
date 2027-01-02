import { describe, expect, it } from "vitest";

import { initialState, reducer, type InstanceInfo } from "./store";

const drivers = ["claudeAgent", "codex", "grokAgent", "museAgent", "antigravityAgent"];
const report = { observedAt: new Date().toISOString(), windows: [{ id: "seven_day", usedPercent: 100, resetsAt: null }] };
const instance = (driverKind: string, account: string): InstanceInfo => ({
  instanceId: "engine", driverKind, displayName: "Engine", snapshot: { state: "available", authenticated: true, account },
  models: { default: "default", options: [] }, capabilities: {},
});

describe("usage identity swap", () => {
  it.each(drivers)("drops %s numbers when the snapshot email changes", (driver) => {
    const before = { ...initialState, instances: [{ ...instance(driver, "old@example.test"), rateLimits: report }] };
    const next = reducer(before, { type: "instances", instances: [instance(driver, "new@example.test")], preserveRateLimits: true });
    expect(next.instances[0].snapshot.account).toBe("new@example.test");
    expect(next.instances[0].rateLimits).toBeUndefined();
  });

  it.each(drivers)("keeps %s numbers for an unchanged identity", (driver) => {
    const before = { ...initialState, instances: [{ ...instance(driver, "same@example.test"), rateLimits: report }] };
    const next = reducer(before, { type: "instances", instances: [instance(driver, "same@example.test")], preserveRateLimits: true });
    expect(next.instances[0].rateLimits).toBe(report);
  });

  it.each(["old@example.test", "new@example.test", null])("keeps the owner through an unnamed status before %s", account => {
    const old = instance("codex", "old@example.test");
    const before = { ...initialState, instances: [{ ...old, rateLimits: report }] };
    const unnamed = { ...old, snapshot: { ...old.snapshot, account: undefined } };
    const gap = reducer(before, { type: "instances", instances: [unnamed], preserveRateLimits: true });
    const next = { ...old, snapshot: { ...old.snapshot, account: account ?? undefined, authenticated: account !== null } };
    const after = reducer(gap, { type: "instances", instances: [next], preserveRateLimits: true });
    expect(after.instances[0].rateLimits).toBe(account === old.snapshot.account ? report : undefined);
  });

  it("keeps the owner of a live reading received while the address is missing", () => {
    const old = instance("codex", "old@example.test");
    const before = { ...initialState, instances: [{ ...old, rateLimits: report }] };
    const unnamed = { ...old, snapshot: { ...old.snapshot, account: undefined } };
    const gap = reducer(before, { type: "instances", instances: [unnamed], preserveRateLimits: true });
    const live = reducer(gap, { type: "rateLimits", instanceId: "engine", report: { ...report } });
    const next = reducer(live, { type: "instances", instances: [instance("codex", "new@example.test")], preserveRateLimits: true });
    expect(next.instances[0].rateLimits).toBeUndefined();
  });

  it("keeps an unnamed refresh off a later named login without dropping live reports", () => {
    const before = { ...initialState, instances: [instance("grokAgent", "new@example.test")] };
    const action = { type: "rateLimits" as const, instanceId: "engine", report };
    expect(reducer(before, { ...action, identity: undefined }).instances[0].rateLimits).toBeUndefined();
    expect(reducer(before, action).instances[0].rateLimits).toBe(report);
  });

  it.each(drivers)("rejects a late %s manual refresh from the previous identity", (driver) => {
    const before = { ...initialState, instances: [instance(driver, "new@example.test")] };
    const next = reducer(before, { type: "rateLimits", instanceId: "engine", report, identity: "old@example.test" });
    expect(next.instances[0].rateLimits).toBeUndefined();
    const current = reducer(next, { type: "rateLimits", instanceId: "engine", report, identity: "new@example.test" });
    expect(current.instances[0].rateLimits).toBe(report);
  });
});

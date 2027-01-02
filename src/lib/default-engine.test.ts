import { describe, expect, it } from "vitest";

import { defaultModelSelection } from "./default-engine";
import type { InstanceInfo } from "@/state/store";

const RETIRED_KINDS = ["grok", "geminiAgent", "kimiAgent", "droidAgent", "cursorAgent", "qwenAgent", "hermesAgent", "openai-compat", "piAgent", "minimax", "opencodeGo"];

const engine = (
  instanceId: string,
  extra: Partial<InstanceInfo> = {},
): InstanceInfo =>
  ({
    instanceId,
    driverKind: "testAgent",
    displayName: instanceId,
    snapshot: { state: "available" },
    models: { default: `${instanceId}-model`, options: [] },
    ...extra,
  }) as InstanceInfo;

describe("defaultModelSelection", () => {
  it("returns null with no snapshot yet", () => {
    expect(defaultModelSelection(undefined)).toBeNull();
    expect(defaultModelSelection([])).toBeNull();
  });

  it("skips unavailable engines and ones with no default model", () => {
    const instances = [
      engine("down", { snapshot: { state: "unavailable", reason: "no CLI" } }),
      engine("empty", { models: { default: "", options: [] } }),
      engine("ready"),
    ];
    expect(defaultModelSelection(instances)).toEqual({
      mode: "automatic",
      instanceId: "ready",
      model: "ready-model",
    });
  });

  it.each(RETIRED_KINDS)("never picks a retired %s engine a cached snapshot calls available", (driverKind) => {
    expect(defaultModelSelection([engine("old", { driverKind }), engine("ready")])?.instanceId).toBe("ready");
    expect(defaultModelSelection([engine("old", { driverKind })])).toBeNull();
  });

  it("never picks Glimmer by itself", () => {
    const glimmer = engine("glimmer", { driverKind: "glimmerAgent" });
    expect(defaultModelSelection([glimmer, engine("ready")])?.instanceId).toBe("ready");
    expect(defaultModelSelection([glimmer])).toBeNull();
  });

  it("prefers a non-exhausted engine but still falls back to an eligible one", () => {
    const spent = engine("spent", {
      rateLimits: {
        windows: [{ id: "five_hour", usedPercent: 100, resetsAt: null }],
        observedAt: new Date(0).toISOString(),
      },
    });
    expect(defaultModelSelection([spent, engine("fresh")])?.instanceId).toBe("fresh");
    expect(defaultModelSelection([spent])?.instanceId).toBe("spent");
  });

  it.each([true, false])("checks the selected Main's usage and sign-in when the original is pending (%s)", (spent) => {
    const base = engine("codex", { accountOf: "codex", accountMain: false, loginState: "pending",
      pickerSnapshot: { state: "available", authenticated: true }, driverKind: "codex" });
    const main = engine("work", { accountOf: "codex", accountMain: true, snapshot: base.pickerSnapshot,
      rateLimits: { windows: [{ id: "five_hour", usedPercent: spent ? 100 : 5, resetsAt: null }], observedAt: new Date().toISOString() } });
    expect(defaultModelSelection([base, main, engine("other")])?.instanceId).toBe(spent ? "other" : "codex");
  });

  it.each([true, false])("uses Main's remaining plan when only one of two accounts is spent (%s)", (spent) => {
    const plan = (full: boolean) => ({ observedAt: new Date().toISOString(), windows: [{ id: "seven_day", usedPercent: full ? 100 : 5, resetsAt: null }] });
    const base = engine("first", { accountOf: "first", accountMain: false, rateLimits: plan(!spent) });
    const main = engine("work", { accountOf: "first", accountMain: true, rateLimits: plan(spent) });
    expect(defaultModelSelection([base, main, engine("other")])?.instanceId).toBe(spent ? "other" : "first");
  });

  it("keeps an engine whose only spent window is model-specific", () => {
    const opus = engine("sonnet", {
      rateLimits: {
        windows: [{ id: "five_hour", usedPercent: 20, resetsAt: null }, { id: "seven_day_opus", usedPercent: 100, resetsAt: null }],
        observedAt: new Date(0).toISOString(),
      },
    });
    expect(defaultModelSelection([opus, engine("other")])?.instanceId).toBe("sonnet");
    const opusDefault = { ...opus, models: { default: "claude-opus-5-5", options: [] } };
    expect(defaultModelSelection([opusDefault, engine("other")])?.instanceId).toBe("other");
  });

  it("lands on a signed-in engine ahead of a signed-out one", () => {
    const claude = engine("claude", { driverKind: "claudeAgent", snapshot: { state: "available", authenticated: false } });
    const codex = engine("codex", { driverKind: "codex", snapshot: { state: "available", authenticated: true } });
    expect(defaultModelSelection([claude, codex])?.instanceId).toBe("codex");
    const spent = { ...codex, rateLimits: { windows: [{ id: "five_hour", usedPercent: 100, resetsAt: null }], observedAt: new Date(0).toISOString() } };
    expect(defaultModelSelection([claude, spent])?.instanceId).toBe("codex");
    expect(defaultModelSelection([claude])).toBeNull();
  });

  it("skips unchecked subscriptions and preserves access to custom providers", () => {
    const unchecked = engine("grok", { driverKind: "grokAgent" });
    const custom = engine("custom", { access: "custom" });
    expect(defaultModelSelection([unchecked, custom])?.instanceId).toBe("custom");
    expect(defaultModelSelection([unchecked])).toBeNull();
  });

  it("treats a past reset as usable again", () => {
    const reset = engine("reset", {
      rateLimits: {
        windows: [{ id: "five_hour", usedPercent: 100, resetsAt: Date.now() - 1_000 }],
        observedAt: new Date(0).toISOString(),
      },
    });
    expect(defaultModelSelection([reset])?.instanceId).toBe("reset");
  });
});

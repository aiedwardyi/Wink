import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { automaticSiblings, resolveAutomaticSelection, type AutomaticCandidate } from "./automatic-selection.ts";
import type { Login } from "./limit-rotation.ts";

const RETIRED_KINDS = ["grok", "geminiAgent", "kimiAgent", "droidAgent", "cursorAgent", "qwenAgent", "hermesAgent", "openai-compat", "piAgent", "minimax", "opencodeGo"];

const candidate = (
  instanceId: string,
  overrides: Partial<AutomaticCandidate> = {},
): AutomaticCandidate => ({
  instanceId,
  defaultModel: `${instanceId}-default`,
  available: true,
  capabilities: {},
  ...overrides,
});

describe("automatic usage ranking", () => {
  const now = Date.parse("2026-09-12T12:00:00Z");
  const window = (usedPercent: number, resetsAt: number | null = now + 60_000, id = "seven_day") => ({ id, usedPercent, resetsAt });
  const used = (instanceId: string, usedPercent: number, overrides: Partial<AutomaticCandidate> = {}) =>
    candidate(instanceId, { rateLimits: [window(usedPercent)], ...overrides });
  const pick = (candidates: AutomaticCandidate[]) => resolveAutomaticSelection({ candidates })?.instanceId;

  beforeEach(() => { vi.spyOn(Date, "now").mockReturnValue(now); });
  afterEach(() => { vi.restoreAllMocks(); });

  it("checks each login's own Astra allowance before the first send", () => {
    const slots: Login[] = ["main", "spent", "open"].map(id => ({
      id, base: "main", engine: "codex", generation: 0, identity: id, loginKey: id,
    }));
    const previous = "gpt-6.2-astra";
    const current = "gpt-6.3-astra";
    const picked = automaticSiblings("main", current, {
      snapshot: () => slots, login: id => slots.find(slot => slot.id === id), allowed: () => true,
      offers: (id, model) => model === (id === "open" ? current : previous),
      stored: () => ({ observedAt: new Date(now).toISOString(), windows: [
        window(20, null, "five_hour"), window(20), window(100, now + 60_000, previous + ":seven_day"),
      ] }),
    });
    expect(picked.map(slot => slot.id)).toEqual(["open"]);
  });

  it("keeps configured order when all usage is below exhaustion", () => {
    expect(pick([used("first", 99.9), used("second", 0)])).toBe("first");
  });

  it.each(["grokAgent", "codex", "claudeAgent", "future-driver"])("deprioritizes a live exhausted weekly window for any provider: %s", (driverKind) => {
    for (const percent of [100, 125]) {
      expect(pick([used("first", percent, { driverKind }), used("second", 30)])).toBe("second");
      expect(pick([used("first", percent, { driverKind, rateLimits: [window(percent, now + 1, "custom-pool")] }), used("second", 30)])).toBe("second");
    }
  });

  it("keeps usage isolated between accounts on the same driver", () => {
    expect(pick([used("account-a", 100, { driverKind: "claudeAgent" }), used("account-b", 10, { driverKind: "claudeAgent" })])).toBe("account-b");
  });

  it("deprioritizes an exhausted short window when weekly usage is fresh", () => {
    expect(pick([candidate("first", { rateLimits: [window(10), window(100, now + 1, "five_hour")] }), used("second", 0)])).toBe("second");
  });

  it("keeps an engine whose only spent window is model-specific", () => {
    expect(pick([candidate("first", { rateLimits: [window(50), window(100, now + 1, "seven_day_opus")] }), used("second", 0)])).toBe("first");
    expect(pick([candidate("claude", { driverKind: "claudeAgent", rateLimits: [window(50), window(100, now + 1, "seven_day_opus")] }), used("codex", 0, { driverKind: "codex" })])).toBe("codex");
  });

  it("keeps Astra in the same place as the picker when Spark is spent", () => {
    const codex = candidate("codex", { driverKind: "codex", defaultModel: "gpt-6.3-astra",
      rateLimits: [window(10), window(100, now + 1, "spark:five_hour")] });
    expect(pick([codex, used("other", 0)])).toBe("codex");
    expect(pick([{ ...codex, defaultModel: "gpt-6-spark" }, used("other", 0)])).toBe("other");
  });

  it("keeps the first eligible engine when every engine is exhausted", () => {
    expect(pick([used("first", 125), used("second", 100)])).toBe("first");
  });

  it("keeps an exhausted engine when it is the only eligible candidate", () => {
    expect(pick([used("only", 100)])).toBe("only");
  });

  it.each([undefined, []])("treats missing and empty usage like fresh usage: %j", (rateLimits) => {
    const silent = candidate("silent", { rateLimits });
    expect(pick([silent, used("fresh", 0)])).toBe("silent");
    expect(pick([used("fresh", 1), silent])).toBe("fresh");
    expect(pick([used("full", 100), silent])).toBe("silent");
  });

  it.each([0, -1])("ignores expired exhaustion at and before reset time: %i", (offset) => {
    expect(pick([candidate("first", { rateLimits: [window(100, now + offset)] }), used("second", 0)])).toBe("first");
  });

  it.each([null, NaN, Infinity])("retains exhaustion when the reset time is unknown: %s", (resetsAt) => {
    expect(pick([candidate("first", { rateLimits: [window(100, resetsAt)] }), used("second", 0)])).toBe("second");
  });

  it.each([NaN, Infinity, -Infinity])("ignores nonfinite usage percentages: %s", (percent) => {
    expect(pick([used("first", percent), used("second", 0)])).toBe("first");
  });

  it("preserves exhausted continuity ahead of a fresh current selection", () => {
    expect(resolveAutomaticSelection({
      candidates: [used("fresh", 0), used("steady", 100)],
      current: { mode: "automatic", instanceId: "fresh", model: "fresh-default" },
      continuity: { instanceId: "steady", model: "saved-model" },
    })).toMatchObject({ instanceId: "steady", model: "saved-model" });
  });

  it("preserves an exhausted current selection and supported effort without continuity", () => {
    expect(resolveAutomaticSelection({
      candidates: [used("fresh", 0), used("steady", 100, { effortLevels: ["high"] })],
      current: { mode: "automatic", instanceId: "steady", model: "saved-model", effort: "high" },
    })).toMatchObject({ instanceId: "steady", model: "saved-model", effort: "high" });
  });

  it("does not let fresh usage bypass availability or required capabilities", () => {
    const ineligible = [used("offline", 0, { available: false }), used("empty", 0, { defaultModel: "" }), used("incapable", 0)];
    const input = { required: ["browserMcp"] as const };
    expect(resolveAutomaticSelection({ ...input, candidates: [...ineligible, used("full", 100, { capabilities: { browserMcp: true } })] })?.instanceId).toBe("full");
    expect(resolveAutomaticSelection({ ...input, candidates: ineligible })).toBeNull();
  });
});

describe("resolveAutomaticSelection", () => {
  it.each(["qwen", "claude-sonnet-5-6"])("follows the endpoint for %s even when another engine is ready", (model) => {
    const current = { instanceId: "claude", model };
    const local = candidate("claude", { driverKind: "claudeAgent", authenticated: false, baseUrlLoopback: true });
    const other = candidate("codex", { driverKind: "codex", authenticated: true });
    const input = { current, requireAccess: true };
    expect(resolveAutomaticSelection({ ...input, candidates: [local, other] })).toMatchObject(current);
    expect(resolveAutomaticSelection({ ...input, candidates: [{ ...local, available: false }, other] })).toBeNull();
    expect(resolveAutomaticSelection({ ...input, candidates: [{ ...local, baseUrlLoopback: false }] })).toBeNull();
  });

  it("uses the configured local default without granting access to a cloud model on that CLI", () => {
    const local = candidate("codex", {
      driverKind: "codex", authenticated: false, defaultModel: "llamacpp::qwen", providerLoopback: { llamacpp: true },
    });
    const input = { requireAccess: true, candidates: [local] };
    expect(resolveAutomaticSelection(input)).toMatchObject({ instanceId: "codex", model: "llamacpp::qwen" });
    expect(resolveAutomaticSelection({ ...input, current: { instanceId: "codex", model: "gpt-6.2-sol" } })).toBeNull();
    const claude = candidate("claude", { driverKind: "claudeAgent", authenticated: true });
    expect(resolveAutomaticSelection({ ...input, candidates: [local, claude] })?.instanceId).toBe("claude");
  });

  it("keeps a protected Codex provider bound until its own sign-in is verified", () => {
    const current = { instanceId: "codex", model: "gateway::qwen" };
    const codex = candidate("codex", {
      driverKind: "codex", defaultModel: "ollama::qwen", providerLoopback: { gateway: false, ollama: true },
      openAIAuthProviders: ["gateway"],
    });
    const other = candidate("claude", { driverKind: "claudeAgent", authenticated: true });
    const pick = (entry: AutomaticCandidate) => resolveAutomaticSelection({ current, candidates: [entry, other], requireAccess: true });
    expect(pick(codex)).toBeNull();
    expect(pick({ ...codex, authenticated: false })).toBeNull();
    expect(pick({ ...codex, authenticated: true, pendingSignIn: true })).toBeNull();
    expect(pick({ ...codex, authenticated: true })).toMatchObject(current);
  });

  it("never switches a lost provider to a signed-in subscription on the first send", () => {
    const current = { instanceId: "codex", model: "llamacpp::qwen" };
    const claude = candidate("claude", { driverKind: "claudeAgent", authenticated: true });
    const codex = candidate("codex", { driverKind: "codex", authenticated: false });
    for (const candidates of [[claude], [claude, codex], [claude, { ...codex, providerLoopback: { other: false } }]]) {
      expect(resolveAutomaticSelection({ current, candidates, requireAccess: true })).toBeNull();
    }
    const lan = { ...codex, providerLoopback: { llamacpp: false } };
    expect(resolveAutomaticSelection({ current, candidates: [claude, lan], requireAccess: true })).toMatchObject(current);
  });

  it("exempts only the selected local model from the subscription check", () => {
    const instanceId = "codex";
    const candidates = [candidate(instanceId, { driverKind: "codex", authenticated: false })];
    const current = { instanceId, model: "ollama::qwen" };
    const input = { candidates, current, requireAccess: true };
    expect(resolveAutomaticSelection(input)).toMatchObject(current);
    expect(resolveAutomaticSelection({ ...input, current: undefined })).toBeNull();
    expect(resolveAutomaticSelection({ ...input, continuity: { instanceId, model: "openai::test-remote" } })).toBeNull();
    expect(resolveAutomaticSelection({ ...input, required: ["browserMcp"] })).toBeNull();
  });

  it("never introduces an added account to a fresh exhausted Auto pick", () => {
    expect(resolveAutomaticSelection({ candidates: [
      candidate("claude", { rateLimits: [{ id: "seven_day", usedPercent: 100, resetsAt: null }] }),
      candidate("added", { accountOf: "claude" }),
    ] })?.instanceId).toBe("claude");
  });

  it("does not revive an added account from unbound task continuity", () => {
    expect(resolveAutomaticSelection({
      candidates: [candidate("claude"), candidate("added", { accountOf: "claude" })],
      continuity: { instanceId: "added", model: "old" },
    })?.instanceId).toBe("claude");
  });

  it.each([
    ["codex", "gpt-6.2-astra", "low"],
    ["codex", "gpt-6.1-terra", "medium"],
    ["grokAgent", "grok-4.6", "high"],
  ])("gives a new bot the %s default effort", (driverKind, defaultModel, effort) => {
    expect(resolveAutomaticSelection({ candidates: [candidate("engine", {
      driverKind, defaultModel, effortLevels: ["low", "medium", "high", "xhigh", "max"],
    })] })).toEqual({ instanceId: "engine", model: defaultModel, mode: "automatic", effort });
  });

  it("uses configured order without provider-name preferences", () => {
    expect(
      resolveAutomaticSelection({ candidates: [candidate("second"), candidate("claude")] }),
    ).toMatchObject({ mode: "automatic", instanceId: "second", model: "second-default" });
  });

  it("preserves a supported saved effort", () => {
    expect(resolveAutomaticSelection({
      candidates: [candidate("grok", { driverKind: "grokAgent", defaultModel: "grok-4.6", effortLevels: ["low", "medium", "high"] })],
      current: { instanceId: "grok", model: "grok-4.6", mode: "automatic", effort: "medium" },
    })?.effort).toBe("medium");
  });

  it("drops a saved xhigh when resolving onto grok-4.5, keeps it on 4.6", () => {
    const levels: ("low" | "medium" | "high" | "xhigh")[] = ["low", "medium", "high", "xhigh"];
    expect(resolveAutomaticSelection({
      candidates: [candidate("grok", { driverKind: "grokAgent", defaultModel: "grok-4.5", effortLevels: levels })],
      current: { instanceId: "grok", model: "grok-4.5", mode: "automatic", effort: "xhigh" },
    })?.effort).toBe("high");
    expect(resolveAutomaticSelection({
      candidates: [candidate("grok", { driverKind: "grokAgent", defaultModel: "grok-4.6", effortLevels: levels })],
      current: { instanceId: "grok", model: "grok-4.6", mode: "automatic", effort: "xhigh" },
    })?.effort).toBe("xhigh");
  });

  it("keeps the engine and model that last ran this task", () => {
    expect(
      resolveAutomaticSelection({
        candidates: [candidate("first"), candidate("steady")],
        current: { mode: "automatic", instanceId: "first", model: "first-default" },
        continuity: { instanceId: "steady", model: "steady-long-task" },
      }),
    ).toMatchObject({ instanceId: "steady", model: "steady-long-task" });
  });

  it("filters unavailable and incapable engines", () => {
    expect(
      resolveAutomaticSelection({
        candidates: [
          candidate("offline", { available: false, capabilities: { browserMcp: true } }),
          candidate("plain"),
          candidate("browser", { capabilities: { browserMcp: true } }),
        ],
        required: ["browserMcp"],
      }),
    ).toMatchObject({ instanceId: "browser" });
  });

  it("never resolves to Glimmer by itself", () => {
    const glimmer = candidate("glimmer", { driverKind: "glimmerAgent" });
    expect(resolveAutomaticSelection({ candidates: [glimmer, candidate("codex", { driverKind: "codex" })] })).toMatchObject({ instanceId: "codex" });
    expect(resolveAutomaticSelection({ candidates: [glimmer] })).toBeNull();
  });

  it.each(RETIRED_KINDS)("never resolves to a retired %s engine a cached probe calls available", (driverKind) => {
    const retired = candidate("old", { driverKind });
    expect(resolveAutomaticSelection({
      candidates: [retired, candidate("codex", { driverKind: "codex" })],
      current: { mode: "automatic", instanceId: "old", model: "old-default" },
      continuity: { instanceId: "old", model: "old-default" },
    })).toMatchObject({ instanceId: "codex", model: "codex-default" });
    expect(resolveAutomaticSelection({ candidates: [retired] })).toBeNull();
  });

  it("starts a fresh pick on Claude Opus 5.6 medium ahead of earlier engines", () => {
    const claude = candidate("claude", { driverKind: "claudeAgent", defaultModel: "claude-sonnet-5-6", effortLevels: ["low", "medium", "high"] });
    expect(resolveAutomaticSelection({ candidates: [candidate("grok", { driverKind: "grokAgent" }), claude] }))
      .toMatchObject({ instanceId: "claude", model: "claude-opus-5-6", effort: "medium" });
  });

  it("keeps a bot already on another engine and falls past exhausted Claude", () => {
    const claude = candidate("claude", { driverKind: "claudeAgent" });
    const grok = candidate("grok", { driverKind: "grokAgent" });
    expect(resolveAutomaticSelection({ candidates: [grok, claude], current: { mode: "automatic", instanceId: "grok", model: "grok-4.7" } }))
      .toMatchObject({ instanceId: "grok", model: "grok-4.7" });
    expect(resolveAutomaticSelection({
      candidates: [grok, { ...claude, rateLimits: [{ id: "seven_day", usedPercent: 100, resetsAt: null }] }],
    })).toMatchObject({ instanceId: "grok", model: "grok-default" });
  });

  it("lands a fresh pick on a signed-in engine ahead of signed-out Claude", () => {
    const claude = candidate("claude", { driverKind: "claudeAgent", authenticated: false });
    const codex = candidate("codex", { driverKind: "codex", authenticated: true });
    expect(resolveAutomaticSelection({ candidates: [claude, codex] })).toMatchObject({ instanceId: "codex", model: "codex-default" });
    expect(resolveAutomaticSelection({ candidates: [claude, { ...codex, rateLimits: [{ id: "seven_day", usedPercent: 100, resetsAt: null }] }] }))
      .toMatchObject({ instanceId: "codex" });
    expect(resolveAutomaticSelection({ candidates: [claude] })).toMatchObject({ instanceId: "claude" });
    expect(resolveAutomaticSelection({ candidates: [claude, codex], current: { mode: "automatic", instanceId: "claude", model: "claude-opus-5-6" } }))
      .toMatchObject({ instanceId: "claude" });
  });

  it("returns null when no working engine meets the job", () => {
    expect(
      resolveAutomaticSelection({
        candidates: [candidate("plain")],
        required: ["computerMcp"],
      }),
    ).toBeNull();
  });

  it("asks a spare last seen full without a reset time once, and takes over when Main is signed out", () => {
    const now = Date.now();
    const day = 24 * 60 * 60_000;
    const slots: Login[] = ["main", "stale-null", "stale-known", "ready"].map((id) => ({
      id, base: "main", engine: "claude", generation: 0, identity: id, loginKey: id,
    }));
    const stored = new Map([
      ["main", { observedAt: new Date(now).toISOString(), windows: [{ id: "five_hour", usedPercent: 100, resetsAt: now + 3_600_000 }] }],
      ["stale-null", { observedAt: new Date(now - 9 * day).toISOString(), windows: [{ id: "seven_day", usedPercent: 100, resetsAt: null }] }],
      ["stale-known", { observedAt: new Date(now - 2 * 3_600_000).toISOString(), windows: [{ id: "seven_day", usedPercent: 100, resetsAt: now + 3_600_000 }] }],
      ["ready", { observedAt: new Date(now).toISOString(), windows: ["five_hour", "seven_day"].map(id => ({ id, usedPercent: 10, resetsAt: now + 3_600_000 })) }],
    ]);
    const rotation = {
      snapshot: (_refused?: string, source?: Login) => source ? [source, ...slots.filter(slot => slot.id !== source.id)] : slots,
      login: (id: string) => slots.find(slot => slot.id === id),
      allowed: () => true,
      stored: (id: string) => stored.get(id),
    };
    const stalePicks = automaticSiblings("main", "claude-opus-5-6", rotation, new Set());
    expect(stalePicks.map(slot => slot.id)).toEqual(["stale-null"]);
    const signedOutRotation = {
      ...rotation,
      signedOut: (id: string) => id === "main" ? slots[0] : undefined,
      snapshot: (_refused?: string, source?: Login) => [...(source ? [source] : []), slots[3]!],
      stored: (id: string) => id === "main" ? undefined : stored.get(id),
    };
    expect(automaticSiblings("main", "claude-opus-5-6", signedOutRotation).map(slot => slot.id)).toEqual(["ready"]);
  });
});

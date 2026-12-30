import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { STATIC_ANTIGRAVITY_MODELS } from "../../server/drivers/antigravity.ts";
import { translate } from "./i18n";
import {
  chipEffortLabel,
  chipEffortShortLabel,
  chipPhoneName,
  displayedChipEffort,
  engineBadgeText,
  modelChipText,
  modelChipTitle,
  modelFamilyAccent,
} from "./model-chip";
import { contrast, hex } from "./terminal-appearance";
import { mixUps, shade } from "./testing/color-distance";

const grok = {
  displayName: "Grok",
  driverKind: "grokAgent",
  models: {
    default: "grok-4.6",
    options: [
      { id: "grok-4.6", label: "Grok 4.6" },
      { id: "grok-4.5", label: "Grok 4.5" },
    ],
  },
};

const t = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) =>
  translate("en", key, vars);

describe("modelChipText", () => {
  it("shows the live model name in automatic mode, never the word Automatic", () => {
    expect(modelChipText({ instance: grok, model: "grok-4.6" }, t)).toBe("Grok 4.6");
    expect(modelChipText({ instance: grok, model: "grok-4.6" }, t)).not.toMatch(/automatic/i);
  });

  it("keeps the pinned model label", () => {
    expect(modelChipText({ instance: grok, model: "grok-4.5" }, t)).toBe("Grok 4.5");
  });

  it("falls back to the raw id when the catalog row is missing", () => {
    expect(modelChipText({ model: "grok-4.6" }, t)).toBe("grok-4.6");
  });

  it("uses unresolved when there is no live model id", () => {
    expect(modelChipText({ model: "" }, t)).toBe("unresolved");
  });

  it("strips a tier in parens from an Antigravity catalog label", () => {
    const antigravity = {
      displayName: "Gemini (Antigravity)",
      models: {
        default: "gemini-3.8-flash-high",
        options: [
          { id: "gemini-3.8-flash-high", label: "Gemini 3.8 Flash (High)" },
          { id: "gemini-3.8-flash-medium", label: "Gemini 3.8 Flash (Medium)" },
          { id: "gemini-3.8-flash-low", label: "Gemini 3.8 Flash (Low)" },
        ],
      },
    };
    expect(
      modelChipText({ instance: antigravity, model: "gemini-3.8-flash-high" }, t),
    ).toBe("Gemini 3.8 Flash");
    expect(
      modelChipText({ instance: antigravity, model: "gemini-3.8-flash-high" }, t),
    ).not.toMatch(/\(High\)/);
  });

  it("shows a Neon selection as base name plus tier, same as Flash", () => {
    const neon = { displayName: "Gemini (Antigravity)", models: STATIC_ANTIGRAVITY_MODELS };
    expect(modelChipText({ instance: neon, model: "gemini-4-neon-low" }, t)).toBe("Gemini 4 Neon");
    expect(displayedChipEffort(neon, "gemini-4-neon-low", undefined)).toBe("low");
    expect(modelChipTitle({ mode: "pinned", instance: neon, model: "gemini-4-neon-low" }, t)).toContain(
      "Gemini 4 Neon · Low",
    );
  });

  it("keeps a lone legacy tier label verbatim when no badge renders", () => {
    const legacy = {
      displayName: "Legacy",
      models: {
        default: "gpt-oss-120b-medium",
        options: [{ id: "gpt-oss-120b-medium", label: "GPT-OSS 120B (Medium)" }],
      },
    };
    expect(displayedChipEffort(legacy, "gpt-oss-120b-medium", undefined)).toBeUndefined();
    expect(modelChipText({ instance: legacy, model: "gpt-oss-120b-medium" }, t)).toBe(
      "GPT-OSS 120B (Medium)",
    );
    expect(
      modelChipTitle({ mode: "pinned", instance: legacy, model: "gpt-oss-120b-medium" }, t),
    ).toContain("(Medium)");
  });

  it("keeps non-tier parens such as Auto (recommended) verbatim", () => {
    const gemini = {
      displayName: "Gemini API",
      models: {
        default: "auto",
        options: [{ id: "auto", label: "Auto (recommended)" }],
      },
    };
    expect(modelChipText({ instance: gemini, model: "auto" }, t)).toBe(
      "Auto (recommended)",
    );
  });
});

describe("modelChipTitle", () => {
  it("names the live engine in the automatic tooltip", () => {
    expect(modelChipTitle({ mode: "automatic", instance: grok, model: "grok-4.6" }, t)).toBe(
      "Stay on this engine while it works. Currently Grok 4.6.",
    );
  });

  it("says unresolved when automatic has no live instance yet", () => {
    expect(modelChipTitle({ mode: "automatic", model: "grok-4.6" }, t)).toBe(
      "Stay on this engine while it works. Currently unresolved.",
    );
  });

  it("uses a complete pinned phrase instead of glued fragments", () => {
    expect(modelChipTitle({ mode: "pinned", instance: grok, model: "grok-4.5" }, t)).toBe(
      "Grok · Grok 4.5",
    );
  });

  it("writes Jennova once, with its version", () => {
    const jennova = { displayName: "Jennova", driverKind: "glimmerAgent", models: { default: "glimmer-1.5", options: [{ id: "glimmer-1.5", label: "Jennova 0.1", builtOn: "Muse Glimmer 1.5" }] } };
    expect(modelChipTitle({ mode: "pinned", instance: jennova, model: "glimmer-1.5", effort: "high" }, t)).toBe("Jennova · 0.1 · High");
  });

  it("keeps the tooltip truthful with the derived tier for suffixed ids", () => {
    const title = modelChipTitle(
      { mode: "pinned", instance: antigravity, model: "gemini-3.8-flash-high" },
      t,
    );
    // Unified with the header chip: capitalized one-line Model · Effort.
    expect(title).toContain("Gemini 3.8 Flash · High");
    expect(title).not.toContain("· high");
    expect(title).not.toMatch(/\(High\)/);
  });

  it("localizes the tooltip effort while the badge does the same", () => {
    const tko = (
      key: Parameters<typeof translate>[1],
      vars?: Record<string, string | number>,
    ) => translate("ko", key, vars);
    const title = modelChipTitle(
      { mode: "pinned", instance: antigravity, model: "gemini-3.8-flash-high" },
      tko,
    );
    expect(title).toContain("높음");
    expect(title).not.toMatch(/\(High\)/);
  });
});

const antigravity = {
  displayName: "Gemini (Antigravity)",
  models: {
    default: "gemini-3.8-flash-high",
    options: [
      { id: "gemini-3.8-flash-high", label: "Gemini 3.8 Flash (High)" },
      { id: "gemini-3.8-flash-medium", label: "Gemini 3.8 Flash (Medium)" },
      { id: "gemini-3.8-flash-low", label: "Gemini 3.8 Flash (Low)" },
    ],
  },
};

describe("displayedChipEffort", () => {
  it("derives effort from a tier-suffixed model id when effort is unset", () => {
    expect(displayedChipEffort(antigravity, "gemini-3.8-flash-high", undefined)).toBe(
      "high",
    );
    expect(displayedChipEffort(antigravity, "gemini-3.8-flash-low", undefined)).toBe(
      "low",
    );
  });

  it("shows name-only effort when the stem has no catalog family", () => {
    expect(displayedChipEffort(antigravity, "retired-model-high", undefined)).toBeUndefined();
  });

  it("prefers an explicit selection.effort over the id suffix", () => {
    expect(displayedChipEffort(antigravity, "gemini-3.8-flash-low", "high")).toBe("high");
  });

  it("leaves suffix-free selections alone", () => {
    expect(displayedChipEffort(grok, "grok-4.6", undefined)).toBeUndefined();
  });

  it("shows no badge for a lone suffixed option with no tier siblings", () => {
    const cursor = {
      displayName: "Cursor",
      models: {
        default: "claude-sonnet-5-thinking-high",
        options: [{ id: "claude-sonnet-5-thinking-high", label: "Claude Sonnet 5 1M Thinking" }],
      },
    };
    expect(displayedChipEffort(cursor, "claude-sonnet-5-thinking-high", undefined)).toBeUndefined();
  });

  it("counts a bare stem sibling as family evidence", () => {
    const bare = {
      displayName: "Test",
      models: {
        default: "model-x-high",
        options: [
          { id: "model-x", label: "Model X" },
          { id: "model-x-high", label: "Model X (High)" },
        ],
      },
    };
    expect(displayedChipEffort(bare, "model-x-high", undefined)).toBe("high");
  });
});

describe("chipEffortLabel", () => {
  it.each([
    ["none", "None"],
    ["minimal", "Minimal"],
    ["low", "Low"],
    ["medium", "Medium"],
    ["high", "High"],
    ["xhigh", "Extra High"],
    ["max", "Max"],
    ["ultra", "Ultra"],
  ])("capitalizes the %s chip effort in English", (effort, label) => {
    expect(chipEffortLabel(effort, t)).toBe(label);
  });

  it("leaves non-cased locales untouched", () => {
    const tko = (
      key: Parameters<typeof translate>[1],
      vars?: Record<string, string | number>,
    ) => translate("ko", key, vars);
    expect(chipEffortLabel("high", tko)).toBe("높음");
    expect(chipEffortLabel("minimal", tko)).toBe("최소");
    expect(chipEffortLabel("ultra", tko)).toBe("울트라");
  });

  it("shows Max for Meta Muse in English and Korean", () => {
    const muse = {
      displayName: "Meta Muse",
      models: {
        default: "muse-spark-1.3",
        options: [
          { id: "muse-spark-1.3", label: "Meta Muse 1.3" },
          { id: "muse-spark-1.3-contributor", label: "Meta Muse 1.3 Contributor" },
        ],
      },
    };
    const tko = (
      key: Parameters<typeof translate>[1],
      vars?: Record<string, string | number>,
    ) => translate("ko", key, vars);
    expect(chipEffortLabel("max", tko)).toBe("최대");
    for (const model of ["muse-spark-1.3", "muse-spark-1.3-contributor"] as const) {
      expect(modelChipTitle({ mode: "pinned", instance: muse, model, effort: "max" }, t)).toContain("· Max");
      expect(modelChipTitle({ mode: "pinned", instance: muse, model, effort: "max" }, tko)).toContain("최대");
    }
  });

  it("passes unknown ids through with a leading capital", () => {
    expect(chipEffortLabel("turbo", t)).toBe("Turbo");
  });
});

describe("chipEffortShortLabel", () => {
  it.each([
    ["medium", "Med"],
    ["xhigh", "XHigh"],
    ["low", "Low"],
    ["high", "High"],
    ["max", "Max"],
  ])("shortens the %s phone chip effort to %s", (effort, label) => {
    expect(chipEffortShortLabel(effort, t)).toBe(label);
  });
});

describe("chipPhoneName", () => {
  it.each([
    ["claudeAgent", "Claude Opus 5.5", "Opus 5.5"],
    ["geminiAgent", "Gemini 3.8 Flash", "3.8 Flash"],
    ["antigravityAgent", "Gemini 3.1 Pro (High)", "3.1 Pro (High)"],
    ["museAgent", "Meta Muse 1.3", "Muse 1.3"],
    ["museAgent", "Meta Muse 1.3 Contributor", "Muse 1.3 C"],
    ["codex", "GPT-6 Astra", "GPT-6 Astra"],
    ["codex", "GPT-5.6 Terra", "GPT-5.6 Terra"],
    ["grokAgent", "Grok 4.6", "Grok 4.6"],
    [undefined, "Claude Opus 5.5", "Claude Opus 5.5"],
  ])("shows %s label %s as %s on the phone", (driverKind, label, phone) => {
    expect(chipPhoneName(driverKind, label)).toBe(phone);
  });
});

describe("modelFamilyAccent", () => {
  it.each([
    ["codex", "#3594ff"],
    ["claudeAgent", "#ed6549"],
    ["museAgent", "#43ce8b"],
    ["geminiAgent", "#aa7bfa"],
    ["antigravityAgent", "#aa7bfa"],
    ["grokAgent", "#8b929c"],
    ["glimmerAgent", "light-dark(#dfa200, #ffd23f)"],
  ])("paints the %s chip with %s", (driverKind, accent) => {
    expect(modelFamilyAccent(driverKind)).toBe(accent);
  });

  it("falls back to the grok grey when the driver is unknown", () => {
    expect(modelFamilyAccent("mysteryDriver")).toBe("#8b929c");
    expect(modelFamilyAccent(undefined)).toBe("#8b929c");
  });

  const sheet = (name: string) => readFileSync(`src/components/${name}`, "utf8");
  const both = (driverKind: string, lab: string) => [modelFamilyAccent(driverKind), sheet("ModelIndexSection.css").match(new RegExp(`--mi-${lab}: ([^;]+);`))![1]!];

  it("keeps Glimmer's color apart from the other five, for color-blind eyes too", () => {
    expect(mixUps(modelFamilyAccent("glimmerAgent"), {
      Claude: both("claudeAgent", "anthropic"),
      Codex: both("codex", "openai"),
      Gemini: both("antigravityAgent", "google"),
      Grok: both("grokAgent", "xai"),
      Muse: both("museAgent", "meta"),
    })).toEqual([]);
  });

  it("writes Glimmer's name in a gold that reads on light and dark", () => {
    const words = sheet("ModelDividers.css").match(/\[data-handoff-provider="glimmerAgent"\] \{ color: ([^;]+);/)![1]!;
    expect(contrast(shade(words, "light"), "#ffffff")).toBeGreaterThan(4.5);
    expect(contrast(shade(words, "dark"), "#101114")).toBeGreaterThan(4.5);
  });

  it("gives Glimmer the same color in every stylesheet that names it", () => {
    const accent = modelFamilyAccent("glimmerAgent");
    for (const name of ["ModelPicker.css", "ModelIndexSection.css"]) expect(sheet(name), name).toContain(accent);
    expect(sheet("ModelDividers.css")).toContain(`, ${shade(accent, "dark")}); }`);
    expect(readFileSync("src/glass/glass.css", "utf8")).toContain(`.glass-badge.glimmerAgent { background: rgba(${hex(shade(accent, "dark"))!.join(", ")}, 0.15); }`);
  });
});

describe("engineBadgeText", () => {
  it("shows a Ready label, never the raw CLI --version dump", () => {
    expect(engineBadgeText({ version: "1.0.13" }, "ready", t)).toBe("Ready");
    expect(
      engineBadgeText({ version: "grok 1.0.13 (5e9a58528b76) [stable]" }, "ready", t),
    ).toBe("Ready");
    expect(engineBadgeText({ version: "2.1.259 (Claude Code)" }, "ready", t)).toBe("Ready");
    expect(engineBadgeText({ version: "2.1.259 (Claude Code)" }, "ready", t)).not.toMatch(
      /CLI|2\.1\.259|Claude Code/,
    );
  });

  it("keeps install and sign-in states as complete phrases", () => {
    expect(engineBadgeText({}, "not-installed", t)).toBe("Not installed");
    expect(engineBadgeText({ version: "1.0.13" }, "sign-in", t)).toBe("Sign-in required");
    expect(engineBadgeText({}, "ready", t)).toBe("Ready");
    expect(engineBadgeText({}, "checking", t)).toBe("Checking...");
    expect(engineBadgeText({}, "unavailable", t)).toBe("Unavailable");
    expect(engineBadgeText({ version: null }, "ready", t)).toBe("Ready");
  });

  it("says that WSL isn't running", () => {
    const snapshot = { reason: "WSL isn't running" };
    expect(engineBadgeText(snapshot, "unavailable", t)).toBe("WSL isn't running");
    expect(engineBadgeText(snapshot, "unavailable", (key, vars) => translate("ko", key, vars))).toBe("WSL이 꺼져 있어요");
  });
});

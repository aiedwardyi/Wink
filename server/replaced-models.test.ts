import { describe, expect, it } from "vitest";

import { currentModel, earlierModels, REPLACED_MODELS, replacedModelLine, replacedModelMoves, savedModel, type ReplacedModel } from "../shared/replaced-models.ts";
import { workerCommand } from "./worker-launch.ts";

describe("replaced models", () => {
  it.each([
    ["gpt-6-sol", "gpt-6.2-sol"],
    ["gpt-6.1-sol", "gpt-6.2-sol"],
    ["gpt-6-astra", "gpt-6.3-astra"],
    ["gpt-6.2-astra", "gpt-6.3-astra"],
    ["gpt-5.6-terra", "gpt-6.1-terra"],
    ["gpt-6.2-sol", "gpt-6.2-sol"],
    ["gpt-6-luna", "gpt-6-luna"],
    ["gpt-5.5", "gpt-6.2-sol"],
    ["gpt-5.4", "gpt-6.2-sol"],
    ["gpt-5.4-mini", "gpt-6-luna"],
    ["gpt-5.3-codex-spark", "gpt-6.2-sol"],
  ])("resolves %s to %s", (from, to) => {
    expect(currentModel("codex", from)).toBe(to);
  });

  it.each(["opus", "sonnet"])("moves Claude %s 5.5 picks and workers to 5.6 without resetting the session", (family) => {
    const from = `claude-${family}-5-5`;
    const to = `claude-${family}-5-6`;
    expect(savedModel("claudeAgent", from)).toBe(to);
    expect(replacedModelMoves("claudeAgent")).toContainEqual({ from, to, resetSession: false });
    const launch = workerCommand(`claude --model ${from} --effort xhigh`);
    expect(launch.kind === "managed" && launch.args).toEqual(["--model", to, "--effort", "xhigh"]);
  });

  it("keeps an id other engines use", () => {
    expect(currentModel("grokAgent", "gpt-6.1-sol")).toBe("gpt-6.1-sol");
  });

  it("keeps an existing Astra selection and worker on the old model until the account accepts the new one", () => {
    expect(savedModel("codex", "gpt-6-astra")).toBe("gpt-6.2-astra");
    expect(savedModel("codex", "gpt-6.2-astra")).toBe("gpt-6.2-astra");
    expect(replacedModelMoves("codex").some((row) => row.to === "gpt-6.3-astra")).toBe(false);
    expect(currentModel("codex", "openai::gpt-6.2-astra")).toBe("gpt-6.3-astra");
    expect(currentModel("codex", "local::gpt-6.2-astra")).toBe("local::gpt-6.2-astra");
    const launch = workerCommand("codex -m gpt-6.2-astra", false, { environment: {}, confirmedModel: () => true });
    expect(launch.kind === "managed" && launch.args).toEqual(["-m", "gpt-6.3-astra"]);
  });

  it("names the old ids of a model, nearest first", () => {
    expect(earlierModels("codex", "gpt-6.2-sol")).toEqual(["gpt-6.1-sol", "gpt-6-sol", "gpt-5.5", "gpt-5.3-codex-spark", "gpt-5.4"]);
  });

  it("says plainly what replaced what", () => {
    expect(replacedModelLine("codex", "gpt-6.1-sol")).toBe("GPT-6.1 Sol was replaced by GPT-6.2 Sol");
    expect(replacedModelLine("codex", "gpt-6-astra")).toBe("GPT-6 Astra was replaced by GPT-6.3 Astra");
    expect(replacedModelLine("codex", "gpt-6-sol")).toBe("GPT-6 Sol was replaced by GPT-6.2 Sol");
    expect(replacedModelLine("codex", "gpt-5.5")).toBe("GPT-5.5 was replaced by GPT-6.2 Sol");
    expect(replacedModelLine("codex", "gpt-5.4-mini")).toBe("GPT-5.4 Mini was replaced by GPT-6 Luna");
    expect(replacedModelLine("codex", "gpt-6.2-sol")).toBeNull();
  });

  it.each([["3.8", "high", "High"], ["3.7", "high", "High"], ["3.6", "medium", "Medium"], ["3.5", "low", "Low"]])(
    "uses picker labels for retired Gemini %s Flash at %s effort", (version, effort, label) => {
      expect(replacedModelLine("antigravityAgent", `gemini-${version}-flash-${effort}`)).toBe(
        `Gemini ${version} Flash (${label}) was replaced by Gemini 4 Hydrogen (${label})`,
      );
    },
  );

  it.each([
    ["gemini-4-argon-high", "gemini-4-neon-high", "Gemini 4 Argon (High) was replaced by Gemini 4 Neon (High)"],
    ["gemini-4-argon-medium", "gemini-4-neon-medium", "Gemini 4 Argon (Medium) was replaced by Gemini 4 Neon (Medium)"],
    ["gemini-4-argon-low", "gemini-4-neon-low", "Gemini 4 Argon (Low) was replaced by Gemini 4 Neon (Low)"],
    ["gemini-3.1-pro-high", "gemini-4-carbon-high", "Gemini 3.1 Pro (High) was replaced by Gemini 4 Carbon (High)"],
    ["gemini-3.1-pro-low", "gemini-4-carbon-low", "Gemini 3.1 Pro (Low) was replaced by Gemini 4 Carbon (Low)"],
  ])("replaces removed Gemini %s with %s", (from, to, line) => {
    expect(currentModel("antigravityAgent", from)).toBe(to);
    expect(replacedModelLine("antigravityAgent", from)).toBe(line);
  });

  it.each([
    ["claude-opus-4-6-thinking", "gemini-4-neon-high", "Claude Opus 4.6 (Thinking) was replaced by Gemini 4 Neon (High)"],
    ["claude-sonnet-4-6", "gemini-4-neon-high", "Claude Sonnet 4.6 (Thinking) was replaced by Gemini 4 Neon (High)"],
    ["gpt-oss-120b-medium", "gemini-4-neon-high", "GPT-OSS 120B (Medium) was replaced by Gemini 4 Neon (High)"],
  ])("replaces retired agy model %s with %s, in a worker launch too", (from, to, line) => {
    expect(currentModel("antigravityAgent", from)).toBe(to);
    expect(replacedModelLine("antigravityAgent", from)).toBe(line);
    for (const [flag, expected] of [[`--model ${from}`, `--model ${to}`], [`-m ${from}`, `-m ${to}`], [`--model=${from}`, `--model=${to}`]]) {
      const launch = workerCommand(`agy ${flag} --dangerously-skip-permissions -i 'go'`);
      expect(launch.kind === "managed" && launch.args.join(" ")).toContain(expected);
    }
  });

  it.each([
    "agy --model gemini-4-carbon-high -i '--model=claude-sonnet-4-6'",
    "agy -i --model claude-opus-4-6-thinking",
    "agy --print '--model=gpt-oss-120b-medium' --model gemini-4-carbon-high",
    "codex --model gpt-6.2-sol -i '--model=gpt-6-sol'",
  ])("leaves another option's value as typed: %s", (command) => {
    const launch = workerCommand(command);
    expect(launch.kind === "managed" && launch.rewritten).toBeUndefined();
  });

  it("still rewrites a model flag after another option's value", () => {
    const launch = workerCommand("agy -i 'go' --model=claude-sonnet-4-6");
    expect(launch.kind === "managed" && launch.args).toEqual(["-i", "go", "--model=gemini-4-neon-high"]);
  });

  it("replaces Grok 4.6, which the grok CLI no longer serves, with Grok 4.7", () => {
    expect(currentModel("grokAgent", "grok-4.6")).toBe("grok-4.7");
    expect(replacedModelLine("grokAgent", "grok-4.6")).toBe("Grok 4.6 was replaced by Grok 4.7");
    expect(replacedModelMoves("grokAgent")).toEqual([{ from: "grok-4.6", to: "grok-4.7", resetSession: false }]);
    expect(currentModel("grokAgent", "grok-4.7")).toBe("grok-4.7");
  });

  it("replaces Muse Ember 1.0 with Ember 1.1 on the same session", () => {
    expect(currentModel("museAgent", "muse-ember-1.0")).toBe("muse-ember-1.1");
    expect(replacedModelLine("museAgent", "muse-ember-1.0")).toBe("Meta Muse Ember was replaced by Meta Muse Ember 1.1");
    expect(replacedModelMoves("museAgent")).toEqual(
      ["muse-ember-1.0", "muse-spark-1.2", "muse-spark-1.2-contributor", "muse-spark-1.3", "muse-spark-1.3-contributor"].map((from) => ({ from, to: "muse-ember-1.1", resetSession: false })),
    );
  });

  it.each([
    ["codex --model gpt-6.1-sol -c model_reasoning_effort=high 'go'", ["--model", "gpt-6.2-sol"]],
    ["codex -m gpt-6-astra 'go'", ["-m", "gpt-6.2-astra"]],
    ["codex --model=gpt-6-sol 'go'", ["--model=gpt-6.2-sol"]],
  ])("starts a worker pane typed with an old id on the new one: %s", (command, expected) => {
    const launch = workerCommand(command);
    expect(launch.kind).toBe("managed");
    expect(launch.kind === "managed" && launch.args.join(" ")).toContain(expected.join(" "));
  });

  it("leaves a launch on another Codex provider its own model name", () => {
    const own = workerCommand("codex -c model_provider=omlx -m gpt-5.4 task");
    expect(own.kind === "managed" && own.args).toEqual(["-c", "model_provider=omlx", "-m", "gpt-5.4", "task"]);
    expect(own.kind === "managed" && own.rewritten).toBeUndefined();
    const official = workerCommand("codex -c model_provider=openai -m gpt-5.4 task");
    expect(official.kind === "managed" && official.args).toEqual(["-c", "model_provider=openai", "-m", "gpt-6.2-sol", "task"]);
  });

  it("a new row also moves a launch, with no other code change", () => {
    const rows = REPLACED_MODELS as ReplacedModel[];
    rows.push({ engine: "codex", from: "old-x", to: "new-x", fromLabel: "Old X", toLabel: "New X" });
    try {
      const launch = workerCommand("codex --model old-x 'go'");
      expect(launch.kind === "managed" && launch.args).toEqual(["--model", "new-x", "go"]);
    } finally {
      rows.pop();
    }
  });
});

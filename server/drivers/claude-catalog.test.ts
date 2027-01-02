import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ClaudeDriver, readClaudeModelCatalog, STATIC_CLAUDE_MODELS } from "./claude.ts";

const scratchDirs: string[] = [];

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("readClaudeModelCatalog", () => {
  it("offers Fable 5.2 first with a 1M window", () => {
    expect(STATIC_CLAUDE_MODELS.options[0]).toEqual({ id: "claude-fable-5-2", label: "Claude Fable 5.2", contextWindow: 1_000_000 });
    expect(STATIC_CLAUDE_MODELS.default).toBe("claude-sonnet-5-6");
  });

  it("returns the official catalog, including Fable 5.1, when settings are missing", () => {
    expect(readClaudeModelCatalog({ HOME: join(tmpdir(), "omb-claude-missing-home") })).toEqual(STATIC_CLAUDE_MODELS);
    expect(STATIC_CLAUDE_MODELS.options).toEqual(
      expect.arrayContaining([
        { id: "claude-fable-5-1", label: "Claude Fable 5.1", contextWindow: 1_000_000 },
        { id: "claude-fable-5", label: "Claude Fable 5", contextWindow: 1_000_000 },
      ]),
    );
    expect(STATIC_CLAUDE_MODELS.options.every((option) => option.contextWindow === 1_000_000)).toBe(true);
    expect(STATIC_CLAUDE_MODELS.options.at(-1)).toEqual({ id: "claude-haiku-5-5", label: "Claude Haiku 5.5", contextWindow: 1_000_000 });
    expect(STATIC_CLAUDE_MODELS.options.map((option) => option.id)).not.toContain("claude-haiku-4-5");
  });

  it.each(["claude-haiku-5-5", "qwen"])("uses the configured default %s on loopback only", (model) => {
    const env = { HOME: join(tmpdir(), "omb-claude-missing-home"), ANTHROPIC_MODEL: model };
    const local = readClaudeModelCatalog({ ...env, ANTHROPIC_BASE_URL: "http://127.0.0.1:9188" });
    expect(local.default).toBe(model);
    expect(local.options.filter((option) => option.id === model)).toHaveLength(1);
    expect(readClaudeModelCatalog({ ...env, ANTHROPIC_BASE_URL: "https://127.0.0.1.example.org" }).default)
      .toBe(STATIC_CLAUDE_MODELS.default);
  });

  it("tags extra settings models as custom and leaves official rows untagged", () => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-catalog-"));
    scratchDirs.push(home);
    const dir = join(home, ".claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({
        model: "claude-sonnet-5",
        availableModels: ["claude-opus-5-5", "claude-sonnet-5-5", { id: "my-local-opus", name: "Local Opus" }],
        env: { ANTHROPIC_MODEL: "hosted-qwen" },
      }),
    );

    expect(readClaudeModelCatalog({ HOME: home })).toEqual({
      default: "claude-sonnet-5-6",
      options: [
        ...STATIC_CLAUDE_MODELS.options,
        { id: "my-local-opus", label: "Local Opus", custom: true },
        { id: "hosted-qwen", label: "hosted-qwen", custom: true },
      ],
    });
  });

  it("does not list settings.model as a Custom leftover", () => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-leftover-"));
    scratchDirs.push(home);
    const dir = join(home, ".claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({ model: "orcarouter/Qwen3.8-27B-Uncensored-GGUF" }),
    );

    expect(readClaudeModelCatalog({ HOME: home })).toEqual(STATIC_CLAUDE_MODELS);
  });
});

describe("ClaudeDriver catalog", () => {
  it("loads extras when the instance is created", async () => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-instance-"));
    scratchDirs.push(home);
    const dir = join(home, ".claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ customModels: ["local-glm"] }));
    const instance = await ClaudeDriver.create({
      instanceId: "claude-catalog",
      displayName: "Claude",
      environment: { HOME: home },
      enabled: true,
      config: ClaudeDriver.defaultConfig(),
    });
    try {
      expect(instance.models.options.some((option) => option.id === "local-glm" && option.custom)).toBe(true);
      expect(instance.refreshModels).toEqual(expect.any(Function));
    } finally {
      await instance.dispose();
    }
  });
});

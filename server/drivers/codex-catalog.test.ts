import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, symlinkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CODEX_ASTRA_EFFORTS, offeredEffortLevels } from "../../shared/model-effort.ts";
import { CodexDriver } from "./codex.ts";
import { mergeLocalInject } from "./local-inject.ts";
import { providerDestination } from "../../shared/local-models.ts";
import {
  awaitDyingAppServers,
  decodeCodexSelection,
  encodeCodexSelection,
  OFFICIAL_CODEX_PROVIDER,
  readCodexAppServerModelCatalog,
  readCodexModelCatalog,
  retireAppServer,
  STATIC_CODEX_MODELS,
  withCurrentCodexModels,
} from "./codex-catalog.ts";

const scratchDirs: string[] = [];
const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-codex-app-server.ts");

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratchHome(files: Record<string, string>): string {
  const home = mkdtempSync(join(tmpdir(), "omb-codex-catalog-"));
  scratchDirs.push(home);
  const root = join(home, ".codex");
  mkdirSync(root, { recursive: true });
  for (const [relative, body] of Object.entries(files)) {
    const path = join(root, relative);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, body);
  }
  return home;
}

describe("decodeCodexSelection", () => {
  it("resolves a saved GPT-5.6 Terra selection to GPT-6.1 Terra", () => {
    expect(decodeCodexSelection("gpt-5.6-terra")).toEqual({
      model: "gpt-6.1-terra",
      modelProvider: OFFICIAL_CODEX_PROVIDER,
    });
  });

  it("migrates provider-qualified OpenAI Terra without changing custom providers", () => {
    expect(decodeCodexSelection("openai::gpt-5.6-terra")).toEqual({ model: "gpt-6.1-terra", modelProvider: "openai" });
    expect(decodeCodexSelection("omlx::gpt-5.6-terra")).toEqual({ model: "gpt-5.6-terra", modelProvider: "omlx" });
  });

  it("forces official rows onto the ChatGPT provider", () => {
    expect(decodeCodexSelection("gpt-6.2-sol")).toEqual({
      model: "gpt-6.2-sol",
      modelProvider: OFFICIAL_CODEX_PROVIDER,
    });
  });

  it("forces newly discovered bare ids onto the ChatGPT provider too", () => {
    expect(decodeCodexSelection("gpt-future-codex")).toEqual({
      model: "gpt-future-codex",
      modelProvider: OFFICIAL_CODEX_PROVIDER,
    });
  });

  it("splits provider-encoded custom ids", () => {
    expect(decodeCodexSelection("omlx::Qwen3.6-35B-A3B-bf16:qwen3-5-6-n-r-reasoning")).toEqual({
      model: "Qwen3.6-35B-A3B-bf16:qwen3-5-6-n-r-reasoning",
      modelProvider: "omlx",
    });
  });
});

describe("STATIC_CODEX_MODELS", () => {
  it("offers GPT-6.1 Terra instead of GPT-5.6 Terra", () => {
    expect(STATIC_CODEX_MODELS.options).toContainEqual({ id: "gpt-6.1-terra", label: "GPT-6.1 Terra" });
    expect(STATIC_CODEX_MODELS.options.some((option) => option.id === "gpt-5.6-terra")).toBe(false);
  });

  it("offers only the models Codex still serves with ChatGPT sign-in", () => {
    expect(STATIC_CODEX_MODELS.options.map((option) => option.id)).toEqual(["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"]);
  });

  it("includes GPT-6.3 Astra in the suggested official rows", () => {
    expect(STATIC_CODEX_MODELS.options[0]).toEqual({ id: "gpt-6.3-astra", label: "GPT-6.3 Astra" });
    expect(STATIC_CODEX_MODELS.default).toBe("gpt-6.2-sol");
  });

  it("filters retired efforts from every suggested Codex model", () => {
    for (const { id } of STATIC_CODEX_MODELS.options) {
      expect(offeredEffortLevels("codex", id, [...CODEX_ASTRA_EFFORTS, "ultra", "persistent"]))
        .toEqual(["low", "medium", "high", "xhigh", "max"]);
    }
  });

  it("keeps a live Astra row and its label when the catalog already has one", () => {
    const live = {
      default: "gpt-fake-default",
      options: [
        { id: "gpt-fake-default", label: "GPT Fake Default" },
        { id: "gpt-6.3-astra", label: "GPT-6.3-Astra Fast" },
      ],
    };
    const merged = withCurrentCodexModels(live);
    expect(merged.default).toBe("gpt-fake-default");
    expect(merged.options.filter((option) => option.id === "gpt-6.3-astra")).toEqual([
      { id: "gpt-6.3-astra", label: "GPT-6.3-Astra Fast" },
    ]);
  });
});

describe("withCurrentCodexModels", () => {
  it("keeps the previous Astra only while the newer one is missing", () => {
    const previous = { id: "gpt-6.2-astra", label: "GPT-6.2 Astra" };
    const current = { id: "gpt-6.3-astra", label: "GPT-6.3 Astra" };
    const catalog = { default: previous.id, options: [previous] };
    expect(withCurrentCodexModels(catalog)).toEqual(catalog);
    expect(withCurrentCodexModels({ ...catalog, options: [previous, current] })).toEqual({ default: current.id, options: [current] });
  });

  it("swaps a live 6.1 Sol or 6 Astra row and the default for their current models", () => {
    expect(
      withCurrentCodexModels({
        default: "gpt-6.1-sol",
        options: [{ id: "gpt-6-astra", label: "GPT-6 Astra" }, { id: "gpt-6.1-sol", label: "gpt-6.1-sol" }],
      }),
    ).toEqual({
      default: "gpt-6.2-sol",
      options: [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra" }, { id: "gpt-6.2-sol", label: "GPT-6.2 Sol" }],
    });
  });

  it("swaps an old Terra catalog row and default", () => {
    expect(withCurrentCodexModels({ default: "gpt-5.6-terra", options: [{ id: "gpt-5.6-terra", label: "GPT-5.6 Terra" }] })).toEqual({
      default: "gpt-6.1-terra", options: [{ id: "gpt-6.1-terra", label: "GPT-6.1 Terra" }],
    });
  });

  it("keeps the live current row, under its own label, when old and new are both advertised", () => {
    expect(withCurrentCodexModels({ default: "gpt-6.1-sol", options: [
      { id: "gpt-6.1-sol", label: "GPT-6.1-Sol" }, { id: "gpt-6.2-sol", label: "GPT-6.2-Sol" },
    ] })).toEqual({ default: "gpt-6.2-sol", options: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol" }] });
  });
});

describe("readCodexModelCatalog", () => {
  it("loads an old official Terra config using the new picker id", async () => {
    const home = scratchHome({ "config.toml": 'model_provider = "openai"\nmodel = "gpt-5.6-terra"\n' });
    const catalog = await readCodexModelCatalog({ HOME: home });
    expect(catalog.default).toBe("gpt-6.1-terra");
    expect(catalog.options.some((option) => option.id.includes("gpt-5.6-terra"))).toBe(false);
  });

  it("returns the static cloud fallback when there is no config or CLI probe", async () => {
    expect(await readCodexModelCatalog({ HOME: join(tmpdir(), "omb-codex-missing-home") })).toEqual(
      STATIC_CODEX_MODELS,
    );
  });

  it("gives official rows the window the Codex CLI recorded for them", async () => {
    const home = scratchHome({
      "models_cache.json": JSON.stringify({ models: [
        { slug: "gpt-6.3-astra", context_window: 272_000, effective_context_window_percent: 95 },
        { slug: "gpt-6.2-sol", context_window: 500_000 },
        { slug: "gpt-6.1-terra", context_window: "large" },
      ] }),
    });
    const catalog = await readCodexModelCatalog({ HOME: home });
    const window = (id: string) => catalog.options.find((option) => option.id === id)?.contextWindow;
    expect(window("gpt-6.3-astra")).toBe(258_400);
    expect(window("gpt-6.2-sol")).toBe(500_000);
    expect(window("gpt-6.1-terra")).toBeUndefined();
  });

  it("gives an added account the main home's windows and leaves its own cache unread", async () => {
    const cache = (window: number) => ({ "models_cache.json": JSON.stringify({ models: [{ slug: "gpt-6.3-astra", context_window: window }] }) });
    const account = { id: "second", of: "codex", home: join(scratchHome(cache(1_000)), ".codex"), generation: 1 };
    const catalog = await readCodexModelCatalog({ HOME: scratchHome(cache(272_000)), CODEX_HOME: account.home }, fetch, undefined, { account });
    expect(catalog.options.find((option) => option.id === "gpt-6.3-astra")?.contextWindow).toBe(272_000);
  });

  it("uses every visible page from the installed Codex app-server catalog", async () => {
    chmodSync(FAKE_CLI, 0o755);
    const catalog = await readCodexModelCatalog(
      { HOME: join(tmpdir(), "omb-codex-app-server-models"), PATH: process.env.PATH },
      fetch,
      FAKE_CLI,
    );

    expect(catalog).toEqual({
      default: "gpt-fake-default",
      options: [
        { id: "gpt-fake-default", label: "GPT Fake Default" },
        { id: "gpt-page-two", label: "GPT Page Two" },
      ],
    });
  });

  it.each([{ data: null }, { data: [], nextCursor: "again" }])("discards an incomplete model list ending with %j", async page => {
    chmodSync(FAKE_CLI, 0o755);
    const catalog = await readCodexAppServerModelCatalog(FAKE_CLI, {
      HOME: join(tmpdir(), "omb-codex-recorded-models"),
      PATH: process.env.PATH,
      FAKE_CODEX_MODEL_PAGES: JSON.stringify([{ data: [{ id: "gpt-6-luna" }], nextCursor: "again" }, page]),
    });
    expect(catalog).toBeNull();
  });

  it("reads the recorded app-server model/list reply", async () => {
    const recorded = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/codex/model-list.json", import.meta.url), "utf8"));
    chmodSync(FAKE_CLI, 0o755);
    const catalog = await readCodexAppServerModelCatalog(FAKE_CLI, {
      HOME: join(tmpdir(), "omb-codex-recorded-models"),
      PATH: process.env.PATH,
      FAKE_CODEX_MODEL_PAGES: JSON.stringify(recorded.reply.pages),
    });

    expect(catalog).toEqual({
      default: "gpt-6.1-sol",
      options: [
        { id: "gpt-6.1-sol", label: "GPT-6.1 Sol" },
        { id: "gpt-6-astra", label: "GPT-6 Astra" },
        { id: "gpt-6-sol", label: "GPT-6 Sol" },
        { id: "gpt-6-luna", label: "GPT-6 Luna" },
        { id: "gpt-5.6-sol", label: "GPT-5.6 Sol" },
        { id: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
        { id: "gpt-5.6-terra", label: "GPT-5.6 Terra" },
        { id: "gpt-5.6-luna", label: "GPT-5.6 Luna" },
        { id: "gpt-5.5", label: "GPT-5.5" },
      ],
    });

    const merged = await mergeLocalInject(
      { ...catalog!, providerLoopback: { llamacpp: true } },
      { OPENMAUSBOT_PROBE_LOCAL_INJECT: "1" },
      async (url) => Response.json({ data: String(url).endsWith(":11434/v1/models") ? [{ id: "qwen" }] : [] }),
    );
    expect(merged.providerLoopback).toEqual({ llamacpp: true });
    expect(merged.options).toEqual([...catalog!.options, expect.objectContaining({ id: "ollama::qwen", custom: true })]);
  });

  it("uses the active provider's HTTP destination for local access without publishing URLs", async () => {
    const home = scratchHome({
      "config.toml": `
[model_providers.llamacpp]
base_url = "http://localhost:9188/v1"
[model_providers.other]
base_url = "http://[::1]:8080/v1"
[model_providers.ollama]
base_url = "https://127.0.0.1.example.org/v1"
[model_providers.openai]
base_url = "http://127.0.0.1:9000/v1"
[model_providers.invalid]
base_url = "file:///tmp"
`,
      "spare.config.toml": '[model_providers.spare]\nbase_url = "http://127.0.0.1:9188/v1"',
    });
    const catalog = await readCodexModelCatalog({ HOME: home }, async () => Response.json({ data: [{ id: "qwen" }] }));
    expect(JSON.stringify(catalog)).not.toContain("://");
    expect(catalog.options.filter((row) => providerDestination("codex", row.id, catalog)?.kind === "local").map((row) => row.id))
      .toEqual(["llamacpp::qwen", "other::qwen"]);
  });

  it("keeps protected Codex providers bound without granting signed-out access, even for built-in host names", async () => {
    const home = scratchHome({
      "config.toml": `
[model_providers.ollama]
base_url = "http://127.0.0.1:9188/v1"
requires_openai_auth = true
[model_providers.gateway]
base_url = "https://gateway.invalid/v1"
requires_openai_auth = false
`,
    });
    const catalog = await readCodexModelCatalog({ HOME: home }, async () => Response.json({ data: [{ id: "qwen" }] }));
    expect(providerDestination("codex", "ollama::qwen", catalog)).toEqual({ host: "ollama", kind: null });
    expect(providerDestination("codex", "gateway::qwen", catalog)?.kind).toBe("configured");
    expect(JSON.stringify(catalog)).not.toContain("://");
  });

  it("appends the configured local model and cached catalog slugs as custom", async () => {
    const home = scratchHome({
      "config.toml": `
model_provider = "omlx"
model = "Qwen3.6-35B-A3B-bf16:qwen3-5-6-n-r-reasoning"

[model_providers.omlx]
name = "oMLX"
base_url = "http://127.0.0.1:9/v1"
`,
      "omlx.config.toml": `
model_provider = "omlx"
model = "GLM-5.2-mxfp4"
`,
      "model-catalogs/omlx-models.json": JSON.stringify({
        models: [{ slug: "GLM-5.2-mxfp4", display_name: "GLM-5.2-mxfp4 (oMLX)" }],
      }),
    });

    const catalog = await readCodexModelCatalog({ HOME: home }, async () => {
      throw new Error("live probe should not be required");
    });

    expect(catalog.default).toBe(encodeCodexSelection("omlx", "Qwen3.6-35B-A3B-bf16:qwen3-5-6-n-r-reasoning"));
    expect(catalog.options.slice(0, STATIC_CODEX_MODELS.options.length)).toEqual(STATIC_CODEX_MODELS.options);
    expect(catalog.options.filter((option) => option.custom).map((option) => option.id)).toEqual([
      encodeCodexSelection("omlx", "Qwen3.6-35B-A3B-bf16:qwen3-5-6-n-r-reasoning"),
      encodeCodexSelection("omlx", "GLM-5.2-mxfp4"),
    ]);
    expect(catalog.options.find((option) => option.id.endsWith("GLM-5.2-mxfp4"))?.label).toBe("GLM-5.2-mxfp4 (oMLX)");
  });

  it("keeps an official-looking model slug bound to its configured local provider", async () => {
    const home = scratchHome({
      "config.toml": `
model_provider = "omlx"
model = "gpt-5.4"

[model_providers.omlx]
name = "oMLX"
`,
    });

    const catalog = await readCodexModelCatalog({ HOME: home });
    const local = encodeCodexSelection("omlx", "gpt-5.4");

    expect(catalog.default).toBe(local);
    expect(catalog.options).toContainEqual({
      id: local,
      label: "gpt-5.4 (oMLX)",
      custom: true,
    });
    expect(decodeCodexSelection(catalog.default)).toEqual({
      model: "gpt-5.4",
      modelProvider: "omlx",
    });
  });

  it("honors CODEX_HOME over HOME and merges live /v1/models", async () => {
    const ignored = scratchHome({
      "config.toml": `model_provider = "omlx"\nmodel = "ignored"\n`,
    });
    const parent = mkdtempSync(join(tmpdir(), "omb-codex-home-"));
    scratchDirs.push(parent);
    const codexHome = join(parent, "codex");
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(
      join(codexHome, "config.toml"),
      `
model_provider = "unsloth_api"
model = "unsloth/gemma-4-26B-A4B-it-GGUF"

[model_providers.unsloth_api]
name = "Unsloth Studio"
base_url = "http://127.0.0.1:8888/v1"
env_key = "UNSLOTH_STUDIO_AUTH_TOKEN"
`,
    );

    const catalog = await readCodexModelCatalog(
      { HOME: ignored, CODEX_HOME: codexHome, UNSLOTH_STUDIO_AUTH_TOKEN: "sk-test" },
      async (url, init) => {
        expect(String(url)).toBe("http://127.0.0.1:8888/v1/models");
        expect((init as RequestInit | undefined)?.headers).toMatchObject({ Authorization: "Bearer sk-test" });
        return new Response(JSON.stringify({ data: [{ id: "unsloth/extra-live" }, { id: "bad id" }] }), { status: 200 });
      },
    );

    expect(catalog.options.map((option) => option.id)).toContain(
      encodeCodexSelection("unsloth_api", "unsloth/gemma-4-26B-A4B-it-GGUF"),
    );
    expect(catalog.options.map((option) => option.id)).toContain(encodeCodexSelection("unsloth_api", "unsloth/extra-live"));
    expect(catalog.options.map((option) => option.id)).not.toContain(encodeCodexSelection("omlx", "ignored"));
  });

  it("ignores invalid slugs and a default that is not in the catalog", async () => {
    const home = scratchHome({
      "config.toml": `
model_provider = "nope!"
model = "not installed"

[model_providers.omlx]
name = "oMLX"
`,
    });
    const catalog = await readCodexModelCatalog({ HOME: home });
    expect(catalog.default).toBe("gpt-6.2-sol");
    expect(catalog.options.every((option) => !option.custom)).toBe(true);
  });
});

describe("CodexDriver catalog", () => {
  it.each(["process", "instance"])("uses Main's %s CODEX_HOME for an added account's model windows", async (source) => {
    chmodSync(FAKE_CLI, 0o755);
    const home = (window: number) => scratchHome({
      "models_cache.json": JSON.stringify({ models: [{ slug: "gpt-6.3-astra", context_window: window }] }),
    });
    const main = join(home(258_400), ".codex");
    const account = { id: "second", of: "codex", home: join(home(1_000), ".codex"), generation: 1 };
    if (source === "process") vi.stubEnv("CODEX_HOME", main);
    const instance = await CodexDriver.create({
      instanceId: account.id, account, displayName: "Codex", enabled: true,
      environment: { HOME: home(128_000), ...(source === "instance" && { CODEX_HOME: main }),
        FAKE_CODEX_MODEL_PAGES: JSON.stringify([{ data: [{ id: "gpt-6.3-astra", isDefault: true }] }]) },
      config: { ...CodexDriver.defaultConfig(), cli: FAKE_CLI },
    });
    try {
      expect(instance.models.options.find((option) => option.id === "gpt-6.3-astra")?.contextWindow).toBe(258_400);
    } finally {
      await instance.dispose();
    }
  });

  it("loads the config catalog when the instance is created", async () => {
    chmodSync(FAKE_CLI, 0o755);
    const home = scratchHome({
      "config.toml": `
model_provider = "omlx"
model = "MiniMax-M3-4bit"

[model_providers.omlx]
name = "oMLX"
`,
    });
    const instance = await CodexDriver.create({
      instanceId: "codex-catalog",
      displayName: "Codex",
      environment: { HOME: home },
      enabled: true,
      config: { ...CodexDriver.defaultConfig(), cli: FAKE_CLI },
    });
    try {
      expect(instance.models.options.some((option) => option.id === "omlx::MiniMax-M3-4bit" && option.custom)).toBe(true);
      expect(instance.refreshModels).toEqual(expect.any(Function));
    } finally {
      await instance.dispose();
    }
  });
});

describe("retired app-servers", () => {
  // no pid, so killCliTree leaves the fake alone and the test decides when it closes
  const fakeChild = () =>
    Object.assign(new EventEmitter(), { pid: undefined, exitCode: null, signalCode: null }) as unknown as ChildProcess;

  it("holds the next spawn until the retired app-server closes", async () => {
    const child = fakeChild();
    retireAppServer(child);
    let released = false;
    const waiting = awaitDyingAppServers().then(() => {
      released = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(released).toBe(false);
    child.emit("close", 1);
    await waiting;
    expect(released).toBe(true);
  });

  it("stops waiting at the limit when the old app-server never closes", async () => {
    const child = fakeChild();
    retireAppServer(child);
    const started = Date.now();
    await awaitDyingAppServers(100);
    expect(Date.now() - started).toBeGreaterThanOrEqual(90);
    expect(Date.now() - started).toBeLessThan(1_000);
    child.emit("close", 1);
  });

  it("does not wait when nothing is dying", async () => {
    const started = Date.now();
    await awaitDyingAppServers();
    expect(Date.now() - started).toBeLessThan(50);
  });
});

it("ignores a catalog home linked into a separate account", async () => {
  const account = { id: "second", of: "codex", home: join(scratchHome({
    "models_cache.json": JSON.stringify({ models: [{ slug: "gpt-6.3-astra", context_window: 123456 }] }),
  }), ".codex"), generation: 1 };
  const baseHome = join(scratchHome({}), "linked");
  symlinkSync(account.home, baseHome, "junction");
  const catalog = await readCodexModelCatalog({}, fetch, undefined, { account, baseHome });
  expect(catalog.options.find(option => option.id === "gpt-6.3-astra")?.contextWindow).not.toBe(123456);
});

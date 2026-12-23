import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as auth from "./antigravity-auth.ts";
import {
  AntigravityDriver,
  clearAntigravityModelsCache,
  parseAgyModelsOutput,
  readAntigravityLiveModels,
  selectAntigravityTextModel,
  STATIC_ANTIGRAVITY_MODELS,
} from "./antigravity.ts";
import { AGY_TEXT_MODEL, isAgyTextModel } from "./rate-limits.ts";
import { WORKER_GEMINI_FAMILIES, workerModelsText } from "./terminal-proxy.ts";
import { currentModel, replacedModelLine, replacedModelMoves } from "../../shared/replaced-models.ts";
import * as procs from "../procs.ts";
import { Store } from "../store.ts";
import { recordEvents } from "../testing/events.ts";
import { workerCommand } from "../worker-launch.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-agy-cli.ts");
const MODELS_FIXTURE = JSON.parse(
  readFileSync(new URL("../../test/fixtures/recorded/antigravity/models-1.6.0.json", import.meta.url), "utf8"),
) as { reply: { stdout: string } };

const LIVE_AGY_IDS = new Set(
  MODELS_FIXTURE.reply.stdout
    .split(/\r?\n/)
    .map((line) => line.split("\t")[0]?.trim())
    .filter((id): id is string => Boolean(id)),
);
const LIVE_GEMINI_CHAT_IDS = [...LIVE_AGY_IDS].filter((id) => id.startsWith("gemini-") && !id.startsWith("gemini-pro-orchestrator"));

const createSignIn = auth.antigravitySignIn;
beforeEach(() => {
  vi.spyOn(auth, "antigravitySignIn").mockImplementation(() => createSignIn(async () => true));
  vi.spyOn(auth, "forgetAntigravitySignIn").mockResolvedValue(false);
});
afterEach(() => {
  clearAntigravityModelsCache();
  vi.restoreAllMocks();
});

describe("Gemini models against agy 1.5.20 live list", () => {
  it("asks agy for a live text model id instead of a removed one", async () => {
    chmodSync(FAKE_CLI, 0o755);
    const home = mkdtempSync(join(tmpdir(), "omb-agy-live-text-"));
    const dump = join(home, "dump.json");
    const instance = await AntigravityDriver.create({
      instanceId: "antigravity",
      displayName: undefined,
      enabled: true,
      environment: { HOME: home, USERPROFILE: home, FAKE_AGY_DUMP: dump },
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      expect(LIVE_AGY_IDS.has(AGY_TEXT_MODEL), `AGY_TEXT_MODEL=${AGY_TEXT_MODEL}`).toBe(true);
      expect(LIVE_AGY_IDS.has(instance.textModel ?? ""), `instance.textModel=${instance.textModel}`).toBe(true);
      await instance.generateText!("summarize");
      const argv = (JSON.parse(readFileSync(dump, "utf8")) as { argv: string[] }).argv;
      const asked = argv[argv.indexOf("--model") + 1] ?? "";
      expect(LIVE_AGY_IDS.has(asked), `generateText asked agy for ${asked}`).toBe(true);
    } finally {
      await instance.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("static catalog matches the live agy 1.6.0 Gemini chat catalog and default", () => {
    expect(LIVE_AGY_IDS.has(STATIC_ANTIGRAVITY_MODELS.default), `default=${STATIC_ANTIGRAVITY_MODELS.default}`).toBe(true);
    const catalogGemini = STATIC_ANTIGRAVITY_MODELS.options
      .map((option) => option.id)
      .filter((id) => id.startsWith("gemini-"));
    expect(catalogGemini.slice().sort()).toEqual(LIVE_GEMINI_CHAT_IDS.slice().sort());
    expect(catalogGemini).toContain("gemini-helium-xhigh");
    expect(catalogGemini).toContain("gemini-4-hydrogen-xhigh");
    expect(parseAgyModelsOutput(MODELS_FIXTURE.reply.stdout)?.options.filter((option) => option.id.startsWith("gemini-")).map((option) => option.id)).toEqual(catalogGemini);
  });

  it("never offers a retired model an older agy still lists", () => {
    const listed = ["gemini-4-neon-high\tGemini 4 Neon (High)", "claude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)", "claude-opus-4-6-thinking\tClaude Opus 4.6 (Thinking)", "gpt-oss-120b-medium\tGPT-OSS 120B (Medium)"];
    expect(parseAgyModelsOutput(listed.join("\n"))).toEqual({ default: "gemini-4-neon-high", options: [{ id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", contextWindow: 1_048_576 }] });
  });

  it("reads a listing of only retired ids as an empty catalog, not a failed probe", () => {
    const listed = ["claude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)", "gemini-4-argon-high\tGemini 4 Argon (High)", "gpt-oss-120b-medium\tGPT-OSS 120B (Medium)"];
    expect(parseAgyModelsOutput(listed.join("\n"))).toEqual({ default: "", options: [] });
    expect(parseAgyModelsOutput("gemini-pro-orchestrator-neon\tOrchestrator (Neon)")).toBeNull();
    expect(parseAgyModelsOutput("")).toBeNull();
  });

  it("never offers removed Gemini models in worker model text", () => {
    const liveFamilies = new Set(LIVE_GEMINI_CHAT_IDS.map((id) => id.replace(/-(xhigh|high|medium|low)$/, "")));
    expect(WORKER_GEMINI_FAMILIES.every((family) => liveFamilies.has(family.id))).toBe(true);
    expect(workerModelsText()).not.toContain("gemini-3.8-flash");
    expect(workerModelsText()).toContain("Hydrogen");
    expect(workerModelsText()).toContain("xhigh");
  });

  it.each([
    ["gemini-4-argon-high", "gemini-4-neon-high", "Gemini 4 Argon (High) was replaced by Gemini 4 Neon (High)"],
    ["gemini-4-argon-medium", "gemini-4-neon-medium", "Gemini 4 Argon (Medium) was replaced by Gemini 4 Neon (Medium)"],
    ["gemini-4-argon-low", "gemini-4-neon-low", "Gemini 4 Argon (Low) was replaced by Gemini 4 Neon (Low)"],
    ["gemini-3.8-flash-high", "gemini-4-hydrogen-high", "Gemini 3.8 Flash (High) was replaced by Gemini 4 Hydrogen (High)"],
    ["gemini-3.8-flash-medium", "gemini-4-hydrogen-medium", "Gemini 3.8 Flash (Medium) was replaced by Gemini 4 Hydrogen (Medium)"],
    ["gemini-3.8-flash-low", "gemini-4-hydrogen-low", "Gemini 3.8 Flash (Low) was replaced by Gemini 4 Hydrogen (Low)"],
    ["gemini-3.7-flash-low", "gemini-4-hydrogen-low", "Gemini 3.7 Flash (Low) was replaced by Gemini 4 Hydrogen (Low)"],
    ["gemini-3.1-pro-high", "gemini-4-carbon-high", "Gemini 3.1 Pro (High) was replaced by Gemini 4 Carbon (High)"],
    ["gemini-3.1-pro-low", "gemini-4-carbon-low", "Gemini 3.1 Pro (Low) was replaced by Gemini 4 Carbon (Low)"],
  ])("maps saved %s to live %s for bots and worker launches", (saved, live, line) => {
    expect(LIVE_AGY_IDS.has(live)).toBe(true);
    expect(currentModel("antigravityAgent", saved)).toBe(live);
    expect(replacedModelLine("antigravityAgent", saved)).toBe(line);
    expect(replacedModelMoves("antigravityAgent")).toContainEqual({ from: saved, to: live, resetSession: false });
    const launch = workerCommand(`agy --model ${saved} --dangerously-skip-permissions -i 'go'`);
    expect(launch.kind).toBe("managed");
    expect(launch.kind === "managed" && launch.args).toContain(live);
  });

  it("reads live `agy models`, caches it, and adapts textModel + picker when agy drops Hydrogen", async () => {
    chmodSync(FAKE_CLI, 0o755);
    const home = mkdtempSync(join(tmpdir(), "omb-agy-live-adapt-"));
    const modelsFile = join(home, "models.txt");
    const dump = join(home, "dump.json");
    writeFileSync(
      modelsFile,
      [
        "gemini-4-neon-high\tGemini 4 Neon (High)",
        "gemini-4-neon-low\tGemini 4 Neon (Low)",
        "gemini-5-spark-high\tGemini 5 Spark (High)",
        "gemini-5-spark-low\tGemini 5 Spark (Low)",
        "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
      ].join("\n"),
    );
    const spawn = vi.spyOn(procs, "spawnCli");
    const instance = await AntigravityDriver.create({
      instanceId: "antigravity",
      displayName: undefined,
      enabled: true,
      environment: { HOME: home, USERPROFILE: home, FAKE_AGY_MODELS_FILE: modelsFile, FAKE_AGY_DUMP: dump },
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      await instance.generateText!("summarize");
      const argv = (JSON.parse(readFileSync(dump, "utf8")) as { argv: string[] }).argv;
      expect(argv[argv.indexOf("--model") + 1]).toBe("gemini-4-neon-low");
      expect(instance.textModel).toBe("gemini-4-neon-low");
      expect(instance.models.options.map((option) => option.id)).toEqual([
        "gemini-4-neon-high",
        "gemini-4-neon-low",
        "gemini-5-spark-high",
        "gemini-5-spark-low",
      ]);

      // Second read hits the cache without spawning `agy models` again.
      const modelsCallsBefore = spawn.mock.calls.filter(([, args]) => args[0] === "models").length;
      expect(modelsCallsBefore).toBe(1);
      await readAntigravityLiveModels(FAKE_CLI, { HOME: home, USERPROFILE: home, FAKE_AGY_MODELS_FILE: modelsFile });
      expect(spawn.mock.calls.filter(([, args]) => args[0] === "models").length).toBe(1);

      expect(selectAntigravityTextModel([{ id: "gemini-5-spark-low", label: "Gemini 5 Spark (Low)" }])).toBe("gemini-5-spark-low");
      expect(parseAgyModelsOutput(MODELS_FIXTURE.reply.stdout)?.options.map((o) => o.id)).toContain("gemini-4-hydrogen-xhigh");
    } finally {
      await instance.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps the last live catalog when a later agy models refresh fails", async () => {
    chmodSync(FAKE_CLI, 0o755);
    const home = mkdtempSync(join(tmpdir(), "omb-agy-live-keep-"));
    const modelsFile = join(home, "models.txt");
    writeFileSync(modelsFile, ["gemini-4-neon-high\tGemini 4 Neon (High)", "gemini-4-neon-low\tGemini 4 Neon (Low)"].join("\n"));
    const instance = await AntigravityDriver.create({
      instanceId: "antigravity",
      displayName: undefined,
      enabled: true,
      environment: { HOME: home, USERPROFILE: home, FAKE_AGY_MODELS_FILE: modelsFile },
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      await instance.refreshModels!();
      const live = ["gemini-4-neon-high", "gemini-4-neon-low"];
      expect(instance.models.options.map((option) => option.id)).toEqual(live);
      rmSync(modelsFile);
      await instance.refreshModels!();
      expect(instance.models.options.map((option) => option.id)).toEqual(live);
    } finally {
      await instance.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("drops the last live catalog when a later agy models refresh lists only retired ids", async () => {
    chmodSync(FAKE_CLI, 0o755);
    const home = mkdtempSync(join(tmpdir(), "omb-agy-live-retired-"));
    const modelsFile = join(home, "models.txt");
    writeFileSync(modelsFile, ["gemini-4-neon-high\tGemini 4 Neon (High)", "claude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)"].join("\n"));
    const instance = await AntigravityDriver.create({
      instanceId: "antigravity",
      displayName: undefined,
      enabled: true,
      environment: { HOME: home, USERPROFILE: home, FAKE_AGY_MODELS_FILE: modelsFile },
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      await instance.refreshModels!();
      expect(instance.models.options.map((option) => option.id)).toEqual(["gemini-4-neon-high"]);
      writeFileSync(modelsFile, ["claude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)", "gemini-4-argon-high\tGemini 4 Argon (High)"].join("\n"));
      await instance.refreshModels!();
      expect(instance.models).toEqual({ default: "", options: [] });
    } finally {
      await instance.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("shows a new settings.json custom model on the kept live ids when agy models fails", async () => {
    chmodSync(FAKE_CLI, 0o755);
    const home = mkdtempSync(join(tmpdir(), "omb-agy-live-custom-"));
    const modelsFile = join(home, "models.txt");
    writeFileSync(modelsFile, ["gemini-4-neon-high\tGemini 4 Neon (High)", "gemini-4-neon-low\tGemini 4 Neon (Low)"].join("\n"));
    const instance = await AntigravityDriver.create({
      instanceId: "antigravity",
      displayName: undefined,
      enabled: true,
      environment: { HOME: home, USERPROFILE: home, FAKE_AGY_MODELS_FILE: modelsFile },
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      await instance.refreshModels!();
      rmSync(modelsFile);
      mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
      writeFileSync(join(home, ".gemini", "antigravity-cli", "settings.json"), JSON.stringify({ customModels: [{ id: "local-gemini", displayName: "Local Gemini" }] }));
      await instance.refreshModels!();
      const ids = instance.models.options.map((option) => option.id);
      expect(ids).toContain("local-gemini");
      expect(ids).toEqual(expect.arrayContaining(["gemini-4-neon-high", "gemini-4-neon-low"]));
      expect(ids).not.toContain("gemini-4-hydrogen-xhigh");
    } finally {
      await instance.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("recognises a quota limit on whichever live text model was picked", () => {
    const picked = selectAntigravityTextModel([{ id: "gemini-4-carbon-low", label: "Gemini 4 Carbon (Low)" }, { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)" }]);
    expect(picked).toBe("gemini-4-carbon-low");
    expect(isAgyTextModel(picked)).toBe(true);
    expect(isAgyTextModel("haiku")).toBe(false);
  });

  it("defaults an API-key instance to a model the live catalog still offers", async () => {
    chmodSync(FAKE_CLI, 0o755);
    const home = mkdtempSync(join(tmpdir(), "omb-agy-live-key-"));
    const modelsFile = join(home, "models.txt");
    writeFileSync(modelsFile, ["gemini-4-neon-high\tGemini 4 Neon (High)", "gemini-4-neon-low\tGemini 4 Neon (Low)"].join("\n"));
    const instance = await AntigravityDriver.create({
      instanceId: "antigravity",
      displayName: undefined,
      enabled: true,
      environment: { HOME: home, USERPROFILE: home, FAKE_AGY_MODELS_FILE: modelsFile, GEMINI_API_KEY: "test-key" },
      config: { cli: FAKE_CLI, fullAuto: false, auth: "key" },
    });
    try {
      await instance.refreshModels!();
      const ids = instance.models.options.map((option) => option.id);
      expect(ids).toEqual(["gemini-4-neon-high", "gemini-4-neon-low"]);
      expect(ids).toContain(instance.models.default);
    } finally {
      await instance.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("runs a bot saved on removed ids on its live replacement with no data loss", async () => {
    chmodSync(FAKE_CLI, 0o755);
    const home = mkdtempSync(join(tmpdir(), "omb-agy-saved-"));
    const dump = join(home, "dump.json");
    const store = new Store(() => ({ instanceId: "antigravity", model: "gemini-4-carbon-high" }));
    const argonBot = store.createBot({ modelSelection: { instanceId: "antigravity", model: "gemini-4-argon-high" } });
    const flashBot = store.createBot({ modelSelection: { instanceId: "antigravity", model: "gemini-3.8-flash-medium" } });
    const proBot = store.createBot({ modelSelection: { instanceId: "antigravity", model: "gemini-3.1-pro-low" } });
    store.appendMessage(argonBot.threadId, { role: "user", kind: "text", text: "keep my history" });
    for (const { from, to, resetSession } of replacedModelMoves("antigravityAgent")) {
      store.renameModel(["antigravity"], from, to, resetSession ? { resetSession } : {});
    }
    expect(store.bot(argonBot.id)?.modelSelection.model).toBe("gemini-4-neon-high");
    expect(store.bot(flashBot.id)?.modelSelection.model).toBe("gemini-4-hydrogen-medium");
    expect(store.bot(proBot.id)?.modelSelection.model).toBe("gemini-4-carbon-low");
    expect(store.messagesFor(argonBot.threadId).map((m) => m.text)).toEqual(["keep my history"]);

    const instance = await AntigravityDriver.create({
      instanceId: "antigravity",
      displayName: undefined,
      enabled: true,
      environment: { HOME: home, USERPROFILE: home, FAKE_AGY_DUMP: dump },
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ threadId: argonBot.threadId, text: "hi", model: "gemini-4-argon-low" });
      await recorder.until((event) => event.type === "turn.completed");
      const argv = (JSON.parse(readFileSync(dump, "utf8")) as { argv: string[] }).argv;
      expect(argv[argv.indexOf("--model") + 1]).toBe("gemini-4-neon-low");
      expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
    } finally {
      recorder.stop();
      await instance.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

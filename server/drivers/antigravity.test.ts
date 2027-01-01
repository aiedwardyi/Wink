// Antigravity driver contract tests, run against the scripted fake `agy` CLI
// in server/testing/fake-agy-cli.ts: normalize the print-mode stream-json turn
// into canonical events, and report availability from `agy --version`.
//
// The fake CLI is a shebang script Windows cannot exec directly;
// spawnCli resolves it to `node <script>`, so these run everywhere.
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import * as auth from "./antigravity-auth.ts";
import * as promptFiles from "./antigravity-prompt.ts";

import { createBotRoutes } from "../bot-routes.ts";
import { knownCatalogContextWindow } from "../context-compaction.ts";
import { createGroupRoutes } from "../group-routes.ts";
import { fullDisk } from "../testing/full-disk.ts";
import { DATA_DIR, ensureDirs, PROVIDER_CREDENTIAL_ENV, WORKSPACE_CREDENTIAL_ENV } from "../config.ts";
import type { PrepareFocus, ProviderInstance, RuntimeEvent } from "../contracts.ts";
import { createQuietEnd } from "../quiet-end.ts";
import { createQuietTurns } from "../quiet-turn.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { Store, type Message } from "../store.ts";
import { sessionPromptFor, shouldRecycleProviderSession } from "../turn-context.ts";
import { summaryInstance } from "../summary-instance.ts";
import { AGENTS_IDENTITY, expectAgentsBudget, listAgentsTools } from "../testing/agents-tools.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { expectFailedLaunch } from "../testing/failed-launch.ts";
import { GEMINI_KEY_REJECTED } from "../gemini-key-mode.ts";
import { removeTestData, testHome } from "../testing/test-home.ts";
import { ProviderRegistry } from "../harness/registry.ts";
import {
  agyAccountError,
  ANTIGRAVITY_COMPUTER_MCP_KEY,
  AntigravityDriver,
  antigravityComputerMcpServer,
  antigravityStreamUserLine,
  buildAntigravityTurnArgv,
  composeAntigravityPrompt,
  ensureAntigravityComputerMcp,
  estimateWin32CmdlineLength,
  isAgyAccountError,
  measureAntigravityTransportLengths,
  readAntigravityModelCatalog,
  STATIC_ANTIGRAVITY_MODELS,
  WIN32_CREATEPROCESS_CMDLINE_MAX,
} from "./antigravity.ts";
import { noteGenerator } from "../memory-pass.ts";
import * as procs from "../procs.ts";
import { warmPool } from "./warm-pool.ts";

vi.mock("./warm-pool.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./warm-pool.ts")>();
  const warmPool = actual.createWarmPool({ totalmem: () => 32 * 1024 ** 3, freemem: () => 16 * 1024 ** 3, cpus: () => 16 });
  // every test's registry runs the app's final closeAll on dispose
  const closeAll = warmPool.closeAll.bind(warmPool);
  warmPool.closeAll = (reason, opts = {}) => closeAll(reason, { ...opts, final: false });
  return { ...actual, warmPool };
});

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-agy-cli.ts");
const FORWARD = fileURLToPath(new URL("../../test/fixtures/windows/forward.cjs", import.meta.url));
const loginCommand = process.platform === "win32" ? "acp --login" : "acp";

/** agy 1.3.0 as recorded: no `acp`, and `agy update` with no network. Turns run the fake CLI with `turnEnv`. */
function oldOfflineAgy(dir: string, calls: string, turnEnv: Record<string, string> = {}): string {
  const reply = (name: string) => JSON.parse(readFileSync(new URL(`../../test/fixtures/recorded/antigravity/${name}.json`, import.meta.url), "utf8")).reply;
  const fake = join(dir, "fake-agy.cjs");
  writeFileSync(fake, `
const fs = require("node:fs");
if (process.argv.includes("--version")) { console.log("1.3.0"); process.exit(0); }
if (process.argv[2] !== "acp" && process.argv[2] !== "update") {
  return require(${JSON.stringify(FORWARD)})(process.execPath, [${JSON.stringify(FAKE_CLI)}, ...process.argv.slice(2)], ${JSON.stringify(turnEnv)});
}
fs.appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(" ") + "\\n");
const reply = process.argv.includes("update") ? ${JSON.stringify(reply("update-offline"))} : ${JSON.stringify(reply("acp-unsupported"))};
process.stdout.write(reply.stdout ?? "", () => process.stderr.write(reply.stderr, () => process.exit(reply.exitCode)));
`);
  return fake;
}

/** agy's saved sign-in as a file: what the driver probes and deletes in place of the OS keyring. */
function fakeKeyring(dir: string, name: typeof auth.ANTIGRAVITY_KEYRINGS[number] = auth.ANTIGRAVITY_KEYRINGS[0]) {
  const entry = join(dir, "gemini-antigravity");
  writeFileSync(entry, "not-a-token");
  vi.mocked(auth.antigravitySignIn).mockImplementation(probe => createSignIn(probe));
  vi.spyOn(auth, "readAntigravityKeyring").mockImplementation(async () => ({ found: existsSync(entry) ? [name] : [], unknown: false }));
  const forget = vi.mocked(auth.forgetAntigravitySignIn).mockImplementation(async (target) => {
    if (target !== name || !existsSync(entry)) return false;
    rmSync(entry);
    return true;
  });
  return { entry, forget };
}

/** Wink's own "signed out by Wink" mark, kept in the data folder across runs. */
const SIGNED_OUT_MARK = join(DATA_DIR, "gemini-signed-out");

/** A fresh Wink run, as after a quit, crash or restart: new modules (nothing kept in memory from the run before), the
 * same data folder, and agy's saved sign-in as the file `entry`. `store.refuse` refuses deletes; `store.deletes` counts them. */
async function freshGeminiRun(cli: string, entry: string, store: { refuse: boolean; deletes: number }) {
  vi.resetModules();
  const fresh = await import("./antigravity-auth.ts");
  const create = fresh.antigravitySignIn;
  vi.spyOn(fresh, "antigravitySignIn").mockImplementation(() => create(async () => existsSync(entry)));
  vi.spyOn(fresh, "readAntigravityKeyring").mockImplementation(async () => ({ found: existsSync(entry) ? [fresh.ANTIGRAVITY_KEYRINGS[0]] : [], unknown: false }));
  vi.spyOn(fresh, "forgetAntigravitySignIn").mockImplementation(async () => {
    store.deletes += 1;
    if (store.refuse || !existsSync(entry)) return false;
    rmSync(entry);
    return true;
  });
  const { ProviderRegistry: Registry } = await import("../harness/registry.ts");
  const { AntigravityDriver: Driver } = await import("./antigravity.ts");
  const load = async () => {
    const registry = new Registry([Driver]);
    await registry.load({
      one: { driver: "antigravityAgent", config: { cli: `"${process.execPath}" "${cli}"`, fullAuto: false } },
      two: { driver: "antigravityAgent", config: { cli: `"${process.execPath}" "${cli}"`, fullAuto: false } },
    });
    return registry;
  };
  return { registry: await load(), load };
}

async function geminiTurn(registry: ProviderRegistry, instanceId: string, threadId: string) {
  const live = registry.get(instanceId)!;
  const recorder = recordEvents(live.adapter);
  try {
    await live.adapter.sendTurn({ threadId, text: "hi" });
    const end = await recorder.until((event) => event.type === "turn.completed" && event.threadId === threadId);
    const series = recorder.events.filter((event) => event.threadId === threadId);
    return {
      ok: end.type === "turn.completed" && end.ok,
      signIn: series.some((event) => event.type === "runtime.error" && event.signIn === true),
      reply: series.some((event) => event.type === "item.completed" && event.itemType === "assistant_text"),
    };
  } finally {
    recorder.stop();
  }
}

async function geminiShown(registry: ProviderRegistry, instanceId: string) {
  return (await registry.describe({ refresh: true })).find((entry) => entry.instanceId === instanceId)!.snapshot.authenticated;
}

/** Where agy writes its logs in this test process's home. */
const AGY_LOGS = join(testHome(), ".gemini", "antigravity-cli", "log");
const AGY_LOGOUT = "server_oauth.go:192] Logging out current user";

/** agy logging `events` now, as it does: glog's local time, in a cli log named for when the run started. */
function agyLog(...events: string[]) {
  const now = new Date();
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  const day = `${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map((value) => pad(value)).join(":");
  mkdirSync(AGY_LOGS, { recursive: true });
  const log = join(AGY_LOGS, `cli-${now.getFullYear()}${day}_${time.replaceAll(":", "")}.log`);
  appendFileSync(log, events.map((event) => `I${day} ${time}.${pad(now.getMilliseconds(), 3)}000    42 ${event}\n`).join(""));
}

/** Start Sign Out during a turn and let the store refuse the delete. */
async function refusedSignOut(registry: ProviderRegistry, fixture: ReturnType<typeof heldGeminiFixture>, store: { deletes: number }) {
  await registry.get("one")!.adapter.sendTurn({ threadId: "t-held", text: "hi" });
  await expect.poll(() => existsSync(fixture.ready), { timeout: 5_000 }).toBe(true);
  const out = registry.signOut("one");
  await vi.waitFor(() => expect(existsSync(SIGNED_OUT_MARK)).toBe(true));
  writeFileSync(fixture.hold, "");
  expect(await out).toBe(false);
  expect(store.deletes).toBe(1);
  expect(existsSync(SIGNED_OUT_MARK)).toBe(false);
  expect(await geminiShown(registry, "one")).toBe(true);
}

/** agy 1.3.0 offline (`oldOfflineAgy`) whose turns hold until `hold` exists, with its saved sign-in as a file. */
function heldGeminiFixture(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const entry = join(dir, "gemini-antigravity");
  writeFileSync(entry, "old-sign-in");
  const hold = join(dir, "hold");
  const ready = join(dir, "ready");
  const cli = oldOfflineAgy(dir, join(dir, "calls.txt"), { FAKE_AGY_HOLD_FILE: hold, FAKE_AGY_READY_FILE: ready, FAKE_AGY_CREDENTIAL_FILE: entry });
  return { dir, entry, hold, ready, cli };
}

const createSignIn = auth.antigravitySignIn;
beforeEach(() => {
  vi.spyOn(auth, "antigravitySignIn").mockImplementation(() => createSignIn(async () => true));
  // No test here reaches the OS keyring; a test that signs out hands the driver a fake one (fakeKeyring).
  vi.spyOn(auth, "forgetAntigravitySignIn").mockResolvedValue(false);
});
afterEach(() => vi.restoreAllMocks());

/** Every credential this process could be holding, plus two nobody has heard
 * of yet — the allowlist has to exclude those for the same reason, under
 * whichever name their provider ships them. */
const FOREIGN_CREDENTIALS = [
  ...PROVIDER_CREDENTIAL_ENV,
  ...WORKSPACE_CREDENTIAL_ENV,
  "ACME_API_KEY",
  "NEWPROVIDER_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
];

describe("readAntigravityModelCatalog", () => {
  it("lists the three Gemini 4 Carbon tiers first, then Neon, Helium and Hydrogen (with XHigh) ahead of the legacy entries", () => {
    const ids = STATIC_ANTIGRAVITY_MODELS.options.map((option) => option.id);
    expect(STATIC_ANTIGRAVITY_MODELS.default).toBe("gemini-4-carbon-high");
    expect(STATIC_ANTIGRAVITY_MODELS.options.slice(0, 3)).toEqual([
      { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)", contextWindow: 1_048_576 },
      { id: "gemini-4-carbon-medium", label: "Gemini 4 Carbon (Medium)", contextWindow: 1_048_576 },
      { id: "gemini-4-carbon-low", label: "Gemini 4 Carbon (Low)", contextWindow: 1_048_576 },
    ]);
    expect(STATIC_ANTIGRAVITY_MODELS.options.slice(3, 7)).toEqual([
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", contextWindow: 1_048_576 },
      { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)", contextWindow: 1_048_576 },
      { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)", contextWindow: 1_048_576 },
      { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)", contextWindow: 1_048_576 },
    ]);
    expect(STATIC_ANTIGRAVITY_MODELS.options.slice(7, 11)).toEqual([
      { id: "gemini-helium-high", label: "Gemini Helium (High)", contextWindow: 1_048_576 },
      { id: "gemini-helium-medium", label: "Gemini Helium (Medium)", contextWindow: 1_048_576 },
      { id: "gemini-helium-low", label: "Gemini Helium (Low)", contextWindow: 1_048_576 },
      { id: "gemini-helium-xhigh", label: "Gemini Helium (XHigh)", contextWindow: 1_048_576 },
    ]);
    expect(STATIC_ANTIGRAVITY_MODELS.options.slice(11, 15)).toEqual([
      { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)", contextWindow: 1_048_576 },
      { id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen (Medium)", contextWindow: 1_048_576 },
      { id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (Low)", contextWindow: 1_048_576 },
      { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen (XHigh)", contextWindow: 1_048_576 },
    ]);
    for (const option of STATIC_ANTIGRAVITY_MODELS.options) {
      expect(option.contextWindow, option.id).toBeGreaterThanOrEqual(128_000);
    }
    expect(ids.some((id) => /^gemini-(?:3\.[15678]-|4-argon-)/.test(id))).toBe(false);
    expect(ids).toHaveLength(15);
  });

  // Ids taken verbatim from `agy models` on a real 1.6.0 install.
  // Update this list only after re-running `agy models` and pasting the output.
  const AGY_MODELS_OUTPUT_1_6_0 = [
    "gemini-4-carbon-high",
    "gemini-4-carbon-medium",
    "gemini-4-carbon-low",
    "gemini-4-neon-high",
    "gemini-4-neon-medium",
    "gemini-4-neon-low",
    "gemini-4-neon-xhigh",
    "gemini-helium-high",
    "gemini-helium-medium",
    "gemini-helium-low",
    "gemini-helium-xhigh",
    "gemini-4-hydrogen-high",
    "gemini-4-hydrogen-medium",
    "gemini-4-hydrogen-low",
    "gemini-4-hydrogen-xhigh",
  ];

  it("has no id outside a real `agy models` run", () => {
    const ids = STATIC_ANTIGRAVITY_MODELS.options.map((option) => option.id);
    expect(ids.slice().sort()).toEqual(AGY_MODELS_OUTPUT_1_6_0.slice().sort());
  });

  it("returns the official list when settings are missing", () => {
    expect(readAntigravityModelCatalog({ HOME: join(tmpdir(), "omb-agy-missing-home") })).toEqual(
      STATIC_ANTIGRAVITY_MODELS,
    );
  });

  it("tags extra settings models as custom", () => {
    const home = mkdtempSync(join(tmpdir(), "omb-agy-catalog-"));
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(
      join(home, ".gemini", "antigravity-cli", "settings.json"),
      JSON.stringify({ customModels: [{ id: "local-gemini", displayName: "Local Gemini" }] }),
    );
    try {
      const catalog = readAntigravityModelCatalog({ HOME: home });
      expect(catalog.options.slice(0, STATIC_ANTIGRAVITY_MODELS.options.length)).toEqual(STATIC_ANTIGRAVITY_MODELS.options);
      expect(catalog.options.at(-1)).toEqual({ id: "local-gemini", label: "Local Gemini", custom: true });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("Antigravity settings catalog", () => {
  it("never offers a retired model a settings pick still names", () => {
    const home = mkdtempSync(join(tmpdir(), "omb-agy-catalog-"));
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(
      join(home, ".gemini", "antigravity-cli", "settings.json"),
      JSON.stringify({ model: "gpt-oss-120b-medium", customModels: ["claude-sonnet-4-6", "claude-opus-4-6-thinking"] }),
    );
    try {
      expect(readAntigravityModelCatalog({ HOME: home }).options.filter((option) => /^(?:claude-|gpt-oss-)/.test(option.id))).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("Antigravity decodeConfig", () => {
  it("publishes the official installer for every supported platform", () => {
    expect(AntigravityDriver.install).toMatchObject({
      command: {
        darwin: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
        linux: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
        win32: "irm https://antigravity.google/cli/install.ps1 | iex",
      },
    });
  });

  it("defaults to the agy binary and fullAuto on", () => {
    expect(AntigravityDriver.decodeConfig({})).toEqual({ cli: "agy", fullAuto: true });
    expect(AntigravityDriver.decodeConfig(undefined)).toEqual({ cli: "agy", fullAuto: true });
  });
  it("fullAuto defaults to true, only false when explicitly set", () => {
    expect(AntigravityDriver.decodeConfig({}).fullAuto).toBe(true);
    expect(AntigravityDriver.decodeConfig({ fullAuto: false }).fullAuto).toBe(false);
    expect(AntigravityDriver.decodeConfig({ fullAuto: true }).fullAuto).toBe(true);
  });
  it("rejects invalid types (throws → shadow snapshot)", () => {
    expect(() => AntigravityDriver.decodeConfig({ cli: 5 })).toThrow(/invalid cli/);
    expect(() => AntigravityDriver.decodeConfig({ fullAuto: "yes" })).toThrow(/invalid fullAuto/);
  });

  it("signs in with Google and exits, past agy's login menu and color-scheme picker", () => {
    expect(AntigravityDriver.install?.signInCommand).toBe("agy acp --login");
  });
});

const AGY_AUTH_FAILED = "authentication failed or timed out";
const AGY_API_DISABLED =
  "Agent Platform API has not been used in project my-personal-agy-vertex before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/aiplatform.googleapis.com/overview?project=my-personal-agy-vertex then retry. If you enabled this API recently, wait a few minutes for the action to propagate to our systems and retry.";
const AGY_RETRIED_429 =
  "API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Resource exhausted. Please try again later. Please refer to https://cloud.google.com/vertex-ai/generative-ai/docs/error-code-429 for more details.";
const AGY_RESOURCE_EXHAUSTED =
  "Resource exhausted. Please try again later. Please refer to https://cloud.google.com/vertex-ai/generative-ai/docs/error-code-429 for more details.";
const AGY_PREAMBLE = "《열려라 포키》 1~3화 대본을 정리할게요.";
const AGY_RETRIED_TIMEOUT = "API error (attempt 1): request failed: stream idle timeout (5m0s): context deadline exceeded";
// agy 1.5.10's real print-mode run with no sign-in it could read.
const AGY_SIGNED_OUT_RUN: { stdout: string; stderr: string } = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/antigravity/print-signed-out.json", import.meta.url), "utf8")).reply;
const AGY_SIGNED_OUT = JSON.parse(AGY_SIGNED_OUT_RUN.stdout).result.error;
// agy's own lines, read out of the agy 1.5.10 binary; the link is a stand-in for the one Google sends.
const AGY_EXPIRED = "Authentication expired. Please log back in.";
const AGY_NOT_ELIGIBLE = "This account is not eligible for Antigravity.";
const AGY_VERIFY = `${AGY_NOT_ELIGIBLE} Please verify your account in your browser to continue: https://accounts.google.com/signin/continue?sarp=1`;
const AGY_SIGNED_IN = "server_oauth.go:221] applyAuthResult: email=ed@example.com, authMethod=consumer, quotaProject=";

describe("isAgyAccountError", () => {
  it.each([
    "403 Resource exhausted",
    "403 See https://cloud.google.com/vertex-ai/generative-ai/docs/error-code-429",
  ])("ignores provider-busy wording in %j", (text) => {
    expect(isAgyAccountError(text)).toBe(false);
  });

  it("reads only account diagnostics and status codes", () => {
    for (const text of [
      AGY_AUTH_FAILED,
      AGY_API_DISABLED,
      "HTTP 401",
      "HTTP 403",
      "PERMISSION_DENIED",
      "UNAUTHENTICATED: Request had invalid authentication credentials",
      "Agent Platform API has not been used in project my-project-500 before or it is disabled.",
      "Agent Platform API has not been used in project my-project-429 before or it is disabled.",
    ]) {
      expect(isAgyAccountError(text), text).toBe(true);
    }
  });

  it("ignores generic wording, rate limits, quota, 5xx, and timeouts", () => {
    for (const text of [
      "unauthorized", "forbidden", "not logged in", "please sign in", "authentication failed", "permission denied", "API disabled",
      "429 rate limit",
      "rate limit exceeded",
      "500 internal server error",
      "503",
      "5xx",
      "403 RESOURCE_EXHAUSTED: quota exceeded",
      "403 Forbidden: you have exceeded your daily quota",
      "agy watchdog timeout",
      "request timed out",
    ]) {
      expect(isAgyAccountError(text), text).toBe(false);
    }
  });

  it("reads agy's no-sign-in lines as a sign-in problem", () => {
    expect(agyAccountError(AGY_SIGNED_OUT_RUN.stderr)).toBeNull();
    for (const text of [AGY_SIGNED_OUT, AGY_EXPIRED, "You are not logged into Antigravity.", "Request failed with status 401: UNAUTHENTICATED"]) {
      expect(agyAccountError(text), text).toBe("sign-in");
    }
  });

  it("reads an account Google refuses as signed in, whatever sign-in words its line carries", () => {
    for (const text of [
      AGY_NOT_ELIGIBLE,
      AGY_VERIFY,
      "Verify your account to continue.",
      "Verification required. Please complete verification in your browser to continue.",
      "Account ineligible: Verify your account to continue.",
      "Eligibility check failed: account ineligible. Please log out (/logout) and log back in (/login).",
      AGY_API_DISABLED,
      "HTTP 403",
      "PERMISSION_DENIED",
    ]) {
      expect(agyAccountError(text), text).toBe("refused");
    }
    expect(agyAccountError("500 internal server error")).toBeNull();
  });
});

describe("Antigravity turns (fake CLI)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;

  const create = async () => {
    instance = await AntigravityDriver.create({
      instanceId: "agy-test",
      displayName: "Antigravity Test",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
  });

  afterEach(async () => {
    recorder?.stop();
    await instance?.dispose();
  });

  it("releases the chat when the launcher throws before returning a child", async () => {
    await create();
    await expectFailedLaunch(instance.adapter, recorder);
  });

  it("normalizes a full print-mode turn into the canonical event sequence", async () => {
    await create();
    expect((await instance.snapshot()).authenticated).toBe(true);
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-happy", text: "hi", model: "gemini-3.1-pro-high" });
    await recorder.until((e) => e.type === "turn.completed");

    const types = recorder.events.map((e) => e.type);
    expect(types).toEqual([
      "turn.started",
      "session.started",
      "item.started", // tool ACTIVE
      "item.completed", // tool DONE
      "thread.token-usage.updated", // agent_response usage
      "content.delta", // result.response
      "item.completed", // assistant_text
      "thread.token-usage.updated", // result usage
      "turn.completed",
    ]);
    expect(recorder.events.every((e) => e.turnId === turnId && e.provider === "antigravityAgent")).toBe(true);

    const session = recorder.events.find((e) => e.type === "session.started")!;
    expect((session as any).sessionId).toBe("conv-fake-123");

    const tool = recorder.events.find((e) => e.type === "item.completed" && (e as any).itemType === "tool")!;
    expect((tool as any).ok).toBe(true);

    const usage = recorder.events.find((e) => e.type === "thread.token-usage.updated")!;
    expect(usage).toMatchObject({ input: 105, output: 20 });

    const text = recorder.events.find((e) => e.type === "item.completed" && (e as any).itemType === "assistant_text")!;
    expect((text as any).text).toBe("done from fake agy");

    const done = recorder.events.at(-1)!;
    // result.usage is the turn total (the per-step figures precede it)
    expect(done).toMatchObject({ type: "turn.completed", ok: true, promptAccepted: true, usage: { input: 105, output: 20 } });
    expect(instance.adapter.hasSession("t-happy")).toBe(false);
    expect((await instance.snapshot()).authenticated).toBe(true);
  });

  it("records agy cache_read_tokens as cachedInput", async () => {
    process.env.FAKE_AGY_USAGE = JSON.stringify({ input_tokens: 3741, output_tokens: 1, thinking_tokens: 0, cache_read_tokens: 7595, total_tokens: 3742 });
    try {
      await create();
      await instance.adapter.sendTurn({ threadId: "t-cached", text: "hi", model: "gemini-3.8-flash-low" });
      await recorder.until((e) => e.type === "turn.completed");

      const usage = recorder.events.filter((e) => e.type === "thread.token-usage.updated");
      expect(usage).toHaveLength(2);
      for (const u of usage) expect(u).toMatchObject({ input: 11336, output: 1, cachedInput: 7595 });
      expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", usage: { input: 11336, output: 1, cachedInput: 7595 } });
    } finally {
      delete process.env.FAKE_AGY_USAGE;
    }
  });

  it("emits only the real answer when a system notice precedes it", async () => {
    const previous = { notice: process.env.FAKE_AGY_SYSTEM_NOTICE, after: process.env.FAKE_AGY_AFTER_NOTICE };
    process.env.FAKE_AGY_SYSTEM_NOTICE = "1";
    process.env.FAKE_AGY_AFTER_NOTICE = "\nApplied to the work PC!";
    try {
      await create();
      await instance.adapter.sendTurn({ threadId: "t-notice-then-answer", text: "hi" });
      await recorder.until((event) => event.type === "turn.completed");

      expect(recorder.events.find((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toMatchObject({
        text: "Applied to the work PC!",
      });
      expect(recorder.events.some((event) => JSON.stringify(event).includes("SYSTEM_MESSAGE"))).toBe(false);
      expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
    } finally {
      for (const [key, value] of [["FAKE_AGY_SYSTEM_NOTICE", previous.notice], ["FAKE_AGY_AFTER_NOTICE", previous.after]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("keeps the real reply from a recorded agy turn that echoed background-task notices", async () => {
    const recorded = JSON.parse(
      readFileSync(new URL("../../test/fixtures/recorded/antigravity/background-task-notice.json", import.meta.url), "utf8"),
    );
    const previous = process.env.FAKE_AGY_REPLAY;
    process.env.FAKE_AGY_REPLAY = JSON.stringify(recorded.reply.lines);
    try {
      await create();
      await instance.adapter.sendTurn({ threadId: "t-recorded-notice", text: "hi" });
      await recorder.until((event) => event.type === "turn.completed");

      expect(recorder.events.find((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toMatchObject({
        text: "Both commands have been launched as background tasks. Waiting for notifications.\nFIXTURE-OK\nFIXTURE-OK\n",
      });
      expect(recorder.events.some((event) => /SYSTEM_MESSAGE|finished with result/.test(JSON.stringify(event)))).toBe(false);
      expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
    } finally {
      if (previous === undefined) delete process.env.FAKE_AGY_REPLAY;
      else process.env.FAKE_AGY_REPLAY = previous;
    }
  });

  it.each([["FAKE_AGY_NO_FINAL", "no_final_text"], ["FAKE_AGY_CANCELLED_TOOL", "cancelled_tool"]])("reports %s in Korean and keeps its reason", async (flag, stopReason) => {
    vi.stubEnv(flag, "1");
    try {
      await create();
      await instance.adapter.sendTurn({ threadId: "ko", text: "오늘 할 일을 알려 주세요." });
      expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: false, stopReason });
      expect(recorder.events.find(event => event.type === "item.completed" && event.itemType === "assistant_text")).toMatchObject({
        text: "답장이 중간에 멈췄어요. 다시 해 볼 수 있어요.",
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not render internal system notices from streamed or final text", async () => {
    const previous = process.env.FAKE_AGY_SYSTEM_NOTICE;
    process.env.FAKE_AGY_SYSTEM_NOTICE = "1";
    try {
      await create();
      await instance.adapter.sendTurn({ threadId: "t-system-notice", text: "hi" });
      await recorder.until((event) => event.type === "turn.completed");

      expect(recorder.events.some((event) => event.type === "content.delta")).toBe(false);
      expect(recorder.events.find((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toMatchObject({
        text: "The bot stopped before finishing.",
      });
      expect(recorder.events.some((event) => JSON.stringify(event).includes("<SYSTEM_MESSAGE>"))).toBe(false);
      expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "no_final_text" });
    } finally {
      if (previous === undefined) delete process.env.FAKE_AGY_SYSTEM_NOTICE;
      else process.env.FAKE_AGY_SYSTEM_NOTICE = previous;
    }
  });

  describe("streamed text", () => {
    const CONV = "conv-stream";
    const say = (step_index: number, state: string, text_delta: string) => ({
      event: "step_update", conversation_id: CONV, step_update: { conversation_id: CONV, step_index, state, step_type: "agent_response", text_delta },
    });
    const tool = (step_index: number, state: string) => ({
      event: "step_update", conversation_id: CONV, step_update: { conversation_id: CONV, step_index, state, step_type: "tool", tool_name: "view_file" },
    });
    const replay = async (threadId: string, lines: unknown[]) => {
      const previous = process.env.FAKE_AGY_REPLAY;
      process.env.FAKE_AGY_REPLAY = JSON.stringify([{ event: "init", conversation_id: CONV, init: {} }, ...lines]);
      try {
        await create();
        await instance.adapter.sendTurn({ threadId, text: "hi" });
        await recorder.until((event) => event.type === "turn.completed");
      } finally {
        if (previous === undefined) delete process.env.FAKE_AGY_REPLAY;
        else process.env.FAKE_AGY_REPLAY = previous;
      }
    };
    const result = (response: string) => ({ event: "result", conversation_id: CONV, result: { conversation_id: CONV, status: "SUCCESS", response } });
    const deltas = () => recorder.events.flatMap((event) => (event.type === "content.delta" ? [event.delta] : []));
    const replies = () => recorder.events.flatMap((event) => (event.type === "item.completed" && event.itemType === "assistant_text" ? [event.text] : []));

    it("emits each text_delta before the result and completes the reply without a second copy", async () => {
      await replay("t-stream", [say(1, "ACTIVE", "Hello "), say(1, "DONE", "there."), result("Hello there.")]);

      expect(deltas()).toEqual(["Hello ", "there."]);
      const reply = recorder.events.findIndex((event) => event.type === "item.completed" && event.itemType === "assistant_text");
      const done = recorder.events.findIndex((event) => event.type === "turn.completed");
      const lastDelta = recorder.events.findLastIndex((event) => event.type === "content.delta");
      expect(lastDelta).toBeLessThan(reply);
      expect(reply).toBeLessThan(done);
      expect(replies()).toEqual(["Hello there."]);
      expect(recorder.events[done]).toMatchObject({ ok: true });
    });

    it("keeps the results of both builds when the steps read alike", async () => {
      const win = "The desktop build passed the release tests for Windows after applying the latest patch.\n";
      const linux = "The desktop build failed the release tests for Linux after applying the latest patch.";
      await replay("t-builds", [say(1, "DONE", win), say(2, "DONE", linux), result(win + linux)]);
      expect(deltas().join("")).toBe(win + linux);
      expect(replies()).toEqual([win + linux]);
    });

    it("completes with result.response when it disagrees with the streamed text", async () => {
      await replay("t-stream-differs", [say(1, "ACTIVE", "Draft "), result("Final answer.")]);

      expect(deltas()).toEqual(["Draft "]);
      expect(replies()).toEqual(["Final answer."]);
    });

    it("recognizes the tool's own RPC cancellation", async () => {
      const step = tool(1, "ERROR");
      const tool_info = { output: "rpc error: code = Canceled desc = context canceled" };
      await replay("t-rpc", [{ ...step, step_update: { ...step.step_update, tool_info } }, say(2, "DONE", "partial"), result("partial")]);
      expect(recorder.events.at(-1)).toMatchObject({ ok: false, stopReason: "cancelled_tool" });
    });

    it.each(["File not found", 'No results for "context canceled"', "No results for: context canceled"])("keeps the reply after a failed search for a cancellation (%s)", async (output) => {
      const step = tool(1, "ERROR");
      const tool_info = { parameters: { query: "context canceled" }, output };
      const text = "The log file is missing.";
      await replay("t-search", [tool(1, "ACTIVE"), { ...step, step_update: { ...step.step_update, tool_info } }, say(2, "DONE", text), result(text)]);
      expect(replies()).toEqual([text]);
      expect(recorder.events.at(-1)).toMatchObject({ ok: true });
    });

    it("never streams a system notice split across deltas, and keeps a tool step between deltas", async () => {
      const lines = [
        say(1, "ACTIVE", "Checking.\n"),
        say(1, "DONE", "The following is a <SYSTEM_MES"),
        say(1, "DONE", "SAGE> not actually sent by the user.\n<SYSTEM_MESSAGE>task done"),
        say(1, "DONE", "</SYSTEM_MESSAGE>\n"),
        tool(2, "ACTIVE"),
        tool(2, "DONE"),
        say(3, "ACTIVE", "Done."),
      ];
      const raw = lines.flatMap((line) => ("text_delta" in line.step_update ? [line.step_update.text_delta] : [])).join("");
      await replay("t-stream-notice", [...lines, result(raw)]);

      expect(deltas().join("")).toBe("Checking.\nDone.");
      expect(replies()).toEqual(["Checking.\nDone."]);
      expect(recorder.events.some((event) => JSON.stringify(event).includes("SYSTEM_MES"))).toBe(false);
      const types = recorder.events.map((event) => (event.type === "item.started" || event.type === "item.completed" ? `${event.type}:${event.itemType}` : event.type));
      expect(types.indexOf("item.started:tool")).toBeGreaterThan(types.indexOf("content.delta"));
      expect(types).toContain("item.completed:tool");
    });
  });

  it("reports a plain stopped note when agy returns no final text", async () => {
    const previous = process.env.FAKE_AGY_NO_FINAL;
    process.env.FAKE_AGY_NO_FINAL = "1";
    try {
      await create();
      await instance.adapter.sendTurn({ threadId: "t-no-final", text: "hi" });
      await recorder.until((event) => event.type === "turn.completed");

      expect(recorder.events.find((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toMatchObject({
        text: "The bot stopped before finishing.",
      });
      expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "no_final_text" });
    } finally {
      if (previous === undefined) delete process.env.FAKE_AGY_NO_FINAL;
      else process.env.FAKE_AGY_NO_FINAL = previous;
    }
  });

  it.each([["", undefined], [" with streamed text", "1"]])("reports a cancelled tool as a cut-off turn even when agy says SUCCESS%s", async (_label, stream) => {
    const previous = process.env.FAKE_AGY_CANCELLED_TOOL;
    process.env.FAKE_AGY_CANCELLED_TOOL = "1";
    if (stream) process.env.FAKE_AGY_STREAM = stream;
    try {
      await create();
      await instance.adapter.sendTurn({ threadId: "t-cancelled-tool", text: "hi" });
      await recorder.until((event) => event.type === "turn.completed");

      expect(recorder.events.find((event) => event.type === "item.completed" && event.itemType === "tool")).toMatchObject({ ok: false });
      expect(recorder.events.find((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toMatchObject({
        text: "The bot stopped before finishing.",
      });
      expect(recorder.events.some((event) => event.type === "content.delta")).toBe(false);
      expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "cancelled_tool" });
    } finally {
      if (previous === undefined) delete process.env.FAKE_AGY_CANCELLED_TOOL;
      else process.env.FAKE_AGY_CANCELLED_TOOL = previous;
      delete process.env.FAKE_AGY_STREAM;
    }
  });

  it.each([
    ["single-line", "1"],
    ["multiline", "multiline"],
  ])("uses the portable fallback for a %s diagnostic", async (label, resumeFailure) => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-agy-resume-"));
    const dump = join(scratch, "dump.json");
    process.env.FAKE_AGY_DUMP = dump;
    process.env.FAKE_AGY_RESUME_FAIL = resumeFailure;
    try {
      await create();
      const { turnId } = await instance.adapter.sendTurn({
        threadId: `t-resume-fallback-${label}`,
        text: "latest prompt",
        resumeCursor: "missing-conversation",
        resumeFallback: { text: "durable task record and recent work\n\ncontinue" },
      });
      await recorder.until((event) => event.type === "turn.retrying" && event.reason === "resume_cursor");
      await recorder.until((event) => event.type === "turn.completed");
      // the relaunch is the same logical turn, so its session lands on the
      // turn id the harness holds as live
      expect(recorder.events.filter((event) => event.type === "session.started").at(-1)).toMatchObject({ turnId });
      expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", turnId });

      const invocation = JSON.parse(readFileSync(dump, "utf8"));
      expect(invocation.argv).not.toContain("--conversation");
      expect(invocation.argv).toContain("--input-format");
      expect(invocation.argv).toContain("stream-json");
      expect(invocation.argv).not.toContain("--print");
      expect(invocation.prompt).toBe("durable task record and recent work\n\ncontinue");
      expect(recorder.events.filter((event) => event.type === "turn.completed")).toHaveLength(1);
      expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
    } finally {
      delete process.env.FAKE_AGY_DUMP;
      delete process.env.FAKE_AGY_RESUME_FAIL;
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  // 11-22: the Python chat's conversation was built on 3.8 Flash and Hydrogen
  // under one Gemini sign-in (Vertex); after signing in with another account,
  // switching to Neon (then Hydrogen) got "Corrupted thought signature."
  it.each(["gemini-4-neon-low", "gemini-4-carbon-high", "gemini-4-hydrogen-xhigh", "gemini-4-hydrogen-low"])(
    "a chat switched to %s after a Gemini sign-in change answers from its transcript, and switches back",
    async (model) => {
      const scratch = mkdtempSync(join(tmpdir(), "omb-agy-signature-"));
      const dump = join(scratch, "dump.json");
      const accountFile = join(scratch, "account");
      writeFileSync(accountFile, "vertex-project");
      process.env.FAKE_AGY_CONVERSATIONS_DIR = join(scratch, "conversations");
      process.env.FAKE_AGY_ACCOUNT_FILE = accountFile;
      process.env.FAKE_AGY_DUMP = dump;
      const threadId = `t-signature-${model}`;
      const turn = async (input: Omit<Parameters<typeof instance.adapter.sendTurn>[0], "threadId">) => {
        const from = recorder.events.length;
        const { turnId } = await instance.adapter.sendTurn({ threadId, ...input });
        await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId && recorder.events.indexOf(event) >= from);
        const events = recorder.events.slice(from);
        const sessions = events.filter((event) => event.type === "session.started") as Array<{ sessionId: string | null }>;
        return { events, cursor: sessions.at(-1)?.sessionId ?? undefined, argv: JSON.parse(readFileSync(dump, "utf8")).argv as string[], prompt: JSON.parse(readFileSync(dump, "utf8")).prompt as string };
      };
      try {
        await create();
        const earlier = await turn({ text: "my favorite loop is enumerate", model: "gemini-3.8-flash-low" });
        expect(earlier.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });

        writeFileSync(accountFile, "consumer-account");
        const fallback = "Earlier in this chat:\nUser: my favorite loop is enumerate\n\nhi neon";
        const switched = await turn({ text: "hi neon", model, resumeCursor: earlier.cursor, resumeFallback: { text: fallback } });
        expect(switched.events.filter((event) => event.type === "runtime.error")).toEqual([]);
        expect(switched.events.some((event) => event.type === "turn.retrying" && event.reason === "resume_cursor")).toBe(true);
        expect(switched.events.filter((event) => event.type === "turn.completed")).toHaveLength(1);
        expect(switched.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
        expect(switched.events.find((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toMatchObject({ text: "done from fake agy" });
        // a new conversation under the current sign-in, holding the earlier talk
        expect(switched.cursor).not.toBe(earlier.cursor);
        expect(switched.argv).not.toContain("--conversation");
        expect(switched.argv[switched.argv.indexOf("--model") + 1]).toBe(model);
        expect(switched.prompt).toBe(fallback);

        const back = await turn({ text: "back on flash", model: "gemini-3.8-flash-low", resumeCursor: switched.cursor, resumeFallback: { text: "unused" } });
        expect(back.events.some((event) => event.type === "turn.retrying")).toBe(false);
        expect(back.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
        expect(back.argv[back.argv.indexOf("--conversation") + 1]).toBe(switched.cursor);
        expect(back.prompt).toBe("back on flash");
      } finally {
        delete process.env.FAKE_AGY_CONVERSATIONS_DIR;
        delete process.env.FAKE_AGY_ACCOUNT_FILE;
        delete process.env.FAKE_AGY_DUMP;
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  );

  it("switching Gemini models inside one sign-in keeps the same conversation", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-agy-same-account-"));
    const dump = join(scratch, "dump.json");
    process.env.FAKE_AGY_CONVERSATIONS_DIR = join(scratch, "conversations");
    process.env.FAKE_AGY_DUMP = dump;
    try {
      await create();
      await instance.adapter.sendTurn({ threadId: "t-same-account", text: "one", model: "gemini-4-hydrogen-low" });
      const first = await recorder.until((event) => event.type === "session.started") as { sessionId: string };
      await recorder.until((event) => event.type === "turn.completed");
      const from = recorder.events.length;
      const { turnId } = await instance.adapter.sendTurn({
        threadId: "t-same-account",
        text: "two",
        model: "gemini-4-neon-low",
        resumeCursor: first.sessionId,
        resumeFallback: { text: "unused" },
      });
      await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId && recorder.events.indexOf(event) >= from);
      const events = recorder.events.slice(from);
      expect(events.some((event) => event.type === "turn.retrying")).toBe(false);
      expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
      const argv = JSON.parse(readFileSync(dump, "utf8")).argv as string[];
      expect(argv[argv.indexOf("--conversation") + 1]).toBe(first.sessionId);
    } finally {
      delete process.env.FAKE_AGY_CONVERSATIONS_DIR;
      delete process.env.FAKE_AGY_DUMP;
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("turns off agy's self-updater on Windows so it cannot open a console", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-agy-updater-"));
    const dump = join(scratch, "dump.json");
    process.env.FAKE_AGY_DUMP = dump;
    try {
      await create();
      await instance.adapter.sendTurn({ threadId: "t-updater", text: "hi" });
      await recorder.until((event) => event.type === "turn.completed");
      const { env } = JSON.parse(readFileSync(dump, "utf8"));
      expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe(process.platform === "win32" ? "true" : undefined);
    } finally {
      delete process.env.FAKE_AGY_DUMP;
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it.each(["write EOF", "write EPIPE", "child error", "cancelled setup"])("keeps Stop quiet during prompt delivery (%s)", async (message) => {
    await create();
    const spawnCli = procs.spawnCli;
    let failWrite!: (error: Error) => void;
    let child!: ReturnType<typeof spawnCli>;
    const spawn = vi.spyOn(procs, "spawnCli").mockImplementationOnce((...args) => {
      child = spawnCli(...args);
      vi.spyOn(child.stdin, "write").mockImplementationOnce((_line, callback) => {
        if (typeof callback === "function") failWrite = callback;
        return true;
      });
      return child;
    });
    try {
      await instance.adapter.sendTurn({ threadId: "t-write", text: "hi", canContinue: () => message !== "cancelled setup" });
      const closed = new Promise((resolve) => child.once("close", resolve));
      if (message !== "cancelled setup") {
        await instance.adapter.interruptTurn("t-write");
        if (message === "child error") child.emit("error", new Error("write EPIPE"));
        failWrite(new Error(message));
      }
      await closed;
      expect(recorder.events.filter((event) => event.type === "runtime.error")).toEqual([]);
      expect(recorder.events.filter((event) => event.type === "turn.completed")).toMatchObject([{ ok: false, stopReason: "interrupted" }]);
    } finally {
      spawn.mockRestore();
    }
  });

  it("lets an active checkpoint finish through Send now", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-agy-checkpoint-"));
    const release = join(scratch, "release");
    process.env.FAKE_AGY_HOLD_FILE = release;
    process.env.FAKE_AGY_BEFORE_HOLD = JSON.stringify([
      { event: "step_update", step_update: { step_type: "checkpoint", state: "ACTIVE" } },
      { event: "step_update", step_update: { step_type: "system_message" } },
    ]);
    try {
      await create();
      await instance.adapter.sendTurn({ threadId: "checkpoint", text: "hi" });
      await recorder.until(event => event.type === "turn.stage");
      await instance.adapter.interruptTurn("checkpoint", undefined, "sendNow");
      writeFileSync(release, "");
      expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: true });
    } finally {
      delete process.env.FAKE_AGY_HOLD_FILE;
      delete process.env.FAKE_AGY_BEFORE_HOLD;
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("reports a user Stop mid-turn as interrupted, not a crash", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-agy-stop-"));
    const ready = join(scratch, "ready");
    process.env.FAKE_AGY_DELAY_MS = "10000";
    process.env.FAKE_AGY_READY_FILE = ready;
    try {
      await create();
      await instance.adapter.sendTurn({ threadId: "t-stop", text: "hi" });
      await expect.poll(() => existsSync(ready), { timeout: 3_000 }).toBe(true);
      await instance.adapter.interruptTurn("t-stop");
      await recorder.until((event) => event.type === "turn.completed");

      expect(recorder.events.some((event) => event.type === "runtime.error")).toBe(false);
      expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "interrupted" });
      expect(instance.adapter.hasSession("t-stop")).toBe(false);
    } finally {
      delete process.env.FAKE_AGY_DELAY_MS;
      delete process.env.FAKE_AGY_READY_FILE;
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("respondToRequest resolves `unavailable` — no interactive permission channel, so the caller denies", async () => {
    await create();
    await expect(instance.adapter.respondToRequest("t-happy", "req-1", { behavior: "allow" })).resolves.toBe("unavailable");
  });

  it.each([
    ["signed-out run", AGY_SIGNED_OUT],
    ["expired sign-in", AGY_EXPIRED],
  ])("shows agy's %s as signed out on every check, though a sign-in is still saved, until agy signs in again", async (label, error) => {
    // The real run is its result line alone; the expired line ends a turn that started.
    if (error === AGY_SIGNED_OUT) process.env.FAKE_AGY_REPLAY = JSON.stringify([JSON.parse(AGY_SIGNED_OUT_RUN.stdout)]);
    else process.env.FAKE_AGY_RESULT_ERROR = error;
    vi.mocked(auth.antigravitySignIn).mockImplementation((_probe, unprobed, signedInAt) => createSignIn(async () => true, unprobed, signedInAt));
    try {
      await create();
      expect((await instance.snapshot()).authenticated).toBe(true);
      await instance.adapter.sendTurn({ threadId: `t-agy-error-${label}`, text: "hi" });
      await recorder.until((event) => event.type === "turn.completed");

      expect(recorder.events.filter((event) => event.type === "runtime.error")).toEqual([
        expect.objectContaining({ type: "runtime.error", message: error, signIn: true }),
      ]);
      expect(recorder.events.some((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toBe(false);
      expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "no_final_text" });
      for (const check of [undefined, { refresh: true }, { rescan: true }]) {
        const shown = await instance.snapshot(check);
        expect([shown.authenticated, shown.account]).toEqual([false, undefined]);
      }
      agyLog(AGY_SIGNED_IN);
      expect(await instance.snapshot({ refresh: true })).toMatchObject({ authenticated: true, account: "ed@example.com" });
    } finally {
      delete process.env.FAKE_AGY_REPLAY;
      delete process.env.FAKE_AGY_RESULT_ERROR;
      removeTestData(AGY_LOGS);
    }
  });

  it("shows signed in again once a turn goes through or a sign-in finishes", async () => {
    process.env.FAKE_AGY_RESULT_ERROR = AGY_SIGNED_OUT;
    try {
      await create();
      const failed = async (threadId: string) => {
        await instance.adapter.sendTurn({ threadId, text: "hi" });
        await recorder.until((event) => event.type === "turn.completed" && event.threadId === threadId);
        expect((await instance.snapshot({ refresh: true })).authenticated).toBe(false);
      };
      await failed("t-refused");
      delete process.env.FAKE_AGY_RESULT_ERROR;
      await instance.adapter.sendTurn({ threadId: "t-retried", text: "hi" });
      await recorder.until((event) => event.type === "turn.completed" && event.threadId === "t-retried");
      expect((await instance.snapshot({ refresh: true })).authenticated).toBe(true);

      process.env.FAKE_AGY_RESULT_ERROR = AGY_SIGNED_OUT;
      await failed("t-refused-again");
      const ended = await instance.signingIn!();
      ended(false);
      expect((await instance.snapshot({ refresh: true })).authenticated).toBe(false);
      (await instance.signingIn!())(true);
      expect((await instance.snapshot({ refresh: true })).authenticated).toBe(true);
    } finally {
      delete process.env.FAKE_AGY_RESULT_ERROR;
    }
  });

  it.each([
    ["not eligible", AGY_NOT_ELIGIBLE],
    ["needing verification", AGY_VERIFY],
    ["on a project with the API off", AGY_API_DISABLED],
  ])("shows an account %s in agy's own words, never as a sign-in, and keeps it signed in", async (_label, error) => {
    process.env.FAKE_AGY_RESULT_ERROR = error;
    try {
      await create();
      await instance.adapter.sendTurn({ threadId: "t-agy-refused", text: "hi" });
      await recorder.until((event) => event.type === "turn.completed");

      const errors = recorder.events.filter((event) => event.type === "runtime.error");
      expect(errors).toEqual([expect.objectContaining({ type: "runtime.error", message: error, accountRefused: true })]);
      expect(errors[0] && "signIn" in errors[0] ? errors[0].signIn : undefined).toBeUndefined();
      expect(recorder.events.some((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toBe(false);
      expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "no_final_text" });
      expect((await instance.snapshot({ refresh: true })).authenticated).toBe(true);
    } finally {
      delete process.env.FAKE_AGY_RESULT_ERROR;
    }
  });

  it("reports a non-account ERROR without signIn", async () => {
    process.env.FAKE_AGY_RESULT_ERROR = "500 internal server error";
    try {
      await create();
      await instance.adapter.sendTurn({ threadId: "t-agy-rate", text: "hi" });
      await recorder.until((event) => event.type === "turn.completed");

      const err = recorder.events.find((event) => event.type === "runtime.error");
      expect(recorder.events.filter((event) => event.type === "runtime.error")).toHaveLength(1);
      expect(err).toMatchObject({ type: "runtime.error", message: "500 internal server error" });
      expect(err && "signIn" in err ? err.signIn : undefined).toBeUndefined();
      expect(recorder.events.some((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toBe(false);
    } finally {
      delete process.env.FAKE_AGY_RESULT_ERROR;
    }
  });

  it.each([
    ["You have exhausted your quota on this model.", true],
    ["You've reached your quota limit. Resets in 3 hours.", true],
    ["You've reached your Gemini 3.1 Pro quota limit.", true],
    ["Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 90h50m44s.", true],
    ["Quota exceeded for quota metric 'Generate requests'.", undefined],
    ["500 internal server error", undefined],
  ])("reports a used-up plan only in agy's own words: %s", async (error, planSpent) => {
    process.env.FAKE_AGY_RESULT_ERROR = error;
    try {
      await create();
      await instance.adapter.sendTurn({ threadId: "t-agy-plan", text: "hi" });
      await recorder.until((event) => event.type === "turn.completed");
      expect(recorder.events.flatMap((event) => event.type === "runtime.error" ? [[event.message, event.planSpent, Boolean(event.usageLimit)]] : [])).toEqual([[error, planSpent, planSpent === true]]);
    } finally {
      delete process.env.FAKE_AGY_RESULT_ERROR;
    }
  });

  it("shows only the reply when a retried 429 comes with a real response", async () => {
    process.env.FAKE_AGY_RESULT_ERROR = AGY_RETRIED_429;
    process.env.FAKE_AGY_RESULT_RESPONSE = "done from fake agy";
    try {
      await create();
      await instance.adapter.sendTurn({ threadId: "t-agy-retried-429", text: "hi" });
      await recorder.until((event) => event.type === "turn.completed");

      expect(recorder.events.some((event) => event.type === "runtime.error")).toBe(false);
      expect(recorder.events.some((event) => event.type === "content.delta")).toBe(true);
      expect(recorder.events.find((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toMatchObject({
        text: "done from fake agy",
      });
      expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true, stopReason: "recovered_transient_error" });
    } finally {
      delete process.env.FAKE_AGY_RESULT_ERROR;
      delete process.env.FAKE_AGY_RESULT_RESPONSE;
    }
  });

  it("shows only the reply when a retried stream timeout comes with a real response", async () => {
    process.env.FAKE_AGY_RESULT_ERROR = AGY_RETRIED_TIMEOUT;
    process.env.FAKE_AGY_RESULT_RESPONSE = "done from fake agy";
    try {
      await create();
      await instance.adapter.sendTurn({ threadId: "t-agy-retried-timeout", text: "hi" });
      await recorder.until((event) => event.type === "turn.completed");

      expect(recorder.events.some((event) => event.type === "runtime.error")).toBe(false);
      expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true, stopReason: "recovered_transient_error" });
    } finally {
      delete process.env.FAKE_AGY_RESULT_ERROR;
      delete process.env.FAKE_AGY_RESULT_RESPONSE;
    }
  });

  describe("busy resume", () => {
    let scratch: string;
    let busy: string;
    let dump: string;
    const count = (type: string) => recorder.events.filter((event) => event.type === type).length;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      scratch = mkdtempSync(join(tmpdir(), "omb-agy-busy-"));
      busy = join(scratch, "busy");
      dump = join(scratch, "dump.json");
      writeFileSync(busy, AGY_RETRIED_429);
      process.env.FAKE_AGY_RESULT_ERROR_FILE = busy;
      process.env.FAKE_AGY_DUMP = dump;
      process.env.FAKE_AGY_LAST_STEP_TYPE = "error_message";
    });

    afterEach(() => {
      vi.useRealTimers();
      delete process.env.FAKE_AGY_RESULT_ERROR_FILE;
      delete process.env.FAKE_AGY_DUMP;
      delete process.env.FAKE_AGY_RESULT_RESPONSE;
      delete process.env.FAKE_AGY_LAST_STEP_TYPE;
      delete process.env.FAKE_AGY_LAST_STEP_STATE;
      rmSync(scratch, { recursive: true, force: true });
    });

    it.each(["success", "busy retry", "failure"])("resumes with a spilled system after %s", async (outcome) => {
      if (outcome === "success") rmSync(busy);
      if (outcome === "failure") writeFileSync(busy, "invalid request");
      const turn = { threadId: "t-spilled-system", system: outcome + "한".repeat(70_000), hosted: true as const };
      const makeDir = vi.spyOn(promptFiles, "makePromptDir");
      try {
        await create();
        const first = await instance.adapter.sendTurn({ ...turn, text: "one" });
        if (outcome === "busy retry") {
          await recorder.until((event) => event.type === "turn.retrying");
          rmSync(busy);
          await vi.advanceTimersByTimeAsync(30_000);
        }
        const completed = (turnId: string) => recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
        expect(await completed(first.turnId)).toMatchObject({ ok: outcome !== "failure" });
        expect(makeDir).toHaveBeenCalledTimes(1);
        expect(existsSync(makeDir.mock.results[0]!.value)).toBe(false);
        if (outcome === "failure") rmSync(busy);
        const second = await instance.adapter.sendTurn({ ...turn, text: "two", resumeCursor: "conv-fake-123" });
        expect(await completed(second.turnId)).toMatchObject({ ok: true });
        const { prompt, argv } = JSON.parse(readFileSync(dump, "utf8")) as { prompt: string; argv: string[] };
        const resend = outcome === "failure";
        expect(makeDir).toHaveBeenCalledTimes(resend ? 2 : 1);
        expect(argv.filter(arg => arg === "--add-dir")).toHaveLength(resend ? 2 : 1);
        if (resend) expect(prompt).toContain("system.txt");
        else expect(prompt).toBe("two");
      } finally {
        makeDir.mockRestore();
      }
    });

    it("keeps the private overflow through a busy resume", async () => {
      await create();
      await instance.adapter.sendTurn({ threadId: "t-busy-overflow", text: "한".repeat(70_000) });
      await recorder.until((event) => event.type === "turn.retrying");
      const { argv } = JSON.parse(readFileSync(dump, "utf8"));
      const dir = argv[argv.lastIndexOf("--add-dir") + 1];
      expect(existsSync(join(dir, "prefix.txt"))).toBe(true);
      rmSync(busy);
      await vi.advanceTimersByTimeAsync(30_000);
      await recorder.until((event) => event.type === "turn.completed");
      expect(JSON.parse(readFileSync(dump, "utf8")).argv).toContain(dir);
      expect(existsSync(dir)).toBe(false);
    });

    it("resumes the same conversation with continue 30s after a busy 429", async () => {
      await create();
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-busy-resume", text: "hi" });
      expect(await recorder.until((event) => event.type === "turn.retrying")).toMatchObject({
        turnId,
        attempt: 1,
        delayMs: 30_000,
        reason: "rate_limited",
      });
      expect(count("runtime.error")).toBe(0);
      expect(count("turn.completed")).toBe(0);
      expect(instance.adapter.hasSession("t-busy-resume")).toBe(true);

      rmSync(busy);
      await vi.advanceTimersByTimeAsync(29_000);
      expect(count("session.started")).toBe(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ turnId, ok: true });

      const invocation = JSON.parse(readFileSync(dump, "utf8"));
      expect(invocation.prompt).toBe("continue");
      expect(invocation.argv).toEqual(expect.arrayContaining(["--conversation", "conv-fake-123"]));
      expect(count("turn.completed")).toBe(1);
      expect(recorder.events.find((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toMatchObject({
        text: "done from fake agy",
      });
      const usage = { input: 210, output: 40, cachedInput: 10 };
      expect(recorder.events.filter((event) => event.type === "thread.token-usage.updated").at(-1)).toMatchObject(usage);
      expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", usage });
    });

    it.each([
      ["the exact Resource exhausted error", AGY_RESOURCE_EXHAUSTED],
      ["RESOURCE_EXHAUSTED", AGY_RETRIED_429],
      ["429", "429"],
      ["503", "503"],
      ["try again later", "503: Please try again later."],
    ])("resumes after an ERROR preamble with %s", async (_label, error) => {
      writeFileSync(busy, error);
      process.env.FAKE_AGY_RESULT_RESPONSE = AGY_PREAMBLE;
      await create();
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-busy-preamble", text: "hi" });
      expect(await recorder.until((event) => event.type === "turn.retrying" || event.type === "turn.completed")).toMatchObject({
        type: "turn.retrying", turnId, attempt: 1, delayMs: 30_000,
      });
      expect(count("turn.completed")).toBe(0);
      expect(count("runtime.error")).toBe(0);
      expect(recorder.events.filter((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toEqual([
        expect.objectContaining({ text: AGY_PREAMBLE }),
      ]);

      rmSync(busy);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(count("session.started")).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ turnId, ok: true });
      const invocation = JSON.parse(readFileSync(dump, "utf8"));
      expect(invocation.prompt).toBe("continue");
      expect(invocation.argv).toEqual(expect.arrayContaining(["--conversation", "conv-fake-123"]));
      expect(count("turn.completed")).toBe(1);
      expect(recorder.events.filter((event) => event.type === "thread.token-usage.updated").at(-1)).toMatchObject({ input: 210, output: 40 });
    });

    it.each([
      ["tool", "DONE"],
      ["tool", "ACTIVE"],
      ["agent_response", "ACTIVE"],
    ])("resumes an ERROR 429 preamble after a last step of %s %s", async (type, state) => {
      writeFileSync(busy, AGY_RESOURCE_EXHAUSTED);
      process.env.FAKE_AGY_RESULT_RESPONSE = AGY_PREAMBLE;
      process.env.FAKE_AGY_LAST_STEP_TYPE = type;
      process.env.FAKE_AGY_LAST_STEP_STATE = state;
      await create();
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-last-step-preamble", text: "hi" });
      expect(await recorder.until((event) => event.type === "turn.retrying" || event.type === "turn.completed")).toMatchObject({
        type: "turn.retrying", turnId, attempt: 1, delayMs: 30_000,
      });
      expect(count("turn.completed")).toBe(0);
      expect(count("runtime.error")).toBe(0);

      rmSync(busy);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ turnId, ok: true });
      expect(JSON.parse(readFileSync(dump, "utf8")).argv).toEqual(expect.arrayContaining(["--conversation", "conv-fake-123"]));
      expect(recorder.events.filter((event) => event.type === "content.delta").map((event) => event.delta)).toEqual([AGY_PREAMBLE, "done from fake agy"]);
      expect(count("turn.completed")).toBe(1);
    });

    it("shows the ERROR preamble once across all busy resumes", async () => {
      writeFileSync(busy, AGY_RESOURCE_EXHAUSTED);
      process.env.FAKE_AGY_RESULT_RESPONSE = AGY_PREAMBLE;
      await create();
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-preamble-once", text: "hi" });
      for (const [attempt, delayMs] of [[1, 30_000], [2, 60_000], [3, 120_000]]) {
        expect(await recorder.until((event) => event.type === "turn.retrying" && event.attempt === attempt || event.type === "turn.completed")).toMatchObject({
          type: "turn.retrying", attempt, delayMs,
        });
        expect(recorder.events.filter((event) => event.type === "content.delta" && event.delta === AGY_PREAMBLE)).toHaveLength(1);
        expect(recorder.events.filter((event) => event.type === "item.completed" && event.itemType === "assistant_text" && event.text === AGY_PREAMBLE)).toHaveLength(1);
        if (attempt === 3) rmSync(busy);
        await vi.advanceTimersByTimeAsync(delayMs);
      }
      expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ turnId, ok: true });
      expect(recorder.events.filter((event) => event.type === "turn.retrying").map((event) => event.delayMs)).toEqual([30_000, 60_000, 120_000]);
      expect(recorder.events.filter((event) => event.type === "content.delta").map((event) => event.delta)).toEqual([AGY_PREAMBLE, "done from fake agy"]);
      expect(recorder.events.filter((event) => event.type === "item.completed" && event.itemType === "assistant_text").map((event) => event.text)).toEqual([AGY_PREAMBLE, "done from fake agy"]);
      expect(count("turn.completed")).toBe(1);
      expect(count("runtime.error")).toBe(0);
      expect(recorder.events.every((event) => event.turnId === turnId)).toBe(true);
      expect(recorder.events.filter((event) => event.type === "thread.token-usage.updated").at(-1)).toMatchObject({ input: 420, output: 80 });
    });

    it("streams the ERROR preamble once across all busy resumes", async () => {
      writeFileSync(busy, AGY_RESOURCE_EXHAUSTED);
      process.env.FAKE_AGY_RESULT_RESPONSE = AGY_PREAMBLE;
      process.env.FAKE_AGY_STREAM = "1";
      try {
        await create();
        const { turnId } = await instance.adapter.sendTurn({ threadId: "t-streamed-preamble-once", text: "hi" });
        for (const [attempt, delayMs] of [[1, 30_000], [2, 60_000], [3, 120_000]]) {
          expect(await recorder.until((event) => event.type === "turn.retrying" && event.attempt === attempt || event.type === "turn.completed")).toMatchObject({
            type: "turn.retrying", attempt, delayMs,
          });
          if (attempt === 3) rmSync(busy);
          await vi.advanceTimersByTimeAsync(delayMs);
        }
        expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ turnId, ok: true });
        const half = (text: string) => [text.slice(0, Math.ceil(text.length / 2)), text.slice(Math.ceil(text.length / 2))];
        expect(recorder.events.filter((event) => event.type === "content.delta").map((event) => event.delta)).toEqual([...half(AGY_PREAMBLE), ...half("done from fake agy")]);
        expect(recorder.events.filter((event) => event.type === "item.completed" && event.itemType === "assistant_text").map((event) => event.text)).toEqual([AGY_PREAMBLE, "done from fake agy"]);
      } finally {
        delete process.env.FAKE_AGY_STREAM;
      }
    });

    it("never resumes or recovers a quota ERROR with a preamble", async () => {
      const error = `${AGY_RESOURCE_EXHAUSTED} Quota exceeded for quota metric 'Generate requests'.`;
      writeFileSync(busy, error);
      process.env.FAKE_AGY_RESULT_RESPONSE = AGY_PREAMBLE;
      await create();
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-quota-preamble", text: "hi" });
      expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ turnId, ok: false, stopReason: "ERROR" });
      expect(count("turn.retrying")).toBe(0);
      expect(recorder.events.filter((event) => event.type === "runtime.error")).toEqual([
        expect.objectContaining({ message: error }),
      ]);
      expect(recorder.events.filter((event) => event.type === "content.delta").map((event) => event.delta)).toEqual([AGY_PREAMBLE]);
      await vi.advanceTimersByTimeAsync(210_000);
      expect(count("session.started")).toBe(1);
      expect(count("turn.completed")).toBe(1);
    });

    it("stops after 3 tries with the original error and a try-another-model line", async () => {
      writeFileSync(busy, AGY_RESOURCE_EXHAUSTED);
      process.env.FAKE_AGY_RESULT_RESPONSE = AGY_PREAMBLE;
      await create();
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-busy-give-up", text: "hi" });
      for (const [attempt, delayMs] of [[1, 30_000], [2, 60_000], [3, 120_000]]) {
        await recorder.until((event) => event.type === "turn.retrying" && event.attempt === attempt);
        await vi.advanceTimersByTimeAsync(delayMs);
      }
      expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({
        turnId,
        ok: false,
        stopReason: "ERROR",
      });

      expect(recorder.events.filter((event) => event.type === "turn.retrying").map((event) => event.delayMs)).toEqual([30_000, 60_000, 120_000]);
      expect(count("session.started")).toBe(4);
      expect(recorder.events.filter((event) => event.type === "runtime.error").map((event) => event.message)).toEqual([
        AGY_RESOURCE_EXHAUSTED,
        "Gemini is still busy after 3 tries. Try another model.",
      ]);
      expect(recorder.events.every((event) => event.turnId === turnId)).toBe(true);
      expect(count("turn.completed")).toBe(1);
      expect(recorder.events.filter((event) => event.type === "content.delta").map((event) => event.delta)).toEqual([AGY_PREAMBLE]);
      expect(recorder.events.filter((event) => event.type === "item.completed" && event.itemType === "assistant_text").map((event) => event.text)).toEqual([AGY_PREAMBLE]);
    });

    it("cancels the pending resume at once and runs the next message normally", async () => {
      await create();
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-busy-cancel", text: "hi" });
      await recorder.until((event) => event.type === "turn.retrying");
      await instance.adapter.interruptTurn("t-busy-cancel");
      expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({
        turnId,
        ok: false,
        stopReason: "interrupted",
      });
      expect(instance.adapter.hasSession("t-busy-cancel")).toBe(false);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(count("session.started")).toBe(1);

      rmSync(busy);
      const next = await instance.adapter.sendTurn({ threadId: "t-busy-cancel", text: "do this instead", resumeCursor: "conv-fake-123" });
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === next.turnId)).toMatchObject({ ok: true });
      expect(JSON.parse(readFileSync(dump, "utf8")).prompt).toBe("do this instead");
      expect(count("turn.retrying")).toBe(1);
    });

    it("drops a pending resume on dispose, never doubling it on restart", async () => {
      await create();
      await instance.adapter.sendTurn({ threadId: "t-busy-restart", text: "hi" });
      await recorder.until((event) => event.type === "turn.retrying");
      await instance.dispose();
      rmSync(dump);

      await create();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(existsSync(dump)).toBe(false);
      expect(recorder.events).toEqual([]);
      expect(instance.adapter.hasSession("t-busy-restart")).toBe(false);
    });

    it.each([
      ["a busy 429", AGY_RETRIED_429, "", true],
      ["a rate-limit 429", "429 rate limit exceeded; try again later", "", true],
      ["a busy 503", "API error (attempt 3): UNAVAILABLE (code 503): The service is currently unavailable. Please try again later.", "", true],
      ["a busy 429 with a preamble", AGY_RETRIED_429, AGY_PREAMBLE, true],
      ["a quota 429", "API error (attempt 3): RESOURCE_EXHAUSTED (code 429): Quota exceeded for quota metric 'Generate requests'.", AGY_PREAMBLE, false],
      ["a weekly limit", "RESOURCE_EXHAUSTED: You have reached your weekly limit. Upgrade your plan or try again later.", AGY_PREAMBLE, false],
      ["a billing message", "RESOURCE_EXHAUSTED (code 429): billing account required. Please try again later.", AGY_PREAMBLE, false],
      ["an auth failure", AGY_AUTH_FAILED, AGY_PREAMBLE, false],
      ["a disabled API", "Agent Platform API has not been used in project my-project-429 before or it is disabled.", AGY_PREAMBLE, false],
      ["an invalid request", "API error (attempt 1): INVALID_ARGUMENT (code 400): invalid request. Please try again later.", AGY_PREAMBLE, false],
    ])("resumes only provider-busy failures: %s", async (_label, error, response, resumes) => {
      writeFileSync(busy, error);
      if (response) process.env.FAKE_AGY_RESULT_RESPONSE = response;
      try {
        await create();
        await instance.adapter.sendTurn({ threadId: "t-busy-boundary", text: "hi" });
        await recorder.until((event) => event.type === "turn.retrying" || event.type === "turn.completed");
        expect(count("turn.retrying")).toBe(resumes ? 1 : 0);
        expect(count("turn.completed")).toBe(resumes ? 0 : 1);
        if (!resumes) expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false });
      } finally {
        delete process.env.FAKE_AGY_RESULT_RESPONSE;
      }
    });
  });

  it("still surfaces an account error when the reply came through", async () => {
    process.env.FAKE_AGY_RESULT_ERROR = AGY_AUTH_FAILED;
    process.env.FAKE_AGY_RESULT_RESPONSE = "done from fake agy";
    try {
      await create();
      await instance.adapter.sendTurn({ threadId: "t-agy-auth-with-reply", text: "hi" });
      await recorder.until((event) => event.type === "turn.completed");

      expect(recorder.events.filter((event) => event.type === "runtime.error")).toEqual([
        expect.objectContaining({ type: "runtime.error", message: AGY_AUTH_FAILED, signIn: true }),
      ]);
      expect(recorder.events.find((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toMatchObject({
        text: "done from fake agy",
      });
      expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "ERROR" });
    } finally {
      delete process.env.FAKE_AGY_RESULT_ERROR;
      delete process.env.FAKE_AGY_RESULT_RESPONSE;
    }
  });

  it("shows only the reply when a 503 comes with a real response", async () => {
    process.env.FAKE_AGY_RESULT_ERROR = "API error (attempt 2): UNAVAILABLE (code 503): The service is currently unavailable.";
    process.env.FAKE_AGY_RESULT_RESPONSE = "done from fake agy";
    try {
      await create();
      await instance.adapter.sendTurn({ threadId: "t-agy-503-with-reply", text: "hi" });
      await recorder.until((event) => event.type === "turn.completed");

      expect(recorder.events.some((event) => event.type === "runtime.error")).toBe(false);
      expect(recorder.events.find((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toMatchObject({
        text: "done from fake agy",
      });
      expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true, stopReason: "recovered_transient_error" });
    } finally {
      delete process.env.FAKE_AGY_RESULT_ERROR;
      delete process.env.FAKE_AGY_RESULT_RESPONSE;
    }
  });
});

describe("Antigravity system text once per conversation (fake CLI)", () => {
  const persona = "You are Testy.";
  const CONV = "conv-fake-123";
  const instances: ProviderInstance[] = [];
  const recorders: EventRecorder[] = [];
  let scratch: string;

  /** An instance whose fake writes each turn's invocation to its own dump. */
  const start = async (environment: Record<string, string> = {}) => {
    const dump = join(scratch, `dump-${instances.length}.json`);
    const instance = await AntigravityDriver.create({
      instanceId: "agy-system",
      displayName: "Antigravity System",
      environment: { FAKE_AGY_DUMP: dump, ...environment },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    instances.push(instance);
    const recorder = recordEvents(instance.adapter);
    recorders.push(recorder);
    /** One turn; returns the prompt agy read from stdin. */
    return async (input: Parameters<ProviderInstance["adapter"]["sendTurn"]>[0]) => {
      const { turnId } = await instance.adapter.sendTurn(input);
      expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: true });
      return JSON.parse(readFileSync(dump, "utf8")).prompt as string;
    };
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "omb-agy-system-"));
  });

  afterEach(async () => {
    for (const recorder of recorders.splice(0)) recorder.stop();
    for (const instance of instances.splice(0)) await instance.dispose();
    rmSync(scratch, { recursive: true, force: true });
  });

  it("sends it on a new conversation and not again to the resumed one", async () => {
    const turn = await start();
    expect(await turn({ threadId: "t-once", text: "one", system: persona })).toBe(`${persona}\n\none`);
    expect(await turn({ threadId: "t-once", text: "two", system: persona, resumeCursor: CONV })).toBe("two");
  });

  it("re-sends a changed system once", async () => {
    const turn = await start();
    await turn({ threadId: "t-changed", text: "one", system: persona });
    const changed = `${persona} Memory: likes tea.`;
    expect(await turn({ threadId: "t-changed", text: "two", system: changed, resumeCursor: CONV })).toBe(`${changed}\n\ntwo`);
    expect(await turn({ threadId: "t-changed", text: "three", system: changed, resumeCursor: CONV })).toBe("three");
  });

  it("sends only the memory change while retaining every new fact", async () => {
    const turn = await start();
    const rules = `${persona}\n${"Keep every approval and tool rule. ".repeat(160)}`;
    const before = `${rules}\nYour memory (MEMORY.md):\nOwner: Mina.\nBudget: 500 dollars.\nCrate: BLUE-19.`;
    const after = `${rules}\nYour memory (MEMORY.md):\nOwner: Mina.\nBudget: 740 dollars.\nCrate: BLUE-19.`;
    await turn({ threadId: "t-memory-diff", text: "one", system: before });
    const prompt = await turn({ threadId: "t-memory-diff", text: "two", system: after, resumeCursor: CONV });
    expect(prompt).toContain("<system-reminder>");
    expect(prompt).toContain("[Removed:]\nBudget: 500 dollars.");
    expect(prompt).toContain("[Added:]\nBudget: 740 dollars.");
    expect(prompt).not.toContain(rules);
    expect(before + prompt).toContain("Owner: Mina.");
    expect(before + prompt).toContain("Crate: BLUE-19.");
    expect(prompt.length).toBeLessThan(after.length / 2);
    expect(await turn({ threadId: "t-memory-diff", text: "three", system: after, resumeCursor: CONV })).toBe("three");
  });

  it("sends it with the fallback when the conversation cannot resume", async () => {
    const resumeFails = join(scratch, "resume-fails");
    const turn = await start({ FAKE_AGY_RESUME_FAIL_FILE: resumeFails });
    await turn({ threadId: "t-fallback", text: "one", system: persona });
    expect(await turn({ threadId: "t-fallback", text: "two", system: persona, resumeCursor: CONV })).toBe("two");
    // the relaunch starts a new conversation, which answers the same id again
    writeFileSync(resumeFails, "");
    const text = await turn({
      threadId: "t-fallback",
      text: "three",
      system: persona,
      resumeCursor: CONV,
      resumeFallback: { text: "durable summary\n\nthree", freshSystem: () => "current notes" },
    });
    expect(text).toBe("current notes\n\ndurable summary\n\nthree");
  });

  it("re-sends on the turn after an agy checkpoint", async () => {
    const checkpoint = join(scratch, "checkpoint");
    const turn = await start({ FAKE_AGY_CHECKPOINT_FILE: checkpoint });
    await turn({ threadId: "t-checkpoint", text: "one", system: persona });
    writeFileSync(checkpoint, "");
    expect(await turn({ threadId: "t-checkpoint", text: "two", system: persona, resumeCursor: CONV })).toBe("two");
    rmSync(checkpoint);
    expect(await turn({ threadId: "t-checkpoint", text: "three", system: persona, resumeCursor: CONV })).toBe(`${persona}\n\nthree`);
    expect(await turn({ threadId: "t-checkpoint", text: "four", system: persona, resumeCursor: CONV })).toBe("four");
  });

  it("does not re-send it after a restart into a conversation that holds it", async () => {
    await (await start())({ threadId: "t-restart", text: "one", system: persona });
    const restarted = await start();
    expect(await restarted({ threadId: "t-restart", text: "two", system: persona, resumeCursor: CONV })).toBe("two");
    const changed = `${persona} Memory: likes tea.`;
    expect(await (await start())({ threadId: "t-restart", text: "three", system: changed, resumeCursor: CONV })).toBe(`${changed}\n\nthree`);
  });

  it("re-sends it after a restart when the conversation checkpointed in its last turn", async () => {
    const checkpoint = join(scratch, "checkpoint-restart");
    await (await start())({ threadId: "t-restart-checkpoint", text: "one", system: persona });
    writeFileSync(checkpoint, "");
    await (await start({ FAKE_AGY_CHECKPOINT_FILE: checkpoint }))({ threadId: "t-restart-checkpoint", text: "two", system: persona, resumeCursor: CONV });
    rmSync(checkpoint);
    expect(await (await start())({ threadId: "t-restart-checkpoint", text: "three", system: persona, resumeCursor: CONV })).toBe(`${persona}\n\nthree`);
  });
});

describe("Antigravity snapshot", () => {
  it("marks an unsupported Linux authentication probe as complete", async () => {
    vi.mocked(auth.antigravitySignIn).mockImplementation(() => createSignIn(() => auth.probeAntigravitySignIn("linux")));
    const registry = new ProviderRegistry([AntigravityDriver]);
    try {
      await registry.load({ "agy-linux": { driver: "antigravityAgent", config: { cli: FAKE_CLI, fullAuto: false } } });
      const [{ snapshot }] = await registry.describe();
      expect(snapshot).toMatchObject({ state: "available", authChecked: true });
      expect(snapshot.authenticated).toBeUndefined();
    } finally { await registry.disposeAll(); }
  });

  it("reports available with the CLI version against the fake", async () => {
    chmodSync(FAKE_CLI, 0o755);
    const instance = await AntigravityDriver.create({
      instanceId: "agy-snap",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    const snap = await instance.snapshot();
    expect(snap.state).toBe("available");
    expect(snap.version).toBe("1.1.12");
    expect(snap.authenticated).toBe(true);
    await instance.dispose();
  });

  it("names the signed-in account from agy's logs and none once signed out", async () => {
    chmodSync(FAKE_CLI, 0o755);
    const home = mkdtempSync(join(tmpdir(), "omb-agy-account-"));
    try {
      mkdirSync(join(home, ".gemini", "antigravity-cli", "log"), { recursive: true });
      const log = join(home, ".gemini", "antigravity-cli", "log", "cli-20261119_100000.log");
      writeFileSync(log, "I1119 10:47:13.5 261 server_oauth.go:221] applyAuthResult: email=ed@example.com, authMethod=consumer, quotaProject=\n");
      let signedIn = true;
      vi.mocked(auth.antigravitySignIn).mockImplementation(() => createSignIn(async () => signedIn));
      const instance = await AntigravityDriver.create({
        instanceId: "agy-account", displayName: undefined, environment: { HOME: home, USERPROFILE: home }, enabled: true,
        config: { cli: FAKE_CLI, fullAuto: false },
      });
      expect((await instance.snapshot()).account).toBe("ed@example.com");
      signedIn = false;
      expect((await instance.snapshot({ refresh: true })).account).toBeUndefined();
      await instance.dispose();
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it("takes sign-in from agy's logs where the keyring cannot be probed", async () => {
    chmodSync(FAKE_CLI, 0o755);
    const home = mkdtempSync(join(tmpdir(), "omb-agy-unprobed-"));
    try {
      mkdirSync(join(home, ".gemini", "antigravity-cli", "log"), { recursive: true });
      const log = join(home, ".gemini", "antigravity-cli", "log", "cli-20261119_100000.log");
      vi.mocked(auth.antigravitySignIn).mockImplementation((_probe, unprobed) => createSignIn(async () => undefined, unprobed));
      const instance = await AntigravityDriver.create({
        instanceId: "agy-unprobed", displayName: undefined, environment: { HOME: home, USERPROFILE: home }, enabled: true,
        config: { cli: FAKE_CLI, fullAuto: false },
      });
      writeFileSync(log, "I1119 10:47:13.5 261 server_oauth.go:221] applyAuthResult: email=ed@example.com, authMethod=consumer, quotaProject=\n");
      expect(await instance.snapshot({ refresh: true })).toMatchObject({ authenticated: true, account: "ed@example.com" });
      appendFileSync(log, "I1119 10:47:15.2 727 auth_manager.go:315] Logging out current user\n");
      expect(await instance.snapshot({ refresh: true })).toMatchObject({ authenticated: false });
      await instance.dispose();
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it("signs agy out and back in through its ACP server, with no terminal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-agy-acp-"));
    const flag = join(dir, "signed-in");
    const fake = join(dir, "fake-agy.cjs");
    writeFileSync(flag, "");
    writeFileSync(fake, `
const fs = require("node:fs");
if (process.argv.includes("--version")) { console.log("1.5.12"); process.exit(0); }
if (process.argv.includes("--login")) { fs.writeFileSync(${JSON.stringify(flag)}, ""); process.exit(0); }
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (method === "logout") fs.rmSync(${JSON.stringify(flag)}, { force: true });
  if (method === "authenticate") fs.writeFileSync(${JSON.stringify(flag)}, "");
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: {} }) + "\\n");
});
`);
    vi.mocked(auth.antigravitySignIn).mockImplementation(() => createSignIn(async () => existsSync(flag)));
    const registry = new ProviderRegistry([AntigravityDriver]);
    try {
      await registry.load({ "agy-acp": { driver: "antigravityAgent", config: { cli: `"${process.execPath}" "${fake}"`, fullAuto: false } } });
      expect((await registry.get("agy-acp")!.snapshot()).authenticated).toBe(true);
      expect(await registry.signOut("agy-acp")).toBe(true);
      expect(existsSync(flag)).toBe(false);
      expect((await registry.get("agy-acp")!.snapshot({ refresh: true })).authenticated).toBe(false);
      await registry.startSignIn("agy-acp", false, "pc:");
      await registry.logins.wait("agy-acp");
      expect(registry.logins.state("agy-acp")).toBe("complete");
      expect((await registry.get("agy-acp")!.snapshot({ refresh: true })).authenticated).toBe(true);
    } finally {
      await registry.disposeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("updates an agy without ACP (1.3.0) so a signed-out Sign in completes, and Sign out works the same way", async () => {
    const noAcp = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/antigravity/acp-unsupported.json", import.meta.url), "utf8")).reply;
    const update = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/antigravity/update.json", import.meta.url), "utf8")).reply;
    const dir = mkdtempSync(join(tmpdir(), "omb-agy-old-"));
    const flag = join(dir, "signed-in");
    const updated = join(dir, "updated");
    const calls = join(dir, "calls.txt");
    const fake = join(dir, "fake-agy.cjs");
    writeFileSync(fake, `
const fs = require("node:fs");
const updated = fs.existsSync(${JSON.stringify(updated)});
if (process.argv.includes("--version")) { console.log(updated ? "1.5.14" : "1.3.0"); process.exit(0); }
fs.appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(" ") + "\\n");
if (process.argv.includes("update")) {
  fs.writeFileSync(${JSON.stringify(updated)}, "");
  process.stdout.write(${JSON.stringify(update.stdout)}, () => process.exit(${update.exitCode}));
} else if (!updated) process.stderr.write(${JSON.stringify(noAcp.stderr)}, () => process.exit(${noAcp.exitCode}));
else if (process.argv.includes("--login")) { fs.writeFileSync(${JSON.stringify(flag)}, ""); process.exit(0); }
else require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (method === "logout") fs.rmSync(${JSON.stringify(flag)}, { force: true });
  if (method === "authenticate") fs.writeFileSync(${JSON.stringify(flag)}, "");
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: {} }) + "\\n");
});
`);
    vi.mocked(auth.antigravitySignIn).mockImplementation(() => createSignIn(async () => existsSync(flag)));
    const registry = new ProviderRegistry([AntigravityDriver]);
    try {
      await registry.load({ "agy-old": { driver: "antigravityAgent", config: { cli: `"${process.execPath}" "${fake}"`, fullAuto: false } } });
      expect((await registry.get("agy-old")!.snapshot()).authenticated).toBe(false);
      await registry.startSignIn("agy-old", false, "pc:");
      await registry.logins.wait("agy-old");
      expect(registry.logins.state("agy-old")).toBe("complete");
      expect((await registry.get("agy-old")!.snapshot({ refresh: true })).authenticated).toBe(true);
      expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([loginCommand, "update", loginCommand]);

      rmSync(updated);
      writeFileSync(calls, "");
      expect(await registry.signOut("agy-old")).toBe(true);
      expect(existsSync(flag)).toBe(false);
      expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual(["acp", "update", "acp"]);
    } finally {
      await registry.disposeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(auth.ANTIGRAVITY_KEYRINGS)("signs an agy without ACP out offline by deleting only %s, and the Connections row reads signed out", async (name) => {
    const dir = mkdtempSync(join(tmpdir(), "omb-agy-offline-"));
    const calls = join(dir, "calls.txt");
    const fake = oldOfflineAgy(dir, calls);
    const keyring = fakeKeyring(dir, name);
    const registry = new ProviderRegistry([AntigravityDriver]);
    try {
      await registry.load({ "agy-old": { driver: "antigravityAgent", config: { cli: `"${process.execPath}" "${fake}"`, fullAuto: false } } });
      expect(Object.keys(registry.get("agy-old")!.loginConfig!().env)).not.toContain("OMB_AGY_KEYRING");
      expect((await registry.get("agy-old")!.snapshot()).authenticated).toBe(true);
      expect(await registry.signOut("agy-old")).toBe(true);
      expect(keyring.forget.mock.calls).toEqual([[name]]);
      expect(existsSync(keyring.entry)).toBe(false);
      expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual(["acp", "update"]);
      const row = (await registry.describe()).find((entry) => entry.instanceId === "agy-old")!;
      expect(row.snapshot.authenticated).toBe(false);
      expect(row.loginState).toBeUndefined();
    } finally {
      await registry.disposeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lets a Gemini turn started before an offline Sign out finish its reply; the next turn asks for sign-in", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-agy-overlap-"));
    const calls = join(dir, "calls.txt");
    const hold = join(dir, "hold");
    const ready = join(dir, "ready");
    const keyring = fakeKeyring(dir);
    // agy 1.3.0 rereads its saved sign-in for each request, as Gate B's fake did.
    const fake = oldOfflineAgy(dir, calls, { FAKE_AGY_HOLD_FILE: hold, FAKE_AGY_READY_FILE: ready, FAKE_AGY_CREDENTIAL_FILE: keyring.entry });
    const registry = new ProviderRegistry([AntigravityDriver]);
    try {
      await registry.load({ "agy-old": { driver: "antigravityAgent", config: { cli: `"${process.execPath}" "${fake}"`, fullAuto: false } } });
      const live = registry.get("agy-old")!;
      const recorder = recordEvents(live.adapter);
      const ended = (threadId: string) => recorder.until((event) => event.type === "turn.completed" && event.threadId === threadId);
      const errors = (threadId: string) => recorder.events.filter((event) => event.type === "runtime.error" && event.threadId === threadId);
      expect((await live.snapshot()).authenticated).toBe(true);

      await live.adapter.sendTurn({ threadId: "t-before", text: "hi" });
      await expect.poll(() => existsSync(ready), { timeout: 5_000 }).toBe(true);
      const out = registry.signOut("agy-old");
      await vi.waitFor(() => expect(existsSync(SIGNED_OUT_MARK)).toBe(true));
      expect(existsSync(keyring.entry)).toBe(true);
      expect((await registry.describe()).find((entry) => entry.instanceId === "agy-old")!.snapshot.authenticated).toBe(true);

      rmSync(ready);
      const during = live.adapter.sendTurn({ threadId: "t-during", text: "hi" });
      expect(existsSync(ready)).toBe(false);
      expect(keyring.forget).not.toHaveBeenCalled();

      writeFileSync(hold, "");
      expect(await ended("t-before")).toMatchObject({ ok: true });
      expect(errors("t-before")).toEqual([]);
      expect(recorder.events.some((event) => event.type === "item.completed" && event.threadId === "t-before" && event.itemType === "assistant_text")).toBe(true);
      expect(await out).toBe(true);
      await during;
      expect(await ended("t-during")).toMatchObject({ ok: false });
      expect(errors("t-during")).toEqual([expect.objectContaining({ signIn: true, signedOut: true })]);
      expect(existsSync(ready)).toBe(false);
      expect(existsSync(keyring.entry)).toBe(false);
      expect(keyring.forget.mock.calls).toEqual([[auth.ANTIGRAVITY_KEYRINGS[0]]]);
      expect((await live.snapshot()).authenticated).toBe(false);

      // agy itself now reads signed out.
      await live.adapter.sendTurn({ threadId: "t-next", text: "hi" });
      expect(await ended("t-next")).toMatchObject({ ok: false });
      expect(errors("t-next")).toEqual([expect.objectContaining({ signIn: true })]);
      expect(existsSync(ready)).toBe(true);
    } finally {
      writeFileSync(hold, "");
      await registry.disposeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Gate 2120D: a Sign in that fails while the delete waits must not hand the old sign-in back.
  it("finishes Sign Out after another instance fails to sign in", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-agy-reconnect-"));
    const calls = join(dir, "calls.txt");
    const hold = join(dir, "hold");
    const ready = join(dir, "ready");
    const keyring = fakeKeyring(dir);
    const fake = oldOfflineAgy(dir, calls, { FAKE_AGY_HOLD_FILE: hold, FAKE_AGY_READY_FILE: ready, FAKE_AGY_CREDENTIAL_FILE: keyring.entry });
    const registry = new ProviderRegistry([AntigravityDriver]);
    try {
      const config = { cli: `"${process.execPath}" "${fake}"`, fullAuto: false };
      await registry.load({
        "agy-old": { driver: "antigravityAgent", config },
        "agy-other": { driver: "antigravityAgent", config },
      });
      const live = registry.get("agy-old")!;
      const recorder = recordEvents(live.adapter);
      const ended = (threadId: string) => recorder.until((event) => event.type === "turn.completed" && event.threadId === threadId);
      const errors = (threadId: string) => recorder.events.filter((event) => event.type === "runtime.error" && event.threadId === threadId);

      await live.adapter.sendTurn({ threadId: "t-before", text: "hi" });
      await expect.poll(() => existsSync(ready), { timeout: 5_000 }).toBe(true);
      const out = registry.signOut("agy-old");
      await vi.waitFor(() => expect(existsSync(SIGNED_OUT_MARK)).toBe(true));
      expect(existsSync(keyring.entry)).toBe(true);

      await registry.startSignIn("agy-other", false, "pc:");
      await registry.logins.wait("agy-other");
      const row = (await registry.describe()).find((entry) => entry.instanceId === "agy-other")!;
      expect(row.loginError).toBe("update_offline");
      expect((await live.snapshot({ refresh: true })).authenticated).toBe(true);
      expect(keyring.forget).not.toHaveBeenCalled();

      writeFileSync(hold, "");
      expect(await ended("t-before")).toMatchObject({ ok: true });
      expect(errors("t-before")).toEqual([]);
      expect(await out).toBe(true);
      expect(existsSync(keyring.entry)).toBe(false);
      expect(keyring.forget.mock.calls).toEqual([[auth.ANTIGRAVITY_KEYRINGS[0]]]);
      expect((await live.snapshot({ refresh: true })).authenticated).toBe(false);
      await live.adapter.sendTurn({ threadId: "t-next", text: "hi" });
      expect(await ended("t-next")).toMatchObject({ ok: false });
      expect(errors("t-next")).toEqual([expect.objectContaining({ signIn: true })]);
    } finally {
      writeFileSync(hold, "");
      await registry.disposeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lets a queued turn use the saved login after the delete is refused", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-agy-refused-"));
    const calls = join(dir, "calls.txt");
    const hold = join(dir, "hold");
    const ready = join(dir, "ready");
    const keyring = fakeKeyring(dir);
    keyring.forget.mockImplementation(async () => false);
    const fake = oldOfflineAgy(dir, calls, { FAKE_AGY_HOLD_FILE: hold, FAKE_AGY_READY_FILE: ready, FAKE_AGY_CREDENTIAL_FILE: keyring.entry });
    const registry = new ProviderRegistry([AntigravityDriver]);
    try {
      await registry.load({ "agy-old": { driver: "antigravityAgent", config: { cli: `"${process.execPath}" "${fake}"`, fullAuto: false } } });
      const live = registry.get("agy-old")!;
      const recorder = recordEvents(live.adapter);
      const ended = (threadId: string) => recorder.until((event) => event.type === "turn.completed" && event.threadId === threadId);
      const errors = (threadId: string) => recorder.events.filter((event) => event.type === "runtime.error" && event.threadId === threadId);

      await live.adapter.sendTurn({ threadId: "t-before", text: "hi" });
      await expect.poll(() => existsSync(ready), { timeout: 5_000 }).toBe(true);
      const out = registry.signOut("agy-old");
      await vi.waitFor(() => expect(existsSync(SIGNED_OUT_MARK)).toBe(true));
      const next = live.adapter.sendTurn({ threadId: "t-next", text: "hi" });
      expect((await live.snapshot({ refresh: true })).authenticated).toBe(true);

      writeFileSync(hold, "");
      expect(await ended("t-before")).toMatchObject({ ok: true });
      expect(await out).toBe(false);
      await next;
      expect(await ended("t-next")).toMatchObject({ ok: true });
      expect(errors("t-next")).toEqual([]);
      expect(keyring.forget).toHaveBeenCalledOnce();
      expect(existsSync(keyring.entry)).toBe(true);
      expect((await live.snapshot({ refresh: true })).authenticated).toBe(true);

      // Sign out again once the store accepts: it deletes now and still reads signed out.
      keyring.forget.mockImplementation(async () => { rmSync(keyring.entry); return true; });
      expect(await registry.signOut("agy-old")).toBe(true);
      expect(existsSync(keyring.entry)).toBe(false);
      expect((await live.snapshot({ refresh: true })).authenticated).toBe(false);
    } finally {
      writeFileSync(hold, "");
      await registry.disposeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("signs back in while Sign out waits on a running turn: the turn keeps its reply and the new sign-in stays", async () => {
    const noAcp = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/antigravity/acp-unsupported.json", import.meta.url), "utf8")).reply;
    const offline = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/antigravity/update-offline.json", import.meta.url), "utf8")).reply;
    const update = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/antigravity/update.json", import.meta.url), "utf8")).reply;
    const dir = mkdtempSync(join(tmpdir(), "omb-agy-back-in-"));
    const calls = join(dir, "calls.txt");
    const hold = join(dir, "hold");
    const ready = join(dir, "ready");
    const online = join(dir, "online");
    const updated = join(dir, "updated");
    const keyring = fakeKeyring(dir);
    const fake = join(dir, "fake-agy.cjs");
    const turnEnv = { FAKE_AGY_HOLD_FILE: hold, FAKE_AGY_READY_FILE: ready, FAKE_AGY_CREDENTIAL_FILE: keyring.entry };
    writeFileSync(fake, `
const fs = require("node:fs");
const updated = fs.existsSync(${JSON.stringify(updated)});
if (process.argv.includes("--version")) { console.log(updated ? "1.5.14" : "1.3.0"); process.exit(0); }
if (process.argv[2] !== "acp" && process.argv[2] !== "update") {
  return require(${JSON.stringify(FORWARD)})(process.execPath, [${JSON.stringify(FAKE_CLI)}, ...process.argv.slice(2)], ${JSON.stringify(turnEnv)});
}
fs.appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(" ") + "\\n");
if (process.argv[2] === "update") {
  const isOnline = fs.existsSync(${JSON.stringify(online)});
  if (isOnline) fs.writeFileSync(${JSON.stringify(updated)}, "");
  const reply = isOnline ? ${JSON.stringify(update)} : ${JSON.stringify(offline)};
  process.stdout.write(reply.stdout ?? "", () => process.stderr.write(reply.stderr ?? "", () => process.exit(reply.exitCode)));
} else if (!updated) process.stderr.write(${JSON.stringify(noAcp.stderr)}, () => process.exit(${noAcp.exitCode}));
else if (process.argv.includes("--login")) { fs.writeFileSync(${JSON.stringify(keyring.entry)}, "new-sign-in"); process.exit(0); }
else require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (method === "authenticate") fs.writeFileSync(${JSON.stringify(keyring.entry)}, "new-sign-in");
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: {} }) + "\\n");
});
`);
    const registry = new ProviderRegistry([AntigravityDriver]);
    try {
      const config = { cli: `"${process.execPath}" "${fake}"`, fullAuto: false };
      await registry.load({
        "agy-old": { driver: "antigravityAgent", config },
        "agy-other": { driver: "antigravityAgent", config },
      });
      const live = registry.get("agy-old")!;
      const recorder = recordEvents(live.adapter);
      const ended = (threadId: string) => recorder.until((event) => event.type === "turn.completed" && event.threadId === threadId);
      const errors = (threadId: string) => recorder.events.filter((event) => event.type === "runtime.error" && event.threadId === threadId);

      await live.adapter.sendTurn({ threadId: "t-before", text: "hi" });
      await expect.poll(() => existsSync(ready), { timeout: 5_000 }).toBe(true);
      const out = registry.signOut("agy-old");
      await vi.waitFor(() => expect(existsSync(SIGNED_OUT_MARK)).toBe(true));
      expect(existsSync(keyring.entry)).toBe(true);

      writeFileSync(online, "");
      await registry.startSignIn("agy-other", false, "pc:");
      await registry.logins.wait("agy-other");
      expect(registry.logins.state("agy-other")).toBe("complete");
      expect(await out).toBe(false);
      expect(readFileSync(keyring.entry, "utf8")).toBe("new-sign-in");
      expect((await live.snapshot({ refresh: true })).authenticated).toBe(true);

      writeFileSync(hold, "");
      expect(await ended("t-before")).toMatchObject({ ok: true });
      expect(errors("t-before")).toEqual([]);
      await live.adapter.sendTurn({ threadId: "t-next", text: "hi" });
      expect(await ended("t-next")).toMatchObject({ ok: true });
      expect(keyring.forget).not.toHaveBeenCalled();
      expect(readFileSync(keyring.entry, "utf8")).toBe("new-sign-in");
    } finally {
      writeFileSync(hold, "");
      await registry.disposeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tells Sign in why an agy without ACP (1.3.0) could not update offline, after one try", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-agy-offline-"));
    const calls = join(dir, "calls.txt");
    const fake = oldOfflineAgy(dir, calls);
    vi.mocked(auth.antigravitySignIn).mockImplementation(() => createSignIn(async () => false));
    const registry = new ProviderRegistry([AntigravityDriver]);
    try {
      await registry.load({ "agy-old": { driver: "antigravityAgent", config: { cli: `"${process.execPath}" "${fake}"`, fullAuto: false } } });
      await registry.startSignIn("agy-old", false, "pc:");
      await registry.logins.wait("agy-old");
      const row = (await registry.describe()).find((entry) => entry.instanceId === "agy-old")!;
      expect(row.loginState).toBe("failed");
      expect(row.loginError).toBe("update_offline");
      expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([loginCommand, "update"]);
    } finally {
      await registry.disposeAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lands a Sign out that waits on a running turn when Wink quits, and the next run reads signed out", async () => {
    const fixture = heldGeminiFixture("omb-agy-quit-");
    const store = { refuse: false, deletes: 0 };
    const runs: ProviderRegistry[] = [];
    try {
      const { registry: first } = await freshGeminiRun(fixture.cli, fixture.entry, store);
      runs.push(first);
      await first.get("one")!.adapter.sendTurn({ threadId: "t-held", text: "hi" });
      await expect.poll(() => existsSync(fixture.ready), { timeout: 5_000 }).toBe(true);
      const out = first.signOut("one");
      await vi.waitFor(() => expect(existsSync(SIGNED_OUT_MARK)).toBe(true));
      expect(existsSync(fixture.entry)).toBe(true);
      // server/index.ts exits as soon as disposeAll resolves: the delete is done by then.
      await first.disposeAll();
      expect(await out).toBe(true);
      expect(store.deletes).toBe(1);
      expect(existsSync(fixture.entry)).toBe(false);

      writeFileSync(fixture.hold, "");
      const { registry: second } = await freshGeminiRun(fixture.cli, fixture.entry, store);
      runs.push(second);
      expect(await geminiShown(second, "one")).toBe(false);
      expect(await geminiTurn(second, "two", "t-next")).toMatchObject({ ok: false, signIn: true, reply: false });
      expect(store.deletes).toBe(1);
    } finally {
      writeFileSync(fixture.hold, "");
      for (const run of runs) await run.disposeAll();
      rmSync(SIGNED_OUT_MARK, { force: true });
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  it("keeps the saved login after a crash interrupts Sign Out", async () => {
    const fixture = heldGeminiFixture("omb-agy-crash-");
    const store = { refuse: false, deletes: 0 };
    const runs: ProviderRegistry[] = [];
    try {
      const { registry: first } = await freshGeminiRun(fixture.cli, fixture.entry, store);
      runs.push(first);
      await first.get("one")!.adapter.sendTurn({ threadId: "t-held", text: "hi" });
      await expect.poll(() => existsSync(fixture.ready), { timeout: 5_000 }).toBe(true);
      const out = first.signOut("one");
      await vi.waitFor(() => expect(existsSync(SIGNED_OUT_MARK)).toBe(true));
      expect(await geminiShown(first, "one")).toBe(true);

      const { registry: second } = await freshGeminiRun(fixture.cli, fixture.entry, store);
      runs.push(second);
      expect(await geminiShown(second, "one")).toBe(true);
      expect(existsSync(fixture.entry)).toBe(true);
      expect(existsSync(SIGNED_OUT_MARK)).toBe(false);
      expect(store.deletes).toBe(0);
      expect(await second.signOut("one")).toBe(true);
      await first.disposeAll();
      expect(await out).toBe(true);
      expect(existsSync(fixture.entry)).toBe(false);
      expect(store.deletes).toBe(1);
      writeFileSync(fixture.hold, "");
      expect(await geminiTurn(second, "one", "t-next")).toMatchObject({ ok: false, signIn: true, reply: false });
    } finally {
      writeFileSync(fixture.hold, "");
      for (const run of runs) await run.disposeAll();
      rmSync(SIGNED_OUT_MARK, { force: true });
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  it("keeps summaries working after refusal and preserves the login on restart", async () => {
    const fixture = heldGeminiFixture("omb-agy-restart-");
    const store = { refuse: true, deletes: 0 };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const runs: ProviderRegistry[] = [];
    try {
      const { registry: first } = await freshGeminiRun(fixture.cli, fixture.entry, store);
      runs.push(first);
      await first.get("one")!.adapter.sendTurn({ threadId: "t-held", text: "hi" });
      await expect.poll(() => existsSync(fixture.ready), { timeout: 5_000 }).toBe(true);
      const out = first.signOut("one");
      await vi.waitFor(() => expect(existsSync(SIGNED_OUT_MARK)).toBe(true));
      const summary = first.get("two")!.generateText!("a summary");
      writeFileSync(fixture.hold, "");
      expect(await out).toBe(false);
      await expect(summary).resolves.toEqual(expect.any(String));
      expect(store.deletes).toBe(1);
      expect(existsSync(fixture.entry)).toBe(true);
      expect(await geminiShown(first, "one")).toBe(true);
      await first.disposeAll();

      const deletes = store.deletes;
      const { registry: second } = await freshGeminiRun(fixture.cli, fixture.entry, store);
      runs.push(second);
      expect(await geminiShown(second, "one")).toBe(true);
      expect(await geminiShown(second, "two")).toBe(true);
      expect(existsSync(fixture.entry)).toBe(true);
      expect(existsSync(SIGNED_OUT_MARK)).toBe(false);
      expect(store.deletes).toBe(deletes);

      store.refuse = false;
      expect(await second.signOut("one")).toBe(true);
      expect(existsSync(fixture.entry)).toBe(false);
      expect(existsSync(SIGNED_OUT_MARK)).toBe(false);
    } finally {
      writeFileSync(fixture.hold, "");
      for (const run of runs) await run.disposeAll();
      warn.mockRestore();
      rmSync(SIGNED_OUT_MARK, { force: true });
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  it("shows signed in until a deferred delete succeeds and reports refusal for a fresh retry", async () => {
    const fixture = heldGeminiFixture("omb-agy-refuse-live-");
    const store = { refuse: true, deletes: 0 };
    let registry: ProviderRegistry | undefined;
    try {
      ({ registry } = await freshGeminiRun(fixture.cli, fixture.entry, store));
      const held = geminiTurn(registry, "one", "t-held");
      await expect.poll(() => existsSync(fixture.ready), { timeout: 5_000 }).toBe(true);
      const signOut = registry.signOut("one");
      await vi.waitFor(() => expect(existsSync(SIGNED_OUT_MARK)).toBe(true));
      const shownDuringReply = await geminiShown(registry, "one");
      const deletesDuringReply = store.deletes;
      writeFileSync(fixture.hold, "");
      const reply = await held;
      const refused = await signOut;
      await vi.waitFor(() => expect(store.deletes).toBe(1));
      const shownAfterRefusal = await geminiShown(registry, "two");
      const next = await geminiTurn(registry, "two", "t-after-refusal");
      expect({ shownDuringReply, deletesDuringReply, refused, shownAfterRefusal }).toEqual({
        shownDuringReply: true, deletesDuringReply: 0, refused: false, shownAfterRefusal: true,
      });
      expect(reply).toMatchObject({ ok: true, reply: true });
      expect(next).toMatchObject({ ok: true, reply: true });
      expect(existsSync(SIGNED_OUT_MARK)).toBe(false);
      expect(store.deletes).toBe(1);
      store.refuse = false;
      expect(await registry.signOut("one")).toBe(true);
      expect(store.deletes).toBe(2);
      expect(existsSync(fixture.entry)).toBe(false);
      expect(await geminiShown(registry, "two")).toBe(false);
      expect(await geminiTurn(registry, "two", "t-after-delete")).toMatchObject({ ok: false, signIn: true, reply: false });
    } finally {
      writeFileSync(fixture.hold, "");
      await registry?.disposeAll();
      rmSync(SIGNED_OUT_MARK, { force: true });
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  // Gate 2120I: a second press while Sign out waited on a reply said "Didn't finish" though the first press landed.
  it.each([
    ["lands", false, true],
    ["is refused", true, false],
  ] as const)("gives a second Sign out press while the first waits on a reply that sign-out's answer when the delete %s", async (_case, refuse, landed) => {
    const fixture = heldGeminiFixture("omb-agy-second-press-");
    const store = { refuse, deletes: 0 };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let registry: ProviderRegistry | undefined;
    try {
      ({ registry } = await freshGeminiRun(fixture.cli, fixture.entry, store));
      const held = geminiTurn(registry, "one", "t-held");
      await expect.poll(() => existsSync(fixture.ready), { timeout: 5_000 }).toBe(true);
      const first = registry.signOut("one");
      await vi.waitFor(() => expect(existsSync(SIGNED_OUT_MARK)).toBe(true));
      const second = registry.signOut("one");
      expect(await Promise.race([second.then(() => "answered"), new Promise((resolve) => setImmediate(resolve, "waiting"))])).toBe("waiting");
      expect(store.deletes).toBe(0);
      writeFileSync(fixture.hold, "");
      expect(await held).toMatchObject({ ok: true, reply: true });
      expect([await first, await second]).toEqual([landed, landed]);
      expect(store.deletes).toBe(1);
      expect(existsSync(fixture.entry)).toBe(!landed);
      expect(await geminiShown(registry, "one")).toBe(!landed);
    } finally {
      writeFileSync(fixture.hold, "");
      await registry?.disposeAll();
      warn.mockRestore();
      rmSync(SIGNED_OUT_MARK, { force: true });
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  it("starts a turn that waited for a Sign out whose delete broke", async () => {
    const fixture = heldGeminiFixture("omb-agy-broken-delete-");
    writeFileSync(fixture.hold, "");
    let registry: ProviderRegistry | undefined;
    try {
      ({ registry } = await freshGeminiRun(fixture.cli, fixture.entry, { refuse: false, deletes: 0 }));
      const fresh = await import("./antigravity-auth.ts");
      let fail!: (error: Error) => void;
      const forget = vi.spyOn(fresh, "forgetAntigravitySignIn").mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
      const signOut = expect(registry.signOut("one")).rejects.toThrow("store is busy");
      await vi.waitFor(() => expect(forget).toHaveBeenCalled(), { timeout: 5_000 });
      const waiting = geminiTurn(registry, "two", "t-after");
      fail(new Error("store is busy"));
      expect(await waiting).toEqual({ ok: true, signIn: false, reply: true });
      await signOut;
      expect(registry.get("two")!.adapter.hasSession("t-after")).toBe(false);
    } finally {
      await registry?.disposeAll();
      rmSync(SIGNED_OUT_MARK, { force: true });
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  it("ends a turn unsent when Stop comes while it waits for Sign out", async () => {
    const fixture = heldGeminiFixture("omb-agy-stop-waiting-");
    let registry: ProviderRegistry | undefined;
    try {
      ({ registry } = await freshGeminiRun(fixture.cli, fixture.entry, { refuse: true, deletes: 0 }));
      const held = geminiTurn(registry, "one", "t-held");
      await expect.poll(() => existsSync(fixture.ready), { timeout: 5_000 }).toBe(true);
      const signOut = registry.signOut("one");
      await vi.waitFor(() => expect(existsSync(SIGNED_OUT_MARK)).toBe(true));
      const { adapter } = registry.get("two")!;
      const recorder = recordEvents(adapter);
      const waiting = adapter.sendTurn({ threadId: "t-waiting", text: "hi" });
      expect(adapter.hasSession("t-waiting")).toBe(true);
      await adapter.interruptTurn("t-waiting");
      expect(adapter.hasSession("t-waiting")).toBe(false);
      writeFileSync(fixture.hold, "");
      await Promise.all([held, signOut, waiting]);
      expect(recorder.events.filter((event) => event.threadId === "t-waiting")).toMatchObject([{ type: "turn.started" }, { type: "turn.completed", ok: false, stopReason: "interrupted" }]);
    } finally {
      writeFileSync(fixture.hold, "");
      await registry?.disposeAll();
      rmSync(SIGNED_OUT_MARK, { force: true });
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  // Gate 2120F: the second instance's Sign out found the saved sign-in already deleted and said "Didn't finish".
  it("signs two Gemini instances out one after the other with one delete, both done", async () => {
    const fixture = heldGeminiFixture("omb-agy-two-out-");
    const store = { refuse: false, deletes: 0 };
    let registry: ProviderRegistry | undefined;
    try {
      ({ registry } = await freshGeminiRun(fixture.cli, fixture.entry, store));
      expect(await registry.signOut("one")).toBe(true);
      expect(await registry.signOut("two")).toBe(true);
      expect(store.deletes).toBe(1);
      expect(existsSync(fixture.entry)).toBe(false);
      expect(await geminiShown(registry, "one")).toBe(false);
      expect(await geminiShown(registry, "two")).toBe(false);
    } finally {
      await registry?.disposeAll();
      rmSync(SIGNED_OUT_MARK, { force: true });
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  // Gate 2120F: agy's own logout deleted the saved sign-in, so nothing is pending; a sign-in made outside Wink counts.
  it("ends a pending Sign out once agy's own logout succeeds, so a later sign-in outside Wink is seen", async () => {
    const fixture = heldGeminiFixture("omb-agy-acp-out-");
    const updated = join(fixture.dir, "updated");
    const calls = join(fixture.dir, "calls.txt");
    const noAcp = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/antigravity/acp-unsupported.json", import.meta.url), "utf8")).reply;
    const offline = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/antigravity/update-offline.json", import.meta.url), "utf8")).reply;
    const turnEnv = { FAKE_AGY_HOLD_FILE: fixture.hold, FAKE_AGY_READY_FILE: fixture.ready, FAKE_AGY_CREDENTIAL_FILE: fixture.entry };
    // agy 1.3.0 offline until `updated` exists; then agy 1.5 whose ACP logout deletes the saved sign-in.
    writeFileSync(fixture.cli, `
const fs = require("node:fs");
const updated = fs.existsSync(${JSON.stringify(updated)});
if (process.argv.includes("--version")) { console.log(updated ? "1.5.14" : "1.3.0"); process.exit(0); }
if (process.argv[2] !== "acp" && process.argv[2] !== "update") {
  return require(${JSON.stringify(FORWARD)})(process.execPath, [${JSON.stringify(FAKE_CLI)}, ...process.argv.slice(2)], ${JSON.stringify(turnEnv)});
}
fs.appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(" ") + "\\n");
if (process.argv[2] === "update") process.stdout.write(${JSON.stringify(offline.stdout ?? "")}, () => process.stderr.write(${JSON.stringify(offline.stderr ?? "")}, () => process.exit(${offline.exitCode})));
else if (!updated) process.stderr.write(${JSON.stringify(noAcp.stderr)}, () => process.exit(${noAcp.exitCode}));
else require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (method === "logout") fs.rmSync(${JSON.stringify(fixture.entry)}, { force: true });
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: {} }) + "\\n");
});
`);
    const store = { refuse: true, deletes: 0 };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let registry: ProviderRegistry | undefined;
    try {
      ({ registry } = await freshGeminiRun(fixture.cli, fixture.entry, store));
      await registry.get("one")!.adapter.sendTurn({ threadId: "t-held", text: "hi" });
      await expect.poll(() => existsSync(fixture.ready), { timeout: 5_000 }).toBe(true);
      const out = registry.signOut("one");
      await vi.waitFor(() => expect(existsSync(SIGNED_OUT_MARK)).toBe(true));
      writeFileSync(fixture.hold, "");
      expect(await out).toBe(false);
      expect(store.deletes).toBe(1);
      expect(await geminiShown(registry, "one")).toBe(true);

      writeFileSync(updated, "");
      expect(await registry.signOut("one")).toBe(true);
      expect(existsSync(fixture.entry)).toBe(false);
      expect(existsSync(SIGNED_OUT_MARK)).toBe(false);

      // Signed in again outside Wink (agy in a terminal).
      writeFileSync(fixture.entry, "new-sign-in");
      expect(await geminiShown(registry, "one")).toBe(true);
      expect(await geminiTurn(registry, "two", "t-next")).toMatchObject({ ok: true, signIn: false, reply: true });
      expect(store.deletes).toBe(1);
      expect(readFileSync(fixture.entry, "utf8")).toBe("new-sign-in");
    } finally {
      writeFileSync(fixture.hold, "");
      await registry?.disposeAll();
      warn.mockRestore();
      rmSync(SIGNED_OUT_MARK, { force: true });
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  // Gate 2120F: what one run knew in memory leaked into the next registry in the same process. Only the mark carries
  // over; with none (here: removed, as in another data folder) the next run starts from what the store says.
  it("keeps nothing in memory past disposeAll: with no mark, a refused Sign out reads still signed in", async () => {
    const fixture = heldGeminiFixture("omb-agy-dispose-");
    const store = { refuse: true, deletes: 0 };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const runs: ProviderRegistry[] = [];
    try {
      const { registry: first, load } = await freshGeminiRun(fixture.cli, fixture.entry, store);
      runs.push(first);
      await first.get("one")!.adapter.sendTurn({ threadId: "t-held", text: "hi" });
      await expect.poll(() => existsSync(fixture.ready), { timeout: 5_000 }).toBe(true);
      const out = first.signOut("one");
      await vi.waitFor(() => expect(existsSync(SIGNED_OUT_MARK)).toBe(true));
      writeFileSync(fixture.hold, "");
      expect(await out).toBe(false);
      await first.disposeAll();
      expect(existsSync(SIGNED_OUT_MARK)).toBe(false);
      expect(store.deletes).toBe(1);

      const second = await load();
      runs.push(second);
      expect(await geminiShown(second, "one")).toBe(true);
      expect(await second.signOut("one")).toBe(false);
      expect(await geminiShown(second, "one")).toBe(true);
      store.refuse = false;
      expect(await second.signOut("one")).toBe(true);
      expect(await geminiTurn(second, "one", "t-next")).toMatchObject({ ok: false, signIn: true });
    } finally {
      writeFileSync(fixture.hold, "");
      for (const run of runs) await run.disposeAll();
      warn.mockRestore();
      rmSync(SIGNED_OUT_MARK, { force: true });
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  it("allows an outside replacement after a refused delete without another delete", async () => {
    const fixture = heldGeminiFixture("omb-agy-outside-");
    const store = { refuse: true, deletes: 0 };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const runs: ProviderRegistry[] = [];
    try {
      const { registry: first } = await freshGeminiRun(fixture.cli, fixture.entry, store);
      runs.push(first);
      await refusedSignOut(first, fixture, store);

      rmSync(fixture.entry);
      writeFileSync(fixture.entry, "outside-sign-in");
      expect(await geminiShown(first, "one")).toBe(true);
      expect(await geminiTurn(first, "two", "t-next")).toMatchObject({ ok: true, signIn: false, reply: true });
      expect(existsSync(SIGNED_OUT_MARK)).toBe(false);
      await first.disposeAll();

      store.refuse = false;
      const { registry: second } = await freshGeminiRun(fixture.cli, fixture.entry, store);
      runs.push(second);
      expect(await geminiShown(second, "one")).toBe(true);
      expect(store.deletes).toBe(1);
      expect(readFileSync(fixture.entry, "utf8")).toBe("outside-sign-in");
    } finally {
      writeFileSync(fixture.hold, "");
      for (const run of runs) await run.disposeAll();
      warn.mockRestore();
      rmSync(SIGNED_OUT_MARK, { force: true });
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  // Gate 2120G B10: the same logout and sign-in in a terminal while Wink is closed: the next run keeps that sign-in.
  it("keeps a sign-in made outside Wink while it was closed, after agy's own logout, over a kept Sign out", async () => {
    const fixture = heldGeminiFixture("omb-agy-outside-closed-");
    const store = { refuse: true, deletes: 0 };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const runs: ProviderRegistry[] = [];
    try {
      const { registry: first } = await freshGeminiRun(fixture.cli, fixture.entry, store);
      runs.push(first);
      await refusedSignOut(first, fixture, store);
      await first.disposeAll();
      expect(existsSync(SIGNED_OUT_MARK)).toBe(false);
      writeFileSync(SIGNED_OUT_MARK, new Date().toISOString());

      rmSync(fixture.entry);
      writeFileSync(fixture.entry, "outside-sign-in");
      store.refuse = false;
      const deletes = store.deletes;
      const { registry: second } = await freshGeminiRun(fixture.cli, fixture.entry, store);
      runs.push(second);
      expect(await geminiShown(second, "one")).toBe(true);
      expect(await geminiTurn(second, "two", "t-next")).toMatchObject({ ok: true, signIn: false, reply: true });
      expect(store.deletes).toBe(deletes);
      expect(readFileSync(fixture.entry, "utf8")).toBe("outside-sign-in");
      expect(existsSync(SIGNED_OUT_MARK)).toBe(false);
    } finally {
      writeFileSync(fixture.hold, "");
      for (const run of runs) await run.disposeAll();
      warn.mockRestore();
      rmSync(SIGNED_OUT_MARK, { force: true });
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  it("finishes a deferred Sign Out despite a foreign logout log", async () => {
    const fixture = heldGeminiFixture("omb-agy-old-still-out-");
    const store = { refuse: false, deletes: 0 };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const runs: ProviderRegistry[] = [];
    try {
      const { registry: first } = await freshGeminiRun(fixture.cli, fixture.entry, store);
      runs.push(first);
      await first.get("one")!.adapter.sendTurn({ threadId: "t-held", text: "hi" });
      await expect.poll(() => existsSync(fixture.ready), { timeout: 5_000 }).toBe(true);
      const out = first.signOut("one");
      await vi.waitFor(() => expect(existsSync(SIGNED_OUT_MARK)).toBe(true));
      agyLog(AGY_LOGOUT);
      expect(await geminiShown(first, "one")).toBe(true);
      await first.disposeAll();
      expect(await out).toBe(true);
      expect(store.deletes).toBe(1);
      expect(existsSync(fixture.entry)).toBe(false);
    } finally {
      writeFileSync(fixture.hold, "");
      for (const run of runs) await run.disposeAll();
      warn.mockRestore();
      rmSync(SIGNED_OUT_MARK, { force: true });
      removeTestData(AGY_LOGS);
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  // Gate 2120G B12: Wink never writes a folder where its mark goes; one there is no mark, run after run.
  it("reads a folder where the signed-out mark goes as no mark: the saved sign-in stays, run after run", async () => {
    const fixture = heldGeminiFixture("omb-agy-mark-folder-");
    writeFileSync(fixture.hold, "");
    const store = { refuse: false, deletes: 0 };
    const runs: ProviderRegistry[] = [];
    mkdirSync(SIGNED_OUT_MARK, { recursive: true });
    try {
      const { registry: first } = await freshGeminiRun(fixture.cli, fixture.entry, store);
      runs.push(first);
      expect(await geminiShown(first, "one")).toBe(true);
      expect(await geminiTurn(first, "one", "t-first")).toMatchObject({ ok: true, reply: true });
      await first.disposeAll();
      const { registry: second } = await freshGeminiRun(fixture.cli, fixture.entry, store);
      runs.push(second);
      expect(await geminiShown(second, "one")).toBe(true);
      expect(store.deletes).toBe(0);
      expect(existsSync(fixture.entry)).toBe(true);
    } finally {
      for (const run of runs) await run.disposeAll();
      removeTestData(SIGNED_OUT_MARK);
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  it("re-checks sign-in on a refresh instead of reusing a recent signed-in answer", async () => {
    chmodSync(FAKE_CLI, 0o755);
    let signedIn = true;
    vi.mocked(auth.antigravitySignIn).mockImplementation(() => createSignIn(async () => signedIn));
    const instance = await AntigravityDriver.create({
      instanceId: "agy-refresh",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    expect((await instance.snapshot()).authenticated).toBe(true);
    signedIn = false;
    expect((await instance.snapshot()).authenticated).toBe(true);
    expect((await instance.snapshot({ refresh: true })).authenticated).toBe(false);
    await instance.dispose();
  });

  it("a missing binary is unavailable", async () => {
    const instance = await AntigravityDriver.create({
      instanceId: "agy-missing",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: "definitely-not-a-real-agy-binary", fullAuto: false },
    });
    const snap = await instance.snapshot();
    expect(snap.state).toBe("unavailable");
    await instance.dispose();
  });

  it("hands its children no credential it was not granted, known or not", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-agy-allowlist-"));
    const dump = join(scratch, "dump.json");
    const previous = Object.fromEntries(FOREIGN_CREDENTIALS.map((name) => [name, process.env[name]]));
    process.env.FAKE_AGY_DUMP = dump;
    for (const name of FOREIGN_CREDENTIALS) process.env[name] = `${name}-must-not-leak`;
    const instance = await AntigravityDriver.create({
      instanceId: "agy-allowlist",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      await instance.snapshot();
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect(Object.keys(seen.env).filter((name) => FOREIGN_CREDENTIALS.includes(name))).toEqual([]);
    } finally {
      await instance.dispose();
      delete process.env.FAKE_AGY_DUMP;
      for (const name of FOREIGN_CREDENTIALS) {
        if (previous[name] === undefined) delete process.env[name];
        else process.env[name] = previous[name];
      }
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("strips workspace credentials from snapshot and helper children", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-agy-env-"));
    const dump = join(scratch, "dump.json");
    const names = ["XAI_API_KEY", "COMPOSIO_API_KEY", "BOX_TOKEN", "META_API_KEY", "OMB_TTS_KEY"] as const;
    const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    process.env.FAKE_AGY_DUMP = dump;
    for (const name of names) process.env[name] = `${name}-must-not-leak`;
    const instance = await AntigravityDriver.create({
      instanceId: "agy-env",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      await instance.snapshot();
      for (const name of names) expect(JSON.parse(readFileSync(dump, "utf8")).env[name]).toBeUndefined();

      await instance.generateText?.("summarize safely");
      for (const name of names) expect(JSON.parse(readFileSync(dump, "utf8")).env[name]).toBeUndefined();
    } finally {
      await instance.dispose();
      delete process.env.FAKE_AGY_DUMP;
      for (const name of names) {
        if (previous[name] === undefined) delete process.env[name];
        else process.env[name] = previous[name];
      }
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe("Antigravity computer MCP config", () => {
  const configPath = (home: string) => join(home, ".gemini", "config", "mcp_config.json");
  const readConfig = (home: string) => JSON.parse(readFileSync(configPath(home), "utf8"));
  const boxIntegrations = {
    computer: {
      kind: "box" as const,
      boxId: "bx_1",
      token: "box-tok",
      control: { url: "http://127.0.0.1:9/control", token: "ctl-tok" },
    },
  };
  const boxEntry = () => antigravityComputerMcpServer(boxIntegrations)!;
  const staticEntries = {
    "openmausbot-agents": { command: process.execPath, args: [SPAWNED_PROXIES.agents], env: { ELECTRON_RUN_AS_NODE: "1" }, timeoutSeconds: 300 },
    "openmausbot-terminal": { command: process.execPath, args: [SPAWNED_PROXIES.terminal], env: { ELECTRON_RUN_AS_NODE: "1" } },
  };
  const botIntegrations = (bot: string) => ({
    agents: {
      command: process.execPath,
      args: [SPAWNED_PROXIES.agents],
      env: {
        ELECTRON_RUN_AS_NODE: "1",
        OMB_HARNESS_URL: "http://127.0.0.1:9",
        OMB_BOT_ID: bot,
        OMB_THREAD_ID: `t-${bot}`,
        OMB_COMMS_TOKEN: "comms-tok",
        OMB_TURN_DEPTH: "0",
      },
    },
    terminal: {
      command: process.execPath,
      args: [SPAWNED_PROXIES.terminal],
      env: {
        ELECTRON_RUN_AS_NODE: "1",
        OMB_TERMINAL_URL: "http://127.0.0.1:9",
        OMB_TERMINAL_TOKEN: `grant-${bot}`,
        OMB_BOT_ID: bot,
        OMB_HARNESS_URL: "http://127.0.0.1:9",
        OMB_COMMS_TOKEN: "comms-tok",
      },
    },
  });
  const createIn = (home: string, name: string, environment: Record<string, string> = {}) =>
    AntigravityDriver.create({
      instanceId: `agy-mcp-${name}`,
      displayName: undefined,
      environment: { HOME: home, ...environment },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("builds the cloud-box spec on the shared computer proxy (never path-resolved locally)", () => {
    expect(antigravityComputerMcpServer(boxIntegrations)).toEqual({
      command: process.execPath,
      args: [SPAWNED_PROXIES.computer],
      env: {
        ELECTRON_RUN_AS_NODE: "1",
        OGB_BOX_ID: "bx_1",
        OGB_BOX_TOKEN: "box-tok",
        OMB_CONTROL_URL: "http://127.0.0.1:9/control",
        OMB_CONTROL_TOKEN: "ctl-tok",
      },
    });
  });

  it("passes a Local VM / VPS stdio connection through unchanged, and yields null without a computer", () => {
    expect(
      antigravityComputerMcpServer({
        localComputer: { command: "/opt/cua", args: ["--mcp"], env: { CUA_SOCKET: "/tmp/cua.sock" } },
      }),
    ).toEqual({ command: "/opt/cua", args: ["--mcp"], env: { CUA_SOCKET: "/tmp/cua.sock" } });
    expect(antigravityComputerMcpServer({})).toBeNull();
    expect(antigravityComputerMcpServer(undefined)).toBeNull();
  });

  it("upserts only its own key — the user's servers and unknown top-level keys survive", () => {
    const home = mkdtempSync(join(tmpdir(), "omb-agy-mcpcfg-"));
    try {
      mkdirSync(join(home, ".gemini", "config"), { recursive: true });
      writeFileSync(
        configPath(home),
        JSON.stringify({
          mcpServers: { "sqlite-helper": { command: "sqlite-mcp-server", args: ["/db"] } },
          futureTopLevelKey: { keep: true },
        }),
      );
      ensureAntigravityComputerMcp(boxEntry(), { HOME: home });
      let config = readConfig(home);
      expect(config.mcpServers["sqlite-helper"]).toEqual({ command: "sqlite-mcp-server", args: ["/db"] });
      expect(config.futureTopLevelKey).toEqual({ keep: true });
      expect(config.mcpServers[ANTIGRAVITY_COMPUTER_MCP_KEY]).toEqual(boxEntry());

      // A later turn on a different computer overwrites the key in place.
      ensureAntigravityComputerMcp(
        { command: "/opt/cua", args: ["--mcp"], env: { CUA_SOCKET: "/tmp/cua.sock" } },
        { HOME: home },
      );
      config = readConfig(home);
      expect(config.mcpServers[ANTIGRAVITY_COMPUTER_MCP_KEY].command).toBe("/opt/cua");
      expect(config.mcpServers["sqlite-helper"]).toEqual({ command: "sqlite-mcp-server", args: ["/db"] });
      expect(config.futureTopLevelKey).toEqual({ keep: true });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("starts fresh from malformed JSON instead of failing the turn", () => {
    const home = mkdtempSync(join(tmpdir(), "omb-agy-mcpbad-"));
    try {
      mkdirSync(join(home, ".gemini", "config"), { recursive: true });
      writeFileSync(configPath(home), "{{{ not json");
      ensureAntigravityComputerMcp(boxEntry(), { HOME: home });
      expect(readConfig(home).mcpServers[ANTIGRAVITY_COMPUTER_MCP_KEY]).toEqual(boxEntry());
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("POSIX: restricts the token-bearing config directory and file to the current user", () => {
    const home = mkdtempSync(join(tmpdir(), "omb-agy-mcpperms-"));
    try {
      const directory = dirname(configPath(home));
      mkdirSync(directory, { recursive: true, mode: 0o755 });
      writeFileSync(configPath(home), "{}\n", { mode: 0o644 });

      ensureAntigravityComputerMcp(boxEntry(), { HOME: home });

      expect(statSync(directory).mode & 0o777).toBe(0o700);
      expect(statSync(configPath(home)).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each([false, true])("keeps the previous tool ownership when a mount fails (leftover %s)", (leftover) => {
    const home = mkdtempSync(join(tmpdir(), "omb-agy-owner-"));
    const file = configPath(home);
    const personal = { command: "mine" };
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ mcpServers: { [ANTIGRAVITY_COMPUTER_MCP_KEY]: personal } }));
      if (leftover) ensureAntigravityComputerMcp(boxEntry(), { HOME: home });
      const before = readFileSync(file);
      const reset = fullDisk('"mcpServers"');
      try {
        expect(() => ensureAntigravityComputerMcp(leftover ? null : boxEntry(), { HOME: home })).toThrow("disk full");
        expect(readFileSync(file)).toEqual(before);
      } finally {
        reset();
      }
      const restore = ensureAntigravityComputerMcp(null, { HOME: home });
      restore();
      expect(readConfig(home).mcpServers[ANTIGRAVITY_COMPUTER_MCP_KEY]).toEqual(leftover ? undefined : personal);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("releases the chat when the launcher throws and restoring the settings also fails", async () => {
    const home = mkdtempSync(join(tmpdir(), "omb-agy-restore-"));
    const file = configPath(home);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '{"mcpServers":{"personal":{"command":"example"}}}\n');
    const instance = await createIn(home, "failed-launch");
    const recorder = recordEvents(instance.adapter);
    const reset = fullDisk('{"mcpServers":{"personal"');
    try {
      await expectFailedLaunch(instance.adapter, recorder);
      expect(readConfig(home).mcpServers.personal).toEqual({ command: "example" });
    } finally {
      reset();
      recorder.stop();
      await instance.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each(["mount", "restore", "edited restore"])("keeps the user's file on a full disk during %s", (stage) => {
    const home = mkdtempSync(join(tmpdir(), "omb-agy-full-"));
    const file = configPath(home);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '{"mcpServers":{"personal":{"command":"example"}}}\n');
    const restore = stage === "mount" ? undefined : ensureAntigravityComputerMcp(null, { HOME: home });
    if (stage === "edited restore") writeFileSync(file, JSON.stringify({ ...readConfig(home), edit: true }));
    const before = readFileSync(file);
    const reset = fullDisk("personal");
    try {
      expect(restore ?? (() => ensureAntigravityComputerMcp(null, { HOME: home }))).toThrow("disk full");
      expect(readFileSync(file)).toEqual(before);
    } finally {
      reset();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("preserves concurrent config edits while restoring only its own MCP entry", () => {
    const home = mkdtempSync(join(tmpdir(), "omb-agy-mcpconcurrent-"));
    try {
      const restoreNewFile = ensureAntigravityComputerMcp(boxEntry(), { HOME: home });
      const concurrentlyCreated = readConfig(home);
      concurrentlyCreated.mcpServers["external-helper"] = { command: "external-mcp" };
      concurrentlyCreated.futureTopLevelKey = { keep: true };
      writeFileSync(configPath(home), JSON.stringify(concurrentlyCreated));

      restoreNewFile();
      expect(existsSync(configPath(home))).toBe(true);
      let restored = readConfig(home);
      expect(Object.keys(restored.mcpServers)).toEqual(["external-helper"]);
      expect(restored.mcpServers["external-helper"]).toEqual({ command: "external-mcp" });
      expect(restored.futureTopLevelKey).toEqual({ keep: true });

      const originalEntry = { command: "user-owned-mcp", args: ["--serve"] };
      writeFileSync(
        configPath(home),
        JSON.stringify({ mcpServers: { [ANTIGRAVITY_COMPUTER_MCP_KEY]: originalEntry } }),
      );
      const restoreExistingEntry = ensureAntigravityComputerMcp(boxEntry(), { HOME: home });
      const concurrentlyEdited = readConfig(home);
      concurrentlyEdited.mcpServers["another-helper"] = { command: "another-mcp" };
      writeFileSync(configPath(home), JSON.stringify(concurrentlyEdited));

      restoreExistingEntry();
      restored = readConfig(home);
      // a key Wink mounts over is Wink's from then on, never written back
      expect(restored.mcpServers).toEqual({ "another-helper": { command: "another-mcp" } });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("restore strips the keys a crashed mount left and keeps the user's own keys and unknown top-level keys", () => {
    const home = mkdtempSync(join(tmpdir(), "omb-agy-mcpstale-"));
    try {
      // the crashed run's mount, never restored
      ensureAntigravityComputerMcp(boxEntry(), { HOME: home });
      writeFileSync(
        configPath(home),
        JSON.stringify({
          mcpServers: {
            "sqlite-helper": { command: "sqlite-mcp-server", args: ["/db"] },
            [ANTIGRAVITY_COMPUTER_MCP_KEY]: boxEntry(),
            "openmausbot-terminal": { command: "stale", env: { OMB_TERMINAL_TOKEN: "stale-grant" } },
          },
          futureTopLevelKey: { keep: true },
        }),
      );
      const restore = ensureAntigravityComputerMcp(null, { HOME: home });
      expect(readConfig(home).mcpServers).toEqual({
        "sqlite-helper": { command: "sqlite-mcp-server", args: ["/db"] },
        ...staticEntries,
      });

      restore();
      expect(readConfig(home)).toEqual({
        mcpServers: { "sqlite-helper": { command: "sqlite-mcp-server", args: ["/db"] } },
        futureTopLevelKey: { keep: true },
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("advertises computerMcp only on full-auto instances, and never localComputerMcp", async () => {
    const fullAuto = await AntigravityDriver.create({
      instanceId: "agy-caps-full",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    const acceptEdits = await AntigravityDriver.create({
      instanceId: "agy-caps-safe",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      expect(fullAuto.adapter.capabilities.computerMcp).toBe(true);
      // accept-edits print mode auto-denies tools that would prompt, so a
      // mount there could never fire — the capability must not be offered.
      expect(acceptEdits.adapter.capabilities.computerMcp).toBe(false);
      // The host desktop needs per-action human approval; print mode has no
      // approval channel in any mode.
      expect(fullAuto.adapter.capabilities.localComputerMcp).toBeUndefined();
      expect(acceptEdits.adapter.capabilities.localComputerMcp).toBeUndefined();
      // so the composer offers no Ask for approval chip either
      expect(fullAuto.adapter.capabilities.askApproval).toBe(false);
      expect(acceptEdits.adapter.capabilities.askApproval).toBe(false);
      expect(fullAuto.adapter.capabilities.agentsMcp).toBe(true);
      expect(acceptEdits.adapter.capabilities.agentsMcp).toBe(true);
    } finally {
      await fullAuto.dispose();
      await acceptEdits.dispose();
    }
  });

  it("uses the spawned CLI's HOME and restores the prior config when the turn exits", async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const home = mkdtempSync(join(tmpdir(), "omb-agy-mcpturn-"));
    const dump = join(home, "mcp-at-spawn.json");
    const original = JSON.stringify({ mcpServers: { "sqlite-helper": { command: "sqlite-mcp-server", args: ["/db"] } } });
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    writeFileSync(configPath(home), original);
    const instance = await AntigravityDriver.create({
      instanceId: "agy-mcp-turn",
      displayName: undefined,
      environment: { HOME: home, FAKE_AGY_DELAY_MS: "100", FAKE_AGY_MCP_DUMP: dump },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({
        threadId: "t-mcp-on",
        text: "click things",
        integrations: boxIntegrations,
      });
      // sendTurn resolves after the child is spawned; the write happens
      // synchronously before that spawn, so this IS the spawn-time content.
      const mounted = readConfig(home);
      expect(mounted.mcpServers[ANTIGRAVITY_COMPUTER_MCP_KEY]).toEqual(boxEntry());
      expect(mounted.mcpServers["sqlite-helper"]).toEqual({ command: "sqlite-mcp-server", args: ["/db"] });
      await recorder.until((e) => e.type === "turn.completed");
      expect(JSON.parse(readFileSync(dump, "utf8")).mcpServers[ANTIGRAVITY_COMPUTER_MCP_KEY]).toEqual(boxEntry());
      await expect.poll(() => readFileSync(configPath(home), "utf8")).toBe(original);
    } finally {
      recorder.stop();
      await instance.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("runs computer-less turns side by side, each child carrying its own identity in env", async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const home = mkdtempSync(join(tmpdir(), "omb-agy-mcpshared-"));
    const hold = join(home, "hold");
    const original = JSON.stringify({ mcpServers: { "sqlite-helper": { command: "sqlite-mcp-server" } }, futureTopLevelKey: { keep: true } });
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    writeFileSync(configPath(home), original);
    const python = await createIn(home, "python", { FAKE_AGY_HOLD_FILE: hold, FAKE_AGY_DUMP: join(home, "python.json") });
    const teacher = await createIn(home, "teacher", { FAKE_AGY_HOLD_FILE: hold, FAKE_AGY_DUMP: join(home, "teacher.json") });
    const pythonRecorder = recordEvents(python.adapter);
    const teacherRecorder = recordEvents(teacher.adapter);
    try {
      await python.adapter.sendTurn({ threadId: "t-python", text: "one", integrations: botIntegrations("python") });
      void teacher.adapter.sendTurn({ threadId: "t-teacher", text: "two", integrations: botIntegrations("teacher") });
      await expect.poll(() => existsSync(join(home, "teacher.json")), { timeout: 3_000 }).toBe(true);
      await expect.poll(() => existsSync(join(home, "python.json")), { timeout: 3_000 }).toBe(true);
      expect([...pythonRecorder.events, ...teacherRecorder.events].some((event) => event.type === "turn.completed")).toBe(false);

      for (const bot of ["python", "teacher"]) {
        const { env } = JSON.parse(readFileSync(join(home, `${bot}.json`), "utf8"));
        expect(env).toMatchObject({ OMB_BOT_ID: bot, OMB_THREAD_ID: `t-${bot}`, OMB_COMMS_TOKEN: "comms-tok", OMB_TERMINAL_TOKEN: `grant-${bot}` });
        expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
      }
      const mounted = readFileSync(configPath(home), "utf8");
      expect(mounted).not.toContain("OMB_");
      expect(JSON.parse(mounted)).toEqual({
        mcpServers: { "sqlite-helper": { command: "sqlite-mcp-server" }, ...staticEntries },
        futureTopLevelKey: { keep: true },
      });

      writeFileSync(hold, "");
      await pythonRecorder.until((event) => event.type === "turn.completed");
      await teacherRecorder.until((event) => event.type === "turn.completed");
      expect(pythonRecorder.events.at(-1)).toMatchObject({ ok: true });
      expect(teacherRecorder.events.at(-1)).toMatchObject({ ok: true });
      // each chat's standby keeps Wink's entries mounted until it is retired
      expect(JSON.parse(readFileSync(configPath(home), "utf8")).mcpServers).toEqual({ "sqlite-helper": { command: "sqlite-mcp-server" }, ...staticEntries });
      await python.dispose();
      await teacher.dispose();
      await expect.poll(() => readFileSync(configPath(home), "utf8")).toBe(original);
    } finally {
      writeFileSync(hold, "");
      pythonRecorder.stop();
      teacherRecorder.stop();
      await python.dispose();
      await teacher.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("gives the agents token precedence over the terminal's in the child env", async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const home = mkdtempSync(join(tmpdir(), "omb-agy-token-"));
    const integrations = botIntegrations("python");
    integrations.agents.env.OMB_COMMS_TOKEN = "agents-tok";
    integrations.terminal.env.OMB_COMMS_TOKEN = "global-tok";
    const instance = await createIn(home, "token", { FAKE_AGY_DUMP: join(home, "token.json") });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ threadId: "t-python", text: "one", integrations });
      await recorder.until((event) => event.type === "turn.completed");
      const { env } = JSON.parse(readFileSync(join(home, "token.json"), "utf8"));
      expect(env).toMatchObject({ OMB_COMMS_TOKEN: "agents-tok", OMB_TERMINAL_TOKEN: "grant-python", OMB_TERMINAL_URL: "http://127.0.0.1:9" });
    } finally {
      recorder.stop();
      await instance.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each(["", "0", "1"])("hands the agents proxy catalog flag %s through agy's env", async (flag) => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    vi.stubEnv("ORBIT_WINK_TOOL_CATALOG", flag);
    const home = mkdtempSync(join(tmpdir(), "omb-agy-catalog-"));
    const instance = await createIn(home, "catalog", { FAKE_AGY_DUMP: join(home, "catalog.json") });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ threadId: "t-python", text: "one", integrations: botIntegrations("python") });
      await recorder.until((event) => event.type === "turn.completed");
      const { env } = JSON.parse(readFileSync(join(home, "catalog.json"), "utf8"));
      expect(env.OMB_WINK_TOOL_CATALOG).toBe(flag === "0" ? undefined : "1");
      expect(env.OMB_BOT_ID).toBe("python");
    } finally {
      vi.unstubAllEnvs();
      recorder.stop();
      await instance.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps the Wink tool schemas Gemini loads every call inside the budget", async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    vi.stubEnv("ORBIT_WINK_TOOL_CATALOG", "");
    const home = mkdtempSync(join(tmpdir(), "omb-agy-budget-"));
    const instance = await createIn(home, "budget", { FAKE_AGY_DUMP: join(home, "budget.json") });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ threadId: "t-agents-budget", text: "hi", integrations: { agents: { command: process.execPath, args: [SPAWNED_PROXIES.agents], env: AGENTS_IDENTITY } } });
      await recorder.until((event) => event.type === "turn.completed");
      // the static mcp_config entry's proxy inherits agy's env, so the dump is what it reads
      const tools = await listAgentsTools(JSON.parse(readFileSync(join(home, "budget.json"), "utf8")).env);
      expectAgentsBudget("Gemini", tools, 17_500);
    } finally {
      vi.unstubAllEnvs();
      recorder.stop();
      await instance.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("names a catalog call's tool row after the real tool, as a direct call would be", async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const home = mkdtempSync(join(tmpdir(), "omb-agy-catalog-row-"));
    const conversation_id = "00000000-0000-4000-8000-000000000000";
    type Parameters = { query: string } | { name: string; arguments: Record<string, string> };
    const step = (step_index: number, state: string, tool_name: string, parameters: Parameters) =>
      ({ event: "step_update", step_update: { conversation_id, step_index, state, step_type: "tool", tool_name, tool_info: { name: tool_name, parameters } } });
    const call = { name: "generate_image", arguments: { prompt: "a cat" } };
    const replay = [
      { event: "init", conversation_id, init: { cwd: home, permission_mode: "always-proceed" } },
      step(0, "ACTIVE", "find_wink_tool", { query: "image" }),
      step(0, "DONE", "find_wink_tool", { query: "image" }),
      step(1, "ACTIVE", "call_wink_tool", call),
      step(1, "DONE", "call_wink_tool", call),
      step(2, "ACTIVE", "call_wink_tool", { name: "react", arguments: {} }),
      step(2, "ERROR", "call_wink_tool", { name: "react", arguments: {} }),
      { event: "step_update", step_update: { conversation_id, step_index: 3, state: "DONE", step_type: "agent_response", text_delta: "Made it." } },
      { event: "result", result: { conversation_id, status: "SUCCESS", response: "Made it." } },
    ];
    const instance = await createIn(home, "catalog-row", { FAKE_AGY_REPLAY: JSON.stringify(replay) });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ threadId: "t-catalog-row", text: "draw a cat", integrations: botIntegrations("python") });
      await recorder.until((event) => event.type === "turn.completed");
      const titles = recorder.events.flatMap((event) => (event.type === "item.started" ? [event.title] : []));
      // react is loaded directly, so the gateway refuses it and the row keeps the gateway's name
      expect(titles).toEqual(["find_wink_tool", "generate_image", "call_wink_tool"]);
    } finally {
      recorder.stop();
      await instance.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps a computer turn exclusive, and queues later turns behind a waiting one", async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const home = mkdtempSync(join(tmpdir(), "omb-agy-mcplease-"));
    const holdShared = join(home, "hold-shared");
    const holdComputer = join(home, "hold-computer");
    const computerDump = join(home, "computer.json");
    const laterDump = join(home, "later.json");
    const shared = await createIn(home, "shared", { FAKE_AGY_HOLD_FILE: holdShared });
    const computer = await createIn(home, "computer", { FAKE_AGY_HOLD_FILE: holdComputer, FAKE_AGY_MCP_DUMP: computerDump });
    const later = await createIn(home, "later", { FAKE_AGY_MCP_DUMP: laterDump });
    const computerRecorder = recordEvents(computer.adapter);
    const laterRecorder = recordEvents(later.adapter);
    try {
      await shared.adapter.sendTurn({ threadId: "t-mcp-shared", text: "first" });
      let computerSpawned = false;
      const computerTurn = computer.adapter.sendTurn({ threadId: "t-mcp-computer", text: "click", integrations: boxIntegrations }).then((result) => {
        computerSpawned = true;
        return result;
      });
      await sleep(30);
      let laterSpawned = false;
      const laterTurn = later.adapter.sendTurn({ threadId: "t-mcp-later", text: "later" }).then((result) => {
        laterSpawned = true;
        return result;
      });
      await sleep(200);
      expect(computerSpawned).toBe(false);
      expect(laterSpawned).toBe(false);

      writeFileSync(holdShared, "");
      await computerTurn;
      await sleep(200);
      expect(laterSpawned).toBe(false);

      writeFileSync(holdComputer, "");
      await computerRecorder.until((event) => event.type === "turn.completed");
      await laterTurn;
      await laterRecorder.until((event) => event.type === "turn.completed");

      expect(JSON.parse(readFileSync(computerDump, "utf8")).mcpServers).toEqual({
        ...staticEntries,
        [ANTIGRAVITY_COMPUTER_MCP_KEY]: boxEntry(),
      });
      expect(JSON.parse(readFileSync(laterDump, "utf8")).mcpServers).toEqual(staticEntries);
      // the later chat's standby holds the shared mount; the computer turn left none
      expect(JSON.parse(readFileSync(configPath(home), "utf8")).mcpServers).toEqual(staticEntries);
      await shared.dispose();
      await later.dispose();
      await expect.poll(() => existsSync(configPath(home))).toBe(false);
    } finally {
      writeFileSync(holdShared, "");
      writeFileSync(holdComputer, "");
      computerRecorder.stop();
      laterRecorder.stop();
      await shared.dispose();
      await computer.dispose();
      await later.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("a Stop during the lock wait never spawns the turn and completes it as interrupted", async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const home = mkdtempSync(join(tmpdir(), "omb-agy-mcpwaitstop-"));
    const hold = join(home, "hold");
    const waitingReady = join(home, "waiting.ready");
    const computer = await createIn(home, "holder", { FAKE_AGY_HOLD_FILE: hold });
    const waiting = await createIn(home, "waiting", { FAKE_AGY_READY_FILE: waitingReady });
    const computerRecorder = recordEvents(computer.adapter);
    const waitingRecorder = recordEvents(waiting.adapter);
    try {
      await computer.adapter.sendTurn({ threadId: "t-mcp-holder", text: "click", integrations: boxIntegrations });
      const waitingTurn = waiting.adapter.sendTurn({ threadId: "t-mcp-waiting", text: "hi" });
      await sleep(50);
      expect(waiting.adapter.hasSession("t-mcp-waiting")).toBe(true);
      await waiting.adapter.interruptTurn("t-mcp-waiting");
      await waitingRecorder.until((event) => event.type === "turn.completed", 3_000);

      const { turnId } = await waitingTurn;
      expect(waitingRecorder.events.map((event) => event.type)).toEqual(["turn.started", "turn.completed"]);
      expect(waitingRecorder.events.every((event) => event.turnId === turnId)).toBe(true);
      expect(waitingRecorder.events.at(-1)).toMatchObject({ ok: false, stopReason: "interrupted" });
      expect(waiting.adapter.hasSession("t-mcp-waiting")).toBe(false);

      writeFileSync(hold, "");
      await computerRecorder.until((event) => event.type === "turn.completed");
      await sleep(300);
      expect(existsSync(waitingReady)).toBe(false);
      await expect.poll(() => existsSync(configPath(home))).toBe(false);
    } finally {
      writeFileSync(hold, "");
      computerRecorder.stop();
      waitingRecorder.stop();
      await computer.dispose();
      await waiting.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("a note helper runs on its own empty MCP config, so a computer turn starts beside it", async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const home = mkdtempSync(join(tmpdir(), "omb-agy-mcpyield-"));
    const holdHelper = join(home, "hold-helper");
    const holdComputer = join(home, "hold-computer");
    const helperReady = join(home, "helper.ready");
    const computerReady = join(home, "computer.ready");
    const helperDump = join(home, "helper.json");
    const helper = await createIn(home, "helper", { FAKE_AGY_HOLD_FILE: holdHelper, FAKE_AGY_READY_FILE: helperReady, FAKE_AGY_MCP_DUMP: helperDump });
    const computer = await createIn(home, "computer", { FAKE_AGY_HOLD_FILE: holdComputer, FAKE_AGY_READY_FILE: computerReady });
    const computerRecorder = recordEvents(computer.adapter);
    try {
      const notes = helper.generateText!("notes").catch((error: unknown) => error);
      await expect.poll(() => existsSync(helperReady)).toBe(true);
      await computer.adapter.sendTurn({ threadId: "t-mcp-yield", text: "click", integrations: boxIntegrations });
      await expect.poll(() => existsSync(computerReady), { timeout: 1_000 }).toBe(true);
      expect(readConfig(home).mcpServers[ANTIGRAVITY_COMPUTER_MCP_KEY]).toEqual(boxEntry());

      writeFileSync(holdHelper, "");
      expect(await notes).toBe("done from fake agy");
      const seen = readFileSync(helperDump, "utf8");
      expect(JSON.parse(seen)).toEqual({ mcpServers: {} });
      expect(seen).not.toContain("box-tok");

      writeFileSync(holdComputer, "");
      await computerRecorder.until((event) => event.type === "turn.completed");
      expect(computerRecorder.events.at(-1)).toMatchObject({ ok: true });
    } finally {
      writeFileSync(holdHelper, "");
      writeFileSync(holdComputer, "");
      computerRecorder.stop();
      await helper.dispose();
      await computer.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("reads a note helper's quota failure from the result error", async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const home = mkdtempSync(join(tmpdir(), "omb-agy-notelimit-"));
    const helper = await createIn(home, "limited", { FAKE_AGY_RESULT_ERROR: "RESOURCE_EXHAUSTED (code 429): Quota exceeded for quota metric Generate requests." });
    try {
      await expect(helper.generateText!("notes")).rejects.toThrow("Account text rate limit");
    } finally {
      await helper.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("holds a note helper after a sign-in rejection in the result error", async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const home = mkdtempSync(join(tmpdir(), "omb-agy-signedout-"));
    const helper = await createIn(home, "signed-out", { FAKE_AGY_RESULT_ERROR: "UNAUTHENTICATED (code 401): Sign in again." });
    const usage = { limits: new Map(), save: () => {}, signedOut: new Set<string>() };
    try {
      await expect(noteGenerator([], undefined, helper, usage)!("notes", new AbortController().signal)).rejects.toThrow("UNAUTHENTICATED (code 401)");
      expect(noteGenerator([], undefined, helper, usage)).toBeNull();
    } finally {
      await helper.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("writes notes on the bot's chat model only when the account is denied the text model", async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const home = mkdtempSync(join(tmpdir(), "omb-agy-denied-"));
    const spawn = vi.spyOn(procs, "spawnCli");
    const models = () => spawn.mock.calls.flatMap(([, args]) => args.includes("--model") ? [args[args.indexOf("--model") + 1]] : []);
    const allowed = await createIn(home, "allowed");
    const denied = await createIn(home, "denied", { FAKE_AGY_DENIED_MODEL: "gemini-4-hydrogen-low" });
    try {
      await expect(summaryInstance(allowed, "gemini-4-carbon-low").generateText!("notes")).resolves.toBe("done from fake agy");
      expect(models()).toEqual(["gemini-4-hydrogen-low"]);
      spawn.mockClear();
      const own = summaryInstance(denied, "gemini-4-carbon-low");
      for (let i = 0; i < 2; i++) await expect(own.generateText!("notes")).resolves.toBe("done from fake agy");
      expect(models()).toEqual(["gemini-4-hydrogen-low", "gemini-4-carbon-low", "gemini-4-carbon-low"]);
    } finally {
      await allowed.dispose();
      await denied.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("reaps a child that hangs after result, restores the mount, and unblocks the next turn", async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const home = mkdtempSync(join(tmpdir(), "omb-agy-mcpreaper-"));
    const firstDump = join(home, "first.json");
    const secondDump = join(home, "second.json");
    const first = await AntigravityDriver.create({
      instanceId: "agy-mcp-zombie",
      displayName: undefined,
      environment: {
        HOME: home,
        FAKE_AGY_MCP_DUMP: firstDump,
        FAKE_AGY_POST_RESULT_DELAY_MS: "10000",
        FAKE_AGY_IGNORE_SIGTERM: "1",
      },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    const second = await AntigravityDriver.create({
      instanceId: "agy-mcp-after-zombie",
      displayName: undefined,
      environment: { HOME: home, FAKE_AGY_MCP_DUMP: secondDump },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    const firstRecorder = recordEvents(first.adapter);
    const secondRecorder = recordEvents(second.adapter);
    try {
      await first.adapter.sendTurn({ threadId: "t-mcp-zombie", text: "first", integrations: boxIntegrations });
      await firstRecorder.until((event) => event.type === "turn.completed");
      expect(readConfig(home).mcpServers[ANTIGRAVITY_COMPUTER_MCP_KEY]).toEqual(boxEntry());

      let secondSpawned = false;
      const secondTurn = second.adapter.sendTurn({ threadId: "t-mcp-after-zombie", text: "second" }).then((result) => {
        secondSpawned = true;
        return result;
      });
      if (process.platform !== "win32") {
        await new Promise((resolve) => setTimeout(resolve, 2_500));
        expect(secondSpawned).toBe(false);
      }
      await secondTurn;
      await secondRecorder.until((event) => event.type === "turn.completed");

      expect(JSON.parse(readFileSync(firstDump, "utf8")).mcpServers[ANTIGRAVITY_COMPUTER_MCP_KEY]).toEqual(boxEntry());
      expect(JSON.parse(readFileSync(secondDump, "utf8"))?.mcpServers?.[ANTIGRAVITY_COMPUTER_MCP_KEY]).toBeUndefined();
      expect(JSON.parse(readFileSync(configPath(home), "utf8")).mcpServers).toEqual(staticEntries);
      await second.dispose();
      await expect.poll(() => existsSync(configPath(home))).toBe(false);
    } finally {
      firstRecorder.stop();
      secondRecorder.stop();
      await first.dispose();
      await second.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  }, 10_000);

  it("force-reaps an interrupted child that ignores SIGTERM before result", async () => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    const home = mkdtempSync(join(tmpdir(), "omb-agy-mcpinterrupt-"));
    const readyFile = join(home, "ready");
    const first = await AntigravityDriver.create({
      instanceId: "agy-mcp-interrupted",
      displayName: undefined,
      environment: {
        HOME: home,
        FAKE_AGY_DELAY_MS: "10000",
        FAKE_AGY_IGNORE_SIGTERM: "1",
        FAKE_AGY_READY_FILE: readyFile,
      },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    const second = await AntigravityDriver.create({
      instanceId: "agy-mcp-after-interrupt",
      displayName: undefined,
      environment: { HOME: home },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    const secondRecorder = recordEvents(second.adapter);
    try {
      await first.adapter.sendTurn({ threadId: "t-mcp-interrupted", text: "first", integrations: boxIntegrations });
      expect(readConfig(home).mcpServers[ANTIGRAVITY_COMPUTER_MCP_KEY]).toEqual(boxEntry());
      await expect.poll(() => existsSync(readyFile), { timeout: 2_000 }).toBe(true);
      await first.adapter.interruptTurn("t-mcp-interrupted");

      let secondSpawned = false;
      const secondTurn = second.adapter.sendTurn({ threadId: "t-mcp-after-interrupt", text: "second" }).then((result) => {
        secondSpawned = true;
        return result;
      });
      if (process.platform !== "win32") {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        expect(secondSpawned).toBe(false);
      }
      await secondTurn;
      await secondRecorder.until((event) => event.type === "turn.completed");
      expect(JSON.parse(readFileSync(configPath(home), "utf8")).mcpServers).toEqual(staticEntries);
      await second.dispose();
      await expect.poll(() => existsSync(configPath(home)), { timeout: 6_000 }).toBe(false);
    } finally {
      secondRecorder.stop();
      await first.dispose();
      await second.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  }, 10_000);

  describe("standby agy for the chat's next turn", () => {
    let dir: string;
    let log: string;
    let dump: string;
    let cli: string;
    let instances: ProviderInstance[];
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    /** Turn processes in the order each logged its start, before any prompt: two quick starts can log in either order. */
    const spawns = (): Array<{ pid: number; argv: string[] }> =>
      existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
    const make = async (name: string, environment: Record<string, string> = {}) => {
      const instance = await AntigravityDriver.create({
        instanceId: `agy-standby-${name}`,
        displayName: undefined,
        environment: { HOME: dir, ...environment },
        enabled: true,
        config: { cli: `"${process.execPath}" "${cli}"`, fullAuto: true },
      });
      instances.push(instance);
      return instance;
    };
    const turn = async (instance: ProviderInstance, input: Parameters<ProviderInstance["adapter"]["sendTurn"]>[0]) => {
      const recorder = recordEvents(instance.adapter);
      try {
        const { turnId } = await instance.adapter.sendTurn(input);
        await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
        const events = recorder.events.filter((event) => event.turnId === turnId);
        const served = JSON.parse(readFileSync(dump, "utf8"));
        const session = events.find((event) => event.type === "session.started") as { sessionId: string } | undefined;
        return { events, cursor: session?.sessionId, pid: Number(served.env.WRAP_PID), prompt: served.prompt as string };
      } finally {
        recorder.stop();
      }
    };
    /** Turn processes in spawn order. */
    const started = (spawn: MockInstance<typeof procs.spawnCli>): number[] =>
      spawn.mock.calls.flatMap(([, args], i) => (args.includes("--input-format") ? [spawn.mock.results[i]!.value.pid] : []));
    const standbyAfter = async (count: number) => {
      await expect.poll(() => spawns().length, { timeout: 5_000 }).toBe(count);
      return spawns()[count - 1]!;
    };
    const chat = { threadId: "t-standby", integrations: botIntegrations("python") };

    beforeEach(() => {
      ensureDirs();
      dir = mkdtempSync(join(tmpdir(), "omb-agy-standby-"));
      log = join(dir, "spawns.ndjson");
      dump = join(dir, "dump.json");
      const fake = oldOfflineAgy(dir, join(dir, "calls.txt"), { FAKE_AGY_DUMP: dump, FAKE_AGY_HOLD_FILE: join(dir, "go") });
      writeFileSync(join(dir, "go"), "");
      cli = join(dir, "spawn-log.cjs");
      writeFileSync(cli, `
if (process.argv.includes("--input-format")) {
  require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) }) + "\\n");
  process.env.WRAP_PID = String(process.pid);
}
require(${JSON.stringify(fake)});
`);
      instances = [];
    });

    afterEach(async () => {
      for (const instance of instances) await instance.dispose();
      // A closing standby still holds a slot until its process exits.
      await warmPool.closeAll("standby test teardown");
      rmSync(dir, { recursive: true, force: true });
    });

    it("runs the next turn on the agy started on its conversation after the last one", async () => {
      const instance = await make("reuse");
      const first = await turn(instance, { ...chat, text: "one" });
      const standby = await standbyAfter(2);
      expect(standby.argv[standby.argv.indexOf("--conversation") + 1]).toBe(first.cursor);

      const second = await turn(instance, { ...chat, text: "two", resumeCursor: first.cursor });
      expect(second.pid).toBe(standby.pid);
      expect(second.prompt).toBe("two");
      expect(second.cursor).toBe(first.cursor);
      expect(second.events.map((event) => event.type)).toEqual(first.events.map((event) => event.type));
      // and the turn after it gets its own
      await standbyAfter(3);
    });

    it.each([
      ["model", { model: "gemini-4-neon-low" }],
      ["effort", { effort: "high" as const }],
      ["folder", { cwd: tmpdir() }],
      ["permissions", { readOnly: true as const }],
      ["tools", { integrations: botIntegrations("teacher") }],
      ["cursor", { resumeCursor: "conv-elsewhere" }],
    ])("starts a fresh agy when the %s changed, and retires the standby", async (_change, change) => {
      const instance = await make("refuse");
      const first = await turn(instance, { ...chat, text: "one" });
      const standby = await standbyAfter(2);
      const second = await turn(instance, { ...chat, text: "two", resumeCursor: first.cursor, ...change });
      expect(second.pid).not.toBe(standby.pid);
      expect(second.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
      expect(alive(standby.pid)).toBe(false);
    });

    it("keeps no standby after a stopped turn", async () => {
      const instance = await make("stop");
      const first = await turn(instance, { ...chat, text: "one" });
      const standby = await standbyAfter(2);
      rmSync(join(dir, "go"));
      const recorder = recordEvents(instance.adapter);
      try {
        await instance.adapter.sendTurn({ ...chat, text: "two", resumeCursor: first.cursor });
        await expect.poll(() => existsSync(dump) && JSON.parse(readFileSync(dump, "utf8")).prompt, { timeout: 5_000 }).toBe("two");
        await instance.adapter.interruptTurn(chat.threadId);
        await recorder.until((event) => event.type === "turn.completed");
      } finally {
        recorder.stop();
      }
      expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", stopReason: "interrupted" });
      await expect.poll(() => alive(standby.pid), { timeout: 5_000 }).toBe(false);
      writeFileSync(join(dir, "go"), "");
      const third = await turn(instance, { ...chat, text: "three", resumeCursor: first.cursor });
      expect(third.pid).not.toBe(standby.pid);
      expect(spawns()).toHaveLength(3);
    });

    it("waits for the owner before a webhook computer turn and resumes the same conversation", async () => {
      const instance = await make("separate");
      const owner = botIntegrations("python");
      const hook = botIntegrations("python");
      hook.agents.env.OMB_COMMS_TOKEN = hook.terminal.env.OMB_COMMS_TOKEN = "separate-token";
      const threadId = owner.agents.env.OMB_THREAD_ID;
      const cwd = testHome();
      const first = await turn(instance, { threadId, cwd, text: "owner", integrations: owner });
      const standby = await standbyAfter(2);
      expect(standby.argv[standby.argv.indexOf("--conversation") + 1]).toBe(first.cursor);
      expect(alive(standby.pid)).toBe(true);
      rmSync(join(dir, "go"));
      const active = turn(instance, { threadId, cwd, text: "working", resumeCursor: first.cursor, integrations: owner });
      await expect.poll(() => JSON.parse(readFileSync(dump, "utf8")).prompt).toBe("working");
      const pending = turn(instance, {
        threadId: "webhook-separate", cwd, text: "webhook", hosted: true, webhook: true, attended: false,
        integrations: { ...hook, ...boxIntegrations },
      });
      try {
        expect(instance.adapter.hasSession("webhook-separate")).toBe(true);
        expect(instance.adapter.hasSession(threadId)).toBe(true);
        expect(alive(standby.pid)).toBe(true);
        expect(spawns()).toHaveLength(2);
      } finally {
        writeFileSync(join(dir, "go"), "");
      }
      const working = await active;
      expect(working.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
      expect(working.pid).toBe(standby.pid);
      const fresh = await pending;
      expect(fresh.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
      expect(fresh.pid).not.toBe(standby.pid);
      expect(JSON.parse(readFileSync(dump, "utf8")).env.OMB_COMMS_TOKEN).toBe("separate-token");
      const next = await turn(instance, { threadId, cwd, text: "next", resumeCursor: first.cursor, integrations: owner });
      expect(next.cursor).toBe(first.cursor);
      expect(next.pid).not.toBe(standby.pid);
    });

    it("retires an idle standby before a computer turn mounts its own config", async () => {
      const instance = await make("ordinary");
      await turn(instance, { ...chat, text: "one" });
      const standby = await standbyAfter(2);
      const computer = await make("computer");
      const clicked = await turn(computer, { threadId: "t-standby-computer", text: "click", integrations: boxIntegrations });
      expect(clicked.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
      expect(alive(standby.pid)).toBe(false);
      // a computer turn leaves none (its mount holds the box token): its exit restores the config instead of handing it over
      await vi.waitFor(() => expect(existsSync(join(dir, ".gemini", "config", "mcp_config.json"))).toBe(false));
      expect(spawns()).toHaveLength(3);
    });

    it("never rewrites agy's config while a chat runs on its standby and hands over to the next", async () => {
      const instance = await make("handoff");
      const config = join(dir, ".gemini", "config", "mcp_config.json");
      const first = await turn(instance, { ...chat, text: "one" });
      await standbyAfter(2);
      const before = readFileSync(config, "utf8");
      const changes: string[] = [];
      const watcher = watch(dirname(config), (event, name) => changes.push(`${event} ${name}`));
      try {
        await turn(instance, { ...chat, text: "two", resumeCursor: first.cursor });
        await standbyAfter(3);
        // fs.watch reports in order, so every earlier config write is in by the time this one is
        writeFileSync(join(dirname(config), "sentinel"), "");
        await vi.waitFor(() => expect(changes).toContain("rename sentinel"));
      } finally {
        watcher.close();
      }
      expect(changes.filter((change) => !change.endsWith("sentinel"))).toEqual([]);
      expect(readFileSync(config, "utf8")).toBe(before);
    });

    it("drops Wink's entries a crash left in agy's config when Wink starts again", async () => {
      const config = join(dir, ".gemini", "config", "mcp_config.json");
      mkdirSync(dirname(config), { recursive: true });
      const user = { "sqlite-helper": { command: "sqlite-mcp-server" } };
      // the crashed run's mount, never restored
      ensureAntigravityComputerMcp(null, { HOME: dir });
      writeFileSync(config, JSON.stringify({ mcpServers: { ...user, ...staticEntries }, futureTopLevelKey: { keep: true } }));
      await make("after-crash");
      expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({ mcpServers: user, futureTopLevelKey: { keep: true } });
    });

    it("keeps a user's own openmausbot-* server in its place through start, turns and quit", async () => {
      const config = join(dir, ".gemini", "config", "mcp_config.json");
      mkdirSync(dirname(config), { recursive: true });
      const user = { zeta: { command: "zeta" }, "openmausbot-my-notes": { command: "notes" }, alpha: { command: "alpha" } };
      writeFileSync(config, JSON.stringify({ mcpServers: user }));
      const servers = () => JSON.parse(readFileSync(config, "utf8")).mcpServers;
      const instance = await make("user-prefix");
      expect(Object.keys(servers())).toEqual(Object.keys(user));
      await turn(instance, { ...chat, text: "one" });
      await standbyAfter(2);
      expect(Object.keys(servers())).toEqual([...Object.keys(user), ...Object.keys(staticEntries)]);
      await instance.dispose();
      await vi.waitFor(() => expect(Object.keys(servers())).toEqual(Object.keys(user)));
      expect(servers()).toEqual(user);
    });

    it.each([
      ["added", (servers: Record<string, unknown>) => ({ ...servers, omega: { command: "omega" } })],
      ["edited", (servers: Record<string, unknown>) => ({ ...servers, alpha: { command: "alpha", args: ["--v2"] } })],
      ["removed", ({ alpha: _alpha, ...servers }: Record<string, unknown>) => servers],
    ])("starts a fresh agy when the user's MCP server list was %s, and retires the standby", async (_change, change) => {
      const config = join(dir, ".gemini", "config", "mcp_config.json");
      mkdirSync(dirname(config), { recursive: true });
      writeFileSync(config, JSON.stringify({ mcpServers: { alpha: { command: "alpha" } } }));
      const instance = await make("mcp-list");
      const first = await turn(instance, { ...chat, text: "one" });
      const standby = await standbyAfter(2);
      const mounted = JSON.parse(readFileSync(config, "utf8"));
      writeFileSync(config, JSON.stringify({ ...mounted, mcpServers: change(mounted.mcpServers) }));
      const second = await turn(instance, { ...chat, text: "two", resumeCursor: first.cursor });
      expect(second.pid).not.toBe(standby.pid);
      expect(second.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
      expect(alive(standby.pid)).toBe(false);
    });

    it("retires the standby when agy's account changes outside Wink", async () => {
      const logs = join(dir, ".gemini", "antigravity-cli", "log");
      mkdirSync(logs, { recursive: true });
      const signInAs = (email: string, stamp: string) => writeFileSync(
        join(logs, `cli-20261125_${stamp}.log`),
        `I1125 10:47:13.5 261 server_oauth.go:221] applyAuthResult: email=${email}, authMethod=consumer, quotaProject=\n`,
      );
      signInAs("ed@example.com", "100000");
      const instance = await make("account");
      const first = await turn(instance, { ...chat, text: "one" });
      const standby = await standbyAfter(2);
      signInAs("other@example.com", "110000");
      expect((await instance.snapshot({ refresh: true })).account).toBe("other@example.com");
      const second = await turn(instance, { ...chat, text: "two", resumeCursor: first.cursor });
      expect(second.pid).not.toBe(standby.pid);
      expect(second.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
      expect(alive(standby.pid)).toBe(false);
    });

    it("retires the standby on dispose", async () => {
      const instance = await make("dispose");
      await turn(instance, { ...chat, text: "one" });
      const standby = await standbyAfter(2);
      await instance.dispose();
      await expect.poll(() => alive(standby.pid), { timeout: 5_000 }).toBe(false);
    });

    describe("prepared on chat open", () => {
      const open = (instance: ProviderInstance, focus: Partial<PrepareFocus> = {}) =>
        instance.prepare?.(undefined, { threadId: chat.threadId, fresh: { integrations: chat.integrations }, ...focus });

      it("runs a new chat's first turn on the agy its prewarm started, with the prompt a cold spawn gets", async () => {
        const instance = await make("open");
        await open(instance);
        await expect.poll(() => spawns().length, { timeout: 5_000 }).toBe(1);
        const standby = spawns()[0]!;
        expect(standby.argv).not.toContain("--conversation");
        // nothing reaches agy before Send
        expect(existsSync(dump)).toBe(false);
        // notes saved after the prewarm ride this turn's system text
        const first = await turn(instance, { ...chat, text: "one", system: "Notes: saved after open" });
        expect(first.pid).toBe(standby.pid);
        expect(first.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
        const cold = await turn(await make("cold"), { ...chat, threadId: "t-standby-cold", text: "one", system: "Notes: saved after open" });
        expect(first.prompt).toBe(cold.prompt);
        expect(first.prompt).toContain("Notes: saved after open");
      });

      it.each([
        ["model", { model: "gemini-4-neon-low" }],
        ["effort", { effort: "high" as const }],
        ["folder", { cwd: tmpdir() }],
        ["prompt directory", { system: "한".repeat(70_000) }],
      ])("retires the prepared agy when the %s changed before Send", async (_change, change) => {
        const instance = await make("open-refuse");
        await open(instance);
        await expect.poll(() => spawns().length, { timeout: 5_000 }).toBe(1);
        const standby = spawns()[0]!;
        const first = await turn(instance, { ...chat, text: "one", ...change });
        expect(first.pid).not.toBe(standby.pid);
        expect(first.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
        expect(alive(standby.pid)).toBe(false);
      });

      it("swaps the prepared agy when the chat's model changes on open", async () => {
        const instance = await make("open-swap");
        await open(instance);
        await expect.poll(() => spawns().length, { timeout: 5_000 }).toBe(1);
        const stale = spawns()[0]!;
        await open(instance, { model: "gemini-4-neon-low" });
        await expect.poll(() => spawns().length, { timeout: 5_000 }).toBe(2);
        await expect.poll(() => alive(stale.pid), { timeout: 5_000 }).toBe(false);
        const first = await turn(instance, { ...chat, text: "one", model: "gemini-4-neon-low" });
        expect(first.pid).toBe(spawns()[1]!.pid);
      });

      it("starts one agy per chat however often it is opened, and a third chat retires the least recently opened", async () => {
        const instance = await make("open-cap");
        const spawn = vi.spyOn(procs, "spawnCli");
        try {
          // a prepare has spawned its agy, or never will, by the time it resolves
          await open(instance);
          await open(instance);
          await open(instance, { threadId: "t-standby-2" });
          await open(instance, { threadId: "t-standby-3" });
          const pids = started(spawn);
          expect(pids).toHaveLength(3);
          await expect.poll(() => pids.map(alive), { timeout: 5_000 }).toEqual([false, true, true]);
          const third = await turn(instance, { ...chat, threadId: "t-standby-3", text: "one" });
          expect(third.pid).toBe(pids[2]);
        } finally {
          spawn.mockRestore();
        }
      });

      it("keeps the standby of a chat reopened after it when a background turn ends on a full pool", async () => {
        const instance = await make("open-focus");
        const spawn = vi.spyOn(procs, "spawnCli");
        const agys = () => spawn.mock.calls.filter(([, args]) => args.includes("--input-format"));
        const recorder = recordEvents(instance.adapter);
        rmSync(join(dir, "go"));
        try {
          const { turnId } = await instance.adapter.sendTurn({ ...chat, threadId: "t-focus-a", text: "a" });
          const child = spawn.mock.results[spawn.mock.calls.lastIndexOf(agys().at(-1)!)]!.value as ReturnType<typeof procs.spawnCli>;
          const closed = new Promise((done) => child.once("close", done));
          await expect.poll(() => existsSync(dump) && JSON.parse(readFileSync(dump, "utf8")).prompt, { timeout: 5_000 }).toBe("a");
          await open(instance, { threadId: "t-focus-b" });
          await open(instance, { threadId: "t-focus-c" });
          await open(instance, { threadId: "t-focus-b" });
          await standbyAfter(3);
          writeFileSync(join(dir, "go"), "");
          await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
          await closed;
          expect(agys()).toHaveLength(3);
          expect(started(spawn).slice(1).map(alive)).toEqual([true, true]);
          const b = await turn(instance, { ...chat, threadId: "t-focus-b", text: "b" });
          expect(b.pid).toBe(started(spawn)[1]);
        } finally {
          recorder.stop();
          spawn.mockRestore();
          writeFileSync(join(dir, "go"), "");
        }
      });

      it("starts the standby of a chat returned to mid-reply when it is opened after the reply", async () => {
        const instance = await make("open-return");
        const spawn = vi.spyOn(procs, "spawnCli");
        const agys = () => spawn.mock.calls.filter(([, args]) => args.includes("--input-format"));
        const recorder = recordEvents(instance.adapter);
        rmSync(join(dir, "go"));
        try {
          const { turnId } = await instance.adapter.sendTurn({ ...chat, threadId: "t-return-b", text: "b" });
          const child = spawn.mock.results[spawn.mock.calls.lastIndexOf(agys().at(-1)!)]!.value as ReturnType<typeof procs.spawnCli>;
          const closed = new Promise((done) => child.once("close", done));
          await expect.poll(() => existsSync(dump) && JSON.parse(readFileSync(dump, "utf8")).prompt, { timeout: 5_000 }).toBe("b");
          await open(instance, { threadId: "t-return-c" });
          await open(instance, { threadId: "t-return-d" });
          await standbyAfter(3);
          // a composer returned to mid-reply asks only once the reply ends
          writeFileSync(join(dir, "go"), "");
          await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
          await closed;
          expect(agys()).toHaveLength(3);
          const cursor = (recorder.events.find((event) => event.type === "session.started" && event.turnId === turnId) as { sessionId: string }).sessionId;
          await open(instance, { threadId: "t-return-b", fresh: undefined });
          const standby = await standbyAfter(4);
          expect(standby.argv[standby.argv.indexOf("--conversation") + 1]).toBe(cursor);
          await expect.poll(() => started(spawn).slice(1, 3).map(alive), { timeout: 5_000 }).toEqual([false, true]);
          const b = await turn(instance, { ...chat, threadId: "t-return-b", text: "again", resumeCursor: cursor });
          expect(b.pid).toBe(standby.pid);
        } finally {
          recorder.stop();
          spawn.mockRestore();
          writeFileSync(join(dir, "go"), "");
        }
      });

      it("leaves no standby after room turns, which never resume, so the next chat still gets one", async () => {
        const gemini = await make("room-turns");
        const spawn = vi.spyOn(procs, "spawnCli");
        const agys = () => spawn.mock.calls.filter(([, args]) => args.includes("--input-format"));
        try {
          for (const threadId of ["t-room-1", "t-room-2"]) {
            const recorder = recordEvents(gemini.adapter);
            try {
              const { turnId } = await gemini.adapter.sendTurn({ ...chat, threadId, text: threadId, hosted: true });
              const child = spawn.mock.results[spawn.mock.calls.lastIndexOf(agys().at(-1)!)]!.value as ReturnType<typeof procs.spawnCli>;
              const closed = new Promise((done) => child.once("close", done));
              await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
              await closed;
            } finally {
              recorder.stop();
            }
          }
          expect(agys()).toHaveLength(2);
          await open(gemini, { threadId: "t-room-chat" });
          expect(agys()).toHaveLength(3);
          await expect.poll(() => spawns().length, { timeout: 5_000 }).toBe(3);
          expect(spawns()[2]!.argv).not.toContain("--conversation");
          expect(alive(spawns()[2]!.pid)).toBe(true);
        } finally {
          spawn.mockRestore();
        }
      });

      it("starts none beside a running turn or for a chat that resumes", async () => {
        const instance = await make("open-busy");
        rmSync(join(dir, "go"));
        await instance.adapter.sendTurn({ ...chat, text: "one" });
        await expect.poll(() => existsSync(dump) && JSON.parse(readFileSync(dump, "utf8")).prompt, { timeout: 5_000 }).toBe("one");
        const spawn = vi.spyOn(procs, "spawnCli");
        try {
          await open(instance);
          await open(instance, { threadId: "t-standby-resume", fresh: undefined });
          expect(spawn).not.toHaveBeenCalled();
        } finally {
          spawn.mockRestore();
          writeFileSync(join(dir, "go"), "");
        }
      });

      it("retires the prepared agy when its bot switches engine, freeing the slot for the next chat", async () => {
        const gemini = await make("open-switch");
        const codex = { instanceId: "codex", adapter: {} };
        const store = new Store(() => ({ instanceId: gemini.instanceId, model: "gemini-4-neon" }));
        const routes = createBotRoutes({
          store, registry: { get: (id: string) => [gemini, codex].find((instance) => instance.instanceId === id) },
          checkedModelSelection: (selection: unknown) => ({ ok: true, selection }), wireBot: (bot: unknown) => bot,
        } as unknown as Parameters<typeof createBotRoutes>[0]);
        const [first, second, third] = [store.createBot(), store.createBot(), store.createBot()];
        await open(gemini, { threadId: first.threadId });
        await open(gemini, { threadId: second.threadId });
        await expect.poll(() => spawns().length, { timeout: 5_000 }).toBe(2);
        for (const bot of [first, second]) {
          const req = Readable.from([JSON.stringify({ modelSelection: { instanceId: "codex", model: "gpt-5" } })]) as IncomingMessage;
          await routes.patch(req, { writeHead: () => {}, end: () => {} } as unknown as ServerResponse, ["", bot.id] as RegExpMatchArray);
        }
        // a Stop or Delete now reaches only Codex
        for (const { pid } of spawns()) await expect.poll(() => alive(pid), { timeout: 5_000 }).toBe(false);
        // a slot frees on the child's close event, a beat after its pid dies
        await expect.poll(() => warmPool.stats().reserved, { timeout: 5_000 }).toBe(0);
        await open(gemini, { threadId: third.threadId });
        await expect.poll(() => spawns().length, { timeout: 5_000 }).toBe(3);
        expect(alive(spawns()[2]!.pid)).toBe(true);
        await gemini.dispose();
        await expect.poll(() => alive(spawns()[2]!.pid), { timeout: 5_000 }).toBe(false);
      });

      it("leaves no standby for a bot switched engine mid-reply, so the next chat still gets one", async () => {
        const gemini = await make("reply-switch");
        const codex = { instanceId: "codex", adapter: {} };
        const store = new Store(() => ({ instanceId: gemini.instanceId, model: "gemini-4-neon" }));
        const routes = createBotRoutes({
          store, registry: { get: (id: string) => [gemini, codex].find((instance) => instance.instanceId === id) },
          checkedModelSelection: (selection: unknown) => ({ ok: true, selection }), wireBot: (bot: unknown) => bot,
        } as unknown as Parameters<typeof createBotRoutes>[0]);
        const [first, second, third] = [store.createBot(), store.createBot(), store.createBot()];
        const spawn = vi.spyOn(procs, "spawnCli");
        const agys = () => spawn.mock.calls.filter(([, args]) => args.includes("--input-format"));
        try {
          for (const bot of [first, second]) {
            rmSync(join(dir, "go"));
            store.setActivity(bot.id, "working");
            const recorder = recordEvents(gemini.adapter);
            try {
              const { turnId } = await gemini.adapter.sendTurn({ ...chat, threadId: bot.threadId, text: bot.id });
              const child = spawn.mock.results[spawn.mock.calls.lastIndexOf(agys().at(-1)!)]!.value as ReturnType<typeof procs.spawnCli>;
              const closed = new Promise((done) => child.once("close", done));
              await expect.poll(() => existsSync(dump) && JSON.parse(readFileSync(dump, "utf8")).prompt, { timeout: 5_000 }).toBe(bot.id);
              const req = Readable.from([JSON.stringify({ modelSelection: { instanceId: "codex", model: "gpt-5" } })]) as IncomingMessage;
              await routes.patch(req, { writeHead: () => {}, end: () => {} } as unknown as ServerResponse, ["", bot.id] as RegExpMatchArray);
              writeFileSync(join(dir, "go"), "");
              await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
              store.setActivity(bot.id, "idle");
              await closed;
            } finally {
              recorder.stop();
            }
            expect(store.bot(bot.id)!.modelSelection.instanceId).toBe("codex");
          }
          expect(agys()).toHaveLength(2);
          await open(gemini, { threadId: third.threadId });
          expect(agys()).toHaveLength(3);
          await expect.poll(() => spawns().length, { timeout: 5_000 }).toBe(3);
          expect(alive(spawns()[2]!.pid)).toBe(true);
          await gemini.dispose();
          await expect.poll(() => alive(spawns()[2]!.pid), { timeout: 5_000 }).toBe(false);
        } finally {
          spawn.mockRestore();
          writeFileSync(join(dir, "go"), "");
        }
      });

      it("frees the slots of deleted rooms' standbys, so the next chat still gets one", async () => {
        const gemini = await make("room-delete");
        const store = new Store(() => ({ instanceId: gemini.instanceId, model: "gemini-4-neon" }));
        // index.ts's owner, with the bot's own pick for its account
        const unown = warmPool.setOwner("antigravityAgent", (key) => store.threadBots(key.threadId).some((bot) => bot.modelSelection.instanceId === key.instanceId));
        const routes = createGroupRoutes({ store, groupIsWorking: () => false, lastReply: new Map() } as unknown as Parameters<typeof createGroupRoutes>[0]);
        const [first, second, third] = [store.createBot(), store.createBot(), store.createBot()];
        try {
          for (const [i, bot] of [first, second].entries()) {
            const room = store.createGroup(bot.name, [bot.id], false, undefined, { defaultResponder: { kind: "member", botId: bot.id } });
            await turn(gemini, { ...chat, threadId: room.threadId, text: bot.id });
            await standbyAfter(2 * i + 2);
            await routes.remove({ writeHead: () => {}, end: () => {} } as unknown as ServerResponse, ["", room.id] as RegExpMatchArray);
          }
          const [, standby1, , standby2] = spawns();
          await open(gemini, { threadId: third.threadId });
          await expect.poll(() => spawns().length, { timeout: 5_000 }).toBe(5);
          expect(alive(spawns()[4]!.pid)).toBe(true);
          for (const { pid } of [standby1!, standby2!]) await expect.poll(() => alive(pid), { timeout: 5_000 }).toBe(false);
          await gemini.dispose();
          await expect.poll(() => alive(spawns()[4]!.pid), { timeout: 5_000 }).toBe(false);
        } finally {
          unown();
        }
      });

      it("retires the prepared agy on Stop (a bot delete stops its chat) and on dispose", async () => {
        const instance = await make("open-stop");
        await open(instance);
        await expect.poll(() => spawns().length, { timeout: 5_000 }).toBe(1);
        await instance.adapter.interruptTurn(chat.threadId);
        await expect.poll(() => alive(spawns()[0]!.pid), { timeout: 5_000 }).toBe(false);
        await open(instance);
        await expect.poll(() => spawns().length, { timeout: 5_000 }).toBe(2);
        await instance.dispose();
        await expect.poll(() => alive(spawns()[1]!.pid), { timeout: 5_000 }).toBe(false);
      });
    });

    // sign-in first: agy's sign-out is module state that outlives the registry
    it.each(["sign-in", "sign-out"] as const)("retires the standby before %s touches agy's saved sign-in", async (action) => {
      const keyring = fakeKeyring(dir);
      const registry = new ProviderRegistry([AntigravityDriver]);
      // a registry hold outlives disposeAll until a probe settles it, so each case is its own instance
      const id = `agy-standby-${action}`;
      try {
        await registry.load({ [id]: { driver: "antigravityAgent", config: { cli: `"${process.execPath}" "${cli}"`, fullAuto: true } } });
        await turn(registry.get(id)!, { ...chat, text: "one" });
        const standby = await standbyAfter(2);
        let aliveAtKeyring: boolean | undefined;
        const forget = keyring.forget.getMockImplementation()!;
        keyring.forget.mockImplementation(async (target) => {
          aliveAtKeyring = alive(standby.pid);
          return forget(target);
        });
        if (action === "sign-out") {
          expect(await registry.signOut(id)).toBe(true);
        } else {
          const login = vi.spyOn(registry.logins, "start").mockImplementation(() => {
            aliveAtKeyring = alive(standby.pid);
            return undefined as never;
          });
          await registry.startSignIn(id, false, "pc:").catch(() => {});
          expect(login).toHaveBeenCalled();
        }
        expect(aliveAtKeyring).toBe(false);
      } finally {
        await registry.disposeAll();
        rmSync(SIGNED_OUT_MARK, { force: true });
      }
    });
  });
});


describe("buildAntigravityTurnArgv", () => {
  it("gives a slow model a 60 minute print timeout", () => {
    const argv = buildAntigravityTurnArgv({ fullAuto: true, cwd: "/work" });
    expect(argv[argv.indexOf("--print-timeout") + 1]).toBe("60m");
  });
});

describe("Antigravity Windows long-prompt transport", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;

  const create = async (fullAuto = true) => {
    instance = await AntigravityDriver.create({
      instanceId: "agy-enametoolong",
      displayName: "Antigravity ENAMETOOLONG",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto },
    });
    recorder = recordEvents(instance.adapter);
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
  });

  afterEach(async () => {
    recorder?.stop();
    await instance?.dispose();
    delete process.env.FAKE_AGY_DUMP;
  });

  it("keeps the prompt off argv and under the Windows cmdline ceiling", () => {
    const userText = "paste-" + "字".repeat(12_000);
    const system = "persona-" + "A".repeat(8_000);
    const continuity = "continuity-" + "B".repeat(20_000);
    const combinedSystem = `${system}\n\n${continuity}`;
    const prompt = composeAntigravityPrompt(combinedSystem, userText);
    const cwd = "C:\\Users\\you\\Desktop\\Orbit-worker-antigravity-enametoolong\\workspaces\\thread";
    const argv = buildAntigravityTurnArgv({ fullAuto: true, cwd, model: "gemini-3.1-pro-high" });
    const stdinLine = antigravityStreamUserLine(prompt);
    const lengths = measureAntigravityTransportLengths({
      userText,
      system: combinedSystem,
      continuity,
      toolMcpConfigJson: JSON.stringify({ mcpServers: { "openmausbot-computer": { command: "node", args: ["proxy.js"] } } }),
      cli: "agy",
      argv,
      stdinLine,
    });

    // Lengths only — prove the old --print argv path would have blown CreateProcess.
    const legacyArgv = ["--print", prompt, ...argv];
    const legacyCmdline = estimateWin32CmdlineLength("agy", legacyArgv);
    expect(legacyCmdline).toBeGreaterThan(WIN32_CREATEPROCESS_CMDLINE_MAX);
    expect(lengths.totalArgvChars).toBeLessThan(WIN32_CREATEPROCESS_CMDLINE_MAX);
    expect(lengths.stdinBytes).toBeGreaterThan(20_000);
    expect(lengths.userTextChars).toBe(userText.length);
    expect(lengths.systemChars).toBe(combinedSystem.length);
    expect(lengths.continuityChars).toBe(continuity.length);
    expect(lengths.toolMcpConfigChars).toBeGreaterThan(0);
    expect(argv).not.toContain("--print");
    expect(argv).not.toContain(prompt);
    expect(JSON.parse(stdinLine).event).toBe("user");
  });

  it.each([
    ["system", "한🌙".repeat(40_000), "", true],
    ["replay", "system\r\n", "이전🌙".repeat(26_000), false],
    ["single message", "", "🌙".repeat(65_000), true],
  ] as const)("keeps the newest text inline and removes the private overflow for a large %s", async (kind, system, older, fullAuto) => {
    const cwd = mkdtempSync(join(DATA_DIR, "omb-agy-project-"));
    process.env.FAKE_AGY_DUMP = join(DATA_DIR, `overflow-${kind}.json`);
    const latest = "\n최신 질문 🌙\n<image path=\"C:\\사진\\moon.png\"/>";
    const text = older + latest;
    const spawn = vi.spyOn(procs, "spawnCli");
    try {
      await create(fullAuto);
      await instance.adapter.sendTurn({ threadId: "t-overflow", cwd, system, text, hosted: true });
      const args = spawn.mock.calls.find(([, argv]) => argv.includes("--input-format"))![1];
      expect(args).toContain(fullAuto ? "--dangerously-skip-permissions" : "accept-edits");
      const dirs = args.flatMap((arg, i) => arg === "--add-dir" ? [args[i + 1]!] : []);
      expect(dirs).toHaveLength(2);
      const dir = dirs[1]!;
      expect(dirs[0]).toBe(cwd);
      expect(dir.startsWith(cwd)).toBe(false);
      const systemFile = join(dir, "system.txt");
      const prefixFile = join(dir, "prefix.txt");
      if (system) expect(readFileSync(systemFile, "utf8")).toBe(system);
      const prefix = older ? readFileSync(prefixFile, "utf8") : "";
      await recorder.until((event) => event.type === "turn.completed");
      expect(existsSync(dir)).toBe(false);
      const prompt = JSON.parse(readFileSync(process.env.FAKE_AGY_DUMP!, "utf8")).prompt as string;
      expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(184_000);
      if (system) expect(prompt).toContain(systemFile);
      if (older) expect(prompt).toContain(prefixFile);
      const tail = prompt.slice(prompt.indexOf("\n\n") + 2);
      expect(tail.endsWith(latest)).toBe(true);
      expect(prefix + tail).toBe(text);
      if (kind === "system") expect(tail).toBe(text);
    } finally {
      spawn.mockRestore();
    }
  });

  it("refuses oversized read-only turns without granting file access", async () => {
    await create();
    await instance.adapter.sendTurn({ threadId: "t-guest", text: "한".repeat(70_000), readOnly: true });
    await recorder.until((event) => event.type === "turn.completed");
    expect(recorder.events.at(-1)).toMatchObject({ ok: false });
    expect(recorder.events).toContainEqual(expect.objectContaining({ type: "runtime.error", message: expect.stringMatching(/read-only/i) }));
  });

  it.each(["MAX_TOKENS", "STOP"])("accepts only a complete summary on a successful result with %s", async (finishReason) => {
    const previous = process.env.FAKE_AGY_REPLAY;
    const response = "SUMMARY\nUse teal for the theme. Change to";
    process.env.FAKE_AGY_REPLAY = JSON.stringify([{ event: "result", result: { status: "SUCCESS", response, finishReason } }]);
    try {
      await create();
      const reply = instance.generateText!("Summarize the chat.");
      if (finishReason === "STOP") await expect(reply).resolves.toBe(response);
      else await expect(reply).rejects.toThrow(/truncated/);
    } finally {
      if (previous === undefined) delete process.env.FAKE_AGY_REPLAY;
      else process.env.FAKE_AGY_REPLAY = previous;
    }
  });

  it("bounds an oversized summary in its private workspace", async () => {
    process.env.FAKE_AGY_DUMP = join(DATA_DIR, "summary.json");
    await create();
    await expect(instance.generateText!("Summarize " + "한🌙".repeat(40_000) + " end")).resolves.toBe("done from fake agy");
    const { prompt, argv } = JSON.parse(readFileSync(process.env.FAKE_AGY_DUMP, "utf8"));
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(184_000);
    expect(prompt).toContain("prefix.txt");
    expect(prompt.endsWith(" end")).toBe(true);
    const dir = argv[argv.indexOf("--add-dir") + 1];
    expect(argv).toContain("--add-dir");
    expect(prompt).toContain(join(dir, "prefix.txt"));
    expect(existsSync(dir)).toBe(false);
    expect(argv[argv.indexOf("--mode") + 1]).toBe("plan");
    expect(JSON.parse(argv[argv.indexOf("--settings") + 1])).toEqual({ allowNonWorkspaceAccess: false });
    expect(argv).not.toContain("--dangerously-skip-permissions");
  });

  it("delivers a long paste over stdin and leaves continuity in the prompt body", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-agy-long-"));
    const dump = join(scratch, "dump.json");
    process.env.FAKE_AGY_DUMP = dump;
    const continuity = "CONTINUITY_BLOCK:" + "C".repeat(20_000);
    const userText = "LONG_PASTE:" + "한".repeat(6_000) + ' and quotes: "hello" \\path\\file';
    try {
      await create();
      await instance.adapter.sendTurn({
        threadId: "t-long-paste",
        text: userText,
        system: `persona\n\n${continuity}`,
        model: "gemini-3.1-pro-high",
      });
      await recorder.until((event) => event.type === "turn.completed");

      const invocation = JSON.parse(readFileSync(dump, "utf8"));
      expect(invocation.argv).toEqual(buildAntigravityTurnArgv({
        cwd: join(DATA_DIR, "workspaces", "t-long-paste"), fullAuto: true, model: "gemini-3.1-pro-high",
      }));
      expect(invocation.argv).toEqual(expect.arrayContaining(["--input-format", "stream-json", "--output-format", "stream-json"]));
      expect(invocation.argv).not.toContain("--print");
      expect(invocation.argv.some((arg: string) => arg.includes("LONG_PASTE") || arg.includes("CONTINUITY_BLOCK"))).toBe(false);
      expect(invocation.prompt).toContain("CONTINUITY_BLOCK:");
      expect(invocation.prompt).toContain("LONG_PASTE:");
      expect(invocation.prompt).toBe(`persona\n\n${continuity}\n\n${userText}`);
      expect(invocation.stdinBytes).toBe(Buffer.byteLength(antigravityStreamUserLine(invocation.prompt)));
      expect(invocation.prompt).toContain('"hello"');
      expect(invocation.promptChars).toBeGreaterThan(20_000);
      expect(estimateWin32CmdlineLength(FAKE_CLI, invocation.argv)).toBeLessThan(WIN32_CREATEPROCESS_CMDLINE_MAX);
      expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
      expect(instance.adapter.hasSession("t-long-paste")).toBe(false);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("delivers a short message with large injected system/continuity the same way", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-agy-short-"));
    const dump = join(scratch, "dump.json");
    process.env.FAKE_AGY_DUMP = dump;
    const continuity = "INJECTED:" + "D".repeat(25_000);
    try {
      await create();
      await instance.adapter.sendTurn({
        threadId: "t-short-huge-context",
        text: "lets get rid of this pycache what is that",
        system: continuity,
      });
      await recorder.until((event) => event.type === "turn.completed");
      const invocation = JSON.parse(readFileSync(dump, "utf8"));
      expect(invocation.prompt.startsWith("INJECTED:")).toBe(true);
      expect(invocation.prompt.endsWith("lets get rid of this pycache what is that")).toBe(true);
      expect(invocation.argv).not.toContain(invocation.prompt);
      expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("summarizes a prompt over 40k chars through stdin, not argv", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-agy-summary-"));
    const dump = join(scratch, "dump.json");
    process.env.FAKE_AGY_DUMP = dump;
    const prompt = "SUMMARIZE:" + "S".repeat(40_000);
    try {
      await create();
      await expect(instance.generateText!(prompt)).resolves.toBe("done from fake agy");
      const invocation = JSON.parse(readFileSync(dump, "utf8"));
      expect(invocation.prompt).toBe(prompt);
      expect(invocation.argv).not.toContain("--add-dir");
      expect(invocation.argv).not.toContain("--mode");
      expect(invocation.argv).toEqual(
        expect.arrayContaining(["--input-format", "stream-json", "--output-format", "stream-json", "--model", "gemini-4-hydrogen-low"]),
      );
      expect(invocation.argv).not.toContain("--dangerously-skip-permissions");
      expect(invocation.argv.some((arg: string) => arg.includes("SUMMARIZE:"))).toBe(false);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "win32")("fails one turn recoverably when remaining argv exceeds the Windows cmdline ceiling", async () => {
    await create();
    const hugeCursor = "c".repeat(WIN32_CREATEPROCESS_CMDLINE_MAX);
    await instance.adapter.sendTurn({
      threadId: "t-argv-too-long",
      text: "hi",
      resumeCursor: hugeCursor,
    });
    await recorder.until((event) => event.type === "turn.completed");
    const err = recorder.events.find((event) => event.type === "runtime.error");
    expect(err).toMatchObject({ type: "runtime.error" });
    expect(String((err as { message?: string }).message)).toMatch(/command line too long/i);
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "spawn_error" });
    expect(instance.adapter.hasSession("t-argv-too-long")).toBe(false);

    // Subsequent short turn still works — not stuck busy.
    await instance.adapter.sendTurn({ threadId: "t-argv-too-long", text: "hi again" });
    await recorder.until((event) => event.type === "turn.completed" && event.ok === true);
    expect(recorder.events.filter((event) => event.type === "turn.completed")).toHaveLength(2);
  });

  it("maps ENAMETOOLONG spawn failures to a clear recoverable message", () => {
    const err = Object.assign(new Error("spawn agy ENAMETOOLONG"), { code: "ENAMETOOLONG" });
    expect(procs.describeSpawnFailure(err, "agy")).toEqual({
      message: "spawn failed: command line too long for this OS (`agy`)",
      setup: false,
    });
    const e2big = Object.assign(new Error("spawn agy E2BIG"), { code: "E2BIG" });
    expect(procs.describeSpawnFailure(e2big, "agy").message).toMatch(/command line too long/);
  });
});

describe("agy's token file", () => {
  // agy 1.5 saves its sign-in to this file instead of the keyring over SSH (the phone sign-in sets SSH_CONNECTION) and reads both.
  const tokenHome = () => {
    const home = mkdtempSync(join(tmpdir(), "omb-agy-token-"));
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    return { home, token: join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token") };
  };
  beforeEach(() => {
    vi.spyOn(auth, "readAntigravityKeyring").mockResolvedValue({ found: [], unknown: false });
    vi.mocked(auth.antigravitySignIn).mockImplementation((probe, unprobed) => createSignIn(probe ?? auth.probeAntigravitySignIn, unprobed));
  });

  async function load(home: string, fake: string) {
    const registry = new ProviderRegistry([AntigravityDriver]);
    await registry.load({ agy: { driver: "antigravityAgent", config: { cli: `"${process.execPath}" "${fake}"`, fullAuto: false }, environment: { HOME: home, USERPROFILE: home } } });
    return registry;
  }

  it("finishes a phone sign-in that agy saved to its token file", async () => {
    const { home, token } = tokenHome();
    const fake = join(home, "fake-agy.cjs");
    writeFileSync(fake, `
if (process.argv.includes("--version")) { console.log("1.5.14"); process.exit(0); }
process.stdout.write("Open this link in a browser to log in with Google:\\n  https://accounts.google.com/o/oauth2/auth?x=1\\nThen paste the authorization code, or the full URL of the page you land on, and press Enter:\\n");
require("node:readline").createInterface({ input: process.stdin }).once("line", () => {
  require("node:fs").writeFileSync(${JSON.stringify(token)}, "{}");
  process.exit(0);
});
`);
    const registry = await load(home, fake);
    try {
      expect(await geminiShown(registry, "agy")).toBe(false);
      const capture = await registry.startSignIn("agy", true, "pc:");
      expect(capture?.inputGeneration).toBeDefined();
      expect(registry.logins.submit("agy", capture!.inputGeneration!, "4/fake-code")).toBe(true);
      await registry.logins.wait("agy");
      expect(registry.logins.state("agy")).toBe("complete");
      await registry.describeCached();
      expect(registry.logins.state("agy")).toBe("complete");
      expect(await geminiShown(registry, "agy")).toBe(true);
    } finally {
      await registry.disposeAll();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("finishes a computer sign-in that agy answers from its token file with no browser", async () => {
    const { home, token } = tokenHome();
    const fake = join(home, "fake-agy.cjs");
    writeFileSync(fake, `
if (process.argv.includes("--version")) { console.log("1.5.14"); process.exit(0); }
if (process.argv.includes("--login")) process.exit(require("node:fs").existsSync(${JSON.stringify(token)}) ? 0 : 1);
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (method === "authenticate" && !require("node:fs").existsSync(${JSON.stringify(token)})) process.exit(1);
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: {} }) + "\\n");
});
`);
    const registry = await load(home, fake);
    try {
      writeFileSync(token, "{}");
      await registry.startSignIn("agy", false, "pc:");
      await registry.logins.wait("agy");
      expect(registry.logins.state("agy")).toBe("complete");
      await registry.describeCached();
      expect(registry.logins.state("agy")).toBe("complete");
      expect(await geminiShown(registry, "agy")).toBe(true);
    } finally {
      await registry.disposeAll();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each(auth.ANTIGRAVITY_TOKEN_FILES)("sees an agy sign-in made outside Wink in %s without a restart, and an empty or missing file as none", async (file) => {
    chmodSync(FAKE_CLI, 0o755);
    const { home } = tokenHome();
    const token = join(home, ".gemini", "antigravity-cli", file);
    const instance = await AntigravityDriver.create({
      instanceId: "agy-outside", displayName: undefined, environment: { HOME: home, USERPROFILE: home }, enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      expect((await instance.snapshot({ refresh: true })).authenticated).toBe(false);
      writeFileSync(token, "");
      expect((await instance.snapshot({ refresh: true })).authenticated).toBe(false);
      writeFileSync(token, "{}");
      expect((await instance.snapshot({ refresh: true })).authenticated).toBe(true);
      rmSync(token);
      expect((await instance.snapshot({ refresh: true })).authenticated).toBe(false);
    } finally {
      await instance.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("Antigravity on a Gemini API key", () => {
  const scratch = () => mkdtempSync(join(tmpdir(), "omb-agy-key-"));
  const create = (instanceId: string, auth?: "key") => AntigravityDriver.create({
    instanceId,
    displayName: undefined,
    environment: { GEMINI_API_KEY: "fake-gemini-key" },
    enabled: true,
    config: { cli: FAKE_CLI, fullAuto: false, ...(auth && { auth }) },
  });

  beforeEach(() => {
    chmodSync(FAKE_CLI, 0o755);
    process.env.GEMINI_API_KEY = "host-key-must-not-leak";
  });

  afterEach(() => {
    delete process.env.FAKE_AGY_DUMP;
    delete process.env.GEMINI_API_KEY;
  });

  it("hands agy the instance's key only in key mode, and is ready with no Google sign-in", async () => {
    const dir = scratch();
    const dump = join(dir, "dump.json");
    process.env.FAKE_AGY_DUMP = dump;
    vi.mocked(auth.antigravitySignIn).mockImplementation(() => createSignIn(async () => false));
    const keyed = await create("agy-key", "key");
    const login = await create("agy-login");
    try {
      expect((await keyed.snapshot()).authenticated).toBe(true);
      expect(JSON.parse(readFileSync(dump, "utf8")).env.GEMINI_API_KEY).toBe("fake-gemini-key");
      await keyed.generateText?.("summarize safely");
      const helper = JSON.parse(readFileSync(dump, "utf8"));
      expect(helper.env.GEMINI_API_KEY).toBe("fake-gemini-key");
      expect(helper.argv).toEqual(expect.arrayContaining(["--settings", JSON.stringify({ modelProvider: "gemini" })]));
      await keyed.generateText!("한".repeat(70_000));
      const { argv } = JSON.parse(readFileSync(dump, "utf8"));
      expect(JSON.parse(argv[argv.indexOf("--settings") + 1])).toEqual({ allowNonWorkspaceAccess: false, modelProvider: "gemini" });
      expect(keyed.adapter.capabilities.rateLimits).toBe(false);
      expect(keyed.models.default).toBe("gemini-4-hydrogen-medium");
      expect(keyed.models.options.filter((option) => /3\.1-pro|^claude-|^gpt-/.test(option.id))).toEqual([]);
      expect(login.models.default).toBe("gemini-4-carbon-high");
      expect(login.models.options.map((option) => option.id)).toEqual(expect.arrayContaining(["gemini-4-carbon-high", "gemini-4-hydrogen-medium"]));

      expect((await login.snapshot()).authenticated).toBe(false);
      expect(JSON.parse(readFileSync(dump, "utf8")).env.GEMINI_API_KEY).toBeUndefined();
      expect(login.adapter.capabilities.rateLimits).toBe(true);
    } finally {
      await keyed.dispose();
      await login.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("asks for a new key once Google refuses the saved one, and reads signed out", async () => {
    ensureDirs();
    process.env.FAKE_AGY_RESULT_ERROR = "INVALID_ARGUMENT (code 400): API key not valid. Please pass a valid API key.";
    const keyed = await create("agy-refused", "key");
    const recorder = recordEvents(keyed.adapter);
    try {
      expect((await keyed.snapshot()).authenticated).toBe(true);
      await keyed.adapter.sendTurn({ threadId: "t-refused", text: "hi" });
      await recorder.until((event) => event.type === "turn.completed");
      expect(recorder.events.filter((event) => event.type === "runtime.error")).toEqual([
        expect.objectContaining({ message: GEMINI_KEY_REJECTED, signIn: true }),
      ]);
      expect((await keyed.snapshot({ refresh: true })).authenticated).toBe(false);
    } finally {
      recorder.stop();
      delete process.env.FAKE_AGY_RESULT_ERROR;
      await keyed.dispose();
    }
  });

  it("adds modelProvider gemini to a key-mode turn and leaves a login turn as it was", () => {
    const login = buildAntigravityTurnArgv({ fullAuto: false, cwd: "/work" });
    expect(login).not.toContain("--settings");
    expect(buildAntigravityTurnArgv({ fullAuto: false, cwd: "/work", keyMode: true })).toEqual([...login, "--settings", JSON.stringify({ modelProvider: "gemini" })]);
    const readOnly = buildAntigravityTurnArgv({ readOnly: true, fullAuto: false, cwd: "/work", keyMode: true });
    expect(readOnly.filter((arg) => arg === "--settings")).toHaveLength(1);
    expect(JSON.parse(readOnly[readOnly.indexOf("--settings") + 1]!)).toMatchObject({ allowNonWorkspaceAccess: false, modelProvider: "gemini" });
  });

  it("marks a free-tier limit: 0 error as keyModelUnavailable without busy retries", async () => {
    ensureDirs();
    const error = "agent executor error: generating and executing: Error 429, Message: You exceeded your current quota, please check your plan and billing details. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_input_token_count, limit: 0, model: gemini-4-neon, description: Generate content input tokens per day limit exceeded on Free Tier. Please retry in 22h6m33.359904289s., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.QuotaFailure violations:[map[quotaDimensions:map[location:global model:gemini-4-neon] quotaId:GenerateContentInputTokensPerModelPerDay-FreeTier]]] map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:79593s]]";
    process.env.FAKE_AGY_RESULT_ERROR = error;
    const keyed = await create("agy-free-zero", "key");
    const recorder = recordEvents(keyed.adapter);
    try {
      await keyed.adapter.sendTurn({ threadId: "t-free-zero", text: "hi", model: "gemini-4-neon-high" });
      await recorder.until((event) => event.type === "turn.completed");
      expect(recorder.events.some((event) => event.type === "turn.retrying")).toBe(false);
      expect(recorder.events.filter((event) => event.type === "runtime.error")).toEqual([
        expect.objectContaining({ message: error, keyModelUnavailable: "gemini-4-neon" }),
      ]);
      expect((await keyed.snapshot({ refresh: true })).authenticated).toBe(true);
    } finally {
      recorder.stop();
      delete process.env.FAKE_AGY_RESULT_ERROR;
      await keyed.dispose();
    }
  });

  it("marks a spent free-tier daily quota (> 0) as planSpent with RetryInfo resetsAt", async () => {
    ensureDirs();
    const before = Date.now();
    const error = "agent executor error: generating and executing: Error 429, Message: You exceeded your current quota, please check your plan and billing details. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 20, model: gemini-4-hydrogen, description: Generate content requests per day limit exceeded on Free Tier. Please retry in 22h6m33.359904289s., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.QuotaFailure violations:[map[quotaDimensions:map[location:global model:gemini-4-hydrogen] quotaId:GenerateRequestsPerDayPerProjectPerModel-FreeTier quotaValue:20]]] map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:79593s]]";
    process.env.FAKE_AGY_RESULT_ERROR = error;
    const keyed = await create("agy-free-daily", "key");
    const recorder = recordEvents(keyed.adapter);
    try {
      await keyed.adapter.sendTurn({ threadId: "t-free-daily", text: "hi", model: "gemini-4-hydrogen-medium" });
      await recorder.until((event) => event.type === "turn.completed");
      expect(recorder.events.some((event) => event.type === "turn.retrying")).toBe(false);
      const errors = recorder.events.filter((event) => event.type === "runtime.error");
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ message: error, planSpent: true, usageLimit: { resetsAt: expect.any(Number) } });
      expect(errors[0]!.usageLimit!.resetsAt!).toBeGreaterThanOrEqual(before + 79_500_000);
      expect(errors[0]!.usageLimit!.resetsAt!).toBeLessThanOrEqual(Date.now() + 79_700_000);
      expect((await keyed.snapshot({ refresh: true })).authenticated).toBe(true);
    } finally {
      recorder.stop();
      delete process.env.FAKE_AGY_RESULT_ERROR;
      await keyed.dispose();
    }
  });

  it("keeps a free-tier per-minute limit on the existing busy resume path", async () => {
    ensureDirs();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const dir = scratch();
    const errorFile = join(dir, "rpm-error");
    writeFileSync(
      errorFile,
      "agent executor error: generating and executing: Error 429, Message: You exceeded your current quota, please check your plan and billing details. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 15, model: gemini-4-hydrogen, description: Generate content requests per minute limit exceeded on Free Tier. Please retry in 38s., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.QuotaFailure violations:[map[quotaDimensions:map[location:global model:gemini-4-hydrogen] quotaId:GenerateRequestsPerMinutePerProjectPerModel-FreeTier quotaValue:15]]] map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:38s]]",
    );
    process.env.FAKE_AGY_RESULT_ERROR_FILE = errorFile;
    const keyed = await create("agy-free-rpm", "key");
    const recorder = recordEvents(keyed.adapter);
    try {
      await keyed.adapter.sendTurn({ threadId: "t-free-rpm", text: "hi", model: "gemini-4-hydrogen-medium" });
      expect(await recorder.until((event) => event.type === "turn.retrying")).toMatchObject({
        attempt: 1,
        delayMs: 30_000,
        reason: "rate_limited",
      });
      expect(recorder.events.filter((event) => event.type === "runtime.error")).toEqual([]);
      rmSync(errorFile);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
    } finally {
      vi.useRealTimers();
      recorder.stop();
      delete process.env.FAKE_AGY_RESULT_ERROR_FILE;
      await keyed.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Antigravity prompt reporting, call_mcp_tool unwrapping, and quiet end", () => {
  type ScriptedRun = {
    lines: unknown[];
    /** If set, wait until this file exists before emitting the lines after index `holdAfter`. */
    holdAfter?: number;
    holdFile?: string;
    readyFile?: string;
  };

  function makeScriptedAgy(dir: string, runs: ScriptedRun[]) {
    const queue = join(dir, "queue.json");
    const log = join(dir, "invocations.jsonl");
    const cli = join(dir, "scripted-agy.cjs");
    writeFileSync(queue, JSON.stringify(runs));
    writeFileSync(cli, `
const fs = require("node:fs");
if (process.argv.includes("--version")) { console.log("1.5.20"); process.exit(0); }
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", async () => {
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  const prompt = raw ? JSON.parse(raw).message?.content : undefined;
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), prompt }) + "\\n");
  const list = JSON.parse(fs.readFileSync(${JSON.stringify(queue)}, "utf8"));
  const run = list.shift() ?? { lines: [] };
  fs.writeFileSync(${JSON.stringify(queue)}, JSON.stringify(list));
  for (let i = 0; i < run.lines.length; i++) {
    process.stdout.write(JSON.stringify(run.lines[i]) + "\\n");
    if (run.holdAfter === i && run.holdFile) {
      if (run.readyFile) fs.writeFileSync(run.readyFile, "ready");
      while (!fs.existsSync(run.holdFile)) await new Promise((r) => setTimeout(r, 10));
    }
  }
  process.exit(0);
});
`);
    const readLog = () =>
      readFileSync(log, "utf8").trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as { argv: string[]; prompt?: string });
    return { cli: `"${process.execPath}" "${cli}"`, readLog };
  }

  const CONV = "conv-prompt-1";
  const initLine = (conversation_id = CONV) => ({ event: "init", conversation_id, init: { cwd: "/work" } });
  const agentStep = (
    step_index: number,
    opts: { usage?: Record<string, number>; text_delta?: string; state?: string; conversation_id?: string | null } = {},
  ) => ({
    event: "step_update",
    conversation_id: opts.conversation_id === undefined ? CONV : opts.conversation_id,
    step_update: {
      conversation_id: opts.conversation_id === undefined ? CONV : opts.conversation_id,
      step_index,
      state: opts.state ?? "DONE",
      step_type: "agent_response",
      ...(opts.text_delta !== undefined ? { text_delta: opts.text_delta } : {}),
      ...(opts.usage ? { usage: opts.usage } : {}),
    },
  });
  const mcpToolLines = (step_index: number, serverName: string, toolName: string, args: unknown = {}, endState: "DONE" | "ERROR" = "DONE", output?: string) => [
    {
      event: "step_update",
      conversation_id: CONV,
      step_update: {
        conversation_id: CONV,
        step_index,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "call_mcp_tool",
        tool_info: { name: "call_mcp_tool", parameters: { ServerName: serverName, ToolName: toolName, Arguments: args } },
      },
    },
    {
      event: "step_update",
      conversation_id: CONV,
      step_update: {
        conversation_id: CONV,
        step_index,
        state: endState,
        step_type: "tool",
        tool_name: "call_mcp_tool",
        tool_info: {
          name: "call_mcp_tool",
          parameters: { ServerName: serverName, ToolName: toolName, Arguments: args },
          ...(output !== undefined ? { output } : {}),
        },
      },
    },
  ];
  const resultLine = (opts: {
    status?: string;
    response?: string;
    error?: string;
    usage?: Record<string, number>;
    conversation_id?: string;
  } = {}) => ({
    event: "result",
    conversation_id: opts.conversation_id ?? CONV,
    result: {
      conversation_id: opts.conversation_id ?? CONV,
      status: opts.status ?? "SUCCESS",
      response: opts.response ?? "done",
      ...(opts.error !== undefined ? { error: opts.error } : {}),
      ...(opts.usage ? { usage: opts.usage } : {}),
    },
  });

  let scratch: string;
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder | undefined;

  const start = async (runs: ScriptedRun[], instanceId = "agy-prompt-test") => {
    const scripted = makeScriptedAgy(scratch, runs);
    instance = await AntigravityDriver.create({
      instanceId,
      displayName: "Antigravity Prompt Test",
      environment: {},
      enabled: true,
      config: { cli: scripted.cli, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);
    return scripted;
  };

  beforeEach(() => {
    ensureDirs();
    scratch = mkdtempSync(join(tmpdir(), "omb-agy-prompt-"));
  });

  afterEach(async () => {
    vi.useRealTimers();
    recorder?.stop();
    recorder = undefined;
    await instance?.dispose();
    instance = undefined;
    rmSync(scratch, { recursive: true, force: true });
  });

  it("reports per-call prompt.first and prompt.last from agent_response steps while keeping cumulative usage", async () => {
    await start([{
      lines: [
        initLine(),
        agentStep(1, { usage: { input_tokens: 68_626, output_tokens: 120, cache_read_tokens: 0 } }),
        // foreign conversation frame must be ignored for turnPrompt
        agentStep(2, { conversation_id: "conv-other", usage: { input_tokens: 999_999, output_tokens: 1, cache_read_tokens: 0 } }),
        agentStep(3, { usage: { input_tokens: 34_913, output_tokens: 240, cache_read_tokens: 68_627 } }),
        resultLine({
          response: "all set",
          usage: { input_tokens: 276_915, output_tokens: 3_500, cache_read_tokens: 6_995_170 },
        }),
      ],
    }]);
    await instance!.adapter.sendTurn({ threadId: "t-prompt-multi", text: "hi", hosted: true });
    const done = await recorder!.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({
      type: "turn.completed",
      ok: true,
      prompt: { first: 68_626, last: 103_540 },
      usage: { input: 276_915 + 6_995_170, output: 3_500, cachedInput: 6_995_170 },
    });
    expect("contextWindow" in done).toBe(false);
    expect(instance!.adapter.capabilities.turnInputIsPromptSize).toBeUndefined();
  });

  it("omits turn.completed.prompt when only result.usage or zero agent_response usage arrives", async () => {
    await start([
      {
        lines: [
          initLine("conv-result-only"),
          resultLine({
            conversation_id: "conv-result-only",
            response: "only result usage",
            usage: { input_tokens: 50_000, output_tokens: 100, cache_read_tokens: 10_000 },
          }),
        ],
      },
      {
        lines: [
          initLine("conv-zero-step"),
          agentStep(1, { conversation_id: "conv-zero-step", usage: { input_tokens: 0, output_tokens: 10, cache_read_tokens: 0 } }),
          resultLine({
            conversation_id: "conv-zero-step",
            response: "zero step usage",
            usage: { input_tokens: 50_000, output_tokens: 100, cache_read_tokens: 10_000 },
          }),
        ],
      },
    ]);
    const first = await instance!.adapter.sendTurn({ threadId: "t-prompt-omit", text: "one", hosted: true });
    const done1 = await recorder!.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
    expect(done1).toMatchObject({ ok: true, usage: { input: 60_000, output: 100, cachedInput: 10_000 } });
    expect((done1 as Extract<RuntimeEvent, { type: "turn.completed" }>).prompt).toBeUndefined();

    const second = await instance!.adapter.sendTurn({ threadId: "t-prompt-omit", text: "two", hosted: true });
    const done2 = await recorder!.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
    expect(done2).toMatchObject({ ok: true, usage: { input: 60_000, output: 100, cachedInput: 10_000 } });
    expect((done2 as Extract<RuntimeEvent, { type: "turn.completed" }>).prompt).toBeUndefined();
  });

  it("keeps live usage when the fresh prompt cannot be written", async () => {
    await start([{
      lines: [
        initLine("conv-old"),
        agentStep(1, { conversation_id: "conv-old", usage: { input_tokens: 25, output_tokens: 8, cache_read_tokens: 10 } }),
        resultLine({ conversation_id: "conv-old", status: "ERROR", response: "", error: "INVALID_ARGUMENT (code 400): Corrupted thought signature." }),
      ],
    }]);
    const makeDir = vi.spyOn(promptFiles, "makePromptDir").mockImplementationOnce(() => { throw new Error("disk full"); });
    try {
      const { turnId } = await instance!.adapter.sendTurn({
        threadId: "t-failed-fallback",
        text: "hi",
        resumeCursor: "conv-old",
        resumeFallback: { text: "한".repeat(70_000) },
        hosted: true,
      });
      const done = await recorder!.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      const usage = { input: 35, output: 8, cachedInput: 10 };
      expect(recorder!.events.filter((e) => e.type === "thread.token-usage.updated").at(-1)).toMatchObject(usage);
      expect(done).toMatchObject({ ok: false, stopReason: "prompt_overflow", usage });
    } finally {
      makeDir.mockRestore();
    }
  });

  it("carries prompt.first across resumeWhenFree and resets prompt across relaunchFresh", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await start([
      // Busy resume: attempt 1 hits 429 after a step usage, attempt 2 succeeds with higher usage.
      {
        lines: [
          initLine("conv-busy"),
          agentStep(1, { conversation_id: "conv-busy", usage: { input_tokens: 40_000, output_tokens: 10, cache_read_tokens: 5_000 } }),
          resultLine({ conversation_id: "conv-busy", status: "ERROR", response: "", error: "Resource exhausted (429)" }),
        ],
      },
      {
        lines: [
          initLine("conv-busy"),
          agentStep(2, { conversation_id: "conv-busy", usage: { input_tokens: 10_000, output_tokens: 20, cache_read_tokens: 60_000 } }),
          resultLine({ conversation_id: "conv-busy", status: "SUCCESS", response: "resumed ok" }),
        ],
      },
      // Fresh relaunch: attempt 1 gets thought-signature error after usage; attempt 2 starts a brand-new conversation.
      {
        lines: [
          initLine("conv-abandoned"),
          agentStep(1, { conversation_id: "conv-abandoned", usage: { input_tokens: 90_000, output_tokens: 5, cache_read_tokens: 5_000 } }),
          resultLine({ conversation_id: "conv-abandoned", status: "ERROR", response: "", error: "INVALID_ARGUMENT (code 400): Corrupted thought signature." }),
        ],
      },
      {
        lines: [
          initLine("conv-fresh"),
          agentStep(1, { conversation_id: "conv-fresh", usage: { input_tokens: 12_000, output_tokens: 15, cache_read_tokens: 3_000 } }),
          resultLine({ conversation_id: "conv-fresh", status: "SUCCESS", response: "fresh ok" }),
        ],
      },
    ]);

    const busy = await instance!.adapter.sendTurn({ threadId: "t-prompt-busy", text: "hi", hosted: true });
    await recorder!.until((e) => e.type === "turn.retrying" && e.turnId === busy.turnId);
    await vi.advanceTimersByTimeAsync(30_000);
    const busyDone = await recorder!.until((e) => e.type === "turn.completed" && e.turnId === busy.turnId);
    const busyUsage = { input: 115_000, output: 30, cachedInput: 65_000 };
    expect(busyDone).toMatchObject({ ok: true, prompt: { first: 45_000, last: 70_000 }, usage: busyUsage });
    expect(recorder!.events.filter((e) => e.type === "thread.token-usage.updated").at(-1)).toMatchObject(busyUsage);

    const fresh = await instance!.adapter.sendTurn({
      threadId: "t-prompt-relaunch",
      text: "hi",
      resumeCursor: "conv-abandoned",
      resumeFallback: { text: "fallback transcript" },
      hosted: true,
    });
    const freshDone = await recorder!.until((e) => e.type === "turn.completed" && e.turnId === fresh.turnId);
    const freshUsage = { input: 110_000, output: 20, cachedInput: 8_000 };
    expect(freshDone).toMatchObject({ ok: true, prompt: { first: 15_000, last: 15_000 }, usage: freshUsage });
    expect(recorder!.events.filter((e) => e.type === "thread.token-usage.updated").at(-1)).toMatchObject(freshUsage);
  });

  it("unwraps call_mcp_tool only for openmausbot-agents and resolves catalog tools inside it", async () => {
    await start([{
      lines: [
        initLine(),
        ...mcpToolLines(1, "openmausbot-agents", "no_reply_needed", {}),
        ...mcpToolLines(2, "openmausbot-agents", "search_my_chats", { query: "status" }),
        ...mcpToolLines(3, "openmausbot-agents", "call_wink_tool", { name: "generate_image", arguments: { prompt: "cat" } }),
        ...mcpToolLines(4, "openmausbot-agents", "call_wink_tool", { name: "react", arguments: { emoji: "+" } }),
        ...mcpToolLines(5, "other-mcp", "no_reply_needed", {}),
        ...mcpToolLines(6, "openmausbot-terminal", "terminal_read", { id: "p1" }),
        resultLine({ response: "done" }),
      ],
    }]);
    await instance!.adapter.sendTurn({ threadId: "t-mcp-unwrap", text: "hi", hosted: true });
    await recorder!.until((e) => e.type === "turn.completed");
    const titles = recorder!.events
      .filter((e): e is Extract<RuntimeEvent, { type: "item.started" }> => e.type === "item.started" && e.itemType === "tool")
      .map((e) => e.title);
    expect(titles).toEqual([
      "no_reply_needed",
      "search_my_chats",
      "generate_image",
      "call_wink_tool",
      "call_mcp_tool",
      "call_mcp_tool",
    ]);
  });

  it("completes a non-user no_reply_needed turn quietly without a stopped note and keeps a delivered spilled system", async () => {
    const spilledSystem = "system-" + "한".repeat(70_000);
    const scripted = await start([
      {
        lines: [
          initLine(),
          ...mcpToolLines(1, "openmausbot-agents", "no_reply_needed", {}),
          agentStep(2, { usage: { input_tokens: 40_000, output_tokens: 15, cache_read_tokens: 10_000 } }),
          resultLine({ status: "SUCCESS", response: "\n\n", usage: { input_tokens: 40_000, output_tokens: 15, cache_read_tokens: 10_000 } }),
        ],
      },
      {
        lines: [
          initLine(),
          agentStep(3, { usage: { input_tokens: 5_000, output_tokens: 10, cache_read_tokens: 50_000 } }),
          resultLine({ status: "SUCCESS", response: "follow up" }),
        ],
      },
    ]);
    const messages: Message[] = [{ id: "m1", role: "user", kind: "text", text: "peer wake", from: { botId: "peer-1", name: "Peer", color: "#000000" }, at: 1 }];
    const quietTurnText = createQuietTurns(() => messages);
    const quietEnd = createQuietEnd(() => messages, () => instance!.adapter);
    const visible: RuntimeEvent[] = [];
    const unsub = instance!.adapter.onEvent((event) => {
      if (quietTurnText(event)) return;
      quietEnd(event);
      visible.push(event);
    });
    const makeDir = vi.spyOn(promptFiles, "makePromptDir");
    try {
      const first = await instance!.adapter.sendTurn({ threadId: "t-quiet-clean", system: spilledSystem, text: "wake", hosted: true });
      const done1 = await recorder!.until((e) => e.type === "turn.completed" && e.turnId === first.turnId);
      expect(done1).toMatchObject({
        type: "turn.completed",
        ok: true,
        stopReason: null,
        prompt: { first: 50_000, last: 50_000 },
      });
      expect(recorder!.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text")).toEqual([]);
      expect(visible.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text")).toEqual([]);
      expect(makeDir).toHaveBeenCalledTimes(1);

      const second = await instance!.adapter.sendTurn({ threadId: "t-quiet-clean", system: spilledSystem, text: "two", resumeCursor: CONV, hosted: true });
      const done2 = await recorder!.until((e) => e.type === "turn.completed" && e.turnId === second.turnId);
      expect(done2).toMatchObject({ ok: true });
      expect(makeDir).toHaveBeenCalledTimes(1);
      const invocations = scripted.readLog();
      expect(invocations[1]!.prompt).toBe("two");
    } finally {
      unsub();
      makeDir.mockRestore();
    }
  });

  it("suppresses stray text after no_reply_needed via createQuietTurns and settles ok with null stopReason", async () => {
    await start([{
      lines: [
        initLine(),
        ...mcpToolLines(1, "openmausbot-agents", "no_reply_needed", {}),
        agentStep(2, { state: "ACTIVE", text_delta: "ok\n" }),
        agentStep(2, { state: "DONE", usage: { input_tokens: 20_000, output_tokens: 5, cache_read_tokens: 5_000 } }),
        resultLine({ status: "SUCCESS", response: "ok\n" }),
      ],
    }]);
    const messages: Message[] = [{ id: "m1", role: "user", kind: "text", text: "peer wake", from: { botId: "peer-1", name: "Peer", color: "#000000" }, at: 1 }];
    const quietTurnText = createQuietTurns(() => messages);
    const quietEnd = createQuietEnd(() => messages, () => instance!.adapter);
    const visible: RuntimeEvent[] = [];
    const unsub = instance!.adapter.onEvent((event) => {
      if (quietTurnText(event)) return;
      quietEnd(event);
      visible.push(event);
    });
    try {
      await instance!.adapter.sendTurn({ threadId: "t-quiet-stray", text: "wake", hosted: true });
      const done = await recorder!.until((e) => e.type === "turn.completed");
      expect(done).toMatchObject({ type: "turn.completed", ok: true, stopReason: null, prompt: { first: 25_000, last: 25_000 } });
      expect(visible.filter((e) => e.type === "content.delta")).toEqual([]);
      expect(visible.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text")).toEqual([]);
    } finally {
      unsub();
    }
  });

  it("keeps a real report after a post-no_reply_needed system_message without leaking prior quiet echoes", async () => {
    await start([{
      lines: [
        initLine(),
        ...mcpToolLines(1, "openmausbot-agents", "no_reply_needed", {}),
        agentStep(2, { state: "ACTIVE", text_delta: "ok\n" }),
        agentStep(2, { state: "DONE" }),
        { event: "step_update", conversation_id: CONV, step_update: { conversation_id: CONV, step_index: 3, state: "DONE", step_type: "system_message" } },
        agentStep(4, { state: "ACTIVE", text_delta: "Build passed.\n" }),
        agentStep(4, { state: "DONE", usage: { input_tokens: 10_000, output_tokens: 5, cache_read_tokens: 0 } }),
        resultLine({ status: "SUCCESS", response: "ok\nBuild passed.\n" }),
      ],
    }]);
    const messages: Message[] = [{ id: "m1", role: "user", kind: "text", text: "wake", from: { botId: "peer-1", name: "Peer", color: "#000000" }, at: 1 }];
    const quietTurnText = createQuietTurns(() => messages);
    const quietEnd = createQuietEnd(() => messages, () => instance!.adapter);
    const visible: RuntimeEvent[] = [];
    const unsub = instance!.adapter.onEvent((event) => {
      if (quietTurnText(event)) return;
      quietEnd(event);
      visible.push(event);
    });
    try {
      await instance!.adapter.sendTurn({ threadId: "t-quiet-wake-report", text: "wake", hosted: true });
      const done = await recorder!.until((e) => e.type === "turn.completed");
      expect(done).toMatchObject({ type: "turn.completed", ok: true, stopReason: "SUCCESS" });
      expect(visible.flatMap((e) => (e.type === "content.delta" ? [e.delta] : []))).toEqual(["Build passed.\n"]);
      expect(visible.flatMap((e) => (e.type === "item.completed" && e.itemType === "assistant_text" ? [e.text] : []))).toEqual(["Build passed.\n"]);
    } finally {
      unsub();
    }
  });

  it("keeps repeated quiet echoes muted across system_message wakes when each wake ends with no_reply_needed", async () => {
    await start([{
      lines: [
        initLine(),
        ...mcpToolLines(1, "openmausbot-agents", "no_reply_needed", {}),
        agentStep(2, { state: "ACTIVE", text_delta: "ok\n" }),
        agentStep(2, { state: "DONE" }),
        { event: "step_update", conversation_id: CONV, step_update: { conversation_id: CONV, step_index: 3, state: "DONE", step_type: "system_message" } },
        ...mcpToolLines(4, "openmausbot-agents", "no_reply_needed", {}),
        agentStep(5, { state: "ACTIVE", text_delta: "ok\n" }),
        agentStep(5, { state: "DONE" }),
        resultLine({ status: "SUCCESS", response: "ok\nok\n" }),
      ],
    }]);
    const messages: Message[] = [{ id: "m1", role: "user", kind: "text", text: "wake", from: { botId: "peer-1", name: "Peer", color: "#000000" }, at: 1 }];
    const quietTurnText = createQuietTurns(() => messages);
    const quietEnd = createQuietEnd(() => messages, () => instance!.adapter);
    const visible: RuntimeEvent[] = [];
    const unsub = instance!.adapter.onEvent((event) => {
      if (quietTurnText(event)) return;
      quietEnd(event);
      visible.push(event);
    });
    try {
      await instance!.adapter.sendTurn({ threadId: "t-quiet-multi-echo", text: "wake", hosted: true });
      const done = await recorder!.until((e) => e.type === "turn.completed");
      expect(done).toMatchObject({ type: "turn.completed", ok: true, stopReason: null });
      expect(visible.filter((e) => e.type === "content.delta")).toEqual([]);
      expect(visible.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text")).toEqual([]);
    } finally {
      unsub();
    }
  });

  it("keeps a real report after a subsequent non-quiet tool following no_reply_needed", async () => {
    await start([{
      lines: [
        initLine(),
        ...mcpToolLines(1, "openmausbot-agents", "no_reply_needed", {}),
        agentStep(2, { state: "ACTIVE", text_delta: "ok\n" }),
        agentStep(2, { state: "DONE" }),
        { event: "step_update", conversation_id: CONV, step_update: { conversation_id: CONV, step_index: 3, state: "ACTIVE", step_type: "tool", tool_name: "view_file" } },
        { event: "step_update", conversation_id: CONV, step_update: { conversation_id: CONV, step_index: 3, state: "DONE", step_type: "tool", tool_name: "view_file" } },
        agentStep(4, { state: "ACTIVE", text_delta: "Found issue.\n" }),
        agentStep(4, { state: "DONE" }),
        resultLine({ status: "SUCCESS", response: "ok\nFound issue.\n" }),
      ],
    }]);
    const messages: Message[] = [{ id: "m1", role: "user", kind: "text", text: "wake", from: { botId: "peer-1", name: "Peer", color: "#000000" }, at: 1 }];
    const quietTurnText = createQuietTurns(() => messages);
    const quietEnd = createQuietEnd(() => messages, () => instance!.adapter);
    const visible: RuntimeEvent[] = [];
    const unsub = instance!.adapter.onEvent((event) => {
      if (quietTurnText(event)) return;
      quietEnd(event);
      visible.push(event);
    });
    try {
      await instance!.adapter.sendTurn({ threadId: "t-quiet-later-tool", text: "wake", hosted: true });
      const done = await recorder!.until((e) => e.type === "turn.completed");
      expect(done).toMatchObject({ type: "turn.completed", ok: true, stopReason: "SUCCESS" });
      expect(visible.flatMap((e) => (e.type === "content.delta" ? [e.delta] : []))).toEqual(["Found issue.\n"]);
      expect(visible.flatMap((e) => (e.type === "item.completed" && e.itemType === "assistant_text" ? [e.text] : []))).toEqual(["Found issue.\n"]);
    } finally {
      unsub();
    }
  });

  it("clears quietEnd after a system_message so an empty post-wake turn still reports no_final_text", async () => {
    await start([{
      lines: [
        initLine(),
        ...mcpToolLines(1, "openmausbot-agents", "no_reply_needed", {}),
        { event: "step_update", conversation_id: CONV, step_update: { conversation_id: CONV, step_index: 2, state: "DONE", step_type: "system_message" } },
        resultLine({ status: "SUCCESS", response: "" }),
      ],
    }]);
    const messages: Message[] = [{ id: "m1", role: "user", kind: "text", text: "wake", from: { botId: "peer-1", name: "Peer", color: "#000000" }, at: 1 }];
    const quietEnd = createQuietEnd(() => messages, () => instance!.adapter);
    const unsub = instance!.adapter.onEvent((event) => quietEnd(event));
    try {
      await instance!.adapter.sendTurn({ threadId: "t-quiet-wake-empty", text: "wake", hosted: true });
      const done = await recorder!.until((e) => e.type === "turn.completed");
      expect(done).toMatchObject({ type: "turn.completed", ok: false, stopReason: "no_final_text" });
      expect(recorder!.events).toContainEqual(expect.objectContaining({
        type: "item.completed",
        itemType: "assistant_text",
        text: "The bot stopped before finishing.",
      }));
    } finally {
      unsub();
    }
  });

  it("keeps the stopped note and no_final_text on a user-typed turn where createQuietEnd does not call endTurn", async () => {
    await start([{
      lines: [
        initLine(),
        ...mcpToolLines(1, "openmausbot-agents", "no_reply_needed", {}),
        resultLine({ status: "SUCCESS", response: "" }),
      ],
    }]);
    const messages: Message[] = [{ id: "m1", role: "user", kind: "text", text: "hello", at: Date.now() }];
    const quietEnd = createQuietEnd(() => messages, () => instance!.adapter);
    const unsub = instance!.adapter.onEvent((event) => quietEnd(event));
    try {
      await instance!.adapter.sendTurn({ threadId: "t-quiet-user", text: "hello", hosted: true });
      const done = await recorder!.until((e) => e.type === "turn.completed");
      expect(recorder!.events.find((e) => e.type === "item.started" && e.itemType === "tool")).toMatchObject({ title: "no_reply_needed" });
      expect(recorder!.events.find((e) => e.type === "item.completed" && e.itemType === "assistant_text")).toMatchObject({
        text: "The bot stopped before finishing.",
      });
      expect(done).toMatchObject({ type: "turn.completed", ok: false, stopReason: "no_final_text" });
    } finally {
      unsub();
    }
  });

  it("handles endTurn mismatched turnId, cancelledTool, and post-endTurn busy error safely", async () => {
    const ready = join(scratch, "ready");
    const hold = join(scratch, "hold");
    await start([
      // 1) Mismatched turnId: endTurn must be a no-op.
      {
        lines: [
          initLine("conv-mismatch"),
          resultLine({ conversation_id: "conv-mismatch", status: "SUCCESS", response: "" }),
        ],
        holdAfter: 0,
        holdFile: hold,
        readyFile: ready,
      },
      // 2) cancelledTool + endTurn: still settles ok: false, stopReason: "cancelled_tool".
      {
        lines: [
          initLine("conv-cancel"),
          ...mcpToolLines(1, "openmausbot-agents", "no_reply_needed", {}, "ERROR", "context canceled"),
          resultLine({ conversation_id: "conv-cancel", status: "SUCCESS", response: "" }),
        ],
      },
      // 3) Transient busy error after endTurn: must not trigger resumeWhenFree / turn.retrying.
      {
        lines: [
          initLine("conv-busy-after-quiet"),
          ...mcpToolLines(1, "openmausbot-agents", "no_reply_needed", {}),
          resultLine({ conversation_id: "conv-busy-after-quiet", status: "ERROR", response: "", error: "Resource exhausted (429)" }),
        ],
      },
    ]);
    expect(instance!.adapter.endTurn).toBeTypeOf("function");

    // Case 1: mismatched turnId
    const t1 = await instance!.adapter.sendTurn({ threadId: "t-end-mismatch", text: "hi", hosted: true });
    await expect.poll(() => existsSync(ready), { timeout: 5_000 }).toBe(true);
    await instance!.adapter.endTurn!("t-end-mismatch", "wrong-turn-id");
    writeFileSync(hold, "");
    const done1 = await recorder!.until((e) => e.type === "turn.completed" && e.turnId === t1.turnId);
    expect(done1).toMatchObject({ ok: false, stopReason: "no_final_text" });
    expect(recorder!.events.some((e) => e.turnId === t1.turnId && e.type === "item.completed" && e.itemType === "assistant_text" && e.text === "The bot stopped before finishing.")).toBe(true);

    // Case 2: cancelledTool + endTurn
    const peerOnly: Message[] = [{ id: "m1", role: "user", kind: "text", text: "wake", from: { botId: "peer-1", name: "Peer", color: "#000000" }, at: 1 }];
    const quietEnd = createQuietEnd(() => peerOnly, () => instance!.adapter);
    const unsub = instance!.adapter.onEvent((event) => quietEnd(event));
    try {
      const t2 = await instance!.adapter.sendTurn({ threadId: "t-end-cancel", text: "wake", hosted: true });
      const done2 = await recorder!.until((e) => e.type === "turn.completed" && e.turnId === t2.turnId);
      expect(done2).toMatchObject({ ok: false, stopReason: "cancelled_tool" });

      // Case 3: transient busy error after endTurn
      const t3 = await instance!.adapter.sendTurn({ threadId: "t-end-busy", text: "wake", hosted: true });
      const done3 = await recorder!.until((e) => e.type === "turn.completed" && e.turnId === t3.turnId);
      expect(done3).toMatchObject({ ok: false, stopReason: "no_final_text" });
      expect(recorder!.events.filter((e) => e.turnId === t3.turnId && e.type === "turn.retrying")).toEqual([]);
    } finally {
      unsub();
    }
  });

  it("uses the Gemini 1M catalog window for sessionPromptFor despite a stale model window and avoids 24-tool recycling", async () => {
    await start([{
      lines: [
        initLine("conv-gemini-budget"),
        agentStep(1, { conversation_id: "conv-gemini-budget", usage: { input_tokens: 89_600, output_tokens: 100, cache_read_tokens: 0 } }),
        agentStep(2, { conversation_id: "conv-gemini-budget", usage: { input_tokens: 41_600, output_tokens: 200, cache_read_tokens: 150_000 } }),
        resultLine({ conversation_id: "conv-gemini-budget", status: "SUCCESS", response: "ok" }),
      ],
    }], "agy-budget");

    const store = new Store(() => ({ instanceId: "agy-budget", model: "gemini-4-neon-high" }));
    const bot = store.createBot();
    const threadId = bot.threadId;
    const task = store.taskByThread(bot.id, threadId)!;
    // Simulate a stale reported window left on the task from a different model.
    task.nativePrompt = {
      cursor: "old-codex-session",
      first: 50_000,
      last: 90_000,
      window: { model: "gpt-6.3-astra", tokens: 258_400 },
    };
    store.markTaskDispatched(bot.id, threadId, "agy-budget", "gemini-4-neon-high");

    await instance!.adapter.sendTurn({ threadId, text: "hi", model: "gemini-4-neon-high", hosted: true });
    const done = await recorder!.until((e) => e.type === "turn.completed") as Extract<RuntimeEvent, { type: "turn.completed" }>;
    expect(done.prompt).toEqual({ first: 89_600, last: 191_600 });

    store.setResumeCursor(bot.id, "agy-budget", "conv-gemini-budget", threadId);
    const recorded = store.recordNativePrompt(bot.id, threadId, "agy-budget", done.prompt!, done.contextWindow);
    expect(recorded?.window).toEqual({ model: "gpt-6.3-astra", tokens: 258_400 });

    const catalogWindow = knownCatalogContextWindow(instance!.models, "gemini-4-neon-high");
    expect(catalogWindow).toBe(1_048_576);
    const sessionPrompt = sessionPromptFor({
      report: task.nativePrompt,
      cursor: task.resumeCursors["agy-budget"],
      model: "gemini-4-neon-high",
      catalogWindow,
    });
    expect(sessionPrompt).toEqual({ first: 89_600, last: 191_600, contextWindow: 1_048_576 });
    expect(shouldRecycleProviderSession({
      compacted: false,
      sessionPrompt,
      lastTurnToolRounds: 41,
      sessionToolRounds: 72,
    })).toBe(false);
  });
});

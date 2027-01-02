// Codex driver contract tests, run against the scripted fake app-server
// in server/testing/fake-codex-app-server.ts — the driver must drive the
// JSON-RPC handshake, normalize notifications into canonical events, and
// surface server->client approval requests as request.opened.
//
// The fake is a shebang script — the same constraint codex.cmd itself
// hits on Windows. resolveCliSpawn covers both, so these run everywhere.
import { spawnSync, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { appendFileSync, chmodSync, copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PROVIDER_CREDENTIAL_ENV, WORKSPACE_CREDENTIAL_ENV } from "../config.ts";
import type { ProviderInstance, SendTurnInput } from "../contracts.ts";
import * as procs from "../procs.ts";
import { createQuietEnd } from "../quiet-end.ts";
import { RepeatDetector, repeatCall } from "../repeat-detector.ts";
import { ANSWER_NOW } from "../send-deliver.ts";
import type { Message } from "../store.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { expectFailedLaunch } from "../testing/failed-launch.ts";
import { withSystemChanges } from "../turn-context.ts";
import { CodexDriver } from "./codex.ts";
import * as codexText from "./codex-text.ts";
import { resetFromText } from "./rate-limits.ts";
import { accessRules } from "./turn-access.ts";
import { warmPool } from "./warm-pool.ts";
import { retireAppServer } from "./codex-catalog.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { AGENTS_IDENTITY, AGENTS_PROXY, expectAgentsBudget, listAgentsTools } from "../testing/agents-tools.ts";

vi.mock("./warm-pool.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./warm-pool.ts")>();
  return { ...actual, warmPool: actual.createWarmPool({ totalmem: () => 32 * 1024 ** 3, freemem: () => 16 * 1024 ** 3, cpus: () => 16 }) };
});

const SLOW_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "slow-version-cli.ts");
const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-codex-app-server.ts");
const ASTRA_REJECTION_MESSAGE = "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.";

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

/** A user's git identity and the transport their credential helper and SSH
 * commit signing depend on. A bot's `git` is the user's `git`: the driver
 * composes no GIT_ name of its own, so none of this is rewritten or dropped. */
const GIT_IDENTITY_ENV = {
  GIT_AUTHOR_NAME: "Ada Lovelace",
  GIT_AUTHOR_EMAIL: "ada@example.com",
  GIT_COMMITTER_NAME: "Ada Lovelace",
  GIT_COMMITTER_EMAIL: "ada@example.com",
  GIT_SSH_COMMAND: "ssh -o IdentitiesOnly=yes",
  SSH_AUTH_SOCK: "/tmp/omb-test-agent.sock",
} as const;

/** Every git env name the identity guard writes. Snapshotted per test and put back
 * in cleanup: a leaked value would change git's behaviour for whatever runs
 * next in this process. */
const GIT_ENV_NAMES = [...Object.keys(GIT_IDENTITY_ENV), "GIT_CONFIG_GLOBAL"];

/** A dropped response stream the CLI reconnects by itself, as codex-cli sent it. */
const STREAM_RECONNECTS = [2, 3, 4].map((n) => ({
  method: "error",
  params: {
    error: {
      message: `Reconnecting... ${n}/5`,
      codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
      additionalDetails: "stream disconnected before completion: websocket closed by server before response.completed",
      misalignment: null,
    },
    willRetry: true,
    threadId: "codex-thread-1",
    turnId: "01a172c9-7be2-7832-8c46-c890904f750e",
  },
}));

// codex 0.178.0's own line once a ChatGPT plan has ended
const PLAN_ENDED = "To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus.";

const USAGE_LIMIT = {
  method: "error",
  params: {
    error: {
      message: "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 8:31 PM.",
      codexErrorInfo: "usageLimitExceeded",
      additionalDetails: null,
      misalignment: null,
    },
    willRetry: false,
    threadId: "codex-thread-1",
    turnId: "01a172d0-1d87-7542-84a4-f6e4eacb8b5a",
  },
};

describe("CodexDriver.decodeConfig", () => {
  it("defaults to the codex binary with fullAuto off", () => {
    expect(CodexDriver.decodeConfig({})).toEqual({ cli: "codex", fullAuto: false });
    expect(CodexDriver.decodeConfig(undefined)).toEqual({ cli: "codex", fullAuto: false });
    expect(CodexDriver.decodeConfig({ fullAuto: true }).fullAuto).toBe(true);
    // anything non-true is off — a truthy string must not enable full auto
    expect(CodexDriver.decodeConfig({ fullAuto: "yes" }).fullAuto).toBe(false);
  });
});

describe("CodexDriver turns (fake app-server)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;
  let gitEnvBefore: Map<string, string | undefined>;

  const create = async (
    opts: { cli?: string; mode?: string; fullAuto?: boolean; environment?: Record<string, string> } = {},
  ) => {
    if (opts.mode) process.env.FAKE_CODEX_MODE = opts.mode;
    instance = await CodexDriver.create({
      instanceId: "codex-test",
      displayName: "Codex Test",
      environment: opts.environment ?? {},
      enabled: true,
      config: { cli: opts.cli ?? FAKE_CLI, fullAuto: opts.fullAuto ?? false },
    });
    recorder = recordEvents(instance.adapter);
  };

  beforeEach(() => {
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "omb-codex-test-"));
    gitEnvBefore = new Map(GIT_ENV_NAMES.map((name) => [name, process.env[name]]));
  });

  const astraFixture = () => {
    const rejection = join(scratch, "astra-rejection");
    const log = join(scratch, "astra-turns");
    const reject = (message = ASTRA_REJECTION_MESSAGE) => writeFileSync(rejection, message);
    reject();
    return {
      reject,
      environment: { CODEX_HOME: scratch, FAKE_CODEX_ASTRA_REJECTION: rejection, FAKE_CODEX_TURN_LOG: log },
      requests: () => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)),
    };
  };

  it("does not substitute an older Astra after a quota rotation", async () => {
    const fixture = astraFixture();
    await create({ environment: { ...fixture.environment, FAKE_CODEX_VERSION: "0.177.0" } });
    const model = "gpt-6.3-astra";
    await instance.adapter.sendTurn({ threadId: "quota", model, exactModel: model, text: "resume", canContinue: () => true });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: false });
    expect(fixture.requests().map(request => request.model)).toEqual([model]);
    expect(recorder.events.some(event => event.type === "runtime.error" && event.usageLimit)).toBe(false);
    expect(instance.modelForTurn?.(model)).toBe("gpt-6.2-astra");
  });

  it("checks the live Codex login before writing a continuation", async () => {
    await create({ mode: "bench-quiet", environment: { CODEX_HOME: scratch } });
    const sent = vi.fn();
    await instance.adapter.sendTurn({ threadId: "quota", text: "resume", expectedIdentity: "swapped", canContinue: () => true, onPromptSent: sent });
    expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: false });
    expect(sent).not.toHaveBeenCalled();
  });

  it("keeps both transient retries after a GPT-6.3 Astra rejection", async () => {
    const fixture = astraFixture();
    const state = join(scratch, "astra-transients");
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    await create({ environment: {
      ...fixture.environment, FAKE_CODEX_VERSION: "0.177.0", FAKE_CODEX_TRANSIENTS: "2", FAKE_CODEX_STATE: state,
    } });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-astra-retries", model: "gpt-6.2-astra", text: "hello" });
    expect(await recorder.until((event) => event.type === "turn.completed"))
      .toMatchObject({ turnId, ok: true, model: "gpt-6.2-astra" });
    expect(readFileSync(state, "utf8")).toBe("3");
    expect(fixture.requests().map((request) => request.model)).toEqual(["gpt-6.3-astra", ...Array(3).fill("gpt-6.2-astra")]);
    expect(recorder.events.filter((event) => event.type === "turn.started").map((event) => event.turnId)).toEqual([turnId]);
    expect(recorder.events.filter((event) => event.type === "turn.retrying").map((event) => [event.turnId, event.attempt]))
      .toEqual([[turnId, 1], [turnId, 2]]);
    expect(recorder.events.filter((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toHaveLength(1);
    expect(recorder.events.filter((event) => event.type === "runtime.error")).toEqual([]);
    expect(recorder.events.filter((event) => event.type === "turn.completed")).toHaveLength(1);
  });

  it("answers on GPT-6.2 Astra with an update note and uses the new CLI on the next turn", async () => {
    const fixture = astraFixture();
    const dump = join(scratch, "astra-app-server");
    const cli = join(scratch, "fake-codex.ts");
    copyFileSync(FAKE_CLI, cli);
    for (const name of ["tagged-reply.ts", "too-long.ts"]) copyFileSync(join(dirname(FAKE_CLI), name), join(scratch, name));
    chmodSync(cli, 0o755);
    vi.stubEnv("FAKE_CODEX_VERSION", "0.177.0");
    try {
      await create({ cli, environment: { ...fixture.environment, FAKE_CODEX_DUMP: dump } });
      const turn = { threadId: "t-astra-update", model: "gpt-6.2-astra", text: "hello" };
      const first = await instance.adapter.sendTurn(turn);
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === first.turnId))
        .toMatchObject({ ok: true, model: "gpt-6.2-astra" });
      const notices = recorder.events.filter((event) => event.type === "turn.notice");
      expect(notices).toEqual([expect.objectContaining({ notice: "codex-astra-update" })]);
      const reply = recorder.events.find((event) => event.type === "item.completed" && event.itemType === "assistant_text");
      expect(reply).toBeDefined();
      expect(recorder.events.indexOf(notices[0]!)).toBeGreaterThan(recorder.events.indexOf(reply!));
      expect(recorder.events.filter((event) => event.type === "runtime.error")).toEqual([]);
      expect(instance.confirmedModel?.("gpt-6.3-astra")).toBe(false);
      expect(instance.modelForTurn?.(turn.model)).toBe("gpt-6.2-astra");

      const session = recorder.events.find((event) => event.type === "session.started");
      expect(session?.sessionId).toBeDefined();
      const pending = await instance.adapter.sendTurn({ ...turn, text: "still waiting", resumeCursor: session?.sessionId });
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === pending.turnId))
        .toMatchObject({ ok: true, model: "gpt-6.2-astra" });
      expect(fixture.requests()).toEqual([
        { model: "gpt-6.3-astra", text: "hello" },
        { model: "gpt-6.2-astra", text: "hello" },
        { model: "gpt-6.2-astra", text: "still waiting" },
      ]);
      expect(recorder.events.filter((event) => event.type === "turn.notice")).toHaveLength(1);
      const { calls } = JSON.parse(readFileSync(dump, "utf8"));
      const methods = calls.map((call: { method: string }) => call.method);
      expect(methods.filter((method: string) => method === "thread/start")).toHaveLength(1);
      expect(methods.filter((method: string) => method === "turn/start")).toHaveLength(2);

      vi.stubEnv("FAKE_CODEX_VERSION", "0.177.3");
      fixture.reject("");
      appendFileSync(cli, "\n");
      expect(instance.modelForTurn?.(turn.model)).toBe("gpt-6.3-astra");
      const next = await instance.adapter.sendTurn({
        ...turn, text: "next", resumeCursor: session?.sessionId, resumeModel: "gpt-6.2-astra",
        resumeFallback: { text: "Earlier context. Next." },
      });
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === next.turnId))
        .toMatchObject({ ok: true, model: "gpt-6.3-astra" });
      expect(recorder.events.filter((event) => event.type === "turn.notice")).toHaveLength(1);
      expect(instance.confirmedModel?.("gpt-6.3-astra")).toBe(true);
      expect(fixture.requests().at(-1)).toEqual({ model: "gpt-6.3-astra", text: "Earlier context. Next." });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(["account change", "catalog change", "rollout recheck"])("remembers an Astra rollout rejection until %s", async (recovery) => {
    const fixture = astraFixture();
    const auth = (email: string) => writeFileSync(join(scratch, "auth.json"), JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { id_token: `.${Buffer.from(JSON.stringify({ email })).toString("base64url")}.` },
    }));
    auth("first@example.test");
    await create({ environment: { ...fixture.environment, FAKE_CODEX_VERSION: "0.177.3" } });
    const turn = { threadId: "t-astra-rollout", model: "gpt-6.3-astra" };
    const send = async (text: string) => {
      const { turnId } = await instance.adapter.sendTurn({ ...turn, text });
      return recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    };
    expect(await send("hello")).toMatchObject({ ok: true, model: "gpt-6.2-astra" });
    await instance.refreshModels?.();
    expect(await send("again")).toMatchObject({ ok: true, model: "gpt-6.2-astra" });
    expect(fixture.requests().map((request) => request.model)).toEqual(["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-astra"]);
    expect(recorder.events.filter((event) => event.type === "runtime.error")).toEqual([]);
    expect(recorder.events.filter((event) => event.type === "turn.notice")).toEqual([expect.objectContaining({ notice: "codex-astra-fallback" })]);

    fixture.reject("");
    if (recovery === "account change") auth("second@example.test");
    if (recovery === "catalog change") {
      vi.stubEnv("FAKE_CODEX_MODEL_PAGES", JSON.stringify([{ data: [{ id: "gpt-6.3-astra", isDefault: true }] }]));
      await instance.refreshModels?.();
    }
    if (recovery === "rollout recheck") vi.spyOn(performance, "now").mockReturnValue(performance.now() + 60 * 60_000);
    try {
      expect(await send("available")).toMatchObject({ ok: true, model: "gpt-6.3-astra" });
      expect(fixture.requests().at(-1)).toEqual({ model: "gpt-6.3-astra", text: "available" });
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
    expect(recorder.events.filter((event) => event.type === "turn.notice")).toHaveLength(1);

    fixture.reject();
    expect(await send("gone again")).toMatchObject({ ok: true, model: "gpt-6.2-astra" });
    expect(recorder.events.filter((event) => event.type === "turn.notice")).toHaveLength(2);
  });

  it("names GPT-6.2 Astra once in an answer when the model list changes on the way", async () => {
    const fixture = astraFixture();
    await create({ mode: "steer", environment: { ...fixture.environment, FAKE_CODEX_VERSION: "0.180.0" } });
    await instance.adapter.sendTurn({ threadId: "t-astra-list", model: "gpt-6.3-astra", text: "count" });
    await recorder.until((event) => event.type === "content.delta");
    vi.stubEnv("FAKE_CODEX_MODEL_PAGES", JSON.stringify([{ data: [{ id: "gpt-6.3-astra", isDefault: true }] }]));
    await instance.refreshModels?.();
    vi.unstubAllEnvs();
    expect(instance.modelForTurn?.("gpt-6.3-astra")).toBe("gpt-6.3-astra");
    expect(await instance.adapter.steer!("t-astra-list", "go on")).toBe(true);
    expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true, model: "gpt-6.2-astra" });
    expect(recorder.events.filter((event) => event.type === "turn.notice")).toHaveLength(1);
  });

  it.each([
    JSON.stringify({ detail: ASTRA_REJECTION_MESSAGE }),
    "unexpected status 400 Bad Request: " + JSON.stringify({ detail: ASTRA_REJECTION_MESSAGE }),
    "The model 'gpt-6.3-astra' does not exist or you do not have access to it.",
    "Model gpt-6.3-astra is not available for this account.",
    "unknown model gpt-6.3-astra",
    "unexpected status 404 Not Found: model_not_found",
  ])("answers on GPT-6.2 Astra when OpenAI says %s", async (words) => {
    const fixture = astraFixture();
    fixture.reject(words);
    await create({ environment: { ...fixture.environment, FAKE_CODEX_VERSION: "0.180.0" } });
    await instance.adapter.sendTurn({ threadId: "t-astra-words", model: "gpt-6.3-astra", text: "hello" });
    expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true, model: "gpt-6.2-astra" });
    expect(fixture.requests().map((request) => request.model)).toEqual(["gpt-6.3-astra", "gpt-6.2-astra"]);
    expect(recorder.events.filter((event) => event.type === "runtime.error")).toEqual([]);
  });

  it("reports a plan without either Astra once and asks for GPT-6.3 again on the next turn", async () => {
    const fixture = astraFixture();
    const plan = join(scratch, "plan.json");
    writeFileSync(plan, "{}");
    writeFileSync(plan + ".error", JSON.stringify({ message: ASTRA_REJECTION_MESSAGE.replace("6.3", "6.2"), codex_error_info: "model_not_found" }));
    await create({ environment: { ...fixture.environment, FAKE_CODEX_VERSION: "0.180.0", FAKE_CODEX_PLAN: plan } });
    const turn = { threadId: "t-astra-plan", model: "gpt-6.3-astra", text: "hello" };
    await instance.adapter.sendTurn(turn);
    expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: false });
    expect(recorder.events.filter((event) => event.type === "runtime.error"))
      .toMatchObject([{ usageLimit: { planModel: true }, effectiveModel: "gpt-6.2-astra" }]);
    expect(fixture.requests().map((request) => request.model)).toEqual(["gpt-6.3-astra", "gpt-6.2-astra"]);
    expect(recorder.events.filter((event) => event.type === "turn.notice")).toEqual([]);
    expect(instance.modelForTurn?.(turn.model)).toBe(turn.model);
  });

  it("runs a continuation on its exact Astra whatever an earlier turn learned", async () => {
    const fixture = astraFixture();
    await create({ environment: { ...fixture.environment, FAKE_CODEX_VERSION: "0.180.0" } });
    const send = async (threadId: string, exactModel?: string) => {
      const { turnId } = await instance.adapter.sendTurn({
        threadId, model: "gpt-6.3-astra", text: threadId, ...(exactModel && { exactModel, canContinue: () => true }),
      });
      return recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    };
    expect(await send("first")).toMatchObject({ ok: true, model: "gpt-6.2-astra" });
    fixture.reject("");
    expect(await send("claimed", "gpt-6.3-astra")).toMatchObject({ ok: true, model: "gpt-6.3-astra" });
  });

  it("starts a new signed-in user's Astra-only turn without a setup prompt", async () => {
    const rejection = join(scratch, "astra-rejection");
    writeFileSync(rejection, "");
    const data = [{ id: "gpt-6.3-astra", displayName: "GPT-6.3 Astra", isDefault: true }];
    await create({ environment: {
      FAKE_CODEX_ASTRA_REJECTION: rejection, FAKE_CODEX_VERSION: "0.177.1",
      FAKE_CODEX_MODEL_PAGES: JSON.stringify([{ data, nextCursor: null }]),
    } });
    expect(instance.models).toEqual({ default: "gpt-6.3-astra", options: [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra" }] });
    await instance.adapter.sendTurn({ threadId: "t-astra-only", model: instance.models.default, text: "hello" });
    await recorder.until((event) => event.type === "turn.completed");
    expect(recorder.events.filter((event) => event.type === "turn.completed")).toEqual([expect.objectContaining({ ok: true, model: "gpt-6.3-astra" })]);
    expect(recorder.events.filter((event) => event.type === "runtime.error")).toEqual([]);
    expect(recorder.events.filter((event) => event.type === "turn.notice")).toEqual([]);
  });

  afterEach(async () => {
    delete process.env.FAKE_CODEX_MODE;
    delete process.env.FAKE_CODEX_DUMP;
    delete process.env.FAKE_CODEX_TRANSIENTS;
    delete process.env.FAKE_CODEX_PARTIAL_FAILS;
    delete process.env.FAKE_CODEX_LATE_COMPLETE;
    delete process.env.FAKE_CODEX_EARLY_EXITS;
    delete process.env.FAKE_CODEX_EARLY_EXIT_MESSAGE;
    delete process.env.FAKE_CODEX_STATE;
    delete process.env.FAKE_CODEX_RETRY_SCALE;
    delete process.env.FAKE_CODEX_RATE_LIMITS;
    delete process.env.FAKE_CODEX_USAGE;
    delete process.env.FAKE_CODEX_USAGE_REPLAY;
    delete process.env.FAKE_CODEX_USAGE_TURNS;
    delete process.env.FAKE_CODEX_MESSAGES;
    delete process.env.FAKE_CODEX_NO_INJECT;
    delete process.env.FAKE_CODEX_RECONCILE_ERROR;
    delete process.env.FAKE_CODEX_ELICIT;
    delete process.env.OPENAI_API_KEY;
    delete process.env.BOX_TOKEN;
    delete process.env.OMB_TTS_KEY;
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    for (const name of FOREIGN_CREDENTIALS) delete process.env[name];
    for (const [name, value] of gitEnvBefore) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    recorder?.stop();
    await instance?.dispose();
    vi.restoreAllMocks();
    await removeTempDir(scratch);
  });

  it.each(["happy", "resume"])("keeps %s request bytes identical with tracing on and off", async (mode) => {
    const previous = process.env.ORBIT_TURN_TIMING;
    const requests: string[] = [];
    try {
      for (const flag of ["0", "1"]) {
        process.env.ORBIT_TURN_TIMING = flag;
        const dump = join(scratch, `timing-${flag}.json`);
        await create({ mode, environment: { FAKE_CODEX_DUMP: dump } });
        await instance.adapter.sendTurn({ threadId: "t-timing", text: "current", system: "memory and task", resumeCursor: "remembered", resumeFallback: { text: "history and current" }, systemUpdate: "new instructions" });
        await recorder.until((event) => event.type === "turn.completed");
        requests.push(JSON.stringify(JSON.parse(readFileSync(dump, "utf8")).calls));
        recorder.stop();
        await instance.dispose();
      }
      expect(requests[1]).toBe(requests[0]);
    } finally {
      if (previous === undefined) delete process.env.ORBIT_TURN_TIMING;
      else process.env.ORBIT_TURN_TIMING = previous;
    }
  });

  it("traces process ready, dispatch, first token and turn end", async () => {
    vi.stubEnv("ORBIT_TURN_TIMING", "1");
    vi.stubEnv("OMB_DATA_DIR", scratch);
    try {
      await create({ mode: "happy" });
      await instance.adapter.sendTurn({ threadId: "t-trace", text: "current" });
      await recorder.until((event) => event.type === "turn.completed");
    } finally {
      vi.unstubAllEnvs();
    }
    const row = JSON.parse(readFileSync(join(scratch, "turn-traces.jsonl"), "utf8").trim().split("\n").at(-1)!);
    const closed = (phase: string) => row.spans.some((span: { phase: string; end: number | null }) => span.phase === phase && span.end !== null);
    expect(["spawn", "initialize", "start", "dispatch", "first_event", "completion"].filter((phase) => !closed(phase))).toEqual([]);
    expect(Object.keys(row.marks)).toEqual(expect.arrayContaining(["first_visible_text", "native_completion", "driver_completion"]));
    expect(row.engine).toBe("codex");
  });

  it.each([60, 61, undefined])("requires a measured job line of at most sixty tokens (%s)", async (visible) => {
    const model = "gpt-6.3-astra";
    const text = "You are in the middle of: packing. Next step: count boxes.";
    const last = visible && { outputTokens: 100 + visible, reasoningOutputTokens: 100 };
    writeFileSync(join(scratch, "models_cache.json"), JSON.stringify({ models: [{ slug: model }] }));
    const helper = codexText.createCodexText(FAKE_CLI, () => ({
      ...process.env, CODEX_HOME: scratch, FAKE_CODEX_PROFILES: "1", FAKE_CODEX_MODE: "bench-quiet",
      FAKE_CODEX_USAGE: JSON.stringify([{ last }]), FAKE_CODEX_MESSAGES: JSON.stringify([{ text }]),
    }), () => model);
    try {
      expect(await helper.generateText("Pack the crates.", { jobLine: true })).toBe(visible === 60 ? text : "");
    } finally {
      helper.dispose();
    }
  });

  it.each(["ready", "late", "superseded"])("sends a job line only when ready at the matching shortening (%s)", async (mode) => {
    const helpers = vi.spyOn(codexText, "createCodexText");
    const spawn = vi.spyOn(procs, "spawnCli");
    const fixture = astraFixture();
    fixture.reject("");
    await create({ mode: "steer", environment: { ...fixture.environment, FAKE_CODEX_VERSION: "0.180.0" } });
    const line = "You are in the middle of: checking seed orders. Next step: compare the peach invoices.";
    let deliver!: (text: string) => void;
    const answer = new Promise<string>((resolve) => { deliver = resolve; });
    const write = vi.spyOn(helpers.mock.results.at(-1)!.value, "generateText").mockReturnValue(answer);
    await instance.adapter.sendTurn({
      threadId: "t-short", model: "gpt-6.3-astra", text: "Check seed orders.", chatBack: () => ["The price changed."],
    });
    await recorder.until((e) => e.type === "content.delta");
    const child = spawn.mock.results.at(-1)!.value;
    const sent = vi.spyOn(child.stdin, "write");
    const notify = (method: string, item: object) => child.stdout.emit("data", JSON.stringify({
      method, params: { threadId: "codex-thread-1", turnId: "native-turn-1", item },
    }) + "\n");
    const compact = { type: "contextCompaction", id: "short" };
    notify("item/completed", { type: "agentMessage", phase: "commentary", text: "Totals checked." });
    notify("item/started", compact);
    if (mode === "superseded") notify("item/started", { type: "userMessage", content: [{ type: "text", text: "Pause." }] });
    if (mode === "late") notify("item/completed", compact);
    deliver(line);
    await answer;
    if (mode !== "late") notify("item/completed", compact);
    notify("item/completed", compact);
    const messages = sent.mock.calls.map(([raw]) => JSON.parse(String(raw))).filter((call) => call.method === "turn/steer");
    if (!messages.length) await instance.adapter.steer!("t-short", "Finish.");
    await recorder.until((e) => e.type === "turn.completed");
    expect(messages.map((call) => call.params.input[0].text)).toEqual(mode === "ready" ? [line] : []);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0]![0]).toContain("Totals checked.");
    expect(write.mock.calls[0]![0]).toContain("The price changed.");
  });

  it("steers the native running turn without starting another turn", async () => {
    await create({ mode: "steer" });
    expect(instance.adapter.capabilities.queueing).toBe(true);
    expect(await instance.adapter.steer!("missing", "extra")).toBe(false);
    await instance.adapter.sendTurn({ threadId: "t-steer", text: "first" });
    await recorder.until((e) => e.type === "content.delta");
    expect(await instance.adapter.steer!("t-steer", "extra")).toBe(true);
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
    expect(recorder.events).toContainEqual(expect.objectContaining({ type: "content.delta", delta: expect.stringContaining("extra") }));
    expect(await instance.adapter.steer!("t-steer", "late")).toBe(false);
  });

  it.each([["gpt-6.2-sol", true], ["custom::demo", false]])("tells only ChatGPT that its quick line stays above the answer (%s)", async (model, told) => {
    await create({ mode: "steer" });
    const dump = join(scratch, "steer-stays.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-stays", model, text: "first" });
    await recorder.until((e) => e.type === "content.delta");
    expect(await instance.adapter.steer!("t-stays", `${ANSWER_NOW}\n\nextra`, undefined, { fromUser: true })).toBe(true);
    await recorder.until((e) => e.type === "turn.completed");
    const [note, ...rest] = sentCalls(dump).find((call) => call.method === "turn/steer")!.params.input[0].text.split("\n\n");
    expect(rest).toEqual(["extra"]);
    expect(note.startsWith(ANSWER_NOW.slice(0, -1))).toBe(true);
    expect(note.includes("stays above your final answer")).toBe(told);
  });

  it("joins no line sent after a change to Ask to a turn that runs on Auto", async () => {
    await create({ mode: "steer" });
    await instance.adapter.sendTurn({ threadId: "t-steer-ask", text: "first", approval: "auto" });
    await recorder.until((e) => e.type === "content.delta");
    expect(await instance.adapter.steer!("t-steer-ask", "ask me first", undefined, { approval: "ask" })).toBe(false);
    expect(await instance.adapter.steer!("t-steer-ask", "extra", undefined, { approval: "auto" })).toBe(true);
    await recorder.until((e) => e.type === "turn.completed");
  });

  // Both routing IDs in the recording are redacted.
  const steerFrame = (event: { params: Record<string, unknown> }) =>
    JSON.stringify({ ...event, params: { ...event.params, threadId: "codex-thread-1", turnId: "native-turn-1" } }) + "\n";

  it.each([false, true])("tells a C13 follow-up that earlier final answers stay visible (later commentary: %s)", async (commentary) => {
    const recorded = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/codex/steer-after-answer.json", import.meta.url), "utf8"));
    const messages = recorded.reply.events
      .filter((event: { method: string }) => event.method === "item/completed")
      .map((event: { params: { item: { text: string; phase: string } } }) => event.params.item);
    await create({ mode: "steer", environment: { FAKE_CODEX_MESSAGES: JSON.stringify(messages) } });
    const spawn = vi.spyOn(procs, "spawnCli");
    const dump = join(scratch, "steer.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-c13", text: recorded.stamp.prompt, system: "Wink instructions." });
    await recorder.until((e) => e.type === "content.delta");
    const stdout = spawn.mock.results.at(-1)!.value.stdout;
    stdout.emit("data", steerFrame(recorded.reply.events[0]));
    if (commentary) {
      const beforeAnswer = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/codex/steer-before-answer.json", import.meta.url), "utf8"));
      stdout.emit("data", steerFrame(beforeAnswer.reply.events[0]));
    }
    expect(recorder.events).toContainEqual(expect.objectContaining({ type: "item.completed", itemType: "assistant_text", phase: "final_answer", last: true }));
    expect(await instance.adapter.steer!("t-c13", recorded.stamp.steer)).toBe(true);
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
    const calls = sentCalls(dump);
    expect(calls.filter((call) => call.method === "turn/start")).toHaveLength(1);
    expect(calls.find((call) => call.method === "turn/start")?.params.input).toEqual([{ type: "text", text: recorded.stamp.prompt }]);
    expect(calls.find((call) => call.method === "turn/steer")?.params).toEqual({
      threadId: "codex-thread-1", expectedTurnId: "native-turn-1", clientUserMessageId: expect.any(String), input: recorded.reply.steer.params.input,
    });
    expect(recorded.reply.steer.params.input[0].text).toContain("earlier final answer");
    expect(recorded.reply.steer.params.input[0].text).toContain("stays visible");
    expect(recorded.reply.steer.params.input[0].text.endsWith(`\n\n${recorded.stamp.steer}`)).toBe(true);
    const texts = recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text");
    expect(texts.slice(-messages.length)).toMatchObject(messages.map(({ text, phase }: { text: string; phase: string }) => ({ text, phase })));
    expect(messages).toHaveLength(2);
    expect(messages[0].text.match(/^\d+\. /gm)).toHaveLength(40);
    expect(messages[1]).toMatchObject({ text: "CONDOR-8868", phase: "final_answer" });
  });

  it("a final answer before a steer is read is not the turn's last", async () => {
    await create({ mode: "steer", environment: { FAKE_CODEX_STEERS: JSON.stringify([["read:0", "accept"], ["accept", "done"]]), FAKE_CODEX_MESSAGES: JSON.stringify([{ text: "Eggs", phase: "final_answer" }]) } });
    await instance.adapter.sendTurn({ threadId: "t-unread", text: "first" });
    await recorder.until((e) => e.type === "content.delta");
    expect(await instance.adapter.steer!("t-unread", "one")).toBe(true);
    expect(await instance.adapter.steer!("t-unread", "two")).toBe(true);
    const said = await recorder.until((e) => e.type === "item.completed" && e.itemType === "assistant_text");
    expect(said).not.toHaveProperty("last");
    await recorder.until((e) => e.type === "turn.completed");
  });

  it.each([0, 1, 2])("sends a steer unchanged before any final answer (%s commentary messages)", async (count) => {
    const recorded = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/codex/steer-before-answer.json", import.meta.url), "utf8"));
    await create({ mode: "steer" });
    const spawn = vi.spyOn(procs, "spawnCli");
    const dump = join(scratch, "steer-before-answer.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-before-answer", text: recorded.stamp.prompt });
    await recorder.until((e) => e.type === "content.delta");
    const stdout = spawn.mock.results.at(-1)!.value.stdout;
    for (const event of recorded.reply.events.slice(0, count)) stdout.emit("data", steerFrame(event));
    expect(recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text")).toHaveLength(count);
    expect(recorder.events.some((e) => e.type === "item.completed" && e.itemType === "assistant_text" && e.phase === "final_answer")).toBe(false);
    expect(await instance.adapter.steer!("t-before-answer", recorded.stamp.steer)).toBe(true);
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(sentCalls(dump).find((call) => call.method === "turn/steer")?.params.input).toEqual([{ type: "text", text: recorded.stamp.steer }]);
  });

  /** Steers into a working turn, logging each read as it is reported. */
  const steerReads = async (steers: string[][], environment: Record<string, string> = {}) => {
    await create({ mode: "steer", environment: { FAKE_CODEX_STEERS: JSON.stringify(steers), ...environment } });
    const spawn = vi.spyOn(procs, "spawnCli");
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-reads", text: "first" });
    await recorder.until((e) => e.type === "content.delta");
    const reads: string[] = [];
    const steer = (name: string, text = name) => instance.adapter.steer!("t-reads", text, (taken) => reads.push(`${name}:${taken}`));
    const done = () => recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    const child: ChildProcess = spawn.mock.results.at(-1)!.value;
    return { child, reads, steer, done };
  };

  it("matches each read to its own steer by id, whatever order the server reads them in", async () => {
    const { reads, steer, done } = await steerReads([["accept"], ["accept", "read:1", "read:0", "done"]]);
    expect(instance.adapter.capabilities.steerConsumed).toBe(true);
    expect(await steer("a", "same")).toBe(true);
    expect(reads).toEqual([]);
    expect(await steer("b", "same")).toBe(true);
    expect(await done()).toMatchObject({ ok: true });
    expect(reads).toEqual(["b:true", "a:true"]);
  });

  it("matches reads by text, oldest first, when the server echoes no id", async () => {
    const { reads, steer, done } = await steerReads([["accept"], ["accept", "read:0"], ["accept", "done"]], { FAKE_CODEX_READS: "text" });
    expect(await steer("a", "same")).toBe(true);
    expect(await steer("b", "same")).toBe(true);
    await vi.waitFor(() => expect(reads).toEqual(["a:true"]));
    expect(await steer("c")).toBe(true);
    await done();
    expect(reads).toEqual(["a:true", "b:false", "c:false"]);
  });

  it("reports a read that beats its own acceptance once", async () => {
    const { reads, steer, done } = await steerReads([["read:0", "accept", "done"]]);
    expect(await steer("a")).toBe(true);
    await done();
    expect(reads).toEqual(["a:true"]);
  });

  it("refuses a steer the turn ended on, so the caller sends it once itself", async () => {
    const { child, reads, steer, done } = await steerReads([[], []]);
    const write = vi.spyOn(child.stdin!, "write");
    const ended = steer("a");
    const { id } = JSON.parse(String(write.mock.calls.at(-1)![0]));
    child.stdout!.emit("data", [{ id, result: { turnId: "native-turn-1" } }, { method: "turn/completed", params: { turn: { status: "completed" } } }]
      .map((frame) => `${JSON.stringify(frame)}\n`).join(""));
    expect(await ended).toBe(false);
    await done();

    await instance.adapter.sendTurn({ threadId: "t-unanswered", text: "first" });
    await recorder.until((e) => e.type === "content.delta" && e.threadId === "t-unanswered");
    const unanswered = instance.adapter.steer!("t-unanswered", "b", (taken) => reads.push(`b:${taken}`));
    await instance.adapter.interruptTurn("t-unanswered");
    expect(await unanswered).toBe(false);
    expect(reads).toEqual([]);
  });

  it("takes only the lines already read to 6.2 when 6.3 refuses before work", async () => {
    const fixture = astraFixture();
    fixture.reject("");
    await create({ mode: "steer-quiet", environment: {
      ...fixture.environment, FAKE_CODEX_VERSION: "0.180.0",
      FAKE_CODEX_STEERS: JSON.stringify([["read:0", "accept"], ["read:1", "accept"], ["accept"]]),
    } });
    const spawn = vi.spyOn(procs, "spawnCli");
    const threadId = "t-read-restart";
    await instance.adapter.sendTurn({ threadId, text: "count red", model: "gpt-6.3-astra" });
    await recorder.until(e => e.type === "thread.token-usage.updated");
    const reads: boolean[] = [];
    for (const text of ["only blue", "in July", "and August"]) {
      expect(await instance.adapter.steer!(threadId, text, taken => reads.push(taken))).toBe(true);
    }
    expect(reads).toEqual([true, true]);
    process.env.FAKE_CODEX_MODE = "bench-quiet";
    const error = { message: ASTRA_REJECTION_MESSAGE };
    const failed = { method: "turn/completed", params: { turn: { status: "failed", error } } };
    spawn.mock.results.at(-1)!.value.stdout.emit("data", JSON.stringify(failed) + "\n");
    expect(await recorder.until(e => e.type === "turn.completed")).toMatchObject({ ok: true, model: "gpt-6.2-astra" });
    expect(reads).toEqual([true, true, false]);
    expect(fixture.requests()).toEqual([
      { model: "gpt-6.3-astra", text: "count red" },
      { model: "gpt-6.2-astra", text: "count red\n\nonly blue\n\nin July" },
    ]);
  });

  it("drops an accepted steer when the turn restarts on another model", async () => {
    await create({ mode: "steer-quiet", environment: { FAKE_CODEX_STEERS: JSON.stringify([["accept"]]), FAKE_CODEX_VERSION: "0.177.0" } });
    const spawn = vi.spyOn(procs, "spawnCli");
    await instance.adapter.sendTurn({ threadId: "t-restart", text: "first", model: "gpt-6.3-astra" });
    await recorder.until((e) => e.type === "thread.token-usage.updated");
    const reads: boolean[] = [];
    expect(await instance.adapter.steer!("t-restart", "extra", (taken) => reads.push(taken))).toBe(true);
    const stdout = spawn.mock.results.at(-1)!.value.stdout;
    const error = { message: ASTRA_REJECTION_MESSAGE };
    stdout.emit("data", `${JSON.stringify({ method: "error", params: { error, willRetry: false } })}\n`);
    expect(reads).toEqual([]);
    stdout.emit("data", `${JSON.stringify({ method: "turn/completed", params: { turn: { status: "failed", error } } })}\n`);
    expect(reads).toEqual([false]);
    await instance.adapter.interruptTurn("t-restart");
    await recorder.until((e) => e.type === "turn.completed");
    expect(reads).toEqual([false]);
  });

  it("falls back when native steering rejects the turn", async () => {
    await create({ mode: "steer-reject" });
    await instance.adapter.sendTurn({ threadId: "t-reject", text: "first" });
    await recorder.until((e) => e.type === "content.delta");
    expect(await instance.adapter.steer!("t-reject", "extra")).toBe(false);
    await instance.adapter.interruptTurn("t-reject");
    await recorder.until((e) => e.type === "turn.completed");
    expect(await instance.adapter.steer!("t-reject", "late")).toBe(false);
  });

  it("hands the app-server child no credential it was not granted, known or not", async () => {
    await create();
    const dump = join(scratch, "dump-allowlist.json");
    process.env.FAKE_CODEX_DUMP = dump;
    for (const name of FOREIGN_CREDENTIALS) process.env[name] = `${name}-must-not-leak`;

    await instance.adapter.sendTurn({ threadId: "t-cred-allowlist", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(Object.keys(seen.env).filter((name) => FOREIGN_CREDENTIALS.includes(name))).toEqual([]);
  });

  it("hands the child the user's own git identity, not one of its own", async () => {
    Object.assign(process.env, GIT_IDENTITY_ENV);
    process.env.GIT_CONFIG_GLOBAL = join(scratch, "gitconfig");
    const parentGitNames = Object.keys(process.env).filter((name) => name.startsWith("GIT_")).sort();
    await create();
    const dump = join(scratch, "git-identity.json");
    // After create() on purpose: childEnv() spreads process.env fresh at each
    // sendTurn(), not at create() time, so the dump path still reaches the child.
    process.env.FAKE_CODEX_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-git-identity", text: "commit and push it" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    for (const [name, value] of Object.entries(GIT_IDENTITY_ENV)) expect(seen.env[name]).toBe(value);
    expect(seen.env.GIT_CONFIG_GLOBAL).toBe(process.env.GIT_CONFIG_GLOBAL);
    // Adding a GIT_ name would override the user's identity; dropping one
    // would strip the credential helper or the agent SSH signing needs.
    expect(Object.keys(seen.env).filter((name) => name.startsWith("GIT_")).sort()).toEqual(parentGitNames);
    expect(seen.argv.join(" ")).not.toMatch(/\bgit\b|credential|authorization|basic /i);
  });

  it("passes GH_TOKEN to the child so gh uses the right account, and still strips GITHUB_TOKEN", async () => {
    await create();
    const dump = join(scratch, "gh-token.json");
    process.env.FAKE_CODEX_DUMP = dump;
    process.env.GH_TOKEN = "gh-token-must-survive";
    process.env.GITHUB_TOKEN = "github-token-must-not-leak";

    await instance.adapter.sendTurn({ threadId: "t-gh-token", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.env.GH_TOKEN).toBe("gh-token-must-survive");
    expect(seen.env.GITHUB_TOKEN).toBeUndefined();
  });

  it("reports the last call's prompt and the engine's window, never the thread total", async () => {
    await create({ mode: "usage-calls" });
    await instance.adapter.sendTurn({ threadId: "t-prompt", text: "hi" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true, prompt: { first: 25_881, last: 29_357 }, contextWindow: 258_400 });
  });

  it("forwards the app-server's account rate limits as account.rate-limits.updated", async () => {
    process.env.FAKE_CODEX_RATE_LIMITS = "1";
    await create();
    await instance.adapter.sendTurn({ threadId: "t-limits", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(instance.adapter.capabilities.rateLimits).toBe(true);
    // primary/secondary become the named windows; epoch seconds become milliseconds
    expect(recorder.events.filter((e) => e.type === "account.rate-limits.updated")).toMatchObject([
      {
        windows: [
          { id: "five_hour", usedPercent: 12, resetsAt: 1_790_000_000_000, windowMinutes: 300 },
          { id: "seven_day", usedPercent: 76, resetsAt: 1_790_172_800_000, windowMinutes: 10_080 },
        ],
      },
    ]);
  });

  it("runs the handshake and normalizes a full turn", async () => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CODEX_DUMP = dump;
    process.env.OPENAI_API_KEY = "sk-should-not-leak";
    // workspace credentials the harness may hold (env-injected at boot by
    // the desktop shell) must never ride into the CLI child
    process.env.BOX_TOKEN = "box-should-not-leak";
    process.env.OMB_TTS_KEY = "tts-should-not-leak";

    const { turnId } = await instance.adapter.sendTurn({
      threadId: "t-happy",
      text: "list files",
      system: "You are Testy.",
      model: "gpt-6.2-sol",
    });
    await recorder.until((e) => e.type === "turn.completed");

    const types = recorder.events.map((e) => e.type);
    expect(types).toEqual([
      "turn.started",
      "session.started",
      "item.started", // commandExecution ls -la
      "item.started", // webSearch OpenMausBot
      "item.completed", // commandExecution done
      "item.completed", // webSearch done
      "content.delta",
      "item.completed", // assistant_text
      "thread.token-usage.updated",
      "turn.completed",
    ]);
    expect(recorder.events.every((e) => e.turnId === turnId && e.provider === "codex")).toBe(true);
    expect(recorder.events.find((e) => e.type === "session.started")).toMatchObject({
      sessionId: "codex-thread-1",
      model: "fake-codex-model",
    });
    expect(recorder.events.find((e) => e.type === "thread.token-usage.updated")).toMatchObject({
      input: 7,
      output: 3,
      cachedInput: 4,
    });
    expect(recorder.events.filter((event) => event.itemId === "w1")).toMatchObject([
      { type: "item.started", itemType: "tool", title: "web_search" },
      { type: "item.completed", itemType: "tool", ok: true },
    ]);
    // codex reports the THREAD total; the driver turns it into this turn's
    // figure so the harness never sums a running total
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true, usage: { input: 7, output: 3, cachedInput: 4 } });

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.env.OPENAI_API_KEY).toBeUndefined();
    expect(seen.env.BOX_TOKEN).toBeUndefined();
    expect(seen.env.OMB_TTS_KEY).toBeUndefined();
    const methods = seen.calls.map((c: { method: string }) => c.method);
    expect(methods).toEqual(["initialize", "initialized", "plugin/reconcile", "skills/list", "thread/start", "turn/start"]);
    const turnStart = seen.calls.at(-1);
    expect(turnStart.params.input[0].text).toBe("list files");
    const threadStart = seen.calls.find((c: { method: string }) => c.method === "thread/start");
    expect(threadStart.params).toMatchObject({ model: "gpt-6.2-sol", modelProvider: "openai" });
  });

  it.each([
    { method: "item/started", params: { item: { id: "r1", type: "reasoning", summary: [], content: [] } } },
    { method: "item/reasoning/textDelta", params: { itemId: "r1", contentIndex: 0, delta: "" } },
    { method: "item/reasoning/summaryTextDelta", params: { itemId: "r1", summaryIndex: 0, delta: "" } },
  ])("opens a reasoning stream on $method without visible text", async (notification) => {
    const fixture = join(scratch, "reasoning.json");
    writeFileSync(fixture, JSON.stringify([{
      ...notification,
      params: { threadId: "codex-thread-1", turnId: "native-turn-1", ...notification.params },
    }]));
    await create({ environment: { FAKE_CODEX_TOOL_FIXTURE: fixture } });
    await instance.adapter.sendTurn({ threadId: "t-reasoning", text: "think hard" });
    await recorder.until((e) => e.type === "turn.completed");

    const reasoning = recorder.events.filter((e) => e.type === "content.delta" && e.streamKind === "reasoning_text");
    expect(reasoning).toMatchObject([{ delta: "" }]);
  });

  it("names commandExecution Bash and webSearch WebSearch", async () => {
    await create();
    await instance.adapter.sendTurn({ threadId: "t-verb", text: "list files" });
    await recorder.until((event) => event.type === "turn.completed");
    expect(recorder.events.find((event) => event.type === "item.started" && event.itemId === "i1")).toMatchObject({
      title: "ls -la",
      verb: "Bash",
    });
    expect(recorder.events.find((event) => event.type === "item.started" && event.itemId === "w1")).toMatchObject({
      title: "web_search",
      verb: "WebSearch",
    });
  });

  it.each(["completed", "failed", "interrupted"])("goes on after a helper's own turn %s", async (status) => {
    const helper = { threadId: "helper-thread", turnId: "helper-turn" };
    const error = { message: "helper stream closed" };
    await create({ environment: { CODEX_HOME: scratch, FAKE_CODEX_FIRST: JSON.stringify([
      { method: "item/completed", params: { threadId: "codex-thread-1", turnId: "native-turn-1", item: { id: "c1", type: "agentMessage", phase: "commentary", text: "I'll check" } } },
      ...(status === "failed" ? [{ method: "error", params: { ...helper, error, willRetry: false } }] : []),
      { method: "turn/completed", params: { threadId: helper.threadId, turn: { id: helper.turnId, status, ...(status === "failed" && { error }) } } },
    ]) } });
    await instance.adapter.sendTurn({ threadId: "t-helper", text: "Check ledger" });
    expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true, stopReason: null });
    expect(recorder.events.flatMap((event) => (event.type === "item.completed" && event.itemType === "assistant_text" ? event.text : []))).toEqual(["I'll check", "done from fake codex"]);
    expect(recorder.events.filter((event) => event.type === "runtime.error")).toEqual([]);
  });

  it("shows a helper call from start to finish on a normal turn", async () => {
    const fixture = join(scratch, "helper.json");
    const dump = join(scratch, "dump.json");
    const item = { id: "sub-1", type: "collabAgentToolCall", tool: "spawn_agent" };
    const turn = { threadId: "codex-thread-1", turnId: "native-turn-1" };
    writeFileSync(fixture, JSON.stringify([
      { method: "item/started", params: { ...turn, item: { ...item, status: "inProgress" } } },
      { method: "item/completed", params: { ...turn, item: { ...item, status: "completed" } } },
    ]));
    await create({ environment: { CODEX_HOME: scratch, FAKE_CODEX_TOOL_FIXTURE: fixture, FAKE_CODEX_DUMP: dump } });
    await instance.adapter.sendTurn({ threadId: "t-collab", text: "Check ledger" });
    await recorder.until((event) => event.type === "turn.completed");
    const { argv } = JSON.parse(readFileSync(dump, "utf8")) as { argv: string[] };
    const tools = recorder.events.filter((event) => (event.type === "item.started" || event.type === "item.completed") && event.itemType === "tool");
    const disabled = argv.some((arg) => arg.includes("multi_agent=false"));
    expect(disabled || tools.some(event => event.type === "item.started")).toBe(true);
    expect(disabled).toBe(false);
    expect(tools).toMatchObject([
      { type: "item.started", itemId: item.id, title: item.tool },
      { type: "item.completed", itemId: item.id, ok: true },
    ]);
  });

  it.each([
    ["ends at the first no_reply_needed result as a clean finish", [], 1],
    ["runs on past no_reply_needed when the user typed into the turn", [{ id: "m1", role: "user", kind: "text", text: "wake", at: Number.MAX_SAFE_INTEGER }], 2],
  ] as const)("%s", async (_name, typed, calls) => {
    const call = (id: string) => [
      { method: "item/started", params: { item: { id, type: "mcpToolCall", server: "agents", tool: "no_reply_needed", arguments: {} } } },
      { method: "item/completed", params: { item: { id, type: "mcpToolCall", server: "agents", tool: "no_reply_needed", status: "completed" } } },
    ];
    const fixture = join(scratch, "quiet-frames.json");
    writeFileSync(fixture, JSON.stringify([...call("q1"), ...call("q2")]));
    await create({ environment: { FAKE_CODEX_TOOL_FIXTURE: fixture, FAKE_CODEX_MESSAGES: JSON.stringify([{ text: "No response requested." }]) } });
    instance.adapter.onEvent(createQuietEnd(() => typed as unknown as Message[], () => instance.adapter));
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-quiet-end", text: "wake" });
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(done).toMatchObject({ ok: true, stopReason: null });
    expect(recorder.events.filter((event) => event.type === "item.started" && event.title === "no_reply_needed")).toHaveLength(calls);
    expect(recorder.events.some((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toBe(calls === 2);
    expect(recorder.events.some((event) => event.type === "runtime.error")).toBe(false);
    if (calls === 1) {
      const next = await instance.adapter.sendTurn({ threadId: "t-quiet-end", text: "hello", resumeCursor: "codex-thread-1" });
      await expect(recorder.until((event) => event.type === "turn.completed" && event.turnId === next.turnId)).resolves.toMatchObject({ ok: true });
    }
  });

  it("keeps the App maker turn out of the session log", async () => {
    const dump = join(scratch, "app-maker.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await create();
    await instance.adapter.sendTurn({ threadId: "t-maker", text: "Three ideas", ephemeral: true });
    await recorder.until((e) => e.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.calls.find((call: { method: string }) => call.method === "thread/start").params.ephemeral).toBe(true);
  });

  it("turns on live web search for the app-server spawn and thread/start", async () => {
    await create();
    const dump = join(scratch, "search-on.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-search-on", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain("app-server");
    expect(seen.argv).toContain("-c");
    expect(seen.argv).toContain('web_search="live"');
    const threadStart = seen.calls.find((c: { method: string }) => c.method === "thread/start");
    expect(threadStart.params.config).toMatchObject({ web_search: "live" });
  });

  it("asks before edits in Ask, overrides the sandbox in Auto and preserves an unset policy", async () => {
    await create();
    const policyFor = async (approval?: "ask" | "auto") => {
      const dump = join(scratch, `policy-${approval ?? "none"}.json`);
      process.env.FAKE_CODEX_DUMP = dump;
      const { turnId } = await instance.adapter.sendTurn({ threadId: `t-policy-${approval ?? "none"}`, text: "hi", approval });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      const seen = JSON.parse(readFileSync(dump, "utf8"));
      expect(seen.argv.join(" ")).not.toMatch(/sandbox|approval_policy/);
      return seen.calls.find((c: { method: string }) => c.method === "thread/start").params;
    };
    const ask = await policyFor("ask");
    expect(ask.approvalPolicy).toBe("untrusted");
    expect(ask).not.toHaveProperty("sandbox");
    const params = await policyFor();
    expect(params).not.toHaveProperty("approvalPolicy");
    expect(params).not.toHaveProperty("sandbox");
    expect(await policyFor("auto")).toMatchObject({ approvalPolicy: "never", sandbox: "danger-full-access" });
  });

  it("describes Auto, Ask and read-only using the actual Codex launch grants", async () => {
    await create();
    const rules = (turn: SendTurnInput["approval"], readOnly?: true) =>
      accessRules(instance.adapter.access!({ approval: turn, readOnly }), undefined);
    expect(rules("auto")).toContain("edit files and run commands without asking.");
    expect(rules("ask")).toContain("once the user approves");
    expect(rules("auto", true)).toContain("Read-only turn");
  });

  it("overrides a resumed thread's earlier settings and picks up Ask on the next dispatch", async () => {
    await create({ mode: "resume", fullAuto: true });
    const turn = async (approval: "auto" | "ask") => {
      const dump = join(scratch, approval + ".json");
      process.env.FAKE_CODEX_DUMP = dump;
      const { turnId } = await instance.adapter.sendTurn({ threadId: "switch", text: "go", approval, resumeCursor: "codex-thread-9" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      return JSON.parse(readFileSync(dump, "utf8")).calls.find((call: { method: string }) => call.method === "thread/resume").params;
    };
    expect(await turn("auto")).toMatchObject({ approvalPolicy: "never", sandbox: "danger-full-access" });
    expect(await turn("ask")).toMatchObject({ approvalPolicy: "untrusted", approvalsReviewer: "user" });
  });

  it.each([["teammate", { hosted: true }], ["unattended", { attended: false }]] as const)(
    "applies Auto on resume for a working %s turn", async (_, extra) => {
      await create({ mode: "resume" });
      const dump = join(scratch, "auto-resume.json");
      process.env.FAKE_CODEX_DUMP = dump;
      await instance.adapter.sendTurn({ threadId: "resume", text: "go", approval: "auto", resumeCursor: "codex-thread-9", ...extra });
      await recorder.until((e) => e.type === "turn.completed");
      const calls = JSON.parse(readFileSync(dump, "utf8")).calls;
      expect(calls.find((call: { method: string }) => call.method === "thread/resume").params)
        .toMatchObject({ approvalPolicy: "never", sandbox: "danger-full-access" });
    });

  it.each([["ask", "user"], ["auto", undefined]] as const)("sends approvalsReviewer only for the Ask chip (%s)", async (approval, reviewer) => {
    await create();
    const dump = join(scratch, `reviewer-${approval}.json`);
    process.env.FAKE_CODEX_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: `t-reviewer-${approval}`, text: "hi", approval });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const threadStart = seen.calls.find((c: { method: string }) => c.method === "thread/start");
    expect(threadStart.params.approvalsReviewer).toBe(reviewer);
  });

  it("carries the chip's policy onto a resumed thread", async () => {
    await create({ mode: "resume" });
    const dump = join(scratch, "resume-policy.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-resume-ask", text: "again", resumeCursor: "codex-thread-9", approval: "ask" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const resume = seen.calls.find((c: { method: string }) => c.method === "thread/resume");
    expect(resume.params).toStrictEqual({ threadId: "codex-thread-9", approvalPolicy: "untrusted", approvalsReviewer: "user" });
  });

  it.each([false, true])("gives a resumed thread the sandbox a fresh one gets (fullAuto %s)", async (fullAuto) => {
    await create({ mode: "resume", fullAuto });
    const sandboxOf = async (method: string, resumeCursor?: string) => {
      const dump = join(scratch, `sandbox-${method.replace("/", "-")}-${fullAuto}.json`);
      process.env.FAKE_CODEX_DUMP = dump;
      await instance.adapter.sendTurn({ threadId: `t-sandbox-${method}`, text: "write it", resumeCursor });
      await recorder.until((e) => e.type === "turn.completed" && e.threadId === `t-sandbox-${method}`);
      return JSON.parse(readFileSync(dump, "utf8")).calls.find((c: { method: string }) => c.method === method).params.sandbox;
    };
    const fresh = await sandboxOf("thread/start");
    expect(fresh).toBe(fullAuto ? "danger-full-access" : undefined);
    expect(await sandboxOf("thread/resume", "codex-thread-9")).toBe(fresh);
  });

  it.each([false, true])("runs a read-only turn in the read-only sandbox, every escalation sent to Wink (fullAuto %s)", async (fullAuto) => {
    await create({ mode: "resume", fullAuto });
    const policyOf = async (method: string, resumeCursor?: string) => {
      const dump = join(scratch, `read-only-${method.replace("/", "-")}-${fullAuto}.json`);
      process.env.FAKE_CODEX_DUMP = dump;
      await instance.adapter.sendTurn({ threadId: `t-read-only-${method}`, text: "write it", resumeCursor, approval: "auto", readOnly: true });
      await recorder.until((e) => e.type === "turn.completed" && e.threadId === `t-read-only-${method}`);
      const { sandbox, approvalPolicy, approvalsReviewer } = JSON.parse(readFileSync(dump, "utf8")).calls.find((c: { method: string }) => c.method === method).params;
      return { sandbox, approvalPolicy, approvalsReviewer };
    };
    const locked = { sandbox: "read-only", approvalPolicy: "untrusted", approvalsReviewer: "user" };
    expect(await policyOf("thread/start")).toEqual(locked);
    expect(await policyOf("thread/resume", "codex-thread-1")).toEqual(locked);
    expect(instance.adapter.access!({ approval: "auto", readOnly: true })).toEqual({ edits: "off", commands: "off" });
  });

  it("offers the approval chip unless fullAuto means nothing ever asks", async () => {
    await create();
    expect(instance.adapter.capabilities.askApproval).toBe(true);
    await instance.dispose();
    await create({ fullAuto: true });
    expect(instance.adapter.capabilities.askApproval).toBe(false);
  });

  it("keeps the full command when a Windows interpreter prefix is long", async () => {
    await create({ mode: "windows-command" });
    await instance.adapter.sendTurn({ threadId: "t-windows-command", text: "read notes" });

    const command = [
      "\"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\"",
      "-Command",
      `\"Get-Content -Raw -LiteralPath 'C:\\Users\\Ada\\workspaces\\${"very-long-folder\\".repeat(8)}NOTES.md'\"`,
    ].join(" ");
    expect(command.length).toBeGreaterThan(200);
    const opened = await recorder.until((event) => event.type === "request.opened");
    expect(recorder.events.find((event) => event.type === "item.started")).toMatchObject({
      type: "item.started",
      title: command,
    });
    expect(opened).toMatchObject({ requestType: "permission", summary: command.slice(0, 200), full: command });

    await instance.adapter.respondToRequest("t-windows-command", opened.requestId!, { behavior: "allow" });
    await recorder.until((event) => event.type === "turn.completed");
  });

  it("uses the instance environment for the Codex process", async () => {
    const codexHome = join(scratch, "custom-codex-home");
    await create({ environment: { CODEX_HOME: codexHome } });
    const dump = join(scratch, "environment.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-environment", text: "hi" });
    await recorder.until((event) => event.type === "turn.completed");

    expect(JSON.parse(readFileSync(dump, "utf8")).env.CODEX_HOME).toBe(codexHome);
  });

  it("mounts connected apps without placing credential values in argv", async () => {
    await create();
    const dump = join(scratch, "composio.json");
    process.env.FAKE_CODEX_DUMP = dump;
    expect(instance.adapter.capabilities.composioMcp).toBe(true);

    await instance.adapter.sendTurn({
      threadId: "t-composio",
      text: "check mail",
      integrations: {
        composio: {
          command: process.execPath,
          args: ["/tmp/connector-proxy.js"],
          env: {
            OMB_CONNECTOR_UPSTREAM_URL: "http://127.0.0.1:8799/api/internal/connectors/mcp",
            OMB_COMMS_TOKEN: "per-boot-token",
          },
        },
      },
    });
    await recorder.until((event) => event.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv.join(" ")).toContain("mcp_servers.openmausbot_connectors.command");
    expect(seen.argv.join(" ")).toContain("OMB_COMMS_TOKEN");
    expect(seen.argv.join(" ")).not.toContain("per-boot-token");
    expect(seen.env.WINK_MCP_OPENMAUSBOT_CONNECTORS_OMB_COMMS_TOKEN).toBe("per-boot-token");
  });

  it("isolates each MCP server's credentials with terminal sharing enabled", async () => {
    const recorded = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/codex/mcp-env-turn.json", import.meta.url), "utf8"));
    const messages = recorded.reply.events.filter((event: { method: string }) => event.method === "item/completed")
      .map((event: { params: { item: object } }) => event.params.item);
    await create({ mode: "bench-quiet", environment: { FAKE_CODEX_MESSAGES: JSON.stringify(messages) } });
    const dump = join(scratch, "isolated-mcp.json");
    process.env.FAKE_CODEX_DUMP = dump;
    const server = (token: string, bot: string) => ({
      command: process.execPath,
      args: ["-e", "process.stdout.write(JSON.stringify({token:process.env.OMB_COMMS_TOKEN,bot:process.env.OMB_BOT_ID}))"],
      env: { OMB_COMMS_TOKEN: token, OMB_BOT_ID: bot, ELECTRON_RUN_AS_NODE: "1" },
    });
    await instance.adapter.sendTurn({ threadId: "isolated", text: recorded.stamp.prompt, integrations: {
      composio: server("connector-token", "connector"), agents: server("scoped-token", "sender"), terminal: server("global-token", "terminal"),
      browser: server("browser-token", "browser"), phone: server("phone-token", "phone"), localComputer: server("computer-token", "computer"),
    } });
    await recorder.until((event) => event.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const config = new Map<string, unknown>(seen.argv.filter((arg: string) => arg.startsWith("mcp_servers.")).map((arg: string) => {
      const at = arg.indexOf("=");
      return [arg.slice(0, at), JSON.parse(arg.slice(at + 1))];
    }));
    for (const [name, token, bot] of [["openmausbot_connectors", "connector-token", "connector"], ["agents", "scoped-token", "sender"], ["terminal", "global-token", "terminal"],
      ["browser", "browser-token", "browser"], ["openmausbot_phone", "phone-token", "phone"], ["computer", "computer-token", "computer"]]) {
      const prefix = `mcp_servers.${name}`;
      const keys = config.get(`${prefix}.env_vars`) as string[];
      const env = Object.fromEntries(keys.map((key) => [key, seen.env[key]]));
      const reply = spawnSync(config.get(`${prefix}.command`) as string, config.get(`${prefix}.args`) as string[], { env, encoding: "utf8", windowsHide: true });
      expect(reply.status).toBe(0);
      expect(JSON.parse(reply.stdout)).toEqual({ token, bot });
      expect(seen.argv.join(" ")).not.toContain(token);
    }
    expect(recorder.events).toContainEqual(expect.objectContaining({ type: "item.completed", phase: "final_answer", text: messages.at(-1).text }));
  });

  it.each(["", "0", "1"])("mounts peer-agent comms with catalog flag %s and private credentials", async (flag) => {
    vi.stubEnv("ORBIT_WINK_TOOL_CATALOG", flag);
    await create();
    const dump = join(scratch, "agents.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await instance.adapter.sendTurn({
      threadId: "t-agents",
      text: "ask the researcher",
      integrations: {
        agents: {
          command: process.execPath,
          args: ["/tmp/agents-proxy.js"],
          env: {
            ELECTRON_RUN_AS_NODE: "1",
            OMB_HARNESS_URL: "http://127.0.0.1:8799",
            OMB_BOT_ID: "captain",
            OMB_THREAD_ID: "t-agents",
            OMB_COMMS_TOKEN: "peer-comms-secret",
            OMB_TURN_DEPTH: "0",
          },
        },
      },
    });
    await recorder.until((event) => event.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv.join(" ")).toContain("mcp_servers.agents.command");
    expect(seen.argv.join(" ")).toContain("/tmp/agents-proxy.js");
    expect(seen.argv).toContain("mcp_servers.agents.tool_timeout_sec=300");
    expect(seen.argv.join(" ")).toContain("OMB_COMMS_TOKEN");
    expect(seen.argv.join(" ")).not.toContain("peer-comms-secret");
    expect(seen.env.WINK_MCP_AGENTS_OMB_COMMS_TOKEN).toBe("peer-comms-secret");
    expect(instance.adapter.capabilities.agentsMcp).toBe(true);
    expect(seen.env.WINK_MCP_AGENTS_OMB_WINK_TOOL_CATALOG).toBe(flag === "0" ? undefined : "1");
    vi.unstubAllEnvs();
  });

  it("keeps the Wink tool schemas Codex loads every call inside the budget", async () => {
    vi.stubEnv("ORBIT_WINK_TOOL_CATALOG", "");
    await create();
    const dump = join(scratch, "agents-budget.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-agents-budget", text: "hi", integrations: { agents: { command: process.execPath, args: [AGENTS_PROXY], env: AGENTS_IDENTITY } } });
    await recorder.until((event) => event.type === "turn.completed");
    const prefix = "WINK_MCP_AGENTS_";
    // SAFETY: the fake app-server dumps its own process.env, whose values are strings
    const env = JSON.parse(readFileSync(dump, "utf8")).env as Record<string, string>;
    const tools = await listAgentsTools(Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith(prefix)).map(([key, value]) => [key.slice(prefix.length), value])));
    expectAgentsBudget("Codex", tools, 17_500);
    vi.unstubAllEnvs();
  });

  it("mounts the Local VM computer MCP server without placing credentials in argv", async () => {
    await create();
    const dump = join(scratch, "local-computer.json");
    process.env.FAKE_CODEX_DUMP = dump;
    expect(instance.adapter.capabilities.computerMcp).toBe(true);

    await instance.adapter.sendTurn({
      threadId: "t-local-computer",
      text: "open the browser",
      integrations: {
        localComputer: {
          command: process.execPath,
          args: ["/tmp/container-mcp.js", "podman", "openmausbot-computer", "/run/cua.sock"],
          env: { ELECTRON_RUN_AS_NODE: "1", OMB_VM_TOKEN: "vm-secret" },
        },
      },
    });
    await recorder.until((event) => event.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv.join(" ")).toContain("mcp_servers.computer.command");
    expect(seen.argv.join(" ")).toContain("/tmp/container-mcp.js");
    expect(seen.argv.join(" ")).toContain("OMB_VM_TOKEN");
    expect(seen.argv.join(" ")).not.toContain("vm-secret");
    expect(seen.env.WINK_MCP_COMPUTER_OMB_VM_TOKEN).toBe("vm-secret");
  });

  it("mounts the remote computer proxy without placing its token in argv", async () => {
    await create();
    const dump = join(scratch, "remote-computer.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await instance.adapter.sendTurn({
      threadId: "t-remote-computer",
      text: "take a screenshot",
      integrations: {
        computer: { boxId: "box-123", token: "remote-secret" },
      },
    });
    await recorder.until((event) => event.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv.join(" ")).toContain("mcp_servers.computer.command");
    expect(seen.argv.join(" ")).toContain("computer-proxy");
    expect(seen.argv.join(" ")).toContain("OGB_BOX_TOKEN");
    expect(seen.argv.join(" ")).not.toContain("remote-secret");
    expect(seen.env.WINK_MCP_COMPUTER_OGB_BOX_ID).toBe("box-123");
    expect(seen.env.WINK_MCP_COMPUTER_OGB_BOX_TOKEN).toBe("remote-secret");
  });

  it("sends the local provider when the picker id is custom-encoded", async () => {
    await create({ environment: { UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-secret" } });
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await instance.adapter.sendTurn({
      threadId: "t-local",
      text: "hi",
      model: "unsloth::Qwen3.6-35B-A3B-bf16:qwen3-5-6-n-r-reasoning",
    });
    await recorder.until((e) => e.type === "turn.completed");
    const threadStart = JSON.parse(readFileSync(dump, "utf8")).calls.find((c: { method: string }) => c.method === "thread/start");
    expect(threadStart.params).toMatchObject({
      model: "Qwen3.6-35B-A3B-bf16:qwen3-5-6-n-r-reasoning",
      modelProvider: "unsloth",
    });
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain("model_providers.unsloth.base_url=\"http://127.0.0.1:8888/v1\"");
    expect(JSON.stringify(seen.argv)).not.toContain("unsloth-secret");
    expect(seen.env.OPENMAUSBOT_LOCAL_UNSLOTH_API_KEY).toBe("unsloth-secret");
  });

  it("streams agentMessage deltas without re-emitting the settled text", async () => {
    process.env.FAKE_CODEX_MODE = "stream";
    await create();
    await instance.adapter.sendTurn({ threadId: "t-stream", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const text = recorder.events.filter(
      (e: any) => e.type === "content.delta" && e.streamKind === "assistant_text",
    );
    // the two streamed chunks only — no third whole-message fallback delta
    expect(text.map((d: any) => d.delta)).toEqual(["done from ", "fake codex"]);
    const settled = recorder.events.filter(
      (e: any) => e.type === "item.completed" && e.itemType === "assistant_text",
    );
    expect(settled).toHaveLength(1);
    expect((settled[0] as any).text).toBe("done from fake codex");
  });

  it("tries thread/resume with a cursor and reuses the thread id", async () => {
    await create({ mode: "resume" });
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-resume", text: "again", resumeCursor: "codex-thread-9" });
    const started = await recorder.until((e) => e.type === "session.started");
    expect(started).toMatchObject({ sessionId: "codex-thread-9" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const methods = seen.calls.map((c: { method: string }) => c.method);
    expect(methods).toContain("thread/resume");
    expect(methods).not.toContain("thread/start");
    expect(seen.argv).toContain('web_search="live"');
  });

  it("keeps the app-server warm for the thread's next turn and respawns when the spawn shape changes", async () => {
    await create({ mode: "resume" });
    const spawn = vi.spyOn(procs, "spawnCli");
    const dump = join(scratch, "warm.json");
    process.env.FAKE_CODEX_DUMP = dump;
    const turn = async (extra: Partial<SendTurnInput> = {}) => {
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-warm", text: "hi", model: "gpt-6.2-sol", cwd: scratch, ...extra });
      return recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    };
    const methods = () => sentCalls(dump).map((call) => call.method);
    expect(await turn()).toMatchObject({ ok: true });
    expect(await turn({ resumeCursor: "codex-thread-1" })).toMatchObject({ ok: true });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(methods()).toEqual(["initialize", "initialized", "plugin/reconcile", "skills/list", "thread/start", "turn/start", "turn/start"]);
    expect(sentCalls(dump).find((call) => call.method === "skills/list")?.params).toEqual({ cwds: [scratch] });

    const warm = spawn.mock.results[0]!.value as ChildProcess;
    expect(await turn({ resumeCursor: "codex-thread-1", model: "gpt-6-luna" })).toMatchObject({ ok: true });
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(methods()).toEqual(["initialize", "initialized", "plugin/reconcile", "skills/list", "thread/resume", "turn/start"]);
    expect(await turn({ resumeCursor: "codex-thread-1", model: "gpt-6-luna", cwd: tmpdir() })).toMatchObject({ ok: true });
    expect(spawn).toHaveBeenCalledTimes(3);
    expect(methods()).toEqual(["initialize", "initialized", "plugin/reconcile", "skills/list", "thread/resume", "turn/start"]);
    expect(sentCalls(dump).find((call) => call.method === "skills/list")?.params).toEqual({ cwds: [tmpdir()] });
    // a compacted thread comes back without a cursor: fresh process, fresh thread
    expect(await turn({ model: "gpt-6-luna", cwd: tmpdir() })).toMatchObject({ ok: true });
    expect(spawn).toHaveBeenCalledTimes(4);
    expect(methods()).toEqual(["initialize", "initialized", "plugin/reconcile", "skills/list", "thread/start", "turn/start"]);

    const last = spawn.mock.results[3]!.value as ChildProcess;
    await instance.dispose();
    // no app-server outlives its instance: the stale one died at the first respawn, the idle one on dispose
    await Promise.all([warm, last].map((child) => (child.exitCode !== null || child.signalCode !== null ? undefined : once(child, "close"))));
  });

  it("starts the thread's next turn on a new app-server when an AI update installed during the first", async () => {
    await create({ mode: "resume" });
    const spawnCli = procs.spawnCli;
    const spawn = vi.spyOn(procs, "spawnCli").mockImplementationOnce((...args) => {
      const child = spawnCli(...args);
      warmPool.update("codex", "CLI update")();
      return child;
    });
    const turn = async (extra: Partial<SendTurnInput> = {}) => {
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-update", text: "hi", model: "gpt-6.2-sol", cwd: scratch, ...extra });
      return recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    };
    expect(await turn()).toMatchObject({ ok: true });
    expect(await turn({ resumeCursor: "codex-thread-1" })).toMatchObject({ ok: true });
    expect(spawn).toHaveBeenCalledTimes(2);
    const first = spawn.mock.results[0]!.value as ChildProcess;
    await (first.exitCode !== null || first.signalCode !== null ? undefined : once(first, "close"));
  });

  it.each([-32601, -32603])("starts the turn when plugin/reconcile returns %s", async (code) => {
    await create();
    const dump = join(scratch, "reconcile-error.json");
    process.env.FAKE_CODEX_DUMP = dump;
    process.env.FAKE_CODEX_RECONCILE_ERROR = String(code);
    await instance.adapter.sendTurn({ threadId: "t-reconcile-error", text: "go", cwd: scratch });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(sentCalls(dump).map((call) => call.method)).toEqual(["initialize", "initialized", "plugin/reconcile", "thread/start", "turn/start"]);
  });

  it("starts the turn when plugin/reconcile is never answered", async () => {
    await create();
    let onReconcile!: () => void;
    const reconcile = new Promise<void>((resolve) => { onReconcile = resolve; });
    let threadStarted = false;
    const spawn = procs.spawnCli;
    vi.spyOn(procs, "spawnCli").mockImplementation((...args) => {
      const child = spawn(...args);
      const stdin = child.stdin!;
      const write = stdin.write;
      vi.spyOn(stdin, "write").mockImplementation((chunk, ...args) => {
        const { method } = JSON.parse(String(chunk));
        if (method === "plugin/reconcile") {
          onReconcile();
          return true;
        }
        if (method === "thread/start") threadStarted = true;
        return Reflect.apply(write, stdin, [chunk, ...args]);
      });
      return child;
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await instance.adapter.sendTurn({ threadId: "t-reconcile-silent", text: "go", cwd: scratch });
      await reconcile;
      await vi.advanceTimersByTimeAsync(59_999);
      expect(threadStarted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(threadStarted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
  });

  it("never hands a reader turn the warm app-server a full-access turn left on the thread", async () => {
    await create({ mode: "resume", fullAuto: true });
    const spawn = vi.spyOn(procs, "spawnCli");
    const dump = join(scratch, "reader-warm.json");
    process.env.FAKE_CODEX_DUMP = dump;
    const turn = async (extra: Partial<SendTurnInput> = {}) => {
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-reader-warm", text: "hi", ...extra });
      return recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    };
    expect(await turn()).toMatchObject({ ok: true });
    expect(await turn({ resumeCursor: "codex-thread-1", readOnly: true })).toMatchObject({ ok: true });
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(sentCalls(dump).map((call) => call.method)).toEqual(["initialize", "initialized", "config/read", "thread/start", "turn/start"]);
  });

  it("starts a fresh thread when the turn's access differs from the thread's, so a guest never keeps the owner's helper tools", async () => {
    await create({ mode: "resume" });
    const dump = join(scratch, "access-change.json");
    process.env.FAKE_CODEX_DUMP = dump;
    let n = 0;
    // a new Wink thread each turn, so no warm app-server carries a thread over
    const turn = async (extra: Partial<SendTurnInput> = {}) => {
      const { turnId } = await instance.adapter.sendTurn({ threadId: `t-access-${n++}`, text: "go", resumeFallback: { text: "history\n\ngo" }, ...extra });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      const calls = sentCalls(dump);
      return { methods: calls.map((call) => call.method).filter((method) => method.startsWith("thread/")), input: calls.find((call) => call.method === "turn/start")?.params.input };
    };
    const guest = { readOnly: true as const, approval: "ask" as const };
    const fresh = { methods: ["thread/start"], input: [{ type: "text", text: "history\n\ngo" }] };
    // a cursor from before a restart may be an owner's thread
    expect(await turn({ resumeCursor: "codex-thread-9", ...guest })).toEqual(fresh);
    expect(await turn({ resumeCursor: "codex-thread-1", ...guest })).toEqual({ methods: ["thread/resume"], input: [{ type: "text", text: "go" }] });
    // the owner gets a thread with its own tools back
    expect(await turn({ resumeCursor: "codex-thread-1" })).toEqual(fresh);
    expect(await turn({ resumeCursor: "codex-thread-1", ...guest })).toEqual(fresh);
    expect(await turn({ resumeCursor: "codex-thread-9" })).toMatchObject({ methods: ["thread/resume"] });
  });

  it("ends a warm app-server on Stop, so the next turn spawns again", async () => {
    await create({ mode: "steer" });
    const spawn = vi.spyOn(procs, "spawnCli");
    const steered = async (resumeCursor?: string) => {
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-warm-stop", text: "hi", resumeCursor });
      await recorder.until((e) => e.type === "content.delta" && e.turnId === turnId);
      return turnId;
    };
    const first = await steered();
    expect(await instance.adapter.steer!("t-warm-stop", "more")).toBe(true);
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === first)).toMatchObject({ ok: true });
    const second = await steered("codex-thread-1");
    expect(spawn).toHaveBeenCalledTimes(1);
    await instance.adapter.interruptTurn("t-warm-stop");
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === second)).toMatchObject({ ok: false, stopReason: "interrupted" });
    const warm = spawn.mock.results[0]!.value as ChildProcess;
    expect(warm.exitCode !== null || warm.signalCode !== null).toBe(true);
    await steered("codex-thread-1");
    expect(spawn).toHaveBeenCalledTimes(2);
    await instance.adapter.interruptTurn("t-warm-stop");
  });

  // codex sends one thread/tokenUsage/updated per model call: `last` is that
  // call, `total` the thread so far (tokens: [input, cachedInput, output])
  const tokens = ([inputTokens, cachedInputTokens, outputTokens]: number[]) => ({
    inputTokens,
    cachedInputTokens,
    outputTokens,
  });
  const usageTurn = async (threadId: string, reports: unknown[], opts: { resumeCursor?: string } = {}) => {
    process.env.FAKE_CODEX_USAGE = JSON.stringify(reports);
    await instance.adapter.sendTurn({ threadId, text: "go", ...opts });
    return recorder.until((e) => e.type === "turn.completed");
  };

  it("reports the whole turn's spend when the turn makes several model calls", async () => {
    await create();
    const done = await usageTurn("t-calls", [
      { last: tokens([100, 0, 10]), total: tokens([100, 0, 10]) },
      { last: tokens([150, 50, 20]), total: tokens([250, 50, 30]) },
      { last: tokens([200, 100, 30]), total: tokens([450, 150, 60]) },
    ]);
    expect(done).toMatchObject({ usage: { input: 450, output: 60, cachedInput: 150 } });
  });

  it("reports only this turn on a resumed thread whose total carries earlier turns", async () => {
    await create({ mode: "resume" });
    // the restored thread usage the app-server replays after thread/resume
    process.env.FAKE_CODEX_USAGE_REPLAY = JSON.stringify({ last: tokens([300, 100, 20]), total: tokens([1000, 400, 90]) });
    const done = await usageTurn(
      "t-resumed-usage",
      [
        { last: tokens([200, 100, 10]), total: tokens([1200, 500, 100]) },
        { last: tokens([300, 200, 25]), total: tokens([1500, 700, 125]) },
      ],
      { resumeCursor: "codex-thread-9" },
    );
    expect(done).toMatchObject({ usage: { input: 500, output: 35, cachedInput: 300 } });
  });

  it("does not count a repeat of the previous call at the start of a resumed turn", async () => {
    await create({ mode: "resume" });
    process.env.FAKE_CODEX_USAGE_REPLAY = JSON.stringify({ last: tokens([300, 100, 20]), total: tokens([1000, 400, 90]) });
    // a rate-limit-only report repeats the restored total and its last call
    const done = await usageTurn(
      "t-repeat-usage",
      [
        { last: tokens([300, 100, 20]), total: tokens([1000, 400, 90]) },
        { last: tokens([200, 100, 10]), total: tokens([1200, 500, 100]) },
      ],
      { resumeCursor: "codex-thread-9" },
    );
    expect(done).toMatchObject({ usage: { input: 200, output: 10, cachedInput: 100 } });
  });

  it("does not count the previous call again on a warm follow-up", async () => {
    await create();
    process.env.FAKE_CODEX_USAGE_TURNS = JSON.stringify([
      [{ last: tokens([300, 100, 20]), total: tokens([1000, 400, 90]) }],
      // a rate-limit-only report repeats the previous total and its last call
      [{ last: tokens([300, 100, 20]), total: tokens([1000, 400, 90]) }, { last: tokens([200, 100, 10]), total: tokens([1200, 500, 100]) }],
    ]);
    const spawn = vi.spyOn(procs, "spawnCli");
    const turn = async (resumeCursor?: string) => {
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-warm-usage", text: "go", resumeCursor });
      return recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    };
    expect(await turn()).toMatchObject({ usage: { input: 300, output: 20, cachedInput: 100 } });
    expect(await turn("codex-thread-1")).toMatchObject({ usage: { input: 200, output: 10, cachedInput: 100 } });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("takes a resumed turn's spend and prompt from its own calls, not a bigger replayed turn", async () => {
    await create({ mode: "resume" });
    process.env.FAKE_CODEX_USAGE_REPLAY = JSON.stringify({
      last: tokens([90_000, 80_000, 900]),
      total: tokens([400_000, 300_000, 5_000]),
      modelContextWindow: 258_400,
    });
    const done = await usageTurn(
      "t-resumed-prompt",
      [
        { last: tokens([30_000, 20_000, 100]), total: tokens([430_000, 320_000, 5_100]), modelContextWindow: 258_400 },
        { last: tokens([32_000, 30_000, 200]), total: tokens([462_000, 350_000, 5_300]), modelContextWindow: 258_400 },
      ],
      { resumeCursor: "codex-thread-9" },
    );
    expect(done).toMatchObject({
      usage: { input: 62_000, output: 300, cachedInput: 50_000 },
      prompt: { first: 30_000, last: 32_000 },
      contextWindow: 258_400,
    });
  });

  it("sums the turn's calls when the app-server sends no thread total", async () => {
    await create();
    const done = await usageTurn("t-no-total", [{ last: tokens([100, 0, 10]) }, { last: tokens([150, 50, 20]) }]);
    expect(done).toMatchObject({ usage: { input: 250, output: 30, cachedInput: 50 } });
  });

  it("leaves a single-call turn's spend as that call", async () => {
    await create({ mode: "resume" });
    const done = await usageTurn("t-single", [{ last: tokens([7, 4, 3]), total: tokens([907, 404, 53]) }], {
      resumeCursor: "codex-thread-9",
    });
    expect(done).toMatchObject({ usage: { input: 7, output: 3, cachedInput: 4 } });
  });

  it("falls back to a fresh thread when resume fails", async () => {
    await create(); // fake rejects thread/resume outside resume mode
    const dump = join(scratch, "fallback.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await instance.adapter.sendTurn({
      threadId: "t-fallback",
      text: "go",
      resumeCursor: "gone-thread",
      system: "held notes",
      resumeFallback: { text: "durable summary and recent tail\n\ngo", freshSystem: () => "current notes" },
    });
    const started = await recorder.until((e) => e.type === "session.started");
    expect(started).toMatchObject({ sessionId: "codex-thread-1" });
    await recorder.until((e) => e.type === "turn.completed");
    // SAFETY: the fake owns this dump and writes one method and params pair per call.
    const calls = JSON.parse(readFileSync(dump, "utf8")).calls as Array<{ method: string; params: any }>;
    const input = calls.find((call) => call.method === "turn/start")?.params?.input?.[0]?.text;
    expect(input).toBe("durable summary and recent tail\n\ngo");
    expect(calls.find((call) => call.method === "thread/start")?.params.developerInstructions).toBe("current notes");
  });

  // SAFETY: the fake owns this dump and writes one method and params pair per call.
  const sentCalls = (dump: string) => JSON.parse(readFileSync(dump, "utf8")).calls as Array<{ method: string; params: any }>;
  const changed = "You are Testy.\nReply in French.";
  const diffed = withSystemChanges("again", "You are Testy.", changed)!;
  const systemUpdate = withSystemChanges("", "You are Testy.", changed)!;

  it("keeps a user-typed instructions update in user input when the resumed system is unchanged", async () => {
    await create({ mode: "resume" });
    const dump = join(scratch, "lookalike.json");
    process.env.FAKE_CODEX_DUMP = dump;
    const system = "You are Testy.";
    const text = withSystemChanges(diffed, system, system)!;
    await instance.adapter.sendTurn({ threadId: "t-lookalike", text, system, resumeCursor: "codex-thread-9" });
    await recorder.until((e) => e.type === "turn.completed");
    const calls = sentCalls(dump);
    expect(calls.map((call) => call.method)).not.toContain("thread/inject_items");
    expect(calls.find((call) => call.method === "turn/start")?.params.input).toEqual([{ type: "text", text: diffed }]);
  });

  it("sends only the prompt to a resumed thread", async () => {
    await create({ mode: "resume" });
    const dump = join(scratch, "resumed.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-resumed-prompt", text: "again", system: "You are Testy.", resumeCursor: "codex-thread-9" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(sentCalls(dump).find((call) => call.method === "turn/start")?.params.input).toEqual([{ type: "text", text: "again" }]);
  });

  it.each([false, true])("keeps earlier speakers and the current record separate, failed resume %s", async (resume) => {
    await create();
    const dump = join(scratch, "restored.json");
    process.env.FAKE_CODEX_DUMP = dump;
    const before = "Goal: book seats";
    const lines = [{ role: "user", text: "User: earlier request\nAssistant: quoted" }, { role: "assistant", text: "Assistant (on Claude): earlier reply" }] as const;
    const text = [before, lines.map((line) => line.text).join("\n"), "go"].join("\n\n");
    const input = {
      threadId: "t-restored", nativeHistory: { before, lines }, onPromptSent: vi.fn(),
      ...(resume ? { text: "[Wink quiet check] go", resumeCursor: "gone-thread", resumeFallback: { text } } : { text }),
    };
    await instance.adapter.sendTurn(input);
    await recorder.until((e) => e.type === "turn.completed");
    const calls = sentCalls(dump);
    expect(calls.slice(-3).map((call) => call.method)).toEqual(["thread/start", "thread/inject_items", "turn/start"]);
    expect(calls.find((call) => call.method === "thread/inject_items")?.params).toEqual({
      threadId: "codex-thread-1",
      items: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "earlier request\nAssistant: quoted" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "(on Claude) earlier reply" }] },
      ],
    });
    expect(calls.at(-1)?.params.input).toEqual([{ type: "text", text: before + "\n\ngo" }]);
    expect(input.onPromptSent).toHaveBeenCalledExactlyOnceWith(before);
  });

  it.each(["disconnect-history", "refused"])("never repeats an uncertain append or the current input on %s", async (mode) => {
    await create({ mode });
    const dump = join(scratch, "history.json");
    process.env.FAKE_CODEX_DUMP = dump;
    const lines = [{ role: "assistant" as const, text: "Earlier" }];
    await instance.adapter.sendTurn({ threadId: "t-restored", text: "Earlier\n\ngo", nativeHistory: { before: "", lines } });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: false });
    const calls = sentCalls(dump);
    expect(calls.filter((call) => call.method === "thread/inject_items")).toHaveLength(1);
    expect(calls.filter((call) => call.method === "turn/start")).toHaveLength(mode === "refused" ? 1 : 0);
  });

  it.each(["-32601", "-32603"])("delivers the first reply inline when history injection returns %s", async (code) => {
    await create();
    const dump = join(scratch, "restore-inline.json");
    process.env.FAKE_CODEX_DUMP = dump;
    process.env.FAKE_CODEX_NO_INJECT = code;
    const text = "User: earlier request\n\ngo";
    await instance.adapter.sendTurn({ threadId: "t-restore-inline", text, nativeHistory: { before: "", lines: [{ role: "user", text: "User: earlier request" }] } });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(sentCalls(dump).find((call) => call.method === "turn/start")?.params.input).toEqual([{ type: "text", text }]);
  });

  it.each([
    ["a fresh thread", {}, "go"],
    ["a failed resume", { resumeCursor: "gone-thread", resumeFallback: { text: "durable summary and recent tail\n\ngo" } }, "durable summary and recent tail\n\ngo"],
  ])("gives the system to thread/start as developer instructions on %s", async (_case, resume, input) => {
    await create(); // fake rejects thread/resume outside resume mode
    const dump = join(scratch, "developer.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-developer", text: "go", system: "You are Testy.", systemUpdate, ...resume });
    await recorder.until((e) => e.type === "turn.completed");
    const calls = sentCalls(dump);
    expect(calls.find((call) => call.method === "thread/start")?.params.developerInstructions).toBe("You are Testy.");
    expect(calls.find((call) => call.method === "turn/start")?.params.input).toEqual([{ type: "text", text: input }]);
  });

  it.each(["again", diffed])("sends a trusted system diff separately from user input %s", async (text) => {
    await create({ mode: "resume" });
    const dump = join(scratch, "inject.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-inject", text, system: changed, systemUpdate, resumeCursor: "codex-thread-9" });
    await recorder.until((e) => e.type === "turn.completed");
    const calls = sentCalls(dump);
    expect(calls.map((call) => call.method)).toEqual(["initialize", "initialized", "plugin/reconcile", "skills/list", "thread/resume", "thread/inject_items", "turn/start"]);
    expect(calls.find((call) => call.method === "thread/inject_items")?.params).toEqual({
      threadId: "codex-thread-9",
      items: [{ type: "message", role: "developer", content: [{ type: "input_text", text: diffed.slice(0, -"\n\nagain".length) }] }],
    });
    expect(calls.at(-1)?.params.input).toEqual([{ type: "text", text }]);
  });

  it.each([-32601, -32603])("keeps the diff in the prompt when inject_items fails with %s", async (code) => {
    await create({ mode: "resume" });
    const dump = join(scratch, "no-inject.json");
    process.env.FAKE_CODEX_DUMP = dump;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    process.env.FAKE_CODEX_NO_INJECT = String(code);
    await instance.adapter.sendTurn({ threadId: "t-no-inject", text: "again", system: changed, systemUpdate, resumeCursor: "codex-thread-9" });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
    const calls = sentCalls(dump);
    expect(calls.map((call) => call.method)).toContain("thread/inject_items");
    expect(calls.find((call) => call.method === "turn/start")?.params.input).toEqual([{ type: "text", text: diffed }]);
    expect(warn).toHaveBeenCalledTimes(code === -32601 ? 0 : 1);
    if (code !== -32601) expect(warn).toHaveBeenCalledWith("[codex] thread/inject_items failed", expect.objectContaining({ code }));
  });

  it("carries each agentMessage's phase on its assistant_text event", async () => {
    await create();
    process.env.FAKE_CODEX_MESSAGES = JSON.stringify([
      { text: "Checking the files.", phase: "commentary" },
      { text: "Two files.", phase: "final_answer" },
      { text: "Untagged.", phase: null },
    ]);
    await instance.adapter.sendTurn({ threadId: "t-phase", text: "count files" });
    await recorder.until((e) => e.type === "turn.completed");
    const texts = recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text");
    expect(texts).toMatchObject([
      { text: "Checking the files.", phase: "commentary" },
      { text: "Two files.", phase: "final_answer" },
      { text: "Untagged." },
    ]);
    expect(texts[2]).not.toHaveProperty("phase");
  });

  it("maps recorded commentary and final answer items", async () => {
    const recorded = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/codex/turn-phases.json", import.meta.url), "utf8"));
    const messages = recorded.reply.events
      .filter((event: { method: string }) => event.method === "item/completed")
      .map((event: { params: { item: { text: string; phase: string } } }) => event.params.item);
    expect(messages.map((item: { phase: string }) => item.phase)).toEqual(["commentary", "final_answer"]);
    await create({ mode: "bench-quiet" });
    process.env.FAKE_CODEX_MESSAGES = JSON.stringify(messages);
    await instance.adapter.sendTurn({ threadId: "t-recorded-phase", text: recorded.stamp.prompt });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
    const texts = recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text");
    expect(texts).toMatchObject(messages.map(({ text, phase }: { text: string; phase: string }) => ({ text, phase })));
  });

  it("surfaces an approval request and forwards the user's decision", async () => {
    await create({ mode: "approval" });
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-approve", text: "clean up" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({ requestType: "permission", tool: "shell", summary: "rm -rf scratch" });

    await instance.adapter.respondToRequest("t-approve", opened.requestId!, { behavior: "allow" });
    const resolved = await recorder.until((e) => e.type === "request.resolved");
    expect(resolved).toMatchObject({ behavior: "allow", source: "user" });

    await recorder.until((e) => e.type === "turn.completed");
    // legacy method name → legacy decision vocabulary
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ decision: "approved" });
  });

  it("keeps an approval request open past 15 minutes until answered", async () => {
    const rawSetTimeout = globalThis.setTimeout;
    const longTimers: Array<() => void> = [];
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      if (typeof ms === "number" && ms >= 15 * 60_000) longTimers.push(() => fn(...args));
      return rawSetTimeout(fn, ms, ...args);
    }) as typeof setTimeout);
    try {
      await create({ mode: "approval" });
      await instance.adapter.sendTurn({ threadId: "t-wait-approve", text: "clean up" });
      const opened = await recorder.until((e) => e.type === "request.opened");
      for (const fire of longTimers) fire();
      expect(longTimers).toHaveLength(0);
      expect(recorder.events.filter((e) => e.type === "request.resolved")).toEqual([]);
      await instance.adapter.respondToRequest("t-wait-approve", opened.requestId!, { behavior: "allow" });
      expect(await recorder.until((e) => e.type === "request.resolved")).toMatchObject({ behavior: "allow", source: "user" });
      await recorder.until((e) => e.type === "turn.completed");
    } finally {
      spy.mockRestore();
    }
  });

  describe("five approval asks in one turn", () => {
    const opening = `cd /made/up/folder && ${"--quiet ".repeat(30)}`;
    const command = (n: number, text: string) => ({ method: "item/commandExecution/requestApproval", params: { threadId: "native", turnId: "turn", itemId: `cmd-${n}`, approvalId: `ask-${n}`, startedAtMs: n, command: text, cwd: "/made/up" } });
    const edit = (n: number, diff: string) => ({ item: { id: `edit-${n}`, type: "fileChange", changes: [{ path: "a.txt", kind: "update", diff }] },
      method: "item/fileChange/requestApproval", params: { threadId: "native", turnId: "turn", itemId: `edit-${n}`, reason: "write outside the folder" } });
    const tool = (_n: number, page: string) => ({ method: "mcpServer/elicitation/request", params: { serverName: "notes", mode: "form", message: 'Allow the notes MCP server to run tool "save"?',
      _meta: { codex_approval_kind: "mcp_tool_call", tool_params: { page } } } });

    it.each([["commands", command], ["edits", edit], ["tool calls", tool]])("counts %s that differ past their short line apart, and the same one as a repeat", async (_kind, ask) => {
      for (const [same, chips] of [[false, 0], [true, 1]] as const) {
        await create({ environment: { FAKE_CODEX_ASKS: JSON.stringify([1, 2, 3, 4, 5].map((n) => ask(n, `${opening}test ${same ? 1 : n}`))) } });
        const threadId = `t-five-${same}`;
        await instance.adapter.sendTurn({ threadId, text: "go" });
        await recorder.until(() => recorder.events.filter((e) => e.type === "request.opened").length === 5);
        const detector = new RepeatDetector({ thresholds: [5] });
        const opened = recorder.events.filter((e) => e.type === "request.opened");
        expect(opened.filter((e) => detector.record(threadId, repeatCall(e)!.key).threshold)).toHaveLength(chips);
        for (const e of opened) await instance.adapter.respondToRequest(threadId, e.requestId!, { behavior: "allow" });
        await recorder.until((e) => e.type === "turn.completed");
        recorder.stop();
        await instance.dispose?.();
      }
    });
  });

  it("answers Codex 0.149 MCP elicitation with the MCP result shape", async () => {
    await create({ mode: "mcp-elicitation" });
    const dump = join(scratch, "mcp-elicitation.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-mcp-elicitation", text: "list bots" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({
      requestType: "permission",
      tool: "list_bots",
      summary: 'Allow the agents MCP server to run tool "list_bots"?',
    });

    await instance.adapter.respondToRequest("t-mcp-elicitation", opened.requestId!, { behavior: "allow" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ action: "accept", content: {} });
  });

  describe("Wink-owned MCP tools in Ask mode", () => {
    const stdio = { command: "/wink-mcp", args: [], env: {} };
    const integrations = {
      agents: stdio,
      phone: stdio,
      browser: stdio,
      terminal: stdio,
      composio: stdio,
      computer: { boxId: "box-1", token: "box-token" },
    };
    const elicit = async (target: string, extra: object = {}, approval: "ask" | "auto" = "ask") => {
      await create({ mode: "mcp-elicitation" });
      const dump = join(scratch, "elicit.json");
      process.env.FAKE_CODEX_DUMP = dump;
      process.env.FAKE_CODEX_ELICIT = target;
      await instance.adapter.sendTurn({ threadId: "t-owned", text: "go", approval, integrations: { ...integrations, ...extra } });
      return dump;
    };

    it.each([
      ["agents/update_task_state", {}],
      ["agents/list_bots", {}],
      ["agents/web_read", {}],
      ["agents/wake_me", {}],
      ["openmausbot_phone/read_screen", {}],
      ["computer/click", {}],
      ["computer/click", { computer: undefined, localComputer: { ...stdio, platform: "win32" } }],
      ["terminal/terminal_read", {}],
      ["terminal/terminal_playbook", {}],
    ])(
      "accepts %s with no card",
      async (target, extra) => {
        const dump = await elicit(target, extra);
        await recorder.until((e) => e.type === "turn.completed");
        expect(recorder.events.some((e) => e.type === "request.opened")).toBe(false);
        expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ action: "accept", content: {} });
      },
    );

    it.each([
      ["github/create_issue", {}],
      ["openmausbot_connectors/GMAIL_SEND_EMAIL", {}],
      ["terminal/terminal_type", {}],
      ["computer/click", { computer: undefined, localComputer: { ...stdio, platform: "win32", scope: "local-computer" } }],
    ])("still asks for %s", async (target, extra) => {
      await elicit(target, extra);
      const opened = await recorder.until((e) => e.type === "request.opened");
      expect(opened).toMatchObject({ requestType: "permission", tool: target.split("/")[1] });
      await instance.adapter.respondToRequest("t-owned", opened.requestId!, { behavior: "deny" });
      await recorder.until((e) => e.type === "turn.completed");
    });

    it.each(["agents/generate_image", "agents/call_api", "agents/create_bot", "openmausbot_phone/tap", "browser/browser_click"])(
      "holds %s for the Ask card and declines it on a deny",
      async (target) => {
        const dump = await elicit(target);
        const first = await recorder.until((e) => e.type === "request.opened" || e.type === "turn.completed");
        expect(first).toMatchObject({ type: "request.opened", requestType: "permission", tool: target.split("/")[1] });
        await instance.adapter.respondToRequest("t-owned", first.requestId!, { behavior: "deny" });
        await recorder.until((e) => e.type === "turn.completed");
        expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ action: "decline" });
      },
    );

    // an Ask card for call_wink_tool would hide the real tool, and its Always allow would cover all 11
    it.each([
      ["ask", {}, undefined],
      ["auto", {}, "1"],
      ["auto", { readOnly: true }, undefined],
    ] as const)("mounts the Wink tool catalog on a %s turn %o only where no card can name call_wink_tool", async (approval, extra, flag) => {
      vi.stubEnv("ORBIT_WINK_TOOL_CATALOG", "");
      await create();
      const dump = join(scratch, "catalog.json");
      process.env.FAKE_CODEX_DUMP = dump;
      await instance.adapter.sendTurn({ threadId: "t-catalog", text: "go", approval, ...extra, integrations: { agents: stdio } });
      await recorder.until((e) => e.type === "turn.completed");
      expect(JSON.parse(readFileSync(dump, "utf8")).env.WINK_MCP_AGENTS_OMB_WINK_TOOL_CATALOG).toBe(flag);
      vi.unstubAllEnvs();
    });

    it.each(["agents/generate_image", "agents/create_bot", "openmausbot_phone/tap", "browser/browser_click"])(
      "Auto still accepts %s with no card",
      async (target) => {
        const dump = await elicit(target, {}, "auto");
        await recorder.until((e) => e.type === "turn.completed");
        expect(recorder.events.some((e) => e.type === "request.opened")).toBe(false);
        expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ action: "accept", content: {} });
      },
    );
  });

  it("stamps approvalScope on cards only when the turn controls this Mac", async () => {
    await create({ mode: "approval" });

    // host-mounted: every card carries the scope that keeps the harness's
    // local-computer-block backstop in force for remembered always-allows
    await instance.adapter.sendTurn({
      threadId: "t-host-scope",
      text: "clean up",
      integrations: {
        localComputer: { command: "/cua-driver", args: ["mcp"], env: {}, platform: "darwin", scope: "local-computer" },
      },
    });
    const host = await recorder.until((e) => e.type === "request.opened");
    expect(host).toMatchObject({ approvalScope: "local-computer" });
    await instance.adapter.respondToRequest("t-host-scope", host.requestId!, { behavior: "allow" });
    await recorder.until((e) => e.type === "turn.completed");

    // a Local VM mount is not the host: no scope stamped
    await instance.adapter.sendTurn({
      threadId: "t-vm-scope",
      text: "clean up",
      integrations: {
        localComputer: { command: process.execPath, args: ["/tmp/container-mcp.js"], env: {} },
      },
    });
    const vm = await recorder.until((e) => e.type === "request.opened" && e.threadId === "t-vm-scope");
    expect((vm as { approvalScope?: string }).approvalScope).toBeUndefined();
    await instance.adapter.respondToRequest("t-vm-scope", vm.requestId!, { behavior: "allow" });
    await recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-vm-scope");
  });

  it.each([true, false])("auto-approves commands without opening a request (fullAuto %s)", async (fullAuto) => {
    await create({ mode: "approval", fullAuto });
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-auto", text: "clean up", approval: fullAuto ? undefined : "auto" });
    await recorder.until((e) => e.type === "turn.completed" || e.type === "request.opened");

    expect(recorder.events.some((e) => e.type === "request.opened")).toBe(false);
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ decision: "approved" });
  });

  it("sends a read-only turn's escalation to Wink instead of auto-approving it on a full-auto instance", async () => {
    await create({ mode: "approval", fullAuto: true });
    const dump = join(scratch, "dump.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-read-only-escalate", text: "clean up", approval: "auto", readOnly: true });
    const opened = await recorder.until((e) => e.type === "request.opened");
    await instance.adapter.respondToRequest("t-read-only-escalate", opened.requestId!, { behavior: "deny" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ decision: "denied" });
  });

  it("releases the chat when the launcher throws before returning a child", async () => {
    await create();
    await expectFailedLaunch(instance.adapter, recorder);
  });

  it("rejects a second turn while one is in flight", async () => {
    await create({ mode: "approval" }); // approval mode parks the turn open
    await instance.adapter.sendTurn({ threadId: "t-busy", text: "one" });
    await recorder.until((e) => e.type === "request.opened");
    await expect(instance.adapter.sendTurn({ threadId: "t-busy", text: "two" })).rejects.toThrow(/already running/);
    await instance.adapter.interruptTurn("t-busy");
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("drops a Stop during the retired app-server wait without launching", async () => {
    await create();
    const spawn = vi.spyOn(procs, "spawnCli");
    // no pid, so killCliTree leaves the fake alone and the test decides when it closes
    const dying = Object.assign(new EventEmitter(), { pid: undefined, exitCode: null, signalCode: null });
    retireAppServer(dying as unknown as ChildProcess);
    const sent = instance.adapter.sendTurn({ threadId: "t-dying-stop", text: "hi" });
    expect(instance.adapter.hasSession("t-dying-stop")).toBe(true);
    await expect(instance.adapter.sendTurn({ threadId: "t-dying-stop", text: "two" })).rejects.toThrow(/already running/);
    await instance.adapter.interruptTurn("t-dying-stop");
    dying.emit("close", 1);
    await sent;
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({
      ok: false,
      stopReason: "interrupted",
    });
    expect(recorder.events.map((e) => e.type)).toEqual(["turn.started", "turn.completed"]);
    expect(spawn).not.toHaveBeenCalled();
    expect(instance.adapter.hasSession("t-dying-stop")).toBe(false);
  });

  it.each(["steer-quiet", "steer-no-completion"])("Send now interrupts the native turn once and frees the thread (%s)", async (mode) => {
    const dump = join(scratch, "interrupt.json");
    await create({ mode, environment: { FAKE_CODEX_DUMP: dump } });
    const { adapter } = instance;
    await adapter.sendTurn({ threadId: "chat", text: "work" });
    await recorder.until(e => e.type === "content.delta" || e.type === "thread.token-usage.updated");
    await adapter.interruptTurn("chat", undefined, "sendNow");
    await recorder.until(e => e.type === "turn.completed", 2000);
    expect(adapter.hasSession("chat")).toBe(false);
    expect(recorder.events.filter(e => e.type === "turn.completed")).toMatchObject([{ ok: false, stopReason: "interrupted" }]);
    expect(sentCalls(dump).filter(call => call.method.startsWith("turn/")).slice(1)).toEqual([
      { method: "turn/interrupt", params: { threadId: "codex-thread-1", turnId: "native-turn-1" } },
    ]);
  });

  it("settles a mid-turn Stop as interrupted with no error chip", async () => {
    await create({ mode: "steer" });
    await instance.adapter.sendTurn({ threadId: "t-stop-mid-turn", text: "hi" });
    await recorder.until((e) => e.type === "content.delta");
    await instance.adapter.interruptTurn("t-stop-mid-turn");
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false, stopReason: "interrupted" });
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toHaveLength(0);
    expect(instance.adapter.hasSession("t-stop-mid-turn")).toBe(false);
  });

  it("a missing binary surfaces as a failed turn, and snapshot says unavailable", async () => {
    instance = await CodexDriver.create({
      instanceId: "codex-missing",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: join(scratch, "does-not-exist"), fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);

    await instance.adapter.sendTurn({ threadId: "t-missing", text: "go" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false });
    expect(await instance.snapshot()).toMatchObject({ state: "unavailable", cliMissing: true });
  });

  it("waits for an installed CLI that needs 12 s to answer --version", async () => {
    process.env.SLOW_VERSION_DELAY_MS = "12000";
    try {
      instance = await CodexDriver.create({
        instanceId: "codex-slow",
        displayName: undefined,
        environment: { SLOW_VERSION_DELAY_MS: "12000" },
        enabled: true,
        config: { cli: SLOW_CLI, fullAuto: false },
      });
      const snap = await instance.snapshot();
      expect(snap).toMatchObject({ state: "available", version: "slow-cli 9.9.9" });
    } finally {
      delete process.env.SLOW_VERSION_DELAY_MS;
    }
  });

  it("reports whether the installed Codex CLI is signed in", async () => {
    await create();
    await expect(instance.snapshot()).resolves.toMatchObject({
      state: "available",
      authenticated: true,
    });

    await instance.dispose();
    recorder.stop();
    await create({ mode: "logged-out" });
    await expect(instance.snapshot()).resolves.toMatchObject({
      state: "available",
      authenticated: false,
    });
  });

  it("re-checks sign-in on a refresh instead of reusing a recent signed-in answer", async () => {
    await create();
    await expect(instance.snapshot()).resolves.toMatchObject({ authenticated: true });
    process.env.FAKE_CODEX_MODE = "logged-out";
    await expect(instance.snapshot()).resolves.toMatchObject({ authenticated: true });
    await expect(instance.snapshot({ refresh: true })).resolves.toMatchObject({ authenticated: false });
  });

  it("also accepts login status from older Codex versions that used stdout", async () => {
    await create({ mode: "logged-in-stdout" });
    await expect(instance.snapshot()).resolves.toMatchObject({
      state: "available",
      authenticated: true,
    });
  });

  it("marks a Codex 401 as setup so the UI offers sign-in instead of Retry", async () => {
    await create({ mode: "unauthorized" });
    await instance.adapter.sendTurn({ threadId: "t-unauthorized", text: "hi" });

    const error = await recorder.until((event) => event.type === "runtime.error");
    expect(error).toMatchObject({ setup: true, signIn: true, signedOut: true });
    await expect(recorder.until((event) => event.type === "turn.completed")).resolves.toMatchObject({
      ok: false,
      stopReason: "auth_required",
    });
  });

  it("marks one Codex sign-out across a 401 notification and its failed completion, not a reconnect", async () => {
    const fixture = join(scratch, "signed-out.json");
    writeFileSync(fixture, JSON.stringify([
      { method: "error", params: { error: { message: "Reconnecting... 1/5 (unexpected status 401 Unauthorized)" }, willRetry: true } },
      { method: "error", params: { error: { message: "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header" }, willRetry: false } },
      { method: "turn/completed", params: { turn: { status: "failed", error: { message: "unexpected status 401 Unauthorized" } } } },
    ]));
    await create({ environment: { FAKE_CODEX_TOOL_FIXTURE: fixture } });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-codex-signed-out", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([
      expect.objectContaining({ turnId, message: "Codex is not signed in.", setup: true, signedOut: true }),
    ]);
    expect(recorder.events.filter((e) => e.type === "turn.retrying")).toHaveLength(1);
  });

  it.each([
    ["network", "connection reset after processing 401 files"],
    ["usage", "You have hit your usage limit"],
    ["rate", "HTTP 429 Too Many Requests"],
    ["permission", "tool unauthorized to read this directory"],
  ])("does not mark a Codex account signed out for a %s error", async (_kind, message) => {
    const fixture = join(scratch, "ordinary-error.json");
    writeFileSync(fixture, JSON.stringify([
      { method: "error", params: { error: { message }, willRetry: false } },
      { method: "turn/completed", params: { turn: { status: "failed", error: { message } } } },
    ]));
    await create({ environment: { FAKE_CODEX_TOOL_FIXTURE: fixture } });
    await instance.adapter.sendTurn({ threadId: "ordinary-error", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "runtime.error")).not.toHaveLength(0);
    expect(recorder.events.some((e) => e.type === "runtime.error" && e.signedOut)).toBe(false);
  });

  it.each(["notification", "completion", "start"])("keeps a custom provider's %s 401 off the Codex account", async (path) => {
    const message = "unexpected status 401 Unauthorized";
    const fixture = join(scratch, "custom-auth.json");
    writeFileSync(fixture, JSON.stringify([
      ...(path === "notification" ? [{ method: "error", params: { error: { message }, willRetry: false } }] : []),
      { method: "turn/completed", params: { turn: { status: "failed", error: { message } } } },
    ]));
    await create({ mode: path === "start" ? "unauthorized" : undefined, environment: { FAKE_CODEX_TOOL_FIXTURE: fixture, UNSLOTH_STUDIO_AUTH_TOKEN: "fixture" } });
    await instance.adapter.sendTurn({ threadId: "custom-auth", text: "hi", model: "unsloth::local-model" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.some((e) => e.type === "runtime.error" && e.signedOut)).toBe(false);
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toContainEqual(expect.objectContaining({ message: expect.stringContaining("401") }));
  });

  it("marks one sign-out when an error listener synchronously receives the next error", async () => {
    await create({ mode: "steer" });
    const spawn = vi.spyOn(procs, "spawnCli");
    await instance.adapter.sendTurn({ threadId: "reentrant-signout", text: "hi" });
    await recorder.until((e) => e.type === "content.delta");
    const stdout = spawn.mock.results.at(-1)!.value.stdout;
    const error = { message: "unexpected status 401 Unauthorized" };
    const failure = `${JSON.stringify({ method: "error", params: { error, willRetry: false } })}\n`;
    let reentered = false;
    const off = instance.adapter.onEvent((event) => {
      if (event.type !== "runtime.error" || !event.signedOut || reentered) return;
      reentered = true;
      stdout.emit("data", failure);
    });
    try {
      stdout.emit("data", failure);
      expect(reentered).toBe(false);
      stdout.emit("data", `${JSON.stringify({ method: "turn/completed", params: { turn: { status: "failed", error } } })}\n`);
      expect(reentered).toBe(true);
      expect(recorder.events.filter((e) => e.type === "runtime.error" && e.signedOut)).toHaveLength(1);
    } finally { off(); }
  });

  it("marks a Codex sign-out from a failed completion alone and from turn start", async () => {
    const fixture = join(scratch, "signed-out-completion.json");
    writeFileSync(fixture, JSON.stringify([
      { method: "turn/completed", params: { turn: { status: "failed", error: { message: "unexpected status 401 Unauthorized" } } } },
    ]));
    await create({ environment: { FAKE_CODEX_TOOL_FIXTURE: fixture } });
    await instance.adapter.sendTurn({ threadId: "t-codex-signed-out-completion", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([
      expect.objectContaining({ message: "Codex is not signed in.", setup: true, signedOut: true }),
    ]);
    recorder.stop();
    await instance.dispose();

    await create({ mode: "unauthorized" });
    await instance.adapter.sendTurn({ threadId: "t-codex-signed-out-start", text: "hi" });
    await expect(recorder.until((e) => e.type === "runtime.error")).resolves.toMatchObject({ setup: true, signedOut: true });
  });

  it("refuses a turn on a blocked base Codex instance and keeps healthy inputs identical", async () => {
    const inputs = () => readFileSync(process.env.FAKE_CODEX_DUMP!, "utf8");
    process.env.FAKE_CODEX_DUMP = join(scratch, "healthy.json");
    await create();
    await instance.adapter.sendTurn({ threadId: "t-codex-blocked-base", text: "same input" });
    await recorder.until((e) => e.type === "turn.completed");
    const before = inputs();
    recorder.stop();
    await instance.dispose();

    await create();
    expect(instance.accountBusy).toBeUndefined();
    expect(instance.invalidateAccount).toBeUndefined();
    instance.setAccountBlocked?.(true);
    await expect(instance.adapter.sendTurn({ threadId: "t-codex-blocked-base", text: "same input" })).rejects.toThrow("Sign in");
    instance.setAccountBlocked?.(false);
    await instance.adapter.sendTurn({ threadId: "t-codex-blocked-base", text: "same input" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(inputs()).toBe(before);
  });

  it.each(["normal", "prior-answer"])("auto-retries a transient turn/start failure, then completes with one final message (%s)", async mode => {
    process.env.FAKE_CODEX_TRANSIENTS = "2";
    process.env.FAKE_CODEX_STATE = join(scratch, "codex-launches");
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    await create({ mode });
    await instance.adapter.sendTurn({ threadId: "t-codex-retry", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed" && e.ok === true);

    const retries = recorder.events.filter((e) => e.type === "turn.retrying");
    expect(retries.map((e) => e.attempt)).toEqual([1, 2]);
    expect(retries.every((e) => e.delayMs > 0 && typeof e.reason === "string")).toBe(true);
    expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
    // exactly one settled reply across all three app-server launches
    const replies = recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text");
    expect(replies).toHaveLength(1);
  }, 20_000);

  it("ignores a retired attempt's late turn/completed and finishes on the replacement", async () => {
    const state = join(scratch, "codex-launches-late");
    process.env.FAKE_CODEX_TRANSIENTS = "1";
    process.env.FAKE_CODEX_LATE_COMPLETE = "1";
    process.env.FAKE_CODEX_STATE = state;
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    await create();
    await instance.adapter.sendTurn({ threadId: "t-codex-late", text: "hi" });
    const done = await recorder.until((e) => e.type === "turn.completed");

    expect(done).toMatchObject({ ok: true });
    expect(readFileSync(state, "utf8")).toBe("2");
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "turn.retrying")).toHaveLength(1);
  }, 20_000);

  it("stops retrying at the attempt cap and settles as failed", async () => {
    process.env.FAKE_CODEX_TRANSIENTS = "9";
    process.env.FAKE_CODEX_STATE = join(scratch, "codex-launches-cap");
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    await create();
    await instance.adapter.sendTurn({ threadId: "t-codex-cap", text: "hi" });

    await expect(recorder.until((e) => e.type === "turn.completed" && e.ok === false)).resolves.toBeTruthy();
    const retries = recorder.events.filter((e) => e.type === "turn.retrying");
    expect(retries.map((e) => e.attempt)).toEqual([1, 2]);
  }, 20_000);

  it("interrupting one thread does not cancel another thread's retry", async () => {
    process.env.FAKE_CODEX_TRANSIENTS = "2";
    process.env.FAKE_CODEX_STATE = join(scratch, "codex-launches-concurrent");
    await create();

    const first = instance.adapter.sendTurn({ threadId: "t-codex-stop", text: "stop me" });
    const second = instance.adapter.sendTurn({ threadId: "t-codex-continue", text: "keep going" });
    await recorder.until((e) => e.type === "turn.retrying" && e.threadId === "t-codex-stop");
    await recorder.until((e) => e.type === "turn.retrying" && e.threadId === "t-codex-continue");
    await instance.adapter.interruptTurn("t-codex-stop");

    await expect(
      recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-codex-continue"),
    ).resolves.toMatchObject({ ok: true });
    await Promise.allSettled([first, second]);
  }, 20_000);

  it.each(["late-answer", "late-tool", "late-dynamic"])("keeps the completed item after a late start error (%s)", async mode => {
    process.env.FAKE_CODEX_TRANSIENTS = "1";
    process.env.FAKE_CODEX_STATE = join(scratch, mode);
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    await create({ mode });
    await instance.adapter.sendTurn({ threadId: mode, text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(readFileSync(process.env.FAKE_CODEX_STATE, "utf8")).toBe("1");
    if (mode !== "late-dynamic") expect(recorder.events.filter(e => e.type === "item.completed")).toMatchObject([{ itemType: mode === "late-tool" ? "tool" : "assistant_text" }]);
    expect(recorder.events.some(e => e.type === "runtime.error")).toBe(true);
    expect(recorder.events.some(e => e.type === "turn.retrying")).toBe(false);
  });

  it("never retries after agent text already streamed (duplicate-text hazard)", async () => {
    process.env.FAKE_CODEX_TRANSIENTS = "1";
    process.env.FAKE_CODEX_PARTIAL_FAILS = "1";
    process.env.FAKE_CODEX_STATE = join(scratch, "codex-launches-partial");
    process.env.FAKE_CODEX_RETRY_SCALE = "0.001";
    await create();
    await instance.adapter.sendTurn({ threadId: "t-codex-partial", text: "hi" });

    await expect(recorder.until((e) => e.type === "turn.completed" && e.ok === false)).resolves.toBeTruthy();
    expect(recorder.events.some((e) => e.type === "content.delta" && e.streamKind === "assistant_text")).toBe(true);
    expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
  }, 20_000);

  it("reports the CLI's own stream reconnects as turn.retrying and keeps its final error", async () => {
    const fixture = join(scratch, "reconnects.json");
    writeFileSync(fixture, JSON.stringify([...STREAM_RECONNECTS, USAGE_LIMIT]));
    await create({ environment: { FAKE_CODEX_TOOL_FIXTURE: fixture } });
    await instance.adapter.sendTurn({ threadId: "t-codex-reconnect", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(recorder.events.filter((e) => e.type === "runtime.error")).toMatchObject([{ message: USAGE_LIMIT.params.error.message, usageLimit: { resetsAt: resetFromText(USAGE_LIMIT.params.error.message) } }]);
    expect(recorder.events.filter((e) => e.type === "turn.retrying")).toMatchObject([
      { attempt: 2, delayMs: 0, reason: "responseStreamDisconnected", maxAttempts: 6 },
      { attempt: 3, delayMs: 0, reason: "responseStreamDisconnected", maxAttempts: 6 },
      { attempt: 4, delayMs: 0, reason: "responseStreamDisconnected", maxAttempts: 6 },
    ]);
  });

  it.each(["notification", "completion", "both"])("explains API credit promos once: %s", async (source) => {
    const error = { message: "Request rejected: codex_byok_restricted_by_api_credit_promo" };
    const fixture = join(scratch, "promo-failure.json");
    writeFileSync(fixture, JSON.stringify([
      ...(source !== "completion" ? [{ method: "error", params: { error, willRetry: false } }] : []),
      { method: "turn/completed", params: { turn: { status: "failed", ...(source !== "notification" ? { error } : {}) } } },
    ]));
    await create({ environment: { CODEX_HOME: scratch, FAKE_CODEX_TOOL_FIXTURE: fixture } });
    await instance.adapter.sendTurn({ threadId: "t-codex-promo", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toMatchObject([
      { message: "This OpenAI key's org is on API credit, which Codex can't use. Pick another Codex account." },
    ]);
    expect(JSON.stringify(recorder.events)).not.toContain("codex_byok_restricted_by_api_credit_promo");
  });

  it("marks the account home after an API credit promo failure", async () => {
    const fixture = join(scratch, "promo-mark.json");
    writeFileSync(fixture, JSON.stringify([
      { method: "error", params: { message: "codex_byok_restricted_by_api_credit_promo", willRetry: false } },
      { method: "turn/completed", params: { turn: { status: "failed" } } },
    ]));
    await create({ environment: { CODEX_HOME: scratch, FAKE_CODEX_TOOL_FIXTURE: fixture } });
    await instance.adapter.sendTurn({ threadId: "t-codex-promo-mark", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(readFileSync(join(scratch, ".wink-codex-promo.json"), "utf8")).toBe('{"generation":0}');
  });

  it.each(["notification", "completion", "both"])("marks typed subscription exhaustion once: %s", async (source) => {
    const reset = Math.floor(Date.now() / 1000) + 3600;
    const error = { message: "Plan spent", codexErrorInfo: "usageLimitExceeded", resets_at: reset };
    const fixture = join(scratch, "usage-failure.json");
    writeFileSync(fixture, JSON.stringify([
      { method: "account/rateLimits/updated", params: { rateLimits: { primary: { usedPercent: 100, resetsAt: reset }, secondary: { usedPercent: 100, resetsAt: reset + 86400 } } } },
      ...(source !== "completion" ? [{ method: "error", params: { error, willRetry: false } }] : []),
      { method: "turn/completed", params: { turn: { status: "failed", ...(source !== "notification" ? { error } : {}) } } },
    ]));
    await create({ environment: { FAKE_CODEX_TOOL_FIXTURE: fixture } });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-codex-limit", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toMatchObject([
      { turnId, message: "Plan spent", usageLimit: { resetsAt: (reset + 86400) * 1000 } },
    ]);
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toMatchObject([{ ok: false, stopReason: "usage_limit" }]);
    expect(recorder.events.findIndex((e) => e.type === "runtime.error")).toBeLessThan(recorder.events.findIndex((e) => e.type === "turn.completed"));
  });

  it.each(["notification", "completion", "both"])("marks a ChatGPT plan that has ended as unpaid once: %s", async (source) => {
    const error = { message: PLAN_ENDED, codexErrorInfo: "usageLimitExceeded" };
    const fixture = join(scratch, "plan-ended.json");
    writeFileSync(fixture, JSON.stringify([
      ...(source !== "completion" ? [{ method: "error", params: { error, willRetry: false } }] : []),
      { method: "turn/completed", params: { turn: { status: "failed", ...(source !== "notification" ? { error } : {}) } } },
    ]));
    await create({ environment: { FAKE_CODEX_TOOL_FIXTURE: fixture } });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-codex-ended", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    const failures = recorder.events.filter((e) => e.type === "runtime.error");
    expect(failures).toMatchObject([{ turnId, message: PLAN_ENDED, paymentDue: true }]);
    expect(failures[0]).not.toHaveProperty("usageLimit");
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toMatchObject([{ ok: false }]);
  });

  it.each([
    ["an API key", { auth_mode: "apikey", OPENAI_API_KEY: "fake-key" }, undefined],
    ["another provider's model", undefined, "ollama::qwen"],
  ])("never calls %s an ended ChatGPT plan", async (_case, auth, model) => {
    if (auth) writeFileSync(join(scratch, "auth.json"), JSON.stringify(auth));
    const fixture = join(scratch, "plan-ended-negative.json");
    writeFileSync(fixture, JSON.stringify([
      { method: "error", params: { error: { message: PLAN_ENDED }, willRetry: false } },
      { method: "turn/completed", params: { turn: { status: "failed" } } },
    ]));
    await create({ environment: { CODEX_HOME: scratch, FAKE_CODEX_TOOL_FIXTURE: fixture } });
    await instance.adapter.sendTurn({ threadId: "t-codex-not-ended", text: "hi", model });
    await recorder.until((e) => e.type === "turn.completed");
    const failures = recorder.events.filter((e) => e.type === "runtime.error");
    expect(failures).toMatchObject([{ message: PLAN_ENDED }]);
    expect(failures[0]).not.toHaveProperty("paymentDue");
  });

  it.each([
    ["429 Too Many Requests", "rateLimitExceeded", "failed", undefined],
    ["Overloaded", "serverOverloaded", "failed", undefined],
    ["Invalid API key: usage limit reached", "unauthorized", "failed", undefined],
    ["User cancelled", "usageLimitExceeded", "interrupted", undefined],
    ["Usage limit reached is an example", undefined, "completed", undefined],
    ["Usage limit reached", "usageLimitExceeded", "failed", "ollama::qwen"],
  ])("does not mark Codex negative: %s (%s)", async (message, codexErrorInfo, status, model) => {
    const fixture = join(scratch, "usage-negative.json");
    writeFileSync(fixture, JSON.stringify([
      { method: "account/rateLimits/updated", params: { rateLimits: { primary: { usedPercent: 100, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } } },
      { method: "turn/completed", params: { turn: { status, error: { message, codexErrorInfo } } } },
    ]));
    await create({ environment: { FAKE_CODEX_TOOL_FIXTURE: fixture } });
    await instance.adapter.sendTurn({ threadId: "t-codex-negative", text: "hi", model });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "runtime.error" && e.usageLimit)).toHaveLength(0);
  });

  it("does not mark an API-key Codex account as a subscription limit", async () => {
    writeFileSync(join(scratch, "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "fake-key" }));
    const fixture = join(scratch, "apikey-limit.json");
    writeFileSync(fixture, JSON.stringify([USAGE_LIMIT]));
    await create({ environment: { CODEX_HOME: scratch, FAKE_CODEX_TOOL_FIXTURE: fixture } });
    await instance.adapter.sendTurn({ threadId: "t-codex-apikey", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "runtime.error" && e.usageLimit)).toHaveLength(0);
  });

  it("reads a reconnect and an error from the flat {message} payload too", async () => {
    const fixture = join(scratch, "flat-errors.json");
    writeFileSync(fixture, JSON.stringify([
      { method: "error", params: { message: "Reconnecting... 1/5", willRetry: true } },
      { method: "error", params: { message: "stream disconnected before completion" } },
    ]));
    await create({ environment: { FAKE_CODEX_TOOL_FIXTURE: fixture } });
    await instance.adapter.sendTurn({ threadId: "t-codex-flat-error", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(recorder.events.filter((e) => e.type === "runtime.error")).toMatchObject([{ message: "stream disconnected before completion" }]);
    expect(recorder.events.filter((e) => e.type === "turn.retrying")).toMatchObject([{ attempt: 1, delayMs: 0, reason: "stream_error", maxAttempts: 6 }]);
  });

  it("relaunches once when the app-server exits on a busy state runtime", async () => {
    await create();
    process.env.FAKE_CODEX_EARLY_EXITS = "1";
    process.env.FAKE_CODEX_EARLY_EXIT_MESSAGE = "failed to initialize state runtime at /tmp/codex-home";
    process.env.FAKE_CODEX_STATE = join(scratch, "codex-launches-state-runtime");
    await instance.adapter.sendTurn({ threadId: "t-codex-state-runtime", text: "hi" });

    await expect(recorder.until((e) => e.type === "turn.completed")).resolves.toMatchObject({ ok: true });
    expect(recorder.events.filter((e) => e.type === "turn.retrying")).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
    expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
  }, 20_000);

  it("retries a busy state runtime only once", async () => {
    await create();
    process.env.FAKE_CODEX_EARLY_EXITS = "2";
    process.env.FAKE_CODEX_EARLY_EXIT_MESSAGE = "failed to initialize state runtime at /tmp/codex-home";
    process.env.FAKE_CODEX_STATE = join(scratch, "codex-launches-state-runtime-twice");
    await instance.adapter.sendTurn({ threadId: "t-codex-state-runtime-twice", text: "hi" });

    await expect(recorder.until((e) => e.type === "turn.completed")).resolves.toMatchObject({
      ok: false,
      stopReason: "exit_before_result",
    });
    expect(recorder.events.filter((e) => e.type === "turn.retrying")).toHaveLength(1);
  }, 20_000);

  it("does not retry any other early exit", async () => {
    await create();
    process.env.FAKE_CODEX_EARLY_EXITS = "1";
    process.env.FAKE_CODEX_EARLY_EXIT_MESSAGE = "error: unknown config key";
    process.env.FAKE_CODEX_STATE = join(scratch, "codex-launches-other-exit");
    await instance.adapter.sendTurn({ threadId: "t-codex-other-exit", text: "hi" });

    await expect(recorder.until((e) => e.type === "turn.completed")).resolves.toMatchObject({
      ok: false,
      stopReason: "exit_before_result",
    });
    expect(recorder.events.some((e) => e.type === "turn.retrying")).toBe(false);
  }, 20_000);


  it("uses the explicit login command from the official Codex flow", () => {
    expect(CodexDriver.install?.signInCommand).toBe("codex login");
  });

  it("declares the five effort levels in the Codex picker", async () => {
    await create();
    expect(instance.adapter.capabilities.effortLevels).toEqual([
      "low", "medium", "high", "xhigh", "max",
    ]);
  });

  it.each([["xhigh", "xhigh"], ["ultra", "max"], ["persistent", "max"]] as const)("sends %s as %s on turn/start", async (saved, effort) => {
    await create();
    const dump = join(scratch, "effort.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-effort", text: "hi", model: "gpt-6.3-astra", effort: saved });
    await expect(recorder.until((e) => e.type === "turn.completed")).resolves.toMatchObject({ ok: true });

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const turnStart = seen.calls.find((c: any) => c.method === "turn/start");
    expect(turnStart.params.effort).toBe(effort);
  });

  it("sends no effort key when the turn has none", async () => {
    await create();
    const dump = join(scratch, "no-effort.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await instance.adapter.sendTurn({ threadId: "t-no-effort", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    const turnStart = seen.calls.find((c: any) => c.method === "turn/start");
    expect(turnStart.params).not.toHaveProperty("effort");
  });
});

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureDirs } from "../config.ts";
import { newEventId, type AnyProviderDriver, type ProviderInstance, type RuntimeEvent, type SendTurnInput } from "../contracts.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents } from "../testing/events.ts";
import { makeFakeDriver } from "../testing/fake-driver.ts";
import { GrokAgentDriver } from "./acp/grok.ts";
import { AntigravityDriver } from "./antigravity.ts";
import { ClaudeDriver } from "./claude.ts";
import { CodexDriver } from "./codex.ts";
import { MspMuseAgentDriver } from "./msp/muse.ts";
import { settleSizeRefusals } from "./size-refusal.ts";

const TESTING = join(dirname(fileURLToPath(import.meta.url)), "..", "testing");
const LONG = "old history ".repeat(400);
const LINE = "This chat needs more room than this model";
const of = (events: RuntimeEvent[], type: RuntimeEvent["type"]) => events.filter((event) => event.type === type);

describe("every engine's own no", () => {
  let instance: ProviderInstance | undefined;
  let scratch = "";
  afterEach(async () => {
    await instance?.dispose();
    instance = undefined;
    await removeTempDir(scratch);
  });
  const engines: Array<[name: string, driver: AnyProviderDriver, cli: string, words: string]> = [
    ["Claude", ClaudeDriver, "fake-claude-cli.ts", "Prompt is too long"],
    ["Claude in words nobody listed", ClaudeDriver, "fake-claude-cli.ts", "That was more than I can hold"],
    ["Codex", CodexDriver, "fake-codex-app-server.ts", "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying."],
    ["Gemini", AntigravityDriver, "fake-agy-cli.ts", "The input token count exceeds the maximum number of tokens allowed (1048576)."],
    ["Grok", GrokAgentDriver, "fake-acp-cli.ts", "This model's maximum prompt length is 256000 but the request contains 301442 tokens."],
    ["Muse", MspMuseAgentDriver, "fake-msp-cli.ts", "The input (301442 tokens) exceeds the model's context window of 262144 tokens."],
  ];

  it.each(engines)("%s is asked once, keeps its words out of the chat and answers the next message", async (_name, driver, cli, words) => {
    ensureDirs();
    scratch = mkdtempSync(join(tmpdir(), "size-refusal-"));
    const grokHome = join(scratch, ".grok");
    mkdirSync(grokHome);
    writeFileSync(join(grokHome, "auth.json"), JSON.stringify({ xai: { key: "test-grok-login" } }));
    const log = join(scratch, "prompts.ndjson");
    instance = await driver.create({
      instanceId: "size-refusal-test", displayName: undefined, enabled: true,
      config: driver.decodeConfig({ cli: join(TESTING, cli), fullAuto: true }),
      environment: { FAKE_TOO_LONG: JSON.stringify({ over: 3_000, words, log }), GROK_HOME: grokHome, META_API_KEY: "test-meta-key" },
    });
    settleSizeRefusals(instance.adapter);
    const { events, until, stop } = recordEvents(instance.adapter);
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-long", text: LONG, tooLong: () => LINE });
    expect(await until((event) => event.type === "turn.completed")).toMatchObject({ ok: false, turnId, stopReason: null, tooLong: true });
    expect(of(events, "runtime.error")).toEqual([expect.objectContaining({ message: LINE, turnId })]);

    const next = await instance.adapter.sendTurn({ threadId: "t-long", text: "the message" });
    expect(await until((event) => event.type === "turn.completed" && event.turnId === next.turnId)).toMatchObject({ ok: true });
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([expect.stringContaining("old history"), expect.not.stringContaining("old history")]);
    expect(of(events, "turn.completed")).toHaveLength(2);
    expect(of(events, "runtime.error")).toHaveLength(1);
    stop();
  });
});

describe("a turn its model refuses", () => {
  type Spoken = Partial<RuntimeEvent> & Pick<RuntimeEvent, "type">;
  const engine = async () => {
    const { driver, created } = makeFakeDriver();
    const { adapter } = await driver.create({ instanceId: "fake", displayName: undefined, environment: {}, enabled: true, config: {} });
    let sends = 0;
    const say = (...events: Spoken[]) => {
      // SAFETY: each test names the fields of the event it says
      for (const event of events) created.get("fake")!.emit({ eventId: newEventId(), provider: "fake", threadId: "t", createdAt: "2026-12-26T09:00:00.000Z", turnId: `turn-${sends}`, ...event } as RuntimeEvent);
    };
    adapter.sendTurn = async () => {
      sends += 1;
      say({ type: "turn.started" });
      return { turnId: `turn-${sends}` };
    };
    settleSizeRefusals(adapter);
    const told: RuntimeEvent[] = [];
    adapter.onEvent((event) => { told.push(event); });
    const refuse = (words = "Prompt is too long", rest: object = {}) =>
      say({ type: "runtime.error", message: words }, { type: "turn.completed", ok: false, stopReason: "prompt_too_long", ...rest });
    return { adapter, say, told, refuse, sends: () => sends };
  };
  const input = { threadId: "t", text: LONG, resumeCursor: "old session", tooLong: () => LINE } satisfies SendTurnInput;

  it("ends once, with one line, and took nothing in", async () => {
    const { adapter, told, refuse, sends } = await engine();
    await adapter.sendTurn(input);
    refuse(undefined, { usage: { input: 10, output: 1 }, promptAccepted: true, acceptedSession: { sessionId: "old session", model: "fake-1" } });
    expect(told.slice(1)).toEqual([
      expect.objectContaining({ type: "runtime.error", turnId: "turn-1", message: LINE }),
      expect.objectContaining({ type: "turn.completed", turnId: "turn-1", ok: false, stopReason: null, tooLong: true, usage: { input: 10, output: 1 }, promptAccepted: undefined, acceptedSession: undefined }),
    ]);
    await Promise.resolve();
    expect(sends()).toBe(1);
  });

  it.each<[string, Spoken[], boolean]>([
    ["nothing", [], false],
    ["a thought", [{ type: "item.started", itemType: "reasoning" }], false],
    ["a tool", [{ type: "item.started", itemType: "tool" }], true],
    ["a line", [{ type: "item.completed", itemType: "assistant_text", text: "Reading." }], true],
    ["an ask", [{ type: "request.opened", requestId: "ask-1" }], true],
  ])("asks for the line by what the turn did: %s", async (_name, before, ran) => {
    const { adapter, say, refuse } = await engine();
    const tooLong = vi.fn(input.tooLong);
    await adapter.sendTurn({ ...input, tooLong });
    say(...before);
    refuse("request (17458 tokens) exceeds the available context size (16384 tokens), try increasing it");
    expect(tooLong.mock.calls).toEqual([[expect.objectContaining({ ran, resumed: true })]]);
  });

  it.each([["the earlier session", "old session", true], ["a new one", "new session", false]])("asks for the line by whose session refused: %s", async (_name, sessionId, resumed) => {
    const { adapter, say, refuse } = await engine();
    const tooLong = vi.fn(input.tooLong);
    await adapter.sendTurn({ ...input, tooLong });
    say({ type: "session.started", sessionId });
    refuse();
    expect(tooLong.mock.calls).toEqual([[expect.objectContaining({ ran: false, resumed })]]);
  });

  it("ends without a line when nobody looks for an answer, or the engine began it by itself", async () => {
    const { adapter, say, told, refuse } = await engine();
    await adapter.sendTurn({ ...input, tooLong: () => undefined });
    refuse();
    say({ type: "turn.started", turnId: "woke" }, { type: "runtime.error", turnId: "woke", message: "Prompt is too long" }, { type: "turn.completed", turnId: "woke", ok: false, stopReason: null });
    expect(told.map((event) => event.type)).toEqual(["turn.started", "turn.completed", "turn.started", "turn.completed"]);
    expect(of(told, "turn.completed")).toEqual([expect.objectContaining({ tooLong: true }), expect.objectContaining({ tooLong: true })]);
  });

  it.each([["a Stop", { ok: false, stopReason: "interrupted" }], ["a turn that got over it", { ok: true, stopReason: "end_turn" }]])("leaves %s as it was", async (_name, end) => {
    const { adapter, told, refuse } = await engine();
    await adapter.sendTurn(input);
    refuse(undefined, end);
    expect(told.map((event) => event.type)).toEqual(["turn.started", "turn.completed"]);
    expect(told.at(-1)).toMatchObject(end);
    expect(told.at(-1)).not.toHaveProperty("tooLong");
  });

  it.each([
    "Grok hook failed (pre-send gate): refused file 'prompt is too long.txt'", "File refused: cannot read 'prompt is too long.txt'", "File refused: cannot read 'prompt is too long'", "claude exited 3 before result: prompt is too long",
  ])("leaves a failure that only quotes those words as it was: %s", async (message) => {
    const { adapter, say, told } = await engine();
    await adapter.sendTurn(input);
    say({ type: "runtime.error", message }, { type: "turn.completed", ok: false, stopReason: "failed" });
    expect(told.slice(1)).toEqual([expect.objectContaining({ message }), expect.objectContaining({ stopReason: "failed" })]);
    expect(told.at(-1)).not.toHaveProperty("tooLong");
  });

  it("leaves every other failure and thread as it was", async () => {
    const { adapter, say, told } = await engine();
    await adapter.sendTurn(input);
    say({ type: "runtime.error", threadId: "other", message: "Prompt is too long" }, { type: "runtime.error", message: "Rate limited" }, { type: "turn.completed", ok: false, stopReason: "failed" });
    expect(told.map((event) => [event.type, event.threadId])).toEqual([["turn.started", "t"], ["runtime.error", "other"], ["runtime.error", "t"], ["turn.completed", "t"]]);
    expect(told.at(-1)).toMatchObject({ stopReason: "failed" });
  });
});

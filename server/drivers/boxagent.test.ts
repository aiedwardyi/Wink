// Box agent contract tests against a scripted fake of ascii.dev's box HTTP
// API. The driver polls events + prompt status; the fake advances one poll
// per GET so we can assert message → tool → message order without sleeping.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureDirs } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { buildResumeFallback, buildTurnContext, replayMessageText } from "../turn-context.ts";
import { BoxAgentDriver } from "./boxagent.ts";

const BOX = "box-1";
const PROMPT = "p1";

/** JSON Response helper for the in-process Box HTTP fake. */
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

type Poll = { events: unknown[]; status?: { promptRun: { status: string; result?: string } } };

/** Stub fetch so each GET /events + /prompts pair advances one poll in `script`. */
function installFakeBox(script: Poll[], promptBodies: string[] = []) {
  let i = 0;
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = String(init?.method ?? "GET").toUpperCase();
    if (url.endsWith("/me")) return json({ ok: true });
    if (method === "POST" && /\/boxes\/[^/]+\/prompt$/.test(url)) {
      if (init?.body != null) promptBodies.push(String(init.body));
      return json({ promptRun: { id: PROMPT } });
    }
    if (method === "POST" && url.includes("/interrupt")) return json({ ok: true });
    if (url.includes("/events")) {
      const step = script[Math.min(i, script.length - 1)]!;
      i += 1;
      return json({ events: step.events });
    }
    if (url.includes(`/prompts/${PROMPT}`)) {
      const step = script[Math.min(Math.max(i - 1, 0), script.length - 1)]!;
      return json(step.status ?? { promptRun: { status: "running" } });
    }
    return json({ error: `unexpected ${method} ${url}` }, 404);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = previous;
  };
}

const computer = { boxId: BOX, token: "box-test-token" };

describe("BoxAgentDriver turns (fake API)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let restoreFetch: (() => void) | undefined;

  const create = async () => {
    instance = await BoxAgentDriver.create({
      instanceId: "box-test",
      displayName: "Box Test",
      environment: { BOX_TOKEN: "box-test-token" },
      enabled: true,
      config: { pollMs: 0 },
    });
    recorder = recordEvents(instance.adapter);
  };

  beforeEach(() => {
    ensureDirs();
  });

  afterEach(async () => {
    recorder?.stop();
    await instance?.dispose();
    restoreFetch?.();
    restoreFetch = undefined;
  });

  it.each([undefined, "점검을 마쳤어요."])("keeps an alarm's status out of its answer with result %s", async (result) => {
    restoreFetch = installFakeBox([{ events: [], status: { promptRun: { status: "finished", result } } }]);
    await create();
    const text = buildResumeFallback({ text: "점검하고 새 소식이 없으면 조용히 끝내 주세요.", transcript: [{ role: "user", text: "Hello" }] });
    await instance.adapter.sendTurn({ threadId: "alarm", text, integrations: { computer } });
    expect(await recorder.until(e => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(recorder.events.flatMap(e => e.type === "item.completed" && e.itemType === "assistant_text" ? [e.text] : [])).toEqual(result ? [result] : []);
  });

  it("keeps the recorded English answer to a Korean alarm when the completed run has no result field", async () => {
    const { reply } = JSON.parse(readFileSync(new URL("../../test/fixtures/recorded/codex/generate-text.json", import.meta.url), "utf8"));
    const turn = reply.events.at(-1).params.turn;
    restoreFetch = installFakeBox([{ events: turn.items, status: { promptRun: turn } }]);
    await create();
    await instance.adapter.sendTurn({ threadId: "alarm", model: "gpt-5.4", text: "점검 결과를 알려 주세요.", integrations: { computer } });
    expect(await recorder.until(e => e.type === "turn.completed")).toMatchObject({ ok: true });
    expect(recorder.events.flatMap(e => e.type === "item.completed" && e.itemType === "assistant_text" ? [e.text] : []))
      .toEqual([reply.events[0].params.item.text]);
  });

  it("flushes prefix-grown text before a tool, then the tail at settle", async () => {
    restoreFetch = installFakeBox([
      {
        events: [{ id: "e1", type: "response", text: "hel" }],
        status: { promptRun: { status: "running" } },
      },
      {
        events: [
          { id: "e1", type: "response", text: "hel" },
          { id: "e2", type: "tool", title: "run" },
        ],
        status: { promptRun: { status: "running" } },
      },
      {
        events: [
          { id: "e1", type: "response", text: "hel" },
          { id: "e2", type: "tool", title: "run" },
          { id: "e3", type: "response", text: "hello there" },
        ],
        status: { promptRun: { status: "finished", result: "hello there" } },
      },
    ]);
    await create();
    await instance.adapter.sendTurn({ threadId: "t-prefix", text: "go", integrations: { computer } });
    await recorder.until((e) => e.type === "turn.completed");

    const texts = recorder.events
      .filter((e) => e.type === "item.completed" && (e as { itemType: string }).itemType === "assistant_text")
      .map((e) => (e as { text: string }).text);
    expect(texts).toEqual(["hel", "lo there"]);
  });

  it("treats prompt runs as stateless and sends portable context through turn text", async () => {
    const promptBodies: string[] = [];
    restoreFetch = installFakeBox([
      {
        events: [],
        status: { promptRun: { status: "finished", result: "done" } },
      },
    ], promptBodies);
    await create();
    await instance.adapter.sendTurn({
      threadId: "t-context",
      text: [
        "[Orbit durable context summary]",
        "Earlier transcript excerpt",
        "Tool call and result",
        "Recent conversation tail",
      ].join("\n"),
      resumeCursor: PROMPT,
      transcript: [{ role: "user", text: "must not be consumed separately" }],
      integrations: { computer },
    });
    await recorder.until((event) => event.type === "turn.completed");

    expect(instance.adapter.capabilities).toMatchObject({ resumeCursor: false });
    expect(recorder.events.find((event) => event.type === "session.started")).toMatchObject({
      sessionId: null,
    });
    expect(promptBodies).toHaveLength(1);
    for (const expected of [
      "Orbit durable context summary",
      "Earlier transcript excerpt",
      "Tool call and result",
      "Recent conversation tail",
    ]) {
      expect(promptBodies[0]).toContain(expected);
    }
    expect(promptBodies[0]).not.toContain("must not be consumed separately");
  });

  it.each([
    [undefined, "claudeAgent", "codex", "Codex", "claude-code"],
    ["sonnet", "claudeAgent", "codex", "Codex", "claude-code"],
    ["gpt-5.4", "codex", "claudeAgent", "Claude", "codex"],
  ])("replays only real engine switches on cloud model %s", async (model, engine, otherEngine, otherName, provider) => {
    const promptBodies: string[] = [];
    restoreFetch = installFakeBox([{ events: [], status: { promptRun: { status: "finished", result: "done" } } }], promptBodies);
    await create();
    const driverKind = instance.driverKind;
    const transcript = [
      { role: "user" as const, text: "Continue the plan" },
      { role: "assistant" as const, text: "Earlier answer", engine },
      { role: "assistant" as const, text: "Spoken answer", engine: "geminiAgent" },
      { role: "assistant" as const, text: "Earlier cloud answer", engine: "boxAgent" },
    ];
    const input = { text: "Next step", transcript, driverKind, model, rewound: false, fresh: true, replaysNatively: false };
    const plain = { ...input, transcript: transcript.map(({ role, text }) => ({ role, text })) };
    const context = buildTurnContext(input);
    expect(context).toEqual(buildTurnContext(plain));
    expect(buildResumeFallback(input)).toBe(buildResumeFallback(plain));
    expect(transcript.map((message) => replayMessageText(message, driverKind, undefined, model))).toEqual(transcript.map((message) => message.text));
    await instance.adapter.sendTurn({ threadId: "t-engine", text: context.turnText, model, integrations: { computer } });
    await recorder.until((event) => event.type === "turn.completed");
    expect(JSON.parse(promptBodies[0]!)).toMatchObject({ provider });
    expect(JSON.parse(promptBodies[0]!).prompt).toContain(buildTurnContext(plain).turnText);
    expect(buildTurnContext({ ...input, transcript: [{ role: "assistant", text: "Other engine answer", engine: otherEngine }] }).turnText).toContain(`Assistant (on ${otherName}): Other engine answer`);
  });

  it("keeps a non-prefix response after a flush instead of slicing it away", async () => {
    restoreFetch = installFakeBox([
      {
        events: [{ id: "e1", type: "response", text: "before" }],
        status: { promptRun: { status: "running" } },
      },
      {
        events: [
          { id: "e1", type: "response", text: "before" },
          { id: "e2", type: "tool", title: "run" },
        ],
        status: { promptRun: { status: "running" } },
      },
      {
        events: [
          { id: "e1", type: "response", text: "before" },
          { id: "e2", type: "tool", title: "run" },
          { id: "e3", type: "response", text: "after" },
        ],
        status: { promptRun: { status: "finished", result: "after" } },
      },
    ]);
    await create();
    await instance.adapter.sendTurn({ threadId: "t-nonprefix", text: "go", integrations: { computer } });
    await recorder.until((e) => e.type === "turn.completed");

    const types = recorder.events.map((e) => e.type);
    expect(types).toEqual([
      "turn.started",
      "session.started",
      "content.delta",
      "item.completed", // before
      "item.started",
      "content.delta",
      "item.completed", // after — must not be sliced to ""
      "turn.completed",
    ]);
    const texts = recorder.events
      .filter((e) => e.type === "item.completed" && (e as { itemType: string }).itemType === "assistant_text")
      .map((e) => (e as { text: string }).text);
    expect(texts).toEqual(["before", "after"]);
  });

  it("ingests a non-prefix prompt result when events already set lastText", async () => {
    restoreFetch = installFakeBox([
      {
        events: [{ id: "e1", type: "response", text: "before" }],
        status: { promptRun: { status: "running" } },
      },
      {
        events: [
          { id: "e1", type: "response", text: "before" },
          { id: "e2", type: "tool", title: "run" },
        ],
        status: { promptRun: { status: "running" } },
      },
      {
        events: [
          { id: "e1", type: "response", text: "before" },
          { id: "e2", type: "tool", title: "run" },
        ],
        status: { promptRun: { status: "finished", result: "done" } },
      },
    ]);
    await create();
    await instance.adapter.sendTurn({ threadId: "t-status", text: "go", integrations: { computer } });
    await recorder.until((e) => e.type === "turn.completed");

    const texts = recorder.events
      .filter((e) => e.type === "item.completed" && (e as { itemType: string }).itemType === "assistant_text")
      .map((e) => (e as { text: string }).text);
    expect(texts).toEqual(["before", "done"]);
  });

  it("flushes pending assistant text when the turn is interrupted", async () => {
    restoreFetch = installFakeBox([
      {
        events: [{ id: "e1", type: "response", text: "half" }],
        status: { promptRun: { status: "running" } },
      },
    ]);
    await create();
    await instance.adapter.sendTurn({ threadId: "t-cancel", text: "go", integrations: { computer } });
    await recorder.until((e) => e.type === "content.delta");
    await instance.adapter.interruptTurn("t-cancel");
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false, stopReason: "interrupted" });
    const assistantIndex = recorder.events.findIndex(
      (event) => event.type === "item.completed" && (event as { itemType: string }).itemType === "assistant_text",
    );
    expect(assistantIndex).toBeLessThan(recorder.events.indexOf(done));
    const texts = recorder.events
      .filter((e) => e.type === "item.completed" && (e as { itemType: string }).itemType === "assistant_text")
      .map((e) => (e as { text: string }).text);
    expect(texts).toEqual(["half"]);
  });
});

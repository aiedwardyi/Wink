import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { noteGenerator, type NoteGenerator } from "./memory-pass.ts";

describe("the two night reviews", () => {
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  const helper = source.slice(source.indexOf("const restNight ="), source.indexOf("const routineTexts ="));
  const run = new Function("scope", ts.transpileModule(`with (scope) { ${helper} return restNight("bot", quick); }`, {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None },
  }).outputText) as (scope: object) => NoteGenerator | null;

  const review = (driverKind: string, model: string, generateText: ReturnType<typeof vi.fn>, nightReviews = new WeakSet()) => {
    const own = driverKind !== "claudeAgent";
    const instance = { instanceId: "main", driverKind, enabled: true, textModel: "grok-4.7", generateText };
    return run({
      store: { bot: () => ({}) }, ownNoteEngine: () => own, quick: own ? {} : { model, effort: "medium" },
      botAccounts: { resolve: () => ({ instanceId: "main", model }), noteAccount: () => ({ instanceId: "main", available: true }) },
      registry: { get: () => instance, instances: () => [instance] }, noteGenerator, nightReviews, rateLimitsByInstance: new Map(), signedOutHelpers: new Set(),
    });
  };

  it.each([["claudeAgent", "claude-opus-5-6"], ["codex", "gpt-6.3-astra"]])("asks the selected %s model without tools", async (driver, model) => {
    const call = vi.fn(async () => "ok");
    const signal = new AbortController().signal;
    await review(driver, model, call)!("question", signal, undefined, 300_000, "system");
    const separate = driver === "claudeAgent";
    expect(call).toHaveBeenCalledExactlyOnceWith(separate ? "question" : "system\n\nquestion", {
      signal, timeoutMs: 300_000, ephemeral: true, lean: true, ...(separate ? { system: "system" } : {}),
      quick: { model, ...(separate ? { effort: "medium" } : {}) },
    });
  });

  it("leaves choices alone when the fixed helper cannot run the selected model", () => {
    expect(review("grokAgent", "grok-5", vi.fn())).toBeNull();
  });

  it("never replaces a missing reviewer with another engine, but still routes ordinary helpers", async () => {
    const nightReviews = new WeakSet();
    const direct = vi.fn(async () => { throw new Error("unavailable"); });
    const instance = { driverKind: "claudeAgent", generateText: direct };
    const fallback = vi.fn(async () => "another answer");
    const code = source.slice(source.indexOf("    if (LIMIT_TRACK_DRIVERS.includes(instance.driverKind))"), source.indexOf("    return instance;", source.indexOf("    settleSizeRefusals(instance.adapter)")));
    new Function("scope", ts.transpileModule(`with (scope) { ${code} }`, {
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None },
    }).outputText)({ instance, LIMIT_TRACK_DRIVERS: [instance.driverKind], nightReviews, planModels: { attach: () => Object.assign(instance, { generateText: fallback }) } });
    const ask = review(instance.driverKind, "claude-opus-5-6", instance.generateText, nightReviews)!;
    await expect(ask("question", new AbortController().signal)).rejects.toThrow("unavailable");
    expect(fallback).not.toHaveBeenCalled();
    await expect(instance.generateText()).resolves.toBe("another answer");
  });
});

describe("the undo route", () => {
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const from = "    m = path.match(/^\\/api\\/bots\\/([\\w-]+)\\/memory\\/clean\\/undo$/);";
  const body = source.slice(source.indexOf(from), source.indexOf("    m = path.match(/^\\/api\\/bots\\/([\\w-]+)\\/memory\\/import$/);"));
  const helper = source.slice(source.indexOf("function tidyLine("), source.indexOf("const restNight ="));
  const scoped = (code: string) => new Function(`${ts.transpileModule(`async function run(scope) { with (scope) { ${helper} ${code} } }`, {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None },
  }).outputText}\nreturn run;`)() as (scope: object) => Promise<unknown>;
  const route = scoped(body);

  it("counts an undo as a hand edit for sync and marks the line in the original task", async () => {
    expect(body).toContain("memorySleep.undo(");
    const line = { id: "m1", role: "bot", kind: "activity", tool: { name: "memory.save", ok: true, tidy: { runId: "r1", count: 2 } } };
    const messages: Record<string, unknown[]> = { "task-a": [line], "task-b": [] };
    const patchMessage = vi.fn();
    const noteTalked = vi.fn();
    const store = { bot: () => ({ id: "b1", threadId: "task-b" }), tasks: () => [{ threadId: "task-b" }, { threadId: "task-a" }], findLast: (threadId: string, matches: (message: unknown) => boolean) => messages[threadId]?.findLast(matches), patchMessage };
    const scope = {
      m: null, path: "/api/bots/b1/memory/clean/undo", method: "POST", req: { headers: {} }, res: {}, z, store,
      commsCallers: { resolve: () => null }, readBody: async () => ({ runId: "r1" }), noteTalked,
      json: (_res: unknown, status: number, value: unknown) => ({ status, value }),
    };
    await route({ ...scope, memorySleep: { undo: () => ({ ok: false, error: "busy" }) } });
    expect(noteTalked).not.toHaveBeenCalled();
    const result = await route({ ...scope, memorySleep: { undo: () => ({ ok: true }) } });
    expect(result).toEqual({ status: 200, value: { ok: true } });
    expect(noteTalked).toHaveBeenCalledExactlyOnceWith("b1");
    expect(patchMessage).toHaveBeenCalledWith("task-a", "m1", { tool: { ...line.tool, tidy: { runId: "r1", count: 2, undoneAt: expect.any(Number) } } });
    const told = /told: \(botId, runId\) => (.+),\n/.exec(source)![1]!;
    for (const [runId, there] of [["r1", true], ["r2", false]]) expect(await scoped(`return ${told};`)({ store, botId: "b1", runId })).toBe(there);
  });
});

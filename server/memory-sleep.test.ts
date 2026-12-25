import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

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

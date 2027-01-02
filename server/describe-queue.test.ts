import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it, vi } from "vitest";

import { deferred } from "./testing/fragile.ts";

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const code = source.slice(source.indexOf("let describeInFlight"), source.indexOf("async function defaultSelection("));

function setup() {
  const walks: { opts: unknown; answer: ReturnType<typeof deferred<string>> }[] = [];
  const resetPathCache = vi.fn();
  const registry = {
    describeCached: async () => "cached",
    describe: (opts: unknown) => {
      const answer = deferred<string>();
      walks.push({ opts, answer });
      return answer.promise;
    },
  };
  const describeInstances = new Function("registry", "resetPathCache",
    `${ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None } }).outputText}; return describeInstances;`,
  )(registry, resetPathCache) as (probe?: "cached" | "refresh" | "rescan") => Promise<string>;
  return { walks, resetPathCache, describeInstances };
}

it("never answers a refresh from a walk that began before it", async () => {
  const { walks, resetPathCache, describeInstances } = setup();
  const poll = describeInstances("refresh");
  const done = describeInstances("refresh");
  const other = describeInstances("refresh");
  expect(walks, "one walk at a time").toHaveLength(1);
  walks[0]!.answer.resolve("not installed");
  expect(await poll).toBe("not installed");
  await vi.waitFor(() => expect(walks).toHaveLength(2));
  expect(resetPathCache, "the queued walk reads the PATH the installer just changed").toHaveBeenCalledOnce();
  walks[1]!.answer.resolve("installed");
  expect(await done).toBe("installed");
  expect(await other).toBe("installed");
  expect(walks).toHaveLength(2);
});

it("still runs the queued walk after a failed one, and a rescan at once", async () => {
  const { walks, describeInstances } = setup();
  const failed = describeInstances("refresh");
  const queued = describeInstances("refresh");
  const rescan = describeInstances("rescan");
  expect(walks.map((walk) => walk.opts)).toEqual([{ rescan: false, refresh: true }, { rescan: true, refresh: false }]);
  walks[1]!.answer.resolve("rescanned");
  expect(await rescan).toBe("rescanned");
  walks[0]!.answer.reject(new Error("walk failed"));
  await expect(failed).rejects.toThrow("walk failed");
  await vi.waitFor(() => expect(walks).toHaveLength(3));
  walks[2]!.answer.resolve("installed");
  expect(await queued).toBe("installed");
});

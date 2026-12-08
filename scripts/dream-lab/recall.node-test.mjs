import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "dream-recall-test-"));
process.env.OMB_DATA_DIR = dir;
const answerUrl = new URL("./answer.ts", import.meta.url).href;
const stub = `data:text/javascript,${encodeURIComponent(`
  import { setImmediate as tick } from "node:timers/promises";
  export let builds = 0;
  export function createMemoryLookup() {
    return {
      async refresh() {
        builds++;
        await tick();
      },
      take(_bot, thread, _cursor, text) {
        return [thread, text];
      },
    };
  }
`)}`;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "../../server/memory-lookup.ts" && context.parentURL === answerUrl) return { url: stub, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const { dropLookup, recallRows } = await import("./answer.ts");
hooks.deregister();
const lookup = await import(stub);

test("concurrent questions share one recall build per copy state", async () => {
  const arm = { id: "copy", bot: "bot", name: "Bot", dir };
  const memory = join(arm.dir, "MEMORY.md");
  const expected = Array.from({ length: 24 }, (_, index) => [`thread-${index}`, `question-${index}`]);
  const ask = () => Promise.all(expected.map(([thread, text]) => recallRows(arm, text, thread)));

  writeFileSync(memory, "First note.");
  assert.deepEqual(await ask(), expected);
  assert.equal(lookup.builds, 1);

  writeFileSync(memory, "New note.");
  assert.deepEqual(await ask(), expected);
  assert.equal(lookup.builds, 2);

  dropLookup(arm);
  assert.deepEqual(await ask(), expected);
  assert.equal(lookup.builds, 3);
});

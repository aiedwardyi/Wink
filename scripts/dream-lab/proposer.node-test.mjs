import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.OMB_DATA_DIR = mkdtempSync(join(tmpdir(), "dream-proposer-test-"));
const engineUrl = new URL("./engines.ts", import.meta.url).href;
const cliUrl = new URL("./cli.ts", import.meta.url).href;
const stub = `data:text/javascript,${encodeURIComponent(`
  import { zero } from ${JSON.stringify(cliUrl)};
  export { addUsage, jsonOf, zero } from ${JSON.stringify(cliUrl)};
  export let prompt;
  export async function ask(input) {
    prompt = input.prompt;
    return {
      text: JSON.stringify({ changes: [{
        kind: "file_note", lines: [3], topic: "memory/games.md",
        pointer: "- Game checks: read memory/games.md before building a game.",
      }] }),
      usage: zero(),
      error: null,
    };
  }
`)}`;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "./cli.ts" && context.parentURL === engineUrl) return { url: stub, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const { editProposal } = await import("./engines.ts");
hooks.deregister();
const writer = await import(stub);
const { byName } = await import("./variants.ts");

test("the proposer refuses to file a note that says when to act", async () => {
  const NIGHT1 = "Game creep check before building: does it make you touch, carry, show off or buy a plushie? Same without one = say so plainly, before building (Eddie 10-07, 11-07).";
  const before = ["# Pokkey memory", "## North star", NIGHT1, "Games + worlds: memory/games.md, read before any new game or world."].join("\n");
  const files = { "MEMORY.md": before, "memory/games.md": "# Games\n" };
  const variant = { ...byName.get("r11-blind-cut30-gs-a"), minBytes: 0 };
  const proposal = await editProposal(files, variant, "test", "test", "2026-12-08");
  assert.equal(proposal.due, true);
  assert.equal(proposal.changes.length, 0);
  assert.equal(proposal.reasons["file_note: rule brake"], 1);
  assert.equal(proposal.apply(new Set())["MEMORY.md"], before);
  assert.match(writer.prompt, /^L3 .*\[rule\]/m);
});

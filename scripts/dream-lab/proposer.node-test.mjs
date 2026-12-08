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
  export let suggestion = {
    kind: "file_note", lines: [3], topic: "memory/games.md",
    pointer: "- Game checks: read memory/games.md before building a game.",
  };
  export const propose = (change) => { suggestion = change; };
  export async function ask(input) {
    prompt = input.prompt;
    return {
      text: JSON.stringify({ changes: [suggestion].flat() }),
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

test("a slim pointer keeps the trigger and every instruction in the loaded line", async () => {
  const topic = "memory/live-app-history-and-release-notes.md";
  const repeated = `${topic} (${topic})`;
  const pointer = `Ship notes: ${repeated}, read before reworking a feature and check live usage.`;
  const original = `Built list = Desktop\\pokkey\\built.md, one line per live feature; edit its line the moment a change lands. ${pointer}`;
  const shorter = original.replace(repeated, topic);
  const files = { "MEMORY.md": original + "\n", [topic]: "# Ship notes\n" };
  const variant = { ...byName.get("r11-blind-cut30-gs-a"), minBytes: 0 };
  for (const keep of [
    `Ship notes: ${topic}, read before reworking a feature and check live usage.`,
    shorter.replace(" and check live usage", ""),
    shorter.replace(" before reworking a feature", ""),
  ]) {
    writer.propose({ kind: "slim_pointer", line: 1, keep });
    const proposal = await editProposal(files, variant, "test", "test", "2026-12-08");
    assert.equal(proposal.changes.length, 0, keep);
  }
  writer.propose({ kind: "slim_pointer", line: 1, keep: shorter });
  const proposal = await editProposal(files, variant, "test", "test", "2026-12-08");
  assert.equal(proposal.changes.length, 1);
});
test("the proposer refuses to file a note that says when to act", async () => {
  const NIGHT1 = "Game creep check before building: does it make you touch, carry, show off or buy a plushie? Same without one = say so plainly, before building (Eddie 10-07, 11-07).";
  const before = ["# Pokkey memory", "## North star", NIGHT1, "Games + worlds: memory/games.md, read before any new game or world."].join("\n");
  const files = { "MEMORY.md": before, "memory/games.md": "# Games\n" };
  const variant = { ...byName.get("r11-blind-cut30-gs-a"), minBytes: 0 };
  writer.propose({ kind: "file_note", lines: [3], topic: "memory/games.md", pointer: "- Game checks: read memory/games.md before building a game." });
  const proposal = await editProposal(files, variant, "test", "test", "2026-12-08");
  assert.equal(proposal.due, true);
  assert.equal(proposal.changes.length, 0);
  assert.equal(proposal.reasons["file_note: rule brake"], 1);
  assert.equal(proposal.apply(new Set())["MEMORY.md"], before);
  assert.match(writer.prompt, /^L3 .*\[rule\]/m);
});

test("a second filing still writes its shared pointer if the first filing is held", async () => {
  const topic = "memory/router.md";
  const pointer = "- Router: read memory/router.md before checking its serial.";
  const first = "- The router serial is on a label inside the battery compartment.";
  const second = "- The network inventory lists the router serial under the old access point.";
  const files = { "MEMORY.md": `${first}\n${second}\n` };
  const variant = { ...byName.get("r11-blind-cut30-gs-a"), minBytes: 0 };
  writer.propose([
    { kind: "file_note", line: 1, topic, pointer },
    { kind: "file_note", line: 2, topic },
  ]);
  const proposal = await editProposal(files, variant, "test", "test", "2026-12-08");
  assert.deepEqual(proposal.changes.map((change) => change.pointer), [pointer, null]);
  const keep = new Set([proposal.changes[1].id]);
  assert.deepEqual(proposal.apply(keep), { "MEMORY.md": `${first}\n${pointer}\n`, [topic]: `${second}\n` });
});

test("a shared pointer stays under its retained owner's heading", async () => {
  const topic = "memory/router.md";
  const pointer = "- Router: read memory/router.md before checking its serial.";
  const first = "- The network inventory lists the router serial under the old access point.";
  const owner = "- The router serial is on a label inside the battery compartment.";
  const files = { "MEMORY.md": `## Receipts\n${first}\n## Router repair\n${owner}\n` };
  writer.propose([{ kind: "file_note", line: 4, topic, pointer }, { kind: "file_note", line: 2, topic }]);
  const proposal = await editProposal(files, { ...byName.get("r11-blind-cut30-gs-a"), minBytes: 0 }, "test", "test", "2026-12-08");
  assert.equal(proposal.changes.length, 2);
  assert.deepEqual(proposal.apply(new Set(proposal.changes.map(({ id }) => id))), {
    "MEMORY.md": `## Receipts\n## Router repair\n${pointer}\n`, [topic]: `${first}\n${owner}\n`,
  });
});

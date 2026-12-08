import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const dir = mkdtempSync(join(process.env.ORBIT_SCRATCH ?? tmpdir(), "dream-live-gates-"));
process.env.LAB_DIR = dir;
process.env.LAB_ORBIT = join(dir, "source");
process.env.OMB_DATA_DIR = join(dir, "data");

const runUrl = new URL("./run.ts", import.meta.url).href;
const cliUrl = new URL("./cli.ts", import.meta.url).href;
const stub = `data:text/javascript,${encodeURIComponent(`
  import { EventEmitter } from "node:events";
  import { readFileSync } from "node:fs";
  import { PassThrough } from "node:stream";
  export let calls = 0;
  let reply;
  export const use = (next) => { calls = 0; reply = next; };
  export function spawn(_, args) {
    calls++;
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    });
    const response = reply(readFileSync(args[args.indexOf("--system-prompt-file") + 1], "utf8"));
    queueMicrotask(() => {
      child.stdout.end(JSON.stringify(response));
      child.emit("close", response.is_error ? 1 : 0);
    });
    return child;
  }
`)}`;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "node:child_process" && context.parentURL === cliUrl) return { url: stub, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    return url === runUrl ? { ...loaded, source: loaded.source.toString() + "\nexport { liveMisses };" } : loaded;
  },
});
const { controlConfirm, liveMisses } = await import(runUrl);
hooks.deregister();
const engine = await import(stub);
const { armOf } = await import("./answer.ts");
const { journalOf, size, treeBytes, treeSha, writeTree } = await import("./notes.ts");

const bot = "61902933-8564-4a3a-9128-fe3a125fea68";
const variant = "r11-blind-cut30-gs-a";
const proof = { controlsOk: true };
const before = { "MEMORY.md": "# Delivery notes\n- Priority deliveries use the blue case.\n", "memory/delivery.md": "# Deliveries\n" };
const after = { ...before, "MEMORY.md": "# Delivery notes\n- Priority deliveries.\n" };
const rowFor = (tree, moved = true) => ({
  bot, variant, name: "Wink", moved, undoExact: true, undoLaterOk: true,
  memAfter: size(tree["MEMORY.md"]), totalAfter: treeBytes(tree), treeAfter: treeSha(tree),
  note4: { pass: true },
});

test("an empty final reread cannot turn a no-op into note deletions", () => {
  const noOp = rowFor(before, false);
  assert.deepEqual(liveMisses(noOp, proof, before), []);
  assert.ok(Object.keys(journalOf(before, {})).length);
  assert.match(liveMisses(noOp, proof, {}).join(" "), /copy differs from its row/);
});

test("the final reread matches scored content, even if a replacement has the same byte count", () => {
  const replacement = { ...after, "MEMORY.md": after["MEMORY.md"].replace("Priority", "Standard") };
  assert.equal(treeBytes(after), treeBytes(replacement));
  assert.deepEqual(liveMisses(rowFor(after), proof, after), []);
  assert.match(liveMisses(rowFor(after), proof, replacement).join(" "), /copy differs from its row/);
});

test("a recorded miss on a touched answer in a resumed session blocks landing", () => {
  assert.deepEqual(liveMisses({ ...rowFor(after), sessionLost: 0 }, proof, after), []);
  assert.match(liveMisses({ ...rowFor(after), sessionLost: 1 }, proof, after).join(" "), /resumed session/);
});

test("an errored confirmation cannot clear a recorded NOTE-4 failure", async () => {
  const write = (path, value) => {
    const full = join(dir, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, JSON.stringify(value) + "\n");
  };
  write("snapshot/manifest.json", { at: Date.now(), bots: [{ id: bot, name: "Wink", real: true, memBytes: 100, files: [] }] });
  writeTree(armOf(bot, "Wink", `${bot}__before__live`).dir, before);
  const initial = { ...rowFor(after), note4: { pass: false, lost: 0, control: { asked: 1, highBefore: 1, highAfter: 0, failed: ["rule"] } } };
  const question = { id: "rule", bot, stratum: "rule", question: "Which case for priority deliveries?", expected: "blue case", wrong: "", atoms: [], evidence: [], msg: null, half: "H" };
  for (const [name, reply, passed] of [
    ["account", () => ({ result: "You've hit your limit · resets 3am (Asia/Seoul)", is_error: true }), false],
    ["grader", (system) => system.startsWith("You grade") ? { result: "The grading call failed", is_error: true } : { result: JSON.stringify({ answer: "blue case", from: "MEMORY.md" }) }, false],
    ["clean", (system) => system.startsWith("You grade") ? { result: JSON.stringify(Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`I${i + 1}`, "right"]))) } : { result: JSON.stringify({ answer: "blue case", from: "MEMORY.md" }) }, true],
  ]) {
    write(`runs/${name}/rows.jsonl`, initial);
    write(`bank/${bot}.json`, { questions: [{ ...question, expected: `blue case (${name})` }] });
    writeTree(armOf(bot, "Wink", `${bot}__${variant}__${name}__live`).dir, after);
    engine.use(reply);
    await controlConfirm(name);
    assert.ok(engine.calls >= 24, name);
    const result = JSON.parse(readFileSync(join(dir, "runs", name, "rows.jsonl"), "utf8"));
    assert.equal(result.note4.pass, passed, name);
    assert.deepEqual(result.note4.control.failed, passed ? [] : ["rule"], name);
    assert.equal(liveMisses(result, proof, after).length === 0, passed, name);
  }
});

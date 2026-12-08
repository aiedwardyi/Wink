import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "dream-quota-test-"));
process.env.LAB_DIR = join(dir, "lab");
process.env.LAB_ORBIT = join(dir, "source");
process.env.OMB_DATA_DIR = join(dir, "data");
process.env.LAB_POOL = "1";

const cliUrl = new URL("./cli.ts", import.meta.url).href;
const stub = `data:text/javascript,${encodeURIComponent(`
  import { EventEmitter } from "node:events";
  import { PassThrough } from "node:stream";
  export let calls = 0;
  export function spawn() {
    calls++;
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    });
    queueMicrotask(() => {
      child.stdout.end(JSON.stringify({
        is_error: true,
        result: "You've hit your weekly limit · resets Dec 14, 5pm (Asia/Seoul)",
      }));
      child.emit("close", 1);
    });
    return child;
  }
`)}`;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "node:child_process" && context.parentURL === cliUrl) return { url: stub, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const { ask } = await import("./cli.ts");
const { round, snapshot } = await import("./run.ts");
hooks.deregister();
const engine = await import(stub);

test("a provider quota rejection fails the round before dispatching queued calls", async () => {
  const bot = "quota-bot";
  const workspace = join(process.env.LAB_ORBIT, "workspaces", bot);
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(process.env.LAB_ORBIT, "bots.json"), JSON.stringify([{ id: bot, name: "Bot" }]));
  writeFileSync(join(workspace, "MEMORY.md"), "# Bot memory\n\n" + "- A test note for the quota path.\n".repeat(280));
  snapshot([bot]);

  const variants = ["r11-blind-cut30-gs-a", "r11-blind-cut30-gs-b", "r11-blind-cut35-gs"];
  await assert.rejects(round("quota", variants, [bot], 2), /weekly limit.*Dec 14/);
  await assert.rejects(ask({ model: "sonnet", system: "", prompt: "", kind: "test" }), /weekly limit/);
  assert.equal(engine.calls, 1);

  const ledger = readFileSync(join(process.env.LAB_DIR, "ledger.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(ledger.length, 1);
  assert.match(ledger[0].error, /weekly limit/);

  const rows = readFileSync(join(process.env.LAB_DIR, "runs", "quota", "rows.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => /weekly limit/.test(row.error)));
});

test("child CLI runs on the account named by LAB_CLAUDE_CONFIG_DIR, never the session's", async () => {
  const { childEnv } = await import("./cli.ts");
  process.env.CLAUDE_CONFIG_DIR = "C:/session-account";
  assert.equal(childEnv().CLAUDE_CONFIG_DIR, undefined);
  process.env.LAB_CLAUDE_CONFIG_DIR = "C:/lab-account";
  assert.equal(childEnv().CLAUDE_CONFIG_DIR, "C:/lab-account");
  delete process.env.LAB_CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
});

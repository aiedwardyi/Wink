import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const { grokShrinkEnvironment, geminiShrinkEnvironment, museShrinkArgs } = require("./shrink.cjs");

function values(environment) {
  return Object.fromEntries(environment.map((row) => [row.name, row.value]));
}

test("Grok shrinks a long chat at 250k", () => {
  const env = values(grokShrinkEnvironment());
  const window = Number(env.GROK_DEBUG_CONTEXT_WINDOW);
  const percent = Number(env.GROK_AUTO_COMPACT_THRESHOLD_PERCENT);
  assert.equal(window * percent / 100, 250_000);
  assert.equal(env.GROK_AUTO_COMPACT_THRESHOLD_PERCENT, "50");
});

test("Gemini shrinks a long chat at 250k", () => {
  const env = values(geminiShrinkEnvironment());
  assert.equal(env.AGY_CLI_AUTO_COMPACT_OVERRIDE, "250000");
});

test("Muse shrinks a long chat at 250k", () => {
  const args = museShrinkArgs();
  const read = (key) => {
    const flag = args.find((arg) => arg.startsWith("context_compaction." + key + "="));
    assert.ok(flag, key);
    return Number(flag.slice(flag.indexOf("=") + 1));
  };
  assert.equal(read("provider_context_limit_tokens") * read("hard_threshold"), 250_000);
  assert.ok(read("soft_threshold") < read("hard_threshold"));
});

test("Muse serve receives the shrink settings and a terminal Muse does not", async () => {
  const preload = join(import.meta.dirname, "provider.cjs");
  const program = `
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ["-p", "JSON.stringify(process.argv)", "muse.cmd", "serve", "--trust-workspace"],
      { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
    child.stdout.on("data", (data) => process.stdout.write(data));
    child.on("exit", (code) => process.exit(code ?? 1));
  `;
  async function argv(withShrink) {
    const host = spawn(process.execPath, [...(withShrink ? ["--require", preload] : []), "-e", program], { windowsHide: true });
    let out = "";
    host.stdout.on("data", (chunk) => { out += chunk; });
    const [code] = await once(host, "exit");
    assert.equal(code, 0);
    return JSON.parse(out);
  }
  const served = await argv(true);
  for (const arg of museShrinkArgs()) assert.ok(served.includes(arg), arg);
  const terminal = await argv(false);
  assert.equal(terminal.some((arg) => String(arg).includes("context_compaction")), false);
});

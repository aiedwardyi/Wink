import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { findTool, mspCall, parseAgy, parseCodex, parseGrok, parseMuse, runTool, watchModels, winkModels } from "./model-watch.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const agy = JSON.parse(readFileSync(path.join(root, "test/fixtures/recorded/antigravity/models-1.6.0.json"), "utf8")).reply.stdout;
const museReply = JSON.parse(readFileSync(path.join(root, "test/fixtures/recorded/muse/model-list.json"), "utf8")).reply;
const dirs = [];
const tempDir = () => { const dir = mkdtempSync(path.join(tmpdir(), "model-watch-")); dirs.push(dir); return dir; };
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

const snapshot = JSON.parse(readFileSync(path.join(root, "test/fixtures/recorded/antigravity/wink-models-snapshot.json"), "utf8"));
snapshot["server/drivers/claude.ts"] = 'const STATIC_CLAUDE_MODELS = { options: [], effortLevels: ["low", "medium", "high", "xhigh", "max"] };';
// Pinned so these tests exercise the differ, not whatever Wink lists today.
const wink = winkModels((file) => snapshot[file] ?? assert.fail(`${file} not in the snapshot`));
const unlisted = (name) => Promise.reject(new Error(`${name} not in this fixture`));
const replay = (lists) => ({
  run: (name) => name in lists ? Promise.resolve(lists[name]) : unlisted(name),
  msp: (name) => name in lists ? Promise.resolve(lists[name]) : unlisted(name),
});
const ids = (models) => models.map((model) => model.id);
const withPath = (dir) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "path"));
  return { ...env, PATH: `${dir}${path.delimiter}${process.env.PATH ?? process.env.Path ?? ""}` };
};
const fakeTool = (name, source, folder = "bin") => {
  const dir = path.join(tempDir(), folder);
  mkdirSync(dir);
  const script = path.join(dir, `${name}.mjs`);
  writeFileSync(script, source);
  if (process.platform === "win32") writeFileSync(path.join(dir, `${name}.cmd`), `@"${process.execPath}" "${script}" %*\r\n`);
  else writeFileSync(path.join(dir, name), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  return dir;
};
const museHost = (closeAfterInitialize = false) => `
import { closeSync } from "node:fs";
let buffer = "";
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let end; (end = buffer.indexOf("\\n")) >= 0; buffer = buffer.slice(end + 1)) {
    const message = JSON.parse(buffer.slice(0, end));
    if (message.id === 1) { reply(1, {}); if (${closeAfterInitialize}) closeSync(0); }
    if (message.id === 2 && !${closeAfterInitialize}) reply(2, { models: [] });
  }
});
setInterval(() => {}, 1000);
`;
const grokMatching = () => `Available models:\n${[...wink.grok.offered.keys()].map((id) => `  - ${id}`).join("\n")}\n`;

describe("model watch", () => {
  it("compares Claude's latest families and every listed effort without retiring older Fable picks", async () => {
    const docs = (page) => page === "models/overview"
      ? "<tr>Claude API ID claude-fable-5-2 claude-opus-5-6 claude-sonnet-5-6 claude-haiku-5-5</tr>"
      : "<tr>Level Description Typical use case</tr><tr>max Maximum</tr><tr>xhigh Extended</tr><tr>high High</tr><tr>medium Balanced</tr><tr>low Efficient</tr>\n";
    const check = (read) => watchModels({ tools: { ...replay({}), docs: read }, wink: winkModels(), dir: tempDir() });
    const { report, summary } = await check(docs);
    assert.equal(report.engines.claude.listed, 4);
    assert.match(summary, /claude no drift/);
    const changed = await check((page) => docs(page).replace("opus-5-6", "opus-5-7").replace("low Efficient", "ultra Highest"));
    assert.deepEqual(ids(changed.report.engines.claude.modelNew), ["claude-opus-5-7"]);
    assert.deepEqual(ids(changed.report.engines.claude.modelGone), ["claude-opus-5-6"]);
    assert.deepEqual(changed.report.engines.claude.effortNew[0].efforts, ["ultra"]);
    assert.deepEqual(changed.report.engines.claude.effortGone[0].efforts, ["low"]);
    assert.equal((await check(() => "")).report.engines.claude.status, "skipped");
  });

  it("flags Flash, Argon and 3.1 Pro as gone models and Hydrogen XHigh as a new effort from agy 1.5.20", async () => {
    const dir = tempDir();
    const { report, summary } = await watchModels({ tools: replay({ agy }), wink, dir, now: new Date("2026-12-01T04:00:00Z") });
    const { modelGone, effortNew, effortGone } = report.engines.antigravity;
    for (const id of ["gemini-3.8-flash", "gemini-4-argon", "gemini-3.1-pro"]) assert.ok(ids(modelGone).includes(id), `${id} gone`);
    assert.ok(!ids(modelGone).some((id) => /^gemini-4-(carbon|neon|hydrogen)/.test(id)));
    assert.deepEqual(effortNew, [{ id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", efforts: ["xhigh"] }]);
    assert.deepEqual(effortGone, []);
    assert.equal(report.drift, true);
    assert.deepEqual(readdirSync(dir).sort(), ["drift-2026-12-01.json", "last.json"]);
    assert.match(summary, /antigravity modelGone \d+ modelNew \d+ effortNew 1/);
  });

  it("folds agy's per-effort rows into one model with its efforts", async () => {
    const rows = ["low", "medium", "high"].map((effort) => `gemini-5-test-${effort}\tGemini 5 Test (${effort})`).join("\n");
    const { report } = await watchModels({ tools: replay({ agy: `${agy}\n${rows}\n` }), wink, dir: tempDir() });
    const { modelNew } = report.engines.antigravity;
    assert.deepEqual(modelNew.filter((model) => model.id === "gemini-5-test"), [
      { id: "gemini-5-test", name: "Gemini 5 Test", efforts: ["low", "medium", "high"] },
    ]);
    assert.ok(!ids(modelNew).some((id) => /-(low|medium|high|xhigh)$/.test(id)));
  });

  it("never reports agy's Claude rows, orchestrator aliases or a retired agy model as new, and reports no Gemini drift on agy 1.6.0", async () => {
    const listed = `${agy}\nclaude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)\ngpt-oss-120b-medium\tGPT-OSS 120B (Medium)\n`;
    const { report } = await watchModels({ tools: replay({ agy: listed }), wink: winkModels(), dir: tempDir() });
    assert.deepEqual(report.engines.antigravity.modelGone, []);
    assert.deepEqual(report.engines.antigravity.modelNew, []);
    assert.deepEqual(report.engines.antigravity.effortGone, []);
    assert.deepEqual(report.engines.antigravity.effortNew, []);
    assert.equal(report.drift, false);
  });

  it("never reports a model another Wink list already knows as new", async () => {
    const { report } = await watchModels({ tools: replay({ grok: "Available models:\n  * grok-4.7 (default)\n  - grok-4.6\n  - grok-4.5\n" }), wink, dir: tempDir() });
    assert.equal(report.drift, false);
    assert.deepEqual(report.engines.grok.modelNew, []);
  });

  it("treats both Grok 5 ids as optional for each login", async () => {
    for (const id of ["", "grok-5-beta", "grok-5"]) {
      const grok = grokMatching() + (id ? "  - " + id + "\n" : "");
      const { report } = await watchModels({ tools: replay({ grok }), wink: winkModels(), dir: tempDir() });
      assert.deepEqual(report.engines.grok.modelGone, []);
      assert.deepEqual(report.engines.grok.modelNew, []);
    }
  });

  it("keeps a Codex id no Wink list knows as a new model", async () => {
    const level = (effort) => ({ effort });
    const codex = JSON.stringify({ models: [...wink.codex.offered.keys(), "gpt-5.6-luna"].map((slug) => ({ slug, display_name: slug, visibility: "list", upgrade: null, supported_reasoning_levels: ["low", "max"].map(level) })) });
    const { report } = await watchModels({ tools: replay({ codex }), wink, dir: tempDir() });
    assert.deepEqual(report.engines.codex.modelNew, [{ id: "gpt-5.6-luna", name: "gpt-5.6-luna", efforts: ["low", "max"] }]);
    assert.deepEqual(report.engines.codex.modelGone, []);
  });

  it("reports no drift and writes no drift file when the list matches", async () => {
    const dir = tempDir();
    const { report, summary } = await watchModels({ tools: replay({ grok: grokMatching() }), wink, dir });
    assert.deepEqual(report.engines.grok, { status: "checked", listed: wink.grok.offered.size, modelGone: [], modelNew: [], effortGone: [], effortNew: [] });
    assert.equal(report.drift, false);
    assert.deepEqual(readdirSync(dir), ["last.json"]);
    assert.match(summary, /grok no drift.*; no drift$/);
  });

  it("skips a tool that is not installed, and the run still succeeds", async () => {
    const empty = tempDir();
    await assert.rejects(runTool("agy", ["models"], { env: { PATH: empty } }), /agy not installed/);
    assert.equal(findTool("agy", { PATH: empty }), null);
    const { report, summary } = await watchModels({ tools: { run: (name, args) => runTool(name, args, { env: { PATH: empty } }), msp: () => Promise.reject(new Error("unused")) }, wink, dir: tempDir() });
    assert.deepEqual(report.engines.antigravity, { status: "skipped", why: "agy not installed" });
    assert.deepEqual(report.engines.claude.status, "not checked");
    assert.match(summary, /antigravity skipped: agy not installed/);
  });

  it("counts a Muse contributor id as listed when its model is", async () => {
    const { report } = await watchModels({ tools: replay({ muse: museReply }), wink, dir: tempDir() });
    assert.equal(report.engines.muse.status, "checked");
    assert.ok(!ids(report.engines.muse.modelGone).some((id) => id.endsWith("-contributor")));
    assert.ok(report.engines.muse.modelGone.length < wink.muse.offered.size);
  });

  it("marks a repeat of the same drift as unchanged", async () => {
    const dir = tempDir();
    await watchModels({ tools: replay({ agy }), wink, dir });
    const { report } = await watchModels({ tools: replay({ agy }), wink, dir });
    assert.equal(report.changed, false);
  });

  it("reads each tool's own names and every effort it offers", () => {
    assert.deepEqual(parseAgy(agy).find((model) => model.id === "gemini-4-neon"), { id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"] });
    assert.deepEqual(ids(parseGrok("Default model: grok-4.7\n\nAvailable models:\n  * grok-4.7 (default)\n  - grok-4.5\n")), ["grok-4.7", "grok-4.5"]);
    const ember = parseMuse(museReply).find((model) => model.id === "muse-ember-1.0");
    assert.deepEqual(ember.efforts, ["minimal", "low", "medium", "high", "xhigh", "max"]);
  });

  it("reads codex rows: hidden ones dropped, levels as efforts, an upgrade as superseded", () => {
    const row = (slug, extra) => ({ slug, display_name: slug.toUpperCase(), visibility: "list", upgrade: null, supported_reasoning_levels: [{ effort: "low" }, { effort: "max" }], ...extra });
    const stdout = JSON.stringify({ models: [row("a"), row("b", { visibility: "hide" }), row("c", { upgrade: { model: "a" }, supported_reasoning_levels: undefined }), row("d", { display_name: undefined })] });
    assert.deepEqual(parseCodex(stdout), [
      { id: "a", name: "A", efforts: ["low", "max"] },
      { id: "c", name: "C", efforts: [], supersededBy: "a" },
      { id: "d", name: "d", efforts: ["low", "max"] },
    ]);
  });

  it("reports a Codex effort that came or went on a model Wink already offers", async () => {
    const levels = ["low", "medium", "high", "max", "ultra"];
    const codex = JSON.stringify({ models: [...wink.codex.offered.keys()].map((slug) => ({ slug, display_name: slug, visibility: "list", upgrade: null, supported_reasoning_levels: levels.map((effort) => ({ effort })) })) });
    const { report } = await watchModels({ tools: replay({ codex }), wink, dir: tempDir() });
    const { effortGone, effortNew } = report.engines.codex;
    assert.deepEqual(new Set(effortGone.map((model) => model.id)), new Set(wink.codex.offered.keys()));
    assert.ok(effortGone.every((model) => model.efforts.join() === "xhigh"));
    assert.ok(effortNew.length === wink.codex.offered.size && effortNew.every((model) => model.efforts.join() === "ultra"));
  });

  it("reports a Muse effort that came or went on a model Wink already offers", async () => {
    const reply = structuredClone(museReply);
    const ember = reply.models.find((model) => model.modelId === "muse-ember-1.0");
    ember.variants = [...ember.variants.filter((effort) => effort !== "low"), "ultra"];
    const { report } = await watchModels({ tools: replay({ muse: reply }), wink, dir: tempDir() });
    assert.deepEqual(report.engines.muse.effortGone.filter((model) => model.id === "muse-ember-1.0").map((model) => `${model.id}:${model.efforts}`), ["muse-ember-1.0:low"]);
    assert.deepEqual(report.engines.muse.effortNew.filter((model) => model.id === "muse-ember-1.0").map((model) => `${model.id}:${model.efforts}`), ["muse-ember-1.0:ultra"]);
  });

  it("knows the Gemini Flash ids Wink replaced, so an older agy listing them reports no new model", async () => {
    for (const version of ["3.5", "3.6", "3.7"]) assert.ok(wink.antigravity.known(`gemini-${version}-flash`), version);
    const rows = ["high", "medium", "low"].map((effort) => `gemini-3.7-flash-${effort}\tGemini 3.7 Flash (${effort})`).join("\n");
    const { report } = await watchModels({ tools: replay({ agy: `${agy}\n${rows}\n` }), wink, dir: tempDir() });
    assert.ok(!ids(report.engines.antigravity.modelNew).includes("gemini-3.7-flash"));
  });

  it("settles an MSP call as skipped when the host closes its input", async () => {
    const dir = fakeTool("muse", museHost(true));
    await assert.rejects(mspCall("muse", "model/list", {}, { env: withPath(dir), timeoutMs: 2000 }), /^Error: muse/);
  });

  it("answers an MSP call once the host replies", async () => {
    const dir = fakeTool("muse", museHost());
    assert.deepEqual(await mspCall("muse", "model/list", {}, { env: withPath(dir), timeoutMs: 5000 }), { models: [] });
  });

  it("runs a .cmd tool installed under a folder with a space", { skip: process.platform !== "win32" }, async () => {
    const dir = fakeTool("agy", 'console.log("listed");', "npm global");
    assert.equal((await runTool("agy", ["models"], { env: withPath(dir) })).trim(), "listed");
  });

  it("stops a tool's own child processes when it times out", { skip: process.platform === "win32" }, async () => {
    const pidFile = path.join(tempDir(), "pid");
    const dir = fakeTool("agy", `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
setInterval(() => {}, 1000);
`);
    await assert.rejects(runTool("agy", ["models"], { env: withPath(dir), timeoutMs: 1500 }), /timed out/);
    const pid = Number(readFileSync(pidFile, "utf8"));
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let i = 0; i < 40 && alive(); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(alive(), false);
  });
});

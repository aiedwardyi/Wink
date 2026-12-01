import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { findTool, parseAgy, parseGrok, parseMuse, runTool, watchModels, winkModels } from "./model-watch.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const agy = JSON.parse(readFileSync(path.join(root, "test/fixtures/recorded/antigravity/models-1.5.20.json"), "utf8")).reply.stdout;
const museReply = JSON.parse(readFileSync(path.join(root, "test/fixtures/recorded/muse/model-list.json"), "utf8")).reply;
const dirs = [];
const tempDir = () => { const dir = mkdtempSync(path.join(tmpdir(), "model-watch-")); dirs.push(dir); return dir; };
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

const snapshot = JSON.parse(readFileSync(path.join(root, "test/fixtures/recorded/antigravity/wink-models-snapshot.json"), "utf8"));
// Pinned so these tests exercise the differ, not whatever Wink lists today.
const wink = winkModels((file) => snapshot[file] ?? assert.fail(`${file} not in the snapshot`));
const unlisted = (name) => Promise.reject(new Error(`${name} not in this fixture`));
const replay = (lists) => ({
  run: (name) => name in lists ? Promise.resolve(lists[name]) : unlisted(name),
  msp: (name) => name in lists ? Promise.resolve(lists[name]) : unlisted(name),
});
const ids = (models) => models.map((model) => model.id);
const grokMatching = () => `Available models:\n${[...wink.grok.offered.keys()].map((id) => `  - ${id}`).join("\n")}\n`;

describe("model watch", () => {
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
    const { report } = await watchModels({ tools: replay({ agy }), wink, dir: tempDir() });
    const { modelNew } = report.engines.antigravity;
    assert.deepEqual(modelNew.filter((model) => model.id.startsWith("claude-")), [
      { id: "claude-opus-5-5", name: "Claude Opus 5.5", efforts: ["low", "medium", "high"] },
      { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", efforts: ["low", "medium", "high"] },
    ]);
    assert.ok(!ids(modelNew).some((id) => /-(low|medium|high|xhigh)$/.test(id)));
  });

  it("never reports a model another Wink list already knows as new", async () => {
    const { report } = await watchModels({ tools: replay({ grok: "Available models:\n  * grok-4.7 (default)\n  - grok-4.6\n  - grok-4.5\n" }), wink, dir: tempDir() });
    assert.equal(report.drift, false);
    assert.deepEqual(report.engines.grok.modelNew, []);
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
    const ember = parseMuse(museReply).find((model) => model.id === "muse-ember-1.0");    assert.deepEqual(ember.efforts, ["minimal", "low", "medium", "high", "xhigh", "max"]);
  });
});

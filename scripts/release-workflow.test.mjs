import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const dirs = [];
afterEach(() => dirs.splice(0).forEach((dir) => {
  if (dirname(dir) !== tmpdir()) throw new Error("Temporary directory escaped the test root");
  rmSync(dir, { recursive: true, force: true });
}));

const workflow = () => parse(readFileSync(join(ROOT, ".github/workflows/release.yml"), "utf8"));

// GitHub's expression syntax is close enough to JS for these conditions
function value(expression, context) {
  const js = String(expression).replace(/^\$\{\{|\}\}$/g, "").trim()
    .replace(/\bcancelled\(\)/g, "false")
    .replace(/([^=!])==([^=])/g, "$1===$2")
    .replace(/!=([^=])/g, "!==$1");
  return runInNewContext(js, context);
}
const evaluate = (expression, context) => Boolean(value(expression, context));
const interpolate = (text, context) => String(text).replace(/\$\{\{([\s\S]*?)\}\}/g, (_, js) => String(value(js, context)));

function release(inputs, macResult = "success") {
  const { jobs } = workflow();
  // a prepare step that ends in exit 1 refuses the whole run
  const refused = jobs.prepare.steps.some((step) => step.if && evaluate(step.if, { inputs }) && /exit 1\s*$/.test(step.run ?? ""));
  if (refused) return { draft: false, published: false };
  const mac = jobs.mac.if && !evaluate(jobs.mac.if, { inputs }) ? "skipped" : macResult;
  const needs = { prepare: { result: "success" }, windows: { result: "success" }, mac: { result: mac } };
  const draft = evaluate(jobs.assemble.if, { inputs, needs });
  const step = jobs.assemble.steps.find((s) => s.name?.startsWith("Publish"));
  return { draft, published: draft && evaluate(step.if ?? "true", { inputs, needs }) };
}

describe("release.yml", () => {
  it("publishes Windows and Mac together", () => {
    expect(release({ mac: true, publish: true })).toEqual({ draft: true, published: true });
  });

  it.each(["failure", "cancelled"])("leaves no draft and publishes nothing when the Mac job ends in %s", (result) => {
    expect(release({ mac: true, publish: true }, result)).toEqual({ draft: false, published: false });
    expect(release({ mac: true, publish: false }, result)).toEqual({ draft: false, published: false });
  });

  it("does not treat a skipped Mac job as done when mac is on", () => {
    const needs = { prepare: { result: "success" }, windows: { result: "success" }, mac: { result: "skipped" } };
    expect(evaluate(workflow().jobs.assemble.if, { inputs: { mac: true, publish: true }, needs })).toBe(false);
  });

  it("refuses a Windows-only publish, which would 404 the README's Mac buttons", () => {
    expect(release({ mac: false, publish: true }).published).toBe(false);
  });

  it("still assembles a Windows-only draft", () => {
    expect(release({ mac: false, publish: false })).toEqual({ draft: true, published: false });
  });

  it("refuses a release whose stats schema the prod relay does not read, before any build", () => {
    const step = workflow().jobs.prepare.steps.find((s) => /node scripts\/check-stats-relay\.mjs/.test(s.run ?? ""));
    expect(step?.env?.WINK_STATS_URL).toBe("${{ vars.WINK_STATS_URL }}");
  });

  it("builds Mac by default", () => {
    expect(workflow().on.workflow_dispatch.inputs.mac.default).toBe(true);
  });
});

const sha512 = (bytes) => createHash("sha512").update(bytes).digest("base64");

function assets(files) {
  const dir = mkdtempSync(join(tmpdir(), "wink-release-"));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

function feed(entries, stale = false) {
  const hash = (bytes) => stale ? sha512("old") : sha512(bytes);
  const size = (bytes) => stale ? 3 : Buffer.byteLength(bytes);
  const [first] = Object.entries(entries);
  return [
    "version: 1.0.400",
    "files:",
    ...Object.entries(entries).flatMap(([url, bytes]) => [`  - url: ${url}`, `    sha512: ${hash(bytes)}`, `    size: ${size(bytes)}`]),
    `path: ${first[0]}`,
    `sha512: ${hash(first[1])}`,
    "releaseDate: '2026-11-30T00:00:00.000Z'",
    "",
  ].join("\n");
}

const MAC = {
  "Wink-1.0.400-arm64.zip": "stapled arm64 zip",
  "Wink-1.0.400-x64.zip": "stapled x64 zip",
  "Wink-1.0.400-arm64.dmg": "stapled arm64 dmg",
  "Wink-1.0.400-x64.dmg": "stapled x64 dmg",
};
const WINDOWS = { "Wink-1.0.400-setup.exe": "installer" };

describe("the draft's feed check", () => {
  const step = () => workflow().jobs.assemble.steps.find((s) => s.name?.startsWith("Verify"));
  const verify = (dir, mac) => {
    const script = step().run.match(/<<'EOF'\n([\s\S]*?)\nEOF/)[1];
    return spawnSync(process.execPath, ["--input-type=module", "-"], { windowsHide: true, cwd: dir, input: script, encoding: "utf8", env: { ...process.env, MAC: String(mac) } });
  };

  it("passes when every feed matches its bytes", () => {
    const dir = assets({ ...WINDOWS, ...MAC, "latest.yml": feed(WINDOWS), "latest-mac.yml": feed(MAC) });
    const run = verify(dir, true);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("ok Wink-1.0.400-x64.zip");
  });

  it("fails when mac is on and latest-mac.yml is missing", () => {
    const dir = assets({ ...WINDOWS, ...MAC, "latest.yml": feed(WINDOWS) });
    expect(verify(dir, true).status).not.toBe(0);
  });

  it("fails when latest-mac.yml has a stale hash", () => {
    const dir = assets({ ...WINDOWS, ...MAC, "latest.yml": feed(WINDOWS), "latest-mac.yml": feed(MAC, true) });
    const run = verify(dir, true);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("MISMATCH Wink-1.0.400-arm64.zip");
  });
});

describe("regenerate-mac-feed", () => {
  const regenerate = (dir) => spawnSync(process.execPath, [join(ROOT, "scripts/regenerate-mac-feed.mjs"), join(dir, "latest-mac.yml")], { windowsHide: true, encoding: "utf8" });

  it("rewrites every hash and size from the stapled bytes", () => {
    const dir = assets({ ...MAC, "latest-mac.yml": feed(MAC, true) });
    const run = regenerate(dir);
    expect(run.status, run.stderr).toBe(0);
    const out = parse(readFileSync(join(dir, "latest-mac.yml"), "utf8"));
    expect(out.files.map((f) => f.url)).toEqual(Object.keys(MAC));
    for (const file of out.files) {
      expect(file.sha512).toBe(sha512(MAC[file.url]));
      expect(file.size).toBe(Buffer.byteLength(MAC[file.url]));
    }
    expect(out.path).toBe("Wink-1.0.400-arm64.zip");
    expect(out.sha512).toBe(sha512(MAC["Wink-1.0.400-arm64.zip"]));
  });

  it("fails when a listed file is missing", () => {
    const { "Wink-1.0.400-x64.zip": _, ...rest } = MAC;
    const dir = assets({ ...rest, "latest-mac.yml": feed(MAC, true) });
    expect(regenerate(dir).status).not.toBe(0);
  });
});

// a stand-in for gh's release commands, state in GH_STATE
const GH_STUB = `
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { basename } from "node:path";
const state = existsSync(process.env.GH_STATE) ? JSON.parse(readFileSync(process.env.GH_STATE, "utf8")) : {};
const [, command, tag, ...rest] = process.argv.slice(2);
const flag = (name) => rest[rest.indexOf(name) + 1];
const release = state[tag];
if (command !== "create" && !release) { console.error("release not found"); process.exit(1); }
if (command === "create") state[tag] = { isDraft: rest.includes("--draft"), assets: {} };
if (command === "upload") release.assets[basename(rest[0])] = readFileSync(rest[0], "utf8");
if (command === "delete-asset") delete release.assets[rest[0]];
if (command === "edit" && rest.includes("--draft=false")) release.isDraft = false;
if (command === "view" && rest.includes("--jq")) {
  const names = Object.keys(release.assets);
  console.log({ ".isDraft": String(release.isDraft), ".assets[].name": names.join("\\n"), ".assets | length": names.length }[flag("--jq")]);
}
writeFileSync(process.env.GH_STATE, JSON.stringify(state));
`;

const GIT_BASH = "C:/Program Files/Git/bin/bash.exe";
const bash = process.platform === "win32" && existsSync(GIT_BASH) ? GIT_BASH : "bash";

describe("two release runs for the same version", () => {
  function run(inputs, files, root) {
    const job = workflow().jobs.assemble;
    const context = { inputs, needs: { prepare: { outputs: { version: "1.0.400", sha: "abc" } } }, secrets: { RELEASES_PAT: "token" } };
    const workspace = mkdtempSync(join(tmpdir(), "wink-release-"));
    dirs.push(workspace);
    mkdirSync(join(workspace, "assets"));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(workspace, "assets", name), text);
    const node = process.execPath.replaceAll("\\", "/");
    const stub = join(root, "gh.mjs").replaceAll("\\", "/");
    let failed = false;
    const steps = job.steps.filter((step) => step.run).map((step) => () => {
      if (failed || (step.if && !evaluate(step.if, context))) return;
      const env = Object.fromEntries(Object.entries(step.env ?? {}).map(([k, v]) => [k, interpolate(v, context)]));
      const script = `gh() { "${node}" "${stub}" "$@"; }\n${step.run}`;
      const out = spawnSync(bash, ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], { windowsHide: true, cwd: workspace, encoding: "utf8", env: { ...process.env, ...env, GH_STATE: join(root, "state.json") } });
      if (out.status !== 0) failed = true;
    });
    const draftStep = job.steps.filter((step) => step.run).findIndex((step) => step.name?.startsWith("Create or update"));
    return { lock: job.concurrency && interpolate(job.concurrency.group, context), steps, draftStep };
  }

  it("never publishes a release the other run stripped of its Mac files", () => {
    const root = mkdtempSync(join(tmpdir(), "wink-release-"));
    dirs.push(root);
    writeFileSync(join(root, "gh.mjs"), GH_STUB);
    const combined = run({ mac: true, publish: true }, { ...WINDOWS, ...MAC, "latest.yml": feed(WINDOWS), "latest-mac.yml": feed(MAC) }, root);
    const windowsOnly = run({ mac: false, publish: false }, { ...WINDOWS, "latest.yml": feed(WINDOWS) }, root);
    if (combined.lock && combined.lock === windowsOnly.lock) {
      expect(workflow().jobs.assemble.concurrency["cancel-in-progress"]).toBe(false);
      // the combined run holds the lock first, so the Windows-only run starts after it publishes
      [...combined.steps, ...windowsOnly.steps].forEach((step) => step());
    } else {
      // the gate's replay: combined assembles, Windows-only updates the draft, combined publishes
      combined.steps.slice(0, combined.draftStep + 1).forEach((step) => step());
      windowsOnly.steps.forEach((step) => step());
      combined.steps.slice(combined.draftStep + 1).forEach((step) => step());
    }
    const release = JSON.parse(readFileSync(join(root, "state.json"), "utf8"))["v1.0.400"];
    expect(release.isDraft).toBe(false);
    expect(Object.keys(release.assets).sort()).toEqual([
      "Orbit-setup.exe", "Wink-1.0.400-arm64.dmg", "Wink-1.0.400-arm64.zip", "Wink-1.0.400-setup.exe", "Wink-1.0.400-x64.dmg",
      "Wink-1.0.400-x64.zip", "Wink-intel.dmg", "Wink-setup.exe", "Wink.dmg", "latest-mac.yml", "latest.yml",
    ]);
  });
});

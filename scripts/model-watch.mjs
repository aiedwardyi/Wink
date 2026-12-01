import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { parseSource, readSource, walk } from "./repo-check.mjs";

const LIST_TIMEOUT_MS = 60_000;
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
export const WATCH_DIR = path.join(homedir(), ".orbit", "model-watch");

// Everything Wink offers per engine: driver catalogs, picker rows and background job models.
export const WINK_SOURCES = {
  antigravity: [
    ["server/drivers/antigravity.ts", "STATIC_ANTIGRAVITY_MODELS"],
    ["server/drivers/rate-limits.ts", "AGY_TEXT_MODEL"],
    ["server/dream-judge.ts", "DREAM_GEMINI"],
    ["server/gemini-key-mode.ts", "GEMINI_KEY_MODEL"],
  ],
  codex: [
    ["server/drivers/codex-catalog.ts", "STATIC_CODEX_MODELS"],
    ["src/lib/cross-model-picker.ts", "MODELS", "codex"],
  ],
  grok: [
    ["server/drivers/acp/grok.ts", "STATIC_GROK_MODELS"],
    ["server/drivers/acp/grok.ts", "GROK_TEXT_MODEL"],
    ["src/lib/cross-model-picker.ts", "MODELS", "grokAgent"],
  ],
  muse: [
    ["server/drivers/msp/muse.ts", "MSP_MUSE_MODELS"],
    ["server/drivers/acp/muse.ts", "STATIC_MUSE_MODELS"],
    ["server/usage-refresh.ts", "MUSE_CHECK_MODEL"],
    ["server/usage-refresh.ts", "MUSE_CHECK_CONTRIBUTOR_MODEL"],
    ["src/lib/cross-model-picker.ts", "MODELS", "museAgent"],
  ],
};
const DRIVER_KINDS = { antigravity: "antigravityAgent", codex: "codex", grok: "grokAgent", muse: "museAgent" };
// Muse lists Spark once; Wink's "-contributor" id is the same model run in contributor mode.
const LISTED_AS = { muse: (id) => id.replace(/-contributor$/, "") };

class Skip extends Error {}

const nameOf = (node) => node.name && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) ? node.name.text : undefined;
const isText = (node) => ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
const unwrap = (node) => ts.isAsExpression(node) || ts.isSatisfiesExpression(node) ? unwrap(node.expression) : node;

function strings(node) {
  const out = [];
  walk(node, (child) => { if (isText(child)) out.push(child.text); });
  return out;
}

function initializer(file, text, name) {
  let found;
  walk(parseSource(file, text), (node) => { if (!found && ts.isVariableDeclaration(node) && nameOf(node) === name) found = node.initializer; });
  if (!found) throw new Error(`${file}: ${name} not found; point WINK_SOURCES in scripts/model-watch.mjs at where Wink lists these models now`);
  return unwrap(found);
}

/** Models one declaration names: a string id, a catalog's options and default, or the array under one key. */
export function sourceModels(file, text, name, key) {
  const init = initializer(file, text, name);
  if (isText(init)) return [{ id: init.text }];
  const models = [];
  walk(init, (node) => {
    if (key) {
      if (ts.isPropertyAssignment(node) && nameOf(node) === key) models.push(...strings(node.initializer).map((id) => ({ id })));
      return;
    }
    if (ts.isPropertyAssignment(node) && nameOf(node) === "default" && isText(node.initializer)) models.push({ id: node.initializer.text });
    if (!ts.isObjectLiteralExpression(node)) return;
    const props = Object.fromEntries(node.properties.filter((p) => ts.isPropertyAssignment(p) && isText(p.initializer)).map((p) => [nameOf(p), p.initializer.text]));
    if (props.id) models.push({ id: props.id, label: props.label });
  });
  return models;
}

/** Per engine: ids Wink offers, and ids it knowingly moved off (replaced or retired), which never count as new. */
export function winkModels(read = readSource) {
  const replaced = [];
  walk(parseSource("shared/replaced-models.ts", read("shared/replaced-models.ts")), (node) => {
    if (!ts.isObjectLiteralExpression(node)) return;
    const props = Object.fromEntries(node.properties.filter((p) => ts.isPropertyAssignment(p) && isText(p.initializer)).map((p) => [nameOf(p), p.initializer.text]));
    if (props.engine && props.from) replaced.push(props);
  });
  const retired = strings(initializer("shared/model-selection.ts", read("shared/model-selection.ts"), "RETIRED_PICKER_MODEL_IDS"));
  return Object.fromEntries(Object.entries(WINK_SOURCES).map(([engine, sources]) => {
    const offered = new Map();
    for (const [file, name, key] of sources) {
      for (const model of sourceModels(file, read(file), name, key)) if (!offered.get(model.id)) offered.set(model.id, model.label ?? "");
    }
    const moved = replaced.filter((row) => row.engine === DRIVER_KINDS[engine]).map((row) => row.from);
    return [engine, { offered, listedAs: LISTED_AS[engine] ?? ((id) => id), known: (id) => moved.includes(id) || retired.some((r) => id === r || id.startsWith(`${r}-`)) }];
  }));
}

const effortOrder = (efforts) => [...new Set(efforts.map((e) => e.toLowerCase()))].sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b));

/** agy models: "id<TAB>label" rows; the effort rides in the label, so a model's efforts are its sibling rows. */
export function parseAgy(stdout) {
  const rows = stdout.split(/\r?\n/).map((line) => line.split("\t")).filter((cols) => cols.length >= 2 && cols[0].trim())
    .map(([id, label]) => {
      const tier = /^(.*) \(([^)]+)\)$/.exec(label.trim());
      const effort = tier && EFFORTS.includes(tier[2].toLowerCase()) ? tier[2] : null;
      return { id: id.trim(), name: label.trim(), base: effort ? tier[1] : label.trim(), effort };
    });
  return rows.map(({ id, name, base }) => ({ id, name, efforts: effortOrder(rows.filter((row) => row.base === base && row.effort).map((row) => row.effort)) }));
}

/** codex debug models: hidden rows are not offered; a row with an upgrade is one the lab itself points away from. */
export function parseCodex(stdout) {
  return JSON.parse(stdout).models.filter((m) => m.visibility !== "hide").map((m) => {
    const model = { id: m.slug, name: m.display_name ?? m.slug, efforts: (m.supported_reasoning_levels ?? []).map((level) => level.effort) };
    if (m.upgrade) model.supersededBy = m.upgrade.model;
    return model;
  });
}

/** grok models: ids only, listed under "Available models:". */
export function parseGrok(stdout) {
  const list = stdout.split(/Available models:/i)[1] ?? "";
  return [...list.matchAll(/^\s*[*-]\s+(\S+)/gm)].map(([, id]) => ({ id, name: id, efforts: [] }));
}

/** MSP model/list reply. */
export function parseMuse(reply) {
  return (reply?.models ?? []).map((m) => ({
    id: m.modelId,
    name: m.displayLabel ?? m.modelId,
    efforts: m.variants?.length ? m.variants : (m.reasoningEffortVariants ?? []).map((variant) => variant.tier),
  }));
}

export function findTool(name, env = process.env) {
  const exts = process.platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const file = path.join(dir, name + ext.toLowerCase());
      if (existsSync(file)) return file;
    }
  }
  return null;
}

function spawnTool(name, args, env) {
  const file = findTool(name, env);
  if (!file) throw new Skip(`${name} not installed`);
  const options = { cwd: tmpdir(), env: { ...env }, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] };
  // A .cmd shim (npm codex, the muse launcher) only starts through cmd.exe.
  return /\.(cmd|bat)$/i.test(file)
    ? spawn(env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${file}" ${args.join(" ")}`], { ...options, windowsVerbatimArguments: true })
    : spawn(file, args, options);
}

function stopTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  else child.kill("SIGKILL");
}

/** Runs one list command; never answers a prompt, so a tool that wants a sign-in times out into a skip. */
export function runTool(name, args, { env = process.env, timeoutMs = LIST_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawnTool(name, args, env); } catch (error) { reject(error); return; }
    let stdout = "";
    let stderr = "";
    child.stdin.end();
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => { stopTree(child); reject(new Skip(`${name} ${args.join(" ")} timed out after ${timeoutMs / 1000} s`)); }, timeoutMs);
    child.on("error", (error) => { clearTimeout(timer); reject(new Skip(`${name}: ${error.message}`)); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Skip(`${name} ${args.join(" ")} exited ${code}: ${(stderr.trim() || stdout.trim()).split(/\r?\n/).at(-1) ?? ""}`));
    });
  });
}

/** One MSP call over \`muse serve\`: initialize, then the method, then the host is stopped. */
export function mspCall(name, method, params, { env = process.env, timeoutMs = LIST_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawnTool(name, ["serve"], env); } catch (error) { reject(error); return; }
    let buffer = "";
    let stderr = "";
    const finish = (fn) => { clearTimeout(timer); stopTree(child); fn(); };
    const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    const timer = setTimeout(() => finish(() => reject(new Skip(`${name} serve ${method} timed out after ${timeoutMs / 1000} s`))), timeoutMs);
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => finish(() => reject(new Skip(`${name}: ${error.message}`))));
    child.on("close", (code) => finish(() => reject(new Skip(`${name} serve exited ${code}: ${stderr.trim().split(/\r?\n/).at(-1) ?? ""}`))));
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.error && (message.id === 1 || message.id === 2)) finish(() => reject(new Skip(`${name} ${message.id === 1 ? "initialize" : method}: ${message.error.message}`)));
        else if (message.id === 1) { send({ method: "initialized", params: {} }); send({ id: 2, method, params }); }
        else if (message.id === 2) finish(() => resolve(message.result));
      }
    });
    send({ id: 1, method: "initialize", params: { protocolVersion: 1, clientInfo: { name: "orbit", version: "1.0.0" }, capabilities: { userInputDialogs: false } } });
  });
}

// Auto-update and sign-in are switched off: a list check must not change the install or start a login.
export const LISTERS = {
  antigravity: async (tools) => parseAgy(await tools.run("agy", ["models"], { AGY_CLI_DISABLE_AUTO_UPDATE: "true" })),
  codex: async (tools) => parseCodex(await tools.run("codex", ["debug", "models"])),
  grok: async (tools) => parseGrok(await tools.run("grok", ["models"])),
  muse: async (tools) => parseMuse(await tools.msp("muse", "model/list", {}, { MUSE_NO_AUTO_UPDATE: "1", MUSE_LOGIN: "0" })),
};

export function realTools(env = process.env) {
  return {
    run: (name, args, extra = {}) => runTool(name, args, { env: { ...env, ...extra } }),
    msp: (name, method, params, extra = {}) => mspCall(name, method, params, { env: { ...env, ...extra } }),
  };
}

export function diffModels(listed, wink) {
  const ids = new Set(listed.map((model) => model.id));
  return {
    gone: [...wink.offered].filter(([id]) => !ids.has(id) && !ids.has(wink.listedAs(id))).map(([id, label]) => (label ? { id, label } : { id })),
    new: listed.filter((model) => !wink.offered.has(model.id) && !wink.known(model.id) && !model.supersededBy),
  };
}

async function checkEngine(engine, tools, wink) {
  try {
    const listed = await LISTERS[engine](tools);
    if (!listed.length) return { status: "skipped", why: "listed no models" };
    return { status: "checked", listed: listed.length, ...diffModels(listed, wink[engine]) };
  } catch (error) {
    if (error instanceof Skip) return { status: "skipped", why: error.message };
    return { status: "skipped", why: `${engine} list unreadable: ${error.message}` };
  }
}

const drifted = (result) => result.status === "checked" && (result.gone.length > 0 || result.new.length > 0);
const driftOf = (engines) => JSON.stringify(Object.entries(engines ?? {}).filter(([, r]) => drifted(r)).map(([e, r]) => [e, r.gone.map((m) => m.id), r.new.map((m) => m.id)]));

export function summaryLine(report, driftFile) {
  const parts = Object.entries(report.engines).map(([engine, r]) => {
    if (r.status === "not checked") return `${engine} not checked`;
    if (r.status === "skipped") return `${engine} skipped: ${r.why}`;
    return drifted(r) ? `${engine} ${r.gone.length} gone ${r.new.length} new` : `${engine} no drift`;
  });
  const tail = !report.drift ? "no drift" : `drift${report.changed ? " (changed since last run)" : ""} in ${driftFile}`;
  return `model watch: ${parts.join(", ")}; ${tail}`;
}

export async function watchModels({ tools = realTools(), wink = winkModels(), dir = WATCH_DIR, now = new Date() } = {}) {
  const engines = {};
  await Promise.all(Object.keys(LISTERS).map(async (engine) => { engines[engine] = await checkEngine(engine, tools, wink); }));
  engines.claude = { status: "not checked", why: "claude has no model list command that runs on the existing sign-in" };
  let previous = null;
  try { previous = JSON.parse(readFileSync(path.join(dir, "last.json"), "utf8")); } catch {}
  const ordered = Object.fromEntries([...Object.keys(LISTERS), "claude"].map((engine) => [engine, engines[engine]]));
  const drift = Object.values(ordered).some(drifted);
  const report = { checkedAt: now.toISOString(), drift, changed: driftOf(ordered) !== driftOf(previous?.engines), engines: ordered };
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "last.json"), `${JSON.stringify(report, null, 2)}\n`);
  const driftFile = path.join(dir, `drift-${now.toISOString().slice(0, 10)}.json`);
  if (drift) writeFileSync(driftFile, `${JSON.stringify(report, null, 2)}\n`);
  return { report, summary: summaryLine(report, driftFile) };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  watchModels().then(({ summary }) => console.log(summary), (error) => {
    console.error(error.stack ?? error.message);
    process.exitCode = 1;
  });
}

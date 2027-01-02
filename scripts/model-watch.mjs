import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { parseSource, readSource, walk } from "./repo-check.mjs";
import { get, pageText } from "./model-index/lib.mjs";

const LIST_TIMEOUT_MS = 60_000;
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const WATCH_DIR = path.join(homedir(), ".orbit", "model-watch");

// Everything Wink offers per engine: driver catalogs, picker rows and background job models.
const WINK_SOURCES = {
  antigravity: [
    ["server/drivers/antigravity.ts", "STATIC_ANTIGRAVITY_MODELS"],
    ["server/drivers/rate-limits.ts", "AGY_TEXT_MODEL"],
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
    ["src/lib/cross-model-picker.ts", "MODELS", "museAgent"],
  ],
  claude: [
    ["src/lib/cross-model-picker.ts", "MODELS", "claudeAgent"],
    ["server/drivers/claude.ts", "STATIC_CLAUDE_MODELS"],
  ],
};
// Efforts Wink offers on every model of an engine: [file, declaration] or [file, null, property].
const WINK_EFFORTS = {
  codex: ["server/drivers/codex.ts", null, "effortLevels"],
  muse: ["server/drivers/msp/muse.ts", "MSP_MUSE_EFFORT_LEVELS"],
  claude: ["server/drivers/claude.ts", null, "effortLevels"],
};
// Lists that name a model without offering it; with the effort defaults and the Model Index they make a model known.
const KNOWN_SOURCES = { antigravity: [["server/drivers/terminal-proxy.ts", "WORKER_GEMINI_FAMILIES"]] };
const INDEX_ENGINES = { google: "antigravity", openai: "codex", xai: "grok", meta: "muse", anthropic: "claude" };
const DRIVER_KINDS = { antigravity: "antigravityAgent", codex: "codex", grok: "grokAgent", muse: "museAgent", claude: "claudeAgent" };
// agy ids carry the effort ("gemini-4-hydrogen-xhigh"); the other tools list efforts per model.
const EFFORT_IN_ID = new Set(["antigravity"]);
const EFFORT_SUFFIX = new RegExp(`-(${EFFORTS.join("|")})$`);
const KINDS = ["modelGone", "modelNew", "effortGone", "effortNew"];
// Muse lists Spark once; Wink's "-contributor" id is the same model run in contributor mode.
const LISTED_AS = { muse: (id) => id.replace(/-contributor$/, "") };
// Wink offers Claude through its own Claude engine, not through agy, and drops internal orchestrator aliases.
const SKIPPED = { antigravity: (id) => id.startsWith("claude-") || /^gemini-pro-orchestrator\b/.test(id) };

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

function offeredEfforts(read, [file, name, key]) {
  const text = read(file);
  let init;
  if (name) init = initializer(file, text, name);
  else walk(parseSource(file, text), (node) => { if (!init && ts.isPropertyAssignment(node) && nameOf(node) === key) init = node.initializer; });
  // Codex now references shared levels. Older catalog snapshots list them inline.
  if (init && ts.isIdentifier(init)) {
    const shared = "shared/model-effort.ts";
    init = initializer(shared, read(shared), init.text);
  }
  const efforts = init ? strings(init) : [];
  if (!efforts.length) throw new Error(`${file}: no efforts found in ${name ?? key}; point WINK_EFFORTS in scripts/model-watch.mjs at where Wink lists them now`);
  return efforts;
}

/** A declaration whose ids are built by code, not spelled out, run as written. */
function evaluate(file, text, name) {
  const { outputText } = ts.transpileModule(`const value = ${initializer(file, text, name).getText()};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } });
  return new Function(`${outputText}\nreturn value;`)();
}

/** Models one declaration names: a string id, a catalog's options and default, or the array under one key. */
function sourceModels(file, text, name, key) {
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

const effortOrder = (efforts) => [...new Set(efforts.map((e) => e.toLowerCase()))].sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b));
const baseName = (label = "") => label.replace(new RegExp(` \\((${EFFORTS.join("|")})\\)$`, "i"), "");

/** One row per base model, its efforts folded in; split reads the effort off the id. */
function groupModels(models, split) {
  const out = new Map();
  for (const { label, ...model } of models) {
    const effort = split ? EFFORT_SUFFIX.exec(model.id)?.[1] : undefined;
    const id = effort ? model.id.slice(0, -effort.length - 1) : model.id;
    const row = out.get(id) ?? { ...model, id, name: "", efforts: [] };
    row.name ||= baseName(model.name ?? label);
    row.efforts = effortOrder([...row.efforts, ...(effort ? [effort] : model.efforts ?? [])]);
    out.set(id, row);
  }
  return out;
}

/** Per engine: base models Wink offers, and whether any Wink list knows a base, so it never counts as new. */
export function winkModels(read = readSource) {
  const replaced = [];
  walk(parseSource("shared/replaced-models.ts", read("shared/replaced-models.ts")), (node) => {
    if (!ts.isObjectLiteralExpression(node)) return;
    const props = Object.fromEntries(node.properties.filter((p) => ts.isPropertyAssignment(p) && isText(p.initializer)).map((p) => [nameOf(p), p.initializer.text]));
    if (props.engine && props.from) replaced.push(props);
  });
  replaced.push(...evaluate("shared/model-selection.ts", read("shared/model-selection.ts"), "RETIRED_GEMINI_FLASH_IDS").map(([from]) => ({ engine: DRIVER_KINDS.antigravity, from })));
  const retired = strings(initializer("shared/model-selection.ts", read("shared/model-selection.ts"), "RETIRED_PICKER_MODEL_IDS"));
  const effortDefaults = strings(initializer("shared/model-effort.ts", read("shared/model-effort.ts"), "DEFAULTS"));
  const index = Object.entries(JSON.parse(read("shared/model-index-sources/models.json")));
  const models = (sources) => sources.flatMap(([file, name, key]) => sourceModels(file, read(file), name, key));
  return Object.fromEntries(Object.entries(WINK_SOURCES).map(([engine, sources]) => {
    const split = EFFORT_IN_ID.has(engine);
    const kind = DRIVER_KINDS[engine];
    const named = [
      ...models(KNOWN_SOURCES[engine] ?? []).map((model) => model.id),
      ...effortDefaults.filter((key) => key.startsWith(`${kind}:`)).map((key) => key.slice(kind.length + 1)),
      ...index.filter(([, meta]) => INDEX_ENGINES[meta.provider] === engine).map(([id]) => id),
      ...replaced.filter((row) => row.engine === kind).map((row) => row.from),
    ];
    const known = new Set(groupModels(named.map((id) => ({ id })), split).keys());
    const levels = WINK_EFFORTS[engine] ? offeredEfforts(read, WINK_EFFORTS[engine]) : [];
    const offered = groupModels(models(sources), split);
    // Grok 5 appears only where the login lists it, so its absence is expected.
    if (engine === "grok") {
      offered.delete("grok-5");
      known.add("grok-5-beta");
    }
    // Anthropic's latest-model table lists only the first version of each family in the frontier-first picker.
    if (engine === "claude") {
      const families = new Set();
      for (const id of offered.keys()) {
        const family = id.replace(/-\d+(-\d+)*$/, "");
        if (families.has(family)) offered.delete(id);
        families.add(family);
      }
    }
    for (const model of offered.values()) model.efforts = effortOrder([...model.efforts, ...levels]);
    return [engine, {
      offered,
      listedAs: LISTED_AS[engine] ?? ((id) => id),
      known: (id) => known.has(id) || Boolean(SKIPPED[engine]?.(id)) || retired.some((r) => id === r || id.startsWith(`${r}-`)),
    }];
  }));
}

/** agy models: "id<TAB>label" rows, one per effort. */
export function parseAgy(stdout) {
  const rows = stdout.split(/\r?\n/).map((line) => line.split("\t")).filter((cols) => cols.length >= 2 && cols[0].trim())
    .map(([id, label]) => ({ id: id.trim(), name: label.trim() }));
  return [...groupModels(rows, true).values()];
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
  const options = { cwd: tmpdir(), env: { ...env }, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" };
  // A .cmd shim (npm codex, the muse launcher) only starts through cmd.exe.
  return /\.(cmd|bat)$/i.test(file)
    ? spawn(env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `""${file}" ${args.join(" ")}"`], { ...options, windowsVerbatimArguments: true })
    : spawn(file, args, options);
}

function stopTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  else try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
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
    let settled = false;
    const finish = (fn) => { if (settled) return; settled = true; clearTimeout(timer); stopTree(child); fn(); };
    const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    const timer = setTimeout(() => finish(() => reject(new Skip(`${name} serve ${method} timed out after ${timeoutMs / 1000} s`))), timeoutMs);
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => finish(() => reject(new Skip(`${name}: ${error.message}`))));
    child.stdin.on("error", (error) => finish(() => reject(new Skip(`${name}: ${error.message}`))));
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

async function listClaude(tools) {
  const overview = pageText(await tools.docs("models/overview"));
  const ids = overview.match(/^ *Claude API ID ((?:claude-[\w-]+ *)+)$/m)?.[1].trim().split(/ +/);
  const table = pageText(await tools.docs("build-with-claude/effort")).match(/Level Description Typical use case *\n([\s\S]+?)\n *\n/);
  const efforts = effortOrder([...(table?.[1] ?? "").matchAll(/^ *([a-z]+) /gm)].map((match) => match[1]));
  if (!ids?.length || !efforts.length) throw new Skip("Claude model or effort table unreadable");
  return ids.map((id) => ({ id, name: id.replace(/-(\d+)-(\d+)$/, " $1.$2").replaceAll("-", " ").replace(/\b[a-z]/g, (c) => c.toUpperCase()), efforts }));
}

// Auto-update and sign-in are switched off: a list check must not change the install or start a login.
const LISTERS = {
  antigravity: async (tools) => parseAgy(await tools.run("agy", ["models"], { AGY_CLI_DISABLE_AUTO_UPDATE: "true" })),
  codex: async (tools) => parseCodex(await tools.run("codex", ["debug", "models"])),
  grok: async (tools) => parseGrok(await tools.run("grok", ["models"])),
  muse: async (tools) => parseMuse(await tools.msp("muse", "model/list", {}, { MUSE_NO_AUTO_UPDATE: "1", MUSE_LOGIN: "0" })),
  claude: listClaude,
};

function realTools(env = process.env) {
  return {
    docs: async (page) => (await get(`https://platform.claude.com/docs/en/${page}`)).text,
    run: (name, args, extra = {}) => runTool(name, args, { env: { ...env, ...extra } }),
    msp: (name, method, params, extra = {}) => mspCall(name, method, params, { env: { ...env, ...extra } }),
  };
}

function diffModels(listed, wink) {
  const tool = new Map(listed.map((model) => [model.id, model]));
  const out = Object.fromEntries(KINDS.map((kind) => [kind, []]));
  const missing = (from, to) => from.efforts.filter((effort) => !to.efforts.includes(effort));
  for (const [id, model] of wink.offered) {
    const match = tool.get(id) ?? tool.get(wink.listedAs(id));
    if (!match) out.modelGone.push(model);
    else if (model.efforts.length && match.efforts.length && missing(model, match).length) out.effortGone.push({ ...model, efforts: missing(model, match) });
  }
  for (const model of listed) {
    const offered = wink.offered.get(model.id);
    if (!offered && !wink.known(model.id) && !model.supersededBy) out.modelNew.push(model);
    else if (offered?.efforts.length && missing(model, offered).length) out.effortNew.push({ id: model.id, name: model.name, efforts: missing(model, offered) });
  }
  return out;
}

async function checkEngine(engine, tools, wink) {
  if (engine === "claude" && !tools.docs) return { status: "not checked", why: "Claude docs unavailable" };
  try {
    const listed = await LISTERS[engine](tools);
    if (!listed.length) return { status: "skipped", why: "listed no models" };
    return { status: "checked", listed: listed.length, ...diffModels(listed, wink[engine]) };
  } catch (error) {
    if (error instanceof Skip) return { status: "skipped", why: error.message };
    return { status: "skipped", why: `${engine} list unreadable: ${error.message}` };
  }
}

const drifted = (result) => result.status === "checked" && KINDS.some((kind) => result[kind]?.length > 0);
const driftOf = (engines) => JSON.stringify(Object.entries(engines ?? {}).filter(([, r]) => drifted(r)).map(([e, r]) => [e, ...KINDS.map((kind) => r[kind].map((m) => `${m.id}:${m.efforts.join("/")}`))]));

function summaryLine(report, driftFile) {
  const parts = Object.entries(report.engines).map(([engine, r]) => {
    if (r.status === "not checked") return `${engine} not checked`;
    if (r.status === "skipped") return `${engine} skipped: ${r.why}`;
    return drifted(r) ? `${engine} ${KINDS.filter((kind) => r[kind].length).map((kind) => `${kind} ${r[kind].length}`).join(" ")}` : `${engine} no drift`;
  });
  const tail = !report.drift ? "no drift" : `drift${report.changed ? " (changed since last run)" : ""} in ${driftFile}`;
  return `model watch: ${parts.join(", ")}; ${tail}`;
}

export async function watchModels({ tools = realTools(), wink = winkModels(), dir = WATCH_DIR, now = new Date() } = {}) {
  const engines = {};
  await Promise.all(Object.keys(LISTERS).map(async (engine) => { engines[engine] = await checkEngine(engine, tools, wink); }));
  let previous = null;
  try { previous = JSON.parse(readFileSync(path.join(dir, "last.json"), "utf8")); } catch {}
  const ordered = Object.fromEntries(Object.keys(LISTERS).map((engine) => [engine, engines[engine]]));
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

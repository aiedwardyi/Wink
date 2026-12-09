import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { log, median, quantile, readJson, writeJson } from "./lib.mjs";
import { attribute, frameLabel, isApp, readTrace, sourceMaps, top, withParents } from "./trace.mjs";

const INPUT = new Set(["pointerdown", "pointerup", "mousedown", "mouseup", "click", "keydown", "keyup", "keypress", "beforeinput", "input"]);
const LONG = 50_000;
const kindOf = (label) => (label === "typing" ? "T3 typing (per key)" : label.split(":")[0]);

// Interactions inside one mark window, from the trace's EventTiming (every event, not just the >= 16 ms the observer sees).
function interactions(timings, from, to) {
  const groups = new Map();
  for (const row of timings) {
    if (row.start < from || row.start >= to || !INPUT.has(row.type)) continue;
    const key = row.interactionId || `solo:${row.start}`;
    const ms = (row.end - row.start) / 1000;
    const group = groups.get(key) ?? { start: row.start, ms: 0, types: [] };
    group.ms = Math.max(group.ms, ms);
    group.types.push(row.type);
    groups.set(key, group);
  }
  return [...groups.values()].filter((group) => group.types.some((type) => type === "pointerdown" || type === "keydown" || type === "click")).sort((a, b) => a.start - b.start);
}

export async function analyzeRun(dir, { ui, root }) {
  const meta = readJson(join(dir, "run.json"));
  const map = sourceMaps(ui, root);
  const label = (frame) => frameLabel(frame, frame.url?.includes("/assets/") ? map(frame.url, frame.lineNumber, frame.columnNumber) : null, root);
  const samples = [];
  const longTasks = [];
  const browserTasks = [];
  const appBlocked = new Map();
  const libBlocked = new Map();
  const selfBlocked = new Map();
  const phaseBlocked = new Map();
  const taskKinds = {};
  const add = (into, from) => { for (const [key, ms] of from) into.set(key, (into.get(key) ?? 0) + ms); };
  const mainProfile = existsSync(join(dir, "main.cpuprofile")) ? withParents(profileOf(readJson(join(dir, "main.cpuprofile")))) : null;
  const unmarked = [];
  for (const name of ["trace-a.json", "trace-b.json"]) {
    const file = join(dir, name);
    if (!existsSync(file)) continue;
    const trace = await readTrace(file);
    const marks = trace.marks;
    const ours = trace.profiles.filter((candidate) => candidate.pid === trace.renderer.pid);
    const profile = withParents(ours.find((candidate) => candidate.tid === trace.renderer.tid) ?? ours.sort((a, b) => b.samples.length - a.samples.length)[0]);
    const isEnd = (label) => label.endsWith(":end");
    const isSkipped = (label) => /^(idle|untimed)/.test(label) || isEnd(label);
    // Action spans run from each mark to its end mark, so interactions that
    // start after the action (settle gaps, a trailing pane close) never fold
    // into it. Traces without end marks fall back to the next mark.
    const spans = [];
    marks.forEach((mark, n) => {
      if (isSkipped(mark.label)) return;
      const next = marks[n + 1];
      spans.push({ mark, from: mark.ts, to: next && next.label === `${mark.label}:end` ? next.ts : (next?.ts ?? Infinity) });
    });
    const starts = marks.filter((mark) => !isEnd(mark.label));
    const windowOf = (ts) => { let found = null; for (const mark of starts) { if (mark.ts <= ts) found = mark; else break; } return found?.label ?? "(before marks)"; };
    for (const span of spans) {
      for (const group of interactions(trace.timings, span.from, span.to)) samples.push({ action: span.mark.label, kind: kindOf(span.mark.label), ms: Math.round(group.ms * 10) / 10, types: [...new Set(group.types)].join(",") });
    }
    // Anything outside every action span is listed with its time, not attributed.
    const idleSpans = [];
    marks.forEach((mark, n) => {
      if (isEnd(mark.label) || !/^(idle|untimed)/.test(mark.label)) return;
      idleSpans.push({ from: mark.ts, to: marks[n + 1]?.ts ?? Infinity });
    });
    const inSpans = (list, ts) => list.some((span) => ts >= span.from && ts < span.to);
    for (const group of interactions(trace.timings, -Infinity, Infinity)) {
      if (inSpans(spans, group.start) || inSpans(idleSpans, group.start)) continue;
      unmarked.push({ trace: name, at: Math.round((group.start - (marks[0]?.ts ?? group.start)) / 1000), ms: Math.round(group.ms * 10) / 10, types: [...new Set(group.types)].join(",") });
    }
    for (const task of trace.tasks) {
      if (task.dur < LONG) continue;
      const where = { trace: name, at: Math.round((task.ts - (marks[0]?.ts ?? task.ts)) / 1000), ms: Math.round(task.dur / 1000), phase: windowOf(task.ts) };
      if (task.pid === trace.renderer.pid && task.tid === trace.renderer.tid) {
        const blame = attribute(profile, task.ts, task.ts + task.dur, label);
        add(appBlocked, blame.app);
        add(libBlocked, blame.lib);
        add(selfBlocked, blame.self);
        if (!phaseBlocked.has(where.phase)) phaseBlocked.set(where.phase, new Map());
        add(phaseBlocked.get(where.phase), blame.app);
        const inside = trace.slices.filter((slice) => slice.pid === task.pid && slice.tid === task.tid && slice.ts >= task.ts && slice.ts < task.ts + task.dur);
        const kinds = {};
        for (const slice of inside) kinds[slice.name] = Math.round(((kinds[slice.name] ?? 0) + slice.dur / 1000) * 10) / 10;
        for (const [kind, ms] of Object.entries(kinds)) taskKinds[kind] = Math.round((taskKinds[kind] ?? 0) + ms);
        longTasks.push({ ...where, kinds, app: top(blame.app, 3), self: top(blame.self, 3) });
      } else if (task.pid === trace.browser.pid && task.tid === trace.browser.tid) {
        const blame = mainProfile ? attribute(mainProfile, task.ts, task.ts + task.dur, label) : null;
        browserTasks.push({ ...where, app: blame ? top(blame.app, 3) : [], self: blame ? top(blame.self, 3) : [] });
      }
    }
  }
  const nodeTop = (file) => {
    if (!existsSync(file)) return null;
    const profile = withParents(profileOf(readJson(file)));
    const blame = attribute(profile, -Infinity, Infinity, label);
    return { busyMs: Math.round(blame.ms), app: top(blame.app, 12), self: top(blame.self, 12), bursts: bursts(profile, label) };
  };
  const page = readJson(join(dir, "page.json"));
  const fallback = samples.length ? null : probeSamples(page);
  const byKind = {};
  for (const sample of fallback ?? samples) (byKind[sample.kind] ??= []).push(sample.ms);
  const stats = (values) => ({ n: values.length, p50: quantile(values, 0.5), p95: quantile(values, 0.95), max: values.length ? Math.max(...values) : null });
  const t1 = (fallback ?? samples).filter((sample) => sample.kind !== "T3 typing (per key)").map((sample) => sample.ms);
  const summary = {
    meta,
    source: fallback ? "probe" : "trace EventTiming",
    t1: stats(t1),
    t1ByKind: Object.fromEntries(Object.entries(byKind).map(([kind, values]) => [kind, stats(values)])),
    t1ByAction: Object.fromEntries([...new Set((fallback ?? samples).map((sample) => sample.action))].map((action) => [action, stats((fallback ?? samples).filter((sample) => sample.action === action).map((sample) => sample.ms))])),
    t2: { count: longTasks.length, maxMs: longTasks.length ? Math.max(...longTasks.map((task) => task.ms)) : 0, totalMs: longTasks.reduce((sum, task) => sum + task.ms, 0), idleCount: longTasks.filter((task) => task.phase.startsWith("idle")).length, idleMaxMs: Math.max(0, ...longTasks.filter((task) => task.phase.startsWith("idle")).map((task) => task.ms)) },
    t3: stats(byKind["T3 typing (per key)"] ?? []),
    unmarked,
    browserMain: { count: browserTasks.length, maxMs: browserTasks.length ? Math.max(...browserTasks.map((task) => task.ms)) : 0, totalMs: browserTasks.reduce((sum, task) => sum + task.ms, 0) },
    blockedByAppFrame: top(appBlocked, 25),
    blockedByLib: top(libBlocked, 10),
    blockedBySelf: top(selfBlocked, 15),
    // per action window: which app frames blocked it (long tasks only)
    blockedByPhase: Object.fromEntries([...phaseBlocked].map(([phase, blocked]) => [phase, top(blocked, 5)])),
    longTaskKinds: taskKinds,
    longTasks: longTasks.sort((a, b) => b.ms - a.ms).slice(0, 40),
    browserTasks: browserTasks.sort((a, b) => b.ms - a.ms).slice(0, 20),
    mainJs: nodeTop(join(dir, "main.cpuprofile")),
    serverJs: nodeTop(join(dir, "server.cpuprofile")),
    loaf: loafTop(page),
    memory: existsSync(join(dir, "memory.json")) ? readJson(join(dir, "memory.json")).map(({ at, ownMb, ownCommitMb, allMb, byRole }) => ({ at, ownMb, ownCommitMb, allMb, byRole })) : [],
    errors: meta.order?.filter((row) => row.error) ?? [],
  };
  writeJson(join(dir, "summary.json"), summary);
  writeJson(join(dir, "samples.json"), fallback ?? samples);
  return summary;
}

function profileOf(raw) {
  const nodes = new Map(raw.nodes.map((node) => [node.id, node]));
  const out = [];
  let ts = raw.startTime;
  raw.samples.forEach((id, n) => { ts += raw.timeDeltas[n] ?? 0; out.push([ts, id]); });
  return { nodes, samples: out };
}

// Node event-loop blocks: runs of JS samples with no idle gap longer than 50 ms.
function bursts(profile, label) {
  const out = [];
  let start = null;
  let last = null;
  let ids = [];
  const flush = () => {
    if (start !== null && last - start >= LONG) {
      const counts = new Map();
      for (const id of ids) {
        let app = null;
        for (let node = profile.nodes.get(id); node; node = profile.nodes.get(node.parent)) { const frame = label(node.callFrame); if (/^(src|server|shared|electron)\//.test(frame.file)) { app = `${frame.fn} ${frame.file}:${frame.line}`; break; } }
        counts.set(app ?? "(no app frame)", (counts.get(app ?? "(no app frame)") ?? 0) + 1);
      }
      out.push({ ms: Math.round((last - start) / 1000), top: [...counts].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([key, n]) => `${key} (${n} samples)`) });
    }
    start = null;
    ids = [];
  };
  for (const [ts, id] of profile.samples) {
    const fn = profile.nodes.get(id)?.callFrame.functionName;
    const idle = fn === "(idle)" || fn === "(program)" || fn === "(root)";
    if (idle) { flush(); last = ts; continue; }
    if (start === null || ts - last > 5000) { flush(); start = last ?? ts; }
    ids.push(id);
    last = ts;
  }
  flush();
  return out.sort((a, b) => b.ms - a.ms).slice(0, 15);
}

function probeSamples(page) {
  const marks = page.marks;
  const out = [];
  marks.forEach((mark, n) => {
    const to = marks[n + 1]?.t ?? Infinity;
    if (/^(idle|untimed)/.test(mark.label) || mark.label.endsWith(":end")) return;
    for (const row of page.probe.filter((probe) => probe.ts >= mark.t && probe.ts < to && probe.frame)) {
      const et = page.et.filter((entry) => Math.abs(entry.start - row.ts) < 2 && INPUT.has(entry.name)).reduce((max, entry) => Math.max(max, entry.dur), 0);
      out.push({ action: mark.label, kind: kindOf(mark.label), ms: Math.round(Math.max(et, row.frame - row.ts) * 10) / 10, types: row.type });
    }
  });
  return out;
}

function loafTop(page) {
  const scripts = new Map();
  for (const frame of page.loaf) for (const script of frame.scripts) {
    const key = `${script.type} ${script.inv} ${script.fn ?? ""} ${(script.src ?? "").split("/").pop()}:${script.pos}`;
    scripts.set(key, (scripts.get(key) ?? 0) + script.dur);
  }
  return { frames: page.loaf.length, over100: page.loaf.filter((frame) => frame.dur > 100).length, topScripts: top(scripts, 12) };
}

const fmt = (value) => (value === null || value === undefined ? "-" : Math.round(value));
const spread = (values) => (values.length ? `${fmt(median(values))} (${fmt(Math.min(...values))}-${fmt(Math.max(...values))})` : "-");

// Medians and spread across runs, one column per version.
// Live sampled allocations by the nearest app frame (and by leaf), in MB.
function heapTop(profile, label, n = 12) {
  const app = new Map();
  const self = new Map();
  let total = 0;
  const add = (map, key, bytes) => map.set(key, (map.get(key) ?? 0) + bytes);
  const walk = (node, appKey) => {
    const frame = label(node.callFrame);
    const here = `${frame.fn} ${frame.file}:${frame.line}`;
    const key = isApp(frame.file) ? here : appKey;
    if (node.selfSize) { total += node.selfSize; add(app, key ?? "(no app frame)", node.selfSize); add(self, here, node.selfSize); }
    for (const child of node.children ?? []) walk(child, key);
  };
  if (profile?.head) walk(profile.head, null);
  const mb = (map) => [...map].sort((a, b) => b[1] - a[1]).slice(0, n).map(([key, bytes]) => ({ key, mb: Math.round((bytes / 1048576) * 10) / 10 }));
  return { liveMb: Math.round(total / 1048576), app: mb(app), self: mb(self) };
}

export function soakSummary(dir, { ui, root }) {
  const map = sourceMaps(ui, root);
  const label = (frame) => frameLabel(frame, frame.url?.includes("/assets/") ? map(frame.url, frame.lineNumber, frame.columnNumber) : null, root);
  const memory = readJson(join(dir, "memory.json"));
  const at = (minute) => memory.find((sample) => sample.minute === minute) ?? memory.at(-1);
  const pick = ({ minute, ownMb, ownCommitMb, allMb, heapMb, byRole }) => ({ minute, ownMb, ownCommitMb, allMb, heapMb, byRole });
  const heaps = Object.fromEntries(["renderer", "main", "server"].filter((name) => existsSync(join(dir, `${name}.heapprofile`))).map((name) => [name, heapTop(readJson(join(dir, `${name}.heapprofile`)), label)]));
  const summary = { meta: readJson(join(dir, "run.json")), samples: [0, 10, 30, 60].map(at).filter(Boolean).map(pick), peakOwnMb: Math.max(...memory.map((sample) => sample.ownMb)), heaps };
  writeJson(join(dir, "soak-summary.json"), summary);
  return summary;
}

export function aggregate(groups) {
  const lines = [];
  const versions = Object.keys(groups);
  const pickAll = (fn) => versions.map((version) => spread(groups[version].map(fn).filter((value) => value !== null && value !== undefined)));
  lines.push(`| metric | ${versions.join(" | ")} |`, `|---|${versions.map(() => "---").join("|")}|`);
  lines.push(`| T1 all actions p50 ms | ${pickAll((s) => s.t1.p50).join(" | ")} |`);
  lines.push(`| T1 all actions p95 ms | ${pickAll((s) => s.t1.p95).join(" | ")} |`);
  lines.push(`| T1 all actions max ms | ${pickAll((s) => s.t1.max).join(" | ")} |`);
  const kinds = [...new Set(versions.flatMap((version) => groups[version].flatMap((s) => Object.keys(s.t1ByKind))))].sort();
  for (const kind of kinds) for (const q of ["p50", "p95", "max"]) lines.push(`| ${kind} ${q} ms | ${pickAll((s) => s.t1ByKind[kind]?.[q]).join(" | ")} |`);
  lines.push(`| T2 renderer tasks > 50 ms (n) | ${pickAll((s) => s.t2.count).join(" | ")} |`);
  lines.push(`| T2 longest renderer task ms | ${pickAll((s) => s.t2.maxMs).join(" | ")} |`);
  lines.push(`| T2 renderer ms blocked in long tasks | ${pickAll((s) => s.t2.totalMs).join(" | ")} |`);
  lines.push(`| T2 idle-streaming tasks > 50 ms (n) | ${pickAll((s) => s.t2.idleCount).join(" | ")} |`);
  lines.push(`| Electron main tasks > 50 ms (n) | ${pickAll((s) => s.browserMain.count).join(" | ")} |`);
  lines.push(`| Electron main longest task ms | ${pickAll((s) => s.browserMain.maxMs).join(" | ")} |`);
  lines.push(`| T3 key p50 ms | ${pickAll((s) => s.t3.p50).join(" | ")} |`);
  lines.push(`| T3 key p95 ms | ${pickAll((s) => s.t3.p95).join(" | ")} |`);
  lines.push(`| T3 key max ms | ${pickAll((s) => s.t3.max).join(" | ")} |`);
  lines.push(`| memory own MB at end of run | ${pickAll((s) => s.memory.at(-1)?.ownMb).join(" | ")} |`);
  return lines.join("\n");
}

export function causes(summaries) {
  const total = new Map();
  for (const summary of summaries) for (const { key, ms } of summary.blockedByAppFrame) total.set(key, (total.get(key) ?? 0) + ms / summaries.length);
  return top(total, 20);
}

export function loadRuns(resultsDir) {
  return readdirSync(resultsDir).filter((name) => existsSync(join(resultsDir, name, "summary.json"))).map((name) => ({ name, summary: readJson(join(resultsDir, name, "summary.json")) }));
}

export { log };

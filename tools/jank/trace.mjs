import { createReadStream, existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

// Pulls each event object out of a Chrome trace without parsing the whole (hundreds of MB) file at once.
export async function eachEvent(file, visit) {
  const stack = [];
  let inString = false;
  let escaped = false;
  let capture = null;
  for await (const chunk of createReadStream(file, { encoding: "utf8", highWaterMark: 1 << 22 })) {
    let from = capture === null ? -1 : 0;
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk.charCodeAt(i);
      if (inString) {
        if (escaped) escaped = false;
        else if (c === 92) escaped = true;
        else if (c === 34) inString = false;
        continue;
      }
      if (c === 34) inString = true;
      else if (c === 123 || c === 91) {
        if (c === 123 && capture === null && stack.length <= 2 && stack.at(-1) === 91) { capture = ""; from = i; stack.push(c); continue; }
        stack.push(c);
      } else if (c === 125 || c === 93) {
        stack.pop();
        if (c === 125 && capture !== null && stack.length <= 2 && stack.at(-1) === 91) {
          const text = capture + chunk.slice(from, i + 1);
          capture = null;
          from = -1;
          try { visit(JSON.parse(text)); } catch {}
        }
      }
    }
    if (capture !== null) capture += chunk.slice(from);
  }
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const DIGIT = Object.fromEntries([...B64].map((ch, n) => [ch, n]));

function decodeMappings(mappings) {
  const lines = [];
  let source = 0, line = 0, column = 0, name = 0;
  for (const text of mappings.split(";")) {
    const segments = [];
    let generated = 0;
    for (const part of text.split(",")) {
      if (!part) continue;
      const values = [];
      let value = 0, shift = 0;
      for (const ch of part) {
        const digit = DIGIT[ch];
        value += (digit & 31) << shift;
        if (digit & 32) shift += 5;
        else { values.push(value & 1 ? -(value >>> 1) : value >>> 1); value = 0; shift = 0; }
      }
      generated += values[0];
      if (values.length >= 4) { source += values[1]; line += values[2]; column += values[3]; if (values.length >= 5) name += values[4]; segments.push([generated, source, line, column, values.length >= 5 ? name : -1]); }
    }
    lines.push(segments);
  }
  return lines;
}

// Maps bundle positions back to repo files using the build's .map files.
export function sourceMaps(uiDir, root) {
  const cache = new Map();
  const load = (url) => {
    const asset = url.match(/\/(assets\/[^?#]+\.js)/)?.[1];
    if (!asset) return null;
    if (cache.has(asset)) return cache.get(asset);
    const file = join(uiDir, asset + ".map");
    let map = null;
    if (existsSync(file)) {
      const raw = JSON.parse(readFileSync(file, "utf8"));
      // sources are relative to the map, or absolute when the build sat on another drive
      const repoPath = (source) => { const abs = resolve(dirname(file), source); const rel = root ? relative(root, abs) : abs; return (isAbsolute(rel) ? abs : rel).replace(/\\/g, "/"); };
      map = { lines: decodeMappings(raw.mappings), sources: raw.sources.map(repoPath), names: raw.names };
    }
    cache.set(asset, map);
    return map;
  };
  return (url, line, column) => {
    const map = load(url);
    const segments = map?.lines[line];
    if (!segments?.length) return null;
    let low = 0, high = segments.length - 1, best = -1;
    while (low <= high) { const mid = (low + high) >> 1; if (segments[mid][0] <= column) { best = mid; low = mid + 1; } else high = mid - 1; }
    if (best < 0) return null;
    const [, source, srcLine, , name] = segments[best];
    return { file: map.sources[source], line: srcLine + 1, name: name >= 0 ? map.names[name] : undefined };
  };
}

export function frameLabel(callFrame, mapped, root) {
  if (mapped) return { file: mapped.file, line: mapped.line, fn: callFrame.functionName || mapped.name || "(anonymous)" };
  const url = decodeURIComponent(callFrame.url || "").replace(/^file:\/\/\/?/, "").replace(/\\/g, "/");
  const rel = root && url.toLowerCase().startsWith(root.toLowerCase().replace(/\\/g, "/") + "/") ? url.slice(root.length + 1) : url;
  return { file: rel || "(native)", line: callFrame.lineNumber + 1, fn: callFrame.functionName || (rel ? "(anonymous)" : callFrame.functionName || "(program)") };
}

export const isApp = (file) => /^(src|server|shared|electron)\//.test(file) && !file.includes("node_modules");
export const libOf = (file) => file.match(/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)/)?.[1] ?? null;

// One trace: renderer and browser main-thread tasks, Event Timing per interaction, user timing marks, and CPU samples.
export async function readTrace(file) {
  const names = new Map();
  const threads = new Map();
  const marks = [];
  const timings = [];
  const tasks = [];
  const slices = [];
  const profiles = new Map();
  await eachEvent(file, (event) => {
    const { ph, name, pid, tid, ts, dur, args } = event;
    if (ph === "M") {
      if (name === "process_name") names.set(pid, args.name);
      if (name === "thread_name") threads.set(`${pid}:${tid}`, args.name);
      return;
    }
    if (typeof name === "string" && name.startsWith("jank:")) { marks.push({ label: name.slice(5), ts, pid, tid }); return; }
    // each begin carries the whole entry (ids repeat across bubbling targets, so begin/end pairs can't be matched by id)
    if (name === "EventTiming") {
      const data = args?.data;
      if (ph === "b" && data?.type) timings.push({ pid, start: ts, end: ts + Math.round((data.duration ?? 0) * 1000), type: data.type, interactionId: data.interactionId });
      return;
    }
    if (ph === "X" && (name === "RunTask" || name === "ThreadControllerImpl::RunTask") && dur >= 1000) { tasks.push({ pid, tid, ts, dur, name }); return; }
    if (ph === "X" && dur >= 1000 && ["FunctionCall", "EventDispatch", "TimerFire", "FireAnimationFrame", "UpdateLayoutTree", "Layout", "Paint", "PrePaint", "Commit", "MajorGC", "MinorGC", "V8.GC_SCAVENGER", "V8.GC_MARK_COMPACTOR", "RunMicrotasks", "v8.compile", "v8.compileModule", "ParseHTML", "HitTest", "ScheduleStyleRecalculation", "Layerize", "UpdateLayer", "IntersectionObserverController::computeIntersections"].includes(name)) {
      slices.push({ pid, tid, ts, dur, name, data: args?.data ? { type: args.data.type, url: args.data.url, functionName: args.data.functionName, lineNumber: args.data.lineNumber } : undefined });
      return;
    }
    if (name === "Profile") { profiles.set(`${pid}:${event.id}`, { pid, tid, start: args.data.startTime, nodes: new Map(), samples: [], last: args.data.startTime }); return; }
    if (name === "ProfileChunk") {
      const profile = profiles.get(`${pid}:${event.id}`);
      const data = args?.data;
      if (!profile || !data) return;
      for (const node of data.cpuProfile?.nodes ?? []) profile.nodes.set(node.id, node);
      const samples = data.cpuProfile?.samples ?? [];
      const deltas = data.timeDeltas ?? [];
      for (let i = 0; i < samples.length; i++) { profile.last += deltas[i] ?? 0; profile.samples.push([profile.last, samples[i]]); }
    }
  });
  const thread = (pid, tid) => threads.get(`${pid}:${tid}`);
  // toplevel and devtools.timeline both wrap each task; keep one of them per thread
  const preferred = new Set(tasks.filter((task) => task.name === "RunTask").map((task) => `${task.pid}:${task.tid}`));
  const kept = tasks.filter((task) => task.name === "RunTask" || !preferred.has(`${task.pid}:${task.tid}`));
  const rendererPid = marks[0]?.pid;
  const rendererTid = [...threads].find(([key, value]) => key.startsWith(`${rendererPid}:`) && value === "CrRendererMain")?.[0]?.split(":")[1];
  const browserPid = [...names].find(([, value]) => value === "Browser")?.[0];
  const browserTid = [...threads].find(([key, value]) => key.startsWith(`${browserPid}:`) && value === "CrBrowserMain")?.[0]?.split(":")[1];
  return { names, thread, marks: marks.sort((a, b) => a.ts - b.ts), timings, tasks: kept, slices, profiles: [...profiles.values()], renderer: { pid: rendererPid, tid: Number(rendererTid) }, browser: { pid: browserPid, tid: Number(browserTid) } };
}

// Stack attribution for one window of samples: self time per leaf frame and the first app frame per sample.
export function attribute(profile, from, to, label) {
  const out = { self: new Map(), app: new Map(), lib: new Map(), ms: 0 };
  if (!profile) return out;
  let previous = null;
  for (const [ts, id] of profile.samples) {
    if (ts < from) { previous = ts; continue; }
    if (ts > to) break;
    const weight = previous === null ? 1 : Math.min(ts - previous, 5000) / 1000;
    previous = ts;
    const leaf = profile.nodes.get(id);
    if (!leaf || ["(idle)", "(program)", "(root)"].includes(leaf.callFrame.functionName) && !leaf.callFrame.url) {
      if (leaf?.callFrame.functionName === "(garbage collector)") out.self.set("GC", (out.self.get("GC") ?? 0) + weight);
      continue;
    }
    out.ms += weight;
    const leafLabel = label(leaf.callFrame);
    const leafKey = `${leafLabel.fn} ${leafLabel.file}:${leafLabel.line}`;
    out.self.set(leafKey, (out.self.get(leafKey) ?? 0) + weight);
    let app = null;
    let lib = null;
    for (let node = leaf; node; node = profile.nodes.get(node.parent)) {
      const frame = label(node.callFrame);
      if (!lib) lib = libOf(frame.file);
      if (isApp(frame.file)) { app = frame; break; }
    }
    const appKey = app ? `${app.fn} ${app.file}:${app.line}` : "(no app frame)";
    out.app.set(appKey, (out.app.get(appKey) ?? 0) + weight);
    if (lib) out.lib.set(lib, (out.lib.get(lib) ?? 0) + weight);
  }
  return out;
}

export function withParents(profile) {
  if (!profile) return profile;
  for (const node of profile.nodes.values()) for (const child of node.children ?? []) { const kid = profile.nodes.get(child); if (kid) kid.parent = node.id; }
  return profile;
}

export const top = (map, n = 5) => [...map].sort((a, b) => b[1] - a[1]).slice(0, n).map(([key, ms]) => ({ key, ms: Math.round(ms) }));

// node whystat.mjs <run dir> <ui dir> <root>: what invalidates style while idle vs typing (Chrome invalidation tracking)
import { join } from "node:path";
import { eachEvent, sourceMaps, frameLabel } from "./trace.mjs";
const [dir, ui, root] = process.argv.slice(2);
const map = sourceMaps(ui, root);
const where = (stack) => { for (const f of stack ?? []) { if (!f.url?.includes("/assets/")) continue; const l = frameLabel({ ...f, lineNumber: (f.lineNumber ?? 1) - 1, columnNumber: (f.columnNumber ?? 1) - 1 }, map(f.url, (f.lineNumber ?? 1) - 1, (f.columnNumber ?? 1) - 1), root); if (!/node_modules/.test(l.file)) return `${l.fn} ${l.file}:${l.line}`; } return stack?.length ? "(lib) " + (stack[0].functionName || "?") : "(no stack)"; };
const marks = [];
const rows = [];
await eachEvent(join(dir, "trace-why.json"), (e) => {
  if (typeof e.name !== "string") return;
  if (e.name.startsWith("jank:")) { marks.push({ label: e.name.slice(9), ts: e.ts }); return; }
  if (!/InvalidationTracking$|^UpdateLayoutTree$/.test(e.name)) return;
  const d = e.args?.data ?? {};
  rows.push({ ts: e.ts, name: e.name, dur: e.dur ?? 0, el: e.args?.elementCount ?? 0, node: d.nodeName, what: d.reason ?? (d.changedClass ? "class ." + d.changedClass : d.changedAttribute ? "attr " + d.changedAttribute : d.changedId ? "id #" + d.changedId : d.changedPseudo ? "pseudo :" + d.changedPseudo : "?"), sel: (d.selectors ?? []).map((s) => s.selector ?? s).join(" | ").slice(0, 120), stack: d.stackTrace });
});
marks.sort((a, b) => a.ts - b.ts);
const phase = (ts) => { let p = "before"; for (const m of marks) { if (m.ts <= ts) p = m.label; else break; } return p; };
const tally = {};
for (const r of rows) {
  const p = phase(r.ts);
  const t = tally[p] ??= { recalcs: 0, recalcMs: 0, elements: 0, by: new Map(), sels: new Map(), stacks: new Map() };
  if (r.name === "UpdateLayoutTree") { t.recalcs++; t.recalcMs += r.dur / 1000; t.elements += r.el; continue; }
  const key = `${r.name.replace("InvalidationTracking", "")} ${r.what} <${r.node ?? "?"}>`;
  t.by.set(key, (t.by.get(key) ?? 0) + 1);
  if (r.sel) t.sels.set(r.sel, (t.sels.get(r.sel) ?? 0) + 1);
  if (r.stack) { const k = `${r.what} @ ${where(r.stack)}`; t.stacks.set(k, (t.stacks.get(k) ?? 0) + 1); }
}
const topN = (m, n) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `  ${v} ${k}`).join("\n");
for (const [p, t] of Object.entries(tally)) console.log(`== ${p}: ${t.recalcs} recalcs, ${Math.round(t.recalcMs)} ms, ${Math.round(t.elements / Math.max(1, t.recalcs))} el/recalc\n-- invalidations\n${topN(t.by, 14)}\n-- selectors\n${topN(t.sels, 6)}\n-- js stacks\n${topN(t.stacks, 10)}`);

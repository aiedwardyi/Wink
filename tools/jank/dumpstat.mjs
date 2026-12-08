// node dumpstat.mjs <dump.json> [<dump.json>]: allocator sizes (MB) per process from a memory-infra dump; two files print the change
import { eachEvent } from "./trace.mjs";
const KEYS = /^(v8|blink_gc|blink_objects\/[^/]+|partition_alloc\/partitions\/[^/]+|malloc|cc\/[^/]+|gpu\/[^/]+|skia\/[^/]+|font_caches|discardable|web_cache|shared_memory|canvas\/[^/]+|media\/[^/]+|tracing|mojo|sqlite|leveldatabase)$/;
async function read(file) {
  const names = new Map();
  const procs = new Map();
  await eachEvent(file, (e) => {
    if (e.ph === "M" && e.name === "process_name") names.set(e.pid, e.args?.name);
    if (e.ph === "M" && e.name === "process_labels") names.set(e.pid, (names.get(e.pid) ?? "") + " " + (e.args?.labels ?? ""));
    if (e.ph !== "v") return;
    const allocators = e.args?.dumps?.allocators ?? {};
    const sizes = procs.get(e.pid) ?? new Map();
    for (const [name, value] of Object.entries(allocators)) {
      if (!KEYS.test(name)) continue;
      const hex = value?.attrs?.size?.value;
      if (hex) sizes.set(name, Math.round(parseInt(hex, 16) / 1048576 * 10) / 10);
    }
    const total = e.args?.dumps?.process_totals?.private_footprint_bytes ?? e.args?.dumps?.process_totals?.resident_set_bytes;
    if (total) sizes.set("(private footprint)", Math.round(parseInt(total, 16) / 1048576));
    procs.set(e.pid, sizes);
  });
  return { names, procs };
}
const [a, b] = await Promise.all(process.argv.slice(2).map(read));
for (const [pid, sizes] of a.procs) {
  const later = b?.procs.get(pid);
  const rows = [...sizes].map(([k, v]) => [k, v, later ? (later.get(k) ?? 0) - v : 0]).sort((x, y) => (later ? Math.abs(y[2]) - Math.abs(x[2]) : y[1] - x[1])).slice(0, 12);
  console.log(`== ${pid} ${(a.names.get(pid) ?? "?").trim()}: ${rows.map(([k, v, d]) => later ? `${k} ${v}${d >= 0 ? "+" : ""}${Math.round(d * 10) / 10}` : `${k} ${v}`).join(" | ")}`);
}
